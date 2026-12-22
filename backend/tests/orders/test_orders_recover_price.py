"""前回の注文の確認窓口（POST /api/orders/recover）と、商品価格の照合（expected_subtotal）のテスト。

対象: backend/app/routes/orders.py の recover_order・_judge_existing_attempt・_resolve_attempt（allow_advance=False）・
_resolve_fee_and_price・_check_subtotal。
Square・DB・メールはすべてモック。checkout_attempts と attempt_* の DB 関数は tests/orders/_attempts_fake.py の
メモリ上の再現を使う。本番には接続しない。
"""
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from app.main import app
from app.routes import orders as orders_module
from app.routes.orders import MAX_ORDER_SUBTOTAL
from app.routes.shipping import ShippingRatesUnavailable
from tests.orders.test_orders_attempts import (
    _PAID_TENDER, _TOKYO_60, _TOTAL, _ago, _env, _fp, _send, _seed, _sq_order, _sq_payment,
)
from tests.orders.test_orders_checkout_id import CID_A, _body
from tests.orders.test_orders_hardening import _post_order, _rpc_names
from tests.orders.test_orders_square_retry import _critical_subjects

# 変数の内容: _NO_PENDING: recover で確認できる注文が無いときの 404 の detail（仕様どおりの固定値）。
_NO_PENDING = {'code': 'checkout_sealed', 'message': '確認できる注文はありません。新しい購入手続きでご注文ください。'}
# 変数の内容: _UNAVAILABLE: recover でいまは状況を確認できないときの 503 の detail（仕様どおりの固定値）。
_UNAVAILABLE = {'code': 'recover_unavailable', 'message': 'いまは注文の状況を確認できません。時間をおいてもう一度お試しください。'}
# 変数の内容: _PRICE_MESSAGE: price_changed の 409 の文言（仕様どおりの固定値）。
_PRICE_MESSAGE = '商品の価格が変わりました。最新の価格をご確認のうえ、もう一度お試しください。'


def _recover(sb, http, resend=None, checkout_id: object = CID_A):
    """前回の注文の確認窓口を呼ぶ（DB・Square・メールはモック）。

    Args:
        sb: admin_supabase のモック
        http: requests（http）のモック
        resend: メール送信のモック（省略時は新しいもの）
        checkout_id: 送る checkout_id

    Returns:
        応答（サーバー例外は応答として受ける）
    """
    # 1. 通知を有効にして POST /api/orders/recover を呼ぶ
    with patch('app.routes.orders.admin_supabase', sb), \
         patch('app.routes.orders.http', http), \
         patch('app.mail.resend', resend or MagicMock()), \
         patch('app.routes.orders.SQUARE_ACCESS_TOKEN', 'test-token'), \
         patch('app.routes.orders.RESEND_API_KEY', 'k'), \
         patch('app.routes.orders.CONTACT_TO_EMAIL', 'admin@example.com'):
        return TestClient(app, raise_server_exceptions=False).post('/api/orders/recover', json={'checkout_id': checkout_id})


def _no_price_or_shipping_reads():
    """送料表・商品の価格・送料の計算を読んだら失敗にするパッチをまとめて返す（recover は読まないことの確認用）。

    Returns:
        with に渡すパッチの一覧
    """
    # 1. 送料の計算・送料表の読み込み・商品の読み込みを、呼ばれたら AssertionError にする
    fail = AssertionError('recover では呼ばれてはいけない')
    return [
        patch('app.routes.orders._resolve_shipping_fee', side_effect=fail),
        patch('app.routes.orders.get_shipping_rates', side_effect=fail),
        patch('app.routes.orders._load_products', side_effect=fail),
        patch('app.routes.orders._resolve_fee_and_price', side_effect=fail),
    ]


def _table_names(sb) -> list[str]:
    """admin_supabase.table に渡された表の名前を順に返す。

    Args:
        sb: admin_supabase のモック

    Returns:
        表の名前のリスト
    """
    # 1. 呼び出しの記録から表の名前を拾う
    return [c.args[0] for c in sb.table.call_args_list]


def _square_writes(http) -> list[str]:
    """Square に送った書き込み（POST）の URL を返す（注文作成・支払いが無いことの確認用）。

    Args:
        http: requests（http）のモック

    Returns:
        POST した URL のリスト
    """
    # 1. post の呼び出しの記録から URL を拾う
    return [c.args[0] for c in http.post.call_args_list]


class TestRecover:
    """POST /api/orders/recover の各分岐。"""

    def test_行が無ければ404でno_pending_order(self):
        """試行の行が無ければ 404 で detail が no_pending_order になり、行を作らず Square にも触れないこと。"""
        sb, http, resend = _env()
        resp = _recover(sb, http, resend)
        assert resp.status_code == 404
        assert resp.json()['detail'] == _NO_PENDING
        assert sb.attempts.rows[CID_A]['status'] == 'blocked'
        http.post.assert_not_called()
        http.get.assert_not_called()

    def test_completedなら既存の注文を返す(self):
        """completed の行なら、保存済みの注文 ID を POST /api/orders の成功と同じ形で返し、決済しないこと。"""
        sb, http, resend = _env(existing_order='order-existing')
        sb.attempts.seed(CID_A, fingerprint=_fp(), status='completed', order_id='order-existing', stock_state='sold')
        resp = _recover(sb, http, resend)
        assert resp.status_code == 200 and resp.json() == {'order_id': 'order-existing'}
        http.post.assert_not_called()
        assert _rpc_names(sb) == []

    def test_completedで明細が無ければ500で通知する(self):
        """completed だが明細が無い注文は、購入者が分からなくても通知して 500 にし、成功扱いにしないこと。"""
        sb, http, resend = _env(existing_order='order-existing')
        sb.items_exec.return_value.data = []
        sb.attempts.seed(CID_A, fingerprint=_fp(), status='completed', order_id='order-existing', stock_state='sold')
        resp = _recover(sb, http, resend)
        assert resp.status_code == 500
        assert _critical_subjects(resend) == ['[ei8ht plants] CRITICAL: 注文の明細欠落']

    def test_処理中なら429(self):
        """5 分以内の processing は 429 で、状態を変えず Square にも触れないこと。"""
        sb, http, resend = _env()
        _seed(sb, 'processing', square_order_id='sq-order-1')
        resp = _recover(sb, http, resend)
        assert resp.status_code == 429
        assert sb.attempts.rows[CID_A]['status'] == 'processing'
        http.get.assert_not_called()
        http.post.assert_not_called()

    def test_chargedは送料も価格も読まずに復旧して保存する(self):
        """charged（決済済み・保存失敗）は、送料表・商品を読まず、新しい決済もせず、GetPayment で確かめて snapshot で保存すること。"""
        sb, http, resend = _env(None, _sq_payment())
        _seed(sb, 'charged', square_order_id='sq-order-1', square_payment_id='pay-7')
        patches = _no_price_or_shipping_reads()
        for p in patches:
            p.start()
        try:
            resp = _recover(sb, http, resend)
        finally:
            for p in patches:
                p.stop()
        assert resp.status_code == 200
        # 2026-12-23 のポイント機能で応答に points_awarded・points_used・total が増えた。キーの追加を許し、order_id と合計を確かめる
        body = resp.json()
        assert body['order_id'] == sb.attempts.rows[CID_A]['order_id']
        assert body['total'] == _TOTAL and body['points_used'] == 0 and body['points_awarded'] == 0
        assert sb.attempts.rows[CID_A]['status'] == 'completed'
        assert sb.attempts.saved[0][0]['square_payment_id'] == 'pay-7'
        assert sb.attempts.saved[0][0]['total'] == _TOTAL
        assert _square_writes(http) == []
        assert 'products' not in _table_names(sb)
        assert 'attempt_advance' not in _rpc_names(sb)

    def test_送料表が503でもchargedを復旧できる(self):
        """送料表の読み込みが障害（ShippingRatesUnavailable）でも、recover は charged の注文を保存できること。"""
        sb, http, resend = _env(None, _sq_payment())
        _seed(sb, 'charged', square_order_id='sq-order-1', square_payment_id='pay-7')
        with patch('app.routes.orders.get_shipping_rates', side_effect=ShippingRatesUnavailable()):
            resp = _recover(sb, http, resend)
        assert resp.status_code == 200
        assert sb.attempts.rows[CID_A]['status'] == 'completed'

    def test_uncertainで支払い済みならsnapshotで保存する(self):
        """uncertain で Square の注文に支払いが付いていて GetPayment で確かめられたら、新しい決済をせず保存すること。"""
        sb, http, resend = _env(_sq_order('COMPLETED', _PAID_TENDER), _sq_payment())
        _seed(sb, 'uncertain', square_order_id='sq-order-1')
        resp = _recover(sb, http, resend)
        assert resp.status_code == 200
        assert sb.attempts.rows[CID_A]['status'] == 'completed'
        assert _square_writes(http) == []

    def test_指紋は照合しない(self):
        """入力が checkout_id だけなので、行の指紋が何であっても snapshot を正として復旧すること。"""
        sb, http, resend = _env(None, _sq_payment())
        _seed(sb, 'charged', square_order_id='sq-order-1', square_payment_id='pay-7', fingerprint='other-fingerprint')
        resp = _recover(sb, http, resend)
        assert resp.status_code == 200

    def test_支払いを確認できなければ502(self):
        """uncertain で支払いを確かめられない（GetPayment の金額が違う）ときは、既存と同じ 502 で状態は uncertain のままにすること。"""
        sb, http, resend = _env(_sq_order('COMPLETED', _PAID_TENDER), _sq_payment(amount=1))
        _seed(sb, 'uncertain', square_order_id='sq-order-1')
        resp = _recover(sb, http, resend)
        assert resp.status_code == 502
        assert sb.attempts.rows[CID_A]['status'] == 'uncertain'
        assert 'attempt_save_order' not in _rpc_names(sb)

    @pytest.mark.parametrize('status, updated_at', [('uncertain', None), ('processing', 10)])
    def test_square注文が取り消し済みなら在庫を戻してfailedにし404(self, status, updated_at):
        """uncertain（または 5 分を過ぎた processing）で Square の注文が取り消し済み・支払いなしなら、
        在庫を attempt_release_stock で 1 度だけ戻して failed に確定し、404 no_pending_order。attempt_advance は呼ばず、試行の番号も変えないこと。"""
        sb, http, resend = _env(_sq_order('CANCELED'))
        extra = {'updated_at': _ago(updated_at)} if updated_at else {}
        _seed(sb, status, square_order_id='sq-order-1', **extra)
        resp = _recover(sb, http, resend)
        assert resp.status_code == 404 and resp.json()['detail'] == _NO_PENDING
        row = sb.attempts.rows[CID_A]
        assert row['attempt_no'] == 1 and row['status'] == 'blocked' and row['stock_state'] == 'released'
        assert row['snapshot'] is None
        assert sb.attempts.stock['product-1'] == 5
        assert _rpc_names(sb) == ['attempt_release_stock', 'attempt_seal_recovery']
        assert _square_writes(http) == []

    def test_OPENなら取り消して確認できたら在庫を戻す(self):
        """uncertain で Square の注文が OPEN なら、既存の復旧と同じく取り消し、取り消し済みを確かめてから在庫を戻して failed にすること。"""
        sb, http, resend = _env([_sq_order('OPEN'), _sq_order('CANCELED')])
        _seed(sb, 'uncertain', square_order_id='sq-order-1')
        resp = _recover(sb, http, resend)
        assert resp.status_code == 404
        assert http.put.call_count == 1
        assert sb.attempts.rows[CID_A]['status'] == 'blocked'
        assert sb.attempts.stock['product-1'] == 5

    def test_取り消し済みのあとのPOSTは新しい試行に進み二重に戻さない(self):
        """recover で在庫を戻して failed にしたあと、同じ checkout_id の POST /api/orders は既存どおり新しい試行（2 回目）で決済し、
        在庫は二重に戻らない（返却 1 回・確保 1 回で 5 → 4）こと。"""
        sb, http, resend = _env(_sq_order('CANCELED'))
        _seed(sb, 'uncertain', square_order_id='sq-order-1')
        assert _recover(sb, http, resend).status_code == 404
        assert sb.attempts.stock['product-1'] == 5
        resp = _send(sb, http, resend)
        assert resp.status_code == 409
        row = sb.attempts.rows[CID_A]
        assert row['attempt_no'] == 1 and row['status'] == 'blocked'
        assert sb.attempts.stock['product-1'] == 5
        assert _rpc_names(sb).count('attempt_release_stock') == 1

    def test_recoverを2回呼んでも在庫を二重に戻さない(self):
        """取り消し済みの試行で recover を 2 回呼んでも、2 回目は failed なので照会も返却もせず 404、在庫は 1 回分しか戻らないこと。"""
        sb, http, resend = _env(_sq_order('CANCELED'))
        _seed(sb, 'uncertain', square_order_id='sq-order-1')
        assert _recover(sb, http, resend).status_code == 404
        assert _recover(sb, http, resend).status_code == 404
        assert sb.attempts.stock['product-1'] == 5
        assert _rpc_names(sb) == ['attempt_release_stock', 'attempt_seal_recovery', 'attempt_seal_recovery']

    def test_在庫の返却に失敗したらfailedにせず通知して503(self):
        """attempt_release_stock の呼び出しが失敗したら、status を failed にせず（在庫は確保中のまま）管理者に通知し、
        404（再注文の案内）ではなく 503 recover_unavailable（時間をおいて再確認）にすること。"""
        sb, http, resend = _env(_sq_order('CANCELED'))
        _seed(sb, 'uncertain', square_order_id='sq-order-1')
        sb.attempts.rpc_errors['attempt_release_stock'] = Exception('db down')
        resp = _recover(sb, http, resend)
        assert resp.status_code == 503
        assert resp.json()['detail'] == _UNAVAILABLE
        row = sb.attempts.rows[CID_A]
        assert row['status'] == 'uncertain' and row['stock_state'] == 'reserved'
        assert sb.attempts.stock['product-1'] == 4
        assert _critical_subjects(resend) == ['[ei8ht plants] CRITICAL: 在庫の返却に失敗']
        assert 'attempt_advance' not in _rpc_names(sb)

    def test_照会中に別タブが次の試行に進めたら読み直して429(self):
        """Square の取り消しを確かめている間に、別タブの POST /api/orders が同じ checkout_id で次の試行（処理中）に進めたら、
        古い試行の返却は拒否される（False）。404 にせず行を読み直し、最新の processing（5 分以内）として 429 にすること。"""
        sb, http, resend = _env(_sq_order('CANCELED'))
        _seed(sb, 'uncertain', square_order_id='sq-order-1')

        def other_tab_advanced():
            """返却の直前に、別タブが試行 2（処理中・在庫は未確保）に進めた状態を作る。"""
            # 1. 別タブの attempt_advance と同じく、在庫を戻して試行の番号を 1 増やし processing にする
            row = sb.attempts.rows[CID_A]
            sb.attempts.stock['product-1'] = 5
            row.update(attempt_no=2, status='processing', stock_state='none', snapshot=None,
                       square_order_id=None, updated_at=_ago(0))
            sb.attempts.before_rpc.pop('attempt_release_stock')

        sb.attempts.before_rpc['attempt_release_stock'] = other_tab_advanced
        resp = _recover(sb, http, resend)
        assert resp.status_code == 429
        # 行を 2 回読んだ（最初と読み直し）。試行 2 の行は書き換えない
        assert [c[0] for c in sb.attempts.calls].count('select') == 2
        row = sb.attempts.rows[CID_A]
        assert row['attempt_no'] == 2 and row['status'] == 'processing'
        assert sb.attempts.stock['product-1'] == 5
        assert 'attempt_advance' not in _rpc_names(sb)

    def test_照会中に別タブが完了させたら読み直して既存の注文を返す(self):
        """照会の間に別タブが同じ checkout_id で次の試行を完了させていたら、読み直した completed の行から既存の注文を返すこと。"""
        sb, http, resend = _env(_sq_order('CANCELED'), existing_order='order-existing')
        _seed(sb, 'uncertain', square_order_id='sq-order-1')

        def other_tab_completed():
            """返却の直前に、別タブが試行 2 を完了させた状態を作る。"""
            # 1. 試行の番号を進めて completed にする（在庫は販売済み）
            row = sb.attempts.rows[CID_A]
            row.update(attempt_no=2, status='completed', stock_state='sold', snapshot=None, order_id='order-existing')
            sb.attempts.before_rpc.pop('attempt_release_stock')

        sb.attempts.before_rpc['attempt_release_stock'] = other_tab_completed
        resp = _recover(sb, http, resend)
        assert resp.status_code == 200 and resp.json() == {'order_id': 'order-existing'}
        assert [c[0] for c in sb.attempts.calls].count('select') == 2
        assert sb.attempts.rows[CID_A]['status'] == 'completed'
        assert _square_writes(http) == []

    def test_読み直しても食い違えば503(self):
        """読み直して判定し直しても、もう一度別の要求に先を越された（返却が拒否された）ら、3 回目は読まずに 503 recover_unavailable にすること。"""
        sb, http, resend = _env(_sq_order('CANCELED'))
        _seed(sb, 'uncertain', square_order_id='sq-order-1')

        def bump_attempt():
            """返却の直前に、試行の番号だけ進んだ（新しい試行も結果不明で在庫は確保中）状態を作る。毎回発生させる。"""
            # 1. 試行の番号を 1 増やす（status・在庫は uncertain・reserved のまま）
            sb.attempts.rows[CID_A]['attempt_no'] += 1

        sb.attempts.before_rpc['attempt_release_stock'] = bump_attempt
        resp = _recover(sb, http, resend)
        assert resp.status_code == 503
        assert resp.json()['detail'] == _UNAVAILABLE
        # 読んだのは 2 回だけ（読み直しは 1 回）、返却も 2 回とも拒否されて在庫は確保中のまま
        assert [c[0] for c in sb.attempts.calls].count('select') == 2
        assert _rpc_names(sb).count('attempt_release_stock') == 2
        assert sb.attempts.rows[CID_A]['status'] == 'uncertain'
        assert sb.attempts.stock['product-1'] == 4

    def test_failedなら404で次の試行に進めない(self):
        """failed（未決済で在庫を返したもの）は 404 no_pending_order で、attempt_advance を呼ばないこと。"""
        sb, http, resend = _env()
        _seed(sb, 'failed', stock_state='released', snapshot=None)
        resp = _recover(sb, http, resend)
        assert resp.status_code == 404 and resp.json()['detail'] == _NO_PENDING
        assert 'attempt_advance' not in _rpc_names(sb)
        assert sb.attempts.rows[CID_A]['attempt_no'] == 1
        http.get.assert_not_called()

    @pytest.mark.parametrize('status, updated_at', [('processing', 10), ('uncertain', None)])
    def test_square注文IDが無い試行はfailedにして在庫を戻し404(self, status, updated_at):
        """5 分を過ぎた processing・uncertain で Square の注文 ID が無い（決済していない）試行は、failed に確定させてから
        在庫を attempt_release_stock で 1 度だけ戻し（4 → 5）、404 no_pending_order。新しい試行には進めず、Square にも触れないこと。"""
        sb, http, resend = _env()
        extra = {'updated_at': _ago(updated_at)} if updated_at else {}
        _seed(sb, status, **extra)
        assert sb.attempts.stock['product-1'] == 4
        resp = _recover(sb, http, resend)
        assert resp.status_code == 404 and resp.json()['detail'] == _NO_PENDING
        row = sb.attempts.rows[CID_A]
        assert row['attempt_no'] == 1 and row['status'] == 'blocked' and row['stock_state'] == 'released'
        assert sb.attempts.stock['product-1'] == 5
        assert _rpc_names(sb) == ['attempt_release_stock', 'attempt_seal_recovery']
        # failed への更新は、Square の注文 ID が空のままであることを条件にしている（update の後に返却）
        ops = [c[0] for c in sb.attempts.calls]
        assert ops == ['select', 'update']
        http.get.assert_not_called()
        http.post.assert_not_called()

    def test_在庫を確保する前に止まった試行もfailedにして404(self):
        """在庫を確保する前（stock_state=none）に止まった processing も failed に確定し、在庫は増やさず（5 のまま）404 にすること。"""
        sb, http, resend = _env()
        _seed(sb, 'processing', updated_at=_ago(10), stock_state='none')
        resp = _recover(sb, http, resend)
        assert resp.status_code == 404 and resp.json()['detail'] == _NO_PENDING
        assert sb.attempts.rows[CID_A]['status'] == 'blocked'
        assert sb.attempts.stock['product-1'] == 5

    def test_元の要求が先に注文IDを保存していたら読み直して429(self):
        """recover が failed にする直前に、止まっていた元の要求が再開して Square の注文 ID を保存していたら、failed への更新は
        0 行になる。在庫は戻さず、行を読み直して最新の processing（5 分以内）として 429 にすること。"""
        sb, http, resend = _env()
        _seed(sb, 'processing', updated_at=_ago(10))
        real_update = orders_module._attempt_update_strict

        def original_saved_first(cid, attempt_no, values, from_status=None, null_columns=(), match_in=None):
            """failed への更新の直前に、元の要求が注文 ID を保存した状態を作ってから本来の更新を行う。"""
            # 1. 元の要求の注文 ID の保存（processing のまま・updated_at が今）を再現する
            if values.get('status') == 'failed':
                sb.attempts.rows[CID_A].update(square_order_id='sq-order-late', updated_at=_ago(0))
            return real_update(cid, attempt_no, values, from_status, null_columns, match_in)

        with patch('app.routes.orders._attempt_update_strict', side_effect=original_saved_first):
            resp = _recover(sb, http, resend)
        assert resp.status_code == 429
        row = sb.attempts.rows[CID_A]
        assert row['status'] == 'processing' and row['stock_state'] == 'reserved'
        assert row['square_order_id'] == 'sq-order-late'
        assert sb.attempts.stock['product-1'] == 4
        assert 'attempt_release_stock' not in _rpc_names(sb)
        assert [c[0] for c in sb.attempts.calls].count('select') == 2

    def test_failedにしたあと返却に失敗したら503で次のrecoverが戻す(self):
        """Square の注文 ID が無い試行を failed にしたあと、在庫の返却の呼び出しが失敗したら、管理者に通知して 503
        recover_unavailable（在庫は 4 のまま・status は failed）。次の recover は failed で在庫が残っている行の返却をやり直し、
        在庫が 5 に戻って 404 になること（二重には戻らない）。"""
        sb, http, resend = _env()
        _seed(sb, 'processing', updated_at=_ago(10))
        sb.attempts.rpc_errors['attempt_release_stock'] = Exception('db down')
        resp = _recover(sb, http, resend)
        assert resp.status_code == 503 and resp.json()['detail'] == _UNAVAILABLE
        row = sb.attempts.rows[CID_A]
        assert row['status'] == 'failed' and row['stock_state'] == 'reserved'
        assert sb.attempts.stock['product-1'] == 4
        assert _critical_subjects(resend) == ['[ei8ht plants] CRITICAL: 在庫の返却に失敗']
        # 2 回目: 返却が成功する
        sb.attempts.rpc_errors.pop('attempt_release_stock')
        resp = _recover(sb, http, resend)
        assert resp.status_code == 404 and resp.json()['detail'] == _NO_PENDING
        assert sb.attempts.stock['product-1'] == 5
        assert sb.attempts.rows[CID_A]['stock_state'] == 'released'
        # 3 回目: もう戻さない
        assert _recover(sb, http, resend).status_code == 404
        assert sb.attempts.stock['product-1'] == 5
        assert 'attempt_advance' not in _rpc_names(sb)

    def test_failedにしたあとのPOSTは新しい試行で決済し在庫を二重に戻さない(self):
        """Square の注文 ID が無い試行を recover が failed にして在庫を戻したあと、同じ checkout_id の POST /api/orders は
        新しい試行（2 回目）で決済でき、在庫は返却 1 回・確保 1 回で 5 → 4 になること。"""
        sb, http, resend = _env()
        _seed(sb, 'processing', updated_at=_ago(10))
        assert _recover(sb, http, resend).status_code == 404
        assert sb.attempts.stock['product-1'] == 5
        resp = _send(sb, http, resend)
        assert resp.status_code == 409
        row = sb.attempts.rows[CID_A]
        assert row['attempt_no'] == 1 and row['status'] == 'blocked'
        assert sb.attempts.stock['product-1'] == 5
        assert _rpc_names(sb).count('attempt_release_stock') == 1

    def test_在庫を返却済みの試行は404で進めない(self):
        """在庫が返却済み（released）の uncertain は、復旧するものが無いので 404 にし、attempt_advance を呼ばないこと。"""
        sb, http, resend = _env()
        _seed(sb, 'uncertain', square_order_id='sq-order-1', stock_state='released', snapshot=None)
        resp = _recover(sb, http, resend)
        assert resp.status_code == 404
        assert 'attempt_advance' not in _rpc_names(sb)

    def test_行が無く旧形式の注文があれば返す(self):
        """試行の行が無く、orders.checkout_id に明細付きの注文がある旧形式（030 より前）の注文は、POST /api/orders の再送と
        同じく 200 {order_id} で返し、行を作らず決済もしないこと。"""
        sb, http, resend = _env(existing_order='order-legacy')
        resp = _recover(sb, http, resend)
        assert resp.status_code == 200 and resp.json() == {'order_id': 'order-legacy'}
        assert sb.attempts.rows == {}
        assert _rpc_names(sb) == []
        http.post.assert_not_called()
        http.get.assert_not_called()

    def test_行が無く旧形式の注文に明細が無ければ500で通知する(self):
        """旧形式の注文に明細が無いときは、既存の明細欠落の扱い（管理者に通知して 500）にし、成功扱いにしないこと。"""
        sb, http, resend = _env(existing_order='order-legacy')
        sb.items_exec.return_value.data = []
        resp = _recover(sb, http, resend)
        assert resp.status_code == 500
        assert _critical_subjects(resend) == ['[ei8ht plants] CRITICAL: 注文の明細欠落']

    def test_行が無く旧形式の注文の照会に失敗したら503(self):
        """試行の行が無く、orders の照会がエラーのときは、「注文は無い」と言い切れないので 404 ではなく 503 recover_unavailable にすること。"""
        sb, http, resend = _env()
        sb.orders_exec.side_effect = Exception('db down')
        resp = _recover(sb, http, resend)
        assert resp.status_code == 503 and resp.json()['detail'] == _UNAVAILABLE

    @pytest.mark.parametrize('checkout_id', ['not-a-uuid', '', 123, None])
    def test_checkout_idが不正なら422(self, checkout_id):
        """checkout_id が UUID でない・文字列でないときは 422 で、DB を読まないこと。"""
        sb, http, resend = _env()
        resp = _recover(sb, http, resend, checkout_id=checkout_id)
        assert resp.status_code == 422
        assert sb.attempts.calls == []

    def test_回数制限はPOST_ordersと共有する(self):
        """同じ IP から POST /api/orders と POST /api/orders/recover を混ぜて呼ぶと、合計の回数で上限に達し、
        超えたらどちらも 429 になること。"""
        from app.rate_limit import order_limiter
        sb, http, resend = _env()
        # 1. 上限ちょうどまで交互に呼ぶ（注文は価格の不一致で 409、recover は行が無いので 404。どちらも回数に数える）
        codes = []
        for i in range(order_limiter.limit):
            if i % 2 == 0:
                codes.append(('order', _send(sb, http, resend, _priced(expected_subtotal=1)).status_code))
            else:
                codes.append(('recover', _recover(sb, http, resend).status_code))
        assert {kind for kind, _ in codes} == {'order', 'recover'}
        assert all(code == (409 if kind == 'order' else 404) for kind, code in codes)
        # 2. 上限を超えたら、どちらの窓口も 429
        assert _recover(sb, http, resend).status_code == 429
        assert _send(sb, http, resend, _priced(expected_subtotal=1)).status_code == 429


def _recover_while_stalled(sb) -> None:
    """元の要求が 5 分を過ぎて止まっている間に recover が来た状態を作る（元の要求の処理の途中で呼ぶ）。

    行の updated_at を 10 分前にしてから、recover の 1 回分の判定（_recover_judge）を実行し、
    Square の注文 ID が無い試行として 404（failed に確定・在庫の返却）になることを確かめる。

    Args:
        sb: _env で作った DB モック（admin_supabase の差し替えは呼び出し側の with の中で有効）

    Returns:
        なし。

    Raises:
        AssertionError: recover が 404 にならなかった場合
    """
    # 1. 5 分を過ぎた processing にする
    sb.attempts.rows[CID_A]['updated_at'] = _ago(10)
    # 2. recover の判定を実行し、404 no_pending_order になることを確かめる
    with pytest.raises(orders_module.HTTPException) as exc:
        orders_module._recover_judge(CID_A, dict(sb.attempts.rows[CID_A]))
    assert exc.value.status_code == 404 and exc.value.detail == {'code': 'no_pending_order', 'message': '確認できる注文はありません。'}


class TestRecoverWhileOriginalStalled:
    """止まっていた元の POST /api/orders が、recover で failed に確定されたあとに再開しても、Square の注文作成・決済に進まないこと。"""

    def test_在庫確保のあとで止まった要求はSquareの注文を作らない(self):
        """在庫を確保した直後に元の要求が止まり、その間に recover が failed に確定して在庫を戻した場合、再開した元の要求は
        Square に触れる前の状態の確認で止まり（500）、Square の注文作成も決済もしない。在庫は 1 回だけ戻って 5 のままであること。"""
        sb, http, resend = _env()
        real_reserve = orders_module._reserve_attempt_stock

        def reserve_then_stall(cid, attempt_no, items, points_to_use=0):
            """本来の在庫確保のあと、止まっている間に recover が来た状態を作る。
            （2026-12-23 に _reserve_attempt_stock の引数が 4 つ目の使用ポイント points_to_use まで増えた。返り値は付与率）"""
            # 1. 在庫を確保する（5 → 4）。付与率を覚えておき、最後に本物と同じく返す
            rate = real_reserve(cid, attempt_no, items, points_to_use)
            assert sb.attempts.stock['product-1'] == 4
            # 2. 止まっている間の recover（failed に確定・在庫を戻す）
            _recover_while_stalled(sb)
            return rate

        with patch('app.routes.orders._reserve_attempt_stock', side_effect=reserve_then_stall):
            resp = _send(sb, http, resend)
        assert resp.status_code == 500
        assert _square_writes(http) == []
        http.put.assert_not_called()
        row = sb.attempts.rows[CID_A]
        assert row['status'] == 'failed' and row['stock_state'] == 'released' and row['square_order_id'] is None
        assert sb.attempts.stock['product-1'] == 5
        # recover の返却で戻り、元の要求の後始末の返却は何もしない（False）
        assert _rpc_names(sb).count('attempt_release_stock') == 2
        assert 'attempt_save_order' not in _rpc_names(sb)

    def test_Squareの注文作成中に止まった要求は決済しない(self):
        """Square の注文を作った直後（注文 ID を保存する前）に元の要求が止まり、その間に recover が failed に確定した場合、
        再開した元の要求は注文 ID を保存できず、作った注文を取り消して 502 にし、決済（/v2/payments）は送らない。
        在庫は 5 のままであること。"""
        sb, http, resend = _env()
        real_create = orders_module._create_square_order

        def create_then_stall(*args, **kwargs):
            """本来の Square の注文作成のあと、止まっている間に recover が来た状態を作る。"""
            # 1. Square の注文を作る（注文 ID はまだ行に保存されていない）
            result = real_create(*args, **kwargs)
            assert sb.attempts.rows[CID_A]['square_order_id'] is None
            # 2. 止まっている間の recover（failed に確定・在庫を戻す）
            _recover_while_stalled(sb)
            return result

        with patch('app.routes.orders._create_square_order', side_effect=create_then_stall):
            resp = _send(sb, http, resend)
        assert resp.status_code == 502
        writes = _square_writes(http)
        assert writes and all(url.endswith('/v2/orders') for url in writes)
        assert not any('/v2/payments' in url for url in writes)
        # 作った Square の注文は取り消しを試みる
        assert http.put.call_count == 1
        row = sb.attempts.rows[CID_A]
        assert row['status'] == 'failed' and row['square_order_id'] is None
        assert sb.attempts.stock['product-1'] == 5
        assert 'attempt_save_order' not in _rpc_names(sb)


def _priced(cid: str | None = CID_A, **extra) -> dict:
    """expected_subtotal などを足した注文の入力を返す。

    Args:
        cid: checkout_id（None なら付けない）
        extra: 足す項目（expected_subtotal・expected_shipping_fee など）

    Returns:
        注文の入力の辞書
    """
    # 1. ORDER_REQUEST に checkout_id と追加の項目を足す
    return {**_body(cid), **extra}


def _product(price: int) -> dict:
    """_load_products が返す商品の辞書（product-1 だけ）を返す。

    Args:
        price: 単価（円）

    Returns:
        product_id → 商品の行
    """
    # 1. テスト商品の行
    return {'product-1': {'id': 'product-1', 'name': 'テスト商品', 'price': price, 'stock': 5,
                          'is_published': True, 'shipping_size': 60}}


class TestPriceChanged:
    """POST /api/orders の expected_subtotal（商品価格の照合）。"""

    @pytest.mark.parametrize('cid', [CID_A, None])
    def test_小計が違えば409で決済も在庫確保もしない(self, cid):
        """expected_subtotal が DB の価格の小計と違えば 409 price_changed（小計・送料つき）で、在庫も Square も触らないこと。"""
        sb, http, resend = _env()
        resp = _send(sb, http, resend, _priced(cid, expected_subtotal=2500))
        assert resp.status_code == 409
        assert resp.json()['detail'] == {
            'code': 'price_changed', 'message': _PRICE_MESSAGE, 'subtotal': 3000, 'shipping_fee': _TOKYO_60,
        }
        assert _rpc_names(sb) == []
        http.post.assert_not_called()
        # 事前チェックで止まるので、試行の行も作らない
        assert sb.attempts.rows == {}

    def test_小計が一致すれば通常どおり決済する(self):
        """expected_subtotal がサーバーの小計と同じなら 200 で注文できること。"""
        sb, http, resend = _env()
        resp = _send(sb, http, resend, _priced(expected_subtotal=3000, expected_shipping_fee=_TOKYO_60))
        assert resp.status_code == 200
        assert sb.attempts.rows[CID_A]['status'] == 'completed'

    @pytest.mark.parametrize('cid', [CID_A, None])
    def test_省略時は照合しない(self, cid):
        """expected_subtotal を省略したら価格を照合せず、商品の事前読み込みもしない（従来どおり）こと。"""
        sb, http, resend = _env()
        with patch('app.routes.orders._load_products', wraps=orders_module._load_products) as load:
            resp = _send(sb, http, resend, _priced(cid))
        assert resp.status_code == 200
        assert load.call_count == 1

    def test_送料も違うときはprice_changedを優先する(self):
        """小計と送料の両方が違うときは price_changed を返し、shipping_fee にサーバーの送料を入れること。"""
        sb, http, resend = _env()
        resp = _send(sb, http, resend, _priced(expected_subtotal=1, expected_shipping_fee=1))
        assert resp.status_code == 409
        detail = resp.json()['detail']
        assert detail['code'] == 'price_changed' and detail['subtotal'] == 3000 and detail['shipping_fee'] == _TOKYO_60

    def test_送料を計算できないときはshipping_feeがnull(self):
        """送料表が障害（503）で価格も違うときは price_changed（shipping_fee=null）。価格が合っていれば従来どおり 503。"""
        sb, http, resend = _env()
        with patch('app.routes.orders.get_shipping_rates', side_effect=ShippingRatesUnavailable()):
            changed = _send(sb, http, resend, _priced(expected_subtotal=1))
            same = _send(sb, http, resend, _priced(expected_subtotal=3000))
        assert changed.status_code == 409
        assert changed.json()['detail']['code'] == 'price_changed' and changed.json()['detail']['shipping_fee'] is None
        assert same.status_code == 503
        http.post.assert_not_called()

    @pytest.mark.parametrize('value', [MAX_ORDER_SUBTOTAL + 1, -1, '3000', 3000.5, True])
    def test_範囲外や整数以外は422(self, value):
        """expected_subtotal が上限超え・負・文字列・小数・真偽値なら 422 で、DB も Square も触らないこと。"""
        sb, http, resend = _env()
        resp = _send(sb, http, resend, _priced(expected_subtotal=value))
        assert resp.status_code == 422
        assert sb.attempts.calls == []
        http.post.assert_not_called()

    def test_上限ちょうどは受け付ける(self):
        """expected_subtotal が上限ちょうどなら入力としては通り、価格の照合（409）に進むこと。"""
        sb, http, resend = _env()
        resp = _send(sb, http, resend, _priced(expected_subtotal=MAX_ORDER_SUBTOTAL))
        assert resp.status_code == 409 and resp.json()['detail']['code'] == 'price_changed'

    def test_上限は入力上限から導いた値(self):
        """上限が 50 行 × 99 個 × INTEGER の最大値（2^31 - 1）であること。"""
        assert MAX_ORDER_SUBTOTAL == 50 * 99 * (2 ** 31 - 1)

    def test_事前チェック失敗の間に別タブが完了させたら既存の注文を返す(self):
        """最初の注文の検索（旧注文の照会）と試行の行の読み込みでは何も無く、価格の照合（商品の読み込み）の最中に別タブが
        同じ checkout_id の注文を完了させたら、price_changed の 409 を捨てて試行の行を読み直し、既存の注文を返すこと（再決済しない）。"""
        sb, http, resend = _env()
        # 最初の注文の検索は空（価格チェックより前に既存の注文で返らないこと）
        assert sb.orders_exec.return_value.data == []
        real_load = orders_module._load_products
        # 変数の内容: seen: 差し替えた商品の読み込みが呼ばれた時点で、試行の行を何回読んでいたか（読み直しの前後の確認用）。
        seen: dict = {}

        def load_after_other_tab(body):
            """商品を読む最中に別タブが完了させた状態（注文と試行の行）を作ってから、新しい価格の商品を返す。"""
            # 1. この時点では試行の行は 1 回だけ読まれていて、まだ無い
            seen['selects_before'] = [c[0] for c in sb.attempts.calls].count('select')
            seen['rows_before'] = dict(sb.attempts.rows)
            # 2. 別タブが先に完了させた注文と試行の行を入れる
            sb.orders_exec.return_value.data = [{'id': 'order-existing', 'prefecture': '東京都'}]
            sb.attempts.seed(CID_A, fingerprint=_fp(), status='completed', order_id='order-existing', stock_state='sold')
            # 3. 価格が変わった商品を返す（画面の小計と違う → price_changed）
            real_load(body)
            return _product(4000)

        with patch('app.routes.orders._load_products', side_effect=load_after_other_tab) as load:
            resp = _send(sb, http, resend, _priced(expected_subtotal=3000))
        # 差し替えた読み込みが実行され（価格チェックの経路を通った）、その時点では行が無かった
        assert load.call_count == 1
        assert seen == {'selects_before': 1, 'rows_before': {}}
        # 価格チェックの失敗のあと試行の行を読み直した（計 2 回）。行は作っていない
        ops = [c[0] for c in sb.attempts.calls]
        assert ops.count('select') == 2 and 'insert' not in ops
        assert resp.status_code == 200 and resp.json() == {'order_id': 'order-existing'}
        http.post.assert_not_called()
        assert _rpc_names(sb) == []

    def test_既存の決済済みの試行の再送は価格で止めない(self):
        """charged の行がある再送は、画面の小計が違っても snapshot を正として保存し、価格・送料を読まないこと。"""
        sb, http, resend = _env(None, _sq_payment())
        _seed(sb, 'charged', square_order_id='sq-order-1', square_payment_id='pay-7')
        with patch('app.routes.orders._load_products', side_effect=AssertionError('読んではいけない')):
            resp = _send(sb, http, resend, _priced(expected_subtotal=1))
        assert resp.status_code == 200
        assert sb.attempts.rows[CID_A]['status'] == 'completed'

    def test_事前チェックのあと価格が変わったら在庫確保前に409(self):
        """事前チェックでは一致したが、行を作ったあとの読み直しで価格が変わっていたら、在庫確保・決済の前に 409 で failed にすること。"""
        sb, http, resend = _env()
        with patch('app.routes.orders._load_products', side_effect=[_product(3000), _product(4000)]):
            resp = _send(sb, http, resend, _priced(expected_subtotal=3000))
        assert resp.status_code == 409
        detail = resp.json()['detail']
        assert detail['code'] == 'price_changed' and detail['subtotal'] == 4000 and detail['shipping_fee'] == _TOKYO_60
        assert 'attempt_reserve_v2' not in _rpc_names(sb)
        http.post.assert_not_called()
        assert sb.attempts.rows[CID_A]['status'] == 'failed'
        assert sb.attempts.stock['product-1'] == 5

    def test_failedから新しい試行に進んだときも照合する(self):
        """failed の行から新しい試行に進んだ（事前チェックを通らない）経路でも、価格が違えば決済の前に 409 にすること。"""
        sb, http, resend = _env()
        _seed(sb, 'failed', stock_state='released', snapshot=None)
        resp = _send(sb, http, resend, _priced(expected_subtotal=1))
        assert resp.status_code == 409 and resp.json()['detail']['code'] == 'price_changed'
        assert 'attempt_reserve_v2' not in _rpc_names(sb)
        http.post.assert_not_called()

    def test_checkout_idなしでも読み直しで照合する(self):
        """checkout_id なしの流れでも、事前チェックのあとの読み直しで価格が変わっていたら在庫確保・決済の前に 409 にすること。"""
        sb, http, resend = _env()
        with patch('app.routes.orders._load_products', side_effect=[_product(3000), _product(4000)]):
            resp = _post_order(_priced(None, expected_subtotal=3000), sb, http, resend, raise_server_exceptions=False)
        assert resp.status_code == 409 and resp.json()['detail']['subtotal'] == 4000
        assert 'decrement_stock' not in _rpc_names(sb)
        http.post.assert_not_called()


# 変数の内容: _BUSY: 処理中・試行の競合のときの 429 の detail（orders._BUSY_MESSAGE と同じ固定の文言）。
_BUSY = '前の処理が続いています。少し待ってからご確認ください。'


def _supersede_before_reserve(sb, status: str = 'processing', attempt_no: int = 2) -> None:
    """在庫確保（attempt_reserve_v2）の直前に、試行がほかの要求に追い越された状態を作る（1 回だけ）。

    止まっていた古い POST /api/orders が再開するまでの間に、recover が failed に確定し、別タブが同じ checkout_id で
    次の試行（attempt_no=2・processing・在庫未確保）を始めた状況を再現する。

    Args:
        sb: _env で作った DB モック
        status: 追い越したあとの行の status（別タブの次の試行なら processing、recover の failed だけなら failed）
        attempt_no: 追い越したあとの行の試行の番号（recover の failed だけなら 1 のまま）

    Returns:
        なし。
    """
    def superseded():
        """行を書き換え、割り込みの指定を外す。"""
        # 1. 別の要求が進めたあとの行にする（在庫は未確保・snapshot は消えている）
        sb.attempts.rows[CID_A].update(attempt_no=attempt_no, status=status, stock_state='none', snapshot=None,
                                       square_order_id=None, updated_at=_ago(0))
        sb.attempts.before_rpc.pop('attempt_reserve_v2')

    # 1. 在庫確保の直前に割り込ませる
    sb.attempts.before_rpc['attempt_reserve_v2'] = superseded


class TestReserveConflict:
    """在庫確保が拒否されたとき、在庫不足（409）と試行の競合（429）を分けること（Codex レビュー 3 回目の 1）。"""

    def test_次の試行に追い越されていたら429で行に触れない(self):
        """在庫確保の前に止まっていた古い要求が、別タブの次の試行（attempt_no=2）に追い越されたあとで再開したら、
        在庫不足の 409 ではなく処理中と同じ 429 を返す（画面は checkout_id を保つ）。試行 2 の行は書き換えず、
        在庫も減らさず、後始末（返却・failed への更新）もしないこと。"""
        sb, http, resend = _env()
        _supersede_before_reserve(sb)
        resp = _send(sb, http, resend)
        assert resp.status_code == 429 and resp.json()['detail'] == _BUSY
        row = sb.attempts.rows[CID_A]
        assert row['attempt_no'] == 2 and row['status'] == 'processing' and row['stock_state'] == 'none'
        assert sb.attempts.stock['product-1'] == 5
        assert 'attempt_release_stock' not in _rpc_names(sb)
        assert 'failed' not in sb.attempts.statuses()
        assert _square_writes(http) == []

    def test_recoverがfailedにしていたら429(self):
        """在庫確保の前に止まっている間に、recover が同じ試行を failed にしていた（試行の番号は同じ）ときも、
        在庫不足ではなく 429 にし、Square に触れないこと。"""
        sb, http, resend = _env()
        _supersede_before_reserve(sb, status='failed', attempt_no=1)
        resp = _send(sb, http, resend)
        assert resp.status_code == 429 and resp.json()['detail'] == _BUSY
        assert sb.attempts.rows[CID_A]['status'] == 'failed'
        assert sb.attempts.stock['product-1'] == 5
        assert _square_writes(http) == []

    def test_本当の在庫不足は409でsnapshotを消してfailedにする(self):
        """自分の試行のまま在庫が足りないときは、従来どおり 409。試行は failed になり、在庫を確保していないので
        snapshot（氏名・メール・住所）も消すこと（Codex レビュー 3 回目の 3 の POST 側）。"""
        sb, http, resend = _env()
        sb.attempts.stock['product-1'] = 0
        resp = _send(sb, http, resend)
        assert resp.status_code == 409
        row = sb.attempts.rows[CID_A]
        assert row['status'] == 'failed' and row['stock_state'] == 'none' and row['snapshot'] is None
        assert sb.attempts.stock['product-1'] == 0
        assert _square_writes(http) == []

    def test_確保が拒否されても行を読み直さず理由コードだけで決める(self):
        """【仕様変更 2026-12-23】在庫確保が attempt_reserve_v2 になり、拒否の理由（superseded・out_of_stock など）が
        確保の応答に入るので、拒否後に行を読み直して在庫不足か競合かを分ける処理はなくなった。
        旧テスト（読み直しの DB エラーなら 500）の意図「DB が不調でも在庫不足と競合を取り違えない・Square に触れない」は、
        次の形で守る: 表の読み取りが壊れていても、在庫不足は 409 のまま（誤って 429・500 にならない）で、Square に触れない。"""
        sb, http, resend = _env()

        def break_select():
            """在庫確保の直前から、表の読み取りを失敗させ、在庫確保は在庫不足で拒否させる。"""
            # 1. 以降の select を失敗させ、在庫を 0 にする
            sb.attempts.fail_with = Exception('db down')
            sb.attempts.fail_ops = {'select'}
            sb.attempts.stock['product-1'] = 0
            sb.attempts.before_rpc.pop('attempt_reserve_v2')

        sb.attempts.before_rpc['attempt_reserve_v2'] = break_select
        resp = _send(sb, http, resend)
        assert resp.status_code == 409
        assert _square_writes(http) == []

    def test_確保の関数の呼び出しに失敗したら500でSquareに触れない(self):
        """在庫確保の関数（attempt_reserve_v2）の呼び出し自体が DB エラーなら、在庫不足とも競合とも言えないので 500
        （5xx なので画面は checkout_id を保つ）にし、Square に触れないこと。（旧「読み直しに失敗したら 500」の意図を引き継ぐ）"""
        sb, http, resend = _env()

        def break_rpc():
            """在庫確保の関数の呼び出しを DB エラーにする（1 回だけ）。"""
            sb.attempts.before_rpc.pop('attempt_reserve_v2')
            raise Exception('db down')

        sb.attempts.before_rpc['attempt_reserve_v2'] = break_rpc
        resp = _send(sb, http, resend)
        assert resp.status_code == 500
        assert _square_writes(http) == []


class TestRecoverReleaseRace:
    """recover の返却の直前に、別タブが次の試行に進めたときの扱い（Codex レビュー 3 回目の 2）。"""

    def test_failedにした直後に次の試行へ進んだら読み直して429(self):
        """Square の注文 ID が無い試行を recover が failed にした直後、在庫の返却の前に別タブの POST /api/orders が
        attempt_advance で次の試行に進めたら、返却は false になる。処理済みとして 404 にせず、行を読み直して
        最新の processing（5 分以内）として 429 にすること。在庫は attempt_advance が 1 回だけ戻す（4 → 5）。"""
        sb, http, resend = _env()
        _seed(sb, 'processing', updated_at=_ago(10))

        def other_tab_advanced():
            """返却の直前に、別タブの attempt_advance（理由 failed）で試行 2 に進めた状態を作る。"""
            # 1. 本物と同じ再現（在庫を戻して attempt_no+1・processing）を使い、updated_at を今にする
            assert sb.attempts.rows[CID_A]['status'] == 'failed'
            assert sb.attempts._advance({'p_checkout_id': CID_A, 'p_attempt_no': 1, 'p_reason': 'failed'}) == 2
            sb.attempts.rows[CID_A]['updated_at'] = _ago(0)
            sb.attempts.before_rpc.pop('attempt_release_stock')

        sb.attempts.before_rpc['attempt_release_stock'] = other_tab_advanced
        resp = _recover(sb, http, resend)
        assert resp.status_code == 429
        row = sb.attempts.rows[CID_A]
        assert row['attempt_no'] == 2 and row['status'] == 'processing'
        assert sb.attempts.stock['product-1'] == 5
        assert _rpc_names(sb).count('attempt_release_stock') == 1
        assert [c[0] for c in sb.attempts.calls].count('select') == 3

    def test_failedにした直後に別タブが完了させたら既存の注文を返す(self):
        """返却の直前に別タブが次の試行を完了させていたら、読み直した completed の行から既存の注文を返すこと。"""
        sb, http, resend = _env(existing_order='order-existing')
        _seed(sb, 'processing', updated_at=_ago(10))

        def other_tab_completed():
            """返却の直前に、試行 2 が完了した状態を作る。"""
            # 1. 試行の番号を進めて completed にする
            sb.attempts.rows[CID_A].update(attempt_no=2, status='completed', stock_state='sold', snapshot=None,
                                           order_id='order-existing')
            sb.attempts.before_rpc.pop('attempt_release_stock')

        sb.attempts.before_rpc['attempt_release_stock'] = other_tab_completed
        resp = _recover(sb, http, resend)
        assert resp.status_code == 200 and resp.json() == {'order_id': 'order-existing'}

    def test_返却がfalseで読み直しに失敗したら503(self):
        """返却が false のあとの読み直しが DB エラーなら、「注文は無い」と言い切れないので 503 recover_unavailable にすること。"""
        sb, http, resend = _env()
        _seed(sb, 'processing', updated_at=_ago(10))

        def break_after_release():
            """返却を拒否させ（在庫を未確保に見せる）、以降の読み取りを失敗させる。"""
            # 1. 在庫の状態を変えて返却を false にし、select を失敗させる
            sb.attempts.rows[CID_A]['stock_state'] = 'released'
            sb.attempts.fail_with = Exception('db down')
            sb.attempts.fail_ops = {'select'}
            sb.attempts.before_rpc.pop('attempt_release_stock')

        sb.attempts.before_rpc['attempt_release_stock'] = break_after_release
        resp = _recover(sb, http, resend)
        assert resp.status_code == 503 and resp.json()['detail'] == _UNAVAILABLE


class TestRecoverClearsSnapshot:
    """在庫確保の前に止まった試行を recover が failed にするとき、snapshot（個人情報）を残さないこと（Codex レビュー 3 回目の 3）。"""

    def test_在庫未確保ならfailedと同時にsnapshotを消し返却は呼ばない(self):
        """snapshot を保存したあと在庫確保の前に止まった processing（stock_state=none）は、failed にする同じ UPDATE で
        snapshot を NULL にし、在庫の返却（attempt_release_stock）は呼ばずに 404 にすること。在庫は 5 のまま。"""
        sb, http, resend = _env()
        _seed(sb, 'processing', updated_at=_ago(10), stock_state='none')
        resp = _recover(sb, http, resend)
        assert resp.status_code == 404 and resp.json()['detail'] == _NO_PENDING
        row = sb.attempts.rows[CID_A]
        assert row['status'] == 'blocked' and row['snapshot'] is None and row['stock_state'] == 'none'
        assert sb.attempts.stock['product-1'] == 5
        assert _rpc_names(sb) == ['attempt_seal_recovery']
        # failed と snapshot の消去は 1 回の UPDATE
        updates = [c[1] for c in sb.attempts.calls if c[0] == 'update']
        assert len(updates) == 1 and updates[0]['status'] == 'failed' and updates[0]['snapshot'] is None

    def test_在庫確保済みならsnapshotは返却の関数が消す(self):
        """在庫を確保済み（reserved）の試行は、failed の UPDATE では snapshot を消さず（数量が要る）、
        attempt_release_stock が在庫を戻すときに消すこと。"""
        sb, http, resend = _env()
        _seed(sb, 'processing', updated_at=_ago(10))
        resp = _recover(sb, http, resend)
        assert resp.status_code == 404
        updates = [c[1] for c in sb.attempts.calls if c[0] == 'update']
        assert updates == [{'status': 'failed', 'updated_at': updates[0]['updated_at']}]
        row = sb.attempts.rows[CID_A]
        assert row['snapshot'] is None and row['stock_state'] == 'released'
        assert sb.attempts.stock['product-1'] == 5

    def test_読んだあとに元の要求が在庫を確保したら読み直して429(self):
        """recover が stock_state=none と読んだあと、failed にする前に止まっていた元の要求が在庫を確保していたら、
        stock_state を条件にした UPDATE が 0 行になる。snapshot を消さず、行を読み直して最新の processing として 429 にすること。"""
        sb, http, resend = _env()
        _seed(sb, 'processing', updated_at=_ago(10), stock_state='none')
        real_update = orders_module._attempt_update_strict

        def original_reserved_first(cid, attempt_no, values, from_status=None, null_columns=(), match_in=None):
            """failed への更新の直前に、元の要求が在庫を確保した状態を作ってから本来の更新を行う。"""
            # 1. 元の要求の在庫確保（reserved・在庫 5 → 4・updated_at が今）を再現する
            if values.get('status') == 'failed' and sb.attempts.rows[CID_A]['stock_state'] == 'none':
                sb.attempts.rows[CID_A].update(stock_state='reserved', updated_at=_ago(0))
                sb.attempts.stock['product-1'] = 4
            return real_update(cid, attempt_no, values, from_status, null_columns, match_in)

        with patch('app.routes.orders._attempt_update_strict', side_effect=original_reserved_first):
            resp = _recover(sb, http, resend)
        assert resp.status_code == 429
        row = sb.attempts.rows[CID_A]
        assert row['status'] == 'processing' and row['stock_state'] == 'reserved' and row['snapshot'] is not None
        assert sb.attempts.stock['product-1'] == 4

    def test_Square取り消し済みで在庫未確保ならsnapshotを消す(self):
        """uncertain で Square の注文が取り消し済み・在庫は未確保（none）の試行も、failed と同時に snapshot を消すこと。"""
        sb, http, resend = _env(_sq_order('CANCELED'))
        _seed(sb, 'uncertain', square_order_id='sq-order-1', stock_state='none')
        resp = _recover(sb, http, resend)
        assert resp.status_code == 404
        row = sb.attempts.rows[CID_A]
        assert row['status'] == 'blocked' and row['snapshot'] is None

    def test_failedの行に残ったsnapshotも消す(self):
        """在庫未確保の failed に snapshot が残っている行（この修正より前に作られた行など）は、recover が消して 404 にすること。
        在庫の返却・次の試行への遷移はしないこと。"""
        sb, http, resend = _env()
        _seed(sb, 'failed', stock_state='none')
        resp = _recover(sb, http, resend)
        assert resp.status_code == 404 and resp.json()['detail'] == _NO_PENDING
        row = sb.attempts.rows[CID_A]
        assert row['status'] == 'blocked' and row['snapshot'] is None and row['attempt_no'] == 1
        assert _rpc_names(sb) == ['attempt_seal_recovery']


class TestFailAttemptKeepsNoSnapshotOnError:
    """_fail_attempt が、snapshot（個人情報）を残したまま在庫未確保の行を failed にしないこと（Codex 最終確認の 5）。

    1 回目の UPDATE（在庫未確保・返却済みの行を failed にして snapshot も消す）が DB エラーで失敗したとき、2 回目の
    UPDATE（snapshot を残して failed にする）へ進まないこと、2 回目は在庫が確保中（reserved）の行だけを対象にすることを確かめる。
    """

    @staticmethod
    def _call_fail_attempt(sb):
        """DB をモックに差し替えて、試行 1 の _fail_attempt を呼ぶ。

        Args:
            sb: _env で作った DB モック

        Returns:
            _fail_attempt の戻り値（_FAIL_DONE・_FAIL_RELEASE_ERROR・_FAIL_NOT_UPDATED のどれか）
        """
        # 1. admin_supabase とメール送信を差し替えて呼ぶ（本番には接続しない）
        with patch('app.routes.orders.admin_supabase', sb), patch('app.mail.resend', MagicMock()):
            return orders_module._fail_attempt(CID_A, 1)

    def test_最初のUPDATEだけDBエラーならsnapshotを残したままfailedにしない(self):
        """在庫未確保（none）の processing で、snapshot を消す 1 回目の UPDATE だけが DB エラーになり、その後の DB は
        正常に戻る場合でも、snapshot だけを残して failed にする 2 回目の UPDATE に進まないこと。
        結果は _FAIL_NOT_UPDATED で、行は processing・snapshot ありのまま（failed かつ snapshot ありの行を作らない）。"""
        sb, _http, _resend = _env()
        _seed(sb, 'processing', stock_state='none')
        real_outcome = orders_module._attempt_update_outcome
        # 変数の内容: count: _attempt_update_outcome が呼ばれた回数（1 回目だけ DB エラーにするため）。
        count = {'n': 0}

        def first_update_fails(*args, **kwargs):
            """1 回目の呼び出しだけ表の update を例外にし、2 回目以降は正常に戻す（一時的な DB エラーの再現）。"""
            # 1. 1 回目だけ失敗を仕込んで本来の処理を通し、終わったら失敗の指定を外す
            count['n'] += 1
            if count['n'] == 1:
                sb.attempts.fail_with = Exception('temporary db error')
                sb.attempts.fail_ops = {'update'}
            try:
                return real_outcome(*args, **kwargs)
            finally:
                sb.attempts.fail_with = None
                sb.attempts.fail_ops = None

        with patch('app.routes.orders._attempt_update_outcome', side_effect=first_update_fails):
            result = self._call_fail_attempt(sb)
        assert result == orders_module._FAIL_NOT_UPDATED
        row = sb.attempts.rows[CID_A]
        assert row['status'] == 'processing' and row['stock_state'] == 'none' and row['snapshot'] is not None
        # update は 1 回目（失敗）だけで、2 回目（snapshot を残して failed）は送っていない
        updates = [c[1] for c in sb.attempts.calls if c[0] == 'update']
        assert len(updates) == 1 and updates[0]['status'] == 'failed' and updates[0]['snapshot'] is None
        assert count['n'] == 1

    def test_在庫未確保なら1回のUPDATEでfailedとsnapshotの消去(self):
        """DB エラーが無ければ、在庫未確保（none）の行は 1 回の UPDATE で failed になり snapshot も消えること。"""
        sb, _http, _resend = _env()
        _seed(sb, 'processing', stock_state='none')
        assert self._call_fail_attempt(sb) == orders_module._FAIL_DONE
        row = sb.attempts.rows[CID_A]
        assert row['status'] == 'failed' and row['snapshot'] is None

    def test_snapshotを残すfailedは在庫確保中の行だけ(self):
        """1 回目の UPDATE が 0 行（在庫が確保中）だったあと、2 回目の UPDATE の前に行が在庫未確保（none）に変わっていたら、
        2 回目は stock_state='reserved' の条件で 0 行になり、snapshot を残したまま failed にしないこと（_FAIL_NOT_UPDATED）。"""
        sb, _http, _resend = _env()
        _seed(sb, 'processing', stock_state='reserved')
        real_outcome = orders_module._attempt_update_outcome

        def becomes_none_after_first(*args, **kwargs):
            """1 回目の UPDATE（0 行）のあとに、行の stock_state を none に変える（条件の確認のための割り込みの再現）。"""
            # 1. 本来の UPDATE を行い、その後で在庫の状態を変える
            result = real_outcome(*args, **kwargs)
            sb.attempts.rows[CID_A]['stock_state'] = 'none'
            return result

        # 在庫の返却は「戻さなかった（False）」にして、確保中のまま failed への更新に進ませる
        with patch('app.routes.orders._release_attempt_stock', return_value=False), \
             patch('app.routes.orders._attempt_update_outcome', side_effect=becomes_none_after_first):
            result = self._call_fail_attempt(sb)
        assert result == orders_module._FAIL_NOT_UPDATED
        row = sb.attempts.rows[CID_A]
        assert row['status'] == 'processing' and row['snapshot'] is not None

    def test_在庫確保中で返却されなかった行はsnapshotを残してfailed(self):
        """在庫の返却が行われず確保中（reserved）のままの行は、従来どおり snapshot に触れずに failed にすること（_FAIL_DONE）。"""
        sb, _http, _resend = _env()
        _seed(sb, 'processing', stock_state='reserved')
        with patch('app.routes.orders._release_attempt_stock', return_value=False):
            assert self._call_fail_attempt(sb) == orders_module._FAIL_DONE
        row = sb.attempts.rows[CID_A]
        assert row['status'] == 'failed' and row['stock_state'] == 'reserved' and row['snapshot'] is not None


class TestRecoverySeal:
    """復旧の 404 と遅延注文の競合を確認する。"""

    def test_封鎖後に同じIDで再確認と注文しても決済しない(self):
        sb, http, resend = _env()
        for _ in range(2):
            response = _recover(sb, http, resend)
            assert response.status_code == 404 and response.json()['detail'] == _NO_PENDING
        response = _send(sb, http, resend)
        assert response.status_code == 409
        http.post.assert_not_called()
        assert sb.attempts.rows[CID_A]['status'] == 'blocked'

    def test_注文の処理開始が封鎖より先なら処理中として返す(self):
        sb, http, resend = _env()
        def competing_order():
            sb.attempts.seed(CID_A, status='processing')
            sb.attempts.before_rpc.pop('attempt_seal_recovery')
        sb.attempts.before_rpc['attempt_seal_recovery'] = competing_order
        response = _recover(sb, http, resend)
        assert response.status_code == 429
        assert sb.attempts.rows[CID_A]['status'] == 'processing'
        http.post.assert_not_called()

    def test_封鎖DBエラーなら404を返さず503になる(self):
        sb, http, resend = _env()
        sb.attempts.rpc_errors['attempt_seal_recovery'] = RuntimeError('DB error')
        response = _recover(sb, http, resend)
        assert response.status_code == 503 and response.json()['detail'] == _UNAVAILABLE
        assert CID_A not in sb.attempts.rows
        http.post.assert_not_called()

    def test_failedの再試行が先に進めば封鎖せず処理中と判定する(self):
        sb, http, resend = _env()
        _seed(sb, 'failed', stock_state='released', snapshot=None)
        def retry_first():
            sb.attempts.rows[CID_A].update(status='processing', attempt_no=2)
            sb.attempts.before_rpc.pop('attempt_seal_recovery')
        sb.attempts.before_rpc['attempt_seal_recovery'] = retry_first
        response = _recover(sb, http, resend)
        assert response.status_code == 429
        assert sb.attempts.rows[CID_A]['attempt_no'] == 2
        assert sb.attempts.rows[CID_A]['status'] == 'processing'
