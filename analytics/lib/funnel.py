"""購入の流れ（ファネル）の計算。画面（views/funnel.py）から切り出した、通信も描画も無い純粋な計算。

注意: GA4 のイベントの人数は、イベントごとに別々に数えた人数である。
「同じ人が順に進んだ割合」ではなく「各段階の人数の比」として扱う
（商品ページに直接来た人など、前の段階を通らない人もいるため、100% を超えることがある）。
"""

from __future__ import annotations

import pandas as pd

from lib.ga import FUNNEL_STAGES

# 購入がこの件数より少ないときは「傾向はまだ読めません」と出す（購入の人数の下限）
MIN_PURCHASES_FOR_TREND = 5

# 人数比の意味を説明する注記（画面の表の下に出す）
RATIO_NOTE = (
    "同じ人が順に進んだ割合ではなく、各段階の人数の比です。"
    "商品ページから直接来た人などもいるため、100% を超えることがあります。"
)


def stage_ratios(counts: pd.DataFrame) -> pd.DataFrame:
    """段階ごとの人数と、前の段階との人数比・最初の段階との人数比を計算する。

    前の段階の人数が 0 のときは比を計算せず NaN にする（0 除算を避け、画面では「—」と出す）。
    各段階の人数は別々に数えたものなので、比は 100% を超えることがある。

    Args:
        counts: fetch_event_counts の結果（列: eventName, totalUsers）

    Returns:
        段階の順に並んだ表（列: stage, event, users, ratio_prev, ratio_first）。
        ratio_prev・ratio_first は人数の比（1.0 = 100%）。先頭の段階の ratio_prev は NaN
    """
    # 1. イベント名 → 人数の辞書にする（表に無い段階は 0 人）
    # users_by_event: イベント名ごとの人数。
    users_by_event = dict(zip(counts["eventName"], counts["totalUsers"]))
    # rows: 段階ごとの結果の行（最後に表にする）。
    rows = []
    # prev: ひとつ前の段階の人数（先頭は None）。first: 最初の段階の人数（まだ決まっていないときは None）。
    prev: float | None = None
    first: float | None = None
    # 2. 段階の順に、前の段階・最初の段階との人数比を出す
    for event, label in FUNNEL_STAGES:
        # users: この段階の人数。
        users = float(users_by_event.get(event, 0))
        if first is None:
            first = users
        rows.append({
            "stage": label,
            "event": event,
            "users": int(users),
            "ratio_prev": (users / prev) if prev else float("nan"),
            "ratio_first": (users / first) if first else float("nan"),
        })
        prev = users
    # 3. 表にして返す
    return pd.DataFrame(rows)


def is_low_volume(purchase_users: float) -> bool:
    """購入が少なすぎて傾向を読めないかを返す。

    Args:
        purchase_users: 期間内に購入した人数

    Returns:
        MIN_PURCHASES_FOR_TREND 未満なら True
    """
    # 1. 下限と比べる
    return purchase_users < MIN_PURCHASES_FOR_TREND


def format_rate(rate: float) -> str:
    """人数比（1.0 = 100%）を「12%」の形にする。計算できない（NaN）ときは「—」。

    Args:
        rate: 人数比

    Returns:
        表示用の文字列
    """
    # 1. NaN は「—」、それ以外は百分率にする
    return "—" if pd.isna(rate) else f"{rate:.0%}"
