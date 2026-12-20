"""購入の流れ（lib/funnel.py と lib/ga.py の購入の流れの取得）の単体テスト。本番の GA には接続しない。"""

from types import SimpleNamespace

import pandas as pd
import pytest
import streamlit as st

import lib.ga
from lib.funnel import MIN_PURCHASES_FOR_TREND, format_rate, is_low_volume, stage_ratios


def _counts(**users: int) -> pd.DataFrame:
    """イベント名 → 人数 から fetch_event_counts と同じ形の表を作る。

    Args:
        **users: イベント名=人数

    Returns:
        列 eventName・totalUsers・eventCount の表
    """
    return pd.DataFrame({"eventName": list(users), "totalUsers": list(users.values()),
                         "eventCount": [v * 2 for v in users.values()]})


class FakeClient:
    """BetaAnalyticsDataClient の代わり。決めた行を返す（または失敗する）。

    Attributes:
        rows: [(ディメンションの値のリスト, 指標の値のリスト)]
        error: 設定すると run_report がこの例外を送る
        requests: 受け取ったリクエスト
    """

    def __init__(self, rows=None, error: Exception | None = None) -> None:
        """偽クライアントを作る。

        Args:
            rows: 返す行
            error: 送る例外
        """
        self.rows = rows or []
        self.error = error
        self.requests = []

    def run_report(self, request):
        """偽の応答を返す。

        Args:
            request: RunReportRequest

        Returns:
            rows を持つ応答
        """
        self.requests.append(request)
        if self.error:
            raise self.error
        return SimpleNamespace(rows=[
            SimpleNamespace(dimension_values=[SimpleNamespace(value=v) for v in dv],
                            metric_values=[SimpleNamespace(value=v) for v in mv])
            for dv, mv in self.rows
        ])


@pytest.fixture(autouse=True)
def _clear_cache():
    """run_report のキャッシュがテスト間で残らないよう空にする。"""
    st.cache_data.clear()
    yield
    st.cache_data.clear()


def _use(monkeypatch, client: FakeClient) -> FakeClient:
    """lib.ga の GA クライアントを偽物に差し替える。

    Args:
        monkeypatch: pytest の monkeypatch
        client: 使わせる偽クライアント

    Returns:
        同じ偽クライアント
    """
    monkeypatch.setattr(lib.ga, "_client", lambda ref: client)
    return client


def test_段階の割合は前の段階と最初の段階から計算する():
    """前の段階から残った割合と最初の段階に対する割合が正しいことを確認する。"""
    r = stage_ratios(_counts(view_item_list=100, view_item=50, add_to_cart=10, begin_checkout=5, purchase=2))
    assert list(r["users"]) == [100, 50, 10, 5, 2]
    assert pd.isna(r.loc[0, "ratio_prev"])
    assert list(r["ratio_prev"][1:]) == [0.5, 0.2, 0.5, 0.4]
    assert r.loc[4, "ratio_first"] == pytest.approx(0.02)


def test_前の段階が0人でも0除算せず計算できない値になる():
    """前の段階が 0 人のとき割合が NaN（画面では「—」）になることを確認する。"""
    r = stage_ratios(_counts(view_item_list=0, view_item=0, add_to_cart=3))
    # 前の段階が 0 人の先頭 3 段階は計算できない。最初の段階が 0 人なので、最初に対する割合はすべて計算できない
    assert pd.isna(r["ratio_prev"][:3]).all() and pd.isna(r["ratio_first"]).all()
    assert format_rate(r.loc[2, "ratio_prev"]) == "—"


def test_表に無い段階は0人として扱う():
    """GA に出なかったイベントが 0 人の行になることを確認する。"""
    r = stage_ratios(_counts(view_item_list=10))
    assert list(r["users"]) == [10, 0, 0, 0, 0]
    assert r.loc[1, "ratio_prev"] == 0


def test_割合は100パーセントを超えてもそのまま出す():
    """段階を飛ばす訪問者がいて 100% を超えても、値を丸めずそのまま出すことを確認する。"""
    r = stage_ratios(_counts(view_item_list=10, view_item=20))
    assert format_rate(r.loc[1, "ratio_prev"]) == "200%"


@pytest.mark.parametrize("n, low", [(0, True), (MIN_PURCHASES_FOR_TREND - 1, True), (MIN_PURCHASES_FOR_TREND, False)])
def test_購入が少ないときは傾向を読めない扱いになる(n, low):
    """購入が 5 件未満なら少ない件数の扱いになることを確認する。"""
    assert is_low_volume(n) is low


def test_イベント別の人数と回数を取り関係ないイベントは除き無いものは0で補う(monkeypatch):
    """page_view など関係ないイベントを除き、無いイベントを 0 で補うことを確認する。"""
    _use(monkeypatch, FakeClient([(["page_view"], ["99", "500"]), (["view_item"], ["7", "12"]),
                                  (["purchase"], ["1", "1"])]))
    df = lib.ga.fetch_event_counts("1", "ref", "28daysAgo")
    assert list(df["eventName"]) == ["view_item_list", "view_item", "add_to_cart", "begin_checkout", "purchase"]
    assert list(df["totalUsers"]) == [0, 7, 0, 0, 1]
    assert list(df["eventCount"]) == [0, 12, 0, 0, 1]


def test_GAの応答が空でもイベント別の表は全段階が0(monkeypatch):
    """応答が空でも落ちずに全段階 0 の表になることを確認する。"""
    _use(monkeypatch, FakeClient([]))
    df = lib.ga.fetch_event_counts("1", "ref", "28daysAgo")
    assert list(df["totalUsers"]) == [0] * 5


def test_参照元別は購入の多い順で商品ページを見た人数と購入した人数を並べる(monkeypatch):
    """参照元ごとに view_item と purchase の人数が横に並び、購入の多い順になることを確認する。"""
    _use(monkeypatch, FakeClient([
        (["google", "view_item"], ["30"]), (["google", "purchase"], ["1"]),
        (["instagram.com", "view_item"], ["10"]), (["instagram.com", "purchase"], ["3"]),
        (["(direct)", "view_item"], ["5"]), (["(direct)", "add_to_cart"], ["2"]),
    ]))
    df = lib.ga.fetch_source_funnel("1", "ref", "28daysAgo")
    assert list(df["sessionSource"]) == ["instagram.com", "google", "(direct)"]
    assert list(df["purchase"]) == [3, 1, 0]
    assert list(df["view_item"]) == [10, 30, 5]


def test_参照元別のデータが無ければ空の表で列は保つ(monkeypatch):
    """該当イベントが無いとき、空の表でも列名が保たれることを確認する。"""
    _use(monkeypatch, FakeClient([]))
    df = lib.ga.fetch_source_funnel("1", "ref", "28daysAgo")
    assert df.empty and {"sessionSource", "view_item", "purchase"} <= set(df.columns)


def test_購入の売上の合計を取り行が無ければ0(monkeypatch):
    """purchaseRevenue を取り、購入ゼロのとき 0 を返すことを確認する。"""
    client = _use(monkeypatch, FakeClient([([], ["12800.0"])]))
    assert lib.ga.fetch_purchase_revenue("1", "ref", "28daysAgo") == 12800.0
    assert [m.name for m in client.requests[0].metrics] == ["purchaseRevenue"]
    st.cache_data.clear()
    _use(monkeypatch, FakeClient([]))
    assert lib.ga.fetch_purchase_revenue("1", "ref", "28daysAgo") == 0.0


def test_使う指標と次元の名前(monkeypatch):
    """イベント別のレポートが totalUsers・eventCount と eventName を要求することを確認する。"""
    client = _use(monkeypatch, FakeClient([]))
    lib.ga.fetch_event_counts("1", "ref", "28daysAgo")
    req = client.requests[0]
    assert [d.name for d in req.dimensions] == ["eventName"]
    assert [m.name for m in req.metrics] == ["totalUsers", "eventCount"]


def test_GAが失敗したら例外を送り呼び出し側で受け止められる(monkeypatch):
    """GA の失敗が例外として伝わる（画面側が受け止めて日本語で知らせる）ことを確認する。"""
    _use(monkeypatch, FakeClient(error=RuntimeError("テスト用の失敗")))
    with pytest.raises(RuntimeError):
        lib.ga.fetch_event_counts("1", "ref", "28daysAgo")


def test_参照元別はGA側でイベント名を絞り行数の上限を大きく取る(monkeypatch):
    """参照元別のレポートが eventName の絞り込みを付けて要求することを確認する。"""
    client = _use(monkeypatch, FakeClient([]))
    lib.ga.fetch_source_funnel("1", "ref", "27daysAgo")
    req = client.requests[0]
    assert list(req.dimension_filter.filter.in_list_filter.values) == ["view_item", "purchase"]
    assert req.dimension_filter.filter.field_name == "eventName"
    assert req.limit >= 10000


def test_購入の売上は通貨をJPYで要求する(monkeypatch):
    """売上の取得が currency_code=JPY を指定することを確認する。"""
    client = _use(monkeypatch, FakeClient([([], ["1.0"])]))
    lib.ga.fetch_purchase_revenue("1", "ref", "27daysAgo")
    assert client.requests[0].currency_code == "JPY"


def test_期間の開始日は今日を含むN日になる():
    """直近 7・28・90 日の開始が 6・27・89 日前（今日を含む N 日）であることを確認する。"""
    from views.traffic import PERIODS

    assert PERIODS == {"直近7日": ("6daysAgo", 7), "直近28日": ("27daysAgo", 28), "直近90日": ("89daysAgo", 90)}


def test_人数比の注記は同じ人が進んだ割合でないと説明する():
    """注記が人数の比であること・100% 超えがあり得ることを述べていることを確認する。"""
    from lib.funnel import RATIO_NOTE

    assert "人数の比" in RATIO_NOTE and "100% を超える" in RATIO_NOTE
