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


def test_本人の認証IDだけでポイントを取得する():
    app.dependency_overrides[require_confirmed_member] = lambda: {'id': UID_A}
    db = MagicMock()
    query = db.table.return_value.select.return_value.eq.return_value.limit.return_value.execute
    query.return_value.data = [{'member_id': UID_A, 'balance': 123, 'expires_at': '2028-01-01T00:00:00Z'}]
    with patch.object(members, 'admin_supabase', db):
        response = TestClient(app).get('/api/members/me/points')
    assert response.status_code == 200
    assert response.json() == {'balance': 123, 'expires_at': '2028-01-01T00:00:00Z'}
    db.table.return_value.select.return_value.eq.assert_called_once_with('member_id', UID_A)


def test_記録がなければ残高0を返す():
    app.dependency_overrides[require_confirmed_member] = lambda: {'id': UID_A}
    db = MagicMock()
    db.table.return_value.select.return_value.eq.return_value.limit.return_value.execute.return_value.data = []
    with patch.object(members, 'admin_supabase', db):
        response = TestClient(app).get('/api/members/me/points')
    assert response.status_code == 200 and response.json() == {'balance': 0, 'expires_at': None}


@pytest.mark.parametrize('rows', [[{'member_id': UID_B, 'balance': 3, 'expires_at': '2028-01-01T00:00:00Z'}], [{'member_id': UID_A, 'balance': -1, 'expires_at': None}], [{'member_id': UID_A, 'balance': 1, 'expires_at': None}]])
def test_別会員や不正な残高は0とせず503になる(rows):
    app.dependency_overrides[require_confirmed_member] = lambda: {'id': UID_A}
    db = MagicMock()
    db.table.return_value.select.return_value.eq.return_value.limit.return_value.execute.return_value.data = rows
    with patch.object(members, 'admin_supabase', db):
        response = TestClient(app).get('/api/members/me/points')
    assert response.status_code == 503


def test_DB障害は0を返さず503になる():
    app.dependency_overrides[require_confirmed_member] = lambda: {'id': UID_A}
    db = MagicMock()
    db.table.return_value.select.return_value.eq.return_value.limit.return_value.execute.side_effect = RuntimeError('db error')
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
    db = MagicMock()
    db.table.return_value.select.return_value.eq.return_value.limit.return_value.execute.return_value.data = [{'member_id': UID_A, 'balance': balance, 'expires_at': '2020-01-01T00:00:00Z'}]
    with patch.object(members, 'admin_supabase', db):
        response = TestClient(app).get('/api/members/me/points')
    assert response.status_code == expected
    if expected == 200:
        assert response.json()['balance'] == balance


def test_会員未認証なら本人ポイントを読めない():
    db = MagicMock()
    with patch.object(members, 'admin_supabase', db):
        response = TestClient(app).get('/api/members/me/points')
    assert response.status_code == 401
    db.table.assert_not_called()
