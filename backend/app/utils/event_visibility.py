"""イベントの公開／非公開（events.is_published）を判定する部品。

公開側の API（認証なしで見える一覧・詳細・予約・sitemap・cron のリマインドなど）は、
非公開（is_published が false）のイベントを除くために、ここの関数を使う。
列を読めない古い行（マイグレーション 028 の前）や、値が無い行は公開として扱う。
"""
from typing import Any


def is_event_published(event: dict[str, Any] | None) -> bool:
    """イベントの行が公開されているかを返す。

    Args:
        event: events テーブルの行（is_published を含まなくてもよい）

    Returns:
        is_published が false のときだけ False。列が無い・None のときは公開として True
    """
    # 1. 明示的に false のときだけ非公開とみなす（列が無い・None は公開のまま）。
    if event is None:
        return False
    return event.get('is_published') is not False


def only_published(events: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """イベントの行のうち、公開されているものだけを順序を保って返す。

    Args:
        events: events テーブルの行のリスト

    Returns:
        公開されている行だけのリスト
    """
    # 1. 非公開の行を除く。
    return [e for e in events if is_event_published(e)]
