"""分析ダッシュボードのログイン（管理画面と同じ Supabase のアカウントで認証する）。

- 認証は Supabase Auth の REST API（パスワード方式）を anon キーで呼ぶ（service_role キーは認証には使わない）
- 会員（購入者）も同じ Supabase Auth にログインできるため、ログインできただけでは閲覧させない。
  閲覧を許可するのは次のどちらかに当てはまる人だけ（どちらでもなければ拒否。fail closed）:
  1. 環境変数 ANALYTICS_ALLOWED_EMAILS（カンマ区切り）にメールがあり、かつ Supabase のユーザー ID が取れ、
     メールが確認済み（応答の user.email_confirmed_at が空でない）
  2. DB 表 admin_users にユーザー ID が登録されている（管理画面の管理者と同じ表。メール確認は問わない）。
     admin_users はデータ取得と同じ接続（SUPABASE_SERVICE_ROLE_KEY）で GET だけで読む
  ANALYTICS_ALLOWED_EMAILS が未設定・空でも全員許可はしない
- admin_users を調べられない（接続エラー・タイムアウト・想定外の応答）ときは許可リストだけで判定する。
  許可リストで通らなければ「確認できませんでした」と出して止める（拒否扱い。失敗回数には数えず、
  ログイン中ならログアウトもしない。次の操作で確かめ直す）。エラーの原文は画面にもログにも出さない
- ログイン状態は st.session_state にメールアドレス・ユーザー ID・メール確認の有無・ログイン時刻・
  最後に Supabase のユーザーを確かめた時刻だけを持つ。
  パスワード・トークンは保持しない（ブラウザを再読み込みするとセッションが新しくなり、再ログインが必要になる）
- ログインには有効期限がある（ログインから SESSION_MAX_AGE 秒＝8 時間）。過ぎたらログアウトして再ログインを求める
- 許可リスト経由で入っている人は、USER_RECHECK_INTERVAL 秒（300 秒）ごとに、service_role で
  Supabase Auth の管理用 API（GET /auth/v1/admin/users/{id}）を呼び、ユーザーがまだ存在し、メールが同じで、
  確認済みであることを確かめ直す（ログイン後にユーザーを消した・メールを変えた人を開いたままの画面から締め出す）。
  変わっていたらログアウトして再ログインを求める。通信エラーなどで確かめられないときはログアウトせず、
  admin_users の障害と同じく「確認できませんでした」の案内で止める（次の操作で確かめ直す）
- ログイン中も描画のたびに閲覧の許可を確かめ直す（許可リストから外された・admin_users から消された人は
  開いたままの画面でもログアウトさせる）。admin_users の結果は ADMIN_CHECK_TTL 秒だけ覚えておき、
  毎回 DB に問い合わせないようにする
- パスワード・トークンは画面にもログにも出さない
- 同じセッションで続けて失敗したら、しばらくログインを試させない（簡易的な総当たり対策）。
  失敗回数に数えるのは、資格情報の誤り（Supabase Auth が 400・401・403 で答えた）と、閲覧の許可が無いときだけ。
  認証サーバー側の都合（429・408・5xx・応答の形の異常・通信エラー）は数えず、「時間をおいて」の案内にする

テストしやすいように、通信・判定の関数（authenticate / is_allowed / lookup_admin_user / check_access / is_locked /
is_session_expired / needs_user_recheck / verify_auth_user）と
画面の関数（require_login / render_sidebar）を分けている。
"""

from __future__ import annotations

import logging
import os
import re
import time
from dataclasses import dataclass

import requests
import streamlit as st
from dotenv import load_dotenv

from .data import ENV_PATH, _credentials

# ログインの設定（Supabase の URL・anon キーなど）を os.getenv で読む前に、リポジトリ直下の .env を読み込んでおく。
# すでに環境変数にある値（Community Cloud の Secrets など）は上書きしない。.env が無ければ何もしない
load_dotenv(ENV_PATH)

# 変数の内容: logger: 認証処理で機密値を避けたエラー情報を記録するロガー。
logger = logging.getLogger(__name__)

# Supabase Auth への通信の待ち時間（秒）
AUTH_TIMEOUT = 10

# admin_users を検索するときの待ち時間（秒）
ADMIN_LOOKUP_TIMEOUT = 10

# admin_users の検索結果（登録あり・なし）を覚えておく秒数。ログイン中の再描画のたびに DB に問い合わせないため。
# 検索に失敗したときは覚えない（次の描画でもう一度問い合わせる）
ADMIN_CHECK_TTL = 300

# ログインの有効期限（秒）。ログインした時刻からこの秒数がたったら、再ログインを求める（8 時間）
SESSION_MAX_AGE = 8 * 60 * 60

# 許可リスト経由で入っている人の Supabase のユーザーを確かめ直す間隔（秒）。admin_users の ADMIN_CHECK_TTL とそろえる
USER_RECHECK_INTERVAL = 300

# Supabase Auth の管理用 API（ユーザーの確認）を呼ぶときの待ち時間（秒）
USER_CHECK_TIMEOUT = 10

# 資格情報の誤り（メールアドレスまたはパスワードが違う・そのアカウントではログインできない）とみなす
# Supabase Auth のトークン発行 API の HTTP ステータス。GoTrue はパスワードの誤りを 400（invalid_credentials /
# invalid_grant）で返す。401・403 も本人の資格情報が拒まれたものとして扱う
_CREDENTIAL_ERROR_STATUSES = frozenset({400, 401, 403})

# ステータスが 400・401・403 でも、認証サーバー側の一時的な都合を表す GoTrue のエラーコード（失敗回数に数えない）。
# request_timeout: 処理のタイムアウト / hook_timeout・hook_timeout_after_retry: 認証フックのタイムアウト /
# over_request_rate_limit: 回数制限 / unexpected_failure: GoTrue 内部の想定外の失敗
_AUTH_TRANSIENT_CODES = frozenset({
    "request_timeout", "hook_timeout", "hook_timeout_after_retry", "over_request_rate_limit", "unexpected_failure",
})

# ログに残してよいエラーコードの形（英小文字・数字・下線だけの短い値）。これ以外の値はログに出さない
_SAFE_CODE_RE = re.compile(r"^[a-z0-9_]{1,64}$")

# 管理者のユーザー ID を入れる DB 表の名前（backend/migrations/036_admin_users.sql で作る）
ADMIN_USERS_TABLE = "admin_users"

# Supabase のユーザー ID（uuid）の形。これ以外の値では admin_users を検索しない
_UUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")

# check_access の結果
# 閲覧を許可する
ACCESS_GRANTED = "granted"
# 閲覧を許可しない（許可リストにも admin_users にも無い）
ACCESS_DENIED = "denied"
# admin_users を調べられず、許可リストでも通らなかった（拒否扱い。ただし本人の誤りではない）
ACCESS_UNAVAILABLE = "unavailable"

# 続けて失敗してよい回数。これに達したらロックする
MAX_FAILS = 5

# ロックする時間（秒）。最後に失敗した時刻からこの秒数はログインを試さない
LOCK_SECONDS = 60

# st.session_state に置くキー
# ログイン中のメールアドレス（未ログインならキーなし）
SESSION_EMAIL = "auth_email"
# ログイン中の Supabase のユーザー ID（admin_users の確認と、許可リストの条件に使う）
SESSION_USER_ID = "auth_user_id"
# ログイン時にメールが確認済みだったか（True / False。許可リストの条件に使う）
SESSION_EMAIL_CONFIRMED = "auth_email_confirmed"
# ログインした時刻（time.time() の値）。SESSION_MAX_AGE と比べてログインの有効期限を判定する
SESSION_LOGIN_AT = "auth_login_at"
# 最後に Supabase のユーザー（存在・メール・確認済み）を確かめた時刻（time.time() の値）。ログイン時にも入れる
SESSION_USER_CHECKED_AT = "auth_user_checked_at"
# 続けて失敗した回数（成功したら 0 に戻す）
SESSION_FAIL_COUNT = "auth_fail_count"
# 最後に失敗した時刻（time.time() の値）
SESSION_LAST_FAIL = "auth_last_fail_at"
# ログインフォームのパスワード欄の key（ログイン後に値を消すために名前を付ける。値そのものは保持しない）
SESSION_PASSWORD_INPUT = "auth_password_input"

# 画面に出すメッセージ
MSG_BAD_CREDENTIALS = "メールアドレスまたはパスワードが違います。"
# 通信に失敗したときにログイン画面へ出す案内文
MSG_NETWORK_ERROR = "認証サーバーに接続できませんでした。時間をおいてもう一度お試しください。"
# 認証サーバーが 429・408・5xx を返した・応答の形が想定外だったときにログイン画面へ出す案内文（失敗回数に数えない）
MSG_AUTH_UNAVAILABLE = "認証サーバーが混み合っているか、一時的に確認できません。時間をおいてもう一度お試しください。"
# ログインの有効期限（SESSION_MAX_AGE）が過ぎてログアウトしたときに、ログイン画面へ出す案内文
MSG_SESSION_EXPIRED = "ログインの有効期限が切れました。もう一度ログインしてください。"
# 確かめ直したら Supabase のユーザーが消えていた・メールが変わっていた・未確認になっていたときの案内文
MSG_ACCOUNT_CHANGED = "アカウントの情報が変わったため、ログアウトしました。もう一度ログインしてください。"
# ログインは成功したが閲覧許可リストに含まれないときの案内文
MSG_NOT_ALLOWED = "このアカウントでは閲覧できません。"
# 連続失敗による一時ロック中に表示する案内文
MSG_LOCKED = "ログインの失敗が続いたため、しばらく待ってからもう一度お試しください。"
# admin_users を調べられず閲覧の許可を確かめられなかったときの案内文
MSG_CHECK_UNAVAILABLE = "閲覧の権限を確認できませんでした。時間をおいてもう一度お試しください。"


@dataclass(frozen=True)
class AuthIdentity:
    """Supabase Auth でログインできた人の情報（パスワード・トークンは持たない）。

    Attributes:
        email: Supabase が返したメールアドレス
        user_id: Supabase のユーザー ID（uuid の文字列）。応答に無ければ None
        email_confirmed: メールが確認済み（応答の user.email_confirmed_at が空でない）なら True
    """

    email: str
    user_id: str | None
    email_confirmed: bool


class AdminLookupError(Exception):
    """admin_users を調べられなかった（接続エラー・タイムアウト・想定外の応答・設定不足）ことを表す例外。

    例外の原文（キーや個人情報が入る可能性がある）は持たせない。
    """


class UserCheckError(Exception):
    """Supabase Auth の管理用 API でユーザーを確かめられなかった（接続エラー・タイムアウト・想定外の応答・
    設定不足）ことを表す例外。

    「ユーザーが消えた・変わった」とは区別する（そちらは verify_auth_user が False を返す）。
    例外の原文（キーや個人情報が入る可能性がある）は持たせない。
    """


# admin_users の検索結果のキャッシュ。キーはユーザー ID、値は（期限の時刻, 登録の有無）。
# 検索に成功したときだけ入れる。テストでは clear_admin_cache() で消す
_admin_cache: dict[str, tuple[float, bool]] = {}


def _auth_error_code(res) -> str | None:
    """Supabase Auth（GoTrue）のエラー応答から、エラーコードを取り出す。

    GoTrue は版によってエラーの形が違うため、次の順に探す（どれも文字列のときだけ使う）:
    1. error_code（新しい版。例: 'invalid_credentials'）
    2. code（API バージョン 2024-01-01 以降。古い版では HTTP ステータスの数値が入るので、そのときは使わない）
    3. error（OAuth 形式の古い版。例: 'invalid_grant'）

    Args:
        res: requests の応答

    Returns:
        エラーコードの文字列。取り出せなければ None
    """
    # 1. 本文を JSON として読む。読めなければコードなし
    try:
        # 変数の内容: body: エラー応答の JSON。
        body = res.json()
    except ValueError:
        return None
    if not isinstance(body, dict):
        return None
    # 2. 決めた順にキーを見て、最初の文字列を返す
    # key: エラーコードが入りうるキーの名前。
    for key in ("error_code", "code", "error"):
        # 変数の内容: value: そのキーの値（文字列のときだけ使う）。
        value = body.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return None


def authenticate(email: str, password: str, url: str, anon_key: str) -> tuple[bool, AuthIdentity | str]:
    """Supabase Auth にメールアドレスとパスワードを送ってログインできるか確かめる。

    返ってきたトークンは使わずに捨てる（ダッシュボードのデータ取得は別の仕組みで行うため）。
    応答の user から、メールアドレス・ユーザー ID・メール確認の有無（email_confirmed_at が空でないか）を取り出す。
    Supabase（GoTrue）は未確認のユーザーでは email_confirmed_at を返さない（または null）ので、その場合は未確認として扱う。

    Args:
        email: 入力されたメールアドレス
        password: 入力されたパスワード
        url: Supabase の URL（NEXT_PUBLIC_SUPABASE_URL）
        anon_key: Supabase の anon キー（NEXT_PUBLIC_SUPABASE_ANON_KEY）

    Returns:
        (True, AuthIdentity) または (False, 画面に出すエラーメッセージ)。エラーメッセージは次のどれか:
        - MSG_BAD_CREDENTIALS: 資格情報の誤り（400・401・403）。呼び出し側はこれだけを失敗回数に数える
        - MSG_AUTH_UNAVAILABLE: 429・408・5xx・想定外のステータス・一時障害のコード・応答の形の異常
        - MSG_NETWORK_ERROR: 接続エラー・タイムアウト（応答が返らなかった）
    """
    # 1. パスワード方式のトークン発行 API を呼ぶ。通信の失敗は「認証失敗」と分けて扱う
    try:
        # 変数の内容: res: Supabase Auth の認証応答。
        res = requests.post(
            f"{url.rstrip('/')}/auth/v1/token",
            params={"grant_type": "password"},
            headers={"apikey": anon_key, "Content-Type": "application/json"},
            json={"email": email, "password": password},
            timeout=AUTH_TIMEOUT,
        )
    except requests.RequestException as e:
        # e: 認証APIへの通信自体に失敗したことを示す例外。
        # 例外の種類だけを記録する（例外の文字列に送信内容が含まれる可能性を避ける）
        logger.error("Supabase Auth への接続に失敗: %s", type(e).__name__)
        return False, MSG_NETWORK_ERROR

    # 2. 200 以外は、資格情報の誤り（失敗回数に数える）と、認証サーバー側の都合（数えない）に分ける
    if res.status_code != 200:
        # 変数の内容: code: GoTrue のエラーコード（'invalid_credentials' など。読めなければ None）。
        code = _auth_error_code(res)
        # 2-1. 400・401・403 は、一時障害のコードでない限り資格情報の誤り
        if res.status_code in _CREDENTIAL_ERROR_STATUSES and code not in _AUTH_TRANSIENT_CODES:
            return False, MSG_BAD_CREDENTIALS
        # 2-2. それ以外（429・408・5xx・404 など想定外の 4xx・一時障害のコード）は認証サーバー側の都合。
        #      ステータスと決まった形のコードだけを記録する（応答の本文は記録しない）
        logger.error(
            "Supabase Auth が一時的なエラーを返しました: HTTP %s code=%s",
            res.status_code, code if code and _SAFE_CODE_RE.match(code) else "-",
        )
        return False, MSG_AUTH_UNAVAILABLE

    # 3. 応答のユーザー情報を取り出す。形が想定外なら認証サーバー側の異常として扱う（失敗回数に数えない）
    try:
        # 変数の内容: body: 認証応答の JSON（dict でなければ空として扱う）。
        body = res.json()
    except ValueError:
        logger.error("Supabase Auth の応答が JSON ではありません")
        return False, MSG_AUTH_UNAVAILABLE
    # 変数の内容: user: 認証応答の user（dict でなければ空として扱う）。
    user = (body.get("user") if isinstance(body, dict) else None) or {}
    if not isinstance(user, dict):
        user = {}
    # 変数の内容: user_email: 認証応答から取り出した利用者のメールアドレス（文字列でなければ空）。
    user_email = user.get("email") if isinstance(user.get("email"), str) else ""
    if not user_email:
        logger.error("Supabase Auth の応答にメールアドレスがありません")
        return False, MSG_AUTH_UNAVAILABLE
    # 4. ユーザー ID とメール確認の有無を取り出す（無ければ None / 未確認。fail closed）
    # 変数の内容: user_id: Supabase のユーザー ID（空でない文字列のときだけ）。
    user_id = user.get("id") if isinstance(user.get("id"), str) and user.get("id").strip() else None
    # 変数の内容: confirmed_at: 応答の email_confirmed_at（ISO 形式の文字列。未確認なら無いか null）。
    confirmed_at = user.get("email_confirmed_at")
    # 変数の内容: email_confirmed: メールが確認済みなら True。
    email_confirmed = isinstance(confirmed_at, str) and bool(confirmed_at.strip())
    return True, AuthIdentity(
        email=user_email, user_id=user_id.strip() if user_id else None, email_confirmed=email_confirmed,
    )


def is_allowed(email: str, allowed_env: str | None) -> bool:
    """メールアドレスが許可リスト（ANALYTICS_ALLOWED_EMAILS）に載っているか判定する（メールの一致だけを見る）。

    ユーザー ID・メール確認の条件と admin_users の確認は check_access で合わせて行う。

    Args:
        email: ログインできたメールアドレス
        allowed_env: ANALYTICS_ALLOWED_EMAILS の値（カンマ区切り。空や None なら誰も載っていない）

    Returns:
        載っていれば True。比較は前後の空白を除き、大文字小文字を無視する。リストが空なら常に False
    """
    # 1. 許可リストを作る。空の要素（「a@x, ,b@y」など）は捨てる
    # allowed: 閲覧を許可するメールアドレスを小文字にそろえた集合。
    allowed = {item.strip().lower() for item in (allowed_env or "").split(",") if item.strip()}
    # 2. リストが空なら誰も載っていない（以前は全員許可だったが、会員も同じ Auth を使うためやめた）
    if not allowed:
        return False
    return isinstance(email, str) and email.strip().lower() in allowed


def lookup_admin_user(user_id: str | None) -> bool:
    """DB 表 admin_users にユーザー ID が登録されているかを、データ取得と同じ接続（service_role）で GET して確かめる。

    書き込みはしない（PostgREST への GET だけ）。uuid の形でない ID は検索せずに「登録なし」とする。
    結果（登録あり・なし）は ADMIN_CHECK_TTL 秒だけ覚え、その間は DB に問い合わせない。

    Args:
        user_id: Supabase のユーザー ID（None なら登録なし）

    Raises:
        AdminLookupError: 接続情報が無い・接続エラー・タイムアウト・200 以外の応答・JSON でない応答など、調べられなかった場合

    Returns:
        登録されていれば True、登録が無ければ False
    """
    # 1. ID が無い・uuid の形でなければ検索しない（登録なし）
    if not isinstance(user_id, str) or not _UUID_RE.match(user_id):
        return False
    # 2. 覚えている結果が期限内ならそれを返す
    # 変数の内容: now: 現在時刻（キャッシュの期限の比較に使う）。
    now = time.time()
    # 変数の内容: cached: 覚えている（期限, 登録の有無）。無ければ None。
    cached = _admin_cache.get(user_id)
    if cached is not None and cached[0] > now:
        return cached[1]
    # 3. admin_users を主キーで 1 件だけ GET する。どんな失敗も AdminLookupError にそろえ、原文は出さない
    try:
        # 変数の内容: url, key: データ取得と同じ接続先 URL と service_role キー（無ければ RuntimeError）。
        url, key = _credentials()
        # 変数の内容: res: admin_users の検索応答。
        res = requests.get(
            f"{url}/rest/v1/{ADMIN_USERS_TABLE}",
            params={"select": "user_id", "user_id": f"eq.{user_id}", "limit": "1"},
            headers={"apikey": key, "Authorization": f"Bearer {key}"},
            timeout=ADMIN_LOOKUP_TIMEOUT,
        )
        if res.status_code != 200:
            logger.error("admin_users の確認に失敗しました: HTTP %s", res.status_code)
            raise AdminLookupError()
        # 変数の内容: rows: 一致した行のリスト。
        rows = res.json()
    except AdminLookupError:
        raise
    except Exception as e:
        # e: 接続エラー・タイムアウト・設定不足・JSON でない応答など。例外の種類だけを記録する
        logger.error("admin_users の確認に失敗しました: %s", type(e).__name__)
        raise AdminLookupError() from None
    if not isinstance(rows, list):
        logger.error("admin_users の応答の形が想定外です")
        raise AdminLookupError()
    # 4. 自分の ID の行があれば登録あり。結果を覚えて返す
    # 変数の内容: registered: admin_users に登録されていれば True。
    registered = any(isinstance(row, dict) and row.get("user_id") == user_id for row in rows)
    _admin_cache[user_id] = (now + ADMIN_CHECK_TTL, registered)
    return registered


def clear_admin_cache() -> None:
    """admin_users の検索結果の記憶を消す（テスト用。運用ではアプリの再起動でも消える）。

    Returns:
        なし。"""
    _admin_cache.clear()


def uses_allowlist(identity: AuthIdentity, allowed_env: str | None) -> bool:
    """許可リスト（ANALYTICS_ALLOWED_EMAILS）の条件で閲覧を許可できる人かを判定する。

    ユーザー ID が取れ、メールが確認済みで、メールが許可リストにあるときだけ True。
    check_access の 1 番目の判定と、ログイン中の Supabase のユーザーの確かめ直しの対象を決めるのに使う。

    Args:
        identity: ログインできた人の情報（セッションに保存したもの）
        allowed_env: ANALYTICS_ALLOWED_EMAILS の値

    Returns:
        許可リストの条件を満たせば True
    """
    return bool(identity.user_id) and identity.email_confirmed and is_allowed(identity.email, allowed_env)


def is_session_expired(login_at: object, now: float) -> bool:
    """ログインの有効期限（SESSION_MAX_AGE 秒）が過ぎたかを判定する。

    ログイン時刻が無い・数値でない（以前の版でログインしたセッションなど）ときは、期限切れとして扱う（fail closed）。

    Args:
        login_at: セッションに保存したログイン時刻（time.time() の値のはず）
        now: 現在時刻（秒）

    Returns:
        期限切れ（または時刻が読めない）なら True
    """
    # 1. 数値でなければ期限切れ（bool は int の仲間だが時刻ではないので除く）
    if isinstance(login_at, bool) or not isinstance(login_at, (int, float)):
        return True
    # 2. ログインからの経過が上限以上なら期限切れ
    return now - login_at >= SESSION_MAX_AGE


def needs_user_recheck(checked_at: object, now: float) -> bool:
    """Supabase のユーザーを確かめ直す時期（前回から USER_RECHECK_INTERVAL 秒以上）かを判定する。

    Args:
        checked_at: セッションに保存した、最後にユーザーを確かめた時刻（無い・数値でなければすぐ確かめる）
        now: 現在時刻（秒）

    Returns:
        確かめ直すべきなら True
    """
    # 1. 時刻が読めなければ確かめ直す
    if isinstance(checked_at, bool) or not isinstance(checked_at, (int, float)):
        return True
    # 2. 前回から間隔以上たっていれば確かめ直す
    return now - checked_at >= USER_RECHECK_INTERVAL


def verify_auth_user(identity: AuthIdentity) -> bool:
    """Supabase Auth の管理用 API（GET /auth/v1/admin/users/{id}）で、ログイン時のユーザーがまだ有効かを確かめる。

    データ取得と同じ接続（service_role）で GET だけをする（書き込みはしない）。次のすべてを満たせば True:
    1. ユーザーが存在する（404 でない）
    2. 応答のユーザー ID がセッションのユーザー ID と同じ
    3. 応答のメールがセッションのメールと同じ（前後の空白を除き、大文字小文字は無視）
    4. メールが確認済み（email_confirmed_at が空でない）

    Args:
        identity: セッションに保存したログイン中の人の情報

    Raises:
        UserCheckError: 接続情報が無い・接続エラー・タイムアウト・404 以外のエラー応答・JSON でない応答など、
            確かめられなかった場合（ログアウトはさせず、案内で止めるため「無効」とは区別する）

    Returns:
        まだ有効なら True。ユーザーが消えた・ID やメールが違う・未確認になったら False
    """
    # 1. ユーザー ID が無い・uuid の形でなければ、確かめようがないので無効（再ログインを求める）
    if not isinstance(identity.user_id, str) or not _UUID_RE.match(identity.user_id):
        return False
    # 2. 管理用 API でユーザーを 1 件取る。どんな失敗も UserCheckError にそろえ、原文は出さない
    try:
        # 変数の内容: url, key: データ取得と同じ接続先 URL と service_role キー（無ければ RuntimeError）。
        url, key = _credentials()
        # 変数の内容: res: 管理用 API の応答。
        res = requests.get(
            f"{url}/auth/v1/admin/users/{identity.user_id}",
            headers={"apikey": key, "Authorization": f"Bearer {key}"},
            timeout=USER_CHECK_TIMEOUT,
        )
    except Exception as e:
        # e: 接続エラー・タイムアウト・設定不足など。例外の種類だけを記録する
        logger.error("Supabase のユーザーの確認に失敗しました: %s", type(e).__name__)
        raise UserCheckError() from None
    # 3. 404 はユーザーが消えた（GoTrue は user_not_found を 404 で返す）。それ以外の 200 以外は確かめられない
    if res.status_code == 404:
        return False
    if res.status_code != 200:
        logger.error("Supabase のユーザーの確認に失敗しました: HTTP %s", res.status_code)
        raise UserCheckError()
    try:
        # 変数の内容: user: 管理用 API が返したユーザー（dict のはず）。
        user = res.json()
    except ValueError:
        logger.error("Supabase のユーザーの確認の応答が JSON ではありません")
        raise UserCheckError() from None
    if not isinstance(user, dict):
        logger.error("Supabase のユーザーの確認の応答の形が想定外です")
        raise UserCheckError()
    # 4. ID・メール・確認済みを比べる
    # 変数の内容: same_id: 応答のユーザー ID がセッションと同じなら True。
    same_id = user.get("id") == identity.user_id
    # 変数の内容: current_email: 応答の現在のメールアドレス（文字列でなければ空）。
    current_email = user.get("email") if isinstance(user.get("email"), str) else ""
    # 変数の内容: same_email: 現在のメールがセッションのメールと同じなら True。
    same_email = bool(current_email.strip()) and current_email.strip().lower() == identity.email.strip().lower()
    # 変数の内容: confirmed_at: 応答の email_confirmed_at（未確認なら無いか null）。
    confirmed_at = user.get("email_confirmed_at")
    # 変数の内容: confirmed: メールが確認済みなら True。
    confirmed = isinstance(confirmed_at, str) and bool(confirmed_at.strip())
    return same_id and same_email and confirmed


def check_access(identity: AuthIdentity, allowed_env: str | None) -> str:
    """ログインできた人に分析ダッシュボードの閲覧を許可するか判定する。

    1. 許可リスト: ユーザー ID が取れ、メールが確認済みで、メールが ANALYTICS_ALLOWED_EMAILS にあれば許可
       （admin_users の障害の影響を受けない）
    2. admin_users: ユーザー ID が登録されていれば許可（メール確認は問わない）
    3. どちらでもなければ拒否。admin_users を調べられなかったときは ACCESS_UNAVAILABLE（これも拒否扱い）

    Args:
        identity: ログインできた人の情報
        allowed_env: ANALYTICS_ALLOWED_EMAILS の値

    Returns:
        ACCESS_GRANTED / ACCESS_DENIED / ACCESS_UNAVAILABLE のどれか
    """
    # 1. 許可リストを先に見る（DB に問い合わせずに済む・DB の障害時にも使える）
    if uses_allowlist(identity, allowed_env):
        return ACCESS_GRANTED
    # 2. admin_users を確かめる。調べられなければ「確認できない」（閲覧はさせない）
    try:
        return ACCESS_GRANTED if lookup_admin_user(identity.user_id) else ACCESS_DENIED
    except AdminLookupError:
        return ACCESS_UNAVAILABLE


def is_locked(fail_count: int, last_fail_at: float | None, now: float) -> bool:
    """続けて失敗したため、ログインを試させない状態かどうかを判定する。

    Args:
        fail_count: 続けて失敗した回数
        last_fail_at: 最後に失敗した時刻（秒。失敗がなければ None）
        now: 現在時刻（秒）

    Returns:
        失敗が MAX_FAILS 回以上で、最後の失敗から LOCK_SECONDS 秒たっていなければ True
    """
    if fail_count < MAX_FAILS or last_fail_at is None:
        return False
    return now - last_fail_at < LOCK_SECONDS


def _auth_settings() -> tuple[str, str]:
    """認証に使う接続情報を環境変数（ローカルでは .env）から読む。

    Returns:
        (Supabase の URL, anon キー)。無いものは空文字
    """
    return (
        os.getenv("NEXT_PUBLIC_SUPABASE_URL", "").strip(),
        os.getenv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "").strip(),
    )


def _record_failure() -> None:
    """ログインの失敗を1回分 st.session_state に記録する。

    ロックの時間が過ぎたあとの失敗は、回数を 1 から数え直す。

    Returns:
        なし。"""
    # 1. 現在時刻とセッションに記録された連続失敗状態を取得する。
    # 変数の内容: now: 現在時刻。ログイン失敗時刻とロック期限の比較に使う。
    now = time.time()
    # 変数の内容: count: セッションに記録された連続ログイン失敗回数。
    count = st.session_state.get(SESSION_FAIL_COUNT, 0)
    # 変数の内容: last: セッションに記録された直近のログイン失敗時刻。
    last = st.session_state.get(SESSION_LAST_FAIL)
    # 2. ロックが明けていたら失敗回数をリセットし、今回の失敗を新しい1回目として数える。
    if count >= MAX_FAILS and last is not None and now - last >= LOCK_SECONDS:
        # 変数の内容: count: セッションに記録された連続ログイン失敗回数。
        count = 0
    # 3. 更新した連続失敗回数と今回の失敗時刻をセッションへ保存する。
    st.session_state[SESSION_FAIL_COUNT] = count + 1
    st.session_state[SESSION_LAST_FAIL] = now


def require_login() -> str:
    """ログインしていればそのメールアドレスを返し、していなければログインフォームを出して止める。

    app.py で st.navigation より前に呼ぶ。未ログインのときは st.stop() で以降の描画を止めるため、
    ダッシュボードの画面やデータの読み込みは行われない。

    Returns:
        ログイン中のメールアドレス
    """
    # 1. すでにログインしていれば、期限・ユーザー・閲覧の許可を確かめてから通す。
    #    - ログインから SESSION_MAX_AGE 秒たっていたらログアウトし、ログイン画面で再ログインを求める
    #    - 許可リスト経由の人は USER_RECHECK_INTERVAL 秒ごとに Supabase のユーザーを確かめ直し、
    #      消えた・メールが変わった・未確認になったらログアウトする。確かめられなければ案内で止める（ログアウトしない）
    #    - 閲覧の許可は毎回確かめ直し、許可リスト・admin_users から外された人は開いたままの画面でもログアウトさせる。
    #      admin_users を調べられないときはログアウトさせず、案内を出して止める（次の操作で確かめ直す）
    # email: セッションに保存されたログイン中メールアドレス。未ログインならNone。
    email = st.session_state.get(SESSION_EMAIL)
    # 変数の内容: notice: ログアウトさせた理由をログイン画面に出す案内文（期限切れ・アカウントの変更。無ければ None）。
    notice: str | None = None
    if email:
        # ログイン後の実行ではパスワード欄を作らないので、ここで入力値をサーバー側の状態から確実に消す
        # （ログイン直後の画面が st.stop() で終わると、Streamlit は使われなくなった入力欄の値を片付けないため）
        st.session_state.pop(SESSION_PASSWORD_INPUT, None)
        # 変数の内容: now: 現在時刻（ログインの期限と、ユーザーの確かめ直しの時期の判定に使う）。
        now = time.time()
        # 変数の内容: allowed_env: 閲覧を許可するメールアドレスの一覧（ANALYTICS_ALLOWED_EMAILS）。
        allowed_env = os.getenv("ANALYTICS_ALLOWED_EMAILS", "")
        # 変数の内容: session_identity: セッションに保存したログイン中の人の情報。
        session_identity = AuthIdentity(
            email=email,
            user_id=st.session_state.get(SESSION_USER_ID),
            email_confirmed=st.session_state.get(SESSION_EMAIL_CONFIRMED) is True,
        )
        # 1-1. ログインの有効期限が過ぎていればログアウトする
        if is_session_expired(st.session_state.get(SESSION_LOGIN_AT), now):
            logout()
            notice = MSG_SESSION_EXPIRED
        # 1-2. 許可リスト経由の人は、時期が来ていれば Supabase のユーザーを確かめ直す
        elif uses_allowlist(session_identity, allowed_env) and needs_user_recheck(
            st.session_state.get(SESSION_USER_CHECKED_AT), now,
        ):
            # 変数の内容: user_check: 確かめ直しの結果（True: 有効 / False: 消えた・変わった / None: 確かめられない）。
            user_check: bool | None
            try:
                user_check = verify_auth_user(session_identity)
            except UserCheckError:
                user_check = None
            if user_check is None:
                # 確かめた時刻は更新しない（次の操作でもう一度確かめる）
                st.error(MSG_CHECK_UNAVAILABLE)
                st.stop()
            if user_check:
                st.session_state[SESSION_USER_CHECKED_AT] = now
            else:
                logout()
                notice = MSG_ACCOUNT_CHANGED
        # 1-3. まだログイン中なら、閲覧の許可を確かめる
        if notice is None:
            # 変数の内容: access: 閲覧の許可の判定結果。
            access = check_access(session_identity, allowed_env)
            if access == ACCESS_GRANTED:
                return email
            if access == ACCESS_UNAVAILABLE:
                st.error(MSG_CHECK_UNAVAILABLE)
                st.stop()
            logout()

    st.title("ei8ht plants 分析")
    st.caption("管理画面と同じアカウントでログインしてください。")
    # ログアウトさせた理由があれば、フォームの上に出す
    if notice:
        st.warning(notice)

    # 2. 接続情報が無ければ認証できないので、その旨を出して止める
    # url / anon_key: Supabase Auth の接続先と公開 anon キー。
    url, anon_key = _auth_settings()
    if not url or not anon_key:
        st.error("ログインの設定がありません（NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY）。")
        st.stop()

    # 3. ログインフォーム（送信ボタンを押すまで再実行されないよう st.form にする）。
    #    送信後は入力欄を空にし、パスワードが画面の部品の状態に残らないようにする
    with st.form("login_form", clear_on_submit=True):
        # 変数の内容: input_email: ログインフォームに入力されたメールアドレス。
        input_email = st.text_input("メールアドレス", autocomplete="username")
        # 変数の内容: input_password: ログインフォームに入力されたパスワード。
        input_password = st.text_input(
            "パスワード", type="password", autocomplete="current-password", key=SESSION_PASSWORD_INPUT,
        )
        # 変数の内容: submitted: ログインフォームが送信されたかを示す値。
        submitted = st.form_submit_button("ログイン", type="primary")

    if submitted:
        # 4. 失敗が続いているあいだは Supabase に問い合わせない
        if is_locked(
            st.session_state.get(SESSION_FAIL_COUNT, 0),
            st.session_state.get(SESSION_LAST_FAIL),
            time.time(),
        ):
            st.error(MSG_LOCKED)
            st.stop()
        if not input_email.strip() or not input_password:
            st.error("メールアドレスとパスワードを入力してください。")
            st.stop()

        # 5. Supabase Auth で認証し、閲覧を許可されているか（許可リスト・admin_users）確かめる
        # ok / result: 認証成否と、成功時はログインできた人の情報、失敗時は画面表示用エラー。
        ok, result = authenticate(input_email.strip(), input_password, url, anon_key)
        if not ok or not isinstance(result, AuthIdentity):
            # 資格情報の誤りだけを失敗回数に数える。通信エラー・認証サーバーの混雑や一時障害・応答の形の異常は
            # 本人の入力ミスではないので数えない（正しい認証情報の人が障害のせいでロックされないように）
            if result == MSG_BAD_CREDENTIALS:
                _record_failure()
            st.error(result if isinstance(result, str) else MSG_BAD_CREDENTIALS)
            st.stop()
        # 変数の内容: access: 閲覧の許可の判定結果。
        access = check_access(result, os.getenv("ANALYTICS_ALLOWED_EMAILS"))
        if access == ACCESS_UNAVAILABLE:
            # admin_users の障害は本人の誤りではないので、失敗回数に数えない（閲覧はさせない）
            st.error(MSG_CHECK_UNAVAILABLE)
            st.stop()
        if access != ACCESS_GRANTED:
            _record_failure()
            st.error(MSG_NOT_ALLOWED)
            st.stop()

        # 6. 成功したらメールアドレス・ユーザー ID・メール確認の有無・ログイン時刻だけを保持し、失敗回数を消して画面を描き直す。
        #    ログインの直前に Supabase Auth がユーザーを返したので、ユーザーを確かめた時刻にもログイン時刻を入れる
        # 変数の内容: login_at: ログインした時刻（有効期限と、ユーザーの確かめ直しの起点）。
        login_at = time.time()
        st.session_state[SESSION_EMAIL] = result.email
        st.session_state[SESSION_USER_ID] = result.user_id
        st.session_state[SESSION_EMAIL_CONFIRMED] = result.email_confirmed
        st.session_state[SESSION_LOGIN_AT] = login_at
        st.session_state[SESSION_USER_CHECKED_AT] = login_at
        st.session_state.pop(SESSION_FAIL_COUNT, None)
        st.session_state.pop(SESSION_LAST_FAIL, None)
        st.rerun()

    st.stop()


def logout() -> None:
    """ログイン状態を消す（ログアウトボタンから呼ぶ）。

    Returns:
        なし。"""
    st.session_state.pop(SESSION_EMAIL, None)
    st.session_state.pop(SESSION_USER_ID, None)
    st.session_state.pop(SESSION_EMAIL_CONFIRMED, None)
    st.session_state.pop(SESSION_LOGIN_AT, None)
    st.session_state.pop(SESSION_USER_CHECKED_AT, None)


def render_sidebar(email: str) -> None:
    """サイドバーにログイン中のメールアドレスとログアウトボタンを出す。

    Args:
        email: ログイン中のメールアドレス

    Returns:
        なし。"""
    with st.sidebar:
        st.caption(f"ログイン中: {email}")
        if st.button("ログアウト", icon=":material/logout:", width="stretch"):
            logout()
            st.rerun()
