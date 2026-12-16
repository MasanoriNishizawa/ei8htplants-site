"""lib/auth.py の判定・通信の関数（authenticate / is_allowed / lookup_admin_user / check_access / is_locked）のテスト。

Supabase Auth への通信は requests.post、admin_users の検索は requests.get をモックに差し替えて確かめる（本番には接続しない）。
"""

from __future__ import annotations

import logging
from unittest.mock import MagicMock

import pytest
import requests

from conftest import FAKE_SERVICE_KEY, FAKE_URL
from lib import auth
from lib.auth import (
    ACCESS_DENIED,
    ACCESS_GRANTED,
    ACCESS_UNAVAILABLE,
    ADMIN_CHECK_TTL,
    LOCK_SECONDS,
    MAX_FAILS,
    MSG_AUTH_UNAVAILABLE,
    MSG_BAD_CREDENTIALS,
    MSG_NETWORK_ERROR,
    SESSION_MAX_AGE,
    USER_RECHECK_INTERVAL,
    AdminLookupError,
    AuthIdentity,
    UserCheckError,
    authenticate,
    check_access,
    is_allowed,
    is_locked,
    is_session_expired,
    lookup_admin_user,
    needs_user_recheck,
    uses_allowlist,
    verify_auth_user,
)

# テストで使う架空の接続情報とアカウント
URL = "https://fake-project.example.invalid"
# 認証リクエストに渡す架空 anon キー
ANON = "fake-anon-key-for-test"
# 認証に使う架空アカウントのメールアドレス
EMAIL = "admin@example.com"
# 認証に使う架空パスワード
PASSWORD = "S3cret-Pass!word"
# 認証応答に入る架空のユーザー ID（uuid の形）
USER_ID = "11111111-2222-3333-4444-555555555555"
# メール確認済みのユーザーの email_confirmed_at（Supabase は ISO 形式の文字列で返す）
CONFIRMED_AT = "2026-01-01T00:00:00Z"


def _response(status: int, body=None, json_error: bool = False) -> MagicMock:
    """requests.post が返す応答のモックを作る。

    Args:
        status: HTTP ステータスコード
        body: res.json() が返す値
        json_error: True なら res.json() が ValueError を出す（JSON でない応答）

    Returns:
        応答のモック
    """
    # 変数の内容: res: requests.post の応答を模したオブジェクト。
    res = MagicMock()
    res.status_code = status
    if json_error:
        res.json.side_effect = ValueError("not json")
    else:
        res.json.return_value = body if body is not None else {}
    return res


@pytest.fixture
def post(monkeypatch):
    """requests.post をモックに差し替えて返す（既定は 200 でメールアドレスあり）。

    Args:
        monkeypatch: 依存値を一時差し替えする pytest フィクスチャ。

    Returns:
        requests.post のモック応答を返す。"""
    # 変数の内容: mock: 対象依存処理を置き換えるモック。
    mock = MagicMock(return_value=_response(200, {"access_token": "tok-xyz", "user": {"email": EMAIL}}))
    monkeypatch.setattr(requests, "post", mock)
    return mock


@pytest.fixture
def get(monkeypatch, fake_env):
    """requests.get（admin_users の検索）をモックに差し替えて返す（既定は 200 で登録あり）。

    架空の接続情報（fake_env）も入れる。admin_users の検索結果の記憶はテストの前に消す。

    Args:
        monkeypatch: 依存値を一時差し替えする pytest フィクスチャ。
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。

    Returns:
        requests.get のモック。"""
    # 1. 前のテストの記憶を消す
    auth.clear_admin_cache()
    # 2. 登録ありの応答を返すモックにする
    # 変数の内容: mock: admin_users の検索を置き換えるモック。
    mock = MagicMock(return_value=_response(200, [{"user_id": USER_ID}]))
    monkeypatch.setattr(requests, "get", mock)
    yield mock
    auth.clear_admin_cache()


# ---------------------------------------------------------------- authenticate


def test_authenticate_200でメールアドレスがあれば成功しSupabaseが返したメールを返す(post):
    """authenticate 200でメールアドレスがあれば成功しSupabaseが返したメールを返すことを確認する。

    Args:
        post: requests.post を差し替えた認証リクエストのモック。

    Returns:
        なし。"""
    # 1. authenticate 200でメールアドレスがあれば成功しSupabaseが返したメールを返すことを確認する。
    post.return_value = _response(200, {"access_token": "tok", "user": {"email": "Owner@Example.com"}})
    # 変数の内容: ok / identity: 認証結果と、ログインできた人の情報。
    ok, identity = authenticate(EMAIL, PASSWORD, URL, ANON)
    assert ok is True
    assert identity.email == "Owner@Example.com"


def test_authenticate_応答のユーザーIDとメール確認済みを取り出す(post):
    """authenticate は応答の user から id と email_confirmed_at（空でなければ確認済み）を取り出すことを確認する。

    Args:
        post: requests.post を差し替えた認証リクエストのモック。

    Returns:
        なし。"""
    # 1. id と email_confirmed_at がある応答なら、ID と確認済みが入る
    post.return_value = _response(
        200, {"access_token": "tok", "user": {"id": USER_ID, "email": EMAIL, "email_confirmed_at": CONFIRMED_AT}},
    )
    assert authenticate(EMAIL, PASSWORD, URL, ANON) == (
        True, AuthIdentity(email=EMAIL, user_id=USER_ID, email_confirmed=True),
    )


@pytest.mark.parametrize(
    "user",
    [
        {"id": USER_ID, "email": EMAIL},  # email_confirmed_at が無い（GoTrue は未確認だと省く）
        {"id": USER_ID, "email": EMAIL, "email_confirmed_at": None},
        {"id": USER_ID, "email": EMAIL, "email_confirmed_at": ""},
        {"id": USER_ID, "email": EMAIL, "email_confirmed_at": 123},  # 想定外の型
    ],
    ids=["キーなし", "null", "空文字", "数値"],
)
def test_authenticate_email_confirmed_atが無い_空なら未確認として扱う(post, user):
    """email_confirmed_at が無い・null・空・想定外の型なら未確認（fail closed）として扱うことを確認する。

    Args:
        post: requests.post を差し替えた認証リクエストのモック。
        user: 認証応答の user。

    Returns:
        なし。"""
    # 1. ログイン自体は成功するが、メール確認は False になる
    post.return_value = _response(200, {"access_token": "tok", "user": user})
    # 変数の内容: ok / identity: 認証結果と、ログインできた人の情報。
    ok, identity = authenticate(EMAIL, PASSWORD, URL, ANON)
    assert ok is True
    assert identity.email_confirmed is False
    assert identity.user_id == USER_ID


@pytest.mark.parametrize("user_id", [None, "", "   ", 123], ids=["null", "空文字", "空白だけ", "数値"])
def test_authenticate_ユーザーIDが無い_空ならNoneにする(post, user_id):
    """応答の id が無い・空・想定外の型ならユーザー ID は None になることを確認する。

    Args:
        post: requests.post を差し替えた認証リクエストのモック。
        user_id: 認証応答の user.id。

    Returns:
        なし。"""
    # 1. ユーザー ID は None になる
    post.return_value = _response(200, {"user": {"id": user_id, "email": EMAIL, "email_confirmed_at": CONFIRMED_AT}})
    assert authenticate(EMAIL, PASSWORD, URL, ANON)[1].user_id is None


@pytest.mark.parametrize(
    "status,body",
    [
        (400, {"error": "invalid_grant", "error_description": "Invalid login credentials"}),
        (400, {"code": "invalid_credentials", "message": "Invalid login credentials"}),
        (400, {"code": 400, "error_code": "invalid_credentials", "msg": "Invalid login credentials"}),
        (400, None),
        (401, {"msg": "Invalid credentials"}),
        (403, {"msg": "Forbidden"}),
    ],
    ids=["400_invalid_grant", "400_code文字列", "400_error_code", "400_本文なし", "401", "403"],
)
def test_authenticate_400_401_403は資格情報エラーのメッセージになる(post, status, body):
    """Supabase Auth が 400・401・403（一時障害のコードなし）で答えたら、資格情報の誤りとして扱うことを確認する。

    GoTrue の版ごとのエラーの形（error / code / error_code）のどれでも同じ扱いになる。

    Args:
        post: requests.post を差し替えた認証リクエストのモック。
        status: モックする認証 API の HTTP ステータスコード。
        body: 認証 API が返すエラーの本文（None なら空）。

    Returns:
        なし。"""
    # 1. 資格情報エラーのメッセージになる
    post.return_value = _response(status, body)
    assert authenticate(EMAIL, PASSWORD, URL, ANON) == (False, MSG_BAD_CREDENTIALS)
    assert MSG_BAD_CREDENTIALS == "メールアドレスまたはパスワードが違います。"


@pytest.mark.parametrize(
    "status,body",
    [
        (429, {"error_code": "over_request_rate_limit", "msg": "Request rate limit reached"}),
        (429, None),
        (408, {"error_code": "request_timeout"}),
        (500, {"error_code": "unexpected_failure"}),
        (502, None),
        (503, None),
        (504, None),
        (404, None),
        (422, {"error_code": "validation_failed"}),
        (400, {"error_code": "request_timeout"}),
        (403, {"code": "hook_timeout"}),
    ],
    ids=["429_コードあり", "429_コードなし", "408", "500", "502", "503", "504", "404", "422",
         "400でもrequest_timeout", "403でもhook_timeout"],
)
def test_authenticate_混雑や一時障害は資格情報エラーと区別した案内になる(post, caplog, status, body):
    """429・408・5xx・想定外の 4xx・一時障害のコードは、資格情報の誤りではなく MSG_AUTH_UNAVAILABLE になることを確認する。

    ログにはステータスとコードだけを残し、パスワードは残さない。

    Args:
        post: requests.post を差し替えた認証リクエストのモック。
        caplog: ログを捕まえる pytest フィクスチャ。
        status: モックする認証 API の HTTP ステータスコード。
        body: 認証 API が返すエラーの本文（None なら空）。

    Returns:
        なし。"""
    # 1. 認証サーバー側の都合として案内する
    post.return_value = _response(status, body)
    with caplog.at_level(logging.DEBUG, logger="lib.auth"):
        assert authenticate(EMAIL, PASSWORD, URL, ANON) == (False, MSG_AUTH_UNAVAILABLE)
    # 2. ログにはステータスを残し、パスワードは残さない
    assert f"HTTP {status}" in caplog.text
    assert PASSWORD not in caplog.text
    assert MSG_AUTH_UNAVAILABLE == "認証サーバーが混み合っているか、一時的に確認できません。時間をおいてもう一度お試しください。"


def test_authenticate_ログにはコードが決まった形のときだけ残す(post, caplog):
    """エラーコードに想定外の文字（空白・記号）が入っていたら、ログには出さないことを確認する。

    Args:
        post: requests.post を差し替えた認証リクエストのモック。
        caplog: ログを捕まえる pytest フィクスチャ。

    Returns:
        なし。"""
    # 1. 決まった形のコードは残す
    post.return_value = _response(503, {"error_code": "unexpected_failure"})
    with caplog.at_level(logging.DEBUG, logger="lib.auth"):
        authenticate(EMAIL, PASSWORD, URL, ANON)
    assert "code=unexpected_failure" in caplog.text
    caplog.clear()
    # 2. 想定外の形のコードは残さない
    post.return_value = _response(503, {"error_code": "secret value <x>"})
    with caplog.at_level(logging.DEBUG, logger="lib.auth"):
        authenticate(EMAIL, PASSWORD, URL, ANON)
    assert "secret value" not in caplog.text
    assert "code=-" in caplog.text


@pytest.mark.parametrize(
    "body",
    [
        {"access_token": "tok"},  # user がない
        {"user": None},  # user が null
        {"user": {}},  # email がない
        {"user": {"email": ""}},  # email が空
        {"user": {"email": None}},  # email が null
        {"user": "not-a-dict"},  # user が想定外の型
        ["not", "a", "dict"],  # 応答全体が想定外の型
    ],
)
def test_authenticate_200でも応答にメールアドレスが無ければ失敗になる(post, body):
    """200 でも応答にメールアドレスが無ければ、応答の形の異常として失敗（資格情報の誤りとは区別）になることを確認する。

    Args:
        post: requests.post を差し替えた認証リクエストのモック。
        body: 認証 API が返す JSON 応答。

    Returns:
        なし。"""
    # 1. 応答の形の異常は MSG_AUTH_UNAVAILABLE（失敗回数に数えない側）になる
    post.return_value = _response(200, body)
    assert authenticate(EMAIL, PASSWORD, URL, ANON) == (False, MSG_AUTH_UNAVAILABLE)


def test_authenticate_200でも応答がJSONでなければ失敗になる(post):
    """200 でも応答が JSON でなければ、応答の形の異常として失敗（資格情報の誤りとは区別）になることを確認する。

    Args:
        post: requests.post を差し替えた認証リクエストのモック。

    Returns:
        なし。"""
    # 1. 応答の形の異常は MSG_AUTH_UNAVAILABLE（失敗回数に数えない側）になる
    post.return_value = _response(200, json_error=True)
    assert authenticate(EMAIL, PASSWORD, URL, ANON) == (False, MSG_AUTH_UNAVAILABLE)


@pytest.mark.parametrize(
    "exc",
    [
        requests.Timeout("timed out"),
        requests.ConnectionError("connection refused"),
        requests.RequestException("other"),
    ],
)
def test_authenticate_タイムアウトや接続エラーは通信エラーのメッセージになり資格情報エラーと区別される(post, exc):
    """authenticate タイムアウトや接続エラーは通信エラーのメッセージになり資格情報エラーと区別されることを確認する。

    Args:
        post: requests.post を差し替えた認証リクエストのモック。
        exc: 処理時に発生する例外。

    Returns:
        なし。"""
    # 1. authenticate タイムアウトや接続エラーは通信エラーのメッセージになり資格情報エラーと区別されることを確認する。
    post.side_effect = exc
    # 変数の内容: ok: 認証が成功したかを示す結果。、msg: 認証処理が返した表示用メッセージ。
    ok, msg = authenticate(EMAIL, PASSWORD, URL, ANON)
    assert ok is False
    assert msg == MSG_NETWORK_ERROR
    assert msg != MSG_BAD_CREDENTIALS


def test_authenticate_送信先URL_apikeyヘッダー_本文_timeout10秒が正しい(post):
    """authenticate 送信先URL apikeyヘッダー 本文 timeout10秒が正しいことを確認する。

    Args:
        post: requests.post を差し替えた認証リクエストのモック。

    Returns:
        なし。"""
    authenticate(EMAIL, PASSWORD, URL, ANON)
    post.assert_called_once()
    # 変数の内容: args, kwargs: モックされた HTTP 呼び出しの位置引数と名前付き引数。
    args, kwargs = post.call_args
    # 1. 送信先は {url}/auth/v1/token、grant_type=password はクエリで渡す
    assert args[0] == f"{URL}/auth/v1/token"
    assert kwargs["params"] == {"grant_type": "password"}
    # 2. anon キーは apikey ヘッダーで送り、JSON で送る
    assert kwargs["headers"]["apikey"] == ANON
    assert kwargs["headers"]["Content-Type"] == "application/json"
    # 3. 本文はメールアドレスとパスワード
    assert kwargs["json"] == {"email": EMAIL, "password": PASSWORD}
    # 4. 待ち時間は 10 秒
    assert kwargs["timeout"] == 10
    assert auth.AUTH_TIMEOUT == 10


def test_authenticate_URLの末尾にスラッシュがあっても二重にならない(post):
    """authenticate URLの末尾にスラッシュがあっても二重にならないことを確認する。

    Args:
        post: requests.post を差し替えた認証リクエストのモック。

    Returns:
        なし。"""
    # 1. authenticate URLの末尾にスラッシュがあっても二重にならないことを確認する。
    authenticate(EMAIL, PASSWORD, URL + "/", ANON)
    assert post.call_args.args[0] == f"{URL}/auth/v1/token"


def test_authenticate_service_roleキーではなく渡されたanonキーだけを使う(post, monkeypatch):
    """authenticate service roleキーではなく渡されたanonキーだけを使うことを確認する。

    Args:
        post: requests.post を差し替えた認証リクエストのモック。
        monkeypatch: 依存値を一時差し替えする pytest フィクスチャ。

    Returns:
        なし。"""
    # 1. authenticate service roleキーではなく渡されたanonキーだけを使うことを確認する。
    monkeypatch.setenv("SUPABASE_SERVICE_ROLE_KEY", "fake-service-role-should-not-be-used")
    authenticate(EMAIL, PASSWORD, URL, ANON)
    # 変数の内容: headers: 認証リクエストの HTTP ヘッダー。
    headers = post.call_args.kwargs["headers"]
    assert "fake-service-role-should-not-be-used" not in str(headers)
    assert "Authorization" not in headers


@pytest.mark.parametrize(
    "setup",
    [
        lambda m: setattr(m, "return_value", _response(200, {"access_token": "tok-SECRET", "user": {"email": EMAIL}})),
        lambda m: setattr(m, "return_value", _response(400, {"error": "invalid_grant"})),
        lambda m: setattr(m, "return_value", _response(200, {"access_token": "tok-SECRET"})),
        lambda m: setattr(m, "side_effect", requests.ConnectionError(f"failed: password={PASSWORD}")),
        lambda m: setattr(m, "side_effect", requests.Timeout(f"timeout: password={PASSWORD}")),
    ],
    ids=["成功", "400", "メールなし", "接続エラー", "タイムアウト"],
)
def test_authenticate_パスワードとトークンは戻り値にもログにも出ない(post, setup, caplog):
    """authenticate パスワードとトークンは戻り値にもログにも出ないことを確認する。

    Args:
        post: requests.post を差し替えた認証リクエストのモック。
        setup: テスト対象に適用する初期設定。
        caplog: ログを取得する pytest フィクスチャ。

    Returns:
        なし。"""
    setup(post)
    with caplog.at_level(logging.DEBUG):
        # 変数の内容: result: authenticate が返した認証結果（機密値が含まれないことを検証する値）。
        result = authenticate(EMAIL, PASSWORD, URL, ANON)
    # 1. 戻り値にパスワード・トークンが含まれない
    assert PASSWORD not in str(result)
    assert "tok-SECRET" not in str(result)
    # 2. ログにもパスワード・トークン・anon キーが出ない（例外の文字列にパスワードが入っていても）
    assert PASSWORD not in caplog.text
    assert "tok-SECRET" not in caplog.text
    assert ANON not in caplog.text


def test_authenticate_通信エラーのログには例外の種類だけが残る(post, caplog):
    """authenticate 通信エラーのログには例外の種類だけが残ることを確認する。

    Args:
        post: requests.post を差し替えた認証リクエストのモック。
        caplog: ログを取得する pytest フィクスチャ。

    Returns:
        なし。"""
    # 1. authenticate 通信エラーのログには例外の種類だけが残ることを確認する。
    post.side_effect = requests.ConnectionError("detail-should-not-appear")
    with caplog.at_level(logging.ERROR):
        authenticate(EMAIL, PASSWORD, URL, ANON)
    assert "ConnectionError" in caplog.text
    assert "detail-should-not-appear" not in caplog.text


# ---------------------------------------------------------------- is_allowed


@pytest.mark.parametrize("allowed_env", [None, "", "   ", ",", " , , "])
def test_is_allowed_許可リストが未設定や空なら誰も載っていない(allowed_env):
    """is allowed 許可リストが未設定や空なら誰も載っていない（全員許可にしない。fail closed）ことを確認する。

    Args:
        allowed_env: 環境変数の名前と値。

    Returns:
        なし。"""
    # 1. 許可リストが未設定や空なら、どのメールでも False。
    assert is_allowed("anyone@example.com", allowed_env) is False


def test_is_allowed_許可リストにあるメールは許可され無いメールは拒否される():
    """is allowed 許可リストにあるメールは許可され無いメールは拒否されることを確認する。

    Returns:
        なし。"""
    # 1. is allowed 許可リストにあるメールは許可され無いメールは拒否されることを確認する。
    # env: 許可リスト解析に使う、空白を含まないメールアドレス設定。
    env = "a@example.com,b@example.com"
    assert is_allowed("a@example.com", env) is True
    assert is_allowed("b@example.com", env) is True
    assert is_allowed("c@example.com", env) is False


def test_is_allowed_大文字小文字を無視して比較する():
    """is allowed 大文字小文字を無視して比較することを確認する。

    Returns:
        なし。"""
    # 1. is allowed 大文字小文字を無視して比較することを確認する。
    assert is_allowed("Admin@Example.COM", "admin@example.com") is True
    assert is_allowed("admin@example.com", "ADMIN@EXAMPLE.COM") is True


def test_is_allowed_リスト側とメール側の前後の空白を除いて比較する():
    """is allowed リスト側とメール側の前後の空白を除いて比較することを確認する。

    Returns:
        なし。"""
    # 1. is allowed リスト側とメール側の前後の空白を除いて比較することを確認する。
    # env: 前後空白・タブ・空要素を含む許可リスト設定。
    env = "  a@example.com ,\tb@example.com  , "
    assert is_allowed("a@example.com", env) is True
    assert is_allowed("b@example.com", env) is True
    assert is_allowed("  a@example.com  ", env) is True


def test_is_allowed_部分一致では許可しない():
    """is allowed 部分一致では許可しないことを確認する。

    Returns:
        なし。"""
    # 1. is allowed 部分一致では許可しないことを確認する。
    # env: 判定対象アドレスだけを含む許可リスト設定。
    env = "admin@example.com"
    assert is_allowed("admin@example.co", env) is False
    assert is_allowed("xadmin@example.com", env) is False
    assert is_allowed("admin@example.com.evil", env) is False


def test_is_allowed_空の要素が混ざっていても空文字のメールは許可されない():
    """is allowed 空の要素が混ざっていても空文字のメールは許可されないことを確認する。

    Returns:
        なし。"""
    # 1. is allowed 空の要素が混ざっていても空文字のメールは許可されないことを確認する。
    assert is_allowed("", "a@example.com, ,") is False


# ---------------------------------------------------------------- is_locked

# ロック期間を比較するときに固定する架空の現在時刻（秒）
NOW = 1_000_000.0


def test_is_locked_定数は5回と60秒():
    """is locked 定数は5回と60秒ことを確認する。

    Returns:
        なし。"""
    # 1. is locked 定数は5回と60秒ことを確認する。
    assert MAX_FAILS == 5
    assert LOCK_SECONDS == 60


@pytest.mark.parametrize("count", [0, 1, 4])
def test_is_locked_失敗が5回未満ならロックしない(count):
    """is locked 失敗が5回未満ならロックしないことを確認する。

    Args:
        count: 検証する呼び出し回数。

    Returns:
        なし。"""
    # 1. is locked 失敗が5回未満ならロックしないことを確認する。
    assert is_locked(count, NOW, NOW) is False


@pytest.mark.parametrize("count", [5, 6, 100])
def test_is_locked_失敗が5回以上で直後ならロックする(count):
    """is locked 失敗が5回以上で直後ならロックすることを確認する。

    Args:
        count: 検証する呼び出し回数。

    Returns:
        なし。"""
    # 1. is locked 失敗が5回以上で直後ならロックすることを確認する。
    assert is_locked(count, NOW, NOW) is True


def test_is_locked_5回目の失敗から59_9秒ではまだロック中():
    """is locked 5回目の失敗から59 9秒ではまだロック中ことを確認する。

    Returns:
        なし。"""
    # 1. is locked 5回目の失敗から59 9秒ではまだロック中ことを確認する。
    assert is_locked(5, NOW, NOW + 59.9) is True


def test_is_locked_5回目の失敗からちょうど60秒でロックが解ける():
    """is locked 5回目の失敗からちょうど60秒でロックが解けることを確認する。

    Returns:
        なし。"""
    # 1. is locked 5回目の失敗からちょうど60秒でロックが解けることを確認する。
    assert is_locked(5, NOW, NOW + 60) is False


def test_is_locked_60秒を過ぎればロックしない():
    """is locked 60秒を過ぎればロックしないことを確認する。

    Returns:
        なし。"""
    # 1. is locked 60秒を過ぎればロックしないことを確認する。
    assert is_locked(5, NOW, NOW + 61) is False


def test_is_locked_最後の失敗時刻がNoneならロックしない():
    """is locked 最後の失敗時刻がNoneならロックしないことを確認する。

    Returns:
        なし。"""
    # 1. is locked 最後の失敗時刻がNoneならロックしないことを確認する。
    assert is_locked(5, None, NOW) is False


# ---------------------------------------------------------------- lookup_admin_user


def test_lookup_admin_user_データ取得と同じ接続でadmin_usersをGETで1件だけ引く(get):
    """admin_users を service_role キーの GET で、ユーザー ID の一致・1 件だけ・待ち時間つきで引くことを確認する。

    Args:
        get: requests.get を差し替えた admin_users の検索のモック。

    Returns:
        なし。"""
    assert lookup_admin_user(USER_ID) is True
    get.assert_called_once()
    # 変数の内容: args, kwargs: モックされた GET の位置引数と名前付き引数。
    args, kwargs = get.call_args
    # 1. 送信先は {url}/rest/v1/admin_users
    assert args[0] == f"{FAKE_URL}/rest/v1/admin_users"
    # 2. user_id の一致で 1 件だけ、列は user_id だけ
    assert kwargs["params"] == {"select": "user_id", "user_id": f"eq.{USER_ID}", "limit": "1"}
    # 3. データ取得と同じ service_role キーで送る
    assert kwargs["headers"]["apikey"] == FAKE_SERVICE_KEY
    assert kwargs["headers"]["Authorization"] == f"Bearer {FAKE_SERVICE_KEY}"
    # 4. 待ち時間つき
    assert kwargs["timeout"] == auth.ADMIN_LOOKUP_TIMEOUT


@pytest.mark.parametrize(
    "rows", [[], [{"user_id": "99999999-2222-3333-4444-555555555555"}], [None], ["x"]],
    ids=["0件", "別のID", "None", "文字列"],
)
def test_lookup_admin_user_自分のIDの行が無ければ登録なし(get, rows):
    """応答に自分の ID の行が無ければ False になることを確認する。

    Args:
        get: requests.get を差し替えた admin_users の検索のモック。
        rows: admin_users の検索応答。

    Returns:
        なし。"""
    # 1. 自分の ID の行が無い応答なら登録なし
    get.return_value = _response(200, rows)
    assert lookup_admin_user(USER_ID) is False


@pytest.mark.parametrize("user_id", [None, "", "not-a-uuid", "eq.x,or(1=1)", 123])
def test_lookup_admin_user_uuidの形でないIDは検索せず登録なし(get, user_id):
    """ユーザー ID が無い・uuid の形でないときは DB に問い合わせず False になることを確認する。

    Args:
        get: requests.get を差し替えた admin_users の検索のモック。
        user_id: 判定するユーザー ID。

    Returns:
        なし。"""
    # 1. 検索せずに登録なし
    assert lookup_admin_user(user_id) is False
    get.assert_not_called()


@pytest.mark.parametrize(
    "setup",
    [
        lambda m: setattr(m, "side_effect", requests.Timeout("timeout secret-detail")),
        lambda m: setattr(m, "side_effect", requests.ConnectionError("refused secret-detail")),
        lambda m: setattr(m, "side_effect", RuntimeError("unexpected secret-detail")),
        lambda m: setattr(m, "return_value", _response(500, {"message": "secret-detail"})),
        lambda m: setattr(m, "return_value", _response(404, {"message": "relation admin_users does not exist secret-detail"})),
        lambda m: setattr(m, "return_value", _response(200, json_error=True)),
        lambda m: setattr(m, "return_value", _response(200, {"not": "a list"})),
    ],
    ids=["タイムアウト", "接続エラー", "想定外の例外", "500", "表が無い404", "JSONでない", "リストでない"],
)
def test_lookup_admin_user_調べられなければAdminLookupErrorで原文はログに出ない(get, caplog, setup):
    """接続エラー・タイムアウト・200 以外・想定外の応答は AdminLookupError になり、ログに原文・キーが出ないことを確認する。

    Args:
        get: requests.get を差し替えた admin_users の検索のモック。
        caplog: ログを取得する pytest フィクスチャ。
        setup: モックに失敗の仕方を設定する関数。

    Returns:
        なし。"""
    setup(get)
    # 1. AdminLookupError になる（例外の文字列にも原文を入れない）
    with caplog.at_level(logging.DEBUG), pytest.raises(AdminLookupError) as e:
        lookup_admin_user(USER_ID)
    assert "secret-detail" not in str(e.value)
    # 2. ログには記録が残るが、原文とキーは出ない
    assert "admin_users" in caplog.text
    assert "secret-detail" not in caplog.text
    assert FAKE_SERVICE_KEY not in caplog.text


def test_lookup_admin_user_接続情報が無ければAdminLookupError(monkeypatch):
    """SUPABASE_SERVICE_ROLE_KEY などの接続情報が無ければ、通信せずに AdminLookupError になることを確認する。

    Args:
        monkeypatch: 依存値を一時差し替えする pytest フィクスチャ。

    Returns:
        なし。"""
    # 1. 接続情報なし（conftest が消している）。requests.get は conftest で「呼ばれたら失敗」のまま
    auth.clear_admin_cache()
    with pytest.raises(AdminLookupError):
        lookup_admin_user(USER_ID)


def test_lookup_admin_user_結果を一定時間覚え_失敗は覚えない(get, monkeypatch):
    """成功した検索結果は ADMIN_CHECK_TTL 秒覚えて問い合わせず、期限が過ぎたら問い合わせ直す。失敗は覚えない。

    Args:
        get: requests.get を差し替えた admin_users の検索のモック。
        monkeypatch: 依存値を一時差し替えする pytest フィクスチャ。

    Returns:
        なし。"""
    # 変数の内容: now: 差し替える現在時刻（秒）。
    now = [1_000_000.0]
    monkeypatch.setattr(auth.time, "time", lambda: now[0])
    # 1. 失敗した検索は覚えない（次の呼び出しでもう一度問い合わせる）
    get.side_effect = requests.Timeout("t")
    with pytest.raises(AdminLookupError):
        lookup_admin_user(USER_ID)
    get.side_effect = None
    assert lookup_admin_user(USER_ID) is True
    assert get.call_count == 2
    # 2. 成功した結果は期限内なら問い合わせない
    now[0] += ADMIN_CHECK_TTL - 1
    assert lookup_admin_user(USER_ID) is True
    assert get.call_count == 2
    # 3. 期限が過ぎたら問い合わせ直す（登録が消されていれば False になる）
    now[0] += 2
    get.return_value = _response(200, [])
    assert lookup_admin_user(USER_ID) is False
    assert get.call_count == 3


# ---------------------------------------------------------------- check_access


def _identity(email: str = EMAIL, user_id: str | None = USER_ID, confirmed: bool = True) -> AuthIdentity:
    """check_access に渡すログインできた人の情報を作る。

    Args:
        email: メールアドレス
        user_id: ユーザー ID
        confirmed: メール確認済みなら True

    Returns:
        AuthIdentity
    """
    # 1. 渡された値でログインできた人の情報を組み立てる（既定は許可リストで通る確認済みのユーザー）
    return AuthIdentity(email=email, user_id=user_id, email_confirmed=confirmed)


def test_check_access_許可リストで確認済みなら許可しadmin_usersは見ない(get):
    """許可リストにあり、ID が取れ、メール確認済みなら許可し、admin_users には問い合わせないことを確認する。

    Args:
        get: requests.get を差し替えた admin_users の検索のモック。

    Returns:
        なし。"""
    assert check_access(_identity(), f" {EMAIL.upper()} ,owner@example.com") == ACCESS_GRANTED
    get.assert_not_called()


@pytest.mark.parametrize(
    "identity", [_identity(confirmed=False), _identity(user_id=None)], ids=["メール未確認", "IDなし"],
)
def test_check_access_許可リストにあってもメール未確認やIDなしは許可リストでは通さない(get, identity):
    """許可リストにあっても、メール未確認・ユーザー ID なしなら許可リストでは通さず、admin_users の結果で決まる。

    Args:
        get: requests.get を差し替えた admin_users の検索のモック。
        identity: 判定するログインできた人の情報。

    Returns:
        なし。"""
    # 1. admin_users にも無ければ拒否
    get.return_value = _response(200, [])
    assert check_access(identity, EMAIL) == ACCESS_DENIED


def test_check_access_admin_usersに登録があればメール未確認でも許可(get):
    """admin_users に ID があれば、許可リストが空・メール未確認でも許可することを確認する。

    Args:
        get: requests.get を差し替えた admin_users の検索のモック。

    Returns:
        なし。"""
    assert check_access(_identity(confirmed=False), "") == ACCESS_GRANTED


@pytest.mark.parametrize("allowed_env", [None, "", "  ", "owner@example.com"], ids=["未設定", "空", "空白", "別のメール"])
def test_check_access_許可リストで通らずadmin_usersにも無ければ拒否(get, allowed_env):
    """許可リストが空（全員許可にしない）・別のメールだけで、admin_users にも無ければ拒否することを確認する。

    Args:
        get: requests.get を差し替えた admin_users の検索のモック。
        allowed_env: ANALYTICS_ALLOWED_EMAILS の値。

    Returns:
        なし。"""
    get.return_value = _response(200, [])
    assert check_access(_identity(), allowed_env) == ACCESS_DENIED


def test_check_access_admin_usersの障害時は許可リストだけで判定する(get):
    """admin_users を調べられないとき、許可リストで通る人は許可、通らない人は ACCESS_UNAVAILABLE（拒否扱い）。

    Args:
        get: requests.get を差し替えた admin_users の検索のモック。

    Returns:
        なし。"""
    get.side_effect = requests.ConnectionError("down")
    # 1. 許可リストで通る人は障害の影響を受けない
    assert check_access(_identity(), EMAIL) == ACCESS_GRANTED
    # 2. 許可リストで通らない人は「確認できない」（閲覧はさせない）
    assert check_access(_identity(), "") == ACCESS_UNAVAILABLE
    assert check_access(_identity(confirmed=False), EMAIL) == ACCESS_UNAVAILABLE


# ---------------------------------------------------------------- uses_allowlist


def test_uses_allowlist_ID_確認済み_許可リストのすべてがそろうときだけTrue():
    """許可リストの条件（ID あり・メール確認済み・メールが許可リストにある）がそろうときだけ True になることを確認する。

    Returns:
        なし。"""
    assert uses_allowlist(_identity(), EMAIL) is True
    assert uses_allowlist(_identity(confirmed=False), EMAIL) is False
    assert uses_allowlist(_identity(user_id=None), EMAIL) is False
    assert uses_allowlist(_identity(), "owner@example.com") is False
    assert uses_allowlist(_identity(), "") is False


# ---------------------------------------------------------------- is_session_expired / needs_user_recheck


def test_is_session_expired_ログインから8時間で期限切れ():
    """ログインの有効期限は 8 時間で、ちょうど 8 時間たったら期限切れになることを確認する。

    Returns:
        なし。"""
    assert SESSION_MAX_AGE == 8 * 60 * 60
    assert is_session_expired(NOW, NOW) is False
    assert is_session_expired(NOW - SESSION_MAX_AGE + 1, NOW) is False
    assert is_session_expired(NOW - SESSION_MAX_AGE, NOW) is True
    assert is_session_expired(NOW - SESSION_MAX_AGE - 1, NOW) is True


@pytest.mark.parametrize("login_at", [None, "1000", True, [1]], ids=["None", "文字列", "bool", "リスト"])
def test_is_session_expired_ログイン時刻が無い_数値でなければ期限切れ(login_at):
    """ログイン時刻が無い・数値でない（以前の版のセッションなど）なら期限切れとして扱う（fail closed）ことを確認する。

    Args:
        login_at: セッションに入っているログイン時刻。

    Returns:
        なし。"""
    assert is_session_expired(login_at, NOW) is True


def test_needs_user_recheck_300秒ごとに確かめ直す():
    """ユーザーの確かめ直しは 300 秒ごとで、時刻が読めなければすぐ確かめ直すことを確認する。

    Returns:
        なし。"""
    assert USER_RECHECK_INTERVAL == 300
    assert needs_user_recheck(NOW, NOW) is False
    assert needs_user_recheck(NOW - USER_RECHECK_INTERVAL + 1, NOW) is False
    assert needs_user_recheck(NOW - USER_RECHECK_INTERVAL, NOW) is True
    assert needs_user_recheck(None, NOW) is True
    assert needs_user_recheck("x", NOW) is True
    assert needs_user_recheck(True, NOW) is True


# ---------------------------------------------------------------- verify_auth_user


def _admin_user(email: str = EMAIL, user_id: str = USER_ID, confirmed_at: object = CONFIRMED_AT) -> dict:
    """Supabase Auth の管理用 API（GET /auth/v1/admin/users/{id}）が返すユーザーの本文を作る。

    Args:
        email: 現在のメールアドレス
        user_id: ユーザー ID
        confirmed_at: email_confirmed_at の値（未確認なら None）

    Returns:
        ユーザーの dict
    """
    # 1. 管理用 API の応答と同じ形（ユーザーの項目をそのまま並べたもの）を返す
    return {"id": user_id, "email": email, "email_confirmed_at": confirmed_at, "aud": "authenticated"}


def test_verify_auth_user_service_roleで管理用APIをGETしユーザーが同じなら有効(get):
    """データ取得と同じ service_role キーで GET /auth/v1/admin/users/{id} を呼び、ID・メール・確認済みが
    そろえば有効（True）になることを確認する。

    Args:
        get: requests.get を差し替えたモック。

    Returns:
        なし。"""
    # 1. ユーザーが変わっていなければ有効
    get.return_value = _response(200, _admin_user())
    assert verify_auth_user(_identity()) is True
    # 2. 送信先・キー・待ち時間を確かめる
    # 変数の内容: args, kwargs: モックされた GET の位置引数と名前付き引数。
    args, kwargs = get.call_args
    assert args[0] == f"{FAKE_URL}/auth/v1/admin/users/{USER_ID}"
    assert kwargs["headers"]["apikey"] == FAKE_SERVICE_KEY
    assert kwargs["headers"]["Authorization"] == f"Bearer {FAKE_SERVICE_KEY}"
    assert kwargs["timeout"] == auth.USER_CHECK_TIMEOUT


def test_verify_auth_user_メールの大文字小文字と前後の空白の違いは同じとみなす(get):
    """現在のメールが大文字小文字・前後の空白だけ違うときは、同じメールとして有効になることを確認する。

    Args:
        get: requests.get を差し替えたモック。

    Returns:
        なし。"""
    get.return_value = _response(200, _admin_user(email="  Admin@Example.COM "))
    assert verify_auth_user(_identity()) is True


@pytest.mark.parametrize(
    "status,body",
    [
        (404, {"code": 404, "error_code": "user_not_found", "msg": "User not found"}),
        (404, None),
        (200, _admin_user(email="other@example.com")),
        (200, _admin_user(email="")),
        (200, _admin_user(confirmed_at=None)),
        (200, _admin_user(confirmed_at="")),
        (200, _admin_user(user_id="99999999-2222-3333-4444-555555555555")),
    ],
    ids=["削除_コードあり", "削除_本文なし", "メール変更", "メールなし", "未確認", "確認日時が空", "IDが違う"],
)
def test_verify_auth_user_ユーザー削除やメール変更や未確認なら無効(get, status, body):
    """ユーザーが消えた（404）・メールが変わった・未確認になった・ID が違うときは無効（False）になることを確認する。

    Args:
        get: requests.get を差し替えたモック。
        status: 管理用 API の HTTP ステータス。
        body: 管理用 API の本文。

    Returns:
        なし。"""
    get.return_value = _response(status, body)
    assert verify_auth_user(_identity()) is False


@pytest.mark.parametrize("user_id", [None, "", "not-a-uuid", "../x"], ids=["None", "空", "uuidでない", "パスの記号"])
def test_verify_auth_user_uuidの形でないIDは問い合わせずに無効(get, user_id):
    """ユーザー ID が無い・uuid の形でないときは、管理用 API を呼ばずに無効になることを確認する（URL に混ぜない）。

    Args:
        get: requests.get を差し替えたモック。
        user_id: セッションのユーザー ID。

    Returns:
        なし。"""
    assert verify_auth_user(_identity(user_id=user_id)) is False
    get.assert_not_called()


@pytest.mark.parametrize(
    "setup",
    [
        lambda g: setattr(g, "side_effect", requests.Timeout("secret-detail")),
        lambda g: setattr(g, "side_effect", requests.ConnectionError("secret-detail")),
        lambda g: setattr(g, "return_value", _response(500, {"msg": "secret-detail"})),
        lambda g: setattr(g, "return_value", _response(503, None)),
        lambda g: setattr(g, "return_value", _response(429, None)),
        lambda g: setattr(g, "return_value", _response(401, {"msg": "secret-detail"})),
        lambda g: setattr(g, "return_value", _response(200, json_error=True)),
        lambda g: setattr(g, "return_value", _response(200, ["not", "dict"])),
    ],
    ids=["タイムアウト", "接続エラー", "500", "503", "429", "401", "JSONでない", "dictでない"],
)
def test_verify_auth_user_確かめられなければUserCheckErrorで原文はログに出ない(get, caplog, setup):
    """通信エラー・404 以外のエラー応答・応答の形の異常は、無効（False）ではなく UserCheckError になることを確認する。

    Args:
        get: requests.get を差し替えたモック。
        caplog: ログを捕まえる pytest フィクスチャ。
        setup: モックを障害の状態にする関数。

    Returns:
        なし。"""
    # 1. 障害の状態にして呼ぶ
    setup(get)
    with caplog.at_level(logging.DEBUG, logger="lib.auth"), pytest.raises(UserCheckError):
        verify_auth_user(_identity())
    # 2. 例外やエラー応答の原文・キーはログに出さない
    assert "secret-detail" not in caplog.text
    assert FAKE_SERVICE_KEY not in caplog.text


def test_verify_auth_user_接続情報が無ければUserCheckError(monkeypatch):
    """service_role の接続情報が無ければ、通信せずに UserCheckError になることを確認する。

    Args:
        monkeypatch: 依存値を一時差し替えする pytest フィクスチャ。

    Returns:
        なし。"""
    # 1. 通信は conftest が止めている（呼ばれたら AssertionError）。接続情報が無いので呼ばれない
    with pytest.raises(UserCheckError):
        verify_auth_user(_identity())
