"""配送方法の入力と購入 ID の照合を確認する。外部サービスには接続しない。"""
import re
from unittest.mock import MagicMock

import pytest

from app.routes.orders import OrderBody, _checkout_fingerprint
from tests.orders._attempts_fake import attach_pickup_codes
from tests.orders.test_orders import ORDER_REQUEST, _make_admin_sb_for_create, _make_http_mock_success
from tests.orders.test_orders_hardening import _post_order


EVENT_ID = '11111111-1111-4111-8111-111111111111'
OTHER_EVENT_ID = '22222222-2222-4222-8222-222222222222'
# 変数の内容: KEY: 引換番号の確保の鍵（checkout_id の代わりのダミー）。
KEY = '99999999-9999-4999-8999-999999999999'


@pytest.mark.parametrize('delivery', [
    {'delivery_method': 'unknown'},
    {'delivery_method': 'event'},
    {'delivery_method': 'event', 'event_id': 'invalid'},
    {'delivery_method': 'standard', 'event_id': EVENT_ID},
    {'delivery_method': 'combined', 'event_id': EVENT_ID},
])
def test_配送方法とイベントの組み合わせが不正なら決済前に拒否する(delivery):
    """不正な入力では 422 を返し、在庫変更や決済を開始しない。"""
    sb = _make_admin_sb_for_create()
    http = _make_http_mock_success()
    response = _post_order({**ORDER_REQUEST, **delivery}, sb, http, MagicMock())
    assert response.status_code == 422
    http.post.assert_not_called()
    sb.rpc.assert_not_called()


def test_配送方法とイベントを変更すると購入内容の指紋が変わる():
    """同じ購入 ID の再送時に配送方法やイベントの違いを見逃さない。"""
    def fingerprint(**delivery):
        return _checkout_fingerprint(OrderBody(**{**ORDER_REQUEST, **delivery}))

    standard = fingerprint()
    assert standard == fingerprint(delivery_method='standard')
    assert len({standard, fingerprint(delivery_method='combined'),
                fingerprint(delivery_method='event', event_id=EVENT_ID),
                fingerprint(delivery_method='event', event_id=OTHER_EVENT_ID)}) == 4


def test_まとめて発送は送料表を使わず商品代のみを決済する():
    """通常の送料が存在してもまとめて発送では Square に送料を請求しない。"""
    sb = _make_admin_sb_for_create()
    http = _make_http_mock_success()
    response = _post_order({**ORDER_REQUEST, 'delivery_method': 'combined', 'expected_shipping_fee': 0}, sb, http)
    assert response.status_code == 200
    payment = next(c.kwargs['json'] for c in http.post.call_args_list if c.args[0].endswith('/v2/payments'))
    assert payment['amount_money']['amount'] == 3000
    saved = sb.table.return_value.insert.call_args_list[0].args[0]
    assert saved['delivery_method'] == 'combined'
    assert saved['shipping_fee'] == 0


def test_まとめて発送で表示送料が違えば決済前に409になる():
    """画面の古い送料とサーバーの 0 円との差を購入前に返す。"""
    sb = _make_admin_sb_for_create()
    http = _make_http_mock_success()
    response = _post_order({**ORDER_REQUEST, 'delivery_method': 'combined', 'expected_shipping_fee': 1000}, sb, http)
    assert response.status_code == 409
    assert response.json()['detail']['shipping_fee'] == 0
    http.post.assert_not_called()


def test_公開中のイベントなら送料0円とイベント名が確定し引換番号は使わない():
    """イベント名はサーバーが確定する。送料の照合（行を作る前の検査でも呼ばれる）では引換番号を確保しない。"""
    from unittest.mock import patch
    from app.routes.orders import _resolve_shipping_fee
    body = OrderBody(**{**ORDER_REQUEST, 'delivery_method': 'event', 'event_id': EVENT_ID, 'expected_shipping_fee': 0})
    sb = MagicMock()
    sb.table.return_value.select.return_value.eq.return_value.limit.return_value.execute.return_value.data = [{'name': '植物市'}]
    with patch('app.routes.orders.admin_supabase', sb), patch('app.routes.orders.is_event_published', return_value=True), patch('app.routes.orders.is_past_event', return_value=False):
        fee, _, _ = _resolve_shipping_fee(body)
    assert fee == 0
    assert body._event_name == '植物市'
    assert body._pickup_code is None
    sb.rpc.assert_not_called()


def _番号を確保する(key=KEY, **state):
    """偽の reserve_pickup_code で _reserve_pickup_code を 1 回呼ぶ。

    Args:
        key: 確保の鍵
        state: FakePickupCodes に入れる状態（collisions・error・forced・codes）

    Returns:
        (番号（503 なら None）, 503 の HTTPException（成功なら None）, 台帳の再現)
    """
    from unittest.mock import patch
    from fastapi import HTTPException
    from app.routes.orders import _reserve_pickup_code
    sb = MagicMock()
    fake = attach_pickup_codes(sb)
    for name, value in state.items():
        setattr(fake, name, value)
    with patch('app.routes.orders.admin_supabase', sb):
        try:
            return _reserve_pickup_code(EVENT_ID, key), None, fake
        except HTTPException as e:
            return None, e, fake


def test_引換番号は読み間違えやすい文字を除いた6文字で確保される():
    """DB 関数に鍵・イベント・候補を渡し、返った番号を使う。候補に 0・O・1・I・L は混ざらない。"""
    for _ in range(300):
        code, error, fake = _番号を確保する()
        assert error is None
        assert re.fullmatch(r'[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}', code)
        assert fake.calls == [{'p_reservation_key': KEY, 'p_event_id': EVENT_ID, 'p_code': code}]


def test_引換番号の候補が重なったら同じ鍵で作り直す():
    """2 回重なったら 3 回目の候補を使い、鍵は変えない。"""
    code, error, fake = _番号を確保する(collisions=2)
    assert error is None
    assert len(fake.calls) == 3
    assert {c['p_reservation_key'] for c in fake.calls} == {KEY}
    assert code == fake.calls[2]['p_code']


def test_確保済みの鍵なら候補ではなくDBが返した番号を使う():
    """同じ鍵の再送・次の試行では、前に確保した番号のままになる。"""
    code, error, fake = _番号を確保する(codes={KEY: 'ABC234'})
    assert error is None
    assert code == 'ABC234'
    assert len(fake.calls) == 1


@pytest.mark.parametrize('state,calls', [
    ({'error': RuntimeError('Key (code)=(ABC234) db down')}, 1),
    ({'collisions': 99}, 5),
    ({'forced': ['ABC1234567890123']}, 1),
    ({'forced': [[]]}, 1),
], ids=['呼び出しの失敗', '5回とも重なる', '形が違う', '文字列でない'])
def test_引換番号を確保できなければ503で番号をログに出さない(state, calls, caplog):
    """確保できない番号では続けない。呼び出しの失敗は 1 回で打ち切り、作り直しは 5 回まで。"""
    code, error, fake = _番号を確保する(**state)
    assert code is None
    assert error.status_code == 503
    assert len(fake.calls) == calls
    for secret in ('ABC234', 'ABC1234567890123', *(c['p_code'] for c in fake.calls)):
        assert secret not in caplog.text and secret not in error.detail


@pytest.mark.parametrize('event,published,past', [(None, True, False), ({'name': '非公開'}, False, False), ({'name': '終了'}, True, True)])
def test_受け付けないイベントは決済前に拒否する(event, published, past):
    """存在しない・非公開・終了済みのイベントは選択できない。"""
    from unittest.mock import patch
    from fastapi import HTTPException
    from app.routes.orders import _resolve_shipping_fee
    body = OrderBody(**{**ORDER_REQUEST, 'delivery_method': 'event', 'event_id': EVENT_ID})
    sb = MagicMock()
    sb.table.return_value.select.return_value.eq.return_value.limit.return_value.execute.return_value.data = [event] if event else []
    with patch('app.routes.orders.admin_supabase', sb), patch('app.routes.orders.is_event_published', return_value=published), patch('app.routes.orders.is_past_event', return_value=past), pytest.raises(HTTPException) as exc:
        _resolve_shipping_fee(body)
    assert exc.value.status_code == 400


def _通知環境(order=None, reserved=True, sent=True):
    """通知 API の DB 状態とメール送信を外部接続なしで用意する。"""
    from unittest.mock import patch
    from contextlib import ExitStack
    from app.main import app
    from app.auth import require_auth
    from fastapi.testclient import TestClient
    order = order or {'id': 'order-1', 'delivery_method': 'combined', 'status': 'shipped', 'customer_email': 'test@example.com', 'customer_name': '山田'}
    sb = MagicMock()
    update = sb.table.return_value.update.return_value.eq.return_value
    update.eq.return_value.in_.return_value.is_.return_value.execute.return_value.data = [order] if reserved else []
    update.eq.return_value.execute.return_value.data = [{**order, 'cod_notification_state': 'sent'}] if sent else []
    stack = ExitStack()
    stack.enter_context(patch('app.routes.orders.admin_supabase', sb))
    stack.enter_context(patch('app.routes.orders.fetch_one_or_404', return_value=order))
    stack.enter_context(patch('app.routes.orders.RESEND_API_KEY', 'test-key'))
    mail = stack.enter_context(patch('app.routes.orders.send_mail', return_value='mail-id'))
    app.dependency_overrides[require_auth] = lambda: None
    return stack, TestClient(app), sb, mail


def test_発送済みまとめて注文の着払い額を通知する():
    """確定額を通知し、送信済み状態にする。"""
    from app.main import app
    from app.auth import require_auth
    stack, client, sb, mail = _通知環境()
    try:
        with stack:
            response = client.post('/api/orders/order-1/cod-shipping-notification', json={'fee': 1250})
        assert response.status_code == 200
        assert '1,250' in mail.call_args.args[1]['text']
        assert sb.table.return_value.update.call_args_list[0].args[0]['cod_shipping_fee'] == 1250
    finally:
        app.dependency_overrides.pop(require_auth, None)


@pytest.mark.parametrize('fee', [-1, 1000000001, 1.5, True])
def test_着払い金額が不正なら通知しない(fee):
    """範囲外や整数以外を送信前に拒否する。"""
    from app.main import app
    from app.auth import require_auth
    stack, client, _, mail = _通知環境()
    try:
        with stack:
            response = client.post('/api/orders/order-1/cod-shipping-notification', json={'fee': fee})
        assert response.status_code == 422
        mail.assert_not_called()
    finally:
        app.dependency_overrides.pop(require_auth, None)


def test_通知済み又は送信中の注文は再送しない():
    """条件付き更新に失敗すると重複送信しない。"""
    from app.main import app
    from app.auth import require_auth
    stack, client, _, mail = _通知環境(reserved=False)
    try:
        with stack:
            response = client.post('/api/orders/order-1/cod-shipping-notification', json={'fee': 500})
        assert response.status_code == 409
        mail.assert_not_called()
    finally:
        app.dependency_overrides.pop(require_auth, None)


def test_メール送信結果を保存できなければ再送を促さない():
    """送信後の状態更新が失敗した場合は 502 を返し、送信済みと断定しない。"""
    from app.main import app
    from app.auth import require_auth
    stack, client, _, mail = _通知環境(sent=False)
    try:
        with stack:
            response = client.post('/api/orders/order-1/cod-shipping-notification', json={'fee': 500})
        assert response.status_code == 502
        assert '再送せず' in response.json()['detail']
        mail.assert_called_once()
    finally:
        app.dependency_overrides.pop(require_auth, None)


def test_送信失敗時は通知状態を確定せず再送を促さない():
    """送信結果不明時には sending を維持し、再送を防ぐ。"""
    from app.main import app
    from app.auth import require_auth
    stack, client, sb, mail = _通知環境()
    mail.side_effect = RuntimeError('送信結果不明')
    try:
        with stack:
            response = client.post('/api/orders/order-1/cod-shipping-notification', json={'fee': 500})
        assert response.status_code == 502
        assert '再送せず' in response.json()['detail']
        assert sb.table.return_value.update.call_count == 1
    finally:
        app.dependency_overrides.pop(require_auth, None)


def test_決済済み復旧時にイベント名と引換番号を保持する():
    """保存済み snapshot から復元しても購入時の引換情報を使う。"""
    from app.routes.orders import _build_snapshot, _body_from_snapshot
    body = OrderBody(**{**ORDER_REQUEST, 'delivery_method': 'event', 'event_id': EVENT_ID})
    body._event_name = '植物市'
    body._pickup_code = 'ABC1234567890123'
    snapshot = _build_snapshot(body, {'product-1': {'name': 'テスト商品', 'price': 3000}}, 3000, 0, 3000)
    restored, _ = _body_from_snapshot(snapshot, EVENT_ID)
    assert restored.event_id == EVENT_ID
    assert restored._event_name == '植物市'
    assert restored._pickup_code == 'ABC1234567890123'


def test_イベント受け取りを発送済みにしても発送メールを送らない():
    """イベント受け取りに配送の案内を誤送信しない。"""
    from unittest.mock import patch
    from fastapi.testclient import TestClient
    from app.main import app
    from app.auth import require_auth
    sb = MagicMock()
    sb.table.return_value.update.return_value.eq.return_value.execute.return_value.data = [{'id': 'order-1', 'status': 'shipped', 'delivery_method': 'event'}]
    app.dependency_overrides[require_auth] = lambda: None
    try:
        with patch('app.routes.orders.admin_supabase', sb), patch('app.routes.orders._send_shipping_notification') as mail:
            response = TestClient(app).patch('/api/orders/order-1', json={'status': 'shipped'})
        assert response.status_code == 200
        mail.assert_not_called()
    finally:
        app.dependency_overrides.pop(require_auth, None)
