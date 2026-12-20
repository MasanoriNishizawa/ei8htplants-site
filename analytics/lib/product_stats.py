"""商品ごとの数字（閲覧・カート・購入・お気に入り）の表を作る計算。通信も描画も無い純粋な計算。

画面（views/products.py）が GA から取った表（lib/ga.py の fetch_item_metrics・fetch_favorite_counts）と、
Supabase の商品の表を受け取り、商品ごとに1行の表にまとめる。

注意:
- 閲覧・カート・購入は「数量」の合計（GA4 のアイテム単位の指標）。同じ人が何度見ても、その回数だけ増える
- 「カートに入れたが買われなかった数」は、期間内の「カートに入れた数量 − 購入された数量」。
  人ごとの追跡ではなく期間の合計の差なので、目安として扱う（期間の境目をまたぐと多少ずれる）
- お気に入りは「付けた回数 − 外した回数」。端末内に保存しているため、計測を始める前に付けた分は入らない
"""

from __future__ import annotations

import pandas as pd

# 画面の表の列（内部の名前）。並び順もこの順
PRODUCT_COLUMNS: tuple[str, ...] = (
    "product_id", "name", "views", "added_to_cart", "checked_out", "purchased", "abandoned", "abandon_rate",
    "revenue", "favorites_added", "favorites_removed", "favorites_net",
)

# 商品名が分からない（商品の表にも GA にも名前が無い）ときに出す名前
UNKNOWN_NAME = "（名前不明の商品）"


def build_product_table(items: pd.DataFrame, favorites: pd.DataFrame | None, products: pd.DataFrame) -> pd.DataFrame:
    """商品ごとに、閲覧・カート・購入・カート離脱・お気に入りを1行にまとめた表を作る。

    Args:
        items: fetch_item_metrics の結果（列: itemId・itemName・itemsViewed・itemsAddedToCart・
            itemsCheckedOut・itemsPurchased・itemRevenue）
        favorites: fetch_favorite_counts の結果（列: product_id・added・removed）。
            取れなかったとき（カスタム ディメンション未登録など）は None
        products: Supabase の商品の表（列: id・name）。商品名を今の名前にそろえるのに使う

    Returns:
        PRODUCT_COLUMNS の列を持つ表。閲覧の多い順（同数なら商品名順）。
        abandon_rate はカートに入れた数量が 0 のとき NaN（画面では「—」）。
        favorites が None なら favorites_* の列は NaN
    """
    # 1. GA の商品ごとの表を、内部の列名にそろえる
    # ga: 商品 ID ごとの閲覧・カート・購入の表。
    ga = pd.DataFrame({
        "product_id": items["itemId"].astype(str) if len(items) else pd.Series(dtype=str),
        "ga_name": items["itemName"] if len(items) else pd.Series(dtype=str),
        "views": items["itemsViewed"] if len(items) else pd.Series(dtype=float),
        "added_to_cart": items["itemsAddedToCart"] if len(items) else pd.Series(dtype=float),
        "checked_out": items["itemsCheckedOut"] if len(items) else pd.Series(dtype=float),
        "purchased": items["itemsPurchased"] if len(items) else pd.Series(dtype=float),
        "revenue": items["itemRevenue"] if len(items) else pd.Series(dtype=float),
    })
    # 2. お気に入りの表を、商品 ID で外部結合する（閲覧が無くてお気に入りだけある商品も行にする）
    if favorites is not None:
        # fav: 商品 ID ごとの付けた・外した回数。
        fav = favorites.rename(columns={"added": "favorites_added", "removed": "favorites_removed"}).copy()
        fav["product_id"] = fav["product_id"].astype(str)
        # table: GA の指標とお気に入りを合わせた表。
        table = ga.merge(fav, on="product_id", how="outer")
        for col in ("favorites_added", "favorites_removed"):
            table[col] = pd.to_numeric(table[col], errors="coerce").fillna(0)
        table["favorites_net"] = table["favorites_added"] - table["favorites_removed"]
    else:
        table = ga.copy()
        for col in ("favorites_added", "favorites_removed", "favorites_net"):
            table[col] = float("nan")
    # 3. 数量の列の欠け（お気に入りだけある商品）は 0 にする
    for col in ("views", "added_to_cart", "checked_out", "purchased", "revenue"):
        table[col] = pd.to_numeric(table[col], errors="coerce").fillna(0)
    # 4. カートに入れたが買われなかった数（マイナスにはしない）と、その割合
    table["abandoned"] = (table["added_to_cart"] - table["purchased"]).clip(lower=0)
    table["abandon_rate"] = [
        (a / c) if c > 0 else float("nan") for a, c in zip(table["abandoned"], table["added_to_cart"])
    ]
    # 5. 商品名: 今の商品の表の名前 → GA に送られた名前 → 名前不明、の順で決める
    # current_names: 商品 ID → 今の商品名。
    current_names = (
        dict(zip(products["id"].astype(str), products["name"])) if len(products) and "name" in products else {}
    )
    table["name"] = [
        _pick_name(current_names.get(pid), gname) for pid, gname in zip(table["product_id"], table.get("ga_name"))
    ]
    # 6. 閲覧の多い順（同数なら商品名順）に並べ、列をそろえて返す
    table = table.sort_values(["views", "name"], ascending=[False, True], kind="stable")
    return table[list(PRODUCT_COLUMNS)].reset_index(drop=True)


def _pick_name(current: object, ga_name: object) -> str:
    """表に出す商品名を選ぶ（今の名前を優先し、無ければ GA に送られた名前）。

    Args:
        current: 商品の表の今の名前（無ければ None）
        ga_name: GA に送られた商品名（無ければ NaN や None）

    Returns:
        前後の空白を除いた商品名。どちらも無ければ UNKNOWN_NAME
    """
    # 1. 文字列で中身があるものを、今の名前 → GA の名前の順に探す
    for name in (current, ga_name):
        if isinstance(name, str) and name.strip() and name != "(not set)":
            return name.strip()
    return UNKNOWN_NAME
