"""イベント受け取り（event）の注文で住所を任意にした変更のテスト（backend/app/routes/orders.py）。

確かめること:
- event では住所の 4 列（postal_code・prefecture・city・address_line1）を送らなくても（キー無し・空文字・空白だけ・null）
  注文でき、4 列は ''（空文字。NOT NULL の列なので None ではない）で保存されること
- event で住所を入力したら、前後の空白を除いた値がそのまま保存されること（サーバーは捨てない）
- standard・combined では 4 列のどれかが「無い・空・空白だけ」なら 422 で、在庫の確保も Square の呼び出しもしないこと。
  エラー文に住所の値が入らないこと
- event の注文が完了したあと、同じ checkout_id で商品・イベント・ポイントを変えて送ると 409、同じ内容なら既存の注文 ID
  （prefecture が '' の注文でも、保存済みの内容との照合を飛ばさない）
- event の結果不明の試行を recover すると、住所が '' の snapshot から注文を保存し、メールを送れること
- 管理者への新規注文通知の「お届け先」: event で住所が空なら「なし（イベント受け取り）」、入力があれば住所
- 指紋は保存する値（strip 後の prefecture）で作られること

Square・DB・メール・Supabase Auth はすべてモック。本番には接続しない。
"""
from contextlib import ExitStack
from unittest.mock import MagicMock, patch

import pytest

from app.main import app
from app.routes.orders import (
    _ADDRESS_REQUIRED_MESSAGE,
    OrderBody,
    _body_from_snapshot,
    _build_snapshot,
    _checkout_fingerprint,
)
from tests.orders._attempts_fake import attach_pickup_codes
from tests.orders.test_orders import ORDER_REQUEST, _make_admin_sb_for_create, _make_http_mock_success
from tests.orders.test_orders_attempts import _PAID_TENDER, _snap, _sq_order, _sq_payment
from tests.orders.test_orders_attempts import _env as _attempts_env
from tests.orders.test_orders_checkout_id import CID_A
from tests.orders.test_orders_free_points import _with_event
from tests.orders.test_orders_hardening import _post_order
from tests.orders.test_orders_points import _env as _points_env
from tests.orders.test_orders_points import _member_post, _post
from tests.orders.test_orders_recover_price import _recover

# 変数の内容: EVENT_ID: テストで使う受け取りイベントの ID（UUID の形のダミー。_with_event が返すイベントと同じ）。
EVENT_ID = '33333333-3333-4333-8333-333333333333'
# 変数の内容: OTHER_EVENT_ID: 別のイベントの ID（同じ checkout_id でイベントを変えた再送に使う）。
OTHER_EVENT_ID = '44444444-4444-4444-8444-444444444444'
# 変数の内容: ADDRESS_KEYS: 住所の 4 列（event では任意、standard・combined では必須）。
ADDRESS_KEYS = ('postal_code', 'prefecture', 'city', 'address_line1')
# 変数の内容: NO_EVENT_ADDRESS_LINE: event で住所が空のときの、管理者通知の「お届け先」の行。
NO_EVENT_ADDRESS_LINE = 'お届け先: なし（イベント受け取り）'


def _without_address(payload: dict) -> dict:
    """注文の入力から住所の 4 列と建物名のキーを外した辞書を返す。

    Args:
        payload: 注文の入力

    Returns:
        住所のキーが無い辞書（元の辞書は変えない）
    """
    # 1. 住所の 4 列と address_line2 を除く
    return {k: v for k, v in payload.items() if k not in (*ADDRESS_KEYS, 'address_line2')}


def _event_payload(**extra) -> dict:
    """住所なし（キー無し）のイベント受け取りの注文の入力を返す。

    Args:
        extra: 上書き・追加する項目

    Returns:
        注文の入力の辞書（delivery_method=event・event_id=EVENT_ID・送料 0 円）
    """
    # 1. ORDER_REQUEST から住所を外し、受け取り方法とイベントを足す
    return {**_without_address(ORDER_REQUEST), 'delivery_method': 'event', 'event_id': EVENT_ID,
            'expected_shipping_fee': 0, **extra}


def _event_sb() -> MagicMock:
    """checkout_id の無い注文（従来の流れ）用の DB モックに、公開中のイベント 1 件を返す読み取りを足す。引換番号の確保（045）も再現する。

    Returns:
        admin_supabase のモック（events の select.eq.limit.execute が植物市を返す。sb.pickup が引換番号の台帳の再現）
    """
    # 1. 注文作成用のモックに、イベントの読み取り結果を入れる（表の振り分けが無いので共通のチェーンに入れる）
    sb = _make_admin_sb_for_create()
    sb.table.return_value.select.return_value.eq.return_value.limit.return_value.execute.return_value.data = [
        {'id': EVENT_ID, 'name': '植物市'}]
    # 2. 引換番号の確保（reserve_pickup_code）だけメモリの再現に差し替える（在庫の RPC は元のまま）
    attach_pickup_codes(sb)
    return sb


def _event_open() -> ExitStack:
    """イベントを「公開中・終了前」として扱うパッチをまとめて返す。

    Returns:
        with に渡す ExitStack
    """
    # 1. 公開判定と終了判定を固定する
    stack = ExitStack()
    stack.enter_context(patch('app.routes.orders.is_event_published', return_value=True))
    stack.enter_context(patch('app.routes.orders.is_past_event', return_value=False))
    return stack


def _saved_order(sb: MagicMock) -> dict:
    """従来の流れ（checkout_id なし）で orders に insert した行を返す。

    Args:
        sb: _event_sb などで作った DB モック

    Returns:
        最初に insert した行の辞書
    """
    # 1. insert の最初の呼び出しの引数を返す
    return sb.table.return_value.insert.call_args_list[0].args[0]


def _mails(resend: MagicMock) -> list[dict]:
    """送ったメールの内容（resend.Emails.send に渡した辞書）を返す。

    Args:
        resend: メールのモック

    Returns:
        送った順のメールの辞書のリスト
    """
    # 1. 呼び出しの最初の引数を集める
    return [c.args[0] for c in resend.Emails.send.call_args_list]


def _admin_mail_text(resend: MagicMock) -> str:
    """管理者への新規注文通知の本文を返す（1 通だけ送られていることも確かめる）。

    Args:
        resend: メールのモック

    Returns:
        通知の本文
    """
    # 1. 件名に「新規注文」が入るメールを 1 通だけ拾う
    admin = [m for m in _mails(resend) if '新規注文' in m['subject']]
    assert len(admin) == 1
    return admin[0]['text']


class TestEventAddressOptional:
    """イベント受け取りでは住所を送らなくても注文でき、入力した住所はそのまま保存する。"""

    @pytest.mark.parametrize('address', [
        {},
        {'postal_code': '', 'prefecture': '', 'city': '', 'address_line1': ''},
        {'postal_code': '  ', 'prefecture': ' ', 'city': '\u3000', 'address_line1': '   '},
        {'postal_code': None, 'prefecture': None, 'city': None, 'address_line1': None, 'address_line2': None},
    ], ids=['キー無し', '空文字', '空白だけ', 'null'])
    def test_住所なしでも注文でき4列は空文字で保存される(self, address):
        """event で住所を送らない（キー無し・空文字・空白だけ・null）とき 200 になり、保存する 4 列は ''、
        建物名は None で、受け取り方法・送料 0 円も保存されること。"""
        sb, http = _event_sb(), _make_http_mock_success()
        with _event_open():
            resp = _post_order(_event_payload(**address), sb, http)
        assert resp.status_code == 200, resp.text
        saved = _saved_order(sb)
        assert {k: saved[k] for k in ADDRESS_KEYS} == {k: '' for k in ADDRESS_KEYS}
        assert saved['address_line2'] is None
        assert saved['delivery_method'] == 'event' and saved['event_id'] == EVENT_ID
        assert saved['shipping_fee'] == 0

    def test_住所を入力したら前後の空白を除いてそのまま保存される(self):
        """event でも住所を入力したら捨てずに保存すること（前後の空白は除く。建物名は入力のまま）。"""
        sb, http = _event_sb(), _make_http_mock_success()
        payload = _event_payload(postal_code=' 100-0001 ', prefecture='東京都 ', city=' 千代田区',
                                 address_line1='千代田1-1-1', address_line2='ビル 101')
        with _event_open():
            resp = _post_order(payload, sb, http)
        assert resp.status_code == 200, resp.text
        saved = _saved_order(sb)
        assert {k: saved[k] for k in ADDRESS_KEYS} == {
            'postal_code': '100-0001', 'prefecture': '東京都', 'city': '千代田区', 'address_line1': '千代田1-1-1'}
        assert saved['address_line2'] == 'ビル 101'

    def test_住所の一部だけ入力してもよい(self):
        """event で都道府県だけを入力したら、それだけを保存し、残りは '' になること。"""
        sb, http = _event_sb(), _make_http_mock_success()
        with _event_open():
            resp = _post_order(_event_payload(prefecture='東京都'), sb, http)
        assert resp.status_code == 200, resp.text
        saved = _saved_order(sb)
        assert saved['prefecture'] == '東京都'
        assert saved['postal_code'] == '' and saved['city'] == '' and saved['address_line1'] == ''

    def test_住所が長すぎれば422(self):
        """event でも、入力した住所の長さの上限（郵便番号 10 文字）は今までどおりで、超えたら 422 で決済しないこと。"""
        sb, http = _event_sb(), _make_http_mock_success()
        with _event_open():
            resp = _post_order(_event_payload(postal_code='1' * 11), sb, http)
        assert resp.status_code == 422
        http.post.assert_not_called()

    def test_イベントIDの検証は今のまま(self):
        """住所を任意にしても、event で event_id が無い・UUID でなければ 422 で決済しないこと。"""
        for bad in ({'event_id': None}, {'event_id': 'invalid'}):
            sb, http = _event_sb(), _make_http_mock_success()
            resp = _post_order(_event_payload(**bad), sb, http)
            assert resp.status_code == 422
            http.post.assert_not_called()
            sb.rpc.assert_not_called()

    def test_受け付けないイベントは住所なしでも決済前に400(self):
        """非公開のイベントなら、住所なしの event の注文でも 400 で、Square を呼ばないこと。"""
        sb, http = _event_sb(), _make_http_mock_success()
        with patch('app.routes.orders.is_event_published', return_value=False), \
             patch('app.routes.orders.is_past_event', return_value=False):
            resp = _post_order(_event_payload(), sb, http)
        assert resp.status_code == 400
        http.post.assert_not_called()

    def test_送料の照合は今のまま(self):
        """event で画面の送料が 0 円以外なら、住所なしでも決済の前に 409 になること。"""
        sb, http = _event_sb(), _make_http_mock_success()
        with _event_open():
            resp = _post_order(_event_payload(expected_shipping_fee=940), sb, http)
        assert resp.status_code == 409
        http.post.assert_not_called()


class TestAddressRequiredForShipping:
    """通常の発送・まとめて発送では住所の 4 列が必須。"""

    @pytest.mark.parametrize('method', ['standard', 'combined'])
    @pytest.mark.parametrize('field', ADDRESS_KEYS)
    @pytest.mark.parametrize('variant', ['missing', 'empty', 'blank', 'null'])
    def test_住所のどれかが無い_空_空白だけなら422で決済しない(self, method, field, variant):
        """standard・combined で 4 列のどれかが「キー無し・空文字・空白だけ・null」なら 422 で、
        在庫の確保（RPC）も Square の呼び出しもしないこと。エラー文は住所の入力を促す文言であること。"""
        payload = {**ORDER_REQUEST, 'delivery_method': method}
        if method == 'combined':
            payload['expected_shipping_fee'] = 0
        if variant == 'missing':
            payload.pop(field)
        else:
            payload[field] = {'empty': '', 'blank': ' \u3000 ', 'null': None}[variant]
        sb, http = _make_admin_sb_for_create(), _make_http_mock_success()
        resp = _post_order(payload, sb, http)
        assert resp.status_code == 422
        assert any(_ADDRESS_REQUIRED_MESSAGE in d['msg'] for d in resp.json()['detail'])
        http.post.assert_not_called()
        sb.rpc.assert_not_called()

    def test_エラー文に住所の値を入れない(self):
        """422 のエラー文（msg）に、送った住所の値が入らないこと。"""
        payload = {**ORDER_REQUEST, 'postal_code': '', 'city': '秘密市'}
        resp = _post_order(payload, _make_admin_sb_for_create(), _make_http_mock_success())
        assert resp.status_code == 422
        messages = ' '.join(d['msg'] for d in resp.json()['detail'])
        assert '秘密市' not in messages and ORDER_REQUEST['address_line1'] not in messages

    @pytest.mark.parametrize('method', ['standard', 'combined'])
    def test_住所がそろっていれば今までどおり注文できる(self, method):
        """standard・combined で住所の 4 列があれば 200 で、入力の値のまま保存されること（デグレの確認）。"""
        payload = {**ORDER_REQUEST, 'delivery_method': method}
        if method == 'combined':
            payload['expected_shipping_fee'] = 0
        sb, http = _make_admin_sb_for_create(), _make_http_mock_success()
        resp = _post_order(payload, sb, http)
        assert resp.status_code == 200, resp.text
        saved = _saved_order(sb)
        assert {k: saved[k] for k in ADDRESS_KEYS} == {k: ORDER_REQUEST[k] for k in ADDRESS_KEYS}


class TestEventFingerprint:
    """指紋は保存する値（検証後の body）で作る。"""

    def test_都道府県の前後の空白は指紋を変えない(self):
        """event で ' 東京都 ' と '東京都' は同じ指紋になること（保存する値と同じ strip 後の値で作る）。"""
        a = _checkout_fingerprint(OrderBody(**_event_payload(prefecture=' 東京都 ')))
        b = _checkout_fingerprint(OrderBody(**_event_payload(prefecture='東京都')))
        assert a == b

    def test_都道府県の有無で指紋が変わる(self):
        """event で都道府県を入れた注文と入れない注文は別の指紋になること（保存する prefecture が違うため）。"""
        a = _checkout_fingerprint(OrderBody(**_event_payload()))
        b = _checkout_fingerprint(OrderBody(**_event_payload(prefecture='東京都')))
        assert a != b

    def test_住所が空でもイベントの違いで指紋が変わる(self):
        """住所なしの event で、イベントが違えば別の指紋になること。"""
        a = _checkout_fingerprint(OrderBody(**_event_payload()))
        b = _checkout_fingerprint(OrderBody(**_event_payload(event_id=OTHER_EVENT_ID)))
        assert a != b


class TestEventResendAfterCompleted:
    """event の注文が完了したあとの同じ checkout_id の再送（保存済みの注文の prefecture は ''）。"""

    @staticmethod
    def _complete_first(sb, http, resend, payload: dict, member: bool = False) -> None:
        """1 回目の注文を完了させ、保存済みの注文として orders の検索に出るようにする。

        Args:
            sb: _points_env で作った DB モック（events を足したもの）
            http: Square のモック
            resend: メールのモック
            payload: 1 回目の注文の入力
            member: 会員 A として送るか
        """
        # 1. 1 回目を送って完了させる
        with _event_open():
            resp = (_member_post if member else _post)(sb, http, resend, payload)
        assert resp.status_code == 200, resp.text
        assert resp.json()['order_id'] == 'order-saved-1'
        saved = sb.attempts.saved[0][0]
        assert {k: saved[k] for k in ADDRESS_KEYS} == {k: '' for k in ADDRESS_KEYS}
        # 2. 保存済みの注文（prefecture は ''）を、checkout_id の検索の結果にする（明細は product-1 を 1 個）
        sb.orders_exec.return_value.data = [{'id': 'order-saved-1', 'prefecture': '', 'delivery_method': 'event',
                                             'event_id': EVENT_ID, 'points_used': saved.get('points_used') or 0}]

    @pytest.mark.parametrize('change', [
        {'items': [{'product_id': 'product-1', 'quantity': 2}]},
        {'event_id': OTHER_EVENT_ID},
        {'prefecture': '東京都'},
    ], ids=['商品の数', 'イベント', '都道府県'])
    def test_内容を変えた再送は409で注文IDを返さない(self, change):
        """同じ checkout_id で商品・イベント・都道府県を変えて送ると 409 で、新しい決済もしないこと。"""
        sb, http, resend = _points_env()
        _with_event(sb)
        first = _event_payload(checkout_id=CID_A)
        self._complete_first(sb, http, resend, first)
        payments = len(http.payments)
        with _event_open():
            resp = _post(sb, http, resend, {**first, **change})
        assert resp.status_code == 409
        assert 'order-saved-1' not in resp.text
        assert len(http.payments) == payments

    def test_ポイントを変えた再送は409(self):
        """会員がポイントなしで完了させた event の注文に、同じ checkout_id でポイントを使って送ると 409 になること。"""
        sb, http, resend = _points_env()
        _with_event(sb)
        first = _event_payload(checkout_id=CID_A)
        self._complete_first(sb, http, resend, first, member=True)
        payments = len(http.payments)
        with _event_open():
            resp = _member_post(sb, http, resend, {**first, 'points_to_use': 1000})
        assert resp.status_code == 409
        assert len(http.payments) == payments

    def test_同じ内容の再送は既存の注文IDを返す(self):
        """同じ checkout_id・同じ内容で送り直すと、決済せずに既存の注文 ID を返すこと。"""
        sb, http, resend = _points_env()
        _with_event(sb)
        first = _event_payload(checkout_id=CID_A)
        self._complete_first(sb, http, resend, first)
        payments = len(http.payments)
        with _event_open():
            resp = _post(sb, http, resend, first)
        assert resp.status_code == 200, resp.text
        assert resp.json()['order_id'] == 'order-saved-1'
        assert len(http.payments) == payments


class TestEventRecover:
    """event の結果不明の試行を recover して、住所が '' の snapshot から保存する。"""

    def test_住所が空のsnapshotから保存してメールを送れる(self):
        """uncertain の event の試行（snapshot の住所は ''）を recover すると、支払い済みを確かめて注文を保存し、
        保存した 4 列は ''、確認メール（引換番号入り・住所なし）と管理者通知（お届け先なし）を送ること。"""
        sb, http, resend = _attempts_env(_sq_order('OPEN', _PAID_TENDER), _sq_payment(amount=3000))
        snapshot = _snap()
        snapshot['order'].update({k: '' for k in ADDRESS_KEYS})
        snapshot['order'].update({'address_line2': None, 'shipping_fee': 0, 'total': 3000,
                                  'delivery_method': 'event', 'event_id': EVENT_ID,
                                  'event_name': '植物市', 'pickup_code': 'ABCD1234EFGH5678'})
        sb.attempts.stock['product-1'] = 4
        sb.attempts.seed(CID_A, status='uncertain', square_order_id='sq-order-1', stock_state='reserved',
                         fingerprint=_checkout_fingerprint(OrderBody(**_event_payload())), snapshot=snapshot)
        resp = _recover(sb, http, resend)
        assert resp.status_code == 200, resp.text
        saved = sb.attempts.saved[0][0]
        assert {k: saved[k] for k in ADDRESS_KEYS} == {k: '' for k in ADDRESS_KEYS}
        assert saved['delivery_method'] == 'event' and saved['pickup_code'] == 'ABCD1234EFGH5678'
        customer = [m for m in _mails(resend) if m['to'] == [ORDER_REQUEST['customer_email']]]
        assert len(customer) == 1
        assert 'ABCD1234EFGH5678' in customer[0]['text'] and '【お届け先】' not in customer[0]['text']
        assert NO_EVENT_ADDRESS_LINE in _admin_mail_text(resend)

    def test_snapshotからの作り直しは空の住所と古い通常発送の住所を通す(self):
        """_body_from_snapshot が、event で住所が '' の snapshot と、standard の住所ありの古い snapshot の両方から
        OrderBody を作り直せること（検証で失敗しない）。"""
        event_body = OrderBody(**_event_payload())
        event_body._event_name, event_body._pickup_code = '植物市', 'ABCD1234EFGH5678'
        snapshot = _build_snapshot(event_body, {'product-1': {'name': 'テスト商品', 'price': 3000}}, 3000, 0, 3000)
        assert snapshot['order']['postal_code'] == '' and snapshot['order']['prefecture'] == ''
        restored, _ = _body_from_snapshot(snapshot, CID_A)
        assert restored.prefecture == '' and restored.delivery_method == 'event'
        assert restored._pickup_code == 'ABCD1234EFGH5678'
        standard, _ = _body_from_snapshot(_snap(), CID_A)
        assert standard.delivery_method == 'standard' and standard.prefecture == '東京都'


class TestAdminNotification:
    """管理者への新規注文通知の「お届け先」の行。"""

    def test_イベント受け取りで住所なしならお届け先なし(self):
        """event で住所を送らないと、通知に「お届け先: なし（イベント受け取り）」と書くこと。"""
        sb, http, resend = _event_sb(), _make_http_mock_success(), MagicMock()
        with _event_open():
            resp = _post_order(_event_payload(), sb, http, resend, resend_key='k', contact_to='admin@example.com')
        assert resp.status_code == 200, resp.text
        assert NO_EVENT_ADDRESS_LINE in _admin_mail_text(resend)

    def test_イベント受け取りで住所ありなら住所を書く(self):
        """event でも住所を入力したら、通知には通常どおり「お届け先: 都道府県市区町村番地」と書くこと。"""
        sb, http, resend = _event_sb(), _make_http_mock_success(), MagicMock()
        payload = _event_payload(postal_code='100-0001', prefecture='東京都', city='千代田区', address_line1='千代田1-1-1')
        with _event_open():
            resp = _post_order(payload, sb, http, resend, resend_key='k', contact_to='admin@example.com')
        assert resp.status_code == 200, resp.text
        text = _admin_mail_text(resend)
        assert 'お届け先: 東京都千代田区千代田1-1-1' in text and NO_EVENT_ADDRESS_LINE not in text

    def test_通常発送は今までどおり住所を書く(self):
        """standard の通知は今までどおり「お届け先: 都道府県市区町村番地」であること（デグレの確認）。"""
        sb, http, resend = _make_admin_sb_for_create(), _make_http_mock_success(), MagicMock()
        resp = _post_order(ORDER_REQUEST, sb, http, resend, resend_key='k', contact_to='admin@example.com')
        assert resp.status_code == 200, resp.text
        assert 'お届け先: 東京都千代田区千代田1-1-1' in _admin_mail_text(resend)


@pytest.fixture(autouse=True)
def _clear_overrides():
    """依存関数の上書きをテストの前後で消す。"""
    app.dependency_overrides.clear()
    yield
    app.dependency_overrides.clear()
