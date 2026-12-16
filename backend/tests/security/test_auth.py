"""
auth.py の require_auth（= require_admin）関数のテスト。

実際の認証フローを保護されたエンドポイントへのリクエストを通してテストする。
- app.auth.supabase をパッチして Supabase への接続を防ぐ
- conftest.py がモジュールレベルで supabase をモック済みのため、
  本番 DB への接続は発生しない
"""
import pytest
from unittest.mock import MagicMock, patch
from fastapi.testclient import TestClient

from app.main import app
from app.auth import require_auth
from tests._helpers import invalid_token_error


# 認証が必要なエンドポイント（GET /api/events/finances）をテストに使う
PROTECTED_URL = '/api/events/finances'


def _make_auth_supabase_mock(user_obj=None, raise_exc: Exception = None) -> MagicMock:
    """app.auth.supabase のモックを作成して返す。

    Args:
        user_obj: supabase.auth.get_user が返すユーザーオブジェクト（None なら認証失敗）
        raise_exc: get_user が投げる例外（指定した場合は user_obj を無視）

    Returns:
        supabase モック
    """
    # 1. app.auth.supabase のモックを作成して返す。
    # 変数の内容: mock_auth_sb: 認証用 Supabase クライアントのモック。
    mock_auth_sb = MagicMock()
    if raise_exc is not None:
        # 変数の内容: mock_auth_sb.auth.get_user.side_effect: モック呼び出し時に返す例外または副作用。
        mock_auth_sb.auth.get_user.side_effect = raise_exc
    else:
        # 変数の内容: result: Supabase get_user が返す認証ユーザー応答のモック。
        result = MagicMock()
        # 変数の内容: mock_auth_sb.auth.get_user.return_value: モック呼び出しの返却値、result.user: 認証 API のユーザー応答。
        result.user = user_obj
        mock_auth_sb.auth.get_user.return_value = result
    return mock_auth_sb


def _make_admin_users_mock(user_id: str) -> MagicMock:
    """app.auth.admin_supabase のモックを作る。admin_users の検索で user_id の 1 行を返す（管理者として登録済み）。

    Args:
        user_id: admin_users に登録されているユーザー ID

    Returns:
        admin_supabase モック
    """
    # 1. table().select().eq().limit().execute().data が登録済みの 1 行になるようにする。
    mock_db = MagicMock()
    mock_db.table.return_value.select.return_value.eq.return_value.limit.return_value.execute.return_value.data = [{'user_id': user_id}]
    return mock_db


class TestRequireAuth:
    """require_auth 依存関数のテスト。"""

    def setup_method(self):
        """テストごとに dependency_overrides をクリアして実際の require_auth を使う。

        Returns:
            なし。
        """
        # 1. テストごとに dependency_overrides をクリアして実際の require_auth を使う。
        app.dependency_overrides.clear()

    def teardown_method(self):
        """テスト後に dependency_overrides をリセットする。

        Returns:
            なし。
        """
        # 1. テスト後に dependency_overrides をリセットする。
        app.dependency_overrides.clear()

    def test_Authorizationヘッダーなし_401(self):
        """Authorization ヘッダーを送らない場合は 401 が返る。

        Returns:
            なし。
        """
        # 変数の内容: client: テスト対象の API クライアント、resp: API から返されたレスポンス。
        # 1. Authorization ヘッダーを送らない場合は 401 が返る。
        client = TestClient(app)
        resp = client.get(PROTECTED_URL)
        assert resp.status_code == 401

    def test_Bearerプレフィックスなし_401(self):
        """Authorization ヘッダーが 'Bearer ' で始まらない場合は 401 が返る。

        Returns:
            なし。
        """
        # 変数の内容: client: テスト対象の API クライアント、resp: API から返されたレスポンス。
        # 1. Authorization ヘッダーが 'Bearer ' で始まらない場合は 401 が返る。
        client = TestClient(app)
        resp = client.get(PROTECTED_URL, headers={'Authorization': 'Token abc123'})
        assert resp.status_code == 401

    @pytest.mark.parametrize('header', ['Bearer ', 'Bearer    ', 'Bearer \t'])
    def test_Bearerプレフィックスのみ_空トークン_401でSupabaseを呼ばない(self, header):
        """'Bearer ' だけ・空白だけでトークンが空の場合は、Supabase を呼ばずに 401 が返る。

        Args:
            header: Authorization ヘッダーの値（トークン部分が空・空白だけ）

        Returns:
            なし。
        """
        # 変数の内容: mock_auth_sb: 認証用 Supabase クライアントのモック（呼ばれないことを確かめる）。
        # 1. トークン部分が空のヘッダーで保護された API を呼ぶ。
        mock_auth_sb = _make_auth_supabase_mock(user_obj=MagicMock(id='u1', email='a@example.com'))

        with patch('app.auth.supabase', mock_auth_sb):
            # 変数の内容: client: テスト対象の API クライアント、resp: API から返されたレスポンス。
            client = TestClient(app)
            resp = client.get(PROTECTED_URL, headers={'Authorization': header})

        # 2. 401 で、get_user は呼ばれていないこと。
        assert resp.status_code == 401
        mock_auth_sb.auth.get_user.assert_not_called()

    def test_無効なトークン_Supabaseがユーザーなし_401(self):
        """Supabase が user=None を返す場合は 401 が返る。

        Returns:
            なし。
        """
        # 変数の内容: mock_auth_sb: 認証用 Supabase クライアントのモック。
        # 1. Supabase が user=None を返す場合は 401 が返る。
        mock_auth_sb = _make_auth_supabase_mock(user_obj=None)

        with patch('app.auth.supabase', mock_auth_sb):
            # 変数の内容: client: テスト対象の API クライアント、resp: API から返されたレスポンス。
            client = TestClient(app)
            resp = client.get(PROTECTED_URL, headers={'Authorization': 'Bearer invalid-token'})

        assert resp.status_code == 401

    def test_無効なトークン_Supabaseが例外_401(self):
        """Supabase の get_user が「トークンが無効」の例外（AuthApiError の 401）を投げる場合は 401 が返る。

        Returns:
            なし。
        """
        # 変数の内容: mock_auth_sb: 認証用 Supabase クライアントのモック。
        # 1. Supabase の get_user が無効なトークンの例外を投げる場合は 401 が返る。
        mock_auth_sb = _make_auth_supabase_mock(raise_exc=invalid_token_error())

        with patch('app.auth.supabase', mock_auth_sb):
            # 変数の内容: client: テスト対象の API クライアント、resp: API から返されたレスポンス。
            client = TestClient(app)
            resp = client.get(PROTECTED_URL, headers={'Authorization': 'Bearer bad-token'})

        assert resp.status_code == 401

    def test_有効なトークン_認証成功(self):
        """Supabase がユーザーオブジェクトを返す有効なトークンで認証が通る。

        Returns:
            なし。
        """
        # 有効なユーザーオブジェクトを返すモック
        # 1. Supabase がユーザーオブジェクトを返す有効なトークンで認証が通る。
        user = MagicMock()
        # 変数の内容: user.id: 対象レコード ID。
        user.id = 'user-123'
        # 変数の内容: mock_auth_sb: 認証用 Supabase クライアントのテストモック。
        mock_auth_sb = _make_auth_supabase_mock(user_obj=user)

        # admin_supabase のモック（finances 取得に必要）
        mock_admin_sb = MagicMock()
        # 変数の内容: mock_admin_sb.table.return_value.select.return_value.execute.return_value.data: モックのクエリ応答に含めるデータ。
        mock_admin_sb.table.return_value.select.return_value.execute.return_value.data = []

        # admin_users に登録済みの管理者として扱う（会員と管理者を分けたため、トークンが有効なだけでは通らない）
        with patch('app.auth.supabase', mock_auth_sb), \
             patch('app.auth.admin_supabase', _make_admin_users_mock('user-123')), \
             patch('app.routes.events.admin_supabase', mock_admin_sb):
            # 変数の内容: client: テスト対象の API クライアント、resp: API から返されたレスポンス。
            client = TestClient(app)
            resp = client.get(PROTECTED_URL, headers={'Authorization': 'Bearer valid-token'})

        # 認証が通って 200 が返ること（finances は空リスト）
        assert resp.status_code == 200

    def test_有効なトークン_get_userが呼ばれる(self):
        """有効なトークンで require_auth が Supabase の get_user を正しく呼ぶ。

        Returns:
            なし。
        """
        # 変数の内容: mock_admin_sb: 管理用 Supabase クライアントのモック、mock_auth_sb: 認証用 Supabase クライアントのモック、user: 認証済みユーザーのモック。
        # 1. 有効なトークンで require_auth が Supabase の get_user を正しく呼ぶ。
        user = MagicMock()
        # 変数の内容: user.id: 対象レコード ID。
        user.id = 'user-456'
        mock_auth_sb = _make_auth_supabase_mock(user_obj=user)

        mock_admin_sb = MagicMock()
        # 変数の内容: mock_admin_sb.table.return_value.select.return_value.execute.return_value.data: モックのクエリ応答に含めるデータ。
        mock_admin_sb.table.return_value.select.return_value.execute.return_value.data = []

        # admin_users に登録済みの管理者として扱う（会員と管理者を分けたため、トークンが有効なだけでは通らない）
        with patch('app.auth.supabase', mock_auth_sb), \
             patch('app.auth.admin_supabase', _make_admin_users_mock('user-456')), \
             patch('app.routes.events.admin_supabase', mock_admin_sb):
            # 変数の内容: client: テスト対象の API クライアント、resp: API から返されたレスポンス。
            client = TestClient(app)
            resp = client.get(PROTECTED_URL, headers={'Authorization': 'Bearer my-token'})

        # get_user が 'my-token' で呼ばれていること
        mock_auth_sb.auth.get_user.assert_called_once_with('my-token')
        assert resp.status_code == 200
