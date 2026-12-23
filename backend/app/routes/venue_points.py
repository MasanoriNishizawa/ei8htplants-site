"""会場（イベント）で、管理者が会員の QR 会員証を読み取ってポイントを使用・付与する API
（段階 2-3。migrations/042_venue_points.sql・043_venue_use.sql）。

流れ（スマホの管理画面）:
  0. 会員が自分のスマホの会員証の画面で、使うポイント U（0 か 100 の倍数）を選んでから QR を出す
     （POST /api/members/me/card-token の use_points。トークンに U が結びつく。使用つきは 120 秒で切れる）
  1. 管理者が会員の QR を読み取る → POST /api/admin/venue-points/resolve で確認用の表示を受け取る
     （名前の頭 1 文字＋伏せ字・残高・トークンの残り秒数・トークンに結びついた使う量 use_points・
     その会員の直近 10 分の会場での操作・今の付与率）
  2. 会場での購入金額 A を入力 → POST /api/admin/venue-points/grant で使用と付与を 1 回で確定する
     （DB 関数 point_venue_settle。付与 P = floor((A − U) × rate_bp / 10000)。U は画面がトークンから受け取った値をそのまま送る。
     DB はトークンの use_points と違えば use_points_mismatch で断る）
  3. 間違えたら 24 時間以内に POST /api/admin/venue-points/{grant_id}/revoke で取り消す（理由必須。使用の戻しと付与の取り消しを一緒に）
  4. GET /api/admin/venue-points で一覧（新しい順・ページ送り）

すべて管理者だけ（Depends(require_admin)）。操作した管理者は members._admin_actor_id で取り、DB 関数の p_actor_id に渡す。

守っていること:
- QR のトークンは本文でだけ受け取る（URL・クエリに載せない）。サーバーで SHA-256 を計算して DB 関数に渡す。
  トークン・ハッシュ・メールは、ログ・エラー文・応答に出さない。入力の誤り（422）の応答にも入力の値を入れない
  （FastAPI の既定の 422 は入力をそのまま返すので、本文は自前で検証する）
- 応答に会員のメール・電話・住所・ユーザー ID を入れない。名前は頭 1 文字＋伏せ字だけ
- 付与の対象が管理者（admin_users と、メールの許可リスト ADMIN_ALLOWED_EMAILS で通る人）・自分自身なら断る。
  許可リストは DB から見えないので、ここで _is_admin_user_strict を使って確かめる（確かめられなければ 503。通さない）
- 付与の前の確認（point_venue_resolve）でトークンがもう無い（token_invalid）・会員が退会済み（member_unavailable）なら、
  対象の確認を飛ばして、そのまま DB の付与関数を呼ぶ。1 回目の付与が成功するとトークンは消えるので、応答が失われた
  再送や同時の 2 本目をここで断ると、DB の冪等の確認（duplicate）に届かず、画面が「QR を読み直す」と案内して二重付与の
  入口になるため。DB は冪等の確認を先に行い、済んでいなければ token_invalid・member_unavailable で断る
  （トークンが無効なら付与は起きないので、許可リストの確認を飛ばしても安全）
- 使用が 0 で、付与するポイントも 0 になる金額（(amount_yen − used_points) × rate_bp < 10000）は zero_points（400）で断る。
  台帳に何も残らないのに会員の期限だけが延びるのを防ぐ（DB 関数でもトークンを消す前に断る）。使用があれば付与 0 でも確定してよい
- 残高の判定は DB 関数が口座のロックの中で行う（確認の残高・画面の値は使わない）
- 付与・取り消し・冪等・1 日の上限・トークンの使い捨ては DB 関数の中で 1 トランザクションで行う
- 回数制限は管理者ごと（確認 1 分 30 回・確定（使用と付与で共有）1 分 10 回・取り消し 1 分 10 回）。確認の失敗も数える
"""
import hashlib
import logging
import re
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Optional

from fastapi import APIRouter, Body, Depends, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator

from ..auth import AuthUser, _is_admin_user_strict, require_admin
from ..db import admin_supabase
from ..rate_limit import venue_grant_limiter, venue_resolve_limiter, venue_revoke_limiter
from ..utils.errors import error_summary
from ..utils.ids import is_uuid
from .members import MAX_POINT_BALANCE, MAX_POINT_RATE_BP, _admin_actor_id, _parse_timestamp, _rows

# 変数の内容: logger: モジュール名を使って記録するロガー。
logger = logging.getLogger(__name__)

# 会場での付与の API のルーター（/api/admin/venue-points）
router = APIRouter(prefix='/admin/venue-points', tags=['admin-venue-points'])

# ============================================================
# 定数（DB の venue_point_config と同じ値にする。変えるときは 042 の venue_point_config・CHECK も合わせて変える）
# ============================================================
# 1 回の金額の上限（円）。入力の段階でも 422 にする
VENUE_MAX_AMOUNT_YEN = 100_000
# 管理者 1 人の 1 日（日本時間）の合計の上限（円）。判定は DB の中で行う。ここでは文言に使うだけ
VENUE_DAILY_LIMIT_YEN = 300_000
# 付与から取り消せるまでの時間。判定は DB の中で行う。ここでは一覧の「取り消せるか」の目安に使う
VENUE_REVOKE_WINDOW = timedelta(hours=24)
# 付与の一覧の 1 ページの件数
VENUE_LIST_PAGE_SIZE = 20
# ページ番号の上限（大きすぎる OFFSET で DB に負担をかけない）
_MAX_PAGE = 1000
# 画面が送る expected_points の上限（1 回の金額の上限 × 付与率の上限）
_MAX_EXPECTED_POINTS = VENUE_MAX_AMOUNT_YEN * MAX_POINT_RATE_BP // 10000
# 使うポイントの単位（100 の倍数だけ使える）。DB の venue_use_config の use_unit と同じ値にする（043）
VENUE_USE_UNIT = 100
# 1 回に使えるポイントの上限（使用は金額以下なので、金額の上限と同じ）
_MAX_USED_POINTS = VENUE_MAX_AMOUNT_YEN
# 会員証のトークンの形（secrets.token_urlsafe(32) の 43 文字の base64url）
_TOKEN_RE = re.compile(r'^[A-Za-z0-9_-]{43}$')
# 名前の伏せ字・名前が無いとき・退会済みのときの表示
_NAME_MASK = '＊＊'
_NO_NAME = 'お名前未登録'
_WITHDRAWN_NAME = '退会済みの会員'
# 付与の一覧で読む列（members の名前は伏せ字にしてから返す）
_LIST_SELECT = ('id, member_id, actor_id, event_id, amount_yen, used_points, rate_bp, points, created_at, '
                'revoked_at, revoked_by, revoke_reason, members(name)')

# 変数の内容: _GRANT_REJECTIONS: 確認・付与を断った理由 → (HTTP ステータス, 画面に出す文言)。
#   400 = 入力の誤り（同じ内容で送り直しても通らない）、404 = 対象が見つからない、
#   409 = 状態による拒否（会員証を出し直す・画面を読み直すなどで解決する）
_GRANT_REJECTIONS = {
    'token_malformed': (400, '会員証の QR ではありません。会員証の画面の QR を読み取ってください。'),
    'invalid_input': (400, '入力が正しくありません。'),
    'over_limit': (400, f'1 回の金額は 1〜{VENUE_MAX_AMOUNT_YEN:,} 円で入力してください。'),
    'use_exceeds_amount': (400, '使うポイントが購入金額を超えています。金額を確かめてください。'),
    'zero_points': (400, '付与するポイントが 0 になるため、付与できません（金額が少ないか、付与率が 0% です）。'),
    'event_not_found': (404, 'イベントが見つかりません。'),
    'member_unavailable': (404, '会員が見つかりません（退会済みの可能性があります）。'),
    'token_invalid': (409, '会員証の QR が無効か、有効期限が切れています。会員証を表示し直してもらってください。'),
    'token_used': (409, 'この会員証の QR はすでに使われました。会員証を表示し直してもらってください。'),
    'points_disabled': (409, 'ポイント機能が停止中のため、付与できません。'),
    'self_grant': (409, '自分自身にはポイントを付与できません。'),
    'target_admin': (409, '管理者のアカウントにはポイントを付与できません。'),
    'daily_limit': (409, f'本日の付与の合計が上限（{VENUE_DAILY_LIMIT_YEN:,} 円）を超えるため、付与できません。'),
    'rate_changed': (409, 'ポイントの付与率が変わりました。会員証を読み取り直して、ポイントを確かめてください。'),
    'operation_conflict': (409, '同じ操作がすでに別の内容で行われています。画面を読み込み直してから、もう一度お試しください。'),
    'use_points_mismatch': (409, '会員が選んだ使用ポイントと一致しません。会員証を読み取り直してください。'),
    'insufficient_balance': (409, 'ポイントの残高が足りません。会員に使うポイントを選び直してもらってください。'),
}
# 変数の内容: _REVOKE_REJECTIONS: 取り消しを断った理由 → (HTTP ステータス, 画面に出す文言)。
_REVOKE_REJECTIONS = {
    'invalid_input': (400, '入力が正しくありません。'),
    'invalid_reason': (400, '理由を 1〜200 文字で入力してください。'),
    'not_found': (404, '付与の記録が見つかりません。'),
    'revoke_expired': (409, '付与から 24 時間を過ぎたため、取り消せません。必要なら会員のポイントの手動調整を使ってください。'),
    'member_unavailable': (409, '会員が退会済みのため、取り消せません（ポイントは退会で失効しています）。'),
}
# 変数の内容: _RESOLVE_REASONS: point_venue_resolve が「見つからない」ときに返す理由。
#   付与（grant）では、この 2 つのときは断らずに DB の付与関数へ進む（冪等の確認を DB に任せる。grant_venue_points を参照）
_RESOLVE_REASONS = ('token_invalid', 'member_unavailable')
# 変数の内容: _BP_DENOMINATOR: 付与率の分母（rate_bp は 1 = 0.01%。ポイント = floor(金額 × rate_bp / 10000)）
_BP_DENOMINATOR = 10000


def _venue_error(status: int, code: str, message: str) -> HTTPException:
    """会場の付与の API の 4xx・5xx を {code, message} の形で作る。

    Args:
        status: HTTP ステータス
        code: 機械が読む理由コード（英字）
        message: 管理者に見せる日本語の文言（トークン・メール・名前は入れない）

    Returns:
        HTTPException
    """
    # 1. 決まった形の detail で例外を作って返す（投げるのは呼び出し側）。
    return HTTPException(status_code=status, detail={'code': code, 'message': message})


def _venue_unavailable() -> HTTPException:
    """DB の障害・想定外の応答で処理できなかったときの 503 を作る（例外の原文は出さない）。

    会員の API の _unavailable（code=member_unavailable）は、ここでは「会員が退会済み」と取り違えるので使わない。

    Returns:
        HTTPException(503)
    """
    # 1. 決まった文言の 503 を返す。
    return _venue_error(503, 'venue_unavailable', 'いまはポイントの処理ができません。時間をおいてもう一度お試しください。')


def _rejection(table: dict, reason: Any, fn_name: str) -> HTTPException:
    """DB 関数が返した理由コードを、決めておいた HTTP ステータスと文言の例外にする。

    Args:
        table: 理由コード → (ステータス, 文言) の表
        reason: DB 関数が返した理由コード
        fn_name: ログに出す DB 関数の名前

    Returns:
        HTTPException（知らない理由なら 503）
    """
    # 1. 表にある理由なら、そのステータスと文言にする。知らない理由は想定外として 503。
    if isinstance(reason, str) and reason in table:
        status, message = table[reason]
        return _venue_error(status, reason, message)
    logger.error('%s が想定外の理由を返しました: %s', fn_name, str(reason)[:40])
    return _venue_unavailable()


def _display_name(initial: Optional[str]) -> str:
    """名前の頭 1 文字から、確認用の表示名（頭 1 文字＋伏せ字）を作る。

    Args:
        initial: 名前の頭 1 文字（名前が無ければ None・空）

    Returns:
        例 '山＊＊'。名前が無ければ 'お名前未登録'
    """
    # 1. 頭 1 文字があれば伏せ字を付ける。無ければ未登録の表示にする。
    if isinstance(initial, str) and initial.strip():
        return initial.strip()[:1] + _NAME_MASK
    return _NO_NAME


def _validation_error(e: ValidationError) -> HTTPException:
    """pydantic の検証エラーを、入力の値を含めない 422 にする（トークンが応答に出ないようにする）。

    Args:
        e: 本文の検証で起きたエラー

    Returns:
        HTTPException(422)。detail は [{'loc', 'msg', 'type'}]（入力の値・ctx は入れない）
    """
    # 1. 場所・文言・種類だけを取り出す。
    return HTTPException(status_code=422, detail=[
        {'loc': ['body', *err.get('loc', ())], 'msg': err.get('msg'), 'type': err.get('type')}
        for err in e.errors(include_url=False, include_context=False, include_input=False)
    ])


def _token_hash(token: str) -> str:
    """会員証のトークンの形を確かめ、SHA-256（16 進 64 文字）を返す。

    Args:
        token: QR から読み取った文字列

    Returns:
        SHA-256 の 16 進文字列

    Raises:
        HTTPException(400): 43 文字の base64url でない（code=token_malformed。値は応答・ログに出さない）
    """
    # 1. 形が違えば、DB を引かずに断る。
    if not isinstance(token, str) or not _TOKEN_RE.fullmatch(token):
        status, message = _GRANT_REJECTIONS['token_malformed']
        raise _venue_error(status, 'token_malformed', message)
    # 2. 会員証の発行（members.issue_card_token）と同じ計算でハッシュにする。
    return hashlib.sha256(token.encode('ascii')).hexdigest()


class VenueResolveBody(BaseModel):
    """会員証の確認の入力（本文）。"""

    # 知らない項目は 422
    model_config = ConfigDict(extra='forbid')

    # QR から読み取った文字列（形は _token_hash で確かめる。長すぎるものは 422）
    token: str = Field(strict=True, max_length=64)


class VenueGrantBody(BaseModel):
    """会場での付与の入力（本文）。"""

    # 知らない項目は 422（actor_id・member_id などを送らせない）
    model_config = ConfigDict(extra='forbid')

    # QR から読み取った文字列（形は _token_hash で確かめる）
    token: str = Field(strict=True, max_length=64)
    # 会場での購入金額（円。整数だけ。true・小数・文字列は 422）
    amount_yen: int = Field(strict=True, ge=1, le=VENUE_MAX_AMOUNT_YEN)
    # 使うポイント（043。整数だけ・0 か 100 の倍数。省略は 0＝付与だけ。100 の倍数でない・範囲外は 422。
    #   画面は確認（resolve）の use_points をそのまま送る。トークンの値と違えば DB が 409 use_points_mismatch で断る）
    used_points: int = Field(0, strict=True, ge=0, le=_MAX_USED_POINTS, multiple_of=VENUE_USE_UNIT)
    # 画面が確認に出した付与ポイント（floor((amount_yen − used_points) × 今の率 / 10000)。違えば 409 rate_changed）
    expected_points: int = Field(strict=True, ge=0, le=_MAX_EXPECTED_POINTS)
    # 操作の ID（画面が 1 回の付与の操作ごとに作る UUID。再送で二重に付与しない）
    operation_id: uuid.UUID
    # イベントの ID（任意。あれば存在を DB で確かめる）
    event_id: Optional[uuid.UUID] = None


class VenueRevokeBody(BaseModel):
    """会場での付与の取り消しの入力（本文）。"""

    # 知らない項目は 422
    model_config = ConfigDict(extra='forbid')

    # 理由（前後の空白を除いて 1〜200 文字。監査の表に残る）
    reason: str = Field(strict=True)

    @field_validator('reason')
    @classmethod
    def _strip_reason(cls, v: str) -> str:
        """理由の前後の空白を除いてから、1〜200 文字かを確かめる（DB 関数も同じく確かめる）。

        Args:
            v: 理由

        Returns:
            前後の空白を除いた理由

        Raises:
            ValueError: 空白だけ・200 文字を超えるとき（422）
        """
        # 1. 前後の空白を除いて長さを確かめる
        stripped = v.strip()
        if not stripped:
            raise ValueError('理由を入力してください')
        if len(stripped) > 200:
            raise ValueError('理由は 200 文字以内で入力してください')
        return stripped


def _parse_body(model: type[BaseModel], payload: Any) -> Any:
    """本文を pydantic のモデルで検証する。失敗は入力の値を含めない 422 にする。

    Args:
        model: 検証に使うモデル
        payload: 受け取った本文（JSON を読んだ値）

    Returns:
        検証済みのモデル

    Raises:
        HTTPException(422): 形が違う
    """
    # 1. 検証し、失敗したら値を含めない 422 にする。
    try:
        return model.model_validate(payload)
    except ValidationError as e:
        raise _validation_error(e) from None


def _is_int(value: Any, low: int, high: int) -> bool:
    """値が bool でない整数で、範囲内かを返す。

    Args:
        value: 確かめる値
        low: 下限（含む）
        high: 上限（含む）

    Returns:
        範囲内の整数なら True
    """
    # 1. bool は int の仲間なので除く。
    return type(value) is int and low <= value <= high


def _recent_item(item: Any) -> dict:
    """直近の会場付与 1 件の形を確かめ、返す項目に絞る。

    Args:
        item: point_venue_resolve の recent の要素

    Returns:
        {'created_at', 'amount_yen', 'used_points'（使ったポイント。043）, 'points'（付与したポイント）, 'revoked'}

    Raises:
        ValueError: 形が違う
    """
    # 1. 項目ごとに形を確かめる（付与は使用があれば 0 もある。使用は 0 以上で金額以下）。
    if (not isinstance(item, dict) or _parse_timestamp(item.get('created_at')) is None
            or not _is_int(item.get('amount_yen'), 1, VENUE_MAX_AMOUNT_YEN)
            or not _is_int(item.get('used_points'), 0, _MAX_USED_POINTS)
            or not _is_int(item.get('points'), 0, _MAX_EXPECTED_POINTS)
            or not isinstance(item.get('revoked'), bool)):
        raise ValueError('直近の会場付与の形が想定外です')
    return {k: item[k] for k in ('created_at', 'amount_yen', 'used_points', 'points', 'revoked')}


def _resolve_or_reason(token_hash: str) -> tuple[Optional[dict], Optional[str]]:
    """DB 関数 point_venue_resolve でトークンの持ち主と確認用の情報を読む（トークンを消費しない）。

    「見つからない」（token_invalid・member_unavailable）は例外にせず、理由として返す。
    付与（grant）は、この 2 つのときも DB の付与関数へ進んで冪等の確認を受けるため。

    Args:
        token_hash: トークンの SHA-256

    Returns:
        (情報, None) または (None, 理由)。
        情報は {'user_id', 'display_name', 'email', 'email_confirmed', 'balance', 'ttl_seconds', 'enabled', 'rate_bp',
        'use_points'（トークンに結びついた使う量。0 は付与だけ）, 'recent'}
        （user_id・email・email_confirmed はサーバーの中だけで使い、応答には入れない）。
        理由は 'token_invalid'（トークンが無い・期限切れ・使用済みで消えた）か 'member_unavailable'（会員が退会済み）

    Raises:
        HTTPException(503): DB の障害・想定外の応答（知らない理由を含む）
    """
    # 1. DB 関数を呼ぶ（失敗は型名とコードだけをログに残す。ハッシュは出さない）
    try:
        data = admin_supabase.rpc('point_venue_resolve', {'p_token_hash': token_hash}).execute().data
    except Exception as e:
        logger.error('会員証の確認に失敗しました: %s', error_summary(e))
        raise _venue_unavailable() from None
    # 2. 見つからなければ理由で分ける
    if not isinstance(data, dict) or not isinstance(data.get('found'), bool):
        logger.error('point_venue_resolve の戻り値の形が想定外です: %s', type(data).__name__)
        raise _venue_unavailable()
    if not data['found']:
        reason = data.get('reason')
        if reason not in _RESOLVE_REASONS:
            # 知らない理由は想定外として 503（_rejection が記録する）
            raise _rejection({}, reason, 'point_venue_resolve')
        return None, reason
    # 3. 値の形を確かめる（0 や「管理者ではない」と取り違えない）
    try:
        user_id, email, confirmed = data.get('user_id'), data.get('email'), data.get('email_confirmed')
        initial = data.get('name_initial')
        recent = data.get('recent')
        if (not isinstance(user_id, str) or not is_uuid(user_id)
                or (email is not None and not isinstance(email, str)) or not isinstance(confirmed, bool)
                or (initial is not None and not isinstance(initial, str))
                or not _is_int(data.get('balance'), -MAX_POINT_BALANCE, MAX_POINT_BALANCE)
                or not _is_int(data.get('ttl_seconds'), 0, 24 * 60 * 60)
                or not isinstance(data.get('enabled'), bool)
                or not _is_int(data.get('rate_bp'), 0, MAX_POINT_RATE_BP)
                or not _is_int(data.get('use_points'), 0, MAX_POINT_BALANCE)
                or data['use_points'] % VENUE_USE_UNIT != 0
                or not isinstance(recent, list)):
            raise ValueError('point_venue_resolve の値が想定外です')
        items = [_recent_item(r) for r in recent]
    except ValueError as e:
        logger.error('会員証の確認の応答が想定外です: %s', error_summary(e))
        raise _venue_unavailable() from None
    return {
        'user_id': user_id, 'display_name': _display_name(initial), 'email': email, 'email_confirmed': confirmed,
        'balance': data['balance'], 'ttl_seconds': data['ttl_seconds'], 'enabled': data['enabled'],
        'rate_bp': data['rate_bp'], 'use_points': data['use_points'], 'recent': items,
    }, None


def _resolve(token_hash: str) -> dict:
    """_resolve_or_reason と同じく確認用の情報を読み、「見つからない」は 404・409 の例外にする（確認の API 用）。

    Args:
        token_hash: トークンの SHA-256

    Returns:
        _resolve_or_reason の情報（辞書）

    Raises:
        HTTPException(404): 会員が退会済み（code=member_unavailable）
        HTTPException(409): トークンが無い・期限切れ（code=token_invalid）
        HTTPException(503): DB の障害・想定外の応答
    """
    # 1. 読んで、理由があれば決めておいたステータスの例外にする
    resolved, reason = _resolve_or_reason(token_hash)
    if resolved is None:
        raise _rejection(_GRANT_REJECTIONS, reason, 'point_venue_resolve')
    return resolved


def _min_amount_yen(rate_bp: int, use_points: int = 0) -> Optional[int]:
    """確定できる最小の金額（円）を返す（画面の目安。最終の判定は DB 関数が行う）。

    使用があるとき（use_points > 0）は、付与が 0 でも確定できるので、使用 ≤ 金額の条件から use_points が最小。
    使用が無いときは、付与が 1 以上になる最小の金額 ceil(10000 / rate_bp)。

    Args:
        rate_bp: 付与率（1 = 0.01%）
        use_points: トークンに結びついた使う量（0 は付与だけ）

    Returns:
        最小の金額。使用が無く率が 0 なら、どの金額でも 0 ポイントで確定できないので None
    """
    # 1. 使用があれば、使用の量が最小の金額
    if use_points > 0:
        return use_points
    # 2. 率が 0 なら付与できない。正なら切り上げの割り算（-(-a // b)）
    if rate_bp <= 0:
        return None
    return -(-_BP_DENOMINATOR // rate_bp)


def _is_zero_points(amount_yen: int, used_points: int, rate_bp: int) -> bool:
    """使用が 0 で、付与するポイントも 0 になるか（(amount_yen − used_points) × rate_bp < 10000）を返す。

    使用があれば、付与が 0 でも使用だけで確定してよいので False。

    Args:
        amount_yen: 会場での購入金額（円）
        used_points: 使うポイント
        rate_bp: 付与率（1 = 0.01%）

    Returns:
        確定できない（使用も付与も 0）なら True
    """
    # 1. 使用があれば確定できる。無ければ floor(金額 × 率 / 10000) が 0 になる条件
    if used_points > 0:
        return False
    return amount_yen * rate_bp < _BP_DENOMINATOR


def _target_block_reason(resolved: dict, actor: str) -> Optional[str]:
    """付与の対象が、自分自身か管理者（admin_users・許可リスト）なら、その理由コードを返す。

    Args:
        resolved: _resolve の結果
        actor: 操作している管理者のユーザー ID

    Returns:
        'self_grant'・'target_admin'、付与してよければ None

    Raises:
        HTTPException(503): 管理者かどうかを確かめられなかった（通さない）
    """
    # 1. 自分自身は断る
    if resolved['user_id'] == actor:
        return 'self_grant'
    # 2. 管理者（許可リスト・admin_users）かを、会員 API と同じ厳しい判定で確かめる（失敗は 503）
    target: AuthUser = {'id': resolved['user_id'], 'email': resolved['email'], 'email_confirmed': resolved['email_confirmed']}
    if _is_admin_user_strict(target):
        return 'target_admin'
    return None


@router.post('/resolve')
def resolve_member_card(payload: Any = Body(...), admin: AuthUser = Depends(require_admin)) -> dict:
    """管理者が読み取った会員証の QR を確かめ、付与の前の確認用の表示を返す（トークンは消費しない）。

    Args:
        payload: 本文 {token: QR から読み取った文字列}
        admin: require_admin の結果（操作した管理者。回数制限のキーと、自分自身の判定に使う）

    Returns:
        {'display_name': 名前の頭 1 文字＋伏せ字（名前が無ければ「お名前未登録」）, 'balance': 使える残高,
         'ttl_seconds': トークンの残り秒数, 'enabled': ポイント機能のスイッチ, 'rate_bp': 今の付与率,
         'use_points': この QR に結びついた使う量（会員が選んだ値。0 は付与だけ。確定のときに used_points としてそのまま送る）,
         'max_amount_yen': 1 回の金額の上限,
         'min_amount_yen': 確定できる最小の金額（使用があれば use_points。無ければ ceil(10000 / rate_bp)。
                           使用が無く率が 0 なら null）,
         'grantable': 確定できるか,
         'blocked_reason': 確定できない理由（'target_admin'・'self_grant'・'points_disabled'・
                           'zero_points'（使用が無く率が 0%）・'insufficient_balance'（使う量が今の残高より多い）。
                           確定できれば null）,
         'blocked_message': その文言（確定できれば null）,
         'recent': [{'created_at', 'amount_yen', 'used_points', 'points', 'revoked'}]
                   （この会員への直近 10 分の会場での操作。新しい順）}

    Raises:
        HTTPException(400): QR の形が違う（code=token_malformed）
        HTTPException(401・403・503): require_admin と同じ
        HTTPException(404): 会員が退会済み（code=member_unavailable）
        HTTPException(409): トークンが無い・期限切れ・使用済み（code=token_invalid）
        HTTPException(422): 本文の形が違う（入力の値は応答に入れない）
        HTTPException(429): 回数制限（管理者ごとに 1 分 30 回。失敗も数える）
        HTTPException(503): DB の障害・管理者かどうかを確かめられない
    """
    # 1. 操作した管理者を確かめ、回数を数える（失敗も数えるので最初に数える）
    actor = _admin_actor_id(admin)
    venue_resolve_limiter.check(actor)
    # 2. 本文とトークンの形を確かめ、ハッシュにして持ち主を読む
    body = _parse_body(VenueResolveBody, payload)
    resolved = _resolve(_token_hash(body.token))
    # 3. 確定できない理由（自分自身・管理者・スイッチ OFF・使用が無く率が 0% でどの金額でも 0 ポイント・
    #    使う量が今の残高より多い）を決める（画面の目安。最終の判定は確定のときに DB 関数が口座のロックの中で行う）
    use_points = resolved['use_points']
    blocked = _target_block_reason(resolved, actor)
    if blocked is None and not resolved['enabled']:
        blocked = 'points_disabled'
    if blocked is None and use_points == 0 and resolved['rate_bp'] <= 0:
        blocked = 'zero_points'
    if blocked is None and use_points > resolved['balance']:
        blocked = 'insufficient_balance'
    # 4. 確認用の項目だけを返す（ユーザー ID・メールは返さない）
    return {
        'display_name': resolved['display_name'],
        'balance': resolved['balance'],
        'ttl_seconds': resolved['ttl_seconds'],
        'enabled': resolved['enabled'],
        'rate_bp': resolved['rate_bp'],
        'use_points': use_points,
        'max_amount_yen': VENUE_MAX_AMOUNT_YEN,
        'min_amount_yen': _min_amount_yen(resolved['rate_bp'], use_points),
        'grantable': blocked is None,
        'blocked_reason': blocked,
        'blocked_message': _GRANT_REJECTIONS[blocked][1] if blocked else None,
        'recent': resolved['recent'],
    }


@router.post('/grant')
def grant_venue_points(payload: Any = Body(...), admin: AuthUser = Depends(require_admin)) -> dict:
    """会場での購入で、会員のポイントの使用と付与を 1 回で確定する（DB 関数 point_venue_settle。トークンはここで使い捨てにする）。

    使用 U（used_points）は、会員が選んでトークンに結びつけた量（確認の use_points）と同じでなければ DB が断る。
    付与 P = floor((amount_yen − U) × 今の率 / 10000)。U が 0 なら 042 の付与と同じ動き。
    同じ operation_id の再送は、内容（トークン・金額・使用・管理者）が同じなら何もせず result=duplicate を返す
    （金額・使用・付与は記録されている値）。
    1 回目の付与でトークンは消えるので、再送では前の確認が token_invalid になるが、その場合も DB の付与関数を呼び、
    DB の冪等の確認で duplicate を返す（済んでいなければ DB が 409 token_invalid を返す）。
    確認（resolve）から時間がたってトークンの期限が切れていれば 409 token_invalid になる。

    Args:
        payload: 本文 {token, amount_yen, used_points?（省略は 0）, expected_points, operation_id, event_id?}
        admin: require_admin の結果（操作した管理者の ID を p_actor_id に渡す）

    Returns:
        {'result': 'applied'（確定した）| 'duplicate'（同じ操作がすでに済んでいた）,
         'amount_yen': 購入金額, 'used_points': 使ったポイント, 'points': 付与したポイント（使用があれば 0 もある）,
         'balance': 処理のあとの残高（duplicate で会員が退会済みなら null）, 'grant_id': 記録の ID（取り消しに使う）,
         'display_name': 名前の頭 1 文字＋伏せ字（duplicate で会員が退会済みなら「退会済みの会員」）}

    Raises:
        HTTPException(400): QR の形が違う（token_malformed）・入力の誤り（invalid_input・over_limit）・
                            使用が金額を超える（use_exceeds_amount）・使用も付与も 0 になる（zero_points）
        HTTPException(401・403・503): require_admin と同じ
        HTTPException(404): イベントが無い（event_not_found）・会員が退会済み（member_unavailable）
        HTTPException(409): token_invalid・token_used・points_disabled・self_grant・target_admin・daily_limit・
                            rate_changed・operation_conflict・use_points_mismatch・insufficient_balance
        HTTPException(422): 本文の形が違う（amount_yen が整数でない・範囲外、used_points が 100 の倍数でない・負・範囲外、
                            operation_id が UUID でない、知らない項目など）
        HTTPException(429): 回数制限（管理者ごとに 1 分 10 回）
        HTTPException(503): DB の障害・戻り値が想定外・管理者かどうかを確かめられない
    """
    # 1. 操作した管理者を確かめ、回数を数える
    actor = _admin_actor_id(admin)
    venue_grant_limiter.check(actor)
    # 2. 本文とトークンの形を確かめる。使用が金額を超えるものは DB を引かずに断る（DB 関数も同じく断る）
    body = _parse_body(VenueGrantBody, payload)
    token_hash = _token_hash(body.token)
    if body.used_points > body.amount_yen:
        raise _rejection(_GRANT_REJECTIONS, 'use_exceeds_amount', 'venue_grant')
    # 3. 対象を確かめ直す（DB の障害・想定外の応答は 503 で止める）
    resolved, missing = _resolve_or_reason(token_hash)
    if resolved is not None:
        # 3-1. トークンが生きている: 許可リストの管理者は DB から見えないので、ここで断る（admin_users と自分自身は DB でも断る）。
        #      トークンが生きている＝この QR での付与はまだ成功していないので、duplicate を取りこぼすことはない
        blocked = _target_block_reason(resolved, actor)
        if blocked:
            raise _rejection(_GRANT_REJECTIONS, blocked, 'venue_grant')
        # 3-2. 使用が 0 で、今の率で 0 ポイントになる金額は断る（スイッチ OFF のときは DB の points_disabled に任せる。
        #      確認のあとに率が変わることもあるので、最終の判定は DB 関数が行う。use_points_mismatch・残高も DB が判定する）
        if resolved['enabled'] and _is_zero_points(body.amount_yen, body.used_points, resolved['rate_bp']):
            raise _rejection(_GRANT_REJECTIONS, 'zero_points', 'venue_grant')
    # 3-3. トークンがもう無い（token_invalid）・会員が退会済み（member_unavailable）なら、ここでは断らずに DB へ進む。
    #      1 回目の付与が成功してトークンが消えたあとの再送・同時の 2 本目を、DB の冪等の確認で duplicate にするため。
    #      済んでいなければ DB が token_invalid・member_unavailable を返す（トークンが無効なので付与は起きない）
    # 4. DB 関数で使用と付与を確定する（冪等・上限・率・使う量の一致・残高・トークンの使い捨て・台帳への追記は
    #    DB の中で 1 トランザクション）
    try:
        result = admin_supabase.rpc('point_venue_settle', {
            'p_token_hash': token_hash, 'p_amount_yen': body.amount_yen, 'p_used_points': body.used_points,
            'p_expected_points': body.expected_points,
            'p_event_id': str(body.event_id) if body.event_id else None, 'p_operation_id': str(body.operation_id),
            'p_actor_id': actor,
        }).execute().data
    except Exception as e:
        logger.error('会場でのポイントの確定に失敗しました: %s', error_summary(e))
        raise _venue_unavailable() from None
    # 5. 戻り値を分ける（拒否は理由コードで、成功は結果・金額・使用・付与・残高・ID）
    if not isinstance(result, dict) or not isinstance(result.get('ok'), bool):
        logger.error('point_venue_settle の戻り値の形が想定外です: %s', type(result).__name__)
        raise _venue_unavailable()
    if not result['ok']:
        raise _rejection(_GRANT_REJECTIONS, result.get('reason'), 'point_venue_settle')
    kind, points, balance, grant_id = result.get('result'), result.get('points'), result.get('balance'), result.get('grant_id')
    amount, used = result.get('amount_yen'), result.get('used_points')
    if (kind not in ('applied', 'duplicate') or not _is_int(points, 0, _MAX_EXPECTED_POINTS)
            or not _is_int(amount, 1, VENUE_MAX_AMOUNT_YEN) or not _is_int(used, 0, _MAX_USED_POINTS)
            or not (_is_int(balance, -MAX_POINT_BALANCE, MAX_POINT_BALANCE) or (balance is None and kind == 'duplicate'))
            or not isinstance(grant_id, str) or not is_uuid(grant_id)):
        logger.error('point_venue_settle の成功の値が想定外です')
        raise _venue_unavailable()
    # 6. 表示名を決める（確認が成功していればその表示名。確認を飛ばしたときは DB の戻り値の name_initial から作る）
    if resolved is not None:
        display_name = resolved['display_name']
    else:
        if kind == 'applied':
            # 確認でトークンが無効だったのに付与できた（トークンは消えたら戻らないので、本来起きない）。
            # 付与はもう確定しているので応答は返すが、許可リストの確認を飛ばしているので調べられるよう記録する
            logger.error('point_venue_settle: 確認では %s だったのに確定されました（grant_id=%s）', missing, grant_id)
        initial = result.get('name_initial')
        if kind == 'duplicate' and balance is None:
            display_name = _WITHDRAWN_NAME
        else:
            display_name = _display_name(initial if isinstance(initial, str) else None)
    return {'result': kind, 'amount_yen': amount, 'used_points': used, 'points': points, 'balance': balance,
            'grant_id': grant_id, 'display_name': display_name}


@router.post('/{grant_id}/revoke')
def revoke_venue_points(grant_id: str, payload: Any = Body(None), admin: AuthUser = Depends(require_admin)) -> dict:
    """会場での確定を取り消す（DB 関数 point_venue_revoke。確定から 24 時間以内・理由必須・管理者ならだれでも）。

    使用があった記録は、使用の戻し（venue_use_refund）と付与の取り消し（venue_revoke）を 1 トランザクションで行う（043）。
    取り消しで残高がマイナスになるのは認める（すでに使った分）。延ばした期限・最終購入日は戻さない。

    Args:
        grant_id: 付与の ID（UUID でなければ 404）
        payload: 本文 {reason: 理由（1〜200 文字）}（形はここで VenueRevokeBody で確かめる）
        admin: require_admin の結果（取り消した管理者の ID を p_actor_id に渡す）

    Returns:
        {'result': 'revoked'（取り消した）| 'duplicate'（すでに取り消し済み）, 'points_revoked': 取り消した付与,
         'points_refunded': 戻した使用（043。使用が無ければ 0）,
         'balance': 取り消しのあとの残高（会員が退会済みなどで分からなければ null）}

    Raises:
        HTTPException(400): invalid_input・invalid_reason
        HTTPException(401・403・503): require_admin と同じ
        HTTPException(404): 付与が無い・ID の形が違う（not_found）
        HTTPException(409): revoke_expired（24 時間を過ぎた）・member_unavailable（会員が退会済み）・
                            retry（同時の退会と重なった。もう一度試す）
        HTTPException(422): 本文の形が違う（理由が無い・空・長すぎる・文字列でない・知らない項目）。
                            detail は {code: 'invalid_reason', message}（FastAPI の既定の 422 と違い、入力の値＝理由の文字列を返さない。
                            コードは DB が理由の長さで断る 400 と同じにして、画面の案内の表をそのまま使えるようにする）
        HTTPException(429): 回数制限（管理者ごとに 1 分 10 回）
        HTTPException(503): DB の障害・戻り値が想定外
    """
    # 1. 操作した管理者を確かめ、回数を数える。ID の形が違えば DB を引かずに 404
    actor = _admin_actor_id(admin)
    venue_revoke_limiter.check(actor)
    if not is_uuid(grant_id):
        raise _rejection(_REVOKE_REJECTIONS, 'not_found', 'venue_revoke')
    # 2. 本文を確かめる（失敗は入力の値を含めない {code, message} の 422）
    try:
        body = VenueRevokeBody.model_validate(payload)
    except ValidationError:
        raise _venue_error(422, 'invalid_reason', _REVOKE_REJECTIONS['invalid_reason'][1]) from None
    # 3. DB 関数で取り消す
    try:
        result = admin_supabase.rpc('point_venue_revoke', {
            'p_grant_id': grant_id, 'p_reason': body.reason, 'p_actor_id': actor,
        }).execute().data
    except Exception as e:
        if getattr(e, 'code', None) == '40001':
            raise _venue_error(409, 'retry', '同時に別の処理が行われました。もう一度お試しください。') from None
        logger.error('会場での付与の取り消しに失敗しました: %s', error_summary(e))
        raise _venue_unavailable() from None
    # 4. 戻り値を分ける
    if not isinstance(result, dict) or not isinstance(result.get('ok'), bool):
        logger.error('point_venue_revoke の戻り値の形が想定外です: %s', type(result).__name__)
        raise _venue_unavailable()
    if not result['ok']:
        raise _rejection(_REVOKE_REJECTIONS, result.get('reason'), 'point_venue_revoke')
    kind, revoked, balance = result.get('result'), result.get('points_revoked'), result.get('balance')
    refunded = result.get('points_refunded')
    if (kind not in ('revoked', 'duplicate') or not _is_int(revoked, 0, _MAX_EXPECTED_POINTS)
            or not _is_int(refunded, 0, _MAX_USED_POINTS)
            or not (balance is None or _is_int(balance, -MAX_POINT_BALANCE, MAX_POINT_BALANCE))):
        logger.error('point_venue_revoke の成功の値が想定外です')
        raise _venue_unavailable()
    return {'result': kind, 'points_revoked': revoked, 'points_refunded': refunded, 'balance': balance}


def _list_item(row: dict, actor: str, now: datetime) -> dict:
    """付与の一覧の 1 件を作る（会員の名前は頭 1 文字＋伏せ字。会員の ID は返さない）。

    Args:
        row: venue_point_grants の行（members(name) を含む）
        actor: 一覧を見ている管理者のユーザー ID（自分の付与かの印に使う）
        now: 今の時刻（取り消せるかの目安に使う）

    Returns:
        {'id', 'display_name', 'member_withdrawn', 'amount_yen', 'used_points'（使ったポイント。043）, 'rate_bp',
         'points'（付与したポイント）, 'actor_id', 'by_me', 'event_id',
         'created_at', 'revoked', 'revoked_at', 'revoked_by', 'revoke_reason', 'revocable'}
    """
    # 1. 会員の表示名（退会済みは member_id が NULL）
    member = row.get('members') if isinstance(row.get('members'), dict) else None
    withdrawn = row.get('member_id') is None
    if withdrawn:
        name = _WITHDRAWN_NAME
    else:
        raw = member.get('name') if member else None
        name = _display_name(raw.strip()[:1] if isinstance(raw, str) else None)
    # 2. 取り消せるか（取り消していない・会員が有効・24 時間以内。最終の判定は DB 関数が行う）
    created = _parse_timestamp(row.get('created_at'))
    revoked = row.get('revoked_at') is not None
    revocable = (not revoked and not withdrawn and created is not None and now - created < VENUE_REVOKE_WINDOW)
    return {
        'id': row.get('id'),
        'display_name': name,
        'member_withdrawn': withdrawn,
        **{k: row.get(k) for k in ('amount_yen', 'used_points', 'rate_bp', 'points', 'actor_id')},
        'by_me': row.get('actor_id') == actor,
        'event_id': row.get('event_id'),
        'created_at': row.get('created_at'),
        'revoked': revoked,
        **{k: row.get(k) for k in ('revoked_at', 'revoked_by', 'revoke_reason')},
        'revocable': revocable,
    }


@router.get('')
def list_venue_grants(page: int = Query(1, ge=1, le=_MAX_PAGE), event_id: Optional[str] = Query(None),
                      admin: AuthUser = Depends(require_admin)) -> dict:
    """会場での付与の一覧を新しい順に返す（ページ送り。1 件多く読んで次のページの有無を決める）。

    Args:
        page: ページ番号（1 から。1 ページ VENUE_LIST_PAGE_SIZE 件）
        event_id: イベントで絞るときのイベントの ID（任意。UUID でなければ 422）
        admin: require_admin の結果（自分の付与かの印に使う）

    Returns:
        {'items': [_list_item の形], 'page', 'page_size', 'has_more'}

    Raises:
        HTTPException(401・403・503): require_admin と同じ
        HTTPException(422): page が範囲外・event_id が UUID でない
        HTTPException(503): DB の障害・想定外の応答
    """
    # 1. 管理者の ID と、絞り込みのイベントの ID の形を確かめる
    actor = _admin_actor_id(admin)
    if event_id is not None and not is_uuid(event_id):
        raise _venue_error(422, 'invalid_event_id', 'イベントの ID の形が正しくありません。')
    # 2. 1 ページ分 + 1 件を新しい順（同じ日時なら ID の大きい順）に読む
    offset = (page - 1) * VENUE_LIST_PAGE_SIZE
    try:
        query = admin_supabase.table('venue_point_grants').select(_LIST_SELECT)
        if event_id is not None:
            query = query.eq('event_id', event_id)
        rows = _rows(query.order('created_at', desc=True).order('id', desc=True)
                     .range(offset, offset + VENUE_LIST_PAGE_SIZE).execute())
    except Exception as e:
        logger.error('会場での付与の一覧を読めませんでした: %s', error_summary(e))
        raise _venue_unavailable() from None
    # 3. 返す項目に絞り、次のページの有無を付ける
    now = datetime.now(timezone.utc)
    return {
        'items': [_list_item(r, actor, now) for r in rows[:VENUE_LIST_PAGE_SIZE]],
        'page': page,
        'page_size': VENUE_LIST_PAGE_SIZE,
        'has_more': len(rows) > VENUE_LIST_PAGE_SIZE,
    }
