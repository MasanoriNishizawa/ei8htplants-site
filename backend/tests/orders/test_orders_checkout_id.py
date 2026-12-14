"""注文の checkout_id（二重請求の防止）のテスト。

Square・DB・メールはすべてモック。本物には接続しない。
"""
import uuid
from unittest.mock import MagicMock

from tests.orders.test_orders import ORDER_REQUEST, _fake_response, _make_admin_sb_for_create
from tests.orders.test_orders_hardening import _post_order, _rpc_names
from tests.orders.test_orders_square_retry import (
    _DECLINED, _critical_subjects, _make_scripted_http, _ok_payment,
)

# 変数の内容: CID_A / CID_B: テストで使う購入ごとの UUID（別の値）。
CID_A = '11111111-1111-4111-8111-111111111111'
CID_B = '22222222-2222-4222-8222-222222222222'


def _body(cid: str | None) -> dict:
    """注文の入力に checkout_id を付けた辞書を返す。

    Args:
        cid: 付ける checkout_id（None なら付けない）

    Returns:
        ORDER_REQUEST に checkout_id を足した（または足さない）辞書
    """
    # 1. cid が None なら付けない
    return {**ORDER_REQUEST, **({'checkout_id': cid} if cid else {})}


def _sb_with_existing(existing_id: str | None, has_items: bool = True) -> MagicMock:
    """checkout_id での既存の注文の検索結果と、その明細の有無を指定した DB モックを返す。

    orders の検索（select.eq.limit）と order_items の明細確認（同じチェーン）を、テーブル名で出し分ける。
    orders への insert と products の取得は従来のモックのまま。

    Args:
        existing_id: 既存の注文 ID（None なら見つからない）
        has_items: 既存の注文に明細があるか

    Returns:
        admin_supabase のモック。orders 検索の結果は sb.orders_exec、明細確認の結果は sb.items_exec で差し替えられる
    """
    # 1. 基本のモックを作り、テーブルごとの実行結果を用意する
    sb = _make_admin_sb_for_create()
    base_table = sb.table.return_value
    orders_tbl, items_tbl = MagicMock(), MagicMock()
    orders_tbl.select.return_value.eq.return_value.limit.return_value.execute.return_value.data = (
        [{'id': existing_id}] if existing_id else []
    )
    items_tbl.select.return_value.eq.return_value.limit.return_value.execute.return_value.data = (
        [{'id': 'item-1'}] if has_items else []
    )
    sb.orders_exec = orders_tbl.select.return_value.eq.return_value.limit.return_value.execute
    sb.items_exec = items_tbl.select.return_value.eq.return_value.limit.return_value.execute
    # 2. select(...).eq の検索だけテーブル別に差し替え、それ以外（insert など）は元のモックへ流す
    orders_tbl.insert = base_table.insert
    orders_tbl.select.return_value.in_ = base_table.select.return_value.in_
    items_tbl.insert = base_table.insert

    def pick(name: str) -> MagicMock:
        """テーブル名に応じたモックを返す。"""
        if name == 'order_items':
            return items_tbl
        if name == 'orders':
            return orders_tbl
        return base_table

    sb.table.side_effect = pick
    sb.orders_tbl = orders_tbl
    return sb


def _keys(http: MagicMock) -> tuple[str, str]:
    """注文作成と決済に渡された idempotency_key を返す。

    Args:
        http: Square への送信を記録した HTTP モック

    Returns:
        (注文作成のキー, 決済のキー)
    """
    # 1. post の呼び出しを URL で分ける
    order = next(c.kwargs['json']['idempotency_key'] for c in http.post.call_args_list if c.args[0].endswith('/v2/orders'))
    pay = next(c.kwargs['json']['idempotency_key'] for c in http.post.call_args_list if c.args[0].endswith('/v2/payments'))
    return order, pay


def _inserted_orders_row(sb: MagicMock) -> dict:
    """orders への最初の insert に渡された列の辞書を返す。

    Args:
        sb: _sb_with_existing で作った DB モック

    Returns:
        挿入データの辞書
    """
    # 1. insert は共通のモックなので、最初の呼び出しが orders 本体
    return sb.orders_tbl.insert.call_args_list[0].args[0]


class TestCheckoutId:
    def test_保存済みなら決済せず同じ応答(self):
        """保存済みの checkout_id で再送すると、Square も在庫も触らず既存の注文を返すこと。"""
        sb = _sb_with_existing('order-existing')
        http = _make_scripted_http([_ok_payment()])
        resp = _post_order(_body(CID_A), sb, http)
        assert resp.status_code == 200
        assert resp.json() == {'order_id': 'order-existing'}
        http.post.assert_not_called()
        assert _rpc_names(sb) == []

    def test_キーはcheckout_idから決まる(self):
        """同じ checkout_id なら同じキー、別なら別のキー。注文作成と決済のキーは別の値であること。"""
        results = []
        for cid in (CID_A, CID_A, CID_B):
            http = _make_scripted_http([_ok_payment()])
            resp = _post_order(_body(cid), _sb_with_existing(None), http)
            assert resp.status_code == 200
            results.append(_keys(http))
        assert results[0] == results[1]
        assert results[0][0] != results[2][0] and results[0][1] != results[2][1]
        assert results[0][0] != results[0][1]
        assert results[0][1] == str(uuid.uuid5(uuid.UUID('6f1c2b7e-3a54-4c1d-9b0e-2d8a5e7f4c10'), f'{CID_A}:payment'))

    def test_checkout_idなしは従来どおり(self):
        """checkout_id が無いと毎回別のキーになり、保存済みの検索もしないこと。"""
        sb = _sb_with_existing(None)
        h1, h2 = _make_scripted_http([_ok_payment()]), _make_scripted_http([_ok_payment()])
        assert _post_order(_body(None), sb, h1).status_code == 200
        assert _post_order(_body(None), sb, h2).status_code == 200
        assert _keys(h1) != _keys(h2)
        sb.orders_tbl.select.return_value.eq.assert_not_called()
        assert 'checkout_id' not in _inserted_orders_row(sb)

    def test_checkout_idを注文に保存する(self):
        """注文の保存に checkout_id が入ること。"""
        sb = _sb_with_existing(None)
        assert _post_order(_body(CID_A), sb, _make_scripted_http([_ok_payment()])).status_code == 200
        assert _inserted_orders_row(sb)['checkout_id'] == CID_A

    def test_決済でKEY_REUSEDなら不明扱い(self):
        """IDEMPOTENCY_KEY_REUSED は取り消さず・在庫を戻さず・管理者に通知して 502 になること。"""
        sb = _sb_with_existing(None)
        reused = _fake_response(False, {'errors': [{'code': 'IDEMPOTENCY_KEY_REUSED', 'detail': 'x'}]}, 400)
        http = _make_scripted_http([reused])
        resend = MagicMock()
        resp = _run_with(sb, http, resend, CID_A)
        assert resp.status_code == 502
        assert 'increment_stock' not in _rpc_names(sb)
        http.put.assert_not_called()
        assert len(_critical_subjects(resend)) == 1

    def test_通常のカード拒否は従来どおり402(self):
        """KEY_REUSED 以外の 4xx は 402 で、在庫を戻し注文を取り消すこと。"""
        sb = _sb_with_existing(None)
        http = _make_scripted_http([_fake_response(False, _DECLINED, 402)])
        resp = _post_order(_body(CID_A), sb, http)
        assert resp.status_code == 402
        assert 'increment_stock' in _rpc_names(sb)
        assert http.put.call_count == 1

    def test_UNIQUE違反なら在庫を戻して既存の注文を返す(self):
        """保存で 23505 が起きたら、在庫を戻し、先に保存された注文の成功応答を返すこと。"""
        sb = _sb_with_existing('order-first')
        # 1 回目の検索（最初の確認）は空、保存で UNIQUE 違反、2 回目の検索で既存が見つかる
        sb.orders_exec.side_effect = [MagicMock(data=[]), MagicMock(data=[{'id': 'order-first'}])]
        err = Exception('duplicate key value violates unique constraint')
        err.code = '23505'
        sb.orders_tbl.insert.return_value.execute.side_effect = err
        resp = _post_order(_body(CID_A), sb, _make_scripted_http([_ok_payment()]))
        assert resp.status_code == 200
        assert resp.json() == {'order_id': 'order-first'}
        assert 'increment_stock' in _rpc_names(sb)

    def test_明細なしの既存注文は500と通知(self):
        """保存済みの注文に明細が無いときは成功扱いにせず、管理者に通知して 500 になること。"""
        sb = _sb_with_existing('order-existing', has_items=False)
        http = _make_scripted_http([_ok_payment()])
        resend = MagicMock()
        resp = _run_with(sb, http, resend, CID_A)
        assert resp.status_code == 500
        http.post.assert_not_called()
        assert len(_critical_subjects(resend)) == 1

    def test_UNIQUE違反で既存に明細がなければ500と通知(self):
        """同時送信の UNIQUE 違反で見つけた既存の注文に明細が無いときも、500 と通知になること。"""
        sb = _sb_with_existing('order-first', has_items=False)
        sb.orders_exec.side_effect = [MagicMock(data=[]), MagicMock(data=[{'id': 'order-first'}])]
        err = Exception('duplicate key value violates unique constraint')
        err.code = '23505'
        sb.orders_tbl.insert.return_value.execute.side_effect = err
        resend = MagicMock()
        resp = _run_with(sb, _make_scripted_http([_ok_payment()]), resend, CID_A)
        assert resp.status_code == 500
        assert len(_critical_subjects(resend)) == 1

    def test_不正な形式は422(self):
        """UUID でない checkout_id は 422 になること。"""
        sb = _make_admin_sb_for_create()
        http = _make_scripted_http([_ok_payment()])
        resp = _post_order({**ORDER_REQUEST, 'checkout_id': 'not-a-uuid'}, sb, http)
        assert resp.status_code == 422
        http.post.assert_not_called()


def _run_with(sb, http, resend, cid):
    """メール通知つきで checkout_id 付きの注文を送る。

    Args:
        sb: admin_supabase のモック
        http: Square への送信のモック
        resend: メール送信のモック（管理者通知の確認用）
        cid: 付ける checkout_id

    Returns:
        注文 API の応答（サーバー例外は送出せず応答として受ける）
    """
    # 1. 管理者通知を有効にして送る
    return _post_order(_body(cid), sb, http, resend, resend_key='k', contact_to='admin@example.com',
                       raise_server_exceptions=False)
