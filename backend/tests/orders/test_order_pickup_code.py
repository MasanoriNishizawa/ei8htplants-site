"""イベント受け取りの引換番号の確保（045 の reserve_pickup_code）を、注文 API を通して確かめる。

確かめること:
- 確保できなければ 503 で、Square・在庫・ポイントに触れない（checkout_id ありとなしの両方）
- 確保に失敗した試行は failed になり、同じ checkout_id の再送で、確保済みの番号のまま成功する
- 金額が合わない 409 では番号を消費しない。通常発送・まとめて発送では確保を呼ばない
- 決済済みの試行の復旧（再送・recover）は snapshot の番号（以前の 16 文字）で保存し、確保を呼ばない
- 管理者への緊急通知に、イベント名と引換番号の行が入る（イベント受け取りのときだけ）

Square・DB・メール・Supabase Auth はすべてモック（確保は _attempts_fake.py の FakePickupCodes）。本番には接続しない。
関数 _reserve_pickup_code だけのテストは test_order_delivery.py、本物の SQL のテストは test_pickup_code_postgres.py にある。
"""
import re
from unittest.mock import MagicMock, patch

import pytest
from fastapi import HTTPException

from app.main import app
from app.routes import orders as orders_module
from app.routes.orders import _PICKUP_CODE_UNAVAILABLE_MESSAGE, OrderBody, _checkout_fingerprint, _finish_attempt
from tests.members._fakes import UID_A
from tests.orders._attempts_fake import attach_pickup_codes
from tests.orders.test_order_event_address import (
    ADDRESS_KEYS,
    EVENT_ID,
    _event_open,
    _event_payload,
    _event_sb,
    _mails,
    _saved_order,
)
from tests.orders.test_orders import ORDER_REQUEST, _make_admin_sb_for_create, _make_http_mock_success
from tests.orders.test_orders_attempts import _PAID_TENDER, _snap, _sq_order, _sq_payment
from tests.orders.test_orders_attempts import _env as _attempts_env
from tests.orders.test_orders_checkout_id import CID_A
from tests.orders.test_orders_free_points import _with_event
from tests.orders.test_orders_hardening import _rpc_names
from tests.orders.test_orders_points import _env as _points_env
from tests.orders.test_orders_points import _member_post, _post, _square_http
from tests.orders.test_orders_recover_price import _recover
from tests.orders.test_orders_square_retry import _DECLINED

# 変数の内容: CODE_RE: 新しい引換番号の形（6 文字）、OLD_CODE: 045 より前の 16 文字の番号。
CODE_RE = re.compile(r'[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}')
OLD_CODE = 'ABCD1234EFGH5678'
# 変数の内容: FAILURES: 確保できない 3 通り（台帳の再現に入れる状態, 確保を呼ぶ回数）。
FAILURES = [
    pytest.param({'error': RuntimeError('db down')}, 1, id='呼び出しの失敗は1回で打ち切る'),
    pytest.param({'collisions': 99}, 5, id='重なりは5回まで作り直す'),
    pytest.param({'forced': [OLD_CODE]}, 1, id='形が違う番号は使わない'),
]


@pytest.fixture(autouse=True)
def _clear_overrides():
    """依存関数の上書きをテストの前後で消す。"""
    app.dependency_overrides.clear()
    yield
    app.dependency_overrides.clear()


def _checkout_env():
    """checkout_id 付きの注文用のモックを作る（会員 A のポイントあり・公開中のイベントあり）。

    Returns:
        (DB のモック, Square のモック, メールのモック)
    """
    # 1. ポイントのテストと同じモックに、イベントの表を足す
    sb, http, resend = _points_env()
    _with_event(sb)
    return sb, http, resend


def _critical_text(resend: MagicMock) -> str:
    """管理者への CRITICAL 通知の本文を返す（1 通だけ送られていることも確かめる）。"""
    critical = [m for m in _mails(resend) if 'CRITICAL' in m['subject']]
    assert len(critical) == 1
    return critical[0]['text']


class TestReserveFailure:
    """確保できなければ、在庫・ポイント・Square に進まない。"""

    @pytest.mark.parametrize('state,calls', FAILURES)
    def test_checkout_idありで確保できなければ503で何にも触れない(self, state, calls):
        """BE-PUC-01: 503 で、Square の呼び出しと在庫・ポイントの確保が 0 回。試行は failed になり個人情報も残らない。"""
        sb, http, resend = _checkout_env()
        for name, value in state.items():
            setattr(sb.attempts.pickup, name, value)
        with _event_open():
            resp = _member_post(sb, http, resend, _event_payload(checkout_id=CID_A, points_to_use=500))
        assert resp.status_code == 503
        assert resp.json()['detail'] == _PICKUP_CODE_UNAVAILABLE_MESSAGE
        # Square に触れない
        http.post.assert_not_called()
        http.put.assert_not_called()
        # 在庫とポイントの確保・注文の保存の DB 関数を呼ばない。試行の後始末（_fail_attempt）が返却の関数を 1 回呼ぶが、
        # 確保していない（stock_state=none）ので何も戻さない（下の在庫・残高・台帳が変わらないことで確かめる）
        assert [n for n in _rpc_names(sb) if n not in ('reserve_pickup_code', 'point_get_balance')] == ['attempt_release_stock']
        assert sb.attempts.stock['product-1'] == 5
        assert sb.attempts.balances[UID_A] == 10_000 and sb.attempts.ledger == []
        # 決まった回数だけ、同じ鍵（checkout_id）で確保を試みている
        assert [c['p_reservation_key'] for c in sb.attempts.pickup.calls] == [CID_A] * calls
        # 試行は failed で、氏名などの控えも残らない
        row = sb.attempts.rows[CID_A]
        assert row['status'] == 'failed' and row['stock_state'] == 'none' and row['snapshot'] is None
        resend.Emails.send.assert_not_called()

    @pytest.mark.parametrize('state,calls', FAILURES)
    def test_checkout_idなしで確保できなければ503で何にも触れない(self, state, calls):
        """BE-PUC-02: checkout_id の無い流れでも 503 で、在庫確保・Square・注文の保存に進まない。"""
        sb, http, resend = _event_sb(), _make_http_mock_success(), MagicMock()
        for name, value in state.items():
            setattr(sb.pickup, name, value)
        with _event_open():
            resp = _post(sb, http, resend, _event_payload())
        assert resp.status_code == 503
        assert resp.json()['detail'] == _PICKUP_CODE_UNAVAILABLE_MESSAGE
        http.post.assert_not_called()
        # 呼んだ DB 関数は確保だけ。作り直しの間も鍵は変わらない
        assert _rpc_names(sb) == ['reserve_pickup_code'] * calls
        assert len({c['p_reservation_key'] for c in sb.pickup.calls}) == 1
        sb.table.return_value.insert.assert_not_called()
        resend.Emails.send.assert_not_called()


class TestReserveSuccess:
    """確保した番号が注文とメールに使われる。"""

    def test_checkout_idありは在庫より前に確保し同じ番号を保存とメールに使う(self):
        """BE-PUC-03: 確保 → 在庫 → 保存の順で、6 文字の番号が注文とお客様へのメールに入る。鍵は checkout_id。"""
        sb, http, resend = _checkout_env()
        with _event_open():
            resp = _post(sb, http, resend, _event_payload(checkout_id=CID_A))
        assert resp.status_code == 200, resp.text
        assert _rpc_names(sb) == ['reserve_pickup_code', 'attempt_reserve_v2', 'attempt_save_order']
        code = sb.attempts.pickup.codes[CID_A]
        assert CODE_RE.fullmatch(code)
        assert sb.attempts.pickup.calls == [{'p_reservation_key': CID_A, 'p_event_id': EVENT_ID, 'p_code': code}]
        assert sb.attempts.saved[0][0]['pickup_code'] == code
        customer = [m for m in _mails(resend) if m['to'] == [ORDER_REQUEST['customer_email']]]
        assert len(customer) == 1 and code in customer[0]['text']

    def test_checkout_idなしは要求ごとに別の鍵で確保する(self):
        """BE-PUC-04: 在庫の前に確保して保存する。もう一度の要求は別の鍵になり、前の番号を使い回さない。"""
        sb, http = _event_sb(), _make_http_mock_success()
        for _ in range(2):
            with _event_open():
                assert _post(sb, http, MagicMock(), _event_payload()).status_code == 200
        assert _rpc_names(sb) == ['reserve_pickup_code', 'decrement_stock'] * 2
        assert len(sb.pickup.codes) == 2 and len(set(sb.pickup.codes.values())) == 2
        assert _saved_order(sb)['pickup_code'] == sb.pickup.calls[0]['p_code']


class TestResendAfterFailure:
    """失敗した試行のあと、同じ checkout_id で送り直す。"""

    def test_確保の応答だけ失われても再送で確保済みの番号のまま成功する(self):
        """BE-PUC-05: DB では確保できていたが応答が失敗だったとき、再送は新しい候補ではなく前の番号で成功する。"""
        sb, http, resend = _checkout_env()
        pickup = sb.attempts.pickup
        payload = _event_payload(checkout_id=CID_A)
        # 1. DB には番号が残り、応答だけが失敗した状況にする
        pickup.codes[CID_A] = 'ABC234'
        pickup.error = RuntimeError('response lost')
        with _event_open():
            assert _post(sb, http, resend, payload).status_code == 503
        assert sb.attempts.rows[CID_A]['status'] == 'failed'
        # 2. 直ったあとの再送
        pickup.error = None
        with _event_open():
            resp = _post(sb, http, resend, payload)
        assert resp.status_code == 200, resp.text
        assert sb.attempts.rows[CID_A]['status'] == 'completed'
        assert sb.attempts.saved[0][0]['pickup_code'] == 'ABC234'
        assert pickup.codes == {CID_A: 'ABC234'}
        assert len(http.payments) == 1 and sb.attempts.stock['product-1'] == 4

    def test_カードの拒否のあとの再送でも番号は変わらない(self):
        """BE-PUC-06: 1 回目に確保して 402 になったあと、次の試行でも 1 回目と同じ番号で保存する。"""
        sb, _, resend = _checkout_env()
        payload = _event_payload(checkout_id=CID_A)
        with _event_open():
            assert _post(sb, _square_http(402, _DECLINED), resend, payload).status_code == 402
        assert sb.attempts.rows[CID_A]['status'] == 'failed'
        first = sb.attempts.pickup.codes[CID_A]
        with _event_open():
            resp = _post(sb, _square_http(), resend, payload)
        assert resp.status_code == 200, resp.text
        assert sb.attempts.rows[CID_A]['attempt_no'] == 2
        assert sb.attempts.saved[0][0]['pickup_code'] == first
        assert sb.attempts.pickup.codes == {CID_A: first}


class TestNotConsumed:
    """番号を使わない場面では、確保を呼ばない。"""

    @pytest.mark.parametrize('mismatch', [{'expected_total': 2999}, {'expected_subtotal': 2999}, {'expected_shipping_fee': 940}],
                             ids=['合計', '小計', '送料'])
    @pytest.mark.parametrize('cid', [CID_A, None], ids=['checkout_idあり', 'checkout_idなし'])
    def test_金額が合わない409では番号を消費しない(self, cid, mismatch):
        """BE-PUC-07: 画面の合計・小計・送料が違えば 409 で、確保も Square も呼ばない。"""
        if cid:
            sb, http, resend = _checkout_env()
            pickup, payload = sb.attempts.pickup, _event_payload(checkout_id=cid, **mismatch)
        else:
            sb, http, resend = _event_sb(), _make_http_mock_success(), MagicMock()
            pickup, payload = sb.pickup, _event_payload(**mismatch)
        with _event_open():
            resp = _post(sb, http, resend, payload)
        assert resp.status_code == 409, resp.text
        assert pickup.calls == [] and pickup.codes == {}
        http.post.assert_not_called()

    def test_次の試行に進んでからの409でも番号を消費しない(self):
        """BE-PUC-08: failed の試行の再送（事前の検査を通らない経路）で合計が違うときも、確保の前に 409 になる。"""
        sb, http, resend = _checkout_env()
        payload = _event_payload(checkout_id=CID_A, expected_total=2999)
        sb.attempts.seed(CID_A, status='failed', stock_state='none', fingerprint=_checkout_fingerprint(OrderBody(**payload)))
        with _event_open():
            resp = _post(sb, http, resend, payload)
        assert resp.status_code == 409, resp.text
        assert sb.attempts.rows[CID_A]['attempt_no'] == 2 and sb.attempts.rows[CID_A]['status'] == 'failed'
        assert sb.attempts.pickup.calls == []
        http.post.assert_not_called()

    @pytest.mark.parametrize('method', ['standard', 'combined'])
    @pytest.mark.parametrize('cid', [CID_A, None], ids=['checkout_idあり', 'checkout_idなし'])
    def test_通常発送とまとめて発送では確保を呼ばない(self, cid, method):
        """BE-PUC-09: 確保の DB 関数が無い（失敗する）状態でも注文でき、引換番号は空で保存する。"""
        payload = {**ORDER_REQUEST, 'delivery_method': method}
        if cid:
            sb, http, resend = _checkout_env()
            pickup = sb.attempts.pickup
            payload['checkout_id'] = cid
        else:
            sb, http, resend = _make_admin_sb_for_create(), _make_http_mock_success(), MagicMock()
            pickup = attach_pickup_codes(sb)
        pickup.error = RuntimeError('function does not exist')
        resp = _post(sb, http, resend, payload)
        assert resp.status_code == 200, resp.text
        assert pickup.calls == []
        saved = sb.attempts.saved[0][0] if cid else _saved_order(sb)
        assert saved['delivery_method'] == method and saved['pickup_code'] is None


class TestRecoveryKeepsOldCode:
    """決済済みの試行の復旧では、番号を作り直さない。"""

    @pytest.mark.parametrize('status', ['uncertain', 'charged'])
    @pytest.mark.parametrize('route', ['再送', 'recover'])
    def test_復旧は16文字の控えの番号で保存し確保を呼ばない(self, route, status):
        """BE-PUC-10: 045 より前の 16 文字の番号のまま注文とメールに使い、確保の DB 関数も新しい決済も呼ばない。"""
        sb, http, resend = _attempts_env(_sq_order('OPEN', _PAID_TENDER), _sq_payment(amount=3000))
        _with_event(sb)
        payload = _event_payload(checkout_id=CID_A)
        # 1. 支払い済みで保存の前に止まった試行（在庫は確保中）を入れる
        snapshot = _snap()
        snapshot['order'].update({k: '' for k in ADDRESS_KEYS})
        snapshot['order'].update({'shipping_fee': 0, 'total': 3000, 'delivery_method': 'event', 'event_id': EVENT_ID,
                                  'event_name': '植物市', 'pickup_code': OLD_CODE})
        sb.attempts.stock['product-1'] = 4
        sb.attempts.seed(CID_A, status=status, square_order_id='sq-order-1', stock_state='reserved', snapshot=snapshot,
                         square_payment_id='pay-7' if status == 'charged' else None,
                         fingerprint=_checkout_fingerprint(OrderBody(**payload)))
        # 2. 確保の DB 関数が失敗する状態でも復旧できる
        sb.attempts.pickup.error = RuntimeError('function does not exist')
        with _event_open():
            resp = _recover(sb, http, resend) if route == 'recover' else _post(sb, http, resend, payload)
        assert resp.status_code == 200, resp.text
        assert sb.attempts.saved[0][0]['pickup_code'] == OLD_CODE
        assert sb.attempts.rows[CID_A]['status'] == 'completed'
        assert sb.attempts.pickup.calls == []
        http.post.assert_not_called()
        customer = [m for m in _mails(resend) if m['to'] == [ORDER_REQUEST['customer_email']]]
        assert len(customer) == 1 and OLD_CODE in customer[0]['text']

    def test_完了した注文の再送では確保を呼ばない(self):
        """BE-PUC-11: 保存済みの注文の再送は、確保の DB 関数が失敗する状態でも既存の注文 ID を返す。"""
        sb, http, resend = _checkout_env()
        payload = _event_payload(checkout_id=CID_A)
        with _event_open():
            first = _post(sb, http, resend, payload)
        assert first.status_code == 200, first.text
        sb.orders_exec.return_value.data = [{'id': first.json()['order_id'], 'prefecture': '', 'delivery_method': 'event',
                                             'event_id': EVENT_ID, 'points_used': 0}]
        sb.attempts.pickup.error = RuntimeError('db down')
        with _event_open():
            again = _post(sb, http, resend, payload)
        assert again.status_code == 200, again.text
        assert again.json()['order_id'] == first.json()['order_id']
        assert len(sb.attempts.pickup.calls) == 1 and len(http.payments) == 1


class TestCriticalNotice:
    """管理者への緊急通知 2 つ（決済結果不明・課金済み注文レコード作成失敗）の、受け取りイベントと引換番号の行。"""

    @pytest.mark.parametrize('cid', [CID_A, None], ids=['checkout_idあり', 'checkout_idなし'])
    def test_イベント受け取りの決済結果不明の通知に番号が入る(self, cid):
        """BE-PUC-12: 結果不明（502）の通知に「受け取りイベント／引換番号」の行が入り、お客様への応答には番号を出さない。"""
        if cid:
            sb, _, resend = _checkout_env()
            pickup, payload = sb.attempts.pickup, _event_payload(checkout_id=cid)
        else:
            sb, resend = _event_sb(), MagicMock()
            pickup, payload = sb.pickup, _event_payload()
        with _event_open():
            resp = _post(sb, _square_http(500, {}), resend, payload)
        assert resp.status_code == 502, resp.text
        code = pickup.calls[0]['p_code']
        assert f'受け取りイベント: 植物市／引換番号: {code}' in _critical_text(resend).splitlines()
        assert code not in resp.text

    def test_イベント受け取りの保存失敗の通知に番号が入る(self):
        """BE-PUC-13: checkout_id の無い流れで課金後の保存に失敗した通知にも、同じ行が入る。"""
        sb, resend = _event_sb(), MagicMock()
        sb.table.return_value.insert.return_value.execute.side_effect = RuntimeError('db down')
        with _event_open():
            resp = _post(sb, _make_http_mock_success(), resend, _event_payload())
        assert resp.status_code == 500, resp.text
        code = sb.pickup.calls[0]['p_code']
        assert f'受け取りイベント: 植物市／引換番号: {code}' in _critical_text(resend).splitlines()
        assert code not in resp.text

    @pytest.mark.parametrize('method', ['standard', 'combined'])
    @pytest.mark.parametrize('failure', ['決済結果不明', '保存失敗'])
    def test_発送の注文の通知には番号の行が入らない(self, failure, method):
        """BE-PUC-14: 通常発送・まとめて発送の通知は、どちらの通知でも引換番号の行が無い（None とも書かない）。"""
        sb, resend = _make_admin_sb_for_create(), MagicMock()
        http = _square_http(500, {}) if failure == '決済結果不明' else _make_http_mock_success()
        if failure == '保存失敗':
            sb.table.return_value.insert.return_value.execute.side_effect = RuntimeError('db down')
        resp = _post(sb, http, resend, {**ORDER_REQUEST, 'delivery_method': method})
        assert resp.status_code == (502 if failure == '決済結果不明' else 500), resp.text
        text = _critical_text(resend)
        assert '引換番号' not in text and '受け取りイベント' not in text and 'None' not in text


# 変数の内容: FINISH_FAILURES: 課金後の保存失敗の 3 通り（DB 関数の応答 or 例外, 件名に含まれる文言）。
FINISH_FAILURES = [
    pytest.param({'data': [{'saved_order_id': None, 'created': False}]}, '在庫が戻されている', id='在庫が戻されている'),
    pytest.param({'error': Exception('held points on paid attempt with existing order')}, '手作業での確認が必要',
                 id='ポイント確保中・既存の注文あり'),
    pytest.param({'error': Exception('db down')}, '課金済み注文レコード作成失敗', id='それ以外の保存失敗'),
]


def _finish_notice(failure: dict, order_extra: dict) -> tuple[str, str]:
    """_finish_attempt を失敗させ、管理者への CRITICAL 通知の (件名, 本文) を返す（500 になることも確かめる）。

    Args:
        failure: {'data': DB 関数の戻り値} または {'error': 例外}
        order_extra: snapshot の order に足す列（配送方法・イベント名・引換番号など）
    """
    sb = MagicMock()
    execute = sb.rpc.return_value.execute
    if 'error' in failure:
        execute.side_effect = failure['error']
    else:
        execute.return_value.data = failure['data']
    snapshot = _snap()
    snapshot['order'].update(order_extra)
    with patch.object(orders_module, 'admin_supabase', sb), \
            patch.object(orders_module, '_notify_admin_critical') as notify:
        with pytest.raises(HTTPException) as exc:
            _finish_attempt(CID_A, 1, snapshot, 'pay-1')
    assert exc.value.status_code == 500
    notify.assert_called_once()
    return notify.call_args.args


class TestFinishAttemptPickupNote:
    """課金後の保存失敗の緊急通知 3 つ（_finish_attempt）の、受け取りイベントと引換番号の行。"""

    @pytest.mark.parametrize('code', ['ABC234', OLD_CODE], ids=['6文字', '復旧の16文字'])
    @pytest.mark.parametrize('failure,subject_word', FINISH_FAILURES)
    def test_イベント受け取りの3つの通知に番号の行が入る(self, failure, subject_word, code):
        """BE-PUC-15: 在庫が戻されている・手作業の確認・保存失敗の通知のどれにも、snapshot の番号の行が 1 行で入る。"""
        subject, text = _finish_notice(failure, {'delivery_method': 'event', 'event_id': EVENT_ID,
                                                 'event_name': '植物市', 'pickup_code': code})
        assert subject_word in subject
        assert text.splitlines().count(f'受け取りイベント: 植物市／引換番号: {code}') == 1

    @pytest.mark.parametrize('method', ['standard', 'combined'])
    @pytest.mark.parametrize('failure,subject_word', FINISH_FAILURES)
    def test_発送の注文の3つの通知には番号の行が入らない(self, failure, subject_word, method):
        """BE-PUC-16: 通常発送・まとめて発送の 3 つの通知には、引換番号の行も None も入らない。"""
        subject, text = _finish_notice(failure, {'delivery_method': method})
        assert subject_word in subject
        assert '引換番号' not in text and '受け取りイベント' not in text and 'None' not in text
