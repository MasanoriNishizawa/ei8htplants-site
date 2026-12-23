"""会員（購入者）の API と、管理画面の会員の API（段階 2-1。migrations/038_members.sql）。

会員の API（/api/members/me...）:
- POST  /api/members/me/initialize        会員登録の確定（members の行を作る。再実行可。退会済みは 409）
- GET   /api/members/me                   会員情報
- PATCH /api/members/me                   会員情報の更新（送った項目だけ。取得時の updated_at が必須。食い違えば 409）
- GET   /api/members/me/orders            購入履歴の一覧（ページ送り）
- GET   /api/members/me/points            ポイント残高・有効期限・機能のスイッチ（購入画面がポイントの欄を出すかに使う）
- GET   /api/members/me/points/history    ポイントの履歴（本人の台帳。新しい順。種類・増減・増減後の残高・日時だけ。
                                          会場での付与 venue_grant・取り消し venue_revoke（042）、
                                          会場での使用 venue_use・使用の戻し venue_use_refund（043）も含む）
- GET   /api/members/me/orders/{order_id} 購入履歴の詳細（本人の注文だけ。他人の注文は 404）
- POST  /api/members/me/card-token        会員証 QR の一時トークンの発行（有効期限 5 分。DB 関数で有効な会員かを確かめて保存）。
                                          本文 {"use_points"} で会場で使うポイントを結びつけられる（043。使用つきは 2 分）
- POST  /api/members/me/withdraw          退会（直近 5 分以内にパスワードでログインし直したトークンが必要）

管理者の API（/api/admin/members...）:
- POST /api/admin/members/search             会員一覧（本文 {q, page}。メール・氏名・フリガナで検索。注文数・最終購入日つき）。
                                             検索語にメール・氏名が入るので、アクセスログに残る URL のクエリでは受け取らない
- GET  /api/admin/members/deletions          Auth のユーザー削除が済んでいない退会の件数
- POST /api/admin/members/deletions/retry    Auth のユーザー削除の再試行
- GET  /api/admin/members/{user_id}          会員の詳細と注文の一覧
- GET  /api/admin/members/{user_id}/points   会員のポイント残高・期限（管理者のみ）
- GET  /api/admin/members/{user_id}/points/history  会員のポイントの履歴（理由・操作した管理者も返す）
- POST /api/admin/members/{user_id}/points/adjust   会員のポイントの手動調整（DB 関数 point_admin_adjust）
- GET  /api/admin/points/settings            ポイントの設定（スイッチ・付与率・確保中の数・変更履歴）
- PUT  /api/admin/points/settings            ポイントの設定の変更（DB 関数 point_set_rate・point_set_enabled）

守っていること:
- 会員の API の行は、検証済みトークンのユーザー ID（require_confirmed_member が返す id）だけで絞る。
  入力の ID で他人の行を読み書きさせない。購入履歴は注文 ID と member_id の両方で絞る
- 返す列を限定する（checkout_id・Square の決済 ID・通知の内部状態は返さない）
- メール・トークン・QR の値・例外の原文をログやエラー文に出さない（例外は型名と、あればエラーコードだけ。error_summary・_auth_error_summary）
- 応答のキャッシュは main.py の cache_control が「Authorization 付きの API は no-store」にする
"""
import base64
import hashlib
import json
import logging
import secrets
import time
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Optional

from fastapi import APIRouter, Body, Depends, Header, HTTPException, Query, Request, Response
from fastapi.routing import APIRoute
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, ValidationError, field_validator, model_validator

from ..auth import (
    AuthApiError,
    is_withdrawn_row,
    AuthUnavailableError,
    AuthUser,
    _auth_error_summary,
    _single_row_or_none,
    _user_attr,
    is_admin_account_for_deletion,
    require_admin,
    require_confirmed_account,
    require_confirmed_member,
)
from ..db import admin_supabase
from ..rate_limit import admin_points_summary_limiter, client_ip, member_card_limiter, member_limiter, member_write_limiter
from ..utils.errors import error_summary
from ..utils.ids import is_uuid
from .orders import _CARRIER_TRACKING_URL, _order_no

# 変数の内容: logger: モジュール名を使って記録するロガー。
logger = logging.getLogger(__name__)

# 会員の API のルーター（/api/members）
router = APIRouter(prefix='/members', tags=['members'])
# 管理者の会員の API のルーター（/api/admin/members）
admin_router = APIRouter(prefix='/admin/members', tags=['admin-members'])
# 管理者のポイントの設定の API のルーター（/api/admin/points）
points_admin_router = APIRouter(prefix='/admin/points', tags=['admin-points'])

# 会員の情報を入れる表・会員証のトークンの表・退会の記録の表（038 で作る）
_MEMBERS_TABLE = 'members'
_CARD_TOKENS_TABLE = 'member_card_tokens'
_DELETIONS_TABLE = 'member_deletions'

# 会員情報として返す・更新できる列（注文 API の列名と長さに合わせる。購入画面へそのまま入れられる）
#   name → 注文の customer_name、phone → 注文の customer_phone、それ以外は注文と同じ列名
_PROFILE_FIELDS = ('name', 'name_kana', 'phone', 'postal_code', 'prefecture', 'city', 'address_line1', 'address_line2')
# members から読む列（会員情報の応答に使う）
_PROFILE_SELECT = 'user_id, ' + ', '.join(_PROFILE_FIELDS) + ', created_at, updated_at, withdrawn_at'
# members の行に必ずある列（無ければ想定外の応答として 503。withdrawn_at が無い行を「退会していない」と取り違えない）
_PROFILE_REQUIRED = (*_PROFILE_FIELDS, 'created_at', 'updated_at', 'withdrawn_at')

# 会員証のトークンの有効期限（秒）。5 分
CARD_TOKEN_TTL_SECONDS = 300
# 会場で使うポイントを結びつけた会員証のトークンの有効期限（秒）。2 分（043。DB の venue_use_config と同じ値。
# 使う量に同意した QR を長く残さないため短くする）
CARD_TOKEN_USE_TTL_SECONDS = 120
# 会場で使うポイントの単位（100 の倍数だけ使える。043。DB の venue_use_config の use_unit と同じ値）
CARD_USE_POINTS_UNIT = 100
# API の数値を JavaScript で正確に表せる残高の上限。
MAX_POINT_BALANCE = 9007199254740991
# 会員証のトークンの乱数のバイト数（32 バイト = 256 ビット）
_CARD_TOKEN_BYTES = 32

# 退会の再認証: パスワードでログインしてから何秒以内のトークンなら受け付けるか（5 分）
REAUTH_MAX_AGE_SECONDS = 300
# 再認証の時刻の判定で許す時計のずれ（秒）。Supabase とこのサーバーの時計の差を吸収する
_REAUTH_CLOCK_SKEW_SECONDS = 60

# 会員の購入履歴の 1 ページの件数
MEMBER_ORDERS_PAGE_SIZE = 20
# ポイントの履歴の 1 ページの件数（会員・管理者とも）
POINT_HISTORY_PAGE_SIZE = 20
# 管理画面のポイントの設定で返す、設定の変更履歴の件数
POINT_SETTINGS_HISTORY_LIMIT = 20
# 管理者の手動調整の 1 回の上限（DB 関数 point_admin_adjust と同じ値。入力の段階でも 422 にする）
MAX_POINT_ADJUST = 100_000
# 付与率の上限（基点。1000 = 10%。DB の point_settings と同じ値）
MAX_POINT_RATE_BP = 1000
# 管理画面の会員一覧の 1 ページの件数
ADMIN_MEMBERS_PAGE_SIZE = 20
# 管理画面の会員詳細に出す注文の最大件数
ADMIN_MEMBER_ORDERS_LIMIT = 200
# Auth のユーザー削除の再試行で、1 回に処理する件数の上限
DELETION_RETRY_BATCH = 50
# ページ番号の上限（大きすぎる OFFSET で DB に負担をかけない）
_MAX_PAGE = 1000

# 購入履歴の一覧で返す注文の列（内部情報は返さない）
_MEMBER_ORDER_LIST_SELECT = (
    'id, created_at, status, subtotal, shipping_fee, total, delivery_method, event_name, '
    'points_used, points_awarded, order_items(product_name, price, quantity)'
)
# 購入履歴の詳細で返す注文の列（checkout_id・square_payment_id・cod_notification_state・cod_shipping_notified_at は返さない）
_MEMBER_ORDER_DETAIL_SELECT = (
    'id, created_at, status, subtotal, shipping_fee, total, delivery_method, event_name, '
    'points_used, points_awarded, pickup_code, cod_shipping_fee, carrier, tracking_number, customer_name, customer_email, customer_phone, postal_code, '
    'prefecture, city, address_line1, address_line2, note, order_items(product_name, price, quantity)'
)
# 管理画面の会員詳細で返す注文の列
_ADMIN_MEMBER_ORDER_SELECT = 'id, created_at, status, total, delivery_method, event_name'

# DB の障害で会員情報を扱えなかったときの応答（例外の原文は出さない）
_UNAVAILABLE_DETAIL = {'code': 'member_unavailable', 'message': 'いまは会員情報を確認できません。時間をおいてもう一度お試しください。'}
# Auth のユーザー削除の結果（delete_auth_user_safely の戻り値）
#   done: 消した（またはもういないと確かめた）・pending: 消せなかった／確かめられなかった（削除待ちに残す）
#   skipped_admin: 管理者のアカウントなので消さなかった（削除待ちに残す。手作業で確かめる）
DELETION_DONE = 'done'
DELETION_PENDING = 'pending'
DELETION_SKIPPED_ADMIN = 'skipped_admin'

# 他人の注文・存在しない注文のときの応答（他人の注文があるかどうかも分からないようにする）
_ORDER_NOT_FOUND_DETAIL = {'code': 'order_not_found', 'message': '注文が見つかりません。'}


def _unavailable() -> HTTPException:
    """DB の障害で会員情報を扱えなかったときの 503 を作る。

    Returns:
        detail が _UNAVAILABLE_DETAIL の HTTPException(503)
    """
    # 1. 決まった文言の 503 を作って返す（投げるのは呼び出し側）。
    return HTTPException(status_code=503, detail=_UNAVAILABLE_DETAIL)


def _summary_unavailable() -> HTTPException:
    """ポイント概要（GET /api/admin/points/summary）を DB の障害で作れなかったときの 503 を作る。

    会員の API の _unavailable（code=member_unavailable）は、会場付与の API などで「会員が退会済み」の理由コードとしても
    使っており、画面が取り違えるおそれがあるので、概要では専用のコード summary_unavailable を使う
    （venue_points.py の venue_unavailable と同じ流儀）。例外の原文は出さない。

    Returns:
        HTTPException(503)。detail は {'code': 'summary_unavailable', 'message': 決まった文言}
    """
    # 1. 決まった文言の 503 を作って返す（投げるのは呼び出し側）。
    return HTTPException(status_code=503, detail={
        'code': 'summary_unavailable', 'message': 'いまはポイントの概要を読み込めません。時間をおいてもう一度お試しください。',
    })


def _member_error(status: int, code: str, message: str) -> HTTPException:
    """会員 API の 4xx を {code, message} の形で作る。

    Args:
        status: HTTP ステータス
        code: 機械が読む識別子
        message: 利用者に見せる日本語の文言（メール・トークンの値は入れない）

    Returns:
        HTTPException
    """
    # 1. 決まった形の detail で例外を作って返す。
    return HTTPException(status_code=status, detail={'code': code, 'message': message})


def _rows(result: Any) -> list:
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


def _profile_response(row: dict, email: Optional[str]) -> dict:
    """members の行から、会員情報の応答を作る（返す列を限定する）。

    Args:
        row: members の行
        email: 検証済みトークンのメールアドレス（表示用。members には保存しない）

    Returns:
        {'email', 'name', 'name_kana', 'phone', 'postal_code', 'prefecture', 'city',
         'address_line1', 'address_line2', 'created_at', 'updated_at'}
    """
    # 1. 会員情報の列と、表示用のメール・日時だけを返す。
    return {
        'email': email,
        **{field: row.get(field) for field in _PROFILE_FIELDS},
        'created_at': row.get('created_at'),
        'updated_at': row.get('updated_at'),
    }


def _load_profile_row(user_id: str) -> Optional[dict]:
    """members から本人の行（会員情報の列つき）を読む。

    Args:
        user_id: 検証済みトークンのユーザー ID

    Raises:
        HTTPException(503): DB の障害

    Returns:
        行。無ければ None
    """
    # 1. 主キー（ユーザー ID）で 1 件だけ読み、応答を厳しく確かめる（空のリストだけが「無い」。
    #    ID が違う・必要な列が無い・2 行以上などは 503）。障害も 503。
    try:
        # 変数の内容: result: members の検索結果。
        result = admin_supabase.table(_MEMBERS_TABLE).select(_PROFILE_SELECT).eq('user_id', user_id).limit(1).execute()
        # 変数の内容: row: 本人の行（無ければ None）。
        row = _single_row_or_none(getattr(result, 'data', None), user_id, _PROFILE_REQUIRED)
        if row is not None:
            _check_profile_row(row)
        return row
    except Exception as e:
        logger.error('members の読み込みに失敗しました: %s', error_summary(e))
        raise _unavailable() from None


def _parse_timestamp(value: Any) -> Optional[datetime]:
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


def _check_profile_row(row: dict) -> None:
    """members の行の値を確かめる（updated_at が有効な日時であること・withdrawn_at が想定内の値であること）。

    updated_at は次の PATCH の expected_updated_at に使うので、日時として読めない値を画面に渡さない。

    Args:
        row: members の行（_PROFILE_REQUIRED の列がそろっていること）

    Raises:
        ValueError: updated_at が日時として読めない・withdrawn_at が想定外の値の場合
    """
    # 1. updated_at が日時か、withdrawn_at が想定内か（is_withdrawn_row が例外を投げないか）を確かめる。
    if _parse_timestamp(row.get('updated_at')) is None:
        raise ValueError('updated_at が日時ではありません')
    is_withdrawn_row(row)


def _withdrawn(row: dict) -> bool:
    """members の行が退会済みかを返す。値が想定外なら 503 にする。

    Args:
        row: members の行

    Raises:
        HTTPException(503): withdrawn_at が想定外の値の場合

    Returns:
        退会済みなら True
    """
    # 1. 共通の判定を使い、想定外の値は 503 にする。
    try:
        return is_withdrawn_row(row)
    except ValueError:
        logger.error('members の withdrawn_at が想定外の値でした')
        raise _unavailable() from None


def _clean_text(v: Optional[str]) -> Optional[str]:
    """入力の文字列の前後の空白を除き、空なら None にする。

    Args:
        v: 入力の値（None 可）

    Returns:
        前後の空白を除いた文字列。空・None なら None
    """
    # 1. None はそのまま、文字列は前後の空白を除いて空なら None。
    if v is None:
        return None
    # 変数の内容: s: 前後の空白を除いた文字列。
    s = v.strip()
    return s or None


class MemberProfilePatch(BaseModel):
    """会員情報の更新の入力。送った項目だけを更新する（送らない項目は変えない）。空文字は「消す」（NULL）。

    長さの上限は注文 API（routes/orders.py の OrderBody）に合わせる。フリガナは注文に無いので氏名と同じ 100 文字。
    expected_updated_at（会員情報を取得したときの updated_at）は必須。別のタブ・端末で先に更新されていたら 409 にして、
    古いフォームの内容で新しい変更（住所など）を上書きしない。
    """

    # 知らない項目（user_id・withdrawn_at など）は 422 にする（本人の行の別の列を書き換えさせない）
    model_config = ConfigDict(extra='forbid')

    # 会員情報を取得したとき（GET /api/members/me・initialize・前回の PATCH の応答）の updated_at。
    # タイムゾーン付きの日時（ISO 形式）でなければ 422。DB の updated_at と一致したときだけ更新する
    expected_updated_at: AwareDatetime

    @field_validator('expected_updated_at', mode='before')
    @classmethod
    def _expected_must_be_text(cls, v: object) -> object:
        """expected_updated_at は文字列（ISO 形式）だけを受け付ける。

        pydantic は数値を UNIX 秒の日時として受け付けてしまうため、日時に変換する前に文字列以外を 422 にする。

        Args:
            v: 送られてきた値（変換前）

        Returns:
            文字列ならそのまま（このあと AwareDatetime として検証される）

        Raises:
            ValueError: 文字列でないとき（FastAPI が 422 にする）
        """
        # 1. 文字列以外（数値・真偽値・null など）は、日時に変換させずに断る
        if not isinstance(v, str):
            raise ValueError('expected_updated_at は日時の文字列で送ってください')
        return v

    @field_validator('expected_updated_at')
    @classmethod
    def _expected_in_range(cls, v: datetime) -> datetime:
        """expected_updated_at を UTC にそろえ、1 マイクロ秒を足せる範囲かを確かめる。

        日時の上限・下限の近く（例 '9999-12-31T23:59:59.999999Z'・'0001-01-01T00:00:00+09:00'）は、
        UTC への変換や 1 マイクロ秒の加算で例外になり 500 になるので、ここで 422 にする。

        Args:
            v: 入力の日時（タイムゾーン付き）

        Returns:
            UTC にそろえた日時

        Raises:
            ValueError: UTC に変換できない・1 マイクロ秒を足せない場合（422 になる）
        """
        # 1. UTC に変換し、1 マイクロ秒を足してみる。どちらかで範囲を超えたら不正。
        try:
            # 変数の内容: utc: UTC にそろえた日時。
            utc = v.astimezone(timezone.utc)
            utc + timedelta(microseconds=1)
        except (OverflowError, ValueError):
            raise ValueError('expected_updated_at が扱える日時の範囲外です') from None
        return utc

    # 氏名（注文の customer_name と同じ 100 文字まで）
    name: Optional[str] = Field(default=None, max_length=100)
    # フリガナ（100 文字まで）
    name_kana: Optional[str] = Field(default=None, max_length=100)
    # 電話番号（注文の customer_phone と同じ 30 文字まで）
    phone: Optional[str] = Field(default=None, max_length=30)
    # 郵便番号（10 文字まで）
    postal_code: Optional[str] = Field(default=None, max_length=10)
    # 都道府県（10 文字まで。送料の表にあるかは注文のときに確かめる）
    prefecture: Optional[str] = Field(default=None, max_length=10)
    # 市区町村（100 文字まで）
    city: Optional[str] = Field(default=None, max_length=100)
    # 番地（200 文字まで）
    address_line1: Optional[str] = Field(default=None, max_length=200)
    # 建物名・部屋番号（200 文字まで）
    address_line2: Optional[str] = Field(default=None, max_length=200)

    @field_validator(*_PROFILE_FIELDS)
    @classmethod
    def _strip(cls, v: Optional[str]) -> Optional[str]:
        """前後の空白を除き、空なら None にそろえる。

        Args:
            v: 入力の値

        Returns:
            整えた値
        """
        # 1. 共通の整え方を使う。
        return _clean_text(v)


# ============================================================
# 会員の API
# ============================================================

@router.post('/me/initialize')
def initialize_member(request: Request, user: AuthUser = Depends(require_confirmed_account)) -> dict:
    """会員登録を確定する（members の行を作る）。メール確認のあと、フロントが最初に呼ぶ。

    再実行してよい（行があれば何もしない）。退会済みの行は復活させない（409）。
    Auth のトリガーは使わない（管理者まで登録される・トリガーの障害が Auth の登録を止めるため）。

    Args:
        request: 回数制限に使う送り元の IP を読むためのリクエスト
        user: 検証済み・メール確認済み・管理者でないアカウント

    Returns:
        会員情報（_profile_response の形）

    Raises:
        HTTPException(401・403・503): require_confirmed_account と同じ
        HTTPException(409): 退会済みのアカウント（code=member_withdrawn）
        HTTPException(429): 回数制限
        HTTPException(503): DB の障害
    """
    # 1. 回数制限（IP ごと）。
    member_write_limiter.check(client_ip(request))
    # 2. 行が無ければ作る（あれば何もしない。退会済みの行も変えない）。
    try:
        admin_supabase.table(_MEMBERS_TABLE).upsert(
            {'user_id': user['id']}, on_conflict='user_id', ignore_duplicates=True,
        ).execute()
    except Exception as e:
        logger.error('members の行の作成に失敗しました: %s', error_summary(e))
        raise _unavailable() from None
    # 3. 行を読み直す。退会済みなら 409。
    # 変数の内容: row: 本人の members の行。
    row = _load_profile_row(user['id'])
    if row is None:
        logger.error('members の行を作ったのに読めませんでした')
        raise _unavailable()
    if _withdrawn(row):
        raise _member_error(409, 'member_withdrawn', 'このアカウントは退会済みです。')
    return _profile_response(row, user['email'])


@router.get('/me')
def get_me(request: Request, user: AuthUser = Depends(require_confirmed_member)) -> dict:
    """本人の会員情報を返す。

    Args:
        request: 回数制限に使う送り元の IP を読むためのリクエスト
        user: 確認済みの会員

    Returns:
        会員情報（_profile_response の形）

    Raises:
        HTTPException(401・403・503): require_confirmed_member と同じ
        HTTPException(429): 回数制限
    """
    # 1. 回数制限（IP ごと）。
    member_limiter.check(client_ip(request))
    # 2. 本人の行を読む（認証のあとに退会された場合は 403）。
    # 変数の内容: row: 本人の members の行。
    row = _load_profile_row(user['id'])
    if row is None or _withdrawn(row):
        raise _member_error(403, 'member_withdrawn', 'この会員は退会済みです。')
    return _profile_response(row, user['email'])


@router.patch('/me')
def update_me(body: MemberProfilePatch, request: Request, user: AuthUser = Depends(require_confirmed_member)) -> dict:
    """本人の会員情報を更新する（送った項目だけ）。

    Args:
        body: 更新する項目（送らない項目は変えない。空文字は消す）
        request: 回数制限に使う送り元の IP を読むためのリクエスト
        user: 確認済みの会員

    Returns:
        更新後の会員情報（_profile_response の形）

    Raises:
        HTTPException(401・403・503): require_confirmed_member と同じ
        HTTPException(403): 更新の時点で退会済みだった（code=member_withdrawn）
        HTTPException(409): expected_updated_at が今の updated_at と違う（別のタブ・端末で先に更新された。code=member_conflict）
        HTTPException(422): 長さの上限を超えた・知らない項目がある・expected_updated_at が無い・形が違う
        HTTPException(429): 回数制限
        HTTPException(503): DB の障害
    """
    # 1. 回数制限（IP ごと）。
    member_limiter.check(client_ip(request))
    # 2. 送られた項目だけを集める（expected_updated_at は条件なので含めない）。
    # 変数の内容: values: 更新する列と値、expected: 取得時の updated_at（UTC）。
    values = {field: getattr(body, field) for field in body.model_fields_set if field in _PROFILE_FIELDS}
    expected = body.expected_updated_at
    if not values:
        # 2-1. 更新する項目が無ければ、今の情報を返す（何も書き換えないので、updated_at の照合はしない）
        # 変数の内容: current: 本人の今の members の行。
        current = _load_profile_row(user['id'])
        if current is None or _withdrawn(current):
            raise _member_error(403, 'member_withdrawn', 'この会員は退会済みです。')
        return _profile_response(current, user['email'])
    # 3. 新しい updated_at は、取得時の値より必ず後にする（時計が戻っても、次の照合で古い値と一致しないように）。
    # 変数の内容: new_updated_at: 保存する updated_at。
    new_updated_at = max(datetime.now(timezone.utc), expected + timedelta(microseconds=1))
    values['updated_at'] = new_updated_at.isoformat()
    # 4. 本人の・退会していない・updated_at が取得時と同じ行だけを更新する（照合と更新を 1 つの UPDATE で行う）。
    try:
        # 変数の内容: result: 更新の結果（data に更新した行）。
        result = (
            admin_supabase.table(_MEMBERS_TABLE).update(values)
            .eq('user_id', user['id']).is_('withdrawn_at', 'null')
            .eq('updated_at', _timestamp_param(expected)).execute()
        )
    except Exception as e:
        logger.error('members の更新に失敗しました: %s', error_summary(e))
        raise _unavailable() from None
    # 5. 更新の結果を厳しく確かめる。正しい 1 行（ID 一致・必要な列がそろう・updated_at が日時・退会していない）なら成功。
    #    空のリストなら 6 へ。不完全な行・ID の不一致・2 行以上・updated_at が日時でないなどは 503。
    try:
        # 変数の内容: row: 更新後の本人の行（更新されなければ None）。
        row = _single_row_or_none(getattr(result, 'data', None), user['id'], _PROFILE_REQUIRED)
        if row is not None:
            _check_profile_row(row)
            if is_withdrawn_row(row):
                raise ValueError('更新した行が退会済みです')
    except ValueError:
        logger.error('members の更新の応答が想定外の形でした')
        raise _unavailable() from None
    if row is not None:
        return _profile_response(row, user['email'])
    # 6. 更新できなかった理由を読み直して分ける。退会済み（または行が無い）なら 403、それ以外は先に更新されたので 409。
    # 変数の内容: current: 本人の今の members の行。
    current = _load_profile_row(user['id'])
    if current is None or _withdrawn(current):
        raise _member_error(403, 'member_withdrawn', 'この会員は退会済みです。')
    raise _member_error(409, 'member_conflict', '会員情報がほかの画面で更新されています。ページを読み込み直してから、もう一度保存してください。')


def _timestamp_param(value: datetime) -> str:
    """日時を、PostgREST の検索条件に渡す文字列（UTC・マイクロ秒まで・末尾 Z）にする。

    '+00:00' の '+' は URL のクエリで空白と読まれることがあるため、'Z' の形にする。

    Args:
        value: タイムゾーン付きの日時

    Returns:
        例 '2026-12-20T14:36:37.409353Z'
    """
    # 1. UTC にそろえてマイクロ秒まで書く。
    return value.astimezone(timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.%fZ')


def _member_order_summary(row: dict) -> dict:
    """購入履歴の一覧の 1 件を作る（返す列を限定する）。

    Args:
        row: orders の行（明細 order_items を含む）

    Returns:
        {'id', 'order_no', 'created_at', 'status', 'subtotal', 'shipping_fee', 'total',
         'delivery_method', 'event_name', 'points_used': 使ったポイント, 'points_awarded': 付与されたポイント,
         'items': [{'product_name', 'price', 'quantity'}]}
    """
    # 1. 注文の列と明細を、決まった項目だけ取り出す。
    # 変数の内容: items: 明細のリスト（想定外の形なら空）。
    items = row.get('order_items') if isinstance(row.get('order_items'), list) else []
    return {
        'id': row.get('id'),
        'order_no': _order_no(row['id']) if isinstance(row.get('id'), str) else None,
        'created_at': row.get('created_at'),
        'status': row.get('status'),
        'subtotal': row.get('subtotal'),
        'shipping_fee': row.get('shipping_fee'),
        'total': row.get('total'),
        'delivery_method': row.get('delivery_method'),
        'event_name': row.get('event_name'),
        # ポイントの使用・付与（orders の列。古い注文・列が無い行は None）
        'points_used': row.get('points_used'),
        'points_awarded': row.get('points_awarded'),
        'items': [
            {'product_name': i.get('product_name'), 'price': i.get('price'), 'quantity': i.get('quantity')}
            for i in items if isinstance(i, dict)
        ],
    }


def _point_balance(user_id: str) -> dict:
    """会員のポイント残高を DB 関数 point_get_balance で読む（書かない）。口座が無ければ残高 0。

    point_get_balance は、期限切れで残高が正なら 0 を返す（失効の記録は次に残高を変える DB 関数が書く）。
    負の残高（キャンセルで付与を取り消したとき）はそのまま返す。

    Args:
        user_id: 認証済みの会員本人、または管理者が選んだ会員の ID

    Returns:
        {'balance': 使える残高（負もある）, 'expires_at': 有効期限（無ければ None）,
         'last_purchase_at': 最後の購入の日時（無ければ None）, 'expired': 期限切れか}

    Raises:
        HTTPException(503): DB の障害・想定外の応答（0 と取り違えない）
    """
    try:
        # 1. 関数を呼ぶ（0 行なら口座が無い）
        data = admin_supabase.rpc('point_get_balance', {'p_member_id': user_id}).execute().data
        rows = data if isinstance(data, list) else [data] if isinstance(data, dict) else None
        if rows is None or any(not isinstance(r, dict) for r in rows) or len(rows) > 1:
            raise ValueError('ポイント残高の応答が不正です')
        if not rows:
            return {'balance': 0, 'expires_at': None, 'last_purchase_at': None, 'expired': False}
        # 2. 値の形を確かめる（残高は JavaScript で正確に扱える範囲の整数。日時は読める形。期限切れは真偽値）
        row = rows[0]
        balance, expiry, last_purchase = row.get('balance'), row.get('expires_at'), row.get('last_purchase_at')
        expired = row.get('expired')
        if (type(balance) is not int or not -MAX_POINT_BALANCE <= balance <= MAX_POINT_BALANCE
                or (expiry is not None and _parse_timestamp(expiry) is None)
                or (last_purchase is not None and _parse_timestamp(last_purchase) is None)
                or (balance > 0 and expiry is None) or not isinstance(expired, bool)):
            raise ValueError('ポイント残高の値が不正です')
        return {'balance': balance, 'expires_at': expiry, 'last_purchase_at': last_purchase, 'expired': expired}
    except Exception as e:
        logger.error('ポイント残高を確認できませんでした: %s', error_summary(e))
        raise _unavailable() from None


def _point_settings_row() -> dict:
    """ポイントの設定（point_settings の 1 行）を読む。行が無ければ OFF・率 0（DB 関数と同じ扱い）。

    Returns:
        {'enabled': スイッチ, 'rate_bp': 付与率, 'updated_at': 最後に変えた日時, 'updated_by': 変えた管理者の ID}

    Raises:
        HTTPException(503): DB の障害・想定外の応答（OFF と取り違えない）
    """
    try:
        # 1. id = 1 の行を読む
        rows = _rows(admin_supabase.table('point_settings').select('enabled, rate_bp, updated_at, updated_by')
                     .eq('id', 1).limit(1).execute())
        if not rows:
            return {'enabled': False, 'rate_bp': 0, 'updated_at': None, 'updated_by': None}
        # 2. 値の形を確かめる
        row = rows[0]
        enabled, rate = row.get('enabled'), row.get('rate_bp')
        if not isinstance(enabled, bool) or type(rate) is not int or not 0 <= rate <= MAX_POINT_RATE_BP:
            raise ValueError('ポイントの設定の値が不正です')
        return {'enabled': enabled, 'rate_bp': rate, 'updated_at': row.get('updated_at'), 'updated_by': row.get('updated_by')}
    except Exception as e:
        logger.error('ポイントの設定を確認できませんでした: %s', error_summary(e))
        raise _unavailable() from None


def _point_history(user_id: str, page: int, columns: str, keys: tuple[str, ...]) -> dict:
    """会員のポイントの台帳（point_ledger）を新しい順に 1 ページ分読む。

    台帳には注文 ID を持たない（退会で切った注文との結びつきを戻せないようにするため）。
    1 件多く読んで、次のページがあるかを決める（全件数は数えない）。

    Args:
        user_id: 会員の ID（会員 API では検証済みトークンの ID だけを渡す）
        page: ページ番号（1 から）
        columns: 読む列（会員と管理者で変える）
        keys: 応答に入れる列

    Returns:
        {'items': [行], 'page': ページ番号, 'page_size': 1 ページの件数, 'has_more': 次のページがあるか}

    Raises:
        HTTPException(503): DB の障害・想定外の応答
    """
    # 1. 1 ページ分 + 1 件を新しい順（同じ日時なら ID の大きい順）に読む
    offset = (page - 1) * POINT_HISTORY_PAGE_SIZE
    try:
        rows = _rows(
            admin_supabase.table('point_ledger').select(columns).eq('member_id', user_id)
            .order('created_at', desc=True).order('id', desc=True)
            .range(offset, offset + POINT_HISTORY_PAGE_SIZE).execute()
        )
    except Exception as e:
        logger.error('ポイントの履歴を読めませんでした: %s', error_summary(e))
        raise _unavailable() from None
    # 2. 返す列を限定し、次のページの有無を付ける
    return {
        'items': [{k: r.get(k) for k in keys} for r in rows[:POINT_HISTORY_PAGE_SIZE]],
        'page': page,
        'page_size': POINT_HISTORY_PAGE_SIZE,
        'has_more': len(rows) > POINT_HISTORY_PAGE_SIZE,
    }


# 会員の履歴で返す列（個人情報・理由・操作した管理者は含めない。会場での付与 venue_grant・venue_revoke（042）、
# 使用 venue_use・使用の戻し venue_use_refund（043）も種類として返すが、操作した管理者の ID（actor_id）と理由は返さない。
# 種類は台帳の値をそのまま返す（ここで種類を絞っていないので、新しい種類が増えても返し方は変えなくてよい）
_MEMBER_HISTORY_KEYS = ('kind', 'delta', 'balance_after', 'created_at')
# 管理者の履歴で返す列（理由・操作した管理者の ID も返す）
_ADMIN_HISTORY_KEYS = ('id', 'kind', 'delta', 'balance_after', 'reason', 'actor_id', 'created_at')


@router.get('/me/points')
def get_my_points(request: Request, user: AuthUser = Depends(require_confirmed_member)) -> dict:
    """認証済みの会員本人のポイント残高・有効期限と、ポイント機能のスイッチを返す。

    Args:
        request: 回数制限に使う送り元の IP を読むためのリクエスト
        user: 確認済みの会員（行はこの ID だけで絞る）

    Returns:
        {'balance': 使える残高（期限切れで正なら 0。負はそのまま）, 'expires_at': 有効期限（無ければ null）,
         'enabled': ポイント機能のスイッチ（購入画面がポイントの欄を出すかを決める）}

    Raises:
        HTTPException(401・403・503): require_confirmed_member と同じ
        HTTPException(429): 回数制限
        HTTPException(503): DB の障害（code=member_unavailable）
    """
    # 1. 回数制限（IP ごと）
    member_limiter.check(client_ip(request))
    # 2. 残高とスイッチを読んで返す
    balance = _point_balance(user['id'])
    settings = _point_settings_row()
    return {'balance': balance['balance'], 'expires_at': balance['expires_at'], 'enabled': settings['enabled']}


def get_public_point_status(request: Request, response: Response) -> dict:
    """未ログインの購入画面が「ログインするとポイントが貯まります」を出すか決めるための、公開の設定を返す。

    認証なしで呼べる。返すのは機能のスイッチと付与率だけ（個人情報・更新者・日時などは返さない）。
    設定を読めないときは enabled=false を返さず 503 にする（画面は案内を出さないだけで、購入には影響しない）。

    Args:
        request: 回数制限に使う送り元の IP を読むためのリクエスト
        response: キャッシュ不可のヘッダーを付けるための応答

    Returns:
        {'enabled': ポイント機能のスイッチ, 'rate_bp': 付与率（1 = 0.01%）}

    Raises:
        HTTPException(429): 回数制限
        HTTPException(503): DB の障害（code=member_unavailable）
    """
    # 1. 回数制限（IP ごと。認証なしなので必ず付ける）
    member_limiter.check(client_ip(request))
    # 2. 設定の変更がすぐ画面に出るよう、キャッシュさせない（main.py の cache_control は明示された no-store を尊重する）
    response.headers['Cache-Control'] = 'no-store'
    # 3. 設定を読み（失敗は 503）、公開してよい 2 項目だけを返す
    settings = _point_settings_row()
    return {'enabled': settings['enabled'], 'rate_bp': settings['rate_bp']}


# 公開の GET /api/points/status を、既存の router（prefix が /members）の外のパスに載せる。
# 理由: ルーターの総数を増やさない（router_registry の登録数を保つ）ため。add_api_route は router の prefix を
# 付けてしまうので、APIRoute を直接作って routes に足す（include_router が /api を付けて登録する）
router.routes.append(APIRoute('/points/status', get_public_point_status, methods=['GET'], tags=['points']))


@router.get('/me/points/history')
def get_my_point_history(request: Request, page: int = Query(1, ge=1, le=_MAX_PAGE),
                         user: AuthUser = Depends(require_confirmed_member)) -> dict:
    """認証済みの会員本人のポイントの履歴を新しい順に返す（台帳の行。個人情報は含めない）。

    Args:
        request: 回数制限に使う送り元の IP を読むためのリクエスト
        page: ページ番号（1 から。1 ページ POINT_HISTORY_PAGE_SIZE 件）
        user: 確認済みの会員（台帳はこの ID だけで絞る）

    Returns:
        {'items': [{'kind': 種類（hold・release・grant・revoke・refund・expire・adjust・
                             venue_grant＝会場での付与・venue_revoke＝会場での付与の取り消し・
                             venue_use＝会場での使用・venue_use_refund＝会場での使用の戻し）, 'delta': 増減,
                    'balance_after': 増減後の残高, 'created_at': 日時}],
         'page', 'page_size', 'has_more'}

    Raises:
        HTTPException(401・403・503): require_confirmed_member と同じ
        HTTPException(422): page が範囲外
        HTTPException(429): 回数制限
        HTTPException(503): DB の障害
    """
    # 1. 回数制限（IP ごと）
    member_limiter.check(client_ip(request))
    # 2. 本人の台帳を読む（理由・操作した管理者は読まない）
    return _point_history(user['id'], page, 'kind, delta, balance_after, created_at', _MEMBER_HISTORY_KEYS)


@router.get('/me/orders')
def list_my_orders(request: Request, page: int = Query(1, ge=1, le=_MAX_PAGE),
                   user: AuthUser = Depends(require_confirmed_member)) -> dict:
    """本人の購入履歴の一覧を新しい順に返す（member_id が本人の注文だけ）。

    退会前の注文は退会で member_id が外れるため出ない。過去のゲスト注文はメールが同じでも結びつけない。

    Args:
        request: 回数制限に使う送り元の IP を読むためのリクエスト
        page: ページ番号（1 から。1 ページ MEMBER_ORDERS_PAGE_SIZE 件）
        user: 確認済みの会員

    Returns:
        {'items': [_member_order_summary の形], 'total': 全件数, 'page': ページ番号, 'page_size': 1 ページの件数}

    Raises:
        HTTPException(401・403・503): require_confirmed_member と同じ
        HTTPException(422): page が範囲外
        HTTPException(429): 回数制限
        HTTPException(503): DB の障害
    """
    # 1. 回数制限（IP ごと）。
    member_limiter.check(client_ip(request))
    # 2. 本人の注文を新しい順に 1 ページ分読む（全件数も数える）。
    # 変数の内容: offset: 読み飛ばす件数。
    offset = (page - 1) * MEMBER_ORDERS_PAGE_SIZE
    try:
        # 変数の内容: result: orders の検索結果（count に全件数）。
        result = (
            admin_supabase.table('orders').select(_MEMBER_ORDER_LIST_SELECT, count='exact')
            .eq('member_id', user['id']).order('created_at', desc=True)
            .range(offset, offset + MEMBER_ORDERS_PAGE_SIZE - 1).execute()
        )
        # 変数の内容: rows: 1 ページ分の注文。
        rows = _rows(result)
    except Exception as e:
        logger.error('会員の購入履歴の読み込みに失敗しました: %s', error_summary(e))
        raise _unavailable() from None
    # 3. 返す列を限定して返す。
    # 変数の内容: total: 全件数（数えられなければ、読み飛ばした件数＋このページの件数。少なくともそれだけはある）。
    total = getattr(result, 'count', None)
    if not isinstance(total, int):
        total = offset + len(rows)
    return {
        'items': [_member_order_summary(r) for r in rows],
        'total': total,
        'page': page,
        'page_size': MEMBER_ORDERS_PAGE_SIZE,
    }


@router.get('/me/orders/{order_id}')
def get_my_order(order_id: str, request: Request, user: AuthUser = Depends(require_confirmed_member)) -> dict:
    """本人の注文 1 件の詳細を返す。注文 ID と本人の member_id の両方で絞り、他人の注文は 404。

    Args:
        order_id: 注文の UUID
        request: 回数制限に使う送り元の IP を読むためのリクエスト
        user: 確認済みの会員

    Returns:
        _member_order_summary の項目に加え、'pickup_code'・'cod_shipping_fee'・'carrier'・'tracking_number'・
        'tracking_url'・お届け先（'customer_name'・'customer_email'・'customer_phone'・'postal_code'・'prefecture'・
        'city'・'address_line1'・'address_line2'）・'note'

    Raises:
        HTTPException(401・403・503): require_confirmed_member と同じ
        HTTPException(404): 注文が無い・本人の注文でない・ID の形が違う（code=order_not_found）
        HTTPException(429): 回数制限
        HTTPException(503): DB の障害
    """
    # 1. 回数制限（IP ごと）。ID が UUID の形でなければ、DB を引かずに 404。
    member_limiter.check(client_ip(request))
    if not is_uuid(order_id):
        raise HTTPException(status_code=404, detail=_ORDER_NOT_FOUND_DETAIL)
    # 2. 注文 ID と本人の member_id の両方で絞って 1 件読む。
    try:
        # 変数の内容: rows: 一致した注文（0 件か 1 件）。
        rows = _rows(
            admin_supabase.table('orders').select(_MEMBER_ORDER_DETAIL_SELECT)
            .eq('id', order_id).eq('member_id', user['id']).limit(1).execute()
        )
    except Exception as e:
        logger.error('会員の注文の読み込みに失敗しました: %s', error_summary(e))
        raise _unavailable() from None
    # 3. 無ければ 404（他人の注文があるかどうかも分からない同じ応答）。
    if not rows:
        raise HTTPException(status_code=404, detail=_ORDER_NOT_FOUND_DETAIL)
    # 変数の内容: row: 本人の注文の行。
    row = rows[0]
    # 4. 一覧と同じ項目に、詳細の項目を足して返す。
    # 変数の内容: carrier: 配送会社、tracking: 追跡番号、template: 追跡ページの URL のひな形（無ければ None）。
    carrier = row.get('carrier')
    tracking = row.get('tracking_number')
    template = _CARRIER_TRACKING_URL.get(carrier) if isinstance(carrier, str) else None
    return {
        **_member_order_summary(row),
        'pickup_code': row.get('pickup_code'),
        'cod_shipping_fee': row.get('cod_shipping_fee'),
        'carrier': carrier,
        'tracking_number': tracking,
        'tracking_url': template.format(tracking) if template and tracking else None,
        **{k: row.get(k) for k in (
            'customer_name', 'customer_email', 'customer_phone', 'postal_code', 'prefecture',
            'city', 'address_line1', 'address_line2', 'note')},
    }


class CardTokenBody(BaseModel):
    """会員証の発行の入力（本文は任意。043）。"""

    # 知らない項目は断る（400 invalid_use_points）
    model_config = ConfigDict(extra='forbid')

    # 会場で使うポイント（整数だけ。0 か 100 の倍数。省略・0 は付与だけ＝042 と同じ）
    use_points: int = Field(0, strict=True, ge=0, le=MAX_POINT_BALANCE, multiple_of=CARD_USE_POINTS_UNIT)


# 変数の内容: _CARD_TOKEN_REJECTIONS: 会員証の発行を断った理由 → (HTTP ステータス, 画面に出す文言)。
_CARD_TOKEN_REJECTIONS = {
    'invalid_use_points': (400, '使うポイントは 100 ポイント単位で選んでください。'),
    'insufficient_balance': (409, 'ポイントの残高が足りません。使うポイントを選び直してください。'),
    'points_disabled': (409, 'いまはポイントを使えません（ポイント機能が停止中です）。'),
    'member_withdrawn': (403, 'この会員は退会済みです。'),
}


def _card_token_error(reason: str) -> HTTPException:
    """会員証の発行を断った理由コードを、決めておいたステータスと {code, message} の例外にする。

    Args:
        reason: _CARD_TOKEN_REJECTIONS のキー

    Returns:
        HTTPException
    """
    # 1. 表からステータスと文言を引いて例外を作る
    status, message = _CARD_TOKEN_REJECTIONS[reason]
    return _member_error(status, reason, message)


def _parse_card_token_body(payload: Any) -> int:
    """会員証の発行の本文を確かめ、使うポイントを返す（本文が無ければ 0）。

    形の誤りはすべて 400 invalid_use_points にする（入力の値は応答に入れない）。

    Args:
        payload: 受け取った本文（無ければ None）

    Returns:
        使うポイント（0 か 100 の倍数）

    Raises:
        HTTPException(400): 本文が辞書でない・知らない項目・use_points が整数でない・負・100 の倍数でない（code=invalid_use_points）
    """
    # 1. 本文が無ければ付与だけ
    if payload is None:
        return 0
    # 2. モデルで確かめる（true・小数・文字列も断る）
    try:
        return CardTokenBody.model_validate(payload).use_points
    except ValidationError:
        raise _card_token_error('invalid_use_points') from None


@router.post('/me/card-token')
def issue_card_token(request: Request, payload: Any = Body(None),
                     user: AuthUser = Depends(require_confirmed_member)) -> dict:
    """会員証 QR の一時トークンを発行する（有効期限 5 分。会場で使うポイントを結びつけたときは 2 分）。

    QR の中身はこの乱数だけ（会員 ID・メール・名前・使う量は入れない）。DB には SHA-256 と使う量だけを保存する。
    保存は DB 関数 member_issue_card_token_v2 で行う（043）。関数は有効な会員の行を FOR SHARE でロックして確かめてから、
    同じトランザクションでトークンを保存する（退会と同時に走っても、退会後にトークンが残らない）。
    同じ人が複数の端末・タブで同時に表示できる（付与だけのトークンは発行のたびに消さない）。
    使う量を選んだとき（use_points > 0）は、スイッチ ON・100 の倍数・残高が足りるかを DB 関数が確かめる
    （最終の判定は会場での確定のとき）。発行のたびに、この会員の「使用つき」の古いトークンは消える。

    Args:
        request: 回数制限に使う送り元の IP を読むためのリクエスト（この API はユーザー ID で数えるので使わない）
        payload: 本文（任意）{use_points: 会場で使うポイント（0 か 100 の倍数）}
        user: 確認済みの会員

    Returns:
        {'token': QR に入れる文字列（URL で安全な base64・43 文字）, 'expires_at': 有効期限（DB が決めた時刻）,
         'ttl_seconds': 有効期限までの秒数（使用つきは 120、付与だけは 300）, 'use_points': 結びつけた使う量（0 は付与だけ）}

    Raises:
        HTTPException(400): use_points の形が違う（code=invalid_use_points）
        HTTPException(401・403・503): require_confirmed_member と同じ
        HTTPException(403): 発行の時点で退会済みだった（code=member_withdrawn）
        HTTPException(409): 残高が足りない（code=insufficient_balance）・ポイント機能が停止中（code=points_disabled）
        HTTPException(429): 回数制限（会員ごとに 1 分 6 回まで）
        HTTPException(503): DB の障害
    """
    # 1. 回数制限（会員のユーザー ID ごと）。
    member_card_limiter.check(user['id'])
    # 2. 本文から使う量を読む（無ければ 0）。使用つきなら有効期限を短くする。
    use_points = _parse_card_token_body(payload)
    ttl = CARD_TOKEN_USE_TTL_SECONDS if use_points > 0 else CARD_TOKEN_TTL_SECONDS
    # 3. 乱数とそのハッシュを作る（乱数そのものは保存しない・ログに出さない）。
    # 変数の内容: token: QR に入れる乱数、token_hash: その SHA-256（16 進 64 文字）。
    token = secrets.token_urlsafe(_CARD_TOKEN_BYTES)
    token_hash = hashlib.sha256(token.encode('ascii')).hexdigest()
    # 4. DB 関数で、有効な会員か・使う量の確認と保存を 1 トランザクションで行う。
    try:
        # 変数の内容: data: DB 関数の戻り値（{ok, expires_at, ttl_seconds, use_points} か {ok: false, reason}）。
        data = admin_supabase.rpc('member_issue_card_token_v2', {
            'p_user_id': user['id'], 'p_token_hash': token_hash, 'p_ttl_seconds': ttl, 'p_use_points': use_points,
        }).execute().data
    except Exception as e:
        logger.error('会員証のトークンの保存に失敗しました: %s', error_summary(e))
        raise _unavailable() from None
    # 5. 断られたら理由ごとのステータスにする。想定外の戻り値は 503。
    if not isinstance(data, dict) or not isinstance(data.get('ok'), bool):
        logger.error('member_issue_card_token_v2 の戻り値が想定外です: %s', type(data).__name__)
        raise _unavailable()
    if not data['ok']:
        reason = data.get('reason')
        if isinstance(reason, str) and reason in _CARD_TOKEN_REJECTIONS:
            raise _card_token_error(reason)
        logger.error('member_issue_card_token_v2 が想定外の理由を返しました: %s', str(reason)[:40])
        raise _unavailable()
    expires_at, ttl_seconds, issued_use = data.get('expires_at'), data.get('ttl_seconds'), data.get('use_points')
    if (not isinstance(expires_at, str) or not expires_at or type(ttl_seconds) is not int or not 0 < ttl_seconds <= 600
            or issued_use != use_points or type(issued_use) is not int):
        logger.error('member_issue_card_token_v2 の成功の値が想定外です')
        raise _unavailable()
    return {'token': token, 'expires_at': expires_at, 'ttl_seconds': ttl_seconds, 'use_points': use_points}


def _jwt_claims(authorization: str) -> Optional[dict]:
    """Authorization ヘッダーのアクセストークン（JWT）の中身（claims）を読む。署名は確かめない。

    署名と期限は、require_confirmed_member が Supabase Auth（get_user）で確かめ済みのトークンにだけ使うこと。
    読めない形なら None。トークンの値はログに出さない。

    Args:
        authorization: 'Bearer <JWT>' の形のヘッダー

    Returns:
        claims の dict。読めなければ None
    """
    # 1. 'Bearer ' を除き、3 つに分けた真ん中（payload）を取り出す。
    # 変数の内容: token: JWT、parts: '.' で分けたもの。
    token = authorization.removeprefix('Bearer ').strip()
    parts = token.split('.')
    if len(parts) != 3:
        return None
    # 2. base64url を復号して JSON として読む（足りない '=' を補う）。
    try:
        # 変数の内容: payload: 復号した payload のバイト列、claims: JSON として読んだもの。
        payload = base64.urlsafe_b64decode(parts[1] + '=' * (-len(parts[1]) % 4))
        claims = json.loads(payload)
    except Exception:
        return None
    return claims if isinstance(claims, dict) else None


def has_recent_password_login(authorization: str, user_id: str, now: Optional[float] = None) -> bool:
    """トークンが「直近 REAUTH_MAX_AGE_SECONDS 秒以内にパスワードでログインして得たもの」かを確かめる。

    退会の再認証に使う。フロントは退会画面でパスワードを入れ直してもらい、会員用クライアントで
    signInWithPassword をし直して得た新しいアクセストークンで退会 API を呼ぶ。
    Supabase のアクセストークンの amr（認証方法の一覧）には {"method": "password", "timestamp": ログインした時刻} が入り、
    トークンを更新（refresh）しても timestamp は変わらない。iat（発行時刻）は更新のたびに新しくなるため使わない。

    Args:
        authorization: 'Bearer <JWT>' の形のヘッダー（Supabase Auth で確かめ済みのもの）
        user_id: 検証済みのユーザー ID（claims の sub と一致することも確かめる）
        now: 今の時刻（UNIX 秒。テスト用。省略時は time.time()）

    Returns:
        直近にパスワードでログインしたトークンなら True
    """
    # 1. claims を読み、sub（ユーザー ID）が一致するか確かめる。
    # 変数の内容: claims: トークンの中身。
    claims = _jwt_claims(authorization)
    if not claims or claims.get('sub') != user_id:
        return False
    # 2. amr から password の項目を探し、その時刻が直近かを確かめる（未来すぎる時刻も通さない）。
    # 変数の内容: current: 今の時刻、amr: 認証方法の一覧。
    current = time.time() if now is None else now
    amr = claims.get('amr')
    if not isinstance(amr, list):
        return False
    for entry in amr:
        if not isinstance(entry, dict) or entry.get('method') != 'password':
            continue
        # 変数の内容: ts: パスワードでログインした時刻（UNIX 秒）。
        ts = entry.get('timestamp')
        if isinstance(ts, bool) or not isinstance(ts, (int, float)):
            continue
        if current - REAUTH_MAX_AGE_SECONDS <= ts <= current + _REAUTH_CLOCK_SKEW_SECONDS:
            return True
    return False


def _is_user_not_found_code(e: Exception) -> bool:
    """Auth の admin API の例外が「ユーザーがいない」（GoTrue のエラーコード user_not_found）かを判定する。

    HTTP ステータスが 404 なだけでは「いない」とは決めない（理由の分からない 404 で、Auth に個人情報が残っているのに
    削除済みと記録してしまわないため）。

    Args:
        e: admin API が投げた例外

    Returns:
        SDK の API エラーで、コードが user_not_found なら True
    """
    # 1. SDK の API エラーで、コードが user_not_found のときだけ True。
    return isinstance(e, AuthApiError) and getattr(e, 'code', None) == 'user_not_found'


def _is_plain_404(e: Exception) -> bool:
    """Auth の admin API の例外が、理由の分からない 404（コードが user_not_found ではない）かを判定する。

    Args:
        e: admin API が投げた例外

    Returns:
        SDK の API エラーで、ステータスが 404 かつコードが user_not_found でないなら True
    """
    # 1. SDK の API エラーで 404、ただし user_not_found は除く。
    return isinstance(e, AuthApiError) and getattr(e, 'status', None) == 404 and not _is_user_not_found_code(e)


# Auth のユーザーを取り直した結果のうち「もういない」を表す印（_fetch_auth_user の戻り値）
_AUTH_USER_GONE = object()


def _fetch_auth_user(user_id: str) -> Any:
    """Supabase Auth から最新のユーザー情報を取り直す（service_role の admin API）。

    Args:
        user_id: Auth のユーザー ID

    Returns:
        - ユーザーがいる: {'id': ID, 'email': メール（無ければ None）} の dict
        - もういない（コードが user_not_found）: _AUTH_USER_GONE
        - 確かめられない（理由の分からない 404・通信障害・ID が一致しないなど）: None
    """
    # 1. admin API でユーザーを取る。user_not_found だけを「いない」とし、それ以外の例外は「確かめられない」。
    try:
        # 変数の内容: result: get_user_by_id の結果（user にユーザー）。
        result = admin_supabase.auth.admin.get_user_by_id(user_id)
    except Exception as e:
        if _is_user_not_found_code(e):
            return _AUTH_USER_GONE
        logger.error('Auth のユーザー情報を取り直せませんでした: %s', _auth_error_summary(e))
        return None
    # 2. ユーザーの ID が一致することを確かめ、メールを取り出す（メールはログに出さない）。
    # 変数の内容: auth_user: Auth のユーザー（User オブジェクトまたは dict）。
    auth_user = getattr(result, 'user', None) if result is not None else None
    if not auth_user or _user_attr(auth_user, 'id') != user_id:
        logger.error('Auth のユーザー情報の応答が想定外でした')
        return None
    return {'id': user_id, 'email': _user_attr(auth_user, 'email')}


def _record_deletion_attempt(user_id: str, done: bool) -> None:
    """member_deletions に「削除を試した」記録を残す（試行回数・最後に試した日時。done なら完了日時も）。

    失敗はログだけ残す（Auth の削除の結果は変わらない。done にできなければ、次の再試行で「もういない」と確かめ直して完了にする）。

    Args:
        user_id: 退会した会員のユーザー ID
        done: Auth のユーザーを消し終えた（またはもういないと確かめた）なら True
    """
    # 1. DB 関数で回数・日時を 1 つの UPDATE で記録する。
    try:
        admin_supabase.rpc('member_deletion_record_attempt', {'p_user_id': user_id, 'p_done': done}).execute()
    except Exception as e:
        logger.error('退会の作業の記録を更新できませんでした: %s', error_summary(e))


def delete_auth_user_safely(user_id: str) -> str:
    """退会した会員の Supabase Auth のユーザーを、管理者でないことを確かめてから消す（退会と再試行で共通に使う）。

    手順:
    1. Auth から最新のユーザー情報を取り直す。もういなければ完了。確かめられなければ削除待ちに残す
    2. 最新のメールとユーザー ID で、管理者のアカウントでないかを確かめる（ADMIN_ALLOWED_EMAILS と admin_users の両方）。
       管理者なら消さない。確かめられなければ削除待ちに残す
    3. Auth のユーザーを消す。user_not_found は完了とみなす。理由の分からない 404 は、もう一度ユーザーを取り直して
       「いない」と確かめられたときだけ完了。それ以外は削除待ちに残す
    4. 試した記録（回数・日時。完了なら done_at）を member_deletions に残す
    例外は出さない（退会の応答や再試行の集計を止めない）。

    Args:
        user_id: 退会した会員のユーザー ID

    Returns:
        DELETION_DONE（完了）・DELETION_PENDING（削除待ちに残した）・DELETION_SKIPPED_ADMIN（管理者なので消さなかった）
    """
    # 変数の内容: outcome: この呼び出しの結果。
    outcome = DELETION_PENDING
    try:
        # 1. 最新のユーザー情報を取り直す。
        # 変数の内容: latest: 最新のユーザー情報（_fetch_auth_user の戻り値）。
        latest = _fetch_auth_user(user_id)
        if latest is _AUTH_USER_GONE:
            outcome = DELETION_DONE
        elif latest is not None:
            # 2. 管理者のアカウントでないかを確かめる（確かめられなければ削除待ちのまま）。
            try:
                # 変数の内容: is_admin: 管理者のアカウントなら True。
                is_admin = is_admin_account_for_deletion(user_id, latest['email'])
            except AuthUnavailableError:
                is_admin = None
            if is_admin is True:
                logger.warning('退会の Auth ユーザー削除の対象が管理者のアカウントだったため、消さずに残しました')
                outcome = DELETION_SKIPPED_ADMIN
            elif is_admin is False:
                # 3. Auth のユーザーを消す。
                try:
                    admin_supabase.auth.admin.delete_user(user_id)
                    outcome = DELETION_DONE
                except Exception as e:
                    if _is_user_not_found_code(e):
                        outcome = DELETION_DONE
                    elif _is_plain_404(e) and _fetch_auth_user(user_id) is _AUTH_USER_GONE:
                        outcome = DELETION_DONE
                    else:
                        logger.error('退会した会員の Auth ユーザーを消せませんでした（削除待ちに残します）: %s',
                                     _auth_error_summary(e))
    except Exception as e:
        # 想定外の例外も削除待ちに残す（型名だけを残す）。
        logger.error('退会の Auth ユーザー削除で想定外のエラー（削除待ちに残します）: %s', type(e).__name__)
        outcome = DELETION_PENDING
    # 4. 試した記録を残す。
    _record_deletion_attempt(user_id, outcome == DELETION_DONE)
    return outcome


@router.post('/me/withdraw')
def withdraw_me(request: Request, authorization: Optional[str] = Header(None),
                user: AuthUser = Depends(require_confirmed_member)) -> dict:
    """退会する。直近 5 分以内にパスワードでログインし直したトークンが必要。

    手順: 再認証の確認 → DB 関数 member_withdraw（会員の行のロック・withdrawn_at・個人情報の列を消す・
    会員証のトークンの失効・注文の member_id を外す・member_deletions に記録。1 トランザクション）→
    Supabase Auth のユーザー削除（delete_auth_user_safely。削除の直前に最新の Auth 情報で管理者でないかを確かめ直す）→
    成功なら member_deletions に done_at。
    Auth の削除に失敗しても、会員の行は退会済みなので会員 API は使えない（403）。管理者の再試行 API で消し直す。
    注文と checkout_attempts の snapshot には触れない（取引記録・決済済み注文の復旧のため）。

    Args:
        request: 回数制限に使う送り元の IP を読むためのリクエスト
        authorization: Authorization ヘッダー（再認証の確認に使う。require_confirmed_member で確かめ済み）
        user: 確認済みの会員

    Returns:
        {'withdrawn': True}（Auth の削除が失敗して再試行に回った場合も同じ。フロントはこのあとログアウトする）

    Raises:
        HTTPException(401・403・503): require_confirmed_member と同じ
        HTTPException(403): 直近のパスワードでのログインが確認できない（code=reauth_required）、
            DB 関数の時点で admin_users に登録済みだった（code=admin_account。何も変えていない）
        HTTPException(429): 回数制限
        HTTPException(503): DB の障害。member_withdraw の呼び出しの前や途中の失敗なら退会していない。
            ただし DB で確定したあとに応答が途切れた場合は、退会済みになっていることがある（結果不明）。
            もう一度呼ぶと、退会済みなら require_confirmed_member が 403（code=member_withdrawn）を返すので、
            フロントはそれを「退会済み」として扱う
    """
    # 1. 回数制限（IP ごと）。
    member_write_limiter.check(client_ip(request))
    # 2. 再認証（直近 5 分以内のパスワードでのログイン）を確かめる。
    if not authorization or not has_recent_password_login(authorization, user['id']):
        raise _member_error(403, 'reauth_required', '退会するには、もう一度パスワードを入力してください。')
    # 3. DB 側の退会の処理（1 トランザクション）。
    try:
        # 変数の内容: outcome: member_withdraw の戻り値（'withdrawn'・'already_withdrawn'・'not_found'・'admin_account'）。
        outcome = admin_supabase.rpc('member_withdraw', {'p_user_id': user['id']}).execute().data
    except Exception as e:
        logger.error('退会の処理（member_withdraw）に失敗しました: %s', error_summary(e))
        raise _unavailable() from None
    if outcome == 'not_found':
        raise _member_error(403, 'member_not_initialized', '会員登録が完了していません。')
    # 3-1. 認証のあとに管理者に登録されていた（DB 関数は何も変えていない）。Auth のユーザーも消さない。
    if outcome == 'admin_account':
        raise _member_error(403, 'admin_account', '管理者のアカウントでは会員機能を使えません。別のメールアドレスで会員登録してください。')
    if outcome not in ('withdrawn', 'already_withdrawn'):
        logger.error('member_withdraw の戻り値が想定外です: %s', type(outcome).__name__)
        raise _unavailable()
    # 4. Supabase Auth のユーザーを消す（失敗・管理者の検出・確かめられない場合も退会は成立。削除待ちに残る）。
    delete_auth_user_safely(user['id'])
    return {'withdrawn': True}


# ============================================================
# 管理者の API
# ============================================================

class AdminMemberSearchBody(BaseModel):
    """管理画面の会員一覧の検索の入力（POST の本文で受け取る。検索語をアクセスログに残る URL に入れないため）。"""

    # 知らない項目は 422
    model_config = ConfigDict(extra='forbid')

    # 検索語（任意。100 文字まで。メール・氏名・フリガナの部分一致。空・空白だけなら全件）
    q: Optional[str] = Field(default=None, max_length=100)
    # ページ番号（1 から。1 ページ ADMIN_MEMBERS_PAGE_SIZE 件）
    page: int = Field(default=1, ge=1, le=_MAX_PAGE)


def _call_admin_list_members(query: Optional[str], limit: int, offset: int) -> list:
    """DB 関数 admin_list_members を呼び、行のリストを返す。

    Args:
        query: 検索語（None なら全件）
        limit: 件数
        offset: 読み飛ばす件数

    Raises:
        Exception: DB の障害・想定外の応答（呼び出し側で 503 にする）

    Returns:
        行（dict）のリスト。各行に total_count がある
    """
    # 1. DB 関数を呼び、応答を確かめて返す。
    return _rows(admin_supabase.rpc('admin_list_members', {
        'p_query': query, 'p_limit': limit, 'p_offset': offset,
    }).execute())


@admin_router.post('/search')
def admin_search_members(body: AdminMemberSearchBody, _=Depends(require_admin)) -> dict:
    """会員一覧（有効な会員だけ。登録日の新しい順）を返す。メール・氏名・フリガナの部分一致で検索できる。

    検索語にはメール・氏名が入るため、GET のクエリではなく POST の本文で受け取る（アクセスログに残さない）。
    検索語はアプリのログにも出さない。

    Args:
        body: {q: 検索語（任意）, page: ページ番号}
        _: require_admin の結果（管理者であることの確認だけに使い、値は使わない）

    Returns:
        {'items': [{'user_id', 'email', 'name', 'name_kana', 'created_at', 'order_count', 'last_order_at'}],
         'total': 検索条件に合う全件数（ページが範囲外でも正しい値）, 'page': ページ番号, 'page_size': 1 ページの件数}。
        注文数・最終購入日はキャンセルを除いた注文で数える

    Raises:
        HTTPException(401・403・503): require_admin と同じ
        HTTPException(422): q が長すぎる・page が範囲外・知らない項目がある
        HTTPException(503): DB の障害
    """
    # 変数の内容: query: 前後の空白を除いた検索語（空なら None）。
    query = (body.q or '').strip() or None
    try:
        # 1. DB 関数で 1 ページ分を読む（メールは auth.users から DB の中で結ぶ）。
        # 変数の内容: rows: 1 ページ分の会員（各行に total_count）。
        rows = _call_admin_list_members(query, ADMIN_MEMBERS_PAGE_SIZE, (body.page - 1) * ADMIN_MEMBERS_PAGE_SIZE)
        # 2. 全件数を決める。行があればその total_count、ページが範囲外で行が無ければ先頭の 1 件で数え直す。
        if rows:
            # 変数の内容: total: 検索条件に合う全件数。
            total = rows[0].get('total_count')
        elif body.page > 1:
            # 変数の内容: head: 先頭の 1 件（全件数を取るため）。
            head = _call_admin_list_members(query, 1, 0)
            total = head[0].get('total_count') if head else 0
        else:
            total = 0
    except Exception as e:
        logger.error('会員一覧の読み込みに失敗しました: %s', error_summary(e))
        raise _unavailable() from None
    # 3. 全件数の形を確かめる（想定外なら 503）。
    if isinstance(total, bool) or not isinstance(total, int):
        logger.error('会員一覧の全件数の形が想定外です: %s', type(total).__name__)
        raise _unavailable()
    # 4. 返す列を限定した一覧を返す。
    return {
        'items': [
            {k: r.get(k) for k in ('user_id', 'email', 'name', 'name_kana', 'created_at', 'order_count', 'last_order_at')}
            for r in rows
        ],
        'total': total,
        'page': body.page,
        'page_size': ADMIN_MEMBERS_PAGE_SIZE,
    }


def _count_pending_deletions() -> int:
    """Auth のユーザー削除が済んでいない（done_at が NULL の）退会の件数を数える。

    Raises:
        Exception: DB の障害・件数が取れない（呼び出し側で扱う）

    Returns:
        件数
    """
    # 1. done_at が NULL の行を数える（件数だけを取る）。
    # 変数の内容: result: member_deletions の検索結果（count に件数）。
    result = admin_supabase.table(_DELETIONS_TABLE).select('user_id', count='exact').is_('done_at', 'null').limit(1).execute()
    # 変数の内容: count: 件数。
    count = getattr(result, 'count', None)
    if isinstance(count, bool) or not isinstance(count, int):
        raise ValueError('件数が取れません')
    return count


@admin_router.get('/deletions')
def admin_pending_deletions(_=Depends(require_admin)) -> dict:
    """退会で Supabase Auth のユーザー削除が済んでいない件数を返す。

    Args:
        _: require_admin の結果（管理者であることの確認だけに使い、値は使わない）

    Returns:
        {'pending': 件数}

    Raises:
        HTTPException(401・403・503): require_admin と同じ
        HTTPException(503): DB の障害
    """
    # 1. 件数を数えて返す。
    try:
        return {'pending': _count_pending_deletions()}
    except Exception as e:
        logger.error('退会の作業の記録を読めませんでした: %s', error_summary(e))
        raise _unavailable() from None


@admin_router.post('/deletions/retry')
def admin_retry_deletions(_=Depends(require_admin)) -> dict:
    """退会で Supabase Auth のユーザー削除が済んでいない分を再試行する（最大 DELETION_RETRY_BATCH 件）。

    対象は「未試行（last_attempt_at が NULL）→ 最後に試したのが古い順」に選ぶ。試すたびに last_attempt_at が新しくなるので、
    失敗し続ける行があっても、次の呼び出しでは後ろの行に順番が回る。
    1 件ずつ delete_auth_user_safely で、最新の Auth 情報を取り直して管理者でないかを確かめてから消す。

    Args:
        _: require_admin の結果（管理者であることの確認だけに使い、値は使わない）

    Returns:
        {'processed': 試した件数, 'done': 済んだ件数, 'failed': 消せなかった・確かめられなかった件数,
         'skipped': 管理者のアカウントなので消さなかった件数, 'remaining': まだ残っている件数（数えられなければ null）}

    Raises:
        HTTPException(401・403・503): require_admin と同じ
        HTTPException(503): 対象の読み込みに失敗した場合
    """
    # 1. 対象（done_at が NULL）を「未試行 → 古い試行」「同じなら受付の古い順」に読む。
    try:
        # 変数の内容: targets: 再試行する行。
        targets = _rows(
            admin_supabase.table(_DELETIONS_TABLE).select('user_id').is_('done_at', 'null')
            .order('last_attempt_at', nullsfirst=True).order('requested_at')
            .limit(DELETION_RETRY_BATCH).execute()
        )
    except Exception as e:
        logger.error('退会の作業の記録を読めませんでした: %s', error_summary(e))
        raise _unavailable() from None
    # 2. 1 件ずつ、管理者でないことを確かめてから消す。
    # 変数の内容: done・failed・skipped: 結果ごとの件数。
    done = failed = skipped = 0
    for target in targets:
        # 変数の内容: uid: 対象のユーザー ID。
        uid = target.get('user_id')
        if not isinstance(uid, str) or not is_uuid(uid):
            logger.error('退会の作業の記録に、形の違うユーザー ID がありました')
            failed += 1
            continue
        # 変数の内容: outcome: 削除の結果。
        outcome = delete_auth_user_safely(uid)
        if outcome == DELETION_DONE:
            done += 1
        elif outcome == DELETION_SKIPPED_ADMIN:
            skipped += 1
        else:
            failed += 1
    # 3. 残りの件数を数える（できたらする処理）。
    # 変数の内容: remaining: まだ残っている件数。
    remaining: Optional[int] = None
    try:
        remaining = _count_pending_deletions()
    except Exception as e:
        logger.warning('退会の作業の残り件数を数えられませんでした: %s', error_summary(e))
    return {'processed': len(targets), 'done': done, 'failed': failed, 'skipped': skipped, 'remaining': remaining}


def _require_active_member(user_id: str) -> None:
    """管理者のポイントの API の前に、対象が有効な会員（行があり退会していない）かを確かめる。

    存在しない ID を「残高 0」「履歴なし」と取り違えないため。

    Args:
        user_id: 対象の会員の ID

    Raises:
        HTTPException(404): ID の形が違う・会員がいない・退会済み
        HTTPException(503): DB の障害
    """
    # 1. ID の形・行の有無・退会を確かめる
    if not is_uuid(user_id):
        raise HTTPException(status_code=404, detail='Not found')
    member = _load_profile_row(user_id)
    if member is None or _withdrawn(member):
        raise HTTPException(status_code=404, detail='Not found')


def _admin_actor_id(admin: Any) -> str:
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


@admin_router.get('/{user_id}/points')
def admin_get_member_points(user_id: str, _=Depends(require_admin)) -> dict:
    """管理者が、有効な会員のポイント残高と有効期限を読む。

    Args:
        user_id: 会員のユーザー ID（UUID）
        _: require_admin の結果（管理者であることの確認だけに使う）

    Returns:
        {'balance': 使える残高（負もある。期限切れで正なら 0）, 'expires_at', 'last_purchase_at', 'expired': 期限切れか}

    Raises:
        HTTPException(401・403・503): require_admin と同じ
        HTTPException(404): 会員がいない・退会済み・ID の形が違う
        HTTPException(503): DB の障害
    """
    # 1. 会員の存在と退会状態を確かめ、存在しない ID を 0 ポイントと誤認しない。
    _require_active_member(user_id)
    # 2. 残高だけを読み、会員情報は返さない。
    return _point_balance(user_id)


@admin_router.get('/{user_id}/points/history')
def admin_get_member_point_history(user_id: str, page: int = Query(1, ge=1, le=_MAX_PAGE),
                                   _=Depends(require_admin)) -> dict:
    """管理者が、有効な会員のポイントの履歴を新しい順に読む（理由・操作した管理者の ID も返す）。

    Args:
        user_id: 会員のユーザー ID（UUID）
        page: ページ番号（1 から。1 ページ POINT_HISTORY_PAGE_SIZE 件）
        _: require_admin の結果（管理者であることの確認だけに使う）

    Returns:
        {'items': [{'id', 'kind', 'delta', 'balance_after', 'reason': 調整の理由（adjust のときだけ）,
                    'actor_id': 調整した管理者の ID（adjust のときだけ）, 'created_at'}], 'page', 'page_size', 'has_more'}

    Raises:
        HTTPException(401・403・503): require_admin と同じ
        HTTPException(404): 会員がいない・退会済み・ID の形が違う
        HTTPException(422): page が範囲外
        HTTPException(503): DB の障害
    """
    # 1. 会員を確かめてから台帳を読む
    _require_active_member(user_id)
    return _point_history(user_id, page, 'id, kind, delta, balance_after, reason, actor_id, created_at', _ADMIN_HISTORY_KEYS)


class PointAdjustBody(BaseModel):
    """管理者のポイントの手動調整の入力。"""

    # 知らない項目は 422
    model_config = ConfigDict(extra='forbid')

    # 増減（整数。0 不可・絶対値は MAX_POINT_ADJUST まで。正で増やす・負で減らす）
    delta: int = Field(ge=-MAX_POINT_ADJUST, le=MAX_POINT_ADJUST, strict=True)
    # 理由（前後の空白を除いて 1〜200 文字。台帳に残り、会員には見せない）
    reason: str
    # 操作の ID（画面が 1 回の操作ごとに作る UUID。再送で二重に調整しない）
    operation_id: uuid.UUID

    @field_validator('delta')
    @classmethod
    def _nonzero(cls, v: int) -> int:
        """0 の調整を断る。

        Args:
            v: 増減

        Returns:
            そのままの値

        Raises:
            ValueError: 0 のとき（422）
        """
        # 1. 0 は意味が無いので断る
        if v == 0:
            raise ValueError('増減に 0 は指定できません')
        return v

    @field_validator('reason', mode='before')
    @classmethod
    def _strip_reason(cls, v: object) -> object:
        """理由の前後の空白を除いてから、1〜200 文字かを確かめる（DB 関数も同じく前後の空白を除いて確かめる）。

        Args:
            v: 理由（文字列以外は型の検証に任せるのでそのまま返す）

        Returns:
            前後の空白を除いた理由

        Raises:
            ValueError: 空白だけのとき、または空白を除いて 200 文字を超えるとき（422）
        """
        # 1. 文字列以外はそのまま返す（後段の型検証が 422 にする）
        if not isinstance(v, str):
            return v
        # 2. 前後の空白を除いて空なら断る
        stripped = v.strip()
        if not stripped:
            raise ValueError('理由を入力してください')
        # 3. 空白を除いたあとの長さで上限を判定する
        if len(stripped) > 200:
            raise ValueError('理由は 200 文字以内で入力してください')
        return stripped


# 変数の内容: _ADJUST_REJECTIONS: point_admin_adjust の拒否の理由 → (HTTP ステータス, 画面に出す文言)。
#   400 = 入力の誤り（同じ内容で送り直しても通らない）、404 = 対象の会員がいない、
#   409 = 状態による拒否（自分自身・管理者・同じ操作 ID で違う内容・残高不足）
_ADJUST_REJECTIONS = {
    'invalid_input': (400, '入力が足りません。'),
    'invalid_delta': (400, f'増減は 1〜{MAX_POINT_ADJUST:,} ポイントで指定してください（0 は不可）。'),
    'invalid_reason': (400, '理由を 1〜200 文字で入力してください。'),
    'member_unavailable': (404, '会員が見つかりません（退会済みの可能性があります）。'),
    'self_adjust': (409, '自分自身のポイントは調整できません。'),
    'target_admin': (409, '管理者のアカウントのポイントは調整できません。'),
    'operation_conflict': (409, '同じ操作がすでに別の内容で行われています。画面を更新してから、もう一度お試しください。'),
    'insufficient_balance': (409, '調整後の残高が 0 を下回るため、減らせません。'),
}


@admin_router.post('/{user_id}/points/adjust')
def admin_adjust_member_points(user_id: str, body: PointAdjustBody, admin: AuthUser = Depends(require_admin)) -> dict:
    """管理者が会員のポイントを手動で増減する（DB 関数 point_admin_adjust。台帳に理由と管理者の ID を残す）。

    同じ operation_id の再送は、内容が同じなら何もせず result=duplicate を返す（二重に調整しない）。

    Args:
        user_id: 会員のユーザー ID（UUID でなければ 404）
        body: {delta: 増減, reason: 理由, operation_id: 操作の UUID}
        admin: require_admin の結果（操作した管理者の ID を p_actor_id に渡す）

    Returns:
        {'result': 'applied'（調整した）| 'duplicate'（同じ操作がすでに済んでいた）, 'balance': 調整後の残高}

    Raises:
        HTTPException(400): 入力の誤り（detail.code = invalid_input・invalid_delta・invalid_reason）
        HTTPException(401・403・503): require_admin と同じ
        HTTPException(404): ID の形が違う、または会員がいない・退会済み（detail.code = member_unavailable）
        HTTPException(409): 状態による拒否（detail.code = self_adjust・target_admin・operation_conflict・insufficient_balance）
        HTTPException(422): 入力の形が違う（delta が 0・範囲外・整数でない、理由が空・長すぎる、operation_id が UUID でない、知らない項目）
        HTTPException(503): DB の障害・戻り値が想定外・管理者の ID が取れない
    """
    # 1. ID の形と、操作した管理者の ID を確かめる
    if not is_uuid(user_id):
        raise HTTPException(status_code=404, detail='Not found')
    actor = _admin_actor_id(admin)
    # 2. DB 関数を呼ぶ（会員・管理者・自分自身・残高・冪等の確認は DB の中で行う）
    try:
        result = admin_supabase.rpc('point_admin_adjust', {
            'p_member_id': user_id, 'p_delta': body.delta, 'p_reason': body.reason,
            'p_operation_id': str(body.operation_id), 'p_actor_id': actor,
        }).execute().data
    except Exception as e:
        logger.error('ポイントの手動調整に失敗しました: %s', error_summary(e))
        raise _unavailable() from None
    # 3. 戻り値を分ける（拒否は理由コードで 400・404・409、成功は結果と残高）
    if not isinstance(result, dict) or not isinstance(result.get('ok'), bool):
        logger.error('point_admin_adjust の戻り値の形が想定外です: %s', type(result).__name__)
        raise _unavailable()
    if not result['ok']:
        reason = result.get('reason')
        if reason not in _ADJUST_REJECTIONS:
            logger.error('point_admin_adjust が想定外の理由を返しました: %s', str(reason)[:40])
            raise _unavailable()
        status, message = _ADJUST_REJECTIONS[reason]
        raise _member_error(status, reason, message)
    balance = result.get('balance')
    if result.get('result') not in ('applied', 'duplicate') or type(balance) is not int:
        logger.error('point_admin_adjust の成功の値が想定外です')
        raise _unavailable()
    return {'result': result['result'], 'balance': balance}


class PointSettingsBody(BaseModel):
    """管理者のポイントの設定の変更の入力（送った項目だけを変える。少なくとも 1 つ必要）。"""

    # 知らない項目は 422
    model_config = ConfigDict(extra='forbid')

    # 付与率（基点。1 = 0.01%、100 = 1%。0〜MAX_POINT_RATE_BP。整数だけ）
    rate_bp: Optional[int] = Field(default=None, ge=0, le=MAX_POINT_RATE_BP, strict=True)
    # 機能のスイッチ（true = 使える。false にしても確保中のポイントの返却・確定は動く）
    enabled: Optional[bool] = Field(default=None, strict=True)

    @model_validator(mode='after')
    def _at_least_one(self) -> 'PointSettingsBody':
        """どちらも送られていなければ断る。

        Returns:
            自分自身

        Raises:
            ValueError: rate_bp も enabled も無いとき（422）
        """
        # 1. 少なくとも 1 つの項目が要る
        if self.rate_bp is None and self.enabled is None:
            raise ValueError('rate_bp か enabled のどちらかを指定してください')
        return self


def _count_held_points() -> int:
    """ポイントを確保中（point_state = held）の購入の試行の数を数える（ロックしない。目安）。

    Returns:
        件数

    Raises:
        Exception: DB の障害・件数が取れない（呼び出し側で扱う）
    """
    # 1. 件数だけを取る
    result = admin_supabase.table('checkout_attempts').select('checkout_id', count='exact').eq('point_state', 'held').limit(1).execute()
    count = getattr(result, 'count', None)
    if isinstance(count, bool) or not isinstance(count, int):
        raise ValueError('件数が取れません')
    return count


# 変数の内容: _HELD_WARNING: スイッチを OFF にしたとき、ポイントを確保中の購入が残っている場合の警告の文言。
_HELD_WARNING = ('ポイントを確保中の購入が {n} 件あります。OFF にしても、それらの購入の確定・返却は続きます。'
                 'すべて決着するまで、手順書に沿って確保中の件数が 0 になるのを確かめてください。')


# 管理画面のポイント概要で、1 回の読み込みの件数（PostgREST の既定の上限 1000 に合わせる）
_SUMMARY_PAGE_SIZE = 1000
# ポイント概要で読むページ数の上限（1000 件 x 100 = 10 万件。会員が数千人の規模では届かない。暴走の防止）
_SUMMARY_MAX_PAGES = 100
# 「表が存在しない」を示すエラーコード（PostgREST の PGRST205、PostgreSQL の 42P01）
_SUMMARY_TABLE_MISSING_CODES = {'PGRST205', '42P01'}
# 期限が近い（概要の expiring_30d）とみなす日数
_SUMMARY_EXPIRING_DAYS = 30


def _summary_pages(table: str, columns: str, order_col: str, filters: tuple = ()):
    """表を 1000 件ずつ読み、1 ページ分の行のリストを順に返す（全件を一度にメモリに載せない）。

    Args:
        table: 表の名前
        columns: 読む列（個人情報の列は指定しない）
        order_col: 並べる列（ページ送りでずれないよう、一意な列）
        filters: (メソッド名, 列, 値) の組。例 ('gt', 'balance', 0)

    Yields:
        1 ページ分の行のリスト（空になったら終わり）

    Raises:
        Exception: DB の障害・ページ数の上限超え（呼び出し側で扱う）
    """
    # 1. 1 ページずつ range で読み、最後のページ（件数が満たない）で止める
    for page in range(_SUMMARY_MAX_PAGES):
        query = admin_supabase.table(table).select(columns)
        for method, col, value in filters:
            query = getattr(query, method)(col, value)
        start = page * _SUMMARY_PAGE_SIZE
        rows = _rows(query.order(order_col).range(start, start + _SUMMARY_PAGE_SIZE - 1).execute())
        yield rows
        if len(rows) < _SUMMARY_PAGE_SIZE:
            return
    raise ValueError('ポイント概要の読み込みがページ数の上限を超えました')


def _is_table_missing(e: Exception) -> bool:
    """例外が「表が存在しない」（042 を本番に流す前）ことを示すかを返す。

    Args:
        e: 例外

    Returns:
        表が無いなら True
    """
    # 1. エラーコード、または辞書の形の本文の code を見る
    code = getattr(e, 'code', None)
    if code is None and e.args and isinstance(e.args[0], dict):
        code = e.args[0].get('code')
    return code in _SUMMARY_TABLE_MISSING_CODES


@points_admin_router.get('/summary')
def admin_points_summary(admin: AuthUser = Depends(require_admin)) -> dict:
    """ポイント全体の概要（残高のある会員・期限が近いポイント・会場付与の合計・マイナスの会員）を返す。

    個人情報（名前・メール・ID）は返さない。期限が切れた口座（expires_at が今以前）の残高は、
    point_get_balance と同じく 0 とみなして数えない。会場付与の表（042）がまだ無いときは、その集計を 0 にする。

    Args:
        admin: require_admin の結果（回数制限のキーに使う）

    Returns:
        {'members_with_balance': 残高が正（期限内）の会員の人数, 'total_balance': その残高の合計,
         'expiring_30d': {'members': 30 日以内に期限が切れる会員の人数, 'points': そのポイントの合計},
         'venue_total_granted': 会場付与のポイントの累計（042 の表ができてからの全期間の合計。今の残高ではない。
                                 取り消した付与は除く。退会した会員への付与も記録が残るので含む。期間で絞らない）,
         'venue_total_amount_yen': 会場付与の購入金額の累計（同じく全期間・取り消し除く・退会した会員の分も含む）,
         'venue_total_used': 会場で使われたポイントの累計（043。同じく全期間・取り消し除く・退会した会員の分も含む）,
         'negative_members': 残高がマイナスの会員の人数}

    Raises:
        HTTPException(401・403・503): require_admin と同じ
        HTTPException(429): 回数制限
        HTTPException(503): DB の障害（code=summary_unavailable）
    """
    # 1. 回数制限（管理者ごと）
    admin_points_summary_limiter.check(_admin_actor_id(admin))
    now = datetime.now(timezone.utc)
    limit = now + timedelta(days=_SUMMARY_EXPIRING_DAYS)
    # 変数の内容: with_balance・total・exp_members・exp_points: 集計の途中経過。
    with_balance = total = exp_members = exp_points = 0
    try:
        # 2. 残高が正の口座を 1000 件ずつ読み、期限内のものを集計する
        for rows in _summary_pages('point_accounts', 'member_id, balance, expires_at', 'member_id', (('gt', 'balance', 0),)):
            for r in rows:
                balance = r.get('balance')
                expires = _parse_timestamp(r.get('expires_at'))
                if isinstance(balance, bool) or not isinstance(balance, int) or balance <= 0:
                    continue
                # 期限が無い・読めない・切れている口座は残高 0 とみなす
                if expires is None or expires <= now:
                    continue
                with_balance += 1
                total += balance
                if expires <= limit:
                    exp_members += 1
                    exp_points += balance
        # 3. 残高がマイナスの会員の人数（件数だけ取る）
        negative = getattr(admin_supabase.table('point_accounts').select('member_id', count='exact')
                           .lt('balance', 0).limit(1).execute(), 'count', None)
        if isinstance(negative, bool) or not isinstance(negative, int):
            raise ValueError('マイナスの会員の件数が取れません')
    except Exception as e:
        logger.error('ポイント概要を読めませんでした: %s', error_summary(e))
        raise _summary_unavailable() from None
    # 4. 会場付与の累計（全期間。取り消されていないものだけ。表が無ければ 0）
    # 変数の内容: venue_points・venue_amount・venue_used: 会場の付与ポイント・購入金額・使用ポイントの累計。
    venue_points = venue_amount = venue_used = 0
    try:
        for rows in _summary_pages('venue_point_grants', 'id, points, amount_yen, used_points', 'id',
                                   (('is_', 'revoked_at', 'null'),)):
            for r in rows:
                if isinstance(r.get('points'), int) and isinstance(r.get('amount_yen'), int):
                    venue_points += r['points']
                    venue_amount += r['amount_yen']
                    # 使用（043 の列）。bool は数えない
                    used = r.get('used_points')
                    if isinstance(used, int) and not isinstance(used, bool):
                        venue_used += used
    except Exception as e:
        if _is_table_missing(e):
            logger.warning('venue_point_grants がまだありません（042 未適用）。会場付与の集計は 0 にします')
            venue_points = venue_amount = venue_used = 0
        else:
            logger.error('会場付与の集計を読めませんでした: %s', error_summary(e))
            raise _summary_unavailable() from None
    return {
        'members_with_balance': with_balance,
        'total_balance': total,
        'expiring_30d': {'members': exp_members, 'points': exp_points},
        'venue_total_granted': venue_points,
        'venue_total_amount_yen': venue_amount,
        'venue_total_used': venue_used,
        'negative_members': negative,
    }


@points_admin_router.get('/settings')
def admin_get_point_settings(_=Depends(require_admin)) -> dict:
    """ポイントの設定（スイッチ・付与率）と、確保中の件数・設定の変更履歴（新しい順）を返す。

    Args:
        _: require_admin の結果（管理者であることの確認だけに使う）

    Returns:
        {'enabled', 'rate_bp', 'updated_at', 'updated_by', 'held_count': 確保中の件数（数えられなければ null）,
         'history': [{'rate_bp', 'enabled', 'changed_by', 'changed_at'}]（最大 POINT_SETTINGS_HISTORY_LIMIT 件）}

    Raises:
        HTTPException(401・403・503): require_admin と同じ
        HTTPException(503): DB の障害
    """
    # 1. 設定を読む（障害は 503）
    settings = _point_settings_row()
    # 2. 変更の履歴を新しい順に読む（障害は 503）
    try:
        history = _rows(admin_supabase.table('point_rate_history').select('rate_bp, enabled, changed_by, changed_at')
                        .order('changed_at', desc=True).order('id', desc=True).limit(POINT_SETTINGS_HISTORY_LIMIT).execute())
    except Exception as e:
        logger.error('ポイントの設定の履歴を読めませんでした: %s', error_summary(e))
        raise _unavailable() from None
    # 3. 確保中の件数（できたらする処理。数えられなければ null）
    held: Optional[int] = None
    try:
        held = _count_held_points()
    except Exception as e:
        logger.warning('ポイントを確保中の件数を数えられませんでした: %s', error_summary(e))
    return {
        **settings,
        'held_count': held,
        'history': [{k: h.get(k) for k in ('rate_bp', 'enabled', 'changed_by', 'changed_at')} for h in history],
    }


@points_admin_router.put('/settings')
def admin_update_point_settings(body: PointSettingsBody, admin: AuthUser = Depends(require_admin)) -> dict:
    """ポイントの設定を変える（付与率は point_set_rate、スイッチは point_set_enabled。履歴は DB が追記する）。

    両方送られたときは、付与率 → スイッチの順に変える（別々のトランザクション。スイッチの変更で失敗したときは
    付与率だけ変わっていることがある。応答は 503 になるので、画面は設定を読み直す）。
    スイッチを OFF にしたとき、ポイントを確保中の購入が残っていれば warning を返す（OFF にはなる）。

    Args:
        body: {rate_bp?: 付与率, enabled?: スイッチ}
        admin: require_admin の結果（操作した管理者の ID を p_actor_id に渡す）

    Returns:
        {'enabled', 'rate_bp', 'held_count': 確保中の件数（スイッチを変えたときだけ。それ以外は null）,
         'warning': 警告の文言（OFF にして確保中が残るときだけ。それ以外は null）}

    Raises:
        HTTPException(400): DB 関数が入力を拒否した（22023）
        HTTPException(401・403・503): require_admin と同じ
        HTTPException(422): 入力の形が違う（範囲外・型違い・どちらも無い・知らない項目）
        HTTPException(503): DB の障害・戻り値が想定外・管理者の ID が取れない
    """
    # 1. 操作した管理者の ID を確かめる
    actor = _admin_actor_id(admin)
    # 変数の内容: state: 最後に呼んだ DB 関数が返した設定、held: 確保中の件数（スイッチを変えたときだけ）。
    state: Optional[dict] = None
    held: Optional[int] = None
    try:
        # 2. 付与率を変える
        if body.rate_bp is not None:
            state = admin_supabase.rpc('point_set_rate', {'p_rate_bp': body.rate_bp, 'p_actor_id': actor}).execute().data
            if not isinstance(state, dict):
                raise ValueError('point_set_rate の戻り値が想定外です')
        # 3. スイッチを変える（確保中の件数も返る）
        if body.enabled is not None:
            state = admin_supabase.rpc('point_set_enabled', {'p_enabled': body.enabled, 'p_actor_id': actor}).execute().data
            if not isinstance(state, dict):
                raise ValueError('point_set_enabled の戻り値が想定外です')
            held_value = state.get('held_count')
            held = held_value if type(held_value) is int else None
    except Exception as e:
        if getattr(e, 'code', None) == '22023':
            raise _member_error(400, 'invalid_settings', '設定の値が正しくありません。') from None
        logger.error('ポイントの設定を変えられませんでした: %s', error_summary(e))
        raise _unavailable() from None
    # 4. 戻り値の形を確かめて返す（OFF にして確保中が残れば警告を付ける）
    enabled, rate = state.get('enabled'), state.get('rate_bp')
    if not isinstance(enabled, bool) or type(rate) is not int:
        logger.error('ポイントの設定の戻り値の値が想定外です')
        raise _unavailable()
    warning = _HELD_WARNING.format(n=held) if body.enabled is False and held else None
    return {'enabled': enabled, 'rate_bp': rate, 'held_count': held, 'warning': warning}


@admin_router.get('/{user_id}')
def admin_get_member(user_id: str, _=Depends(require_admin)) -> dict:
    """会員 1 人の情報（退会済みも含む）と、その会員の注文の一覧（新しい順・最大 ADMIN_MEMBER_ORDERS_LIMIT 件）を返す。

    Args:
        user_id: 会員のユーザー ID（UUID）
        _: require_admin の結果（管理者であることの確認だけに使い、値は使わない）

    Returns:
        {'member': {'user_id', 'email', 'email_confirmed_at', 'last_sign_in_at', 'name', 'name_kana', 'phone',
                    'postal_code', 'prefecture', 'city', 'address_line1', 'address_line2', 'created_at',
                    'updated_at', 'withdrawn_at'},
         'orders': [{'id', 'order_no', 'created_at', 'status', 'total', 'delivery_method', 'event_name'}]}。
        退会して Auth のユーザーを消したあとは email などが null

    Raises:
        HTTPException(401・403・503): require_admin と同じ
        HTTPException(404): 会員がいない・ID の形が違う
        HTTPException(503): DB の障害
    """
    # 1. ID の形を確かめる（UUID でなければ 404）。
    if not is_uuid(user_id):
        raise HTTPException(status_code=404, detail='Not found')
    # 2. 会員の情報を DB 関数で読む（メールなどは auth.users から DB の中で結ぶ）。
    try:
        # 変数の内容: rows: 会員の行（0 件か 1 件）。
        rows = _rows(admin_supabase.rpc('admin_get_member', {'p_user_id': user_id}).execute())
    except Exception as e:
        logger.error('会員の詳細の読み込みに失敗しました: %s', error_summary(e))
        raise _unavailable() from None
    if not rows:
        raise HTTPException(status_code=404, detail='Not found')
    # 3. その会員の注文を新しい順に読む。
    try:
        # 変数の内容: orders: 会員の注文の行。
        orders = _rows(
            admin_supabase.table('orders').select(_ADMIN_MEMBER_ORDER_SELECT)
            .eq('member_id', user_id).order('created_at', desc=True).limit(ADMIN_MEMBER_ORDERS_LIMIT).execute()
        )
    except Exception as e:
        logger.error('会員の注文の読み込みに失敗しました: %s', error_summary(e))
        raise _unavailable() from None
    # 4. 返す列を限定して返す。
    # 変数の内容: member: 会員の行。
    member = rows[0]
    return {
        'member': {k: member.get(k) for k in (
            'user_id', 'email', 'email_confirmed_at', 'last_sign_in_at', *_PROFILE_FIELDS,
            'created_at', 'updated_at', 'withdrawn_at')},
        'orders': [
            {
                'id': o.get('id'),
                'order_no': _order_no(o['id']) if isinstance(o.get('id'), str) else None,
                **{k: o.get(k) for k in ('created_at', 'status', 'total', 'delivery_method', 'event_name')},
            }
            for o in orders
        ],
    }
