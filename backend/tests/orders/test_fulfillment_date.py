"""管理者による配達日・引渡日の API。DB・認証はモックする。"""
from unittest.mock import MagicMock, patch
import pytest
from fastapi.testclient import TestClient
from app.main import app
from app.auth import require_auth
from app.routes import orders

ORDER = '11111111-1111-4111-8111-111111111111'
ACTOR = '22222222-2222-4222-8222-222222222222'
OP = '33333333-3333-4333-8333-333333333333'
BODY = {'date': '2020-01-02', 'expected_revision': 0, 'operation_id': OP, 'reason': '配送会社で確認'}
RESULT = {'date': '2020-01-02', 'revision': 1, 'recorded_at': '2020-01-03T00:00:00Z', 'recorded_by': ACTOR, 'reason': '配送会社で確認'}

@pytest.fixture(autouse=True)
def cleanup():
    app.dependency_overrides.clear()
    yield
    app.dependency_overrides.clear()

@pytest.fixture
def admin():
    app.dependency_overrides[require_auth] = lambda: {'id': ACTOR}


def test_未認証では閲覧も記録もできない():
    client = TestClient(app)
    assert client.get(f'/api/orders/{ORDER}/fulfillment-date').status_code == 401
    assert client.put(f'/api/orders/{ORDER}/fulfillment-date', json=BODY).status_code == 401


def test_記録は認証した管理者と版と操作IDをDBへ渡す(admin):
    db = MagicMock()
    db.rpc.return_value.execute.return_value.data = RESULT
    with patch.object(orders, 'admin_supabase', db):
        response = TestClient(app).put(f'/api/orders/{ORDER}/fulfillment-date', json=BODY)
    assert response.status_code == 200 and response.json() == RESULT
    db.rpc.assert_called_once_with('record_order_fulfillment_date', {'p_order_id': ORDER, 'p_date': '2020-01-02', 'p_expected_revision': 0, 'p_operation_id': OP, 'p_actor_id': ACTOR, 'p_reason': BODY['reason']})


@pytest.mark.parametrize('body', [{**BODY, 'date': '2020-2-01'}, {**BODY, 'date': '2020-02-30'}, {**BODY, 'expected_revision': True}, {**BODY, 'expected_revision': -1}, {**BODY, 'operation_id': 'bad'}, {**BODY, 'reason': 'a'*501}])
def test_不正な入力は記録前に拒否する(admin, body):
    db = MagicMock()
    with patch.object(orders, 'admin_supabase', db):
        response = TestClient(app).put(f'/api/orders/{ORDER}/fulfillment-date', json=body)
    assert response.status_code == 422
    db.rpc.assert_not_called()


@pytest.mark.parametrize('code,status', [('22023', 400), ('P0002', 404), ('P0001', 409), ('23505', 409), ('40001', 409), ('XX000', 503)])
def test_DBの未来日や注文状態や競合や障害を区別する(admin, code, status):
    error = RuntimeError('db error'); error.code = code
    db = MagicMock(); db.rpc.return_value.execute.side_effect = error
    with patch.object(orders, 'admin_supabase', db):
        response = TestClient(app).put(f'/api/orders/{ORDER}/fulfillment-date', json=BODY)
    assert response.status_code == status


def test_履歴を新しい版から返し現在値に先頭を使う(admin):
    db = MagicMock()
    row = {'fulfillment_date': '2020-01-02', 'revision': 2, 'recorded_at': '2020-01-03T00:00:00Z', 'recorded_by': ACTOR, 'reason': '訂正'}
    db.table.return_value.select.return_value.eq.return_value.order.return_value.limit.return_value.execute.return_value.data = [row]
    with patch.object(orders, 'admin_supabase', db), patch.object(orders, 'fetch_one_or_404', return_value={'id': ORDER}):
        response = TestClient(app).get(f'/api/orders/{ORDER}/fulfillment-date')
    assert response.status_code == 200
    assert response.json()['current'] == {'date': row['fulfillment_date'], **{k: row[k] for k in ('revision', 'recorded_at', 'recorded_by', 'reason')}}
    assert response.json()['history'] == [response.json()['current']]


def test_履歴のDB障害は503になる(admin):
    db = MagicMock()
    db.table.return_value.select.return_value.eq.return_value.order.return_value.limit.return_value.execute.side_effect = RuntimeError('db error')
    with patch.object(orders, 'admin_supabase', db), patch.object(orders, 'fetch_one_or_404', return_value={'id': ORDER}):
        response = TestClient(app).get(f'/api/orders/{ORDER}/fulfillment-date')
    assert response.status_code == 503


def test_履歴取得中に新しい版が追加されても当初の履歴を重複なく取得する(admin):
    db = MagicMock()
    query = db.table.return_value.select.return_value.eq.return_value
    def row(revision):
        return {'fulfillment_date': '2020-01-02', 'revision': revision, 'recorded_at': '2020-01-03T00:00:00Z', 'recorded_by': ACTOR, 'reason': None}
    # 1ページ目の読み出し直後に revision=502 が追加された状況。次のページは 2 未満のみ。
    query.order.return_value.limit.return_value.execute.return_value.data = [row(n) for n in range(501, 1, -1)]
    query.lt.return_value.order.return_value.limit.return_value.execute.return_value.data = [row(1)]
    with patch.object(orders, 'admin_supabase', db), patch.object(orders, 'fetch_one_or_404', return_value={'id': ORDER}):
        response = TestClient(app).get(f'/api/orders/{ORDER}/fulfillment-date')
    assert response.status_code == 200
    assert [item['revision'] for item in response.json()['history']] == list(range(501, 0, -1))
    assert response.json()['current']['revision'] == 501
    query.lt.assert_called_once_with('revision', 2)
