"""会員のポイントの API（members.py）と会場でのポイントの API（venue_points.py）が共用する部品。

両方の API で同じ検証をするため、上限の定数・DB 応答の確認・日時の読み取り・操作した管理者の取り出しをここにまとめている。
"""
import logging
from datetime import datetime
from typing import Any, Optional

from fastapi import HTTPException

from ..utils.ids import is_uuid

# 変数の内容: logger: モジュール名を使って記録するロガー。
logger = logging.getLogger(__name__)

# API の数値を JavaScript で正確に表せる残高の上限。
MAX_POINT_BALANCE = 9007199254740991
# 付与率の上限（基点。1000 = 10%。DB の point_settings と同じ値）
MAX_POINT_RATE_BP = 1000


def rows_strict(result: Any) -> list:
    """Supabase の応答から行のリストを取り出す。リストでなければ障害として例外にする。

    Args:
        result: execute() の戻り値

    Raises:
        ValueError: data がリストでない・辞書でない要素がある（想定外の形の）場合

    Returns:
        行（dict）のリスト
    """
    # 1. data がリストで、要素がすべて辞書のときだけ返す。それ以外は想定外として例外にする
    #    （辞書でない要素を黙って捨てると、異常な応答を「0 件」と取り違えるため）。
    # 変数の内容: data: 応答の data。
    data = getattr(result, 'data', None)
    if not isinstance(data, list) or any(not isinstance(row, dict) for row in data):
        raise ValueError('応答の形が想定外です')
    return data


def parse_timestamp(value: Any) -> Optional[datetime]:
    """DB から返った日時の文字列を、タイムゾーン付きの datetime にする。読めなければ None。

    Args:
        value: 日時の値（PostgREST は ISO 形式の文字列で返す）

    Returns:
        タイムゾーン付きの datetime。文字列でない・読めない・タイムゾーンが無いときは None
    """
    # 1. 文字列を ISO 形式として読む（末尾 Z も読める）。タイムゾーンが無ければ使わない。
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        # 変数の内容: parsed: 読んだ日時。
        parsed = datetime.fromisoformat(value.strip())
    except ValueError:
        return None
    return parsed if parsed.tzinfo is not None else None


def admin_actor_id(admin: Any) -> str:
    """require_admin の結果から、操作した管理者のユーザー ID（UUID）を取り出す（DB 関数の p_actor_id に渡す）。

    Args:
        admin: require_admin が返したユーザー情報

    Returns:
        管理者のユーザー ID

    Raises:
        HTTPException(503): ID が取れない・UUID の形でない（だれが操作したか記録できないので操作しない）
    """
    # 1. 辞書の id が UUID の形のときだけ使う
    actor = admin.get('id') if isinstance(admin, dict) else None
    if not isinstance(actor, str) or not is_uuid(actor):
        logger.error('管理者のユーザー ID を確認できませんでした')
        raise HTTPException(status_code=503, detail={'code': 'admin_unavailable', 'message': '管理者の情報を確認できません。ログインし直してください。'})
    return actor
