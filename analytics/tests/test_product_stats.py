"""商品ごとの数字（lib/ga.py の fetch_item_metrics・fetch_favorite_counts と lib/product_stats.py）の単体テスト。本番の GA には接続しない。"""

import math

import pandas as pd
import pytest
import streamlit as st

import lib.ga
from lib.product_stats import PRODUCT_COLUMNS, UNKNOWN_NAME, build_product_table
from tests.test_funnel import FakeClient, _use  # noqa: F401  （偽クライアントと差し替え関数を共用）


@pytest.fixture(autouse=True)
def _clear_cache():
    """run_report のキャッシュがテスト間で残らないよう空にする。"""
    st.cache_data.clear()
    yield
    st.cache_data.clear()


def _items(rows: list[tuple]) -> pd.DataFrame:
    """fetch_item_metrics と同じ形の表を作る。

    Args:
        rows: (itemId, itemName, 閲覧, カート, 手続き, 購入, 金額) のリスト

    Returns:
        列 itemId・itemName・各指標の表
    """
    return pd.DataFrame(rows, columns=["itemId", "itemName", "itemsViewed", "itemsAddedToCart",
                                       "itemsCheckedOut", "itemsPurchased", "itemRevenue"])


def _favs(rows: list[tuple]) -> pd.DataFrame:
    """fetch_favorite_counts と同じ形の表を作る。

    Args:
        rows: (product_id, added, removed) のリスト

    Returns:
        列 product_id・added・removed の表
    """
    return pd.DataFrame(rows, columns=["product_id", "added", "removed"])


def _products(rows: list[tuple]) -> pd.DataFrame:
    """Supabase の商品の表（id・name）を作る。

    Args:
        rows: (id, name) のリスト

    Returns:
        列 id・name の表
    """
    return pd.DataFrame(rows, columns=["id", "name"])


# ---------------------------------------------------------------- fetch_item_metrics


def test_商品ごとの取得は同じ商品の行を合算し名前は閲覧の最も多い名前にする(monkeypatch):
    """名前を変えた商品が1行に合算され、閲覧の多かった名前が残ることを確認する。"""
    _use(monkeypatch, FakeClient([
        (["p1", "旧名"], ["3", "1", "1", "0", "0"]),
        (["p1", "新名"], ["10", "2", "1", "1", "5000"]),
        (["p2", "鉢B"], ["4", "0", "0", "0", "0"]),
    ]))
    df = lib.ga.fetch_item_metrics("1", "ref", "28daysAgo")
    row = df.set_index("itemId").loc["p1"]
    assert row["itemName"] == "新名"
    assert (row["itemsViewed"], row["itemsAddedToCart"], row["itemsCheckedOut"], row["itemsPurchased"], row["itemRevenue"]) == (13, 3, 2, 1, 5000)
    assert len(df) == 2


def test_商品ごとの取得は商品IDが_not_setや空の行を除く(monkeypatch):
    """GA が商品 ID を持たない行を除くことを確認する。"""
    _use(monkeypatch, FakeClient([
        (["(not set)", "(not set)"], ["9", "9", "9", "9", "9"]),
        ([" ", "空"], ["9", "9", "9", "9", "9"]),
        (["p1", "鉢A"], ["1", "0", "0", "0", "0"]),
    ]))
    df = lib.ga.fetch_item_metrics("1", "ref", "28daysAgo")
    assert list(df["itemId"]) == ["p1"]


def test_商品ごとの取得はデータが無ければ空の表で列は保ちJPYで要求する(monkeypatch):
    """応答が空でも列が保たれ、通貨 JPY・指標・次元が要求されることを確認する。"""
    client = _use(monkeypatch, FakeClient([]))
    df = lib.ga.fetch_item_metrics("1", "ref", "28daysAgo")
    assert df.empty and list(df.columns) == ["itemId", "itemName", *lib.ga.ITEM_METRICS]
    req = client.requests[0]
    assert req.currency_code == "JPY"
    assert [d.name for d in req.dimensions] == ["itemId", "itemName"]
    assert [m.name for m in req.metrics] == ["itemsViewed", "itemsAddedToCart", "itemsCheckedOut", "itemsPurchased", "itemRevenue"]


def test_商品ごとの取得のGAの失敗は例外で伝わる(monkeypatch):
    """GA の失敗が呼び出し側へ例外として伝わることを確認する。"""
    _use(monkeypatch, FakeClient(error=RuntimeError("失敗")))
    with pytest.raises(RuntimeError):
        lib.ga.fetch_item_metrics("1", "ref", "28daysAgo")


# ---------------------------------------------------------------- fetch_favorite_counts


def test_お気に入りの取得は付けた回数と外した回数を商品ごとの列にする(monkeypatch):
    """add / remove が added / removed 列に並び、片方しか無い商品は 0 で補われることを確認する。"""
    _use(monkeypatch, FakeClient([
        (["p1", "add_to_wishlist"], ["5"]), (["p1", "remove_from_wishlist"], ["2"]),
        (["p2", "add_to_wishlist"], ["3"]),
        (["p3", "remove_from_wishlist"], ["1"]),
    ]))
    df = lib.ga.fetch_favorite_counts("1", "ref", "28daysAgo").set_index("product_id")
    assert (df.loc["p1", "added"], df.loc["p1", "removed"]) == (5, 2)
    assert (df.loc["p2", "added"], df.loc["p2", "removed"]) == (3, 0)
    assert (df.loc["p3", "added"], df.loc["p3", "removed"]) == (0, 1)


def test_お気に入りの取得は_not_setの行を除く(monkeypatch):
    """商品 ID が (not set) や空の行を除くことを確認する。"""
    _use(monkeypatch, FakeClient([
        (["(not set)", "add_to_wishlist"], ["9"]), ([" ", "add_to_wishlist"], ["9"]), (["p1", "add_to_wishlist"], ["1"]),
    ]))
    df = lib.ga.fetch_favorite_counts("1", "ref", "28daysAgo")
    assert list(df["product_id"]) == ["p1"]


def test_お気に入りの取得は2つのイベントに絞りカスタムディメンションを要求する(monkeypatch):
    """eventName の絞り込みと customEvent:product_id の要求を確認する。"""
    client = _use(monkeypatch, FakeClient([]))
    df = lib.ga.fetch_favorite_counts("1", "ref", "28daysAgo")
    assert df.empty and list(df.columns) == ["product_id", "added", "removed"]
    req = client.requests[0]
    assert [d.name for d in req.dimensions] == ["customEvent:product_id", "eventName"]
    assert list(req.dimension_filter.filter.in_list_filter.values) == ["add_to_wishlist", "remove_from_wishlist"]


def test_お気に入りの取得はカスタムディメンション未登録の失敗を例外で伝える(monkeypatch):
    """GA が失敗したとき例外が伝わる（画面側が登録の手順を出す）ことを確認する。"""
    _use(monkeypatch, FakeClient(error=RuntimeError("未登録")))
    with pytest.raises(RuntimeError):
        lib.ga.fetch_favorite_counts("1", "ref", "28daysAgo")


# ---------------------------------------------------------------- build_product_table


def test_商品の表は列が決まった順でカート離脱は購入との差になる():
    """列の並び・abandoned = カート − 購入・abandon_rate の計算を確認する。"""
    t = build_product_table(_items([("p1", "A", 10, 4, 3, 1, 3000)]), _favs([("p1", 5, 2)]), _products([("p1", "A")]))
    assert tuple(t.columns) == PRODUCT_COLUMNS
    r = t.iloc[0]
    assert r["abandoned"] == 3 and r["abandon_rate"] == pytest.approx(0.75)
    assert (r["favorites_added"], r["favorites_removed"], r["favorites_net"]) == (5, 2, 3)
    assert r["revenue"] == 3000


def test_購入がカートより多くてもカート離脱はマイナスにならない():
    """カート 1・購入 3 のとき abandoned は 0（割合も 0）になることを確認する。"""
    t = build_product_table(_items([("p1", "A", 1, 1, 1, 3, 0)]), None, _products([("p1", "A")]))
    assert t.iloc[0]["abandoned"] == 0 and t.iloc[0]["abandon_rate"] == 0


def test_カートが0なら買われなかった割合は計算できない値になる():
    """カート 0 のとき abandon_rate が NaN（0 除算しない）ことを確認する。"""
    t = build_product_table(_items([("p1", "A", 5, 0, 0, 0, 0)]), None, _products([("p1", "A")]))
    assert math.isnan(t.iloc[0]["abandon_rate"]) and t.iloc[0]["abandoned"] == 0


def test_お気に入りが取れなかったときはお気に入りの列だけ計算できない値になる():
    """favorites が None なら favorites_* が NaN で、ほかの列は出ることを確認する。"""
    t = build_product_table(_items([("p1", "A", 5, 2, 1, 1, 100)]), None, _products([("p1", "A")]))
    r = t.iloc[0]
    assert all(math.isnan(r[c]) for c in ("favorites_added", "favorites_removed", "favorites_net"))
    assert r["views"] == 5 and r["purchased"] == 1


def test_お気に入りだけある商品も行になり数量は0になる():
    """閲覧が無くお気に入りだけの商品が外部結合で行になり、数量が 0 になることを確認する。"""
    t = build_product_table(_items([("p1", "A", 5, 1, 1, 1, 100)]), _favs([("p2", 3, 0)]), _products([("p1", "A"), ("p2", "B")]))
    r = t.set_index("product_id").loc["p2"]
    assert r["name"] == "B" and r["views"] == 0 and r["added_to_cart"] == 0 and r["favorites_net"] == 3
    # お気に入りが無い商品（p1）のお気に入りは 0
    assert t.set_index("product_id").loc["p1", "favorites_net"] == 0


def test_商品名は今の名前を優先しGAの名前そして名前不明の順に決める():
    """Supabase の名前 → GA の名前 → 名前不明の順になることを確認する。"""
    t = build_product_table(
        _items([("p1", "旧名", 3, 0, 0, 0, 0), ("p2", "GAの名前", 2, 0, 0, 0, 0), ("p3", "(not set)", 1, 0, 0, 0, 0)]),
        None, _products([("p1", "  今の名前  ")]),
    ).set_index("product_id")
    assert t.loc["p1", "name"] == "今の名前"
    assert t.loc["p2", "name"] == "GAの名前"
    assert t.loc["p3", "name"] == UNKNOWN_NAME


def test_商品名はお気に入りだけで商品の表にも無ければ名前不明になる():
    """GA の名前も商品の表の名前も無い商品が名前不明になることを確認する。"""
    t = build_product_table(_items([]), _favs([("p9", 1, 0)]), _products([]))
    assert t.iloc[0]["name"] == UNKNOWN_NAME


def test_閲覧の多い順に並び同数なら商品名順になる():
    """閲覧の多い順・同数は名前順に並ぶことを確認する。"""
    t = build_product_table(
        _items([("p1", "B", 5, 0, 0, 0, 0), ("p2", "C", 9, 0, 0, 0, 0), ("p3", "A", 5, 0, 0, 0, 0)]), None, _products([]),
    )
    assert list(t["name"]) == ["C", "A", "B"]


def test_すべて空でも落ちずに列だけの空の表になる():
    """GA もお気に入りも商品も空のとき、PRODUCT_COLUMNS の列を持つ空の表になることを確認する。"""
    t = build_product_table(_items([]), _favs([]), _products([]))
    assert t.empty and tuple(t.columns) == PRODUCT_COLUMNS
    t2 = build_product_table(_items([]), None, _products([]))
    assert t2.empty and tuple(t2.columns) == PRODUCT_COLUMNS
