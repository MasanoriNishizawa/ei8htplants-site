"""購入でポイントを使う流れのテスト（段階 2-2。backend/app/routes/orders.py）。

確かめること:
- 使用ポイントの検証（100 単位・上限・残高不足・スイッチ OFF）と、画面で見た値（expected_*）の食い違い
- 会員を確かめられないとき（ヘッダーなし・Auth の障害）の 409（行を作らない・Square に触れない）
- checkout_id の無い従来の流れでは 400
- 購入内容の指紋（0 のときは従来のまま・使うと変わる）
- attempt_reserve_v2 の理由コード → 409 の code
- Square に送る割引（合計が使用ポイント・送料に掛からない・行ごとの按分の端数）と、照合する合計（値引き後）
- 復旧（_payment_confirmed）が値引き後の合計で比べること
- カード拒否でポイントが戻る・結果不明の通知に「ポイント使用あり」が入る
- 注文のキャンセルの専用の窓口（POST /api/orders/{id}/cancel）と、PATCH で cancelled を送ったときの 400

Square・DB・メール・Supabase Auth はすべてモック（tests/orders/_attempts_fake.py のメモリ上の再現を使う）。本番には接続しない。
"""
from unittest.mock import MagicMock, patch

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from gotrue.errors import AuthRetryableError

from app.auth import require_auth
from app.main import app
from app.routes import orders as orders_module
from app.routes.orders import (
    OrderBody,
    _allocate_points_discount,
    _checkout_fingerprint,
    _max_points_for,
    _reserve_attempt_stock,
)
from tests.members._fakes import UID_A, auth_db, auth_sb, member_auth
from tests.orders.test_orders import ORDER_REQUEST, _fake_response
from tests.orders.test_orders_attempts import _TOKYO_60, _snap
from tests.orders.test_orders_checkout_id import CID_A, _body, _sb_with_existing
from tests.orders.test_orders_hardening import _rpc_names

# 変数の内容: _BEARER: 会員のトークンを付けたヘッダー（値はダミー。検証は get_user のモックが行う）。
_BEARER = {'Authorization': 'Bearer member-token'}
# 変数の内容: _SUBTOTAL: ORDER_REQUEST の商品の小計（単価 3000 円 × 1 個）。
_SUBTOTAL = 3000


def _env(balance: int = 10_000, enabled: bool = True, rate_bp: int = 100, settings_rows: list | None = None,
         db_balance: int | None = None):
    """ポイントを使う注文のための DB・Square・メールのモックを作る。

    Args:
        balance: 事前の確認（point_get_balance）が返す残高
        enabled: ポイント機能のスイッチ（事前の確認と attempt_reserve_v2 の両方）
        rate_bp: 付与率
        settings_rows: point_settings の読み取り結果を差し替えるとき（None なら enabled・rate_bp の 1 行）
        db_balance: attempt_reserve_v2 の再現が使う口座の残高（None なら balance と同じ）

    Returns:
        (sb, http, resend)。sb.attempts が checkout_attempts の再現、http.orders・http.payments に送った内容が入る
    """
    # 1. 既存の注文なしの DB モック（checkout_attempts はメモリの再現）
    sb = _sb_with_existing(None)
    fake = sb.attempts
    fake.point_settings = {'enabled': enabled, 'rate_bp': rate_bp}
    fake.members = {UID_A}
    fake.balances = {UID_A: balance if db_balance is None else db_balance}
    # 2. point_settings の表と point_get_balance の関数だけ差し替える（ほかは元の振り分けに任せる）
    settings_tbl = MagicMock()
    settings_tbl.select.return_value.eq.return_value.limit.return_value.execute.return_value.data = (
        settings_rows if settings_rows is not None else [{'enabled': enabled, 'rate_bp': rate_bp}])
    sb.settings_tbl = settings_tbl
    table_pick, rpc_pick = sb.table.side_effect, sb.rpc.side_effect

    def table(name):
        """表の名前で振り分ける。"""
        return settings_tbl if name == 'point_settings' else table_pick(name)

    def rpc(name, params=None):
        """関数の名前で振り分ける（point_get_balance は残高の 1 行を返す）。"""
        if name == 'point_get_balance':
            call = MagicMock()
            call.execute.return_value.data = [{'balance': balance, 'expires_at': '2099-01-01T00:00:00+00:00',
                                               'last_purchase_at': None, 'expired': False}]
            return call
        return rpc_pick(name, params)

    sb.table.side_effect = table
    sb.rpc.side_effect = rpc
    return sb, _square_http(), MagicMock()


def _square_http(payment_status: int = 200, payment_data: dict | None = None) -> MagicMock:
    """Square の注文 API（割引を引いた合計を返す）と決済 API のモックを作る。

    Args:
        payment_status: 決済 API の HTTP ステータス
        payment_data: 決済 API の応答（省略時は COMPLETED）

    Returns:
        モック。orders に注文 API へ送った order、payments に決済 API へ送った JSON が入る
    """
    http = MagicMock()
    http.orders, http.payments = [], []

    def post(url, **kwargs):
        """URL で注文 API と決済 API を出し分ける。"""
        if url.endswith('/v2/orders'):
            # 1. 送った order を記録し、Square と同じく「商品 - 行の値引き + 送料」で合計を出す
            order = kwargs['json']['order']
            http.orders.append(order)
            gross = sum(int(i['quantity']) * i['base_price_money']['amount'] for i in order['line_items'])
            discount = sum(d['amount_money']['amount'] for d in order.get('discounts', []))
            charges = sum(c['amount_money']['amount'] for c in order.get('service_charges', []))
            return _fake_response(True, {'order': {'id': 'sq-order-1', 'version': 1,
                                                   'total_money': {'amount': gross - discount + charges, 'currency': 'JPY'}}})
        # 2. 決済 API
        http.payments.append(kwargs['json'])
        data = payment_data if payment_data is not None else {'payment': {'id': 'pay-1', 'status': 'COMPLETED'}}
        return _fake_response(200 <= payment_status < 300, data, payment_status)

    http.post.side_effect = post
    http.put.return_value = _fake_response(True, {'order': {'id': 'sq-order-1', 'state': 'CANCELED'}})
    return http


def _post(sb, http, resend, payload: dict, headers: dict | None = None):
    """注文 API を呼ぶ（DB・Square・メールはモック。Auth のモックは呼び出し側で差し替える）。

    Args:
        sb: DB のモック
        http: Square のモック
        resend: メールのモック
        payload: 注文の入力
        headers: 付けるヘッダー

    Returns:
        応答（サーバー例外は応答として受ける）
    """
    # 1. 設定値を差し込んで呼ぶ
    with patch('app.routes.orders.admin_supabase', sb), \
         patch('app.routes.orders.http', http), \
         patch('app.mail.resend', resend), \
         patch('app.routes.orders.SQUARE_ACCESS_TOKEN', 'test-token'), \
         patch('app.routes.orders.RESEND_API_KEY', 'k'), \
         patch('app.routes.orders.CONTACT_TO_EMAIL', 'admin@example.com'):
        return TestClient(app, raise_server_exceptions=False).post('/api/orders', json=payload, headers=headers or {})


def _member_post(sb, http, resend, payload: dict):
    """有効な会員 A のトークンを付けて注文 API を呼ぶ。"""
    # 1. 会員 A として呼ぶ
    with member_auth(auth_sb(), auth_db()):
        return _post(sb, http, resend, payload, _BEARER)


def _points_body(points: int, **extra) -> dict:
    """checkout_id 付きで、使うポイントを指定した注文の入力を作る。"""
    # 1. 既定の注文に points_to_use と追加の項目を足す
    return {**_body(CID_A), 'points_to_use': points, **extra}


@pytest.fixture(autouse=True)
def _clear_overrides():
    """依存関数の上書きをテストの前後で消す。"""
    app.dependency_overrides.clear()
    yield
    app.dependency_overrides.clear()


class TestUsePoints:
    """会員がポイントを使って買う（正常な流れ）。"""

    def test_ポイントを使うと値引き後の合計で決済し応答にポイントが入る(self):
        """500 ポイントを使うと、snapshot と保存に points_used と値引き後の合計が入り、Square の決済額も値引き後になり、
        応答に points_used・points_awarded（(3000-500)×1% = 25）・total が入ること。口座から 500 減ること。"""
        sb, http, resend = _env()
        resp = _member_post(sb, http, resend, _points_body(500, expected_points_used=500,
                                                            expected_total=_SUBTOTAL - 500 + _TOKYO_60))
        assert resp.status_code == 200, resp.text
        total = _SUBTOTAL - 500 + _TOKYO_60
        assert resp.json() == {'order_id': 'order-saved-1', 'points_used': 500, 'points_awarded': 25, 'total': total}
        saved_order = sb.attempts.saved[0][0]
        assert saved_order['points_used'] == 500 and saved_order['total'] == total and saved_order['member_id'] == UID_A
        assert http.payments[0]['amount_money'] == {'amount': total, 'currency': 'JPY'}
        assert sb.attempts.balances[UID_A] == 10_000 - 500
        assert sb.attempts.rows[CID_A]['point_state'] == 'consumed'
        # 在庫とポイントは 1 つの関数で確保する
        assert 'attempt_reserve_v2' in _rpc_names(sb) and 'attempt_reserve_stock' not in _rpc_names(sb)

    def test_Squareの割引は商品の行だけに掛かり送料には掛からない(self):
        """Square の注文に、scope=LINE_ITEM・FIXED_AMOUNT の割引（合計 500 円）が入り、その行の applied_discounts から
        参照されること。送料（service_charges）は値引きされず元の額のままであること。"""
        sb, http, resend = _env()
        assert _member_post(sb, http, resend, _points_body(500)).status_code == 200
        order = http.orders[0]
        assert sum(d['amount_money']['amount'] for d in order['discounts']) == 500
        assert all(d['scope'] == 'LINE_ITEM' and d['type'] == 'FIXED_AMOUNT' for d in order['discounts'])
        applied = [a['discount_uid'] for li in order['line_items'] for a in li.get('applied_discounts', [])]
        assert sorted(applied) == sorted(d['uid'] for d in order['discounts'])
        assert sum(c['amount_money']['amount'] for c in order['service_charges']) == _TOKYO_60
        assert all('applied_discounts' not in c for c in order['service_charges'])

    def test_ポイントを使わない会員の注文は従来の金額で割引も付かない(self):
        """points_to_use を送らない会員の注文は、合計が小計 + 送料のまま、Square の注文に割引が付かず、
        attempt_reserve_v2 には 0 を渡すこと。付与の見込みは 3000 × 1% = 30。"""
        sb, http, resend = _env()
        resp = _member_post(sb, http, resend, _body(CID_A))
        assert resp.status_code == 200, resp.text
        assert resp.json()['points_used'] == 0 and resp.json()['points_awarded'] == 30
        assert resp.json()['total'] == _SUBTOTAL + _TOKYO_60
        assert 'discounts' not in http.orders[0]
        assert 'points_used' not in sb.attempts.saved[0][0]
        assert sb.attempts.balances[UID_A] == 10_000

    def test_ゲストの注文は付与0で従来どおり通る(self):
        """ヘッダーの無いゲストの注文は 200 で、付与の見込みは 0（率 0）。ポイントの設定・残高は読まないこと。"""
        sb, http, resend = _env()
        resp = _post(sb, http, resend, _body(CID_A))
        assert resp.status_code == 200, resp.text
        assert resp.json()['points_used'] == 0 and resp.json()['points_awarded'] == 0
        sb.settings_tbl.select.assert_not_called()
        assert 'point_get_balance' not in _rpc_names(sb)

    def test_スイッチがOFFでもポイントを使わない注文は通る(self):
        """スイッチ OFF でも、ポイントを使わない注文は 200（付与の見込みは 0）。"""
        sb, http, resend = _env(enabled=False)
        resp = _member_post(sb, http, resend, _body(CID_A))
        assert resp.status_code == 200 and resp.json()['points_awarded'] == 0


class TestPointsValidation:
    """使用ポイントの検証。"""

    @pytest.mark.parametrize('points', [50, 150, -100, 1.5, '100', True])
    def test_100単位でない値や整数でない値は422(self, points):
        """100 の倍数でない・負・整数でない（strict）値は 422 で、DB にも Square にも触れないこと。"""
        sb, http, resend = _env()
        resp = _member_post(sb, http, resend, _points_body(0) | {'points_to_use': points})
        assert resp.status_code == 422
        assert sb.attempts.rows == {} and http.orders == []

    def test_上限を超えると409でmax_pointsを返す(self):
        """小計 3000・送料 940 の注文の上限は 3000。3100 は 409（points_over_limit・max_points=3000）で、行を作らないこと。"""
        sb, http, resend = _env()
        resp = _member_post(sb, http, resend, _points_body(3100))
        assert resp.status_code == 409
        assert resp.json()['detail']['code'] == 'points_over_limit' and resp.json()['detail']['max_points'] == 3000
        assert sb.attempts.rows == {} and http.orders == []

    def test_上限ちょうどは通る(self):
        """上限ちょうど（3000）は 200 で、合計は送料だけ（940 円）になること。"""
        sb, http, resend = _env()
        resp = _member_post(sb, http, resend, _points_body(3000))
        assert resp.status_code == 200, resp.text
        assert resp.json()['total'] == _TOKYO_60

    @pytest.mark.parametrize('subtotal,shipping,expected', [
        (3000, 940, 3000), (1000, 0, 900), (150, 0, 0), (1000, 50, 900), (0, 940, 0), (99, 0, 0), (1234, 0, 1100),
    ])
    def test_使用の上限は小計と合計マイナス最小額の小さいほうを100単位に切り下げる(self, subtotal, shipping, expected):
        """上限 = min(小計, 合計 - 100 円) を 100 単位に切り下げた値（0 未満は 0）であること。"""
        assert _max_points_for(subtotal, shipping) == expected

    def test_残高不足は409で行を作らない(self):
        """残高 400 で 500 を使うと 409（points_insufficient・balance=400）。行も作らず Square にも触れないこと。"""
        sb, http, resend = _env(balance=400)
        resp = _member_post(sb, http, resend, _points_body(500))
        assert resp.status_code == 409
        assert resp.json()['detail'] == {'code': 'points_insufficient', 'balance': 400,
                                         'message': resp.json()['detail']['message']}
        assert sb.attempts.rows == {} and http.orders == []

    def test_スイッチOFFでポイントを使うと409(self):
        """スイッチ OFF でポイントを使うと 409（points_disabled）。黙って定価で決済しないこと。"""
        sb, http, resend = _env(enabled=False)
        resp = _member_post(sb, http, resend, _points_body(500))
        assert resp.status_code == 409 and resp.json()['detail']['code'] == 'points_disabled'
        assert http.orders == []

    def test_設定の行が無ければOFF扱いで409(self):
        """point_settings の行が無いときは OFF として扱い、409（points_disabled）になること。"""
        sb, http, resend = _env(settings_rows=[])
        resp = _member_post(sb, http, resend, _points_body(500))
        assert resp.status_code == 409 and resp.json()['detail']['code'] == 'points_disabled'

    def test_設定を読めなければ503(self):
        """point_settings を読めない（DB 障害）ときは OFF と取り違えず 503（points_unavailable）で、決済しないこと。"""
        sb, http, resend = _env()
        sb.settings_tbl.select.return_value.eq.return_value.limit.return_value.execute.side_effect = RuntimeError('db')
        resp = _member_post(sb, http, resend, _points_body(500))
        assert resp.status_code == 503 and resp.json()['detail']['code'] == 'points_unavailable'
        assert http.orders == []

    def test_画面の使用ポイントと違えば409(self):
        """expected_points_used が points_to_use と違えば 409（points_changed）。"""
        sb, http, resend = _env()
        resp = _member_post(sb, http, resend, _points_body(500, expected_points_used=600))
        assert resp.status_code == 409 and resp.json()['detail']['code'] == 'points_changed'
        assert sb.attempts.rows == {}

    def test_画面の合計と違えば409でサーバーの金額を返す(self):
        """expected_total がサーバーの計算（小計 - 使用ポイント + 送料）と違えば 409（total_changed）で、
        subtotal・shipping_fee・points_used・total を返すこと。"""
        sb, http, resend = _env()
        resp = _member_post(sb, http, resend, _points_body(500, expected_total=1))
        assert resp.status_code == 409
        detail = resp.json()['detail']
        assert detail['code'] == 'total_changed'
        assert (detail['subtotal'], detail['shipping_fee'], detail['points_used'], detail['total']) == \
            (_SUBTOTAL, _TOKYO_60, 500, _SUBTOTAL - 500 + _TOKYO_60)

    def test_ポイントなしでも画面の合計と違えば409(self):
        """ポイントを使わない注文でも、expected_total が小計 + 送料と違えば 409（total_changed）。"""
        sb, http, resend = _env()
        resp = _post(sb, http, resend, {**_body(CID_A), 'expected_total': 1})
        assert resp.status_code == 409 and resp.json()['detail']['code'] == 'total_changed'


class TestMemberRequired:
    """ポイントを使うのに会員を確かめられないとき。"""

    def test_ヘッダーが無ければ409で行を作らない(self):
        """ログインしていない（ヘッダーなし）でポイントを使うと 409（points_member_required）。ゲストに切り替えて
        定価で決済せず、試行の行も作らないこと。"""
        sb, http, resend = _env()
        resp = _post(sb, http, resend, _points_body(500))
        assert resp.status_code == 409
        detail = resp.json()['detail']
        assert detail['code'] == 'points_member_required' and detail['retryable'] is False
        assert 'ログイン' in detail['message']
        assert sb.attempts.rows == {} and http.orders == []

    def test_Authの障害なら時間をおいて再度の文言(self):
        """Supabase Auth の障害で会員を確かめられないときは、409（points_member_required）で retryable=true、
        文言は「時間をおいて再度」になること。行は作らないこと。"""
        sb, http, resend = _env()
        with member_auth(auth_sb(exc=AuthRetryableError('timeout', 503)), auth_db()):
            resp = _post(sb, http, resend, _points_body(500), _BEARER)
        assert resp.status_code == 409
        detail = resp.json()['detail']
        assert detail['code'] == 'points_member_required' and detail['retryable'] is True
        assert '時間をおいて' in detail['message']
        assert sb.attempts.rows == {}

    def test_退会済みの会員なら409(self):
        """退会済みの会員のトークンでポイントを使うと 409（points_member_required・retryable=false）。"""
        sb, http, resend = _env()
        adb = auth_db(member_rows=[{'user_id': UID_A, 'withdrawn_at': '2026-12-20T00:00:00+00:00'}])
        with member_auth(auth_sb(), adb):
            resp = _post(sb, http, resend, _points_body(500), _BEARER)
        assert resp.status_code == 409 and resp.json()['detail']['retryable'] is False


class TestPlainFlow:
    """checkout_id の無い従来の流れ。"""

    @pytest.mark.parametrize('extra', [{'points_to_use': 500}, {'expected_points_used': 100}])
    def test_ポイントを使おうとすると400(self, extra):
        """checkout_id の無い注文で points_to_use・expected_points_used が 1 以上なら 400 で、DB にも Square にも触れないこと。"""
        sb, http, resend = _env()
        resp = _post(sb, http, resend, {**ORDER_REQUEST, **extra})
        assert resp.status_code == 400
        assert http.orders == [] and _rpc_names(sb) == []


class TestFingerprint:
    """購入内容の指紋。"""

    def test_使わないときは従来の指紋のまま(self):
        """points_to_use が 0（省略）なら、ポイント機能より前と同じ指紋であること。"""
        assert _checkout_fingerprint(OrderBody(**ORDER_REQUEST)) == \
            _checkout_fingerprint(OrderBody(**ORDER_REQUEST, points_to_use=0))

    def test_使うと指紋が変わり量でも変わる(self):
        """ポイントを使うと指紋が変わり、量が違えば別の指紋になること。"""
        base = _checkout_fingerprint(OrderBody(**ORDER_REQUEST))
        p500 = _checkout_fingerprint(OrderBody(**ORDER_REQUEST, points_to_use=500))
        p600 = _checkout_fingerprint(OrderBody(**ORDER_REQUEST, points_to_use=600))
        assert len({base, p500, p600}) == 3

    def test_同じcheckout_idで使用ポイントを変えると409(self):
        """同じ checkout_id の試行がすでにあるとき、使用ポイントを変えて送ると別の購入内容として 409 になること。"""
        sb, http, resend = _env()
        sb.attempts.seed(CID_A, fingerprint=_checkout_fingerprint(OrderBody(**_points_body(500))), status='processing')
        resp = _member_post(sb, http, resend, _points_body(600))
        assert resp.status_code == 409 and resp.json()['detail'] == orders_module._MISMATCH_MESSAGE


class TestReserveReasons:
    """attempt_reserve_v2 の拒否の理由 → 応答。"""

    @pytest.mark.parametrize('reason,code', [
        ('points_insufficient', 'points_insufficient'), ('points_disabled', 'points_disabled'),
        ('member_unavailable', 'member_unavailable'), ('invalid_points', 'invalid_points'),
        ('invalid_items', 'invalid_items'),
    ])
    def test_ポイントの拒否は409のcodeに分ける(self, reason, code):
        """ポイント・明細の拒否は、detail.code が理由に対応する 409 になること。"""
        db = MagicMock()
        db.rpc.return_value.execute.return_value.data = [{'ok': False, 'reason': reason, 'points_used': 0, 'point_rate_bp': 0}]
        with patch('app.routes.orders.admin_supabase', db), pytest.raises(HTTPException) as e:
            _reserve_attempt_stock(CID_A, 1, [], 500)
        assert e.value.status_code == 409 and e.value.detail['code'] == code
        db.rpc.assert_called_once_with('attempt_reserve_v2', {'p_checkout_id': CID_A, 'p_attempt_no': 1, 'p_points_to_use': 500})

    def test_在庫不足は従来の文字列の409(self):
        """out_of_stock は従来と同じ文字列の detail の 409 になること（画面の表示を変えない）。"""
        db = MagicMock()
        db.rpc.return_value.execute.return_value.data = [{'ok': False, 'reason': 'out_of_stock', 'points_used': 0, 'point_rate_bp': 0}]
        with patch('app.routes.orders.admin_supabase', db), pytest.raises(HTTPException) as e:
            _reserve_attempt_stock(CID_A, 1, [], 0)
        assert e.value.status_code == 409 and e.value.detail == orders_module._OUT_OF_STOCK_MESSAGE

    def test_追い越しは429(self):
        """superseded は 429（_AttemptSuperseded）になること。"""
        db = MagicMock()
        db.rpc.return_value.execute.return_value.data = [{'ok': False, 'reason': 'superseded', 'points_used': 0, 'point_rate_bp': 0}]
        with patch('app.routes.orders.admin_supabase', db), pytest.raises(orders_module._AttemptSuperseded):
            _reserve_attempt_stock(CID_A, 1, [], 0)

    @pytest.mark.parametrize('data', [
        [{'ok': False, 'reason': 'something_new'}], None, [{'reason': 'ok'}],
        [{'ok': True, 'reason': 'ok', 'points_used': 100, 'point_rate_bp': 100}],
        [{'ok': True, 'reason': 'ok', 'points_used': 0, 'point_rate_bp': 5000}],
    ])
    def test_知らない理由や形の違う戻り値は500(self, data):
        """知らない理由・形の違う戻り値・頼んだ量と違う確保・範囲外の率は、決済せず 500 になること。"""
        db = MagicMock()
        db.rpc.return_value.execute.return_value.data = data
        with patch('app.routes.orders.admin_supabase', db), pytest.raises(HTTPException) as e:
            _reserve_attempt_stock(CID_A, 1, [], 0)
        assert e.value.status_code == 500

    def test_DBで残高不足なら試行をfailedにして在庫を戻す(self):
        """事前の確認は通ったが、DB の確保で残高不足（別の購入が先に使った）なら 409（points_insufficient）で、
        試行は failed・snapshot は消え・在庫は減らず・Square に触れないこと。"""
        sb, http, resend = _env(balance=10_000, db_balance=100)
        resp = _member_post(sb, http, resend, _points_body(500))
        assert resp.status_code == 409 and resp.json()['detail']['code'] == 'points_insufficient'
        row = sb.attempts.rows[CID_A]
        assert row['status'] == 'failed' and row['snapshot'] is None
        assert sb.attempts.stock['product-1'] == 5 and sb.attempts.balances[UID_A] == 100
        assert http.orders == []


class TestDiscountAllocation:
    """行ごとの値引きの按分。"""

    @pytest.mark.parametrize('lines,points', [
        ([3000], 500), ([1000, 2000], 1000), ([1, 1, 1], 2), ([333, 333, 334], 100), ([1000, 0, 2000], 1500),
        ([7, 11, 13], 31), ([100, 100], 200),
    ])
    def test_合計は必ず使用ポイントで行の金額を超えない(self, lines, points):
        """按分の合計が使用ポイントと等しく、どの行も行の金額を超えず、負にならないこと。"""
        shares = _allocate_points_discount(lines, points)
        assert sum(shares) == points
        assert all(0 <= s <= t for s, t in zip(shares, lines))

    def test_端数は余りの大きい行から足す(self):
        """[1, 1, 1] に 2 を配ると、余りが同じなので前の行から 1 ずつ足して [1, 1, 0] になること。"""
        assert _allocate_points_discount([1, 1, 1], 2) == [1, 1, 0]
        # 100 × 333/1000 = 33.3、100 × 334/1000 = 33.4 → 切り捨て [33, 33, 33]、余りの大きい 3 行目に 1
        assert _allocate_points_discount([333, 333, 334], 100) == [33, 33, 34]

    def test_小計を超える量は断る(self):
        """使用ポイントが小計を超える・負のときは ValueError（決済しない）。"""
        with pytest.raises(ValueError):
            _allocate_points_discount([100], 200)
        with pytest.raises(ValueError):
            _allocate_points_discount([100], -1)

    def test_複数の行に按分した割引をSquareに送る(self):
        """単価 1000 円 × 1 と 2001 円 × 2 の注文で 1000 ポイント使うと、行ごとの割引が [200, 800] になり（1000×1000/5002=199.9…、
        1000×4002/5002=800.07…）、Square の合計が 値引き後と一致して決済できること。0 円の割引は付けないこと。"""
        http = _square_http()
        with patch('app.routes.orders.http', http), patch('app.routes.orders.SQUARE_ACCESS_TOKEN', 't'):
            orders_module._create_square_order([('A', 1000, 1), ('B', 2001, 2)], {}, 5002 - 1000, points_used=1000)
        order = http.orders[0]
        assert [d['amount_money']['amount'] for d in order['discounts']] == [200, 800]
        assert [li['applied_discounts'][0]['discount_uid'] for li in order['line_items']] == ['points-1', 'points-2']

    def test_Squareの合計が値引き後と違えば決済せず502(self):
        """Square の合計（値引き後）がサーバーの合計と違えば、決済せず注文を取り消して 502 になること（照合はそのまま効く）。"""
        http = _square_http()
        with patch('app.routes.orders.http', http), patch('app.routes.orders.SQUARE_ACCESS_TOKEN', 't'), \
                pytest.raises(HTTPException) as e:
            orders_module._create_square_order([('A', 3000, 1)], {}, 3000, points_used=500)
        assert e.value.status_code == 502
        http.put.assert_called_once()


class TestFailureAndRecovery:
    """決済の失敗・結果不明・復旧。"""

    def test_カード拒否ならポイントと在庫を戻してfailed(self):
        """ポイントを使った注文がカード拒否（402）なら、確保したポイントと在庫を戻し、試行を failed にすること。"""
        sb, _http, resend = _env()
        http = _square_http(payment_status=402, payment_data={'errors': [{'category': 'PAYMENT_METHOD_ERROR', 'detail': 'declined'}]})
        resp = _member_post(sb, http, resend, _points_body(500))
        assert resp.status_code == 402
        row = sb.attempts.rows[CID_A]
        assert row['status'] == 'failed' and row['point_state'] == 'released'
        assert sb.attempts.balances[UID_A] == 10_000 and sb.attempts.stock['product-1'] == 5

    def test_結果不明の通知にポイント使用ありを書く(self):
        """決済の結果が分からない（5xx が続く）とき、ポイントは戻さず、管理者への CRITICAL 通知に
        「ポイント使用あり（500 pt）」が入ること。"""
        sb, _http, resend = _env()
        http = _square_http(payment_status=500, payment_data={})
        resp = _member_post(sb, http, resend, _points_body(500))
        assert resp.status_code == 502
        texts = [c.args[0]['text'] for c in resend.Emails.send.call_args_list if 'CRITICAL' in c.args[0]['subject']]
        assert any('ポイント使用あり（500 pt）' in t for t in texts)
        assert sb.attempts.balances[UID_A] == 9_500 and sb.attempts.rows[CID_A]['point_state'] == 'held'

    def test_保存に失敗した通知にポイント使用ありを書く(self):
        """決済後に注文の保存（attempt_save_order）が失敗したとき、CRITICAL 通知に「ポイント使用あり（500 pt）」が入ること。"""
        sb, http, resend = _env()
        sb.attempts.rpc_errors['attempt_save_order'] = RuntimeError('db down')
        resp = _member_post(sb, http, resend, _points_body(500))
        assert resp.status_code == 500
        texts = [c.args[0]['text'] for c in resend.Emails.send.call_args_list if 'CRITICAL' in c.args[0]['subject']]
        assert any('ポイント使用あり（500 pt）' in t for t in texts)

    def _charged_row(self, sb, amount_paid: int):
        """ポイント 500 を使って決済済み（charged）の試行を入れ、Square の支払いの照会を amount_paid で返すようにする。"""
        snapshot = _snap()
        snapshot['order'].update({'points_used': 500, 'total': _SUBTOTAL - 500 + _TOKYO_60, 'member_id': UID_A,
                                  'point_rate_bp': 100})
        sb.attempts.seed(CID_A, fingerprint=_checkout_fingerprint(OrderBody(**_points_body(500))), status='charged',
                         snapshot=snapshot, stock_state='reserved', square_order_id='sq-order-1',
                         square_payment_id='pay-7', point_state='held', points_used=500, points_member_id=UID_A,
                         updated_at='2000-01-01T00:00:00+00:00')
        http = MagicMock()
        http.get.return_value = _fake_response(True, {'payment': {
            'id': 'pay-7', 'status': 'COMPLETED', 'order_id': 'sq-order-1',
            'amount_money': {'amount': amount_paid, 'currency': 'JPY'}}})
        return http

    def test_復旧は値引き後の合計で支払いを確かめて保存する(self):
        """charged の試行の復旧（POST /api/orders/recover）は、支払いの金額を値引き後の合計（小計 - 500 + 送料）と比べ、
        一致すれば snapshot から注文を保存すること（付与の見込みは snapshot の率で 25）。"""
        sb, _http, resend = _env()
        http = self._charged_row(sb, _SUBTOTAL - 500 + _TOKYO_60)
        with patch('app.routes.orders.admin_supabase', sb), patch('app.routes.orders.http', http), \
                patch('app.mail.resend', resend), patch('app.routes.orders.SQUARE_ACCESS_TOKEN', 't'):
            resp = TestClient(app, raise_server_exceptions=False).post('/api/orders/recover', json={'checkout_id': CID_A})
        assert resp.status_code == 200, resp.text
        assert resp.json()['points_used'] == 500 and resp.json()['points_awarded'] == 25
        assert sb.attempts.saved[0][0]['points_used'] == 500

    def test_復旧で支払いが値引き前の金額なら保存しない(self):
        """支払いの金額が値引き前（小計 + 送料）なら、値引き後の合計と合わないので保存せず 502 にすること。"""
        sb, _http, resend = _env()
        http = self._charged_row(sb, _SUBTOTAL + _TOKYO_60)
        with patch('app.routes.orders.admin_supabase', sb), patch('app.routes.orders.http', http), \
                patch('app.mail.resend', resend), patch('app.routes.orders.SQUARE_ACCESS_TOKEN', 't'), \
                patch('app.routes.orders.RESEND_API_KEY', 'k'), patch('app.routes.orders.CONTACT_TO_EMAIL', 'a@example.com'):
            resp = TestClient(app, raise_server_exceptions=False).post('/api/orders/recover', json={'checkout_id': CID_A})
        assert resp.status_code == 502
        assert sb.attempts.saved == []
        texts = [c.args[0]['text'] for c in resend.Emails.send.call_args_list if 'CRITICAL' in c.args[0]['subject']]
        assert any('ポイント使用あり（500 pt）' in t for t in texts)


# 変数の内容: _ORDER_ID: キャンセルのテストで使う注文 ID（UUID の形）。
_ORDER_ID = '33333333-3333-4333-8333-333333333333'


class _ApiError(Exception):
    """postgrest の APIError の代わり（code と message を持つ）。"""

    def __init__(self, code: str, message: str = '') -> None:
        """例外を作る。"""
        super().__init__(message)
        self.code = code
        self.message = message


def _cancel(db, headers: dict | None = None):
    """キャンセルの窓口を呼ぶ（DB はモック）。"""
    # 1. 待ち時間は 0 にして呼ぶ
    with patch('app.routes.orders.admin_supabase', db), patch('app.routes.orders.time.sleep') as sleep:
        resp = TestClient(app, raise_server_exceptions=False).post(f'/api/orders/{_ORDER_ID}/cancel', headers=headers or {})
    return resp, sleep


class TestCancelEndpoint:
    """注文のキャンセルの専用の窓口。"""

    def _admin(self):
        """管理者としてログインした状態にする。"""
        app.dependency_overrides[require_auth] = lambda: {'id': UID_A}

    def test_キャンセルして取り消しと返却の量を返す(self):
        """order_cancel の結果（cancelled・取り消した付与・返した使用）をそのまま返すこと。"""
        self._admin()
        db = MagicMock()
        db.rpc.return_value.execute.return_value.data = {'result': 'cancelled', 'points_revoked': 25, 'points_refunded': 500}
        resp, _ = _cancel(db)
        assert resp.status_code == 200
        assert resp.json() == {'result': 'cancelled', 'points_revoked': 25, 'points_refunded': 500}
        db.rpc.assert_called_once_with('order_cancel', {'p_order_id': _ORDER_ID})

    def test_キャンセル済みはalready_cancelled(self):
        """すでにキャンセル済みなら result=already_cancelled で 200。"""
        self._admin()
        db = MagicMock()
        db.rpc.return_value.execute.return_value.data = {'result': 'already_cancelled', 'points_revoked': 0, 'points_refunded': 0}
        resp, _ = _cancel(db)
        assert resp.status_code == 200 and resp.json()['result'] == 'already_cancelled'

    def test_注文が無ければ404(self):
        """not_found は 404。UUID でない ID も DB を呼ばずに 404。"""
        self._admin()
        db = MagicMock()
        db.rpc.return_value.execute.return_value.data = {'result': 'not_found', 'points_revoked': 0, 'points_refunded': 0}
        assert _cancel(db)[0].status_code == 404
        with patch('app.routes.orders.admin_supabase', db):
            assert TestClient(app).post('/api/orders/not-a-uuid/cancel').status_code == 404

    def test_40001は1回だけ待ってやり直す(self):
        """1 回目が 40001（会員が途中で変わった）なら、短く待ってやり直し、2 回目の結果を返すこと。"""
        self._admin()
        db = MagicMock()
        ok = MagicMock()
        ok.data = {'result': 'cancelled', 'points_revoked': 0, 'points_refunded': 0}
        db.rpc.return_value.execute.side_effect = [_ApiError('40001'), ok]
        resp, sleep = _cancel(db)
        assert resp.status_code == 200 and db.rpc.call_count == 2
        sleep.assert_called_once()

    def test_40001が続けば409(self):
        """2 回とも 40001 なら 409（3 回目は呼ばない）。"""
        self._admin()
        db = MagicMock()
        db.rpc.return_value.execute.side_effect = [_ApiError('40001'), _ApiError('40001')]
        resp, _ = _cancel(db)
        assert resp.status_code == 409 and db.rpc.call_count == 2

    def test_トリガーの拒否は409でそれ以外の障害は503(self):
        """トリガーの文言（order_cancelled_immutable など）を含む例外は 409、それ以外の例外は 503。"""
        self._admin()
        db = MagicMock()
        db.rpc.return_value.execute.side_effect = _ApiError('P0001', 'order_cancelled_immutable: キャンセル済み')
        assert _cancel(db)[0].status_code == 409
        db.rpc.return_value.execute.side_effect = RuntimeError('down')
        assert _cancel(db)[0].status_code == 503

    def test_戻り値の形が違えば503(self):
        """戻り値が想定外（数が負など）なら 503。"""
        self._admin()
        db = MagicMock()
        db.rpc.return_value.execute.return_value.data = {'result': 'cancelled', 'points_revoked': -1, 'points_refunded': 0}
        assert _cancel(db)[0].status_code == 503

    def test_管理者でなければ使えない(self):
        """ヘッダーなしは 401、会員のトークンは 403 で、order_cancel を呼ばないこと。"""
        db = MagicMock()
        assert _cancel(db)[0].status_code == 401
        with member_auth(auth_sb(), auth_db(member_rows=[])):
            assert _cancel(db, _BEARER)[0].status_code == 403
        db.rpc.assert_not_called()


class TestPatchCancelled:
    """PATCH でのキャンセルの禁止。"""

    def test_PATCHでcancelledを送ると400でDBを更新しない(self):
        """PATCH で status=cancelled を送ると 400（専用の窓口の案内）で、DB を更新しないこと。"""
        app.dependency_overrides[require_auth] = lambda: {'id': UID_A}
        db = MagicMock()
        with patch('app.routes.orders.admin_supabase', db):
            resp = TestClient(app).patch(f'/api/orders/{_ORDER_ID}', json={'status': 'cancelled'})
        assert resp.status_code == 400 and 'キャンセル' in resp.json()['detail']
        db.table.assert_not_called()

    def test_キャンセル済みの注文の状態を変えようとすると409(self):
        """トリガーがキャンセル済みの注文の変更を拒んだ（order_cancelled_immutable）ときは 409。"""
        app.dependency_overrides[require_auth] = lambda: {'id': UID_A}
        db = MagicMock()
        db.table.return_value.update.return_value.eq.return_value.execute.side_effect = _ApiError(
            'P0001', 'order_cancelled_immutable: キャンセル済みの注文の状態は変えられません')
        with patch('app.routes.orders.admin_supabase', db):
            resp = TestClient(app, raise_server_exceptions=False).patch(f'/api/orders/{_ORDER_ID}', json={'status': 'shipped'})
        assert resp.status_code == 409
