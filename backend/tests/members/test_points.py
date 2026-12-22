"""ポイント準備中の残高取得と認証境界。DB はモックし外部接続しない。"""
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient
from app.auth import require_admin, require_confirmed_member
from app.main import app
from app.routes import members
from tests.members._fakes import UID_A, UID_B, auth_db, auth_sb, member_auth


@pytest.fixture(autouse=True)
def clear_overrides():
    app.dependency_overrides.clear()
    yield
    app.dependency_overrides.clear()


def _points_db(balance_rows) -> MagicMock:
    """ポイント残高（RPC の point_get_balance）と設定（point_settings 表）を返す DB モックを作る。

    2026-12-23 のポイント機能（段階 2-2）で、残高の取得は表の直接読みから point_get_balance の RPC に変わり、
    応答にスイッチ（enabled）が加わった。それに合わせてモックの形を変えている（意図は変えない）。

    Args:
        balance_rows: point_get_balance の戻り値（行の一覧）

    Returns:
        モック（rpc は残高、table('point_settings') は ON・1% の設定を返す）
    """
    db = MagicMock()
    db.rpc.return_value.execute.return_value.data = balance_rows
    settings = MagicMock()
    settings.select.return_value.eq.return_value.limit.return_value.execute.return_value.data = [
        {'enabled': True, 'rate_bp': 100, 'updated_at': None, 'updated_by': None}]
    db.table.side_effect = lambda name: settings if name == 'point_settings' else MagicMock()
    return db


def test_本人の認証IDだけでポイントを取得する():
    app.dependency_overrides[require_confirmed_member] = lambda: {'id': UID_A}
    db = _points_db([{'balance': 123, 'expires_at': '2028-01-01T00:00:00Z', 'last_purchase_at': None, 'expired': False}])
    with patch.object(members, 'admin_supabase', db):
        response = TestClient(app).get('/api/members/me/points')
    assert response.status_code == 200
    # 新仕様: 応答にポイント機能のスイッチ（enabled）が加わった
    assert response.json() == {'balance': 123, 'expires_at': '2028-01-01T00:00:00Z', 'enabled': True}
    # 本人の ID だけで読む（RPC の引数に本人の認証 ID を渡す）
    db.rpc.assert_called_once_with('point_get_balance', {'p_member_id': UID_A})


def test_記録がなければ残高0を返す():
    app.dependency_overrides[require_confirmed_member] = lambda: {'id': UID_A}
    db = _points_db([])
    with patch.object(members, 'admin_supabase', db):
        response = TestClient(app).get('/api/members/me/points')
    assert response.status_code == 200 and response.json() == {'balance': 0, 'expires_at': None, 'enabled': True}


@pytest.mark.parametrize('rows', [
    [{'balance': 3, 'expires_at': '2028-01-01T00:00:00Z', 'last_purchase_at': None, 'expired': 'no'}],  # 期限切れの値が真偽値でない
    [{'balance': 1, 'expires_at': None, 'last_purchase_at': None, 'expired': False}],  # 正の残高なのに有効期限がない
    [{'balance': 'x', 'expires_at': None, 'last_purchase_at': None, 'expired': False}],  # 残高が整数でない
    [{'balance': 1, 'expires_at': '2028-01-01T00:00:00Z', 'last_purchase_at': None, 'expired': False}] * 2,  # 行が 2 つ以上
])
def test_不正な残高は0とせず503になる(rows):
    """新仕様（RPC の point_get_balance）では、応答の形・値が不正なら 0 と取り違えず 503 にする。
    旧テストの「別会員の行」は、関数が本人の ID だけで読むため成り立たなくなり、不正な応答の例に置き換えた。"""
    app.dependency_overrides[require_confirmed_member] = lambda: {'id': UID_A}
    db = _points_db(rows)
    with patch.object(members, 'admin_supabase', db):
        response = TestClient(app).get('/api/members/me/points')
    assert response.status_code == 503


def test_DB障害は0を返さず503になる():
    app.dependency_overrides[require_confirmed_member] = lambda: {'id': UID_A}
    db = _points_db([])
    db.rpc.return_value.execute.side_effect = RuntimeError('db error')
    with patch.object(members, 'admin_supabase', db):
        response = TestClient(app).get('/api/members/me/points')
    assert response.status_code == 503


def test_管理者以外は他会員のポイントを取得できない():
    db = MagicMock()
    with patch.object(members, 'admin_supabase', db), member_auth(auth_sb(), auth_db(member_rows=[])):
        client = TestClient(app)
        assert client.get(f'/api/admin/members/{UID_B}/points').status_code == 401
        assert client.get(f'/api/admin/members/{UID_B}/points', headers={'Authorization': 'Bearer member-token'}).status_code == 403
    db.table.assert_not_called()


def test_管理者は選択した有効会員のポイントを取得できる():
    app.dependency_overrides[require_admin] = lambda: {'id': 'admin'}
    with patch.object(members, '_load_profile_row', return_value={'user_id': UID_B, 'withdrawn_at': None}), patch.object(members, '_point_balance', return_value={'balance': 42, 'expires_at': None}) as points:
        response = TestClient(app).get(f'/api/admin/members/{UID_B}/points')
    assert response.status_code == 200 and response.json()['balance'] == 42
    points.assert_called_once_with(UID_B)


def test_存在しない会員は残高0でなく404になる():
    app.dependency_overrides[require_admin] = lambda: {'id': 'admin'}
    with patch.object(members, '_load_profile_row', return_value=None), patch.object(members, '_point_balance') as points:
        response = TestClient(app).get(f'/api/admin/members/{UID_B}/points')
    assert response.status_code == 404
    points.assert_not_called()


@pytest.mark.parametrize('balance,expected', [(9007199254740991, 200), (9007199254740992, 503)])
def test_安全な整数上限まで許し上限超過は503にする(balance, expected):
    app.dependency_overrides[require_confirmed_member] = lambda: {'id': UID_A}
    db = _points_db([{'balance': balance, 'expires_at': '2020-01-01T00:00:00Z', 'last_purchase_at': None, 'expired': False}])
    with patch.object(members, 'admin_supabase', db):
        response = TestClient(app).get('/api/members/me/points')
    assert response.status_code == expected
    if expected == 200:
        assert response.json()['balance'] == balance
