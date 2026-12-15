"""注文の checkout_attempts（決済の途中経過の記録と、DB 関数による在庫・注文保存）のテスト。

対象: backend/app/routes/orders.py の _create_order_with_attempts・_begin_attempt・_resolve_attempt など。
Square・DB・メールはすべてモック。DB 関数（attempt_reserve_stock / attempt_release_stock / attempt_save_order）の
原子的な振る舞いは、tests/orders/_attempts_fake.py のメモリ上の再現で確かめる。本物には接続しない。
"""
import uuid
from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock, patch

from fastapi import HTTPException

import pytest

from app.routes import orders as orders_module
from app.routes.orders import OrderBody, _checkout_fingerprint
from app.routes.shipping import build_default_rates
from tests.orders.test_orders import ORDER_REQUEST, _fake_response
from tests.orders.test_orders_checkout_id import CID_A, _body, _keys, _run_with, _sb_with_existing
from tests.orders.test_orders_hardening import _post_order, _rpc_names
from tests.orders.test_orders_square_retry import _DECLINED, _critical_subjects, _make_scripted_http, _ok_payment

# 変数の内容: _NS: orders.py の冪等キーの名前空間（期待値の計算用）。
_NS = uuid.UUID('6f1c2b7e-3a54-4c1d-9b0e-2d8a5e7f4c10')
# 変数の内容: _TOKYO_60: 60 サイズ・東京都の既定の送料（940 円）。
_TOKYO_60 = build_default_rates()[60]['東京都']
# 変数の内容: _TOTAL: ORDER_REQUEST（東京都・単価 3000 円・60 サイズを 1 個）の合計額（商品 + 送料）。
_TOTAL = 3000 + _TOKYO_60


def _fp(payload: dict | None = None) -> str:
    """注文の入力の指紋を返す。

    Args:
        payload: 注文の入力（省略時は ORDER_REQUEST）

    Returns:
        sha256 の 16 進文字列
    """
    # 1. OrderBody にして指紋を計算する
    return _checkout_fingerprint(OrderBody(**(payload or ORDER_REQUEST)))


def _ago(minutes: int) -> str:
    """今から指定の分だけ前の時刻（ISO 形式）を返す。

    Args:
        minutes: 何分前か

    Returns:
        ISO 形式の時刻
    """
    # 1. UTC の現在から引く
    return (datetime.now(timezone.utc) - timedelta(minutes=minutes)).isoformat()


def _snap(price: int = 3000, email: str = 'test@example.com') -> dict:
    """決済の前に確定した購入内容（snapshot）のテスト用の値を返す。ORDER_REQUEST に対応する。

    Args:
        price: 商品の単価（円）
        email: 購入者のメールアドレス

    Returns:
        {'order': ..., 'items': ...}
    """
    # 1. 注文の列と商品の一覧
    return {
        'order': {
            'customer_name': 'テスト太郎', 'customer_email': email, 'customer_phone': '090-1234-5678',
            'postal_code': '100-0001', 'prefecture': '東京都', 'city': '千代田区', 'address_line1': '千代田1-1-1',
            'address_line2': None, 'note': None, 'subtotal': price, 'shipping_fee': _TOKYO_60,
            'total': price + _TOKYO_60,
        },
        'items': [{'product_id': 'product-1', 'product_name': 'テスト商品', 'price': price, 'quantity': 1}],
    }


def _sq_order(state: str, tenders: list | None = None) -> MagicMock:
    """GET /v2/orders/{id} の応答のモックを返す。

    Args:
        state: 注文の state（OPEN・COMPLETED・CANCELED など）
        tenders: tenders の一覧（省略時は無し）

    Returns:
        応答のモック
    """
    # 1. version 付きの注文を返す
    order = {'id': 'sq-order-1', 'state': state, 'version': 3}
    if tenders is not None:
        order['tenders'] = tenders
    return _fake_response(True, {'order': order})


def _sq_payment(status: str = 'COMPLETED', amount: int = _TOTAL, order_id: str = 'sq-order-1',
                currency: str = 'JPY', refunded: int | None = None) -> MagicMock:
    """GET /v2/payments/{id} の応答のモックを返す。

    Args:
        status: 支払いの状態
        amount: 金額（円）
        order_id: 支払いに紐づく Square の注文 ID
        currency: 通貨
        refunded: 返金額（円）。None なら refunded_money を付けない

    Returns:
        応答のモック
    """
    # 1. 支払いの応答を作る
    payment = {'id': 'pay-7', 'status': status, 'order_id': order_id,
               'amount_money': {'amount': amount, 'currency': currency}}
    if refunded is not None:
        payment['refunded_money'] = {'amount': refunded, 'currency': currency}
    return _fake_response(True, {'payment': payment})


_PAID_TENDER = [{'payment_id': 'pay-7'}]


def _env(orders=None, payment=None, existing_order=None):
    """DB・HTTP のモックを作り、Square の照会（GET）の結果を設定して返す。

    Args:
        orders: GET /v2/orders/{id} の結果（応答・例外。リストなら呼び出し順に返し、最後の値を繰り返す）
        payment: GET /v2/payments/{id} の結果（応答・例外）
        existing_order: orders テーブルの既存の注文 ID（無ければ None）

    Returns:
        (sb, http, resend)
    """
    # 1. 通常のモックを作る
    sb = _sb_with_existing(existing_order)
    http = _make_scripted_http([_ok_payment()])
    queue = orders if isinstance(orders, list) else [orders]
    # 変数の内容: counter: 注文の照会を何回目まで返したか。
    counter = {'n': 0}

    def fake_get(url, **_kwargs):
        """URL で注文の照会と支払いの照会を出し分ける。

        Args:
            url: 呼ばれた URL

        Returns:
            設定した応答（例外なら投げる）
        """
        # 1. 支払いの照会
        if '/v2/payments/' in url:
            item = payment
        else:
            # 2. 注文の照会（呼び出し順。最後の値を繰り返す）
            item = queue[min(counter['n'], len(queue) - 1)]
            counter['n'] += 1
        if isinstance(item, Exception):
            raise item
        return item

    http.get.side_effect = fake_get
    return sb, http, MagicMock()


def _seed(sb, status: str, **fields):
    """現在の注文と同じ指紋の試行を入れる（snapshot あり・在庫は確保中の状態が既定）。

    Args:
        sb: _env で作った DB モック
        status: 試行の status
        fields: 上書きする列

    Returns:
        入れた行
    """
    # 1. 既定の列に上書きして入れる。確保中なら在庫を 1 減らしておく
    values = {'fingerprint': _fp(), 'snapshot': _snap(), 'stock_state': 'reserved', **fields}
    if values['stock_state'] == 'reserved':
        sb.attempts.stock['product-1'] = 4
    return sb.attempts.seed(CID_A, status=status, **values)


def _send(sb, http, resend, payload: dict | None = None):
    """checkout_id 付きの注文を送る。

    Args:
        sb: DB モック
        http: HTTP モック
        resend: メールのモック
        payload: 注文の入力（省略時は checkout_id 付きの ORDER_REQUEST）

    Returns:
        応答
    """
    # 1. 通知つきで送る
    if payload is not None:
        return _post_order(payload, sb, http, resend, resend_key='k', contact_to='admin@example.com',
                           raise_server_exceptions=False)
    return _run_with(sb, http, resend, CID_A)


class TestAttemptLifecycle:
    def test_初回はprocessingからchargedを経てcompletedになる(self):
        """初回は snapshot を保存して在庫を確保し、決済後 charged、保存後 completed になり、snapshot が null になること。"""
        sb, http, resend = _env()
        resp = _send(sb, http, resend)
        assert resp.status_code == 200
        row = sb.attempts.rows[CID_A]
        # 行を先に読み（送料の検査のため）、無ければ insert する
        assert [c[0] for c in sb.attempts.calls[:2]] == ['select', 'insert']
        assert sb.attempts.calls[1][1]['status'] == 'processing' and sb.attempts.calls[1][1]['attempt_no'] == 1
        assert _rpc_names(sb) == ['attempt_reserve_stock', 'attempt_save_order']
        assert sb.attempts.statuses() == ['charged']
        assert row['status'] == 'completed' and row['order_id'] == resp.json()['order_id']
        assert row['snapshot'] is None
        assert row['stock_state'] == 'sold'
        assert sb.attempts.stock['product-1'] == 4
        assert row['square_order_id'] and row['square_payment_id']
        assert row['fingerprint'] == _fp()

    def test_決済前にsnapshotが保存される(self):
        """決済の前に、商品名・単価・送料・合計・お届け先を含む snapshot が保存され、カード情報は入らないこと。"""
        sb, http, resend = _env()
        assert _send(sb, http, resend).status_code == 200
        snap_updates = [c[1]['snapshot'] for c in sb.attempts.calls if c[0] == 'update' and 'snapshot' in c[1]]
        expected = _snap()
        expected['order'].update({'delivery_method': 'standard', 'event_id': None, 'event_name': None, 'pickup_code': None})
        assert snap_updates == [expected]
        assert 'nonce-from-square' not in str(sb.attempts.calls)
        saved_order, saved_items = sb.attempts.saved[0]
        assert saved_order['customer_name'] == 'テスト太郎' and saved_order['total'] == _TOTAL
        assert saved_items == _snap()['items']

    def test_checkout_idなしは試行を記録しない(self):
        """checkout_id が無い要求は checkout_attempts も attempt_* 関数も触らないこと。"""
        sb, http, resend = _env()
        resp = _post_order(_body(None), sb, http)
        assert resp.status_code == 200
        assert sb.attempts.calls == []
        assert 'decrement_stock' in _rpc_names(sb)

    def test_指紋は並び順と都道府県と商品に左右され_メールには左右されない(self):
        """商品の並びが違っても同じ指紋、メールアドレスが違っても同じ指紋、都道府県・商品・数量が違えば別の指紋になること。"""
        two = {**ORDER_REQUEST, 'items': [{'product_id': 'b', 'quantity': 2}, {'product_id': 'a', 'quantity': 1}]}
        swapped = {**two, 'items': list(reversed(two['items']))}
        assert _fp(two) == _fp(swapped)
        assert _fp({**ORDER_REQUEST, 'customer_email': 'other@example.com'}) == _fp()
        assert _fp({**ORDER_REQUEST, 'prefecture': '大阪府'}) != _fp()
        assert _fp({**ORDER_REQUEST, 'items': [{'product_id': 'product-1', 'quantity': 2}]}) != _fp()

    def test_確定失敗は在庫を1度戻してfailedにし取り消す(self):
        """カード拒否（402）で在庫を戻し（stock_state=released）、status が failed になり、Square の注文を取り消すこと。"""
        sb, _, resend = _env()
        http = _make_scripted_http([_fake_response(False, _DECLINED, 402)])
        resp = _send(sb, http, resend)
        assert resp.status_code == 402
        assert sb.attempts.rows[CID_A]['status'] == 'failed'
        assert sb.attempts.rows[CID_A]['stock_state'] == 'released'
        # 返却と同時に個人情報を含む snapshot が消えている
        assert sb.attempts.rows[CID_A]['snapshot'] is None
        assert sb.attempts.stock['product-1'] == 5
        assert http.put.call_count == 1

    def test_在庫不足でもfailedにして押し直せる(self):
        """在庫の確認で失敗（409）しても status が failed になり、次の送信を 429 で塞がないこと。"""
        sb, http, resend = _env()
        sb.attempts.stock['product-1'] = 0
        sb.table.return_value.select.return_value.in_.return_value.execute.return_value.data = [
            {'id': 'product-1', 'name': 'x', 'price': 3000, 'stock': 0, 'is_published': True, 'shipping_size': 60}]
        resp = _send(sb, http, resend)
        assert resp.status_code == 409
        assert sb.attempts.rows[CID_A]['status'] == 'failed'
        http.post.assert_not_called()

    def test_確保の競合で負けたら409で決済しない(self):
        """商品の確認のあと在庫確保（DB 関数）が false なら 409 で、決済せず、failed になり在庫は動かないこと。"""
        sb, http, resend = _env()
        sb.attempts.stock['product-1'] = 0  # 商品の読み取りは在庫ありだが、DB 関数の時点では足りない
        resp = _send(sb, http, resend)
        assert resp.status_code == 409
        http.post.assert_not_called()
        assert sb.attempts.rows[CID_A]['status'] == 'failed'
        assert sb.attempts.stock['product-1'] == 0

    def test_結果不明はuncertainにして在庫を戻さない(self):
        """決済の結果不明では status が uncertain になり、在庫を戻さず、Square の注文も取り消さないこと。"""
        sb, _, resend = _env()
        http = _make_scripted_http([_fake_response(False, {'errors': [{'code': 'IDEMPOTENCY_KEY_REUSED'}]}, 400)])
        resp = _send(sb, http, resend)
        assert resp.status_code == 502
        assert sb.attempts.rows[CID_A]['status'] == 'uncertain'
        assert sb.attempts.rows[CID_A]['stock_state'] == 'reserved'
        assert 'attempt_release_stock' not in _rpc_names(sb)
        http.put.assert_not_called()

    @pytest.mark.parametrize('pay_status', ['APPROVED', 'PENDING', None])
    def test_paymentのstatusがCOMPLETED以外は結果不明(self, pay_status):
        """決済の応答の payment.status が COMPLETED 以外（APPROVED・PENDING・無し）なら charged にせず結果不明にすること。"""
        sb, _, resend = _env()
        payment = {'id': 'test-payment-id'} if pay_status is None else {'id': 'test-payment-id', 'status': pay_status}
        http = _make_scripted_http([_fake_response(True, {'payment': payment})])
        resp = _send(sb, http, resend)
        assert resp.status_code == 502
        assert sb.attempts.rows[CID_A]['status'] == 'uncertain'
        assert 'attempt_release_stock' not in _rpc_names(sb)
        assert 'attempt_save_order' not in _rpc_names(sb)
        assert len(_critical_subjects(resend)) == 1

    def test_注文の保存に失敗するとchargedのまま通知して500(self):
        """決済後の注文保存（DB 関数）が DB エラーなら 500 と CRITICAL 通知。status は charged のまま、在庫は戻さないこと。"""
        sb, http, resend = _env()
        sb.attempts.rpc_errors['attempt_save_order'] = Exception('db down')
        resp = _send(sb, http, resend)
        assert resp.status_code == 500
        row = sb.attempts.rows[CID_A]
        assert row['status'] == 'charged' and row['square_payment_id'] == 'test-payment-id'
        assert row['stock_state'] == 'reserved' and row['snapshot'] is not None
        assert 'attempt_release_stock' not in _rpc_names(sb)
        assert _critical_subjects(resend) == ['[ei8ht plants] CRITICAL: 課金済み注文レコード作成失敗']

    def test_square注文IDの保存に失敗したら決済しない(self):
        """Square の注文 ID を記録できなければ決済に進まず、注文を取り消し、在庫を戻し、failed にして 502 になること。"""
        sb, http, resend = _env()
        sb.attempts.lose_columns = {'square_order_id'}
        resp = _send(sb, http, resend)
        assert resp.status_code == 502
        assert not any(c.args[0].endswith('/v2/payments') for c in http.post.call_args_list)
        assert http.put.call_count == 1
        assert sb.attempts.rows[CID_A]['status'] == 'failed'
        assert sb.attempts.stock['product-1'] == 5

    def test_snapshotの保存に失敗したら在庫確保にも決済にも進まない(self):
        """snapshot の更新が失敗したら、在庫を確保せず、Square にも触れず、500 で failed になること。

        snapshot の保存（値が入った snapshot の UPDATE）だけを 0 行にする。以前は lose_columns={'snapshot'} を使っていたが、
        それだと後始末の「failed にして snapshot を NULL にする」UPDATE まで 0 行になり、実際の DB では起きない形になる
        （_fail_attempt は在庫未確保の行を snapshot を残して failed にしないため、その形では failed にならない）。
        """
        sb, http, resend = _env()
        # 変数の内容: real_update: 差し替える前の _attempt_update_strict（snapshot の保存以外はそのまま通す）。
        real_update = orders_module._attempt_update_strict

        def lose_snapshot_save(cid, attempt_no, values, from_status=None, null_columns=(), match_in=None):
            """値の入った snapshot の保存だけを「更新できなかった（False）」にし、ほかの更新は本来どおり行う。"""
            # 1. snapshot の保存なら DB に送らず False、それ以外は本来の更新
            if values.get('snapshot') is not None:
                return False
            return real_update(cid, attempt_no, values, from_status, null_columns, match_in)

        with patch('app.routes.orders._attempt_update_strict', side_effect=lose_snapshot_save):
            resp = _send(sb, http, resend)
        assert resp.status_code == 500
        assert 'attempt_reserve_stock' not in _rpc_names(sb)
        http.post.assert_not_called()
        row = sb.attempts.rows[CID_A]
        assert row['status'] == 'failed' and row['snapshot'] is None

    def test_snapshotの更新が失敗したら決済の前に500(self):
        """表の update がすべて失敗すると、必須の記録（snapshot）に失敗するので決済の前に 500 で止まること。"""
        sb, http, resend = _env()
        sb.attempts.fail_with = Exception('update failed')
        sb.attempts.fail_ops = {'update'}
        resp = _send(sb, http, resend)
        # snapshot の保存が必須の記録なので、決済の前に 500 で止まる
        assert resp.status_code == 500
        http.post.assert_not_called()


class TestAttemptBranches:
    def test_別の内容なら409で注文番号を返さない(self):
        """同じ checkout_id でも指紋が違えば 409。注文番号は返さず、決済も在庫確保もしないこと。"""
        sb, http, resend = _env()
        sb.attempts.seed(CID_A, fingerprint='x' * 64, status='completed', order_id='order-secret-1')
        resp = _send(sb, http, resend)
        assert resp.status_code == 409
        assert 'order-secret' not in resp.text
        http.post.assert_not_called()
        assert _rpc_names(sb) == []

    def test_商品や都道府県が違う再送は409(self):
        """処理中の購入に、商品の数量や都道府県が違う内容で再送すると 409 になり、決済も在庫確保もしないこと。"""
        for change in ({'items': [{'product_id': 'product-1', 'quantity': 2}]}, {'prefecture': '大阪府'}):
            sb, http, resend = _env()
            _seed(sb, 'uncertain', square_order_id='sq-order-1')
            resp = _send(sb, http, resend, {**ORDER_REQUEST, 'checkout_id': CID_A, **change})
            assert resp.status_code == 409
            http.post.assert_not_called()
            assert _rpc_names(sb) == []

    def test_completedなら既存の注文を返す(self):
        """completed で同じ内容なら、決済せず既存の注文の成功応答を返すこと。"""
        sb, http, resend = _env()
        sb.attempts.seed(CID_A, fingerprint=_fp(), status='completed', order_id='order-existing')
        sb.orders_exec.return_value.data = [{'id': 'order-existing', 'prefecture': '東京都'}]
        resp = _send(sb, http, resend)
        assert resp.status_code == 200 and resp.json() == {'order_id': 'order-existing'}
        http.post.assert_not_called()
        assert _rpc_names(sb) == []

    def test_新しいprocessingは429(self):
        """5 分以内の processing は 429 で、在庫にも Square にも触れないこと。"""
        sb, http, resend = _env()
        _seed(sb, 'processing')
        resp = _send(sb, http, resend)
        assert resp.status_code == 429
        http.post.assert_not_called()
        http.get.assert_not_called()
        assert _rpc_names(sb) == []

    def test_5分を過ぎたprocessingはuncertain扱いで照会する(self):
        """5 分を過ぎた processing は照会し、支払い済みなら再決済せず snapshot から注文を保存して成功すること。"""
        sb, http, resend = _env(_sq_order('COMPLETED', _PAID_TENDER), _sq_payment())
        _seed(sb, 'processing', updated_at=_ago(10), square_order_id='sq-order-1')
        resp = _send(sb, http, resend)
        assert resp.status_code == 200
        http.post.assert_not_called()
        assert sb.attempts.rows[CID_A]['status'] == 'completed'

    def test_uncertainで支払い済みなら再決済せずsnapshotから保存する(self):
        """支払いを GetPayment で確認できたら、決済も在庫の再確保もせず、支払い ID つきで注文を保存し、snapshot を消すこと。"""
        sb, http, resend = _env(_sq_order('OPEN', _PAID_TENDER), _sq_payment())
        _seed(sb, 'uncertain', square_order_id='sq-order-1')
        resp = _send(sb, http, resend)
        assert resp.status_code == 200
        http.post.assert_not_called()
        assert _rpc_names(sb) == ['attempt_save_order']
        assert sb.attempts.saved[0][0]['square_payment_id'] == 'pay-7'
        row = sb.attempts.rows[CID_A]
        assert row['status'] == 'completed' and row['snapshot'] is None and row['stock_state'] == 'sold'
        assert sb.attempts.stock['product-1'] == 4

    def test_メールだけ違う再送は同じ購入として元の連絡先で保存する(self):
        """メールアドレスだけ直した再送でも同じ購入として扱い、最初の連絡先（snapshot）で保存し、再決済しないこと。"""
        sb, http, resend = _env(_sq_order('OPEN', _PAID_TENDER), _sq_payment())
        _seed(sb, 'uncertain', square_order_id='sq-order-1', snapshot=_snap(email='first@example.com'))
        resp = _send(sb, http, resend, {**ORDER_REQUEST, 'checkout_id': CID_A, 'customer_email': 'fixed@example.com',
                                        'customer_name': '変更後'})
        assert resp.status_code == 200
        http.post.assert_not_called()
        saved = sb.attempts.saved[0][0]
        assert saved['customer_email'] == 'first@example.com' and saved['customer_name'] == 'テスト太郎'

    def test_再送時に価格が変わってもsnapshotの価格で保存する(self):
        """再送時に商品の価格が変わっていても、決済前に確定した snapshot の単価・合計で保存すること。"""
        sb, http, resend = _env(_sq_order('OPEN', _PAID_TENDER), _sq_payment())
        sb.table.return_value.select.return_value.in_.return_value.execute.return_value.data = [
            {'id': 'product-1', 'name': '改名後', 'price': 9999, 'stock': 5, 'is_published': True, 'shipping_size': 60}]
        _seed(sb, 'uncertain', square_order_id='sq-order-1')
        assert _send(sb, http, resend).status_code == 200
        order, items = sb.attempts.saved[0]
        assert items[0]['price'] == 3000 and items[0]['product_name'] == 'テスト商品'
        assert order['total'] == _TOTAL

    def test_chargedで支払いIDがあれば照会せず注文を保存する(self):
        """charged（支払い ID 記録済み）は、注文の照会はせず GetPayment で今も完了・返金なしを確かめてから snapshot で保存すること。"""
        sb, http, resend = _env(None, _sq_payment())
        _seed(sb, 'charged', square_order_id='sq-order-1', square_payment_id='pay-5')
        resp = _send(sb, http, resend)
        assert resp.status_code == 200
        assert [c.args[0].rsplit('/', 2)[-2] for c in http.get.call_args_list] == ['payments']
        http.post.assert_not_called()
        assert sb.attempts.saved[0][0]['square_payment_id'] == 'pay-5'
        assert sb.attempts.rows[CID_A]['status'] == 'completed'

    @pytest.mark.parametrize('payment', [
        'status_approved', 'amount_mismatch', 'order_mismatch', 'currency_mismatch', 'get_failed', 'refunded',
    ])
    def test_tendersに支払いIDがあってもGetPaymentで合わなければ不明(self, payment):
        """tenders に支払い ID があっても、GetPayment の状態・金額・通貨・注文 ID が合わない・取得できないときは不明で 502 になること。"""
        responses = {
            'status_approved': _sq_payment(status='APPROVED'),
            'amount_mismatch': _sq_payment(amount=1),
            'order_mismatch': _sq_payment(order_id='other-order'),
            'currency_mismatch': _sq_payment(currency='USD'),
            'get_failed': Exception('network'),
            'refunded': _sq_payment(refunded=1),
        }
        sb, http, resend = _env(_sq_order('OPEN', _PAID_TENDER), responses[payment])
        _seed(sb, 'uncertain', square_order_id='sq-order-1')
        resp = _send(sb, http, resend)
        assert resp.status_code == 502
        assert 'attempt_save_order' not in _rpc_names(sb) and 'attempt_release_stock' not in _rpc_names(sb)
        assert sb.attempts.rows[CID_A]['status'] == 'uncertain'
        assert len(_critical_subjects(resend)) == 1

    @pytest.mark.parametrize('payment', [
        _sq_payment(refunded=500), _sq_payment(status='CANCELED'), _sq_payment(amount=1), Exception('network'),
    ])
    def test_chargedの遅れた保存でも返金済みや完了でない支払いは支払い済みにしない(self, payment):
        """charged の記録済み支払いを遅れて保存するとき、返金済み・COMPLETED でない・金額違い・取得失敗なら保存せず 502 と通知になること。"""
        sb, http, resend = _env(None, payment)
        _seed(sb, 'charged', square_order_id='sq-order-1', square_payment_id='pay-5')
        resp = _send(sb, http, resend)
        assert resp.status_code == 502
        assert 'attempt_save_order' not in _rpc_names(sb) and 'attempt_release_stock' not in _rpc_names(sb)
        assert sb.attempts.rows[CID_A]['status'] == 'charged'
        assert len(_critical_subjects(resend)) == 1

    def test_返金額0のrefunded_moneyは支払い済みとして扱う(self):
        """refunded_money の金額が 0 なら返金なしなので、支払い済みとして保存できること。"""
        sb, http, resend = _env(_sq_order('OPEN', _PAID_TENDER), _sq_payment(refunded=0))
        _seed(sb, 'uncertain', square_order_id='sq-order-1')
        assert _send(sb, http, resend).status_code == 200

    def test_uncertainで未払いなら取り消しを確認して新しいキーで再決済する(self):
        """OPEN・tenders なしなら取り消し、再取得で CANCELED を確認してから在庫を 1 度戻し、attempt_no+1 の別のキーで再決済すること。"""
        sb, http, resend = _env([_sq_order('OPEN', []), _sq_order('CANCELED', [])])
        _seed(sb, 'uncertain', square_order_id='sq-order-1')
        resp = _send(sb, http, resend)
        assert resp.status_code == 200
        assert http.put.call_count == 1
        assert _rpc_names(sb) == ['attempt_advance', 'attempt_reserve_stock', 'attempt_save_order']
        order_key, pay_key = _keys(http)
        assert order_key == str(uuid.uuid5(_NS, f'{CID_A}:order:2'))
        assert pay_key == str(uuid.uuid5(_NS, f'{CID_A}:payment:2'))
        row = sb.attempts.rows[CID_A]
        assert row['attempt_no'] == 2 and row['status'] == 'completed'
        # 戻した 1 つ分と、新しく確保した 1 つ分で、在庫は 4 のまま（二重に戻らない）
        assert sb.attempts.stock['product-1'] == 4

    def test_取り消し済みの注文は取り消しを送らず新しい試行に進む(self):
        """Square の注文が既に CANCELED で tenders が空なら、取り消しの PUT は送らず、新しい試行に進むこと。"""
        sb, http, resend = _env(_sq_order('CANCELED', []))
        _seed(sb, 'uncertain', square_order_id='sq-order-1')
        resp = _send(sb, http, resend)
        assert resp.status_code == 200
        assert http.put.call_count == 0
        assert sb.attempts.rows[CID_A]['attempt_no'] == 2

    def test_取り消しに失敗してOPENのままなら新しい試行に進まない(self):
        """取り消しが失敗して再取得でも OPEN なら、旧決済が成立しうるので在庫を戻さず・再決済せず、502 と通知になること。"""
        sb, http, resend = _env(_sq_order('OPEN', []))
        http.put.side_effect = Exception('cancel failed')
        _seed(sb, 'uncertain', square_order_id='sq-order-1')
        resp = _send(sb, http, resend)
        assert resp.status_code == 502
        http.post.assert_not_called()
        assert 'attempt_release_stock' not in _rpc_names(sb)
        row = sb.attempts.rows[CID_A]
        assert row['status'] == 'uncertain' and row['attempt_no'] == 1 and row['stock_state'] == 'reserved'
        assert len(_critical_subjects(resend)) == 1

    def test_取り消しの競合で支払いが成立していれば支払い済みとして保存する(self):
        """取り消し中に旧決済が成立し、再取得で tenders が付いていたら、確認できれば支払い済みとして保存すること。"""
        sb, http, resend = _env([_sq_order('OPEN', []), _sq_order('COMPLETED', _PAID_TENDER)], _sq_payment())
        _seed(sb, 'uncertain', square_order_id='sq-order-1')
        resp = _send(sb, http, resend)
        assert resp.status_code == 200
        http.post.assert_not_called()
        assert 'attempt_release_stock' not in _rpc_names(sb)
        assert sb.attempts.saved[0][0]['square_payment_id'] == 'pay-7'

    def test_FAILEDのtenderと有効なtenderが同時に見えても元の支払いIDで保存する(self):
        """復旧時の注文に FAILED の tender と card_details の無い有効な tender が見えるとき、取り消し・在庫戻し・新しい決済をせず元の支払い ID で保存すること。"""
        tenders = [{'id': 't-failed', 'card_details': {'status': 'FAILED'}}, {'id': 't-ok', 'payment_id': 'pay-7'}]
        sb, http, resend = _env(_sq_order('OPEN', tenders), _sq_payment())
        _seed(sb, 'uncertain', square_order_id='sq-order-1')
        resp = _send(sb, http, resend)
        assert resp.status_code == 200
        http.put.assert_not_called()
        http.post.assert_not_called()
        assert 'attempt_release_stock' not in _rpc_names(sb)
        assert sb.attempts.saved[0][0]['square_payment_id'] == 'pay-7'
        assert sb.attempts.stock['product-1'] == 4

    def test_VERSION_MISMATCHで断られたあと最新の注文に有効なtenderがあれば再試行せず支払い済みとして保存する(self):
        """最初の取り消しが VERSION_MISMATCH で断られ、最新の注文に有効な tender が見えたら、PUT は 1 回だけで在庫を戻さず支払い済みとして保存すること。"""
        def order(state, version, tenders):
            return _fake_response(True, {'order': {'id': 'sq-order-1', 'state': state, 'version': version, 'tenders': tenders}})
        sb, http, resend = _env([order('OPEN', 3, []), order('OPEN', 4, _PAID_TENDER), order('COMPLETED', 4, _PAID_TENDER)],
                                _sq_payment())
        http.put.side_effect = None
        http.put.return_value = _fake_response(False, {'errors': [{'code': 'VERSION_MISMATCH'}]}, 400)
        _seed(sb, 'uncertain', square_order_id='sq-order-1')
        resp = _send(sb, http, resend)
        assert resp.status_code == 200
        assert http.put.call_count == 1
        http.post.assert_not_called()
        assert 'attempt_release_stock' not in _rpc_names(sb)
        assert sb.attempts.saved[0][0]['square_payment_id'] == 'pay-7'

    def test_戻し済みの試行の再送で在庫は二重に戻らない(self):
        """在庫を戻し済み（released）の試行で未払いが確認されても、在庫を再度戻さず（release は何もしない）新しい試行に進むこと。"""
        sb, http, resend = _env(_sq_order('CANCELED', []))
        _seed(sb, 'uncertain', square_order_id='sq-order-1', stock_state='released')
        sb.attempts.stock['product-1'] = 5
        resp = _send(sb, http, resend)
        assert resp.status_code == 200
        # 戻し（何もしない）+ 新しい確保 1 つ分
        assert sb.attempts.stock['product-1'] == 4

    def test_failedなら試行の番号を1増やして進む(self):
        """failed（在庫は戻し済み）の行は attempt_no+1 の processing に進み、別の Square キーで確保・決済すること。"""
        sb, http, resend = _env()
        _seed(sb, 'failed', square_order_id='old-order', snapshot=None, stock_state='released')
        sb.attempts.stock['product-1'] = 5
        resp = _send(sb, http, resend)
        assert resp.status_code == 200
        assert _rpc_names(sb) == ['attempt_advance', 'attempt_reserve_stock', 'attempt_save_order']
        http.get.assert_not_called()
        assert _keys(http)[0] == str(uuid.uuid5(_NS, f'{CID_A}:order:2'))
        assert sb.attempts.rows[CID_A]['attempt_no'] == 2

    def test_failedで在庫の戻し漏れがあれば新しい試行の前に戻す(self):
        """failed でも stock_state が reserved のまま（返却の呼び出しだけ失敗した）なら、新しい試行の前に 1 度だけ戻すこと。"""
        sb, http, resend = _env()
        _seed(sb, 'failed', stock_state='reserved')
        resp = _send(sb, http, resend)
        assert resp.status_code == 200
        assert _rpc_names(sb)[:2] == ['attempt_advance', 'attempt_reserve_stock']
        assert sb.attempts.stock['product-1'] == 4

    def test_照会に失敗したら502で状態と在庫を保ち通知する(self):
        """照会が失敗したら 502 の固定文言。uncertain のまま・在庫は戻さず、個人情報なしで CRITICAL 通知を出すこと。"""
        sb, http, resend = _env(Exception('network'))
        _seed(sb, 'uncertain', square_order_id='sq-order-1', attempt_no=3)
        resp = _send(sb, http, resend)
        assert resp.status_code == 502
        assert '決済の確認中' in resp.json()['detail']
        assert sb.attempts.rows[CID_A]['status'] == 'uncertain'
        assert _rpc_names(sb) == []
        http.post.assert_not_called()
        assert _critical_subjects(resend) == ['[ei8ht plants] CRITICAL: 決済結果不明（再送）']
        text = resend.Emails.send.call_args_list[0].args[0]['text']
        assert CID_A[:8] in text and 'sq-order-1' in text and '3' in text
        assert 'test@example.com' not in text and 'テスト太郎' not in text

    @pytest.mark.parametrize('status,updated', [('uncertain', None), ('processing', 10)])
    def test_Square注文IDが無ければ決済は行われていないので在庫を戻して新しい試行に進む(self, status, updated):
        """square_order_id の保存は決済の前提なので、それが無い uncertain・5 分超の processing は未決済と確定し、
        在庫を 1 度戻して attempt_no+1 の新しい試行に進み（502 のまま固まらない）、成功すること。"""
        sb, http, resend = _env()
        fields = {'updated_at': _ago(updated)} if updated else {}
        _seed(sb, status, **fields)
        resp = _send(sb, http, resend)
        assert resp.status_code == 200
        http.get.assert_not_called()
        assert _rpc_names(sb) == ['attempt_advance', 'attempt_reserve_stock', 'attempt_save_order']
        assert sb.attempts.rows[CID_A]['attempt_no'] == 2
        assert sb.attempts.stock['product-1'] == 4
        assert _critical_subjects(resend) == []

    def test_chargedでSquare注文IDが無ければ新しい試行には進まない(self):
        """charged は支払い済みの記録なので、注文 ID が無くても未決済とは扱わず 502 になること。"""
        sb, http, resend = _env()
        _seed(sb, 'charged')
        resp = _send(sb, http, resend)
        assert resp.status_code == 502
        assert 'attempt_release_stock' not in _rpc_names(sb)

    def test_在庫が返却済みなら未払い確認済みとして新しい試行に進む(self):
        """返却のあと新しい試行に進む前に止まった行（released・snapshot なし）は、照会せず新しい試行に進むこと。"""
        sb, http, resend = _env()
        _seed(sb, 'uncertain', square_order_id='sq-order-1', snapshot=None, stock_state='released')
        sb.attempts.stock['product-1'] = 5
        resp = _send(sb, http, resend)
        assert resp.status_code == 200
        http.get.assert_not_called()
        assert sb.attempts.rows[CID_A]['attempt_no'] == 2
        assert sb.attempts.stock['product-1'] == 4

    def test_state不明の応答は502(self):
        """state が読めない（DRAFT など）照会結果は不明扱いで 502 になること。"""
        sb, http, resend = _env(_sq_order('DRAFT'))
        _seed(sb, 'uncertain', square_order_id='sq-order-1')
        assert _send(sb, http, resend).status_code == 502
        assert 'attempt_release_stock' not in _rpc_names(sb)


class TestAttemptRaces:
    def test_failedの競合に負けたら在庫を確保せず429(self):
        """failed から進める条件付き更新に負けた要求は、在庫を確保せず Square にも触れず 429 になること。"""
        sb, http, resend = _env()
        _seed(sb, 'failed', stock_state='released', snapshot=None)
        sb.attempts.lose_advance = True
        resp = _send(sb, http, resend)
        assert resp.status_code == 429
        assert 'attempt_reserve_stock' not in _rpc_names(sb)
        http.post.assert_not_called()

    def test_未払い確定の競合に負けたら再確保せず429(self):
        """未払い確定のあと新しい試行に進む更新に負けた要求は、再確保せず・Square の決済に進まず 429 になること。"""
        sb, http, resend = _env(_sq_order('CANCELED', []))
        _seed(sb, 'uncertain', square_order_id='sq-order-1')
        sb.attempts.lose_advance = True
        resp = _send(sb, http, resend)
        assert resp.status_code == 429
        assert 'attempt_reserve_stock' not in _rpc_names(sb)
        http.post.assert_not_called()

    def test_主キー挿入で負けた要求は429で在庫を確保しない(self):
        """同時送信で挿入に負けた（先の行が processing で新しい）要求は 429 で、在庫を確保しないこと。"""
        sb, http, resend = _env()
        _seed(sb, 'processing', stock_state='none', snapshot=None)
        resp = _send(sb, http, resend)
        assert resp.status_code == 429
        assert 'attempt_reserve_stock' not in _rpc_names(sb)
        # 先に読み、行があったので insert せずに既存の行で分岐する
        assert sb.attempts.calls[0][0] == 'select'
        assert 'insert' not in [c[0] for c in sb.attempts.calls]

    def test_releaseを二重に呼んでも在庫は1度しか戻らない_競合の再現(self):
        """確定失敗の後始末のあと、同じ試行の release をもう一度呼んでも在庫が二重に戻らないこと（DB 関数の再現）。"""
        sb, _, resend = _env()
        http = _make_scripted_http([_fake_response(False, _DECLINED, 402)])
        assert _send(sb, http, resend).status_code == 402
        assert sb.attempts.stock['product-1'] == 5
        assert sb.attempts.rpc('attempt_release_stock', {'p_checkout_id': CID_A, 'p_attempt_no': 1}).execute().data is False
        assert sb.attempts.stock['product-1'] == 5

    def test_注文ID保存の直前で止まった元の要求Aが先にIDを保存したら再送Bは進めず429(self):
        """再送 B が square_order_id 無しの行を読んだ直後に、元の要求 A が ID を保存すると、B の次の試行への遷移は
        行ロック下の再確認で拒否され（429）、B は別のキーで決済に進まず、在庫も戻さないこと。"""
        sb, http, resend = _env()
        _seed(sb, 'processing', updated_at=_ago(10))
        sb.attempts.before_rpc['attempt_advance'] = lambda: sb.attempts.rows[CID_A].update(square_order_id='sq-order-1')
        resp = _send(sb, http, resend)
        assert resp.status_code == 429
        http.post.assert_not_called()
        assert 'attempt_reserve_stock' not in _rpc_names(sb)
        row = sb.attempts.rows[CID_A]
        assert row['attempt_no'] == 1 and row['stock_state'] == 'reserved' and sb.attempts.stock['product-1'] == 4

    def test_在庫が戻された後の保存は新規に保存せずCRITICAL通知と500(self):
        """支払い済みでも、注文が無く在庫が reserved でない（手動返却などで戻された後）なら、保存せず（orders を作らず）、
        管理者に CRITICAL を通知して 500 にし、status は charged のままであること。"""
        sb, http, resend = _env(None, _sq_payment())
        _seed(sb, 'charged', square_order_id='sq-order-1', square_payment_id='pay-5', stock_state='released')
        resp = _send(sb, http, resend)
        assert resp.status_code == 500
        assert sb.attempts.saved == []
        assert sb.attempts.rows[CID_A]['status'] == 'charged'
        assert _critical_subjects(resend) == ['[ei8ht plants] CRITICAL: 課金済みだが在庫が戻されている']
        text = resend.Emails.send.call_args_list[0].args[0]['text']
        assert '取り消し済みで支払いが無いことを必ず確認' in text

    def test_競合で採用した既存注文に明細が無ければ完了にせず500と通知(self):
        """別経路が注文本体だけ保存して止まっているとき、保存の競合で既存 ID が返っても、明細が無ければ成功にせず、
        試行を completed にせず、明細欠落の CRITICAL 通知と 500 になること。"""
        sb, http, resend = _env()
        sb.attempts.orders[CID_A] = 'order-body-only'
        sb.attempts.no_items_orders.add(CID_A)
        sb.items_exec.return_value.data = []
        resp = _send(sb, http, resend)
        assert resp.status_code == 500
        row = sb.attempts.rows[CID_A]
        assert row['status'] == 'charged' and row['stock_state'] == 'reserved' and row['snapshot'] is not None
        assert _critical_subjects(resend) == ['[ei8ht plants] CRITICAL: 注文の明細欠落']

    def test_別経路が先に保存した注文と競合したらこの試行の在庫を戻しメールは送らない(self):
        """保存の時点で別経路が同じ購入の注文を保存済みなら、DB 関数が先の注文 ID を返し、この試行の確保中の在庫を
        同じ関数内で戻して released にし、確認メール・管理者通知は送らない（created=false）こと。"""
        sb, http, resend = _env()
        sb.attempts.orders[CID_A] = 'order-by-other'
        resp = _send(sb, http, resend)
        assert resp.json() == {'order_id': 'order-by-other'}
        row = sb.attempts.rows[CID_A]
        assert row['stock_state'] == 'released' and row['snapshot'] is None and row['status'] == 'completed'
        assert sb.attempts.stock['product-1'] == 5
        assert 'attempt_release_stock' not in _rpc_names(sb)
        resend.Emails.send.assert_not_called()

    def test_先に保存済みのsoldの試行は在庫に触らずメールも送らない(self):
        """再送が先に保存して sold になったあとに、charged の記録から保存しようとしても、在庫は減ったまま
        （売れた分が戻らない）で、メールも送らないこと。"""
        sb, http, resend = _env(None, _sq_payment())
        _seed(sb, 'charged', square_order_id='sq-order-1', square_payment_id='pay-5', stock_state='sold')
        sb.attempts.orders[CID_A] = 'order-by-resend'
        sb.attempts.stock['product-1'] = 4  # 売れた分（先に保存した処理が確定済み）
        resp = _send(sb, http, resend)
        assert resp.json() == {'order_id': 'order-by-resend'}
        assert sb.attempts.stock['product-1'] == 4
        resend.Emails.send.assert_not_called()

    def test_新しく保存した処理だけが確認メールと管理者通知を送る(self):
        """注文を新しく保存した（created=true）処理は、購入者への確認メールと管理者通知を送ること。"""
        sb, http, resend = _env()
        assert _send(sb, http, resend).status_code == 200
        subjects = [c.args[0]['subject'] for c in resend.Emails.send.call_args_list]
        assert len(subjects) == 2 and not any('CRITICAL' in x for x in subjects)

    def test_遅れた更新はcompletedを巻き戻さない(self):
        """遷移元の status を条件にするので、completed になった行を、遅れて来た uncertain の記録が書き換えないこと。"""
        from unittest.mock import patch
        from app.routes.orders import _attempt_mark
        sb, _, _ = _env()
        sb.attempts.seed(CID_A, status='completed', order_id='order-1')
        with patch('app.routes.orders.admin_supabase', sb):
            _attempt_mark(CID_A, 1, {'status': 'uncertain'}, ('processing',))
        assert sb.attempts.rows[CID_A]['status'] == 'completed'

    def test_releaseを二重に呼んでも在庫は1度しか戻らない(self):
        """確定失敗の後始末のあと、同じ試行の release をもう一度呼んでも在庫が二重に戻らないこと（DB 関数の再現）。"""
        sb, _, resend = _env()
        http = _make_scripted_http([_fake_response(False, _DECLINED, 402)])
        assert _send(sb, http, resend).status_code == 402
        assert sb.attempts.stock['product-1'] == 5
        assert sb.attempts.rpc('attempt_release_stock', {'p_checkout_id': CID_A, 'p_attempt_no': 1}).execute().data is False
        assert sb.attempts.stock['product-1'] == 5


class TestReleaseFailure:
    def test_カード拒否後に返却が失敗したらfailedにせず通知し402を返す(self):
        """カード拒否のあと返却が失敗したら、status を failed にせず（在庫は reserved のまま）、402 は従来どおり返し、
        管理者に『在庫の返却に失敗』を個人情報なしで通知し、通知に管理画面で在庫を足す案内を含めないこと。"""
        sb, _, resend = _env()
        sb.attempts.rpc_errors['attempt_release_stock'] = Exception('rpc down')
        http = _make_scripted_http([_fake_response(False, _DECLINED, 402)])
        resp = _send(sb, http, resend)
        assert resp.status_code == 402
        row = sb.attempts.rows[CID_A]
        assert row['status'] == 'processing' and row['stock_state'] == 'reserved'
        assert 'failed' not in sb.attempts.statuses()
        assert _critical_subjects(resend) == ['[ei8ht plants] CRITICAL: 在庫の返却に失敗']
        text = resend.Emails.send.call_args_list[0].args[0]['text']
        assert CID_A[:8] in text and 'sq-order-1' in text and 'attempt_release_stock' in text
        assert 'test@example.com' not in text and 'テスト太郎' not in text
        assert '在庫を戻してください' not in text

    def test_返却に失敗した試行は再送の照会で在庫を戻して新しい試行に進む(self):
        """返却に失敗して processing・reserved のまま残った試行は、5 分後の再送で Square の取り消しを確かめ、
        在庫を戻して attempt_no+1 の新しい試行で成功すること。"""
        sb, http1, resend = _env(_sq_order('CANCELED', []))
        sb.attempts.rpc_errors['attempt_release_stock'] = Exception('rpc down')
        http = _make_scripted_http([_fake_response(False, _DECLINED, 402)])
        assert _send(sb, http, resend).status_code == 402
        # 5 分が経ち、返却の不具合が直った状況での再送（Square の注文は取り消し済みと返る）
        sb.attempts.rpc_errors.clear()
        sb.attempts.rows[CID_A]['updated_at'] = _ago(10)
        http2 = _make_scripted_http([_ok_payment()])
        http2.get.side_effect = http1.get.side_effect
        resp = _send(sb, http2, resend)
        assert resp.status_code == 200
        assert sb.attempts.rows[CID_A]['attempt_no'] == 2
        assert sb.attempts.stock['product-1'] == 4


class TestAttemptTableError:
    def test_挿入のDBエラーは決済前に500(self):
        """checkout_attempts が使えない（表が無いなど）ときは、在庫も Square も触らず 500 で止まること。"""
        sb, http, resend = _env()
        sb.attempts.fail_with = Exception('relation "checkout_attempts" does not exist')
        resp = _send(sb, http, resend)
        assert resp.status_code == 500
        http.post.assert_not_called()
        assert _rpc_names(sb) == []

    def test_読み取りのDBエラーも決済前に500(self):
        """重複のあとの読み取りが失敗したときも 500 で、在庫・Square に触れないこと。"""
        sb, http, resend = _env()
        _seed(sb, 'failed')
        sb.attempts.fail_with = Exception('select failed')
        sb.attempts.fail_ops = {'select'}
        resp = _send(sb, http, resend)
        assert resp.status_code == 500
        http.post.assert_not_called()
        assert _rpc_names(sb) == []

    def test_旧注文の照会エラーは試行の行も作らず決済に進まない(self):
        """orders.checkout_id の照会がエラー（030 だけ適用で 029 が無い場合を含む）なら、試行の行を作らず 500 で決済に進まないこと。"""
        sb, http, resend = _env()
        sb.orders_exec.side_effect = Exception('column orders.checkout_id does not exist')
        resp = _send(sb, http, resend)
        assert resp.status_code == 500
        assert sb.attempts.rows == {}
        http.post.assert_not_called()
        assert _rpc_names(sb) == []

    def test_failedからの再送でも旧注文の照会エラーなら決済に進まない(self):
        """failed の行があっても、再送のたびに旧注文を照会し、エラーなら新しい試行に進まず（attempt_no を進めず）500 になること。"""
        sb, http, resend = _env()
        _seed(sb, 'failed', stock_state='released', snapshot=None)
        sb.orders_exec.side_effect = Exception('orders lookup failed')
        resp = _send(sb, http, resend)
        assert resp.status_code == 500
        assert sb.attempts.rows[CID_A]['attempt_no'] == 1
        http.post.assert_not_called()

    def test_旧注文が別の内容なら409で注文番号を返さない(self):
        """試行の行が無い旧注文でも、保存済みの明細・都道府県が今回の内容と違えば 409 で、注文番号を返さないこと。"""
        sb, http, resend = _env(existing_order='order-legacy-secret')
        sb.items_exec.return_value.data = [{'product_id': 'someone-else', 'quantity': 1}]
        resp = _send(sb, http, resend)
        assert resp.status_code == 409
        assert 'order-legacy-secret' not in resp.text
        assert sb.attempts.rows == {}


class TestPrecheckInterleave:
    """送料の事前チェックが失敗している間に、別タブが同じ購入を先に進めたときの扱い。"""

    @pytest.mark.parametrize('failure', [
        HTTPException(409, {'code': 'shipping_fee_changed', 'shipping_fee': 1530}),
        HTTPException(503, 'unavailable'),
    ])
    def test_送料照合の失敗の間に別タブが完了させたら既存の注文を返す(self, failure):
        """事前チェックが 409/503 で失敗する間に別タブが completed にした場合、失敗ではなく既存の注文を返し、再決済しないこと。"""
        sb, http, resend = _env()
        sb.orders_exec.return_value.data = [{'id': 'order-existing', 'prefecture': '東京都'}]

        def fail_after_other_tab(_body):
            """送料の照合の最中に別タブが完了させた状態を作ってから、失敗を投げる。"""
            # 1. 別タブが先に完了させた行を入れる
            sb.attempts.seed(CID_A, fingerprint=_fp(), status='completed', order_id='order-existing')
            # 2. 照合の失敗を投げる
            raise failure

        with patch('app.routes.orders._resolve_shipping_fee', side_effect=fail_after_other_tab):
            resp = _send(sb, http, resend)
        assert resp.status_code == 200 and resp.json() == {'order_id': 'order-existing'}
        http.post.assert_not_called()
        assert _rpc_names(sb) == []

    def test_行が無いままなら送料照合の失敗をそのまま返す(self):
        """事前チェックが失敗し、行も作られていなければ、従来どおり 409 を返し、行を作らないこと。"""
        sb, http, resend = _env()
        failure = HTTPException(409, {'code': 'shipping_fee_changed', 'shipping_fee': 1530})
        with patch('app.routes.orders._resolve_shipping_fee', side_effect=failure):
            resp = _send(sb, http, resend)
        assert resp.status_code == 409 and resp.json()['detail']['code'] == 'shipping_fee_changed'
        assert sb.attempts.rows == {}
        http.post.assert_not_called()
