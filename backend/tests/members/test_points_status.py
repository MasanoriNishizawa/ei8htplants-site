"""公開のポイントの設定 API（GET /api/points/status）のテスト。

確かめること: 認証なしで通る・ON/OFF と付与率を返す・余計なキーを返さない・DB 失敗は 503（enabled=false にしない）・
キャッシュ不可・回数制限。DB はモック。本番には接続しない。
"""
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from app.main import app
from app.rate_limit import reset_all

# 変数の内容: URL: 公開のポイント設定 API のパス。
URL = '/api/points/status'


@pytest.fixture(autouse=True)
def _reset():
    """回数制限の記録と依存関数の上書きをテストの前後で消す。"""
    app.dependency_overrides.clear()
    reset_all()
    yield
    reset_all()


def _db(rows=None, exc=None) -> MagicMock:
    """point_settings を返す DB モックを作る。

    Args:
        rows: point_settings の行のリスト
        exc: execute で投げる例外（指定時は rows を無視）
    """
    db = MagicMock()
    q = db.table.return_value.select.return_value.eq.return_value.limit.return_value
    if exc is not None:
        q.execute.side_effect = exc
    else:
        q.execute.return_value = MagicMock(data=rows)
    return db


def _get(db):
    """DB モックを差して、認証なしで GET する。"""
    with patch('app.routes.members.admin_supabase', db):
        return TestClient(app).get(URL)


def test_status_enabled_without_auth():
    """認証なしで通り、enabled と rate_bp だけを返す（更新者などの余計なキーを返さない）"""
    r = _get(_db([{'enabled': True, 'rate_bp': 150, 'updated_at': 'x', 'updated_by': 'u'}]))
    assert r.status_code == 200
    assert r.json() == {'enabled': True, 'rate_bp': 150}


def test_status_disabled():
    """スイッチ OFF のときは enabled=false を返す"""
    r = _get(_db([{'enabled': False, 'rate_bp': 100}]))
    assert r.status_code == 200
    assert r.json() == {'enabled': False, 'rate_bp': 100}


def test_status_no_store_header():
    """キャッシュさせない（no-store）"""
    r = _get(_db([{'enabled': True, 'rate_bp': 100}]))
    assert 'no-store' in r.headers['Cache-Control']


def test_status_db_failure_is_503():
    """DB の失敗は 503 にし、enabled=false を返さない"""
    r = _get(_db(exc=RuntimeError('boom')))
    assert r.status_code == 503
    assert 'enabled' not in r.json()


def test_status_rate_limited():
    """回数制限を超えると 429"""
    db = _db([{'enabled': True, 'rate_bp': 100}])
    with patch('app.routes.members.admin_supabase', db):
        c = TestClient(app)
        codes = [c.get(URL).status_code for _ in range(70)]
    assert 429 in codes
