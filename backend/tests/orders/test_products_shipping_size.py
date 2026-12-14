"""商品の発送サイズ（products.shipping_size）の検証と、作成・更新・取得のテスト。
対象: backend/app/routes/products.py（ProductBody の shipping_size・作成・更新の保存内容）。
本番には接続しない（admin_supabase はモック）。
"""
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from app.auth import require_auth
from app.main import app
from tests.orders.test_products import PUBLISHED_PRODUCT


def _post(extra: dict, sb: MagicMock | None = None):
    """商品の作成 API を（管理者として）呼ぶ。

    Args:
        extra: 本文に足す項目（shipping_size など）
        sb: admin_supabase のモック（省略時は insert が PUBLISHED_PRODUCT を返すもの）

    Returns:
        (応答, モック)
    """
    # 1. insert の結果を用意して POST する。
    sb = sb or MagicMock()
    sb.table.return_value.insert.return_value.execute.return_value.data = [PUBLISHED_PRODUCT]
    app.dependency_overrides[require_auth] = lambda: None
    try:
        with patch('app.routes.products.admin_supabase', sb):
            resp = TestClient(app).post('/api/products', json={'name': '新商品', 'price': 5000, **extra})
    finally:
        app.dependency_overrides.pop(require_auth, None)
    return resp, sb


def _put(extra: dict):
    """商品の更新 API を（管理者として）呼ぶ。

    Args:
        extra: 本文に足す項目（shipping_size など）

    Returns:
        (応答, モック)
    """
    # 1. update の結果を用意して PUT する。
    sb = MagicMock()
    sb.table.return_value.update.return_value.eq.return_value.execute.return_value.data = [PUBLISHED_PRODUCT]
    app.dependency_overrides[require_auth] = lambda: None
    try:
        with patch('app.routes.products.admin_supabase', sb), patch('app.routes.products._previous_stock', return_value=1):
            resp = TestClient(app).put('/api/products/p1', json={'name': 'x', 'price': 1, **extra})
    finally:
        app.dependency_overrides.pop(require_auth, None)
    return resp, sb


@pytest.mark.parametrize('size', [60, 80, 100, 120, 140, 160, 180, 200])
def test_作成で8サイズのどれでも保存される(size):
    """作成で shipping_size に 8 サイズのどれを指定しても、そのまま insert に渡ること。"""
    resp, sb = _post({'shipping_size': size})
    assert resp.status_code == 200
    assert sb.table.return_value.insert.call_args[0][0]['shipping_size'] == size


def test_作成で省略すると保存内容に含めずDBの既定60に任せる():
    """作成で shipping_size を省略（または null）すると insert に含まれず、DB の既定値（60）になること。"""
    for extra in ({}, {'shipping_size': None}):
        resp, sb = _post(extra)
        assert resp.status_code == 200
        assert 'shipping_size' not in sb.table.return_value.insert.call_args[0][0]


@pytest.mark.parametrize('bad', [0, 59, 61, 90, 220, -60, 60.5, '60', '80サイズ', True, False, [], {}])
def test_作成で8サイズ以外は422で保存しない(bad):
    """範囲外・小数・文字列・bool・配列・辞書の shipping_size は 422 になり、insert されないこと。"""
    sb = MagicMock()
    resp, sb = _post({'shipping_size': bad}, sb)
    assert resp.status_code == 422
    sb.table.return_value.insert.assert_not_called()


@pytest.mark.parametrize('size', [60, 100, 200])
def test_更新でサイズを指定すると保存内容に入る(size):
    """更新で shipping_size を指定すると update の内容に入ること。"""
    resp, sb = _put({'shipping_size': size})
    assert resp.status_code == 200
    assert sb.table.return_value.update.call_args[0][0]['shipping_size'] == size


def test_更新で省略すると保存済みのサイズを変更しない():
    """更新で shipping_size を省略（または null）すると update の内容に含まれず、保存済みの値が維持されること。"""
    for extra in ({}, {'shipping_size': None}):
        resp, sb = _put(extra)
        assert resp.status_code == 200
        assert 'shipping_size' not in sb.table.return_value.update.call_args[0][0]


@pytest.mark.parametrize('bad', [0, 90, 60.5, '60', True])
def test_更新で8サイズ以外は422で保存しない(bad):
    """更新で範囲外・小数・文字列・bool の shipping_size は 422 になり、update されないこと。"""
    sb = MagicMock()
    app.dependency_overrides[require_auth] = lambda: None
    try:
        with patch('app.routes.products.admin_supabase', sb), patch('app.routes.products._previous_stock', return_value=1):
            resp = TestClient(app).put('/api/products/p1', json={'name': 'x', 'price': 1, 'shipping_size': bad})
    finally:
        app.dependency_overrides.pop(require_auth, None)
    assert resp.status_code == 422
    sb.table.return_value.update.assert_not_called()
