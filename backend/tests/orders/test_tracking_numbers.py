"""追跡番号の複数口のテスト（split_tracking_numbers と PATCH /api/orders/{id}）。"""
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from app.auth import require_auth
from app.main import app
from app.utils.order_format import split_tracking_numbers, tracking_url_for


@pytest.mark.parametrize('value, expected', [
    (None, []),
    ('', []),
    ('A', ['A']),
    ('A\nB', ['A', 'B']),
    ('A,B、C，D', ['A', 'B', 'C', 'D']),
    (' A \r\n\n, B ', ['A', 'B']),
])
def test_split_tracking_numbers(value, expected):
    """改行・カンマ・読点で分け、空白と空の要素を除く。"""
    assert split_tracking_numbers(value) == expected


def test_tracking_url_for():
    """{} のある会社は番号入り、ヤマトは検索ページ、その他は None。"""
    assert 'okurijoNo=9' in tracking_url_for('佐川急便', '9')
    assert tracking_url_for('ヤマト運輸', '9') == 'https://toi.kuronekoyamato.co.jp/cgi-bin/tneko'
    assert tracking_url_for('その他', '9') is None
    assert tracking_url_for(None, '9') is None


def _patch(body: dict):
    """管理者として PATCH を呼び、(応答, update に渡された内容) を返す。

    Args:
        body: 送る JSON

    Returns:
        応答と、orders.update に渡された dict
    """
    # 1. DB をモックにし、認証を外して呼ぶ
    mock_sb = MagicMock()
    mock_sb.table.return_value.update.return_value.eq.return_value.execute.return_value.data = [
        {'id': 'order-uuid-1', 'status': 'shipped'}]
    app.dependency_overrides[require_auth] = lambda: None
    try:
        with patch('app.routes.orders.admin_supabase', mock_sb), patch('app.routes.orders.RESEND_API_KEY', ''):
            resp = TestClient(app).patch('/api/orders/order-uuid-1', json=body)
    finally:
        app.dependency_overrides.pop(require_auth, None)
    return resp, mock_sb.table.return_value.update.call_args


def test_tracking_numbers_は改行でつないで保存される():
    """空白・空要素・重複を整え、改行でつないで保存する。"""
    resp, call = _patch({'status': 'shipped', 'tracking_numbers': [' A ', '', 'B', 'A']})
    assert resp.status_code == 200
    assert call.args[0]['tracking_number'] == 'A\nB'


def test_tracking_numbers_が優先される():
    """tracking_number と両方来たら tracking_numbers を使う。"""
    resp, call = _patch({'status': 'shipped', 'tracking_number': 'OLD', 'tracking_numbers': ['A', 'B']})
    assert resp.status_code == 200 and call.args[0]['tracking_number'] == 'A\nB'


def test_tracking_number_だけでも従来どおり():
    """古い画面の tracking_number だけでもそのまま保存する。"""
    resp, call = _patch({'status': 'shipped', 'tracking_number': 'OLD'})
    assert resp.status_code == 200 and call.args[0]['tracking_number'] == 'OLD'


def test_11件は拒否される():
    """11 件は 422。10 件は通る。"""
    resp, _ = _patch({'status': 'shipped', 'tracking_numbers': [str(i) for i in range(11)]})
    assert resp.status_code == 422
    resp, _ = _patch({'status': 'shipped', 'tracking_numbers': [str(i) for i in range(10)]})
    assert resp.status_code == 200


def test_31文字は拒否される():
    """31 文字は 422。30 文字は通る。"""
    resp, _ = _patch({'status': 'shipped', 'tracking_numbers': ['1' * 31]})
    assert resp.status_code == 422
    resp, _ = _patch({'status': 'shipped', 'tracking_numbers': ['1' * 30]})
    assert resp.status_code == 200


@pytest.mark.parametrize('bad', ['1,2', '1、2', '1\n2', '12 34', '12&34', '12#34', 'あいう'])
def test_英数字とハイフン以外を含む番号は拒否される(bad):
    """番号の中に区切り文字（カンマ・読点・改行）や、URL を崩す空白・&・#、全角文字があれば 422。"""
    resp, _ = _patch({'status': 'shipped', 'tracking_numbers': [bad]})
    assert resp.status_code == 422
    assert '英数字とハイフン' in resp.text


def test_ハイフン入りの番号は通る():
    """ヤマト運輸の「1234-5678-9012」の形は通る。"""
    resp, call = _patch({'status': 'shipped', 'tracking_numbers': ['1234-5678-9012', 'AB12']})
    assert resp.status_code == 200 and call.args[0]['tracking_number'] == '1234-5678-9012\nAB12'


def test_空欄を除く前のリストが長すぎると拒否される():
    """空欄だけでも、送られてきたリストが 51 件あれば 422（巨大な入力を受け取らない）。"""
    resp, _ = _patch({'status': 'shipped', 'tracking_numbers': [''] * 51})
    assert resp.status_code == 422
