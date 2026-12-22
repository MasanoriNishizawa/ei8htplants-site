"""会員（購入者）の API と、管理画面の会員の API（段階 2-1。migrations/038_members.sql）。

会員の API（/api/members/me...）:
- POST  /api/members/me/initialize        会員登録の確定（members の行を作る。再実行可。退会済みは 409）
- GET   /api/members/me                   会員情報
- PATCH /api/members/me                   会員情報の更新（送った項目だけ。取得時の updated_at が必須。食い違えば 409）
- GET   /api/members/me/orders            購入履歴の一覧（ページ送り）
- GET   /api/members/me/points            ポイント残高（準備中の読み取り専用）
- GET   /api/members/me/orders/{order_id} 購入履歴の詳細（本人の注文だけ。他人の注文は 404）
- POST  /api/members/me/card-token        会員証 QR の一時トークンの発行（有効期限 5 分。DB 関数で有効な会員かを確かめて保存）
- POST  /api/members/me/withdraw          退会（直近 5 分以内にパスワードでログインし直したトークンが必要）

管理者の API（/api/admin/members...）:
- POST /api/admin/members/search             会員一覧（本文 {q, page}。メール・氏名・フリガナで検索。注文数・最終購入日つき）。
                                             検索語にメール・氏名が入るので、アクセスログに残る URL のクエリでは受け取らない
- GET  /api/admin/members/deletions          Auth のユーザー削除が済んでいない退会の件数
- POST /api/admin/members/deletions/retry    Auth のユーザー削除の再試行
- GET  /api/admin/members/{user_id}          会員の詳細と注文の一覧
- GET  /api/admin/members/{user_id}/points   会員のポイント残高（管理者のみ）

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
from datetime import datetime, timedelta, timezone
from typing import Any, Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, field_validator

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
from ..rate_limit import client_ip, member_card_limiter, member_limiter, member_write_limiter
from ..utils.errors import error_summary
from ..utils.ids import is_uuid
from .orders import _CARRIER_TRACKING_URL, _order_no

# 変数の内容: logger: モジュール名を使って記録するロガー。
logger = logging.getLogger(__name__)

# 会員の API のルーター（/api/members）
router = APIRouter(prefix='/members', tags=['members'])
# 管理者の会員の API のルーター（/api/admin/members）
admin_router = APIRouter(prefix='/admin/members', tags=['admin-members'])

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
    'order_items(product_name, price, quantity)'
)
# 購入履歴の詳細で返す注文の列（checkout_id・square_payment_id・cod_notification_state・cod_shipping_notified_at は返さない）
_MEMBER_ORDER_DETAIL_SELECT = (
    'id, created_at, status, subtotal, shipping_fee, total, delivery_method, event_name, pickup_code, '
    'cod_shipping_fee, carrier, tracking_number, customer_name, customer_email, customer_phone, postal_code, '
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
         'delivery_method', 'event_name', 'items': [{'product_name', 'price', 'quantity'}]}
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
        'items': [
            {'product_name': i.get('product_name'), 'price': i.get('price'), 'quantity': i.get('quantity')}
            for i in items if isinstance(i, dict)
        ],
    }


def _point_balance(user_id: str) -> dict:
    """指定会員のポイント記録を読む。記録が無ければ残高 0 を返す。

    Args:
        user_id: 認証済みまたは管理者が選択した会員の ID。
    Returns:
        balance と expires_at を含む辞書。利用可能額の計算や失効処理はまだ行わない。
    """
    try:
        rows = _rows(admin_supabase.table('point_accounts').select('member_id,balance,expires_at')
                     .eq('member_id', user_id).limit(2).execute())
        if not rows:
            return {'balance': 0, 'expires_at': None}
        if len(rows) != 1 or rows[0].get('member_id') != user_id:
            raise ValueError('ポイント残高の応答が不正です')
        row = rows[0]
        balance, expiry = row.get('balance'), row.get('expires_at')
        if (type(balance) is not int or not 0 <= balance <= MAX_POINT_BALANCE or 'expires_at' not in row
                or (expiry is not None and _parse_timestamp(expiry) is None)
                or (balance > 0 and expiry is None)):
            raise ValueError('ポイント残高の値が不正です')
        return {'balance': balance, 'expires_at': expiry}
    except Exception as e:
        logger.error('ポイント残高を確認できませんでした: %s', error_summary(e))
        raise _unavailable() from None


@router.get('/me/points')
def get_my_points(request: Request, user: AuthUser = Depends(require_confirmed_member)) -> dict:
    """認証済みの会員本人のポイント記録を返す。"""
    member_limiter.check(client_ip(request))
    return _point_balance(user['id'])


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


@router.post('/me/card-token')
def issue_card_token(request: Request, user: AuthUser = Depends(require_confirmed_member)) -> dict:
    """会員証 QR の一時トークンを発行する（有効期限 5 分）。

    QR の中身はこの乱数だけ（会員 ID・メール・名前は入れない）。DB には SHA-256 だけを保存する。
    保存は DB 関数 member_issue_card_token で行う。関数は有効な会員の行を FOR SHARE でロックして確かめてから、
    同じトランザクションでトークンを保存する（退会と同時に走っても、退会後にトークンが残らない）。
    同じ人が複数の端末・タブで同時に表示できる（発行のたびに前のトークンを消さない）。期限切れの掃除も関数の中で行う。

    Args:
        request: 回数制限に使う送り元の IP を読むためのリクエスト（この API はユーザー ID で数えるので使わない）
        user: 確認済みの会員

    Returns:
        {'token': QR に入れる文字列（URL で安全な base64・43 文字）, 'expires_at': 有効期限（DB が決めた時刻）,
         'ttl_seconds': 有効期限までの秒数}

    Raises:
        HTTPException(401・403・503): require_confirmed_member と同じ
        HTTPException(403): 発行の時点で退会済みだった（code=member_withdrawn）
        HTTPException(429): 回数制限（会員ごとに 1 分 6 回まで）
        HTTPException(503): DB の障害
    """
    # 1. 回数制限（会員のユーザー ID ごと）。
    member_card_limiter.check(user['id'])
    # 2. 乱数とそのハッシュを作る（乱数そのものは保存しない・ログに出さない）。
    # 変数の内容: token: QR に入れる乱数、token_hash: その SHA-256（16 進 64 文字）。
    token = secrets.token_urlsafe(_CARD_TOKEN_BYTES)
    token_hash = hashlib.sha256(token.encode('ascii')).hexdigest()
    # 3. DB 関数で、有効な会員かの確認と保存を 1 トランザクションで行う。戻り値は有効期限（発行できなければ None）。
    try:
        # 変数の内容: expires_at: DB が決めた有効期限（ISO 形式の文字列。退会済みなら None）。
        expires_at = admin_supabase.rpc('member_issue_card_token', {
            'p_user_id': user['id'], 'p_token_hash': token_hash, 'p_ttl_seconds': CARD_TOKEN_TTL_SECONDS,
        }).execute().data
    except Exception as e:
        logger.error('会員証のトークンの保存に失敗しました: %s', error_summary(e))
        raise _unavailable() from None
    # 4. 発行できなかった（認証のあとに退会された）なら 403。想定外の戻り値は 503。
    if expires_at is None:
        raise _member_error(403, 'member_withdrawn', 'この会員は退会済みです。')
    if not isinstance(expires_at, str) or not expires_at:
        logger.error('member_issue_card_token の戻り値が想定外です: %s', type(expires_at).__name__)
        raise _unavailable()
    return {'token': token, 'expires_at': expires_at, 'ttl_seconds': CARD_TOKEN_TTL_SECONDS}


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


@admin_router.get('/{user_id}/points')
def admin_get_member_points(user_id: str, _=Depends(require_admin)) -> dict:
    """管理者が有効な会員のポイント記録を読む。"""
    if not is_uuid(user_id):
        raise HTTPException(status_code=404, detail='Not found')
    # 1. 会員の存在と退会状態を確かめ、存在しない ID を 0 ポイントと誤認しない。
    member = _load_profile_row(user_id)
    if member is None or _withdrawn(member):
        raise HTTPException(status_code=404, detail='Not found')
    # 2. 記録だけを読み、会員情報を返さない。
    return _point_balance(user_id)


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
