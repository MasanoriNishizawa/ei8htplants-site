"""app.py のログインの流れ（lib/auth.py の require_login / render_sidebar / logout）を
streamlit.testing.v1.AppTest で確かめるテスト。

- Supabase Auth への通信（requests.post）はモックにする
- ログイン後のデータ取得（lib.context.load_all）と requests.get もモックにして、本番の Supabase には届かないようにする
  （requests.get のモックは、呼ばれたかどうかの確認にも使う）
- 環境変数は架空の値（conftest.py の fake_env）だけを使う
- 閲覧の許可は、既定で「許可リスト（ANALYTICS_ALLOWED_EMAILS）に EMAIL がある・admin_users には無い」にする
  （admin_users の検索 lib.auth.lookup_admin_user はモック。テストごとに結果や障害を差し替える）
"""

from __future__ import annotations

import time
from pathlib import Path
from unittest.mock import MagicMock

import pytest
import requests
import streamlit as st
from streamlit.proto.TextInput_pb2 import TextInput as TextInputProto
from streamlit.testing.v1 import AppTest

import lib.auth
import lib.context
from lib.auth import (
    LOCK_SECONDS,
    MSG_ACCOUNT_CHANGED,
    MSG_AUTH_UNAVAILABLE,
    MSG_BAD_CREDENTIALS,
    MSG_CHECK_UNAVAILABLE,
    MSG_LOCKED,
    MSG_NETWORK_ERROR,
    MSG_NOT_ALLOWED,
    MSG_SESSION_EXPIRED,
    SESSION_EMAIL,
    SESSION_EMAIL_CONFIRMED,
    SESSION_FAIL_COUNT,
    SESSION_LAST_FAIL,
    SESSION_LOGIN_AT,
    SESSION_MAX_AGE,
    SESSION_PASSWORD_INPUT,
    SESSION_USER_CHECKED_AT,
    SESSION_USER_ID,
    USER_RECHECK_INTERVAL,
    AdminLookupError,
)

# 確かめる app.py の場所（このファイルから見て1つ上）
APP_PATH = str(Path(__file__).resolve().parents[1] / "app.py")

# テストで使う架空のアカウント
EMAIL = "admin@example.com"
# ログインフォームへ入力する架空パスワード
PASSWORD = "S3cret-Pass!word"
# 認証応答に入る架空のユーザー ID（uuid の形）
USER_ID = "11111111-2222-3333-4444-555555555555"
# 認証応答の user（ID あり・メール確認済み）
USER = {"id": USER_ID, "email": EMAIL, "email_confirmed_at": "2026-01-01T00:00:00Z"}

# ログインの設定がないときのメッセージ（require_login が出す文言の一部）
MSG_NO_SETTINGS = "ログインの設定がありません"

# ログイン後の画面が描かれた目印（load_all のモックが失敗したときに概要画面が出すメッセージ）
MSG_DATA_ERROR = "データを読み込めませんでした"


def _response(status: int, body: dict | None = None) -> MagicMock:
    """requests.post が返す応答のモックを作る。

    Args:
        status: HTTP ステータスコード
        body: res.json() が返す値

    Returns:
        応答のモック
    """
    # 変数の内容: res: requests.post の応答を模したオブジェクト。
    res = MagicMock()
    res.status_code = status
    res.json.return_value = body or {}
    return res


@pytest.fixture
def post(monkeypatch):
    """requests.post を差し替える（既定はログイン成功。メールは EMAIL）。

    Args:
        monkeypatch: 依存値を一時差し替えする pytest フィクスチャ。

    Returns:
        requests.post のモック応答を返す。"""
    # 変数の内容: mock: 対象依存処理を置き換えるモック。
    mock = MagicMock(return_value=_response(200, {"access_token": "tok-SECRET", "user": USER}))
    monkeypatch.setattr(requests, "post", mock)
    return mock


@pytest.fixture(autouse=True)
def admin_lookup(monkeypatch):
    """閲覧の許可の既定を決める（各テストで自動的に使う）。

    1. ANALYTICS_ALLOWED_EMAILS を EMAIL にする（conftest の isolate_env が消したあとに入れる）
    2. admin_users の検索（lib.auth.lookup_admin_user）を「登録なし」を返すモックにする。
       return_value を True にすると登録あり、side_effect に AdminLookupError を入れると障害になる

    Args:
        monkeypatch: 依存値を一時差し替えする pytest フィクスチャ。

    Returns:
        lookup_admin_user のモック。"""
    # 1. 許可リストにテスト用アカウントを入れる
    monkeypatch.setenv("ANALYTICS_ALLOWED_EMAILS", EMAIL)
    # 2. admin_users の検索をモックにする
    # 変数の内容: mock: admin_users の検索を置き換えるモック（既定は登録なし）。
    mock = MagicMock(return_value=False)
    monkeypatch.setattr(lib.auth, "lookup_admin_user", mock)
    return mock


@pytest.fixture
def data_get(monkeypatch):
    """データ取得まわりをモックにする。

    Returns:
        (load_all のモック, requests.get のモック)。どちらも本番には届かない

    Args:
        monkeypatch: 依存値を一時差し替えする pytest フィクスチャ。"""
    # 1. 概要画面などが呼ぶ load_all は失敗させる（画面には「データを読み込めませんでした」が出る）
    load_all = MagicMock(side_effect=RuntimeError("テスト用：データ取得はしない"))
    monkeypatch.setattr(lib.context, "load_all", load_all)
    # 2. 念のため requests.get もモックにし、呼ばれたかを記録する
    get = MagicMock(side_effect=RuntimeError("テスト用：通信しない"))
    monkeypatch.setattr(requests, "get", get)
    return load_all, get


def _new_app() -> AppTest:
    """app.py の AppTest を作って1回描画する。

    Returns:
        描画後の AppTest
    """
    return AppTest.from_file(APP_PATH, default_timeout=30).run()


def _submit(at: AppTest, email: str = EMAIL, password: str = PASSWORD) -> AppTest:
    """ログインフォームに入力して送信する。

    Args:
        at: AppTest
        email: 入力するメールアドレス
        password: 入力するパスワード

    Returns:
        送信後の AppTest
    """
    at.text_input[0].input(email)
    at.text_input[1].input(password)
    return at.button(key="FormSubmitter:login_form-ログイン").click().run()


def _errors(at: AppTest) -> list[str]:
    """画面に出ているエラーメッセージの一覧。

    Args:
        at: 描画済みの Streamlit AppTest。

    Returns:
        list[str] を返す。"""
    return [e.value for e in at.error]


def _is_login_form(at: AppTest) -> bool:
    """ログインフォームだけが出ている状態かどうか。

    Args:
        at: 描画済みの Streamlit AppTest。

    Returns:
        bool を返す。"""
    # 変数の内容: labels: 画面に表示するラベル一覧。
    labels = [t.label for t in at.text_input]
    return labels == ["メールアドレス", "パスワード"] and len(at.sidebar.button) == 0


def _internal_state_text(at: AppTest) -> str:
    """Streamlit 内部のセッション（キーなしウィジェットの値も含む全体）を文字列にする。

    Args:
        at: AppTest

    Returns:
        内部状態の repr
    """
    return repr(at.session_state._state._state)  # noqa: SLF001


# ---------------------------------------------------------------- 未ログイン


def test_未ログインで開くとログインフォームだけが出てダッシュボードもデータ取得も行わない(fake_env, post, data_get):
    """未ログインで開くとログインフォームだけが出てダッシュボードもデータ取得も行わないことを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。

    Returns:
        なし。"""
    # 変数の内容: load_all: 本番データ取得を置き換えるモック関数。、get: 外部通信を防ぐ requests.get のモック。
    load_all, get = data_get
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _new_app()
    assert not at.exception
    # 1. タイトル・メールアドレス・パスワード・ログインボタンが出る
    assert [t.value for t in at.title] == ["ei8ht plants 分析"]
    assert _is_login_form(at)
    assert [b.label for b in at.button] == ["ログイン"]
    # 2. パスワード欄は伏せ字
    assert at.text_input[1].proto.type == TextInputProto.PASSWORD
    assert at.text_input[0].proto.type != TextInputProto.PASSWORD
    # 3. サイドバー（ログイン中・ログアウト・再読み込み）もダッシュボードのページも出ない
    assert len(at.sidebar.caption) == 0
    assert all(b.label != "データを再読み込み" for b in at.button)
    assert MSG_DATA_ERROR not in " ".join(_errors(at))
    # 4. 認証もデータ取得も呼ばれない
    post.assert_not_called()
    load_all.assert_not_called()
    get.assert_not_called()
    assert SESSION_EMAIL not in at.session_state


@pytest.mark.parametrize(
    "env",
    [
        {},  # どちらもない
        {"NEXT_PUBLIC_SUPABASE_URL": "https://fake-project.example.invalid"},  # anon キーがない
        {"NEXT_PUBLIC_SUPABASE_ANON_KEY": "fake-anon-key-for-test"},  # URL がない
        {"NEXT_PUBLIC_SUPABASE_URL": "   ", "NEXT_PUBLIC_SUPABASE_ANON_KEY": "  "},  # 空白だけ
    ],
    ids=["両方なし", "anonキーなし", "URLなし", "空白だけ"],
)
def test_接続情報が無いと設定不足のメッセージを出してフォームを出さずに止まる(monkeypatch, post, data_get, env):
    """接続情報が無いと設定不足のメッセージを出してフォームを出さずに止まることを確認する。

    Args:
        monkeypatch: 依存値を一時差し替えする pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。
        env: 環境変数の名前と値。

    Returns:
        なし。"""
    # 1. 接続情報が無いと設定不足のメッセージを出してフォームを出さずに止まることを確認する。
    # load_all: データ読み込みモック。破棄値はこのテストでは検査しない。
    load_all, _ = data_get
    # k / v: 接続設定として差し込む環境変数名と、そのテスト値。
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _new_app()
    assert not at.exception
    assert any(MSG_NO_SETTINGS in e for e in _errors(at))
    assert len(at.text_input) == 0
    assert len(at.button) == 0
    post.assert_not_called()
    load_all.assert_not_called()


# ---------------------------------------------------------------- ログイン成功


def test_ログインに成功するとauth_emailが入りサイドバーにログイン中とログアウトが出てダッシュボードが描かれる(
    fake_env, post, data_get
):
    """ログインに成功するとauth emailが入りサイドバーにログイン中とログアウトが出てダッシュボードが描かれることを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。

    Returns:
        なし。"""
    # 変数の内容: load_all: 本番データ取得を置き換えるモック関数。、_: このテストでは呼び出し回数を確認しない戻り値。
    load_all, _ = data_get
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _submit(_new_app())
    assert not at.exception
    # 1. セッションにはメールアドレスだけが入る
    assert at.session_state[SESSION_EMAIL] == EMAIL
    assert SESSION_FAIL_COUNT not in at.session_state
    assert SESSION_LAST_FAIL not in at.session_state
    # 2. サイドバーに「ログイン中: メール」とログアウト・再読み込みボタン
    # captions: サイドバーに表示された説明文の一覧。
    captions = [c.value for c in at.sidebar.caption]
    assert f"ログイン中: {EMAIL}" in captions
    # 変数の内容: sidebar_buttons: サイドバーに表示された操作ボタン。
    sidebar_buttons = [b.label for b in at.sidebar.button]
    assert "ログアウト" in sidebar_buttons
    assert "データを再読み込み" in sidebar_buttons
    # 3. ログインフォームは消え、ダッシュボードのページ（概要）が描かれた（データ取得はモック）
    assert len(at.text_input) == 0
    load_all.assert_called()
    assert any(MSG_DATA_ERROR in e for e in _errors(at))
    # 4. 認証は1回だけ
    assert post.call_count == 1


def test_ログイン後はセッションにパスワードもトークンも残らない(fake_env, post, data_get):
    """ログイン後はセッションにパスワードもトークンも残らないことを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。

    Returns:
        なし。"""
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _submit(_new_app())
    # 1. アプリが置いたセッションのキーはメール・ユーザー ID・メール確認の有無・ログイン時刻・ユーザーを確かめた時刻だけ
    #    （ログイン成功後は失敗回数も消える）
    # app_keys: Streamlitフォーム管理用キーを除いた、アプリが保持するセッションキー。
    app_keys = {k for k in at.session_state.keys() if not k.startswith("FormSubmitter")}
    assert app_keys == {
        SESSION_EMAIL, SESSION_USER_ID, SESSION_EMAIL_CONFIRMED, SESSION_LOGIN_AT, SESSION_USER_CHECKED_AT,
    }
    assert at.session_state[SESSION_USER_ID] == USER_ID
    assert at.session_state[SESSION_EMAIL_CONFIRMED] is True
    # 2. アプリが置いた値にパスワード・トークンが含まれない
    # （Streamlit 内部のウィジェット状態にパスワードが残らないかは
    #   test_ログイン後に画面を最後まで描くとパスワード欄の値がセッションの内部状態に残らない で確かめる）
    # key: パスワードやトークンが含まれないか確認するセッションキー。
    for key in app_keys:
        # 変数の内容: value: テストケースとして渡す値。
        value = str(at.session_state[key])
        assert PASSWORD not in value, key
        assert "tok-SECRET" not in value, key
    # 画面に出ている文字列にもパスワード・トークンが出ない
    # shown: 画面に表示された説明・エラー・サイドバー文言を連結した検査対象。
    shown = " ".join(str(c.value) for c in at.caption) + " ".join(_errors(at)) + " ".join(
        str(c.value) for c in at.sidebar.caption
    )
    assert PASSWORD not in shown
    assert "tok-SECRET" not in shown


def test_入力したメールの前後の空白は除いて認証に送る(fake_env, post, data_get):
    """入力したメールの前後の空白は除いて認証に送ることを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。

    Returns:
        なし。"""
    # 1. 入力したメールの前後の空白は除いて認証に送ることを確認する。
    _submit(_new_app(), email="  admin@example.com  ")
    assert post.call_args.kwargs["json"]["email"] == EMAIL


def test_ログイン後に再描画しても認証を呼び直さない(fake_env, post, data_get):
    """ログイン後に再描画しても認証を呼び直さないことを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。

    Returns:
        なし。"""
    # 1. ログイン後に再描画しても認証を呼び直さないことを確認する。
    # at: ログイン送信後に再描画されたアプリ状態。
    at = _submit(_new_app())
    at.run()
    assert at.session_state[SESSION_EMAIL] == EMAIL
    assert post.call_count == 1


def test_ログイン前に失敗していても成功すれば失敗回数が消える(fake_env, post, data_get):
    """ログイン前に失敗していても成功すれば失敗回数が消えることを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。

    Returns:
        なし。"""
    # 1. ログイン前に失敗していても成功すれば失敗回数が消えることを確認する。
    # at: 初回描画直後のログイン画面状態。
    at = _new_app()
    post.return_value = _response(400)
    # 変数の内容: at: 操作を反映した Streamlit AppTest の画面状態。
    at = _submit(at)
    assert at.session_state[SESSION_FAIL_COUNT] == 1
    post.return_value = _response(200, {"user": USER})
    # 変数の内容: at: 操作を反映した Streamlit AppTest の画面状態。
    at = _submit(at)
    assert at.session_state[SESSION_EMAIL] == EMAIL
    assert SESSION_FAIL_COUNT not in at.session_state
    assert SESSION_LAST_FAIL not in at.session_state


# ---------------------------------------------------------------- ログイン失敗


def test_パスワードが違うとエラーが出て失敗回数が1増えフォームのまま(fake_env, post, data_get):
    """パスワードが違うとエラーが出て失敗回数が1増えフォームのままことを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。

    Returns:
        なし。"""
    # 1. パスワードが違うとエラーが出て失敗回数が1増えフォームのままことを確認する。
    # load_all: 本番データ取得を置き換えるモック。破棄値は未使用。
    load_all, _ = data_get
    post.return_value = _response(400, {"error": "invalid_grant"})
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _submit(_new_app())
    assert not at.exception
    assert MSG_BAD_CREDENTIALS in _errors(at)
    assert at.session_state[SESSION_FAIL_COUNT] == 1
    assert at.session_state[SESSION_LAST_FAIL] == pytest.approx(time.time(), abs=10)
    assert SESSION_EMAIL not in at.session_state
    assert _is_login_form(at)
    load_all.assert_not_called()


def test_失敗を続けると回数が1ずつ増える(fake_env, post, data_get):
    """失敗を続けると回数が1ずつ増えることを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。

    Returns:
        なし。"""
    # 1. 失敗を続けると回数が1ずつ増えることを確認する。
    post.return_value = _response(401)
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _new_app()
    # n: 連続ログイン失敗回数の期待値。
    for n in range(1, 4):
        # 変数の内容: at: 操作を反映した Streamlit AppTest の画面状態。
        at = _submit(at)
        assert at.session_state[SESSION_FAIL_COUNT] == n


@pytest.mark.parametrize("exc", [requests.Timeout("t"), requests.ConnectionError("c")], ids=["Timeout", "ConnectionError"])
def test_通信エラーは別のメッセージを出し失敗回数に数えない(fake_env, post, data_get, exc):
    """通信エラーは別のメッセージを出し失敗回数に数えないことを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。
        exc: 処理時に発生する例外。

    Returns:
        なし。"""
    # 1. 通信エラーは別のメッセージを出し失敗回数に数えないことを確認する。
    post.side_effect = exc
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _submit(_new_app())
    assert MSG_NETWORK_ERROR in _errors(at)
    assert MSG_BAD_CREDENTIALS not in _errors(at)
    assert SESSION_FAIL_COUNT not in at.session_state
    assert SESSION_EMAIL not in at.session_state


@pytest.mark.parametrize("email,password", [("", PASSWORD), ("   ", PASSWORD), (EMAIL, "")], ids=["メール空", "メール空白", "パスワード空"])
def test_未入力で送ると入力を促すエラーを出し認証を呼ばず失敗回数にも数えない(fake_env, post, data_get, email, password):
    """未入力で送ると入力を促すエラーを出し認証を呼ばず失敗回数にも数えないことを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。
        email: ログインに使うメールアドレス。
        password: ログインに使うパスワード。

    Returns:
        なし。"""
    # 1. 未入力で送ると入力を促すエラーを出し認証を呼ばず失敗回数にも数えないことを確認する。
    # at: 指定した入力値を送信した後の画面状態。
    at = _submit(_new_app(), email=email, password=password)
    assert "メールアドレスとパスワードを入力してください。" in _errors(at)
    post.assert_not_called()
    assert SESSION_FAIL_COUNT not in at.session_state


# ---------------------------------------------------------------- ロック


def test_5回続けて失敗すると6回目はロック表示になりrequests_postを呼ばない(fake_env, post, data_get):
    """5回続けて失敗すると6回目はロック表示になりrequests postを呼ばないことを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。

    Returns:
        なし。"""
    post.return_value = _response(400)
    # 変数の内容: at: 初回描画後、ロック状態を設定するログイン画面。
    at = _new_app()
    # 1. 5回失敗する（5回目まではふつうのエラー）
    for _ in range(5):
        # 変数の内容: at: 操作を反映した Streamlit AppTest の画面状態。
        at = _submit(at)
        assert MSG_BAD_CREDENTIALS in _errors(at)
    assert at.session_state[SESSION_FAIL_COUNT] == 5
    assert post.call_count == 5
    # 2. 6回目はロック。正しいパスワードでも Supabase に問い合わせない
    post.return_value = _response(200, {"user": USER})
    # 変数の内容: at: ロック中の6回目送信後の Streamlit AppTest 画面。
    at = _submit(at)
    assert MSG_LOCKED in _errors(at)
    assert post.call_count == 5
    assert SESSION_EMAIL not in at.session_state
    # 3. ロック中の試行は失敗回数に足さない
    assert at.session_state[SESSION_FAIL_COUNT] == 5


def test_4回失敗のあとはまだロックされず5回目も認証を呼ぶ(fake_env, post, data_get):
    """4回失敗のあとはまだロックされず5回目も認証を呼ぶことを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。

    Returns:
        なし。"""
    # 1. 4回失敗のあとはまだロックされず5回目も認証を呼ぶことを確認する。
    post.return_value = _response(400)
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _new_app()
    at.session_state[SESSION_FAIL_COUNT] = 4
    at.session_state[SESSION_LAST_FAIL] = time.time()
    # 変数の内容: at: 操作を反映した Streamlit AppTest の画面状態。
    # at: 1回目の失敗を反映した画面状態。
    at = _submit(at)
    assert MSG_BAD_CREDENTIALS in _errors(at)
    assert post.call_count == 1
    assert at.session_state[SESSION_FAIL_COUNT] == 5


def test_ロック時間が過ぎれば再びログインでき成功する(fake_env, post, data_get):
    """ロック時間が過ぎれば再びログインでき成功することを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。

    Returns:
        なし。"""
    # 1. ロック時間が過ぎれば再びログインでき成功することを確認する。
    at = _new_app()
    at.session_state[SESSION_FAIL_COUNT] = 5
    at.session_state[SESSION_LAST_FAIL] = time.time() - LOCK_SECONDS - 1
    # 変数の内容: at: ロック期間終了後にログイン成功した Streamlit AppTest 画面。
    at = _submit(at)
    assert MSG_LOCKED not in _errors(at)
    assert post.call_count == 1
    assert at.session_state[SESSION_EMAIL] == EMAIL


def test_ロック時間が過ぎた後の失敗は1回目から数え直し直後に再ロックしない(fake_env, post, data_get):
    """ロック時間が過ぎた後の失敗は1回目から数え直し直後に再ロックしないことを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。

    Returns:
        なし。"""
    post.return_value = _response(400)
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _new_app()
    at.session_state[SESSION_FAIL_COUNT] = 5
    at.session_state[SESSION_LAST_FAIL] = time.time() - LOCK_SECONDS - 1
    # 1. ロック明けの失敗は 1 回目として数える
    at = _submit(at)
    assert MSG_BAD_CREDENTIALS in _errors(at)
    assert at.session_state[SESSION_FAIL_COUNT] == 1
    # 2. 次の試行もロックされず認証を呼ぶ
    at = _submit(at)
    assert MSG_LOCKED not in _errors(at)
    assert post.call_count == 2
    assert at.session_state[SESSION_FAIL_COUNT] == 2


def test_ロック中に通信エラーが起きる状況でもロック表示が優先される(fake_env, post, data_get):
    """ロック中に通信エラーが起きる状況でもロック表示が優先されることを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。

    Returns:
        なし。"""
    # 1. ロック中に通信エラーが起きる状況でもロック表示が優先されることを確認する。
    post.side_effect = requests.ConnectionError("c")
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _new_app()
    at.session_state[SESSION_FAIL_COUNT] = 5
    at.session_state[SESSION_LAST_FAIL] = time.time()
    # 変数の内容: at: 操作を反映した Streamlit AppTest の画面状態。
    at = _submit(at)
    assert MSG_LOCKED in _errors(at)
    post.assert_not_called()


# ---------------------------------------------------------------- 許可リスト


def test_許可リストに無いアカウントは認証に成功しても拒否され失敗回数に数える(fake_env, monkeypatch, post, data_get):
    """許可リストに無いアカウントは認証に成功しても拒否され失敗回数に数えることを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        monkeypatch: 依存値を一時差し替えする pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。

    Returns:
        なし。"""
    # 1. 許可リストに無いアカウントは認証に成功しても拒否され失敗回数に数えることを確認する。
    # load_all: 本番データ取得を置き換えるモック。破棄値は未使用。
    load_all, _ = data_get
    monkeypatch.setenv("ANALYTICS_ALLOWED_EMAILS", "owner@example.com, staff@example.com")
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _submit(_new_app())
    assert MSG_NOT_ALLOWED in _errors(at)
    assert SESSION_EMAIL not in at.session_state
    assert at.session_state[SESSION_FAIL_COUNT] == 1
    assert _is_login_form(at)
    load_all.assert_not_called()


def test_許可リストにあるアカウントは大文字小文字が違ってもログインできる(fake_env, monkeypatch, post, data_get):
    """許可リストにあるアカウントは大文字小文字が違ってもログインできることを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        monkeypatch: 依存値を一時差し替えする pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。

    Returns:
        なし。"""
    # 1. 許可リストにあるアカウントは大文字小文字が違ってもログインできることを確認する。
    monkeypatch.setenv("ANALYTICS_ALLOWED_EMAILS", " ADMIN@example.com ,owner@example.com")
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _submit(_new_app())
    assert MSG_NOT_ALLOWED not in _errors(at)
    assert at.session_state[SESSION_EMAIL] == EMAIL


def test_許可リストの判定は入力ではなくSupabaseが返したメールで行う(fake_env, monkeypatch, post, data_get):
    # 入力は許可リストのメールでも、Supabase が返したのが別のメールなら拒否する
    """許可リストの判定は入力ではなくSupabaseが返したメールで行うことを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        monkeypatch: 依存値を一時差し替えする pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。

    Returns:
        なし。"""
    # 1. 許可リストの判定は入力ではなくSupabaseが返したメールで行うことを確認する。
    monkeypatch.setenv("ANALYTICS_ALLOWED_EMAILS", "owner@example.com")
    post.return_value = _response(200, {"user": {**USER, "email": "other@example.com"}})
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _submit(_new_app(), email="owner@example.com")
    assert MSG_NOT_ALLOWED in _errors(at)
    assert SESSION_EMAIL not in at.session_state


@pytest.mark.parametrize("allowed", [None, "", "  ", ","], ids=["未設定", "空文字", "空白だけ", "有効項目0件"])
def test_許可リストが空でadmin_usersにも無ければ拒否され全員許可にはならない(fake_env, monkeypatch, post, data_get, allowed):
    """許可リストが未設定・空でも全員許可にはせず、admin_users にも無ければ拒否されることを確認する（fail closed）。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        monkeypatch: 依存値を一時差し替えする pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。
        allowed: ANALYTICS_ALLOWED_EMAILS の値（None なら未設定）。

    Returns:
        なし。"""
    # load_all: 本番データ取得を置き換えるモック。破棄値は未使用。
    load_all, _ = data_get
    # 1. 許可リストを空にする（admin_users の検索は既定で登録なし）
    if allowed is None:
        monkeypatch.delenv("ANALYTICS_ALLOWED_EMAILS", raising=False)
    else:
        monkeypatch.setenv("ANALYTICS_ALLOWED_EMAILS", allowed)
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _submit(_new_app())
    # 2. 拒否され、失敗回数に数え、ダッシュボードは描かれない
    assert MSG_NOT_ALLOWED in _errors(at)
    assert SESSION_EMAIL not in at.session_state
    assert at.session_state[SESSION_FAIL_COUNT] == 1
    load_all.assert_not_called()


def test_admin_usersに登録があれば許可リストが空でもメール未確認でもログインできる(
    fake_env, monkeypatch, post, data_get, admin_lookup
):
    """admin_users にユーザー ID があれば、許可リストが空・メール未確認でもログインできることを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        monkeypatch: 依存値を一時差し替えする pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。
        admin_lookup: admin_users の検索のモック。

    Returns:
        なし。"""
    # 1. 許可リストを空にし、メール未確認の応答・admin_users は登録ありにする
    monkeypatch.delenv("ANALYTICS_ALLOWED_EMAILS", raising=False)
    post.return_value = _response(200, {"user": {"id": USER_ID, "email": EMAIL}})
    admin_lookup.return_value = True
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _submit(_new_app())
    # 2. ログインでき、admin_users はトークンのユーザー ID で引いている
    assert at.session_state[SESSION_EMAIL] == EMAIL
    assert at.session_state[SESSION_EMAIL_CONFIRMED] is False
    admin_lookup.assert_any_call(USER_ID)


def test_許可リストにあってもメール未確認なら拒否される(fake_env, post, data_get):
    """許可リストにあっても、応答の email_confirmed_at が無い（未確認）なら拒否されることを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。

    Returns:
        なし。"""
    # 1. email_confirmed_at が無い応答（許可リストは既定で EMAIL、admin_users は登録なし）
    post.return_value = _response(200, {"user": {"id": USER_ID, "email": EMAIL}})
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _submit(_new_app())
    assert MSG_NOT_ALLOWED in _errors(at)
    assert SESSION_EMAIL not in at.session_state


def test_admin_usersの障害時は許可リストに無ければ確認できない案内で失敗回数に数えない(
    fake_env, monkeypatch, post, data_get, admin_lookup
):
    """admin_users を調べられず許可リストでも通らないときは、確認できない案内を出して止め、失敗回数に数えないことを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        monkeypatch: 依存値を一時差し替えする pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。
        admin_lookup: admin_users の検索のモック。

    Returns:
        なし。"""
    # load_all: 本番データ取得を置き換えるモック。破棄値は未使用。
    load_all, _ = data_get
    # 1. 許可リストは別のメールだけ、admin_users は障害にする
    monkeypatch.setenv("ANALYTICS_ALLOWED_EMAILS", "owner@example.com")
    admin_lookup.side_effect = AdminLookupError()
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _submit(_new_app())
    # 2. 確認できない案内で止まり、ログインもダッシュボードの描画もしない
    assert MSG_CHECK_UNAVAILABLE in _errors(at)
    assert MSG_NOT_ALLOWED not in _errors(at)
    assert SESSION_EMAIL not in at.session_state
    assert SESSION_FAIL_COUNT not in at.session_state
    load_all.assert_not_called()


def test_admin_usersの障害時も許可リストで通る人はログインできる(fake_env, post, data_get, admin_lookup):
    """admin_users を調べられなくても、許可リストで通る人（確認済み）はログインできることを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。
        admin_lookup: admin_users の検索のモック。

    Returns:
        なし。"""
    # 1. admin_users は障害（許可リストは既定で EMAIL）
    admin_lookup.side_effect = AdminLookupError()
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _submit(_new_app())
    assert at.session_state[SESSION_EMAIL] == EMAIL
    assert MSG_CHECK_UNAVAILABLE not in _errors(at)


# ---------------------------------------------------------------- ログアウト


def test_ログアウトするとauth_emailが消えてログインフォームに戻る(fake_env, post, data_get):
    """ログアウトするとauth emailが消えてログインフォームに戻ることを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。

    Returns:
        なし。"""
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _submit(_new_app())
    assert at.session_state[SESSION_EMAIL] == EMAIL
    # 変数の内容: load_all: 本番データ取得を置き換えるモック関数。、_: このテストでは呼び出し回数を確認しない戻り値。
    load_all, _ = data_get
    # 変数の内容: calls_before: ログアウトや再実行の前に記録したデータ取得呼び出し回数。
    calls_before = load_all.call_count
    # 1. サイドバーのログアウトを押す
    # logout: AppTest上のサイドバーから見つけたログアウトボタン。
    logout = next(b for b in at.sidebar.button if b.label == "ログアウト")
    # 変数の内容: at: 操作を反映した Streamlit AppTest の画面状態。
    at = logout.click().run()
    assert not at.exception
    # 2. セッションからメール・ユーザー ID・メール確認の有無が消え、ログインフォームだけになる
    assert SESSION_EMAIL not in at.session_state
    assert SESSION_USER_ID not in at.session_state
    assert SESSION_EMAIL_CONFIRMED not in at.session_state
    assert _is_login_form(at)
    assert all(not c.value.startswith("ログイン中") for c in at.sidebar.caption)
    # 3. ログアウト後の描画ではデータを読み込まない
    assert load_all.call_count == calls_before
    # 4. 再ログインには認証をもう一度通す
    # at: ログアウト後に再ログインした画面状態。
    at = _submit(at)
    assert at.session_state[SESSION_EMAIL] == EMAIL
    assert post.call_count == 2


# ---------------------------------------------------------------- ログイン中の許可リストの確かめ直し


def test_ログイン後に許可リストからアドレスを外して再実行するとログアウトされフォームに戻る(fake_env, monkeypatch, post, data_get):
    """ログイン後に許可リストからアドレスを外して再実行するとログアウトされフォームに戻ることを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        monkeypatch: 依存値を一時差し替えする pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。

    Returns:
        なし。"""
    # 変数の内容: load_all: 本番データ取得を置き換えるモック関数。、get: 外部通信を防ぐ requests.get のモック。
    load_all, get = data_get
    # 1. 許可リストに入った状態でログインする
    monkeypatch.setenv("ANALYTICS_ALLOWED_EMAILS", f"{EMAIL},owner@example.com")
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _submit(_new_app())
    assert at.session_state[SESSION_EMAIL] == EMAIL
    # 変数の内容: calls_before: ログアウトや再実行の前に記録したデータ取得呼び出し回数。
    calls_before = load_all.call_count
    # 2. 許可リストからそのアドレスを外して描き直す
    monkeypatch.setenv("ANALYTICS_ALLOWED_EMAILS", "owner@example.com")
    at.run()
    assert not at.exception
    # 3. ログイン状態が消え、ログインフォームだけになる
    assert SESSION_EMAIL not in at.session_state
    assert _is_login_form(at)
    assert all(not c.value.startswith("ログイン中") for c in at.sidebar.caption)
    # 4. ダッシュボードのデータ取得は呼ばれず、認証も呼び直さない
    assert load_all.call_count == calls_before
    get.assert_not_called()
    assert post.call_count == 1


def test_ログイン後に許可リストを別のアドレスだけにして再実行してもダッシュボードは描かれない(fake_env, monkeypatch, post, data_get):
    # 許可リストに入った状態でログインし、あとから別のアドレスだけを許可するよう設定された場合
    """ログイン後に許可リストを別のアドレスだけにして再実行してもダッシュボードは描かれないことを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        monkeypatch: 依存値を一時差し替えする pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。

    Returns:
        なし。"""
    # 1. ログイン後に許可リストを別のアドレスだけにして再実行してもダッシュボードは描かれないことを確認する。
    # load_all: 本番データ取得を置き換えるモック。破棄値は未使用。
    load_all, _ = data_get
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _submit(_new_app())
    assert at.session_state[SESSION_EMAIL] == EMAIL
    # 変数の内容: calls_before: ログアウトや再実行の前に記録したデータ取得呼び出し回数。
    calls_before = load_all.call_count
    monkeypatch.setenv("ANALYTICS_ALLOWED_EMAILS", "owner@example.com")
    at.run()
    assert SESSION_EMAIL not in at.session_state
    assert _is_login_form(at)
    assert load_all.call_count == calls_before


def test_admin_usersに登録があれば許可リストが空でも再実行後もログイン状態が続き問い合わせはキャッシュ任せ(
    fake_env, monkeypatch, post, data_get, admin_lookup
):
    """admin_users に登録がある人は、許可リストが空でも描き直すたびに確かめ直され、ログイン状態が続くことを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        monkeypatch: 依存値を一時差し替えする pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。
        admin_lookup: admin_users の検索のモック。

    Returns:
        なし。"""
    # load_all: 本番データ取得を置き換えるモック。破棄値は未使用。
    load_all, _ = data_get
    # 1. 許可リストを空にし、admin_users は登録ありにしてログインする
    monkeypatch.delenv("ANALYTICS_ALLOWED_EMAILS", raising=False)
    admin_lookup.return_value = True
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _submit(_new_app())
    # 2. 2回描き直してもログインしたまま、ダッシュボードが描かれ続ける（毎回ユーザー ID で確かめ直す）
    for _ in range(2):
        # 変数の内容: calls_before: 再実行の前に記録したデータ取得・admin_users の確認の呼び出し回数。
        calls_before = load_all.call_count
        checks_before = admin_lookup.call_count
        at.run()
        assert not at.exception
        assert at.session_state[SESSION_EMAIL] == EMAIL
        assert f"ログイン中: {EMAIL}" in [c.value for c in at.sidebar.caption]
        assert len(at.text_input) == 0
        assert load_all.call_count > calls_before
        assert admin_lookup.call_count > checks_before
    admin_lookup.assert_called_with(USER_ID)
    assert post.call_count == 1


def test_ログイン後にadmin_usersから消されたら再実行でログアウトされる(fake_env, monkeypatch, post, data_get, admin_lookup):
    """admin_users 経由でログインした人が登録を消されたら、次の描画でログアウトされることを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        monkeypatch: 依存値を一時差し替えする pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。
        admin_lookup: admin_users の検索のモック。

    Returns:
        なし。"""
    # 1. 許可リストを空にし、admin_users は登録ありにしてログインする
    monkeypatch.delenv("ANALYTICS_ALLOWED_EMAILS", raising=False)
    admin_lookup.return_value = True
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _submit(_new_app())
    assert at.session_state[SESSION_EMAIL] == EMAIL
    # 2. 登録を消して描き直すと、ログアウトされてフォームに戻る
    admin_lookup.return_value = False
    at.run()
    assert SESSION_EMAIL not in at.session_state
    assert SESSION_USER_ID not in at.session_state
    assert _is_login_form(at)


def test_ログイン後にadmin_usersの障害が起きてもログアウトせず案内で止まり復旧すれば続く(
    fake_env, monkeypatch, post, data_get, admin_lookup
):
    """ログイン中に admin_users を調べられなくなったら、ダッシュボードは描かずに案内で止まり（ログアウトはしない）、
    復旧すればそのままログイン状態が続くことを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        monkeypatch: 依存値を一時差し替えする pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。
        admin_lookup: admin_users の検索のモック。

    Returns:
        なし。"""
    # load_all: 本番データ取得を置き換えるモック。破棄値は未使用。
    load_all, _ = data_get
    # 1. 許可リストを空にし、admin_users は登録ありにしてログインする
    monkeypatch.delenv("ANALYTICS_ALLOWED_EMAILS", raising=False)
    admin_lookup.return_value = True
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _submit(_new_app())
    # 2. 障害にして描き直すと、案内で止まり、データは読まない。ログイン状態は残る
    admin_lookup.side_effect = AdminLookupError()
    # 変数の内容: calls_before: 障害の前に記録したデータ取得の呼び出し回数。
    calls_before = load_all.call_count
    at.run()
    assert not at.exception
    assert MSG_CHECK_UNAVAILABLE in _errors(at)
    assert load_all.call_count == calls_before
    assert at.session_state[SESSION_EMAIL] == EMAIL
    assert len(at.text_input) == 0
    # 3. 復旧すれば、認証をやり直さずにダッシュボードが描かれる
    admin_lookup.side_effect = None
    at.run()
    assert MSG_CHECK_UNAVAILABLE not in _errors(at)
    assert load_all.call_count > calls_before
    assert post.call_count == 1


def test_許可リストに残っていれば大文字小文字が違っても再実行後もログイン状態が続く(fake_env, monkeypatch, post, data_get):
    """許可リストに残っていれば大文字小文字が違っても再実行後もログイン状態が続くことを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        monkeypatch: 依存値を一時差し替えする pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。

    Returns:
        なし。"""
    # 1. 許可リストに残っていれば大文字小文字が違っても再実行後もログイン状態が続くことを確認する。
    monkeypatch.setenv("ANALYTICS_ALLOWED_EMAILS", EMAIL)
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _submit(_new_app())
    monkeypatch.setenv("ANALYTICS_ALLOWED_EMAILS", f" {EMAIL.upper()} , owner@example.com")
    at.run()
    assert at.session_state[SESSION_EMAIL] == EMAIL
    assert len(at.text_input) == 0


# ---------------------------------------------------------------- 送信後の入力欄のクリア（clear_on_submit）


def test_送信後は入力欄が空に戻り同じパスワードは再送されない(fake_env, post, data_get):
    # clear_on_submit=True のため、失敗後に入力し直さず再送すると空のまま送られ、入力を促すエラーになる
    """送信後は入力欄が空に戻り同じパスワードは再送されないことを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。

    Returns:
        なし。"""
    # 1. 送信後は入力欄が空に戻り同じパスワードは再送されないことを確認する。
    post.return_value = _response(400)
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _submit(_new_app())
    assert MSG_BAD_CREDENTIALS in _errors(at)
    assert post.call_count == 1
    # 入力し直さずにもう一度ログインを押す
    # at: 入力し直さず再送信操作をした後の画面状態。
    at = at.button(key="FormSubmitter:login_form-ログイン").click().run()
    assert "メールアドレスとパスワードを入力してください。" in _errors(at)
    assert post.call_count == 1


def test_ログイン後に画面を最後まで描くとパスワード欄の値がセッションの内部状態に残らない(fake_env, monkeypatch, post, data_get):
    # 概要ページを最後まで描き終える軽い関数に差し替える（データ取得もしない）
    """ログイン後に画面を最後まで描くとパスワード欄の値がセッションの内部状態に残らないことを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        monkeypatch: 依存値を一時差し替えする pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。

    Returns:
        なし。"""
    # 1. ログイン後に画面を最後まで描くとパスワード欄の値がセッションの内部状態に残らないことを確認する。
    import views.overview

    monkeypatch.setattr(views.overview, "render", lambda: st.write("概要（テスト用）"))
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    # at: ログイン後に概要ページまで描画されたアプリ状態。
    at = _submit(_new_app())
    assert at.session_state[SESSION_EMAIL] == EMAIL
    assert "概要（テスト用）" in [m.value for m in at.markdown]
    # Streamlit 内部の状態（キーなしウィジェットの値も含む）にパスワードが残らない
    assert PASSWORD not in _internal_state_text(at)


def test_ログイン直後の描画がst_stopで終わってもパスワードは内部状態にもsession_stateにも残らない(fake_env, post, data_get):
    # 概要ページはデータを読み込めず st.stop() で終わる（data_get のモック）。
    # Streamlit はこのとき古いウィジェットを片付けないが、require_login がログイン済みの実行の最初に
    # パスワード欄の値（auth_password_input）を消すので残らない
    """ログイン直後の描画がst stopで終わってもパスワードは内部状態にもsession stateにも残らないことを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。

    Returns:
        なし。"""
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _submit(_new_app())
    assert at.session_state[SESSION_EMAIL] == EMAIL
    assert any(MSG_DATA_ERROR in e for e in _errors(at))  # st.stop() で終わったことの確認
    # 1. ログイン成功直後の実行（st.rerun 後の描画）の時点で、すでに残っていない
    assert PASSWORD not in _internal_state_text(at)
    assert SESSION_PASSWORD_INPUT not in at.session_state
    # 2. 次の実行のあとも、内部のウィジェット状態・session_state のどこにも無い
    at.run()
    assert any(MSG_DATA_ERROR in e for e in _errors(at))
    assert PASSWORD not in _internal_state_text(at)
    assert SESSION_PASSWORD_INPUT not in at.session_state
    # key: セッションに残る値をパスワードと照合するキー名。
    for key in at.session_state.keys():
        assert PASSWORD not in str(at.session_state[key]), key


def test_パスワード欄のキーはauth_password_input():
    """パスワード欄のキーはauth password inputことを確認する。

    Returns:
        なし。"""
    # 1. パスワード欄のキーはauth password inputことを確認する。
    assert SESSION_PASSWORD_INPUT == "auth_password_input"


# ---------------------------------------------------------------- 公開時の設定


def test_config_tomlでエラーの詳細を画面に出さない設定になっている():
    """config tomlでエラーの詳細を画面に出さない設定になっていることを確認する。

    Returns:
        なし。"""
    # 1. config tomlでエラーの詳細を画面に出さない設定になっていることを確認する。
    import tomllib

    # 変数の内容: config_path: 確認対象の Streamlit 設定ファイルのパス。
    config_path = Path(__file__).resolve().parents[1] / ".streamlit" / "config.toml"
    # 変数の内容: config: テスト対象の設定。
    config = tomllib.loads(config_path.read_text(encoding="utf-8"))
    assert config["client"]["showErrorDetails"] == "none"
    # XSRF 保護・CORS を無効にしていない（README の約束）
    assert config.get("server", {}).get("enableXsrfProtection", True) is True
    assert config.get("server", {}).get("enableCORS", True) is True


# ---------------------------------------------------------------- 認証サーバーの混雑・一時障害


def _warnings(at: AppTest) -> list[str]:
    """画面に出ている警告メッセージ（ログアウトさせた理由など）の一覧。

    Args:
        at: 描画済みの Streamlit AppTest。

    Returns:
        警告メッセージの文字列のリスト。"""
    # 1. st.warning の要素から文字列だけを取り出す
    return [w.value for w in at.warning]


@pytest.mark.parametrize("status", [429, 500, 503], ids=["429", "500", "503"])
def test_認証サーバーの混雑や障害は案内を出し失敗回数に数えない(fake_env, post, data_get, status):
    """Supabase Auth が 429・500・503 を返したら、資格情報エラーではなく混雑・一時障害の案内を出し、
    失敗回数に数えないことを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。
        status: 認証 API が返す HTTP ステータス。

    Returns:
        なし。"""
    # 1. 認証 API がエラーを返すようにして送信する
    post.return_value = _response(status, {"error_code": "over_request_rate_limit"} if status == 429 else None)
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _submit(_new_app())
    # 2. 混雑・一時障害の案内が出て、資格情報エラーにも失敗回数にもならない
    assert not at.exception
    assert MSG_AUTH_UNAVAILABLE in _errors(at)
    assert MSG_BAD_CREDENTIALS not in _errors(at)
    assert SESSION_FAIL_COUNT not in at.session_state
    assert SESSION_EMAIL not in at.session_state
    assert _is_login_form(at)


def test_認証サーバーの障害が5回以上続いても正しい認証情報ならロックされずにログインできる(fake_env, post, data_get):
    """429・503 が 6 回続いても失敗回数は増えず、復旧すれば正しい認証情報でロックされずにログインできることを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。

    Returns:
        なし。"""
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _new_app()
    # 1. 429 と 503 を交互に 6 回返す（ロックの上限 5 回を超える）
    # n: 送信の回数（0 から数える）。
    for n in range(6):
        post.return_value = _response(429 if n % 2 == 0 else 503)
        # 変数の内容: at: 送信後の画面状態。
        at = _submit(at)
        assert MSG_AUTH_UNAVAILABLE in _errors(at)
        assert MSG_LOCKED not in _errors(at)
    assert SESSION_FAIL_COUNT not in at.session_state
    assert post.call_count == 6
    # 2. 復旧すれば、正しい認証情報でそのままログインできる
    post.return_value = _response(200, {"access_token": "tok-SECRET", "user": USER})
    at = _submit(at)
    assert MSG_LOCKED not in _errors(at)
    assert at.session_state[SESSION_EMAIL] == EMAIL
    assert post.call_count == 7


def test_資格情報の誤りと障害が混ざっても数えるのは資格情報の誤りだけ(fake_env, post, data_get):
    """400（パスワードの誤り）と 500（障害）が混ざったとき、失敗回数は 400 の回数だけ増えることを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。

    Returns:
        なし。"""
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _new_app()
    # 1. 400 → 500 → 400 の順に返す
    # status, expected: 返すステータスと、そのあとの失敗回数の期待値。
    for status, expected in ((400, 1), (500, 1), (400, 2)):
        post.return_value = _response(status, {"error_code": "invalid_credentials"} if status == 400 else None)
        # 変数の内容: at: 送信後の画面状態。
        at = _submit(at)
        assert at.session_state[SESSION_FAIL_COUNT] == expected


# ---------------------------------------------------------------- ログインの有効期限


def test_ログインすると時刻が記録されログイン時刻からの期限内は再描画しても続く(fake_env, post, data_get):
    """ログインするとログイン時刻とユーザーを確かめた時刻が入り、期限内の再描画ではログイン状態が続くことを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。

    Returns:
        なし。"""
    # 1. ログインすると時刻が入る
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _submit(_new_app())
    assert at.session_state[SESSION_LOGIN_AT] == pytest.approx(time.time(), abs=10)
    assert at.session_state[SESSION_USER_CHECKED_AT] == at.session_state[SESSION_LOGIN_AT]
    # 2. 期限内（7 時間 59 分）なら再描画してもログイン状態が続く。ユーザーの確かめ直しは時期が来ていないので呼ばない
    # 変数の内容: get: requests.get のモック（ユーザーの確かめ直しが呼ばれていないことの確認に使う）。
    _, get = data_get
    at.session_state[SESSION_LOGIN_AT] = time.time() - SESSION_MAX_AGE + 60
    at.run()
    assert at.session_state[SESSION_EMAIL] == EMAIL
    assert not _is_login_form(at)
    get.assert_not_called()


def test_ログインから8時間たつと再描画でログアウトされ期限切れの案内が出る(fake_env, post, data_get):
    """ログインから SESSION_MAX_AGE（8 時間）たつと、再描画でログアウトしてログイン画面に戻り、期限切れの案内が出ることを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。

    Returns:
        なし。"""
    # load_all: 本番データ取得を置き換えるモック。
    load_all, _ = data_get
    # 1. ログインしてから、ログイン時刻を 8 時間前にする
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _submit(_new_app())
    at.session_state[SESSION_LOGIN_AT] = time.time() - SESSION_MAX_AGE - 1
    # 変数の内容: calls_before: 期限切れの前に記録したデータ取得の呼び出し回数。
    calls_before = load_all.call_count
    at.run()
    # 2. ログアウトされ、案内付きのログイン画面に戻る。データは読まない
    assert not at.exception
    assert SESSION_EMAIL not in at.session_state
    assert SESSION_LOGIN_AT not in at.session_state
    assert SESSION_USER_CHECKED_AT not in at.session_state
    assert MSG_SESSION_EXPIRED in _warnings(at)
    assert _is_login_form(at)
    assert load_all.call_count == calls_before
    # 3. もう一度ログインすれば入れる（認証を呼び直す）
    at = _submit(at)
    assert at.session_state[SESSION_EMAIL] == EMAIL
    assert post.call_count == 2


def test_ログイン時刻が無いセッションは期限切れとして扱う(fake_env, post, data_get):
    """ログイン時刻を持たないセッション（以前の版でログインしたものなど）は、期限切れとしてログアウトさせることを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。

    Returns:
        なし。"""
    # 1. ログイン時刻を消して再描画する
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _submit(_new_app())
    del at.session_state[SESSION_LOGIN_AT]
    at.run()
    # 2. ログアウトされる
    assert SESSION_EMAIL not in at.session_state
    assert MSG_SESSION_EXPIRED in _warnings(at)
    assert _is_login_form(at)


# ---------------------------------------------------------------- Supabase のユーザーの確かめ直し（許可リスト経由）


def _route_admin_user(get: MagicMock, result) -> None:
    """requests.get のモックを、Supabase Auth の管理用 API（/auth/v1/admin/users/）だけに答えるようにする。

    それ以外の URL（データ取得など）は今までどおり失敗させ、本番には届かないようにする。

    Args:
        get: data_get が差し替えた requests.get のモック
        result: 管理用 API の結果。例外ならそれを投げ、それ以外は応答として返す

    Returns:
        なし。"""

    def _fake_get(url, *args, **kwargs):
        """管理用 API だけに result で答える requests.get の代わり。

        Args:
            url: 呼ばれた URL。
            *args: そのほかの位置引数（使わない）。
            **kwargs: そのほかの名前付き引数（使わない）。

        Returns:
            管理用 API なら result の応答。"""
        # 1. 管理用 API 以外は失敗させる
        if "/auth/v1/admin/users/" not in url:
            raise RuntimeError("テスト用：通信しない")
        # 2. 例外なら投げ、応答ならそのまま返す
        if isinstance(result, BaseException):
            raise result
        return result

    # 3. requests.get のモックの動きを差し替える
    get.side_effect = _fake_get


def _login_and_make_recheck_due(post: MagicMock) -> AppTest:
    """ログインしてから、ユーザーを確かめた時刻を USER_RECHECK_INTERVAL 秒より前にして、次の描画で確かめ直す状態にする。

    Args:
        post: requests.post を差し替えた認証リクエストのモック（ログインに使う）

    Returns:
        確かめ直しの時期が来た、ログイン済みの AppTest
    """
    # 1. ログインする
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _submit(_new_app())
    assert at.session_state[SESSION_EMAIL] == EMAIL
    # 2. ユーザーを確かめた時刻を、間隔より 1 秒前にする
    at.session_state[SESSION_USER_CHECKED_AT] = time.time() - USER_RECHECK_INTERVAL - 1
    return at


def test_許可リスト経由で300秒たつとユーザーを確かめ直し変わっていなければ続く(fake_env, post, data_get):
    """許可リスト経由の人は 300 秒たつと管理用 API でユーザーを確かめ直し、変わっていなければログイン状態が続き、
    確かめた時刻が更新されることを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。

    Returns:
        なし。"""
    # get: requests.get のモック。
    _, get = data_get
    # 1. 管理用 API はログイン時と同じユーザーを返す
    _route_admin_user(get, _response(200, USER))
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _login_and_make_recheck_due(post)
    at.run()
    # 2. ログイン状態が続き、確かめた時刻が今になる。認証（パスワード）は呼び直さない
    assert at.session_state[SESSION_EMAIL] == EMAIL
    assert at.session_state[SESSION_USER_CHECKED_AT] == pytest.approx(time.time(), abs=10)
    assert not _is_login_form(at)
    assert post.call_count == 1
    # 変数の内容: admin_calls: 管理用 API への呼び出し。
    admin_calls = [c for c in get.call_args_list if "/auth/v1/admin/users/" in c.args[0]]
    assert len(admin_calls) == 1
    assert admin_calls[0].args[0].endswith(f"/auth/v1/admin/users/{USER_ID}")
    # 3. 間隔内の再描画ではもう呼ばない
    at.run()
    assert len([c for c in get.call_args_list if "/auth/v1/admin/users/" in c.args[0]]) == 1


@pytest.mark.parametrize(
    "response",
    [
        _response(404, {"code": 404, "error_code": "user_not_found", "msg": "User not found"}),
        _response(200, {**USER, "email": "changed@example.com"}),
        _response(200, {**USER, "email_confirmed_at": None}),
    ],
    ids=["ユーザー削除", "メール変更", "未確認に戻った"],
)
def test_ログイン後にユーザー削除やメール変更があると再描画でログアウトされる(fake_env, post, data_get, response):
    """ログイン後に Supabase のユーザーが削除された・メールが変わった・未確認になったら、許可リストに元のメールが
    残っていても、確かめ直しの再描画でログアウトしてログイン画面に戻り、案内が出ることを確認する。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。
        response: 管理用 API の応答。

    Returns:
        なし。"""
    # load_all, get: データ取得と requests.get のモック。
    load_all, get = data_get
    _route_admin_user(get, response)
    # 1. ログインし、確かめ直しの時期にしてから描き直す
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _login_and_make_recheck_due(post)
    # 変数の内容: calls_before: 確かめ直しの前に記録したデータ取得の呼び出し回数。
    calls_before = load_all.call_count
    at.run()
    # 2. ログアウトされ、案内付きのログイン画面に戻る。データは読まない
    assert not at.exception
    assert SESSION_EMAIL not in at.session_state
    assert SESSION_USER_ID not in at.session_state
    assert MSG_ACCOUNT_CHANGED in _warnings(at)
    assert _is_login_form(at)
    assert load_all.call_count == calls_before


@pytest.mark.parametrize(
    "result",
    [requests.ConnectionError("down"), requests.Timeout("t"), _response(503)],
    ids=["接続エラー", "タイムアウト", "503"],
)
def test_ユーザーの確かめ直しの障害ではログアウトせず案内で止まり復旧すれば続く(fake_env, post, data_get, result):
    """管理用 API を呼べない（通信エラー・503）ときは、ログアウトせずに「確認できませんでした」の案内で止め、
    データは読まず、復旧すればそのままログイン状態が続くことを確認する（admin_users の障害時と同じ扱い）。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。
        result: 管理用 API の障害（例外または応答）。

    Returns:
        なし。"""
    # load_all, get: データ取得と requests.get のモック。
    load_all, get = data_get
    _route_admin_user(get, result)
    # 1. ログインし、確かめ直しの時期にしてから描き直す
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _login_and_make_recheck_due(post)
    # 変数の内容: checked_before: 障害の前の、ユーザーを確かめた時刻。
    checked_before = at.session_state[SESSION_USER_CHECKED_AT]
    # 変数の内容: calls_before: 障害の前に記録したデータ取得の呼び出し回数。
    calls_before = load_all.call_count
    at.run()
    # 2. 案内で止まり、ログアウトしない。確かめた時刻は更新しない
    assert not at.exception
    assert MSG_CHECK_UNAVAILABLE in _errors(at)
    assert at.session_state[SESSION_EMAIL] == EMAIL
    assert at.session_state[SESSION_USER_CHECKED_AT] == checked_before
    assert load_all.call_count == calls_before
    assert len(at.text_input) == 0
    # 3. 復旧すれば続く
    _route_admin_user(get, _response(200, USER))
    at.run()
    assert MSG_CHECK_UNAVAILABLE not in _errors(at)
    assert at.session_state[SESSION_EMAIL] == EMAIL
    assert load_all.call_count > calls_before
    assert post.call_count == 1


def test_admin_users経由の人はユーザーの確かめ直しを行わない(fake_env, monkeypatch, post, data_get, admin_lookup):
    """許可リストではなく admin_users で入っている人には、管理用 API の確かめ直しをしないことを確認する
    （admin_users の結果は ADMIN_CHECK_TTL のキャッシュで確かめ直している）。

    Args:
        fake_env: 架空の Supabase 接続情報を設定する pytest フィクスチャ。
        monkeypatch: 依存値を一時差し替えする pytest フィクスチャ。
        post: requests.post を差し替えた認証リクエストのモック。
        data_get: load_all と requests.get を遮断する pytest フィクスチャ。
        admin_lookup: admin_users の検索のモック。

    Returns:
        なし。"""
    # get: requests.get のモック。
    _, get = data_get
    _route_admin_user(get, AssertionError("管理用 API は呼ばれないはず"))
    # 1. 許可リストを空にし、admin_users は登録ありにしてログインする
    monkeypatch.delenv("ANALYTICS_ALLOWED_EMAILS", raising=False)
    admin_lookup.return_value = True
    # 変数の内容: at: Streamlit AppTest の現在の画面状態。
    at = _login_and_make_recheck_due(post)
    at.run()
    # 2. ログイン状態が続き、管理用 API は呼ばない
    assert at.session_state[SESSION_EMAIL] == EMAIL
    assert not [c for c in get.call_args_list if "/auth/v1/admin/users/" in c.args[0]]
