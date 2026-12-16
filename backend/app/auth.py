"""ログイン（Supabase Auth のアクセストークン）を確かめる FastAPI の依存関数。

管理者と会員（購入者）は同じ Supabase プロジェクトの Auth を使うため、
「トークンが有効」なだけでは管理者とみなさない。管理者かどうかは次のどちらかで決める。

1. DB 表 `admin_users` にそのユーザー ID がある（正式な方法。migrations/036_admin_users.sql）。
   ユーザー ID の一致だけで判定する（行は管理者が自分で登録するため、メール確認は問わない）
2. 環境変数 ADMIN_ALLOWED_EMAILS が設定されていて、そのメールが一覧にある（移行のための互換）。
   ただし、検証済みのユーザー ID が取れ、かつメールが確認済み（Supabase の email_confirmed_at が空でない）の
   ときだけ。メールが未確認のアカウントは、他人のメールアドレスで登録しただけの可能性があるため通さない

どちらにも当てはまらなければ管理者ではない（fail closed）。ADMIN_ALLOWED_EMAILS が未設定・空でも
全員を許可することはしない。`user_metadata` は本人が書き換えられるので、権限の判定には使わない。

応答の分け方（管理者だけの API）:
- 401: ヘッダーが無い・形が違う・トークンが空・Supabase がトークンを無効と答えた（status 401・403、または
  bad_jwt・session_not_found・user_not_found などのコード。_is_invalid_token_error を参照）
- 403: トークンは有効だが管理者ではない（会員など）
- 503: 認証基盤（Supabase Auth）や DB（admin_users）の障害で確かめられなかった（接続エラー・タイムアウト・
  408・429・5xx・request_timeout などのコード・コードの無い 400 など無効と判断できない 4xx・想定外の例外）。
  障害でも管理情報へは入れない（fail closed）。detail は一般的な文言で、例外の原文は出さない。
  ただし許可リストで通る人は admin_users を見ないので、admin_users の障害の影響を受けない

依存関数の一覧:
- require_admin: 管理者だけを通す（401 / 403 / 503）。require_auth は互換のための同じ関数の別名
- optional_auth: 管理者としてログインしているかを bool で返す（会員のトークンは False）
- require_member: トークンが有効なら誰でも通す（管理者かどうかとは独立。将来の会員機能用。401 / 503）
- optional_member: ログインは任意で、有効ならユーザー情報を返す（将来の会員機能用）
"""
import logging
import os
from datetime import datetime
from typing import Any, Optional, TypedDict

from fastapi import Header, HTTPException

from .db import admin_supabase, supabase

# Supabase Auth の SDK（supabase==2.16.0 では gotrue パッケージ）の例外の型。
# 版によってパッケージ名が supabase_auth に変わるため両方を試す。どちらも読めないときは、
# どの例外も型で見分けられない＝すべて障害（503）として扱う（無効なトークンを通すことはない）。
try:
    from gotrue.errors import AuthApiError, AuthError, AuthRetryableError, AuthUnknownError
except ImportError:  # pragma: no cover - 版の違いへの備え
    try:
        from supabase_auth.errors import AuthApiError, AuthError, AuthRetryableError, AuthUnknownError
    except ImportError:
        class AuthError(Exception):  # type: ignore[no-redef]
            """SDK の例外の型が読めないときの代わり（どの例外にも一致しない）。"""

        class AuthApiError(AuthError):  # type: ignore[no-redef]
            """SDK の例外の型が読めないときの代わり。"""

        class AuthRetryableError(AuthError):  # type: ignore[no-redef]
            """SDK の例外の型が読めないときの代わり。"""

        class AuthUnknownError(AuthError):  # type: ignore[no-redef]
            """SDK の例外の型が読めないときの代わり。"""

logger = logging.getLogger(__name__)

# Authorization ヘッダーの先頭に付く文字列
_BEARER_PREFIX = 'Bearer '

# 管理者のユーザー ID を入れる DB 表の名前（migrations/036_admin_users.sql で作る）
_ADMIN_USERS_TABLE = 'admin_users'

# 認証基盤・DB の障害で確かめられなかったときの HTTP ステータスと detail（例外の原文は出さない）。
# 管理画面の確認画面は 500 系を「確認できませんでした」の再試行画面にする
_UNAVAILABLE_STATUS = 503
_UNAVAILABLE_DETAIL = 'Service Unavailable'

# 「トークンが無効」（401）と判断してよい Supabase Auth の HTTP ステータス。
# GoTrue の GET /user は、JWT の検証に失敗した・セッションやユーザーが無いときに 401 または 403 を返す
# （版により 401「Invalid token」または 403 bad_jwt / session_not_found / user_not_found）
_AUTH_INVALID_TOKEN_STATUSES = frozenset({401, 403})

# 「トークンが無効」と扱わず、障害（503）とみなす Supabase Auth の HTTP ステータス。
# 408 はリクエストのタイムアウト、429 は回数制限で、どちらもトークンの良し悪しとは関係ない
_AUTH_TRANSIENT_STATUSES = frozenset({408, 429})

# 「トークンが無効・期限切れ・ユーザーが削除された」と判断できる GoTrue のエラーコード。
# ステータスが 401・403 以外（400 や 404）でも、このコードなら 401 にする。
# - bad_jwt: JWT の署名・期限などの検証に失敗した（期限切れもここ）
# - invalid_jwt: SDK が JWT の形が不正と判断した（AuthInvalidJwtError。status は 400）
# - no_authorization: トークンが送られていない
# - session_not_found / session_expired: トークンのセッションが無い（ログアウト済み）・期限切れ
# - user_not_found: トークンのユーザーが削除された
# - user_banned: ユーザーが利用停止になっている（そのトークンでは入れない）
_AUTH_INVALID_TOKEN_CODES = frozenset({
    'bad_jwt', 'invalid_jwt', 'no_authorization',
    'session_not_found', 'session_expired', 'user_not_found', 'user_banned',
})

# 「トークンの無効」ではなく一時的な障害を表す GoTrue のエラーコード。ステータスが何であっても 503 にする。
# - request_timeout: GoTrue 側の処理のタイムアウト（408 で返る）
# - hook_timeout / hook_timeout_after_retry: 認証フックの呼び出しのタイムアウト
# - over_request_rate_limit: 回数制限（429 で返る）
# - unexpected_failure: GoTrue 内部の想定外の失敗（500 で返る）
_AUTH_TRANSIENT_CODES = frozenset({
    'request_timeout', 'hook_timeout', 'hook_timeout_after_retry',
    'over_request_rate_limit', 'unexpected_failure',
})


class AuthUnavailableError(Exception):
    """認証基盤・DB の障害で、トークンや管理者かどうかを確かめられなかったことを表す内部の例外。

    呼び出し側で 503 に変える。例外の原文（キーや個人情報が入る可能性がある）は持たせない。
    """


class AuthUser(TypedDict):
    """検証済みのトークンから取り出したユーザー情報。

    Attributes:
        id: Supabase Auth のユーザー ID（uuid の文字列）。取れないときは None
        email: ユーザーのメールアドレス。取れないときは None
        email_confirmed: メールが確認済み（Supabase の email_confirmed_at が空でない）なら True
    """

    id: Optional[str]
    email: Optional[str]
    email_confirmed: bool


def _user_attr(user: Any, name: str) -> Optional[str]:
    """Supabase の User オブジェクト（または dict）から文字列の属性を取り出す。

    supabase-py は User オブジェクトを返すが、テストや SDK の版によって dict のこともあるため両方に対応する。
    文字列でない値（None や想定外の型）は None にそろえる。

    Args:
        user: get_user の結果の user
        name: 取り出す属性名（'id' や 'email'）

    Returns:
        空でない文字列なら前後の空白を除いた値、それ以外は None
    """
    # 1. dict ならキーで、それ以外は属性で取り出す。
    # 変数の内容: value: 取り出した生の値（型は不定）。
    value = user.get(name) if isinstance(user, dict) else getattr(user, name, None)
    # 2. 空でない文字列だけを返す。
    if isinstance(value, str) and value.strip():
        return value.strip()
    return None


def _is_email_confirmed(user: Any) -> bool:
    """Supabase の User からメールが確認済みか（email_confirmed_at が空でないか）を判定する。

    supabase-py の User では email_confirmed_at は datetime（未確認なら None）、
    dict の応答では ISO 形式の文字列になる。それ以外の型（None・想定外の値）は未確認として扱う（fail closed）。

    Args:
        user: get_user の結果の user（User オブジェクトまたは dict）

    Returns:
        確認済みなら True、未確認・取れないときは False
    """
    # 1. dict ならキーで、それ以外は属性で取り出す。
    # 変数の内容: value: email_confirmed_at の生の値（datetime・文字列・None など）。
    value = user.get('email_confirmed_at') if isinstance(user, dict) else getattr(user, 'email_confirmed_at', None)
    # 2. datetime か、空でない文字列なら確認済み。
    if isinstance(value, datetime):
        return True
    return isinstance(value, str) and bool(value.strip())


def _is_invalid_token_error(e: Exception) -> bool:
    """get_user が投げた例外が「Supabase がトークンを無効と答えた」ものかを判定する。

    401 にするのは、トークンの無効・期限切れ・ユーザー削除と判断できるものだけ。迷うものは障害（503）側に倒す。
    どちらにしても管理情報へは入れない（fail closed）。503 は管理画面で「確認できませんでした」の再試行画面になり、
    401 はログアウトしてログイン画面に戻すため、障害を 401 にすると正常な管理者が障害のたびに締め出される。

    判定の順番:
    1. AuthRetryableError（接続エラー・タイムアウト・502/503/504）・AuthUnknownError（読めない応答）→ 障害
    2. SDK 以外の例外（想定外）→ 障害
    3. SDK の AuthError（AuthApiError・AuthInvalidJwtError など）は、エラーコードと HTTP ステータスで分ける
       a. 一時障害のコード（request_timeout など _AUTH_TRANSIENT_CODES）→ 障害
       b. ステータスが 408・429・5xx → 障害（コードが無効トークンのものでも、障害を優先する）
       c. 無効トークンのコード（bad_jwt・invalid_jwt・session_not_found・user_not_found など）→ 無効
       d. ステータスが 401・403 → 無効（古い GoTrue はコードを付けずに 401 を返すため）
       e. それ以外（コードの無い 400・404・409・422 など）→ 障害。GET /user がトークンの無効をこれらで
          返すことは確認できておらず、無効と決めつけてログアウトさせるより再試行させる方が安全なため

    Args:
        e: get_user が投げた例外

    Returns:
        トークンが無効（401 にすべき）なら True、障害（503 にすべき）なら False
    """
    # 1. 通信障害・読めない応答は障害。
    if isinstance(e, (AuthRetryableError, AuthUnknownError)):
        return False
    # 2. SDK 以外の例外は想定外なので障害。
    if not isinstance(e, AuthError):
        return False
    # 3. Supabase が答えたエラーはコードと HTTP ステータスで分ける。
    # 変数の内容: status: Supabase Auth が返した HTTP ステータス（整数でなければ None）。
    status = getattr(e, 'status', None)
    if not isinstance(status, int) or isinstance(status, bool):
        status = None
    # 変数の内容: code: GoTrue のエラーコード（'bad_jwt' など。文字列でなければ None）。
    code = getattr(e, 'code', None)
    if not isinstance(code, str):
        code = None
    # 3-a. 一時障害のコードは障害。
    if code in _AUTH_TRANSIENT_CODES:
        return False
    # 3-b. タイムアウト・回数制限・サーバーエラーのステータスは障害。
    if status is not None and (status in _AUTH_TRANSIENT_STATUSES or status >= 500):
        return False
    # 3-c. 無効トークンと判断できるコードは無効。
    if code in _AUTH_INVALID_TOKEN_CODES:
        return True
    # 3-d. 401・403 は無効。3-e. それ以外は保守的に障害。
    return status in _AUTH_INVALID_TOKEN_STATUSES


def _auth_error_summary(e: Exception) -> str:
    """ログに残す例外の要約（型名と、あれば HTTP ステータス・GoTrue のエラーコードだけ）を作る。例外の文字列は入れない。

    エラーコードは GoTrue が定める固定の識別子（'request_timeout' など）で、トークンや個人情報は入らない。
    ただし念のため、英小文字・数字・下線だけでできた短い値のときだけ載せる。

    Args:
        e: 例外

    Returns:
        「型名」「型名(status=…)」「型名(status=…, code=…)」のどれか
    """
    # 1. 載せる項目を集める。
    # 変数の内容: parts: 括弧の中に並べる「status=…」「code=…」の文字列。
    parts = []
    # 変数の内容: status: 例外が持つ HTTP ステータス（整数のときだけ使う）。
    status = getattr(e, 'status', None)
    if isinstance(status, int):
        parts.append(f'status={status}')
    # 変数の内容: code: 例外が持つ GoTrue のエラーコード（決まった形の文字列のときだけ使う）。
    code = getattr(e, 'code', None)
    if isinstance(code, str) and len(code) <= 64 and code.replace('_', '').isalnum() and code.isascii() \
            and code == code.lower():
        parts.append(f'code={code}')
    # 2. 項目があれば括弧で付けて返す。
    if parts:
        return f'{type(e).__name__}({", ".join(parts)})'
    return type(e).__name__


def _is_admin_email_allowed(email: Optional[str]) -> bool:
    """環境変数 ADMIN_ALLOWED_EMAILS の一覧に含まれるメールか確かめる（移行のための互換の判定）。

    ADMIN_ALLOWED_EMAILS はカンマ区切り・大文字小文字を区別しない。
    完全に未設定・空文字・空白だけ・有効な項目が 0 件（',' など）のときは、誰も一致しない（False）。
    以前は未設定なら全員許可だったが、会員が同じ Auth を使うようになるため全員許可はやめた。
    ここではメールの一致だけを見る。ユーザー ID・メール確認の条件は _is_allowlisted_admin で合わせて見る。

    Args:
        email: 検証済みトークンのユーザーのメールアドレス（無い場合は None）

    Returns:
        一覧に含まれていれば True、それ以外は False
    """
    # 1. 許可リストを作る（前後の空白と空の要素は捨て、小文字にそろえる）。
    # 変数の内容: allowed: 許可するメールアドレスを小文字にそろえた集合（未設定なら空）。
    allowed = {item.strip().lower() for item in os.getenv('ADMIN_ALLOWED_EMAILS', '').split(',') if item.strip()}
    # 2. 一覧が空なら誰も一致しない。
    if not allowed:
        return False
    # 3. メールが取れない・一覧に無ければ不一致。
    return isinstance(email, str) and email.strip().lower() in allowed


def _is_allowlisted_admin(user: AuthUser) -> bool:
    """許可リスト（ADMIN_ALLOWED_EMAILS）経由で管理者とみなせるか判定する。

    次のすべてを満たすときだけ True:
    1. 検証済みのユーザー ID が取れている
    2. メールが確認済み（email_confirmed_at が空でない）。未確認のアカウントは、他人のメールアドレスで
       登録しただけの可能性があるため通さない
    3. メールが ADMIN_ALLOWED_EMAILS の一覧にある

    Args:
        user: _verify_bearer が返したユーザー情報

    Returns:
        許可リストで管理者とみなせるなら True
    """
    # 1. ユーザー ID とメール確認の条件を先に見る（一覧の中身を読む前に落とす）。
    if not user['id'] or not user['email_confirmed']:
        return False
    # 2. メールが一覧にあるか確かめる。
    return _is_admin_email_allowed(user['email'])


def _is_in_admin_users(user_id: Optional[str]) -> bool:
    """DB 表 admin_users にユーザー ID が登録されているか確かめる。

    service_role の admin_supabase で読む（表は RLS で service_role 以外に見せない）。
    表が無い・DB に接続できない・タイムアウトなどのエラーは AuthUnavailableError にして呼び出し側で 503 にする
    （「登録なし」と区別し、正常な管理者を 403 で締め出さないため）。障害でも管理者とはみなさない（fail closed）。
    エラーは握りつぶさず、例外の型名だけをログに残す（例外の文字列にキーや個人情報が入る可能性があるため本文は出さない）。
    応答は返ったが data がリストでない（想定外の形）ときは、障害ではなく「登録なし」として扱う。

    Args:
        user_id: 検証済みトークンのユーザー ID（無い場合は None）

    Raises:
        AuthUnavailableError: admin_users を検索できなかった場合

    Returns:
        登録されていれば True、登録が無いときは False
    """
    # 1. ユーザー ID が無ければ調べようがないので False。
    if not user_id:
        return False
    # 2. admin_users を主キーで 1 件だけ引く。
    try:
        # 変数の内容: result: admin_users の検索結果（data に一致した行のリストが入る）。
        result = admin_supabase.table(_ADMIN_USERS_TABLE).select('user_id').eq('user_id', user_id).limit(1).execute()
    except Exception as e:
        logger.error('admin_users の確認に失敗しました（許可リストに無い人は 503 にします）: %s', type(e).__name__)
        raise AuthUnavailableError() from None
    # 3. 一致した行がリストで 1 件以上あるときだけ管理者とみなす（想定外の形の応答は登録なし扱い）。
    # 変数の内容: rows: 一致した行のリスト（想定外の形なら None）。
    rows = getattr(result, 'data', None)
    if not isinstance(rows, list):
        return False
    return any(isinstance(row, dict) and row.get('user_id') == user_id for row in rows)


def _is_admin_user(user: AuthUser) -> bool:
    """検証済みのユーザーが管理者か判定する。

    Args:
        user: _verify_bearer が返したユーザー情報（トークンの検証は済んでいる前提）

    Raises:
        HTTPException(503): 許可リストに無く、admin_users を検索できなかった場合

    Returns:
        管理者なら True
    """
    # 1. 環境変数の許可リストを先に見る（DB に問い合わせずに済む・DB の障害時にも使える）。
    if _is_allowlisted_admin(user):
        return True
    # 2. admin_users にユーザー ID があるか確かめる。検索できなければ 503（管理者とはみなさない）。
    try:
        return _is_in_admin_users(user['id'])
    except AuthUnavailableError:
        raise HTTPException(status_code=_UNAVAILABLE_STATUS, detail=_UNAVAILABLE_DETAIL) from None


def _verify_bearer(authorization: str) -> AuthUser:
    """'Bearer <トークン>' の形のヘッダーを Supabase で確かめ、ユーザー情報を返す。

    管理者かどうかはここでは見ない（トークンが本物かだけを確かめる）。

    Args:
        authorization: Authorization ヘッダーの値

    Raises:
        HTTPException(401): 形が違う・トークンが空・Supabase がトークンを無効と答えた場合
        HTTPException(503): Supabase Auth の障害（接続エラー・タイムアウト・想定外の例外）で確かめられなかった場合

    Returns:
        検証済みのユーザー情報（id・email・email_confirmed）
    """
    # 1. 形を確かめる
    if not authorization.startswith(_BEARER_PREFIX):
        raise HTTPException(status_code=401, detail='Unauthorized')
    # 変数の内容: token: 認証に使うトークン（前後の空白は除く）。
    token = authorization.removeprefix(_BEARER_PREFIX).strip()
    # 2. トークンが空（'Bearer ' だけ・空白だけ）なら、Supabase を呼ばずに 401
    if not token:
        raise HTTPException(status_code=401, detail='Unauthorized')
    # 3. Supabase でトークンを確かめる。無効と答えたら 401、障害なら 503（例外の原文は出さない）
    try:
        # 変数の内容: result: Supabase Auth が返す検証済みユーザー情報。
        result = supabase.auth.get_user(token)
    except Exception as e:
        if _is_invalid_token_error(e):
            raise HTTPException(status_code=401, detail='Unauthorized') from None
        logger.error('Supabase Auth でトークンを確かめられませんでした: %s', _auth_error_summary(e))
        raise HTTPException(status_code=_UNAVAILABLE_STATUS, detail=_UNAVAILABLE_DETAIL) from None
    # 4. ユーザーが取れなければ無効
    # 変数の内容: user: Supabase Auth のユーザー（User オブジェクトまたは dict）。
    user = getattr(result, 'user', None) if result else None
    if not user:
        raise HTTPException(status_code=401, detail='Unauthorized')
    # 5. ID・メール・メール確認の有無を取り出して返す
    return {
        'id': _user_attr(user, 'id'),
        'email': _user_attr(user, 'email'),
        'email_confirmed': _is_email_confirmed(user),
    }


def require_admin(authorization: Optional[str] = Header(None)) -> AuthUser:
    """管理者のログインを必須にする依存関数。

    Args:
        authorization: Authorization リクエストヘッダーの値（'Bearer <トークン>'）

    Raises:
        HTTPException(401): ヘッダーが無い・形が違う・トークンが空・トークンが無効な場合
        HTTPException(403): トークンは有効だが管理者ではない場合（会員など）
        HTTPException(503): 認証基盤・DB の障害で確かめられなかった場合（管理情報へは入れない）

    Returns:
        管理者のユーザー情報（id・email・email_confirmed）。既存のルーターは戻り値を使っていない
    """
    # 1. Authorization ヘッダーが無い場合は、認証必須の API として 401 を返す。
    if not authorization:
        raise HTTPException(status_code=401, detail='Unauthorized')
    # 2. トークンを確かめる（無効なら 401、障害なら 503）。
    # 変数の内容: user: 検証済みのユーザー情報。
    user = _verify_bearer(authorization)
    # 3. 管理者でなければ 403（admin_users の障害で確かめられなければ 503）。
    if not _is_admin_user(user):
        raise HTTPException(status_code=403, detail='Forbidden')
    return user


# 互換のための別名。既存のルーターの Depends(require_auth) を書き換えずに、管理者だけを通すようにする。
# 同じ関数オブジェクトなので、テストの app.dependency_overrides[require_auth] も require_admin と共通に効く。
require_auth = require_admin


def optional_auth(authorization: Optional[str] = Header(None)) -> bool:
    """ログインは任意で、管理者としてログインしているかどうかを返す依存関数。

    公開と管理画面で同じ API を使い、管理者にだけ非公開のデータも返すときに使う。
    - Authorization ヘッダーが無い: False（未ログイン）
    - ヘッダーがあるのにトークンが無効: 期限切れに気づけるよう 401
    - トークンは有効だが管理者ではない（会員など）: False（公開のデータだけを返す。403 にはしない）
    - 管理者: True
    - 認証基盤・admin_users の障害で確かめられない: 503（管理者を黙って公開扱いにすると、管理画面で
      非公開のデータが消えたように見えるため。障害でも非公開のデータは返さない）

    Args:
        authorization: Authorization リクエストヘッダーの値

    Returns:
        管理者なら True、それ以外は False

    Raises:
        HTTPException(401): ヘッダーはあるがトークンが空・無効な場合
        HTTPException(503): 認証基盤・DB の障害で確かめられなかった場合
    """
    # 1. ヘッダーが無ければ未ログインとして False を返す。
    if not authorization:
        return False
    # 2. トークンを確かめ（無効なら 401、障害なら 503）、管理者かどうかを返す。
    return _is_admin_user(_verify_bearer(authorization))


def require_member(authorization: Optional[str] = Header(None)) -> AuthUser:
    """ログイン（会員・管理者を問わない）を必須にする依存関数。将来の会員機能用で、まだどこにも使っていない。

    管理者かどうかは見ない。管理者だけに許す操作には使わないこと（require_admin を使う）。

    Args:
        authorization: Authorization リクエストヘッダーの値

    Raises:
        HTTPException(401): ヘッダーが無い・形が違う・トークンが空・無効な場合、またはユーザー ID が取れない場合
        HTTPException(503): Supabase Auth の障害で確かめられなかった場合

    Returns:
        ログインしているユーザーの情報（id・email・email_confirmed）
    """
    # 1. ヘッダーが無ければ 401。
    if not authorization:
        raise HTTPException(status_code=401, detail='Unauthorized')
    # 2. トークンを確かめる。会員の処理はユーザー ID で行を絞るので、ID が取れなければ 401。
    # 変数の内容: user: 検証済みのユーザー情報。
    user = _verify_bearer(authorization)
    if not user['id']:
        raise HTTPException(status_code=401, detail='Unauthorized')
    return user


def optional_member(authorization: Optional[str] = Header(None)) -> Optional[AuthUser]:
    """ログインは任意で、ログインしていればユーザー情報を返す依存関数。将来の会員機能用で、まだどこにも使っていない。

    Args:
        authorization: Authorization リクエストヘッダーの値

    Raises:
        HTTPException(401): ヘッダーはあるがトークンが空・無効な場合
        HTTPException(503): Supabase Auth の障害で確かめられなかった場合

    Returns:
        ログインしていればユーザー情報、ヘッダーが無ければ None
    """
    # 1. ヘッダーが無ければ未ログイン。
    if not authorization:
        return None
    # 2. ヘッダーがあれば require_member と同じ検証をする。
    return require_member(authorization)
