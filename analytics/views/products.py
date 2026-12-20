"""商品ごとの画面：公開ショップが GA4 に送るイベントで、商品ごとの閲覧・カート・購入・カート離脱・お気に入りを見る。"""

import pandas as pd
import streamlit as st

from lib.charts import yen
from lib.context import get_context
from lib.funnel import format_rate
from lib.ga import fetch_favorite_counts, fetch_item_metrics, ga_config
from lib.product_stats import build_product_table
from views.funnel import TRACKING_START
from views.traffic import DEFAULT_PERIOD, PERIODS, _setup_guide

# お気に入りの計測を始めた日（これより前に付けたお気に入りは数えられない）。画面の注記に出す
FAVORITE_TRACKING_START = "2026-12-21"


def render() -> None:
    """商品ごとの画面を表示する（会計年度では絞り込まない）。

    Returns:
        なし。"""
    # 1. 年度フィルターを使わないコンテキスト（商品名を今の名前にそろえるため、商品の表も使う）
    ctx = get_context(use_year_filter=False)
    st.title("商品ごと")
    st.caption(
        "商品ごとに、商品ページを見られた回数・カートに入れられた数・購入された数・お気に入りの数を出します。"
        f"Google アナリティクスの計測値です（計測開始: {TRACKING_START} ごろ）。"
    )

    # 2. 接続設定がまだなら、設定の手順を出して終わる
    # cfg: GA の接続設定。problem: 足りないものの説明。
    cfg, problem = ga_config()
    if cfg is None:
        _setup_guide(problem)
        return

    # 3. 期間を選ぶ（アクセス解析・購入の流れと同じ選択肢）
    period = st.segmented_control("期間", list(PERIODS), default=DEFAULT_PERIOD, key="products_period") or DEFAULT_PERIOD
    start, _days = PERIODS[period]

    # 4. 商品ごとの閲覧・カート・購入。取れなければ画面全体で知らせる（鍵の中身は出さない）
    try:
        # items: 商品ごとの GA の指標。
        items = fetch_item_metrics(cfg.property_id, cfg.credentials_ref, start)
    except Exception as e:  # 権限不足・通信・上限などをまとめて受ける
        st.error(f"Google アナリティクスのデータを読み込めませんでした：{type(e).__name__}")
        st.caption("プロパティ ID と、サービスアカウントに「閲覧者」の権限を付けたかを確認してください。")
        return

    # 5. お気に入り。取れなければ（カスタム ディメンション未登録など）この列だけ空にして、登録の手順を出す
    # favorites: 商品ごとのお気に入りの付けた・外した回数（取れなければ None）。
    favorites: pd.DataFrame | None
    try:
        favorites = fetch_favorite_counts(cfg.property_id, cfg.credentials_ref, start)
    except Exception:
        favorites = None

    # table: 画面に出す商品ごとの表。
    table = build_product_table(items, favorites, ctx.raw["products"])
    if table.empty:
        st.info("この期間の商品ごとのデータはまだありません。計測の開始後、反映まで 1〜2 日かかることがあります。")
        if favorites is None:
            _favorite_setup_guide()
        return

    _summary(table)
    _table(table, favorites is not None)
    if favorites is None:
        _favorite_setup_guide()


def _summary(table: pd.DataFrame) -> None:
    """期間全体の合計（閲覧・カートに入れた数・買われなかった数）を数字で出す。

    Args:
        table: build_product_table の結果

    Returns:
        なし。"""
    # 1. 3つの数字を横に並べる
    c1, c2, c3 = st.columns(3)
    c1.metric("商品ページの閲覧", f"{int(table['views'].sum()):,}回")
    c2.metric("カートに入れた数", f"{int(table['added_to_cart'].sum()):,}点")
    c3.metric("カートに入れたが買われなかった数", f"{int(table['abandoned'].sum()):,}点")


def _table(table: pd.DataFrame, has_favorites: bool) -> None:
    """商品ごとの表を出す（閲覧の多い順）。

    Args:
        table: build_product_table の結果
        has_favorites: お気に入りの数が取れたか（取れなければ「—」を出す）

    Returns:
        なし。"""
    st.subheader("商品ごとの数字")

    def count(v: float) -> str:
        """数量を「1,234」の形にする（計算できないときは「—」）。

        Args:
            v: 数量

        Returns:
            表示用の文字列
        """
        return "—" if pd.isna(v) else f"{int(v):,}"

    # 1. 表示用の列にして出す
    st.dataframe(
        pd.DataFrame({
            "商品": table["name"],
            "商品ページの閲覧（回）": table["views"].map(count),
            "カートに入れた（点）": table["added_to_cart"].map(count),
            "購入手続きに進んだ（点）": table["checked_out"].map(count),
            "購入された（点）": table["purchased"].map(count),
            "カートに入れたが買われなかった（点）": table["abandoned"].map(count),
            "買われなかった割合": table["abandon_rate"].map(format_rate),
            "購入金額": table["revenue"].map(yen),
            "お気に入り（付けた−外した）": table["favorites_net"].map(count) if has_favorites else "—",
        }),
        hide_index=True, width="stretch",
    )
    # 2. 数字の意味の注記
    st.caption(
        "閲覧・カート・購入は、期間内の回数や数量の合計です。同じ人が何度見ても、その回数だけ増えます。"
        "「カートに入れた」は商品ページとジャーナル記事のボタンから入れた数で、カート画面の「＋」で増やした分は入りません。"
        "「カートに入れたが買われなかった」は、期間内の「カートに入れた数 − 購入された数」で、人ごとに追ったものではない目安です"
        "（カート画面で数を増やして買われると、少なめに出ます）。"
    )
    st.caption(
        f"お気に入りは、付けた回数から外した回数を引いた数です（{FAVORITE_TRACKING_START} ごろから計測）。"
        "お気に入りはお客様の端末の中に保存しているため、それより前に付けた分は入りません。"
    )


def _favorite_setup_guide() -> None:
    """お気に入りの数を出すための GA の設定（カスタム ディメンションの登録）の手順を出す。

    Returns:
        なし。"""
    st.info(
        "お気に入りの数を読み込めませんでした。まだ設定していなければ、Google アナリティクスで次の設定が1回だけ必要です。\n\n"
        "1. Google アナリティクスの「管理」→「データの表示」→「カスタム定義」を開く\n"
        "2. 「カスタム ディメンションを作成」を押す\n"
        "3. ディメンション名に「商品ID」、範囲に「イベント」、イベント パラメータに「product_id」と入れて保存する\n\n"
        "登録してから、数字が出るまで 1〜2 日かかります（登録より前の分は出ないことがあります）。"
    )
