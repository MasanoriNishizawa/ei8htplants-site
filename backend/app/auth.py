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
- require_member: トークンが有効なら誰でも通す（管理者かどうかとは独立。401 / 503）。
  単独では管理者だけの操作に使わない。会員 API では require_confirmed_account の最初の段階として使う
- optional_member: ログインは任意で、有効ならユーザー情報を返す（まだどこにも使っていない。注文は order_member_or_none を使う）
- require_confirmed_account: メール確認済み・管理者でないアカウントだけを通す（会員登録の確定用。401 / 403 / 503）
- require_confirmed_member: 上に加え、有効な members の行がある会員だけを通す（会員 API 用。401 / 403 / 503）
- order_member_or_none: 注文の作成用の任意の会員認証。どんな失敗でも例外にせず None（ゲスト）を返す
会員用の管理者判定（_is_admin_user_strict）は、DB 関数 is_admin_user（真偽値を 1 つ返す。038）を使い、
応答が厳密に True・False でなければ 503 にする（管理者を会員として通さない）。require_admin の判定は変えていない。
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
    """ログイン（会員・管理者を問わない）を必須にする依存関数。会員 API の require_confirmed_account の最初の段階で使う。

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
    """ログインは任意で、ログインしていればユーザー情報を返す依存関数。まだどこにも使っていない
    （注文の作成は、失敗を 401 にしない order_member_or_none を使う）。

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


# ============================================================
# 会員（購入者）用の依存関数（段階 2-1。migrations/038_members.sql）
# ============================================================

# 会員の情報を入れる DB 表の名前（migrations/038_members.sql で作る）
_MEMBERS_TABLE = 'members'


def _member_error(status: int, code: str, message: str) -> HTTPException:
    """会員 API の 4xx を、フロントが見分けられる {code, message} の形で作る。

    Args:
        status: HTTP ステータス（403・409 など）
        code: 機械が読む識別子（'email_not_confirmed' など）
        message: 利用者に見せる日本語の文言（メール・トークンなどの値は入れない）

    Returns:
        detail が {'code': code, 'message': message} の HTTPException
    """
    # 1. 決まった形の detail で例外を作って返す（投げるのは呼び出し側）。
    return HTTPException(status_code=status, detail={'code': code, 'message': message})


def _is_admin_user_strict(user: AuthUser) -> bool:
    """会員 API のための管理者判定。障害や想定外の応答のときは「管理者ではない」とせず 503 にする。

    既存の _is_admin_user（require_admin が使う）は、admin_users の応答が想定外の形のとき「登録なし」として扱う。
    会員 API では逆に「管理者を会員として通してしまう」ことが危険（管理者が自分にポイントを付ける・退会 API で
    管理用の Auth アカウントを消す）なので、確かめられないときは通さない。require_admin の動きは変えない。

    Args:
        user: _verify_bearer が返したユーザー情報

    Raises:
        HTTPException(503): admin_users を検索できなかった・応答が想定外の形だった場合

    Returns:
        管理者（許可リストまたは admin_users に登録）なら True、それ以外は False
    """
    # 1. 環境変数の許可リストを先に見る（require_admin と同じ条件）。
    if _is_allowlisted_admin(user):
        return True
    # 2. ユーザー ID が無ければ会員 API でも使えないので、ここでは管理者ではないと返す（呼び出し側で 401 にする）。
    if not user['id']:
        return False
    # 3. DB 関数 is_admin_user で admin_users を確かめる。失敗・想定外の応答（True・False 以外）は 503。
    try:
        return admin_users_contains(user['id'])
    except AuthUnavailableError:
        raise HTTPException(status_code=_UNAVAILABLE_STATUS, detail=_UNAVAILABLE_DETAIL) from None


def admin_users_contains(user_id: str) -> bool:
    """DB 関数 is_admin_user（migrations/038_members.sql）で、admin_users にユーザー ID があるかを確かめる。

    会員 API の管理者判定と、退会の Auth ユーザー削除の前の確認で使う（require_admin は従来の表の検索のまま）。
    表の検索（select）では、HTTP の応答本文が空のとき SDK が data を [] にしてしまい「登録なし」と区別できない。
    DB 関数は必ず真偽値を 1 つ返すので、応答が厳密に True か False のときだけ採用し、それ以外は判定失敗にする。

    Args:
        user_id: 検証済みのユーザー ID

    Raises:
        AuthUnavailableError: 呼び出しに失敗した・応答が True・False 以外だった場合（例外の原文は出さない）

    Returns:
        登録があれば True、無ければ False
    """
    # 1. DB 関数を呼ぶ（失敗は型名だけをログに残す）。
    try:
        # 変数の内容: data: DB 関数の戻り値（正しければ True か False）。
        data = admin_supabase.rpc('is_admin_user', {'p_user_id': user_id}).execute().data
    except Exception as e:
        logger.error('is_admin_user の呼び出しに失敗しました: %s', type(e).__name__)
        raise AuthUnavailableError() from None
    # 2. 厳密に真偽値のときだけ採用する（[]・None・文字列・数値などは判定失敗）。
    if data is True or data is False:
        return data
    logger.error('is_admin_user の応答が想定外の形でした: %s', type(data).__name__)
    raise AuthUnavailableError()


def _single_row_or_none(rows: Any, user_id: str, required: tuple[str, ...]) -> Optional[dict]:
    """主キー（user_id）で 1 件だけ引いた応答を厳しく確かめ、行または None を返す。

    主キーで絞った検索なので、正しい応答は「空のリスト」か「ID が一致する辞書 1 行」のどちらかしかない。
    それ以外は DB や中継の異常とみなし、「該当なし」とは決めずに例外にする（呼び出し側で 503・ゲスト扱いなどにする）。

    Args:
        rows: 応答の data
        user_id: 検索に使ったユーザー ID
        required: 行に必ずある列の名前（値が None でもよいが、キーは必要）

    Raises:
        ValueError: リストでない・2 行以上・辞書でない・ID が違う・必要な列が無い場合

    Returns:
        空のリストなら None、正しい 1 行ならその行
    """
    # 1. リストでなければ異常。空のリストだけが「該当なし」。
    if not isinstance(rows, list):
        raise ValueError('応答がリストではありません')
    if not rows:
        return None
    # 2. 1 行で、辞書で、ID が一致し、必要な列がそろっていることを確かめる。
    if len(rows) != 1:
        raise ValueError('主キーの検索で 2 行以上が返りました')
    # 変数の内容: row: 返った 1 行。
    row = rows[0]
    if not isinstance(row, dict) or row.get('user_id') != user_id:
        raise ValueError('行の形または ID が想定外です')
    if any(col not in row for col in required):
        raise ValueError('必要な列がありません')
    return row


def is_admin_account_for_deletion(user_id: str, email: Optional[str]) -> bool:
    """Auth のユーザーを消す直前の「管理者のアカウントではないか」の確認（退会の削除と、その再試行で共通に使う）。

    会員 API の判定より広く、管理者らしいものはすべて守る側に倒す。
    - ADMIN_ALLOWED_EMAILS にメールがある（メールの確認の有無を問わない。消すと管理者が入れなくなるため）
    - admin_users にユーザー ID がある
    呼び出し側は、削除の直前に Supabase Auth から最新のユーザー情報（メール）を取り直して渡すこと。

    メールが空でない文字列で取れないときは、許可リストと照合できないので判定失敗にする（消さない）。
    admin_users への登録は、038 のトリガーが「削除待ち・退会済みの人」を拒むので、この確認から削除までの間に
    admin_users 経由で管理者になることは無い。許可リスト（環境変数）への追加は運用で防ぐ（手順書に記載）。

    Args:
        user_id: 消そうとしている Auth のユーザー ID
        email: 最新の Auth のユーザー情報のメール（取れなければ None）

    Raises:
        AuthUnavailableError: メールが取れない・admin_users を確かめられなかった・応答が想定外だった場合
            （呼び出し側は消さずに削除待ちに残す）

    Returns:
        管理者のアカウントなら True（消してはいけない）
    """
    # 1. メールが空でない文字列でなければ、許可リストと照合できないので判定失敗。
    if not isinstance(email, str) or not email.strip():
        logger.error('Auth のユーザー削除の前にメールを確かめられませんでした（削除待ちに残します）')
        raise AuthUnavailableError()
    # 2. 許可リストにメールがあれば管理者（メール確認の条件は付けない）。
    if _is_admin_email_allowed(email):
        return True
    # 3. DB 関数 is_admin_user で admin_users を確かめる（失敗・想定外は AuthUnavailableError のまま投げる）。
    return admin_users_contains(user_id)


def fetch_member_row(user_id: str) -> Optional[dict]:
    """members 表からユーザー ID の行を 1 件読む（service_role で読む）。

    Args:
        user_id: 検証済みトークンのユーザー ID

    Raises:
        Exception: DB の障害・表が無いなど（握りつぶさずに呼び出し側へ投げる。呼び出し側で 503 やゲスト扱いにする）
        ValueError: 応答が想定外の形（空のリスト・ID が一致して withdrawn_at の列がある辞書 1 行、のどちらでもない）

    Returns:
        行（user_id・withdrawn_at を含む dict）。空のリストなら None
    """
    # 1. 主キーで 1 件だけ引く。
    # 変数の内容: result: members の検索結果。
    result = admin_supabase.table(_MEMBERS_TABLE).select('user_id, withdrawn_at').eq('user_id', user_id).limit(1).execute()
    # 2. 応答を厳しく確かめる（withdrawn_at の列が無い行を「退会していない」と取り違えない）。
    return _single_row_or_none(getattr(result, 'data', None), user_id, ('withdrawn_at',))


def is_withdrawn_row(row: dict) -> bool:
    """members の行が退会済みかを判定する。withdrawn_at の値を厳しく見る。

    有効な会員と認めるのは withdrawn_at が None のときだけ。空でない文字列（日時）なら退会済み。
    それ以外（''・False・0 など、timestamptz 列からは返らないはずの値）は想定外として例外にする
    （呼び出し側で、会員 API は 503、注文はゲスト扱いにする）。

    Args:
        row: members の行（withdrawn_at のキーがあること）

    Raises:
        ValueError: withdrawn_at が None でも空でない文字列でもない場合

    Returns:
        退会済みなら True、有効な会員なら False
    """
    # 1. None なら有効、空でない文字列なら退会済み、それ以外は想定外。
    # 変数の内容: value: withdrawn_at の値。
    value = row.get('withdrawn_at')
    if value is None:
        return False
    if isinstance(value, str) and value.strip():
        return True
    raise ValueError('withdrawn_at の値が想定外です')


def require_confirmed_account(authorization: Optional[str] = Header(None)) -> AuthUser:
    """会員として使える Auth アカウント（メール確認済み・管理者でない）かを確かめる依存関数。

    members の行があるかは見ない。会員登録の確定（POST /api/members/me/initialize）だけがこれを直接使う。
    ほかの会員 API は require_confirmed_member を使う。

    Args:
        authorization: Authorization リクエストヘッダーの値（会員用クライアントのアクセストークン）

    Raises:
        HTTPException(401): ヘッダーが無い・トークンが無効・ユーザー ID が取れない場合
        HTTPException(403): メールが未確認（code=email_not_confirmed）・管理者のアカウント（code=admin_account）の場合
        HTTPException(503): 認証基盤・admin_users の障害で確かめられなかった場合、
            メール確認済みなのにメールが取れない場合（許可リストの管理者かを確かめられないため）

    Returns:
        検証済みのユーザー情報（id・email・email_confirmed）
    """
    # 1. トークンを確かめる（無効なら 401、障害なら 503。ユーザー ID が無ければ 401）。
    # 変数の内容: user: 検証済みのユーザー情報。
    user = require_member(authorization)
    # 2. メールが確認済みでなければ 403。確認済みなのにメールが取れない（許可リストと照合できない）なら 503。
    if not user['email_confirmed']:
        raise _member_error(403, 'email_not_confirmed', 'メールアドレスの確認が済んでいません。届いたメールのリンクを開いてください。')
    if not user['email']:
        logger.error('会員 API でメール確認済みのユーザーのメールが取れませんでした')
        raise HTTPException(status_code=_UNAVAILABLE_STATUS, detail=_UNAVAILABLE_DETAIL)
    # 3. 管理者は会員 API を使えない（障害なら 503）。
    if _is_admin_user_strict(user):
        raise _member_error(403, 'admin_account', '管理者のアカウントでは会員機能を使えません。別のメールアドレスで会員登録してください。')
    return user


def require_confirmed_member(authorization: Optional[str] = Header(None)) -> AuthUser:
    """確認済みの会員（有効な members の行がある・退会していない）だけを通す依存関数。

    会員 API の行は、ここで返すユーザー ID だけで絞ること（他人の行を読ませない）。
    退会後もアクセストークンは期限まで有効なことがあるため、毎回 members の withdrawn_at を確かめる。

    Args:
        authorization: Authorization リクエストヘッダーの値（会員用クライアントのアクセストークン）

    Raises:
        HTTPException(401): ヘッダーが無い・トークンが無効な場合
        HTTPException(403): メール未確認（email_not_confirmed）・管理者（admin_account）・
            会員登録が未確定（member_not_initialized）・退会済み（member_withdrawn）の場合
        HTTPException(503): 認証基盤・DB の障害で確かめられなかった場合

    Returns:
        検証済みのユーザー情報（id・email・email_confirmed）
    """
    # 1. アカウントの条件（トークン・メール確認・管理者でない）を確かめる。
    # 変数の内容: user: 検証済みのユーザー情報。
    user = require_confirmed_account(authorization)
    # 2. members の行を読む。障害なら 503（例外の原文は出さない）。
    try:
        # 変数の内容: row: members の行（無ければ None）。
        row = fetch_member_row(user['id'])
    except Exception as e:
        logger.error('会員 API で members を確認できませんでした: %s', type(e).__name__)
        raise HTTPException(status_code=_UNAVAILABLE_STATUS, detail=_UNAVAILABLE_DETAIL) from None
    # 3. 行が無ければ登録の確定がまだ、退会済みなら使えない。withdrawn_at の値が想定外なら 503。
    if row is None:
        raise _member_error(403, 'member_not_initialized', '会員登録が完了していません。')
    try:
        # 変数の内容: withdrawn: 退会済みなら True。
        withdrawn = is_withdrawn_row(row)
    except ValueError:
        logger.error('会員 API で members の withdrawn_at が想定外の値でした')
        raise HTTPException(status_code=_UNAVAILABLE_STATUS, detail=_UNAVAILABLE_DETAIL) from None
    if withdrawn:
        raise _member_error(403, 'member_withdrawn', 'この会員は退会済みです。')
    return user


# order_member_status が返す「会員でない理由」。
#   MEMBER_STATUS_OK: 有効な会員（ユーザー ID を返す）
#   MEMBER_STATUS_NO_HEADER: Authorization ヘッダーが無い（ログインしていない）
#   MEMBER_STATUS_NOT_MEMBER: トークンが無効・期限切れ・メール未確認・管理者・members の行が無い・退会済みなど
#     （会員ではないと確かめられた。ログインし直せば解決することがある）
#   MEMBER_STATUS_UNAVAILABLE: Supabase Auth・admin_users・members の障害や想定外の例外で確かめられなかった
#     （時間をおいて再度試せば解決することがある）
MEMBER_STATUS_OK = 'member'
MEMBER_STATUS_NO_HEADER = 'no_header'
MEMBER_STATUS_NOT_MEMBER = 'not_member'
MEMBER_STATUS_UNAVAILABLE = 'unavailable'


def order_member_status(authorization: Optional[str]) -> tuple[Optional[str], str]:
    """注文の作成で使う、任意の会員認証。会員のユーザー ID と、会員でないときの理由を返す（例外は出さない）。

    order_member_or_none と同じ判定をするが、「会員ではないと確かめられた」と「障害で確かめられなかった」を分けて返す。
    ポイントを使う注文（routes/orders.py）は、会員を確かめられなければ 409 にし、障害のときだけ
    「時間をおいて再度」の文言にするために使う（ゲストに黙って切り替えて定価で決済しない）。

    Args:
        authorization: Authorization リクエストヘッダーの値（無ければ None）

    Returns:
        (ユーザー ID, 理由)。有効な会員なら (ID, MEMBER_STATUS_OK)。
        それ以外は (None, MEMBER_STATUS_NO_HEADER / MEMBER_STATUS_NOT_MEMBER / MEMBER_STATUS_UNAVAILABLE)
    """
    # 1. ヘッダーが無ければゲスト（Supabase を呼ばない）。
    if not authorization:
        return None, MEMBER_STATUS_NO_HEADER
    try:
        # 2. トークンを確かめる。無効（401）は会員でない、障害（503）は確かめられない。
        try:
            # 変数の内容: user: 検証済みのユーザー情報。
            user = _verify_bearer(authorization)
        except HTTPException as e:
            if e.status_code == _UNAVAILABLE_STATUS:
                return None, MEMBER_STATUS_UNAVAILABLE
            return None, MEMBER_STATUS_NOT_MEMBER
        # 3. ユーザー ID が無い・メール未確認は会員でない。確認済みなのにメールが取れない（管理者かを確かめられない）は障害扱い。
        if not user['id'] or not user['email_confirmed']:
            return None, MEMBER_STATUS_NOT_MEMBER
        if not user['email']:
            return None, MEMBER_STATUS_UNAVAILABLE
        # 4. 管理者は会員でない。管理者判定の障害は確かめられない。
        try:
            if _is_admin_user_strict(user):
                return None, MEMBER_STATUS_NOT_MEMBER
        except HTTPException:
            return None, MEMBER_STATUS_UNAVAILABLE
        # 5. 有効な members の行があるときだけ会員として扱う（表が無い・障害は確かめられない）。
        try:
            # 変数の内容: row: members の行（無ければ None）。
            row = fetch_member_row(user['id'])
        except Exception as e:
            logger.warning('注文の会員判定で members を確認できませんでした（ゲストとして続けます）: %s', type(e).__name__)
            return None, MEMBER_STATUS_UNAVAILABLE
        if row is None:
            return None, MEMBER_STATUS_NOT_MEMBER
        # 5-1. withdrawn_at が想定外の値なら確かめられない扱い（is_withdrawn_row が ValueError を投げる）
        try:
            if is_withdrawn_row(row):
                return None, MEMBER_STATUS_NOT_MEMBER
        except ValueError:
            logger.error('注文の会員判定で members の withdrawn_at が想定外の値でした（ゲストとして続けます）')
            return None, MEMBER_STATUS_UNAVAILABLE
        return user['id'], MEMBER_STATUS_OK
    except Exception as e:
        # 6. 想定外の例外は確かめられない扱い（注文は止めない）。型名だけを残す。
        logger.error('注文の会員判定で想定外のエラー（ゲストとして続けます）: %s', type(e).__name__)
        return None, MEMBER_STATUS_UNAVAILABLE


def order_member_or_none(authorization: Optional[str]) -> Optional[str]:
    """注文の作成で使う、任意の会員認証。どんな失敗でも例外を出さず、ゲスト（None）として扱う。

    注文（決済）は会員認証の結果で止めない。トークンが無効・期限切れ・メール未確認・管理者・members の行が無い・
    退会済み・Supabase Auth や DB の障害・members 表がまだ無い（038 を流す前）は、すべて None（ゲスト）を返す。
    401・403・503 を返さないので、購入画面が checkout_id を捨てて二重決済になる経路を作らない。
    判定の中身は order_member_status と同じ（理由を捨てて ID だけを返す）。

    呼び出し側（routes/orders.py）は、既存の試行・注文の復旧判定（_begin_attempt）を済ませ、新しい snapshot を作った直後
    （試行の行に保存する前）にだけ呼ぶ。ポイントを使う注文は、理由も要るので order_member_status を使う。

    Args:
        authorization: Authorization リクエストヘッダーの値（無ければ None）

    Returns:
        有効な会員ならそのユーザー ID、それ以外は None
    """
    # 1. 理由つきの判定を呼び、ID だけを返す。
    return order_member_status(authorization)[0]
