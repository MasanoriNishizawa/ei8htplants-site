"""全額ポイント払い（カードの請求が 0 円の注文。044）のテスト（backend/app/routes/orders.py）。

確かめること:
- 小計が 100 の倍数で、まとめて発送（combined）・イベント受け取り（event）なら、全額ポイントで注文でき、Square を呼ばないこと
  （応答・保存した注文・試行の状態・口座の残高・確認メールの取引番号「カード決済なし（ポイントで全額）」）
- 使えるポイントの上限（_max_points_for）: 送料 0 の event・combined は「小計が 100 の倍数なら小計、そうでなければ
  floor100(小計 - 100)」。standard は今までどおり
- 小計が 100 の倍数でないときは全額ポイントにできず（409 points_over_limit）、上限まで使うと端数をカードで払うこと
- 通常発送（standard）は 0 円にできないこと（送料 0 の送料表でも上限で止まる。_is_free_order も 400）
- source_id が無く合計が 1 円以上なら 400（行を作らない・Square に触れない）。expected_total の照合（409）が先
- 0 円なのに expected_total・expected_points_used が無いと 400
- 保存に失敗したら、在庫とポイントを戻して failed にし「注文は確定していません」の 500（課金の通知を出さない）
- recover（_fail_unlinked_attempt）が先に試行を failed にしたときは、DB 関数が保存を拒み、注文を作らないこと
- 全額ポイント払いの注文のキャンセルは order_cancel だけで、Square に触れないこと

Square・DB・メール・Supabase Auth はすべてモック（tests/orders/_attempts_fake.py のメモリ上の再現を使う）。本番には接続しない。
"""
from unittest.mock import MagicMock, patch

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from app.auth import require_auth
from app.main import app
from app.routes.orders import (
    SIZES,
    OrderBody,
    _FREE_ORDER_NOT_SAVED_MESSAGE,
    _SOURCE_REQUIRED_MESSAGE,
    _ZERO_TOTAL_MESSAGE,
    _is_free_order,
    _max_points_for,
)
from tests.members._fakes import UID_A
from tests.orders.test_orders import ORDER_REQUEST, SAMPLE_PRODUCT
from tests.orders.test_orders_checkout_id import CID_A
from tests.orders.test_orders_hardening import _rpc_names
from tests.orders.test_orders_points import _TOKYO_60, _env, _member_post, _post

# 変数の内容: _SUBTOTAL: ORDER_REQUEST の商品の小計（単価 3000 円 × 1 個。100 の倍数）。
_SUBTOTAL = 3000
# 変数の内容: _EVENT_ID: イベント受け取りのテストで使うイベントの ID（UUID の形のダミー）。
_EVENT_ID = '33333333-3333-4333-8333-333333333333'
# 変数の内容: _FREE_MAIL_TEXT: 全額ポイント払いの確認メールの取引番号の欄に出る文字列。
_FREE_MAIL_TEXT = 'カード決済なし（ポイントで全額）'


def _free_body(delivery_method: str = 'combined', points: int = _SUBTOTAL, **extra) -> dict:
    """全額ポイント払いの注文の入力（checkout_id 付き・source_id なし）を作る。

    Args:
        delivery_method: 受け取り方法（combined・event・standard）
        points: 使うポイント（既定は小計と同じ 3000）
        extra: 上書き・追加する項目

    Returns:
        注文の入力の辞書（expected_total は「小計 - points」、expected_points_used は points）
    """
    # 1. ORDER_REQUEST から source_id を外し、checkout_id・受け取り方法・ポイント・画面で見た金額を足す
    body = {k: v for k, v in ORDER_REQUEST.items() if k != 'source_id'}
    body.update({'checkout_id': CID_A, 'delivery_method': delivery_method, 'expected_shipping_fee': 0,
                 'points_to_use': points, 'expected_points_used': points, 'expected_total': _SUBTOTAL - points})
    if delivery_method == 'event':
        body['event_id'] = _EVENT_ID
    body.update(extra)
    return body


def _with_event(sb: MagicMock) -> MagicMock:
    """DB のモックに、公開中のイベント 1 件を返す events の表を足す。

    Args:
        sb: _env で作った DB のモック

    Returns:
        同じモック（table の振り分けに events を足したもの）
    """
    # 1. events の表だけ差し替え、ほかは元の振り分けに任せる
    events_tbl = MagicMock()
    events_tbl.select.return_value.eq.return_value.limit.return_value.execute.return_value.data = [
        {'id': _EVENT_ID, 'name': '植物市'}]
    pick = sb.table.side_effect
    sb.table.side_effect = lambda name: events_tbl if name == 'events' else pick(name)
    return sb


def _set_price(sb: MagicMock, price: int) -> None:
    """DB のモックが返す商品 product-1 の単価を変える。

    Args:
        sb: _env で作った DB のモック
        price: 単価（円）
    """
    # 1. products の読み込み（select.in_.execute）の結果を差し替える
    sb.table('products').select.return_value.in_.return_value.execute.return_value.data = [
        {**SAMPLE_PRODUCT, 'price': price, 'stock': 5}]


def _sent_mails(resend: MagicMock) -> list[dict]:
    """送ったメールの内容（resend.Emails.send に渡した辞書）を返す。

    Args:
        resend: メールのモック

    Returns:
        送った順のメールの辞書のリスト
    """
    # 1. 呼び出しの最初の引数を集める
    return [c.args[0] for c in resend.Emails.send.call_args_list]


@pytest.fixture(autouse=True)
def _clear_overrides():
    """依存関数の上書きをテストの前後で消す。"""
    app.dependency_overrides.clear()
    yield
    app.dependency_overrides.clear()


class TestFreeOrderSuccess:
    """全額ポイント払いが通る場合。"""

    def test_まとめて発送で小計と同じポイントを使うと0円で保存しSquareを呼ばない(self):
        """combined・小計 3000・3000 ポイントは 200。応答は合計 0・付与 0。Square の注文・決済 API を呼ばず、
        注文は支払い ID なし・合計 0 で保存され、試行は completed・ポイントは consumed、口座から 3000 減ること。"""
        sb, http, resend = _env()
        resp = _member_post(sb, http, resend, _free_body('combined'))
        assert resp.status_code == 200, resp.text
        assert resp.json() == {'order_id': 'order-saved-1', 'points_used': 3000, 'points_awarded': 0, 'total': 0}
        http.post.assert_not_called()
        http.put.assert_not_called()
        saved_order = sb.attempts.saved[0][0]
        assert saved_order['total'] == 0 and saved_order['points_used'] == 3000 and saved_order['shipping_fee'] == 0
        assert saved_order['square_payment_id'] is None and saved_order['member_id'] == UID_A
        row = sb.attempts.rows[CID_A]
        assert row['status'] == 'completed' and row['point_state'] == 'consumed'
        assert row['square_order_id'] is None and row['square_payment_id'] is None
        assert sb.attempts.balances[UID_A] == 10_000 - 3000
        assert sb.attempts.stock['product-1'] == 4

    def test_イベント受け取りでも全額ポイントで保存できる(self):
        """event・送料 0・小計 3000 を 3000 ポイントで払うと 200（合計 0）で、Square を呼ばないこと。"""
        sb, http, resend = _env()
        _with_event(sb)
        with patch('app.routes.orders.is_event_published', return_value=True), \
             patch('app.routes.orders.is_past_event', return_value=False):
            resp = _member_post(sb, http, resend, _free_body('event'))
        assert resp.status_code == 200, resp.text
        assert resp.json()['total'] == 0
        http.post.assert_not_called()
        assert sb.attempts.saved[0][0]['delivery_method'] == 'event'

    def test_確認メールの取引番号はカード決済なしと書く(self):
        """購入者への確認メールの【取引番号】は「カード決済なし（ポイントで全額）」で、管理者への通知に
        「ポイントのみ（カード決済なし）」が入ること。CRITICAL の通知は送らないこと。"""
        sb, http, resend = _env()
        assert _member_post(sb, http, resend, _free_body('combined')).status_code == 200
        mails = _sent_mails(resend)
        customer = [m for m in mails if m['to'] == [ORDER_REQUEST['customer_email']]]
        assert len(customer) == 1 and f'【取引番号】  {_FREE_MAIL_TEXT}' in customer[0]['text']
        admin = [m for m in mails if '新規注文' in m['subject']]
        assert len(admin) == 1 and 'ポイントのみ（カード決済なし）' in admin[0]['text']
        assert not any('CRITICAL' in m['subject'] for m in mails)

    def test_source_idが送られても0円ならSquareを呼ばない(self):
        """全額ポイント払いの注文に source_id が付いていても使わず、Square を呼ばずに保存すること。"""
        sb, http, resend = _env()
        resp = _member_post(sb, http, resend, _free_body('combined', source_id='nonce-from-square'))
        assert resp.status_code == 200, resp.text
        http.post.assert_not_called()

    def test_DBの確保には小計と同じポイントを渡す(self):
        """attempt_reserve_v2 が呼ばれ（在庫とポイントを一緒に確保）、Square の関数は呼ばれないこと。"""
        sb, http, resend = _env()
        assert _member_post(sb, http, resend, _free_body('combined')).status_code == 200
        assert 'attempt_reserve_v2' in _rpc_names(sb) and 'attempt_save_order' in _rpc_names(sb)
        assert any(k == 'hold' and d == -3000 for (_m, _key, k, d) in sb.attempts.ledger)


class TestFreeOrderLimit:
    """使えるポイントの上限（044 の式）。"""

    @pytest.mark.parametrize('subtotal,shipping,method,expected', [
        # 送料 0 の event・combined: 100 の倍数なら小計、そうでなければ floor100(小計 - 100)
        (3000, 0, 'combined', 3000), (3000, 0, 'event', 3000), (100, 0, 'combined', 100),
        (3050, 0, 'combined', 2900), (3050, 0, 'event', 2900), (150, 0, 'event', 0), (199, 0, 'combined', 0),
        (250, 0, 'combined', 100), (99, 0, 'combined', 0), (0, 0, 'combined', 0),
        # standard は今までどおり min(小計, 合計 - 100) を 100 単位に切り下げ
        (3000, 940, 'standard', 3000), (3000, 0, 'standard', 2900), (3050, 940, 'standard', 3000),
        (1234, 0, 'standard', 1100),
    ])
    def test_上限の式(self, subtotal, shipping, method, expected):
        """_max_points_for が受け取り方法・送料・小計から上の上限を返すこと。"""
        assert _max_points_for(subtotal, shipping, method) == expected

    def test_小計が100の倍数でないと全額ポイントは409で上限はfloor100(self):
        """単価 3050 円の combined で 3000 ポイントは 409（points_over_limit・max_points=2900）で、行を作らず
        Square にも触れないこと（全額ポイントにはできない）。"""
        sb, http, resend = _env()
        _set_price(sb, 3050)
        resp = _member_post(sb, http, resend, _free_body('combined', points=3000, expected_subtotal=3050,
                                                         expected_total=50))
        assert resp.status_code == 409
        assert resp.json()['detail']['code'] == 'points_over_limit' and resp.json()['detail']['max_points'] == 2900
        assert sb.attempts.rows == {} and http.orders == []

    def test_小計が100の倍数でないとき上限まで使うと端数をカードで払う(self):
        """単価 3050 円の combined で 2900 ポイントを使うと、合計 150 円をカードで払う（Square の決済額 150）こと。"""
        sb, http, resend = _env()
        _set_price(sb, 3050)
        resp = _member_post(sb, http, resend, _free_body('combined', points=2900, expected_subtotal=3050,
                                                         expected_total=150, source_id='nonce-from-square'))
        assert resp.status_code == 200, resp.text
        assert resp.json()['total'] == 150
        assert http.payments[0]['amount_money'] == {'amount': 150, 'currency': 'JPY'}


class TestFreeOrderRejected:
    """0 円にできない・入力が足りない場合。"""

    def test_通常発送は送料0の送料表でも全額ポイントにできない(self):
        """standard で送料表が 0 円のとき、3000 ポイントは 409（points_over_limit・max_points=2900）。行を作らないこと。"""
        sb, http, resend = _env()
        body = _free_body('standard')
        with patch('app.routes.orders.get_shipping_rates', return_value={s: {'東京都': 0} for s in SIZES}):
            resp = _member_post(sb, http, resend, body)
        assert resp.status_code == 409, resp.text
        assert resp.json()['detail']['code'] == 'points_over_limit' and resp.json()['detail']['max_points'] == 2900
        assert sb.attempts.rows == {} and http.orders == []

    def test_通常発送は送料があるので合計が残りカードが要る(self):
        """standard（送料 940 円）で小計と同じ 3000 ポイントを使うと、合計は送料の 940 円で、source_id が無ければ 400 になること。"""
        sb, http, resend = _env()
        body = _free_body('standard', expected_shipping_fee=_TOKYO_60, expected_total=_TOKYO_60)
        resp = _member_post(sb, http, resend, body)
        assert resp.status_code == 400
        assert resp.json() == {'detail': _SOURCE_REQUIRED_MESSAGE}
        assert sb.attempts.rows == {} and http.orders == []

    @pytest.mark.parametrize('method,shipping,subtotal,points,member,expected_total,expected_points', [
        ('standard', 0, 3000, 3000, 'm', 0, 3000),   # 通常発送
        ('combined', 100, 3000, 3000, 'm', 0, 3000),  # 送料がある
        ('combined', 0, 0, 0, 'm', 0, 0),             # 0 円の商品だけ（ポイントを使っていない）
        ('combined', 0, 3000, 3000, None, 0, 3000),   # 会員を確かめられない
        ('combined', 0, 3000, 3000, 'm', None, 3000),  # expected_total が無い
        ('combined', 0, 3000, 3000, 'm', 0, None),    # expected_points_used が無い
    ])
    def test_0円の条件を満たさなければ400(self, method, shipping, subtotal, points, member, expected_total, expected_points):
        """_is_free_order は、合計 0 円で条件のどれかが欠けると 400（_ZERO_TOTAL_MESSAGE）にすること。"""
        body = OrderBody(**{**{k: v for k, v in ORDER_REQUEST.items() if k != 'source_id'},
                            'delivery_method': method, 'points_to_use': points,
                            'expected_total': expected_total, 'expected_points_used': expected_points})
        with pytest.raises(HTTPException) as exc:
            _is_free_order(body, member, subtotal, shipping, 0)
        assert exc.value.status_code == 400 and exc.value.detail == _ZERO_TOTAL_MESSAGE

    def test_条件をすべて満たす0円はTrue(self):
        """combined・送料 0・小計 3000・使用 3000・会員・expected_* ありなら True（全額ポイント払い）。"""
        body = OrderBody(**_free_body('combined'))
        assert _is_free_order(body, UID_A, 3000, 0, 0) is True

    def test_ポイントを使わない0円はcheckout_id付きでも400(self):
        """単価 0 円の商品だけをまとめて発送（送料 0）で、ポイントを使わずに注文すると、checkout_id 付きでも 400
        （_ZERO_TOTAL_MESSAGE）で、在庫を減らさず Square にも触れないこと。"""
        sb, http, resend = _env()
        _set_price(sb, 0)
        body = {**ORDER_REQUEST, 'checkout_id': CID_A, 'delivery_method': 'combined'}
        resp = _member_post(sb, http, resend, body)
        assert resp.status_code == 400
        assert resp.json() == {'detail': _ZERO_TOTAL_MESSAGE}
        http.post.assert_not_called()
        assert sb.attempts.stock['product-1'] == 5

    def test_0円でexpected_totalが無いとAPIは400で行を片付ける(self):
        """expected_total を送らない全額ポイントの注文は 400（_ZERO_TOTAL_MESSAGE）で、Square に触れず、
        ポイントと在庫は減らないこと。"""
        sb, http, resend = _env()
        body = _free_body('combined')
        body.pop('expected_total')
        resp = _member_post(sb, http, resend, body)
        assert resp.status_code == 400
        assert resp.json() == {'detail': _ZERO_TOTAL_MESSAGE}
        http.post.assert_not_called()
        assert sb.attempts.balances[UID_A] == 10_000 and sb.attempts.stock['product-1'] == 5

    def test_source_idなしで合計が1円以上なら400で行を作らない(self):
        """checkout_id 付き・ポイントなし・source_id なしの注文は 400（_SOURCE_REQUIRED_MESSAGE）で、
        試行の行を作らず、Square にも触れないこと。"""
        sb, http, resend = _env()
        body = {k: v for k, v in ORDER_REQUEST.items() if k != 'source_id'} | {'checkout_id': CID_A}
        resp = _post(sb, http, resend, body)
        assert resp.status_code == 400
        assert resp.json() == {'detail': _SOURCE_REQUIRED_MESSAGE}
        assert sb.attempts.rows == {} and http.orders == []

    def test_source_idなしでも合計の食い違いは409が先(self):
        """source_id が無くても、画面で見た合計（expected_total）が違えば 409（total_changed）を先に返すこと。"""
        sb, http, resend = _env()
        body = {k: v for k, v in ORDER_REQUEST.items() if k != 'source_id'} | {'checkout_id': CID_A, 'expected_total': 1}
        resp = _post(sb, http, resend, body)
        assert resp.status_code == 409
        assert resp.json()['detail']['code'] == 'total_changed'
        assert sb.attempts.rows == {} and http.orders == []

    def test_checkout_idなしの流れでsource_idが無ければ400(self):
        """checkout_id の無い従来の流れでも、source_id が無ければ 400（_SOURCE_REQUIRED_MESSAGE）で、在庫と Square に触れないこと。"""
        sb, http, resend = _env()
        body = {k: v for k, v in ORDER_REQUEST.items() if k != 'source_id'}
        resp = _post(sb, http, resend, body)
        assert resp.status_code == 400
        assert resp.json() == {'detail': _SOURCE_REQUIRED_MESSAGE}
        http.post.assert_not_called()
        assert 'decrement_stock' not in _rpc_names(sb)

    def test_ゲストは全額ポイントにできない(self):
        """会員のトークンが無い全額ポイントの注文は 409（points_member_required）で、行を作らないこと。"""
        sb, http, resend = _env()
        resp = _post(sb, http, resend, _free_body('combined'))
        assert resp.status_code == 409
        assert resp.json()['detail']['code'] == 'points_member_required'
        assert sb.attempts.rows == {} and http.orders == []


class TestFreeOrderSaveFailure:
    """全額ポイント払いの保存に失敗した場合。"""

    def test_保存に失敗したらポイントと在庫を戻してfailedにする(self):
        """attempt_save_order が失敗すると 500（「注文は確定していません。もう一度お試しください。」）で、口座の残高と在庫が
        元に戻り、試行は failed、注文は保存されないこと。課金の通知（CRITICAL・「課金」「Square」）を送らないこと。"""
        sb, http, resend = _env()
        sb.attempts.rpc_errors['attempt_save_order'] = RuntimeError('db down')
        resp = _member_post(sb, http, resend, _free_body('combined'))
        assert resp.status_code == 500
        assert resp.json() == {'detail': _FREE_ORDER_NOT_SAVED_MESSAGE}
        assert sb.attempts.balances[UID_A] == 10_000
        assert sb.attempts.stock['product-1'] == 5
        row = sb.attempts.rows[CID_A]
        assert row['status'] == 'failed' and row['point_state'] == 'released' and row['stock_state'] == 'released'
        assert sb.attempts.saved == []
        http.post.assert_not_called()
        for mail in _sent_mails(resend):
            assert '課金' not in mail['subject'] + mail['text'] and 'Square' not in mail['subject'] + mail['text']

    def test_失敗のあと同じ購入IDで押し直すと新しい試行で保存できる(self):
        """保存失敗（failed）のあと、同じ checkout_id で送り直すと次の試行に進み、全額ポイントで保存できること。"""
        sb, http, resend = _env()
        sb.attempts.rpc_errors['attempt_save_order'] = RuntimeError('db down')
        assert _member_post(sb, http, resend, _free_body('combined')).status_code == 500
        del sb.attempts.rpc_errors['attempt_save_order']
        resp = _member_post(sb, http, resend, _free_body('combined'))
        assert resp.status_code == 200, resp.text
        assert sb.attempts.rows[CID_A]['attempt_no'] == 2 and sb.attempts.rows[CID_A]['status'] == 'completed'
        assert sb.attempts.balances[UID_A] == 10_000 - 3000
        http.post.assert_not_called()

    def test_recoverが先にfailedにしたら保存を拒み注文を作らない(self):
        """保存の直前に recover（_fail_unlinked_attempt）が試行を failed に確定した状況では、DB 関数が
        'free order attempt not processing' で保存を拒み、注文は作られず、ポイントと在庫は戻り、
        「注文は確定していません」の 500 になること。"""
        sb, http, resend = _env()

        def recover_wins():
            """recover の _fail_unlinked_attempt と同じく、先に failed に確定する（在庫はまだ確保中）。"""
            sb.attempts.rows[CID_A]['status'] = 'failed'

        sb.attempts.before_rpc['attempt_save_order'] = recover_wins
        resp = _member_post(sb, http, resend, _free_body('combined'))
        assert resp.status_code == 500
        assert resp.json() == {'detail': _FREE_ORDER_NOT_SAVED_MESSAGE}
        assert sb.attempts.saved == [] and sb.attempts.orders == {}
        assert sb.attempts.balances[UID_A] == 10_000 and sb.attempts.stock['product-1'] == 5
        assert sb.attempts.rows[CID_A]['status'] == 'failed'
        http.post.assert_not_called()

    def test_保存の関数はSquareの注文IDがある0円の試行を拒む(self):
        """（DB 関数の再現）合計 0 円の保存は、試行に Square の注文 ID があれば 'free order attempt not processing' で止まり、
        何も保存しないこと。"""
        sb, _http, _resend = _env()
        fake = sb.attempts
        snapshot = {'order': {'subtotal': 3000, 'shipping_fee': 0, 'total': 0, 'points_used': 3000,
                              'delivery_method': 'combined'},
                    'items': [{'product_id': 'product-1', 'product_name': 'x', 'price': 3000, 'quantity': 1}]}
        fake.seed(CID_A, status='processing', stock_state='reserved', point_state='held', points_used=3000,
                  points_member_id=UID_A, square_order_id='sq-order-1', snapshot=snapshot)
        with pytest.raises(Exception, match='free order attempt not processing'):
            fake.rpc('attempt_save_order', {'p_checkout_id': CID_A, 'p_attempt_no': 1,
                                            'p_order': {**snapshot['order'], 'square_payment_id': None},
                                            'p_items': snapshot['items']}).execute()
        assert fake.saved == [] and fake.rows[CID_A]['stock_state'] == 'reserved'


class TestFreeOrderCancel:
    """全額ポイント払いの注文のキャンセル。"""

    def test_キャンセルはorder_cancelだけでSquareに触れない(self):
        """POST /api/orders/{id}/cancel は order_cancel を呼んで使用ポイントを戻すだけで、Square の API を呼ばないこと。"""
        sb, http = MagicMock(), MagicMock()
        sb.rpc.return_value.execute.return_value.data = {'result': 'cancelled', 'points_revoked': 0, 'points_refunded': 3000}
        app.dependency_overrides[require_auth] = lambda: {'id': 'admin'}
        with patch('app.routes.orders.admin_supabase', sb), patch('app.routes.orders.http', http):
            resp = TestClient(app).post('/api/orders/11111111-1111-4111-8111-111111111111/cancel')
        assert resp.status_code == 200
        assert resp.json() == {'result': 'cancelled', 'points_revoked': 0, 'points_refunded': 3000}
        assert [c.args[0] for c in sb.rpc.call_args_list] == ['order_cancel']
        http.post.assert_not_called()
        http.put.assert_not_called()
