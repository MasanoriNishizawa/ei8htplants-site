"""購入の流れ画面：公開ショップが GA4 に送る e コマースイベントで、商品一覧から購入までの段階ごとの人数と人数比を見る。"""

import pandas as pd
import plotly.graph_objects as go
import streamlit as st

from lib.charts import SERIES, style, yen
from lib.context import get_context
from lib.funnel import MIN_PURCHASES_FOR_TREND, RATIO_NOTE, format_rate, is_low_volume, stage_ratios
from lib.ga import fetch_event_counts, fetch_purchase_revenue, fetch_source_funnel, ga_config
from views.traffic import DEFAULT_PERIOD, PERIODS, _setup_guide

# 計測を始めた日（これより前の期間にはデータが無い）。画面の注記に出す
TRACKING_START = "2026-12-20"


def render() -> None:
    """購入の流れ画面を表示する（会計年度では絞り込まない）。

    Returns:
        なし。"""
    # 1. 年度フィルターを使わないコンテキストを呼ぶ（アクセス解析と同じ。サイドバーの年度欄を出さないため）
    get_context(use_year_filter=False)
    st.title("購入の流れ")
    st.caption(f"公開ショップが Google アナリティクスに送る購入の流れのイベントで集計します（計測開始: {TRACKING_START} ごろ）。")

    # 2. 接続設定がまだなら、設定の手順を出して終わる（アクセス解析と同じ扱い）
    # cfg: GA の接続設定。problem: 足りないものの説明。
    cfg, problem = ga_config()
    if cfg is None:
        _setup_guide(problem)
        return

    # 3. 期間を選ぶ（アクセス解析と同じ選択肢）。start は GA に渡す開始日
    period = st.segmented_control("期間", list(PERIODS), default=DEFAULT_PERIOD, key="funnel_period") or DEFAULT_PERIOD
    start, _days = PERIODS[period]
    st.caption(f"{TRACKING_START} より前は計測していないため、データがありません。期間を長くしても、それ以前の分は入りません。")

    # 4. 段階ごとの人数。ここが取れなければ設定の問題とみなして画面全体で知らせる（鍵の中身は出さない）
    try:
        # counts: イベントごとの人数・回数の表。
        counts = fetch_event_counts(cfg.property_id, cfg.credentials_ref, start)
    except Exception as e:  # 権限不足・通信・上限などをまとめて受ける
        st.error(f"Google アナリティクスのデータを読み込めませんでした：{type(e).__name__}")
        st.caption("プロパティ ID と、サービスアカウントに「閲覧者」の権限を付けたかを確認してください。")
        return

    # rates: 段階ごとの人数と人数比の表。
    rates = stage_ratios(counts)
    if rates["users"].sum() == 0:
        st.info("この期間の購入の流れのデータはまだありません。計測の開始後、反映まで 1〜2 日かかることがあります。")
        return
    # purchase_users: 期間内に購入した人数。
    purchase_users = int(rates.loc[rates["event"] == "purchase", "users"].iloc[0])
    if is_low_volume(purchase_users):
        st.info(f"件数が少なく、傾向はまだ読めません（購入した人が {MIN_PURCHASES_FOR_TREND} 人未満）。")

    _funnel(rates, counts)
    _revenue(cfg, start)
    _sources(cfg, start)


def _funnel(rates: pd.DataFrame, counts: pd.DataFrame) -> None:
    """段階ごとの人数のグラフと、人数比の表を出す。

    Args:
        rates: stage_ratios の結果
        counts: fetch_event_counts の結果（回数の列を表に出す）

    Returns:
        なし。"""
    st.subheader("段階ごとの人数")
    # 1. 横棒のファネル（上が最初の段階）
    fig = go.Figure(go.Funnel(
        y=rates["stage"], x=rates["users"], marker=dict(color=SERIES[0]),
        textinfo="value", hovertemplate="%{y}<br>%{x}人<extra></extra>",
    ))
    st.plotly_chart(style(fig, height=320, yen_axis=None), width="stretch")
    # 2. 人数・回数・人数比の表
    # table: 画面に出す、段階ごとの人数・回数・人数比の表。
    table = rates.merge(counts[["eventName", "eventCount"]], left_on="event", right_on="eventName")
    st.dataframe(
        pd.DataFrame({
            "段階": table["stage"],
            "人数": table["users"].map(lambda v: f"{v:,}人"),
            "回数": table["eventCount"].map(lambda v: f"{int(v):,}回"),
            "前の段階との人数比": table["ratio_prev"].map(format_rate),
            "最初の段階との人数比": table["ratio_first"].map(format_rate),
        }),
        hide_index=True, width="stretch",
    )
    st.caption(RATIO_NOTE)


def _revenue(cfg, start: str) -> None:
    """期間内の購入の売上の合計を出す（取れなければこの部分だけ知らせる）。

    Args:
        cfg: GaConfig
        start: GA の開始日

    Returns:
        なし。"""
    st.subheader("購入の売上（GA の計測）")
    try:
        # revenue: purchase イベントの value の合計（円）。
        revenue = fetch_purchase_revenue(cfg.property_id, cfg.credentials_ref, start)
    except Exception:  # この数字が取れなくても、ほかの表は出し続ける
        st.warning("この表は表示できません（購入の売上）。時間をおいて「データを再読み込み」を押してください。")
        return
    st.metric("購入の売上の合計", yen(revenue))
    st.caption("GA の計測値です。ショップ画面の注文テーブルの売上とは別物で、広告ブロッカーや同意の拒否などで"
               "計測の取りこぼしがあり得ます。正確な売上はショップ画面を見てください。")


def _sources(cfg, start: str) -> None:
    """参照元ごとの、商品ページを見た人数と購入した人数を表で出す（取れなければこの部分だけ知らせる）。

    Args:
        cfg: GaConfig
        start: GA の開始日

    Returns:
        なし。"""
    st.subheader("参照元ごとの商品ページ閲覧と購入")
    try:
        # src: 参照元ごとの view_item・purchase の人数の表。
        src = fetch_source_funnel(cfg.property_id, cfg.credentials_ref, start)
    except Exception:
        st.warning("この表は表示できません（参照元）。時間をおいて「データを再読み込み」を押してください。")
        return
    if src.empty:
        st.caption("この期間の参照元別のデータはありません。")
        return
    st.dataframe(
        src.rename(columns={"sessionSource": "参照元", "view_item": "商品ページを見た人数", "purchase": "購入した人数"}),
        hide_index=True, width="stretch",
    )
