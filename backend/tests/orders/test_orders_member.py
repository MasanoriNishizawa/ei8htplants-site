"""注文に会員（member_id）を結びつけるテスト（段階 2-1。backend/app/routes/orders.py の create_order と
backend/app/auth.py の order_member_or_none）。

確かめること:
- checkout_id の流れで、有効な会員のトークンなら snapshot の order に member_id が入り、そのまま attempt_save_order に渡る
- ゲスト・無効・期限切れ・未確認・管理者・Auth 障害・members 表が無い・退会済みなどは、どれも 200 でゲスト（member_id なし）
- 再送・/recover では会員認証を呼ばず、snapshot の値（会員 A のまま・ゲストのまま）で保存する
- 旧 snapshot（member_id なし）でも復旧できる
- checkout_id の無い従来の流れには member_id を入れない

Square・DB・メールはすべてモック。checkout_attempts と attempt_* の DB 関数は tests/orders/_attempts_fake.py の
メモリ上の再現を使う（038 の attempt_save_order の「会員行の確認」は再現していないので、ここでは渡す値だけを確かめる）。
本番には接続しない。
"""
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient
from gotrue.errors import AuthApiError, AuthRetryableError

from app.main import app
from tests.members._fakes import EMAIL_A, EMAIL_B, UID_A, UID_B, auth_db, auth_sb, member_auth
from tests.orders.test_orders import ORDER_REQUEST
from tests.orders.test_orders_attempts import _PAID_TENDER, _env, _fp, _seed, _snap, _sq_order, _sq_payment
from tests.orders.test_orders_checkout_id import CID_A, _body
from tests.orders.test_orders_hardening import _rpc_names
from tests._helpers import invalid_token_error


def _post(sb, http, resend, payload: dict, headers: dict | None = None):
    """注文 API を Authorization ヘッダー付きで呼ぶ（DB・Square・メールはモック。Auth のモックは呼び出し側で差し替える）。

    Args:
        sb: app.routes.orders.admin_supabase のモック（_env で作ったもの）
        http: Square への送信のモック
        resend: メール送信のモック
        payload: 注文の入力
        headers: 付けるヘッダー（省略時は付けない）

    Returns:
        応答（サーバー例外は応答として受ける）
    """
    # 1. 注文 API を呼ぶ。
    with patch('app.routes.orders.admin_supabase', sb), \
         patch('app.routes.orders.http', http), \
         patch('app.mail.resend', resend), \
         patch('app.routes.orders.SQUARE_ACCESS_TOKEN', 'test-token'), \
         patch('app.routes.orders.RESEND_API_KEY', 'k'), \
         patch('app.routes.orders.CONTACT_TO_EMAIL', 'admin@example.com'):
        return TestClient(app, raise_server_exceptions=False).post('/api/orders', json=payload, headers=headers or {})


def _recover(sb, http, resend, headers: dict | None = None):
    """前回の注文の確認窓口（POST /api/orders/recover）を呼ぶ。

    Args:
        sb: app.routes.orders.admin_supabase のモック
        http: Square への送信のモック
        resend: メール送信のモック
        headers: 付けるヘッダー

    Returns:
        応答
    """
    # 1. recover を呼ぶ。
    with patch('app.routes.orders.admin_supabase', sb), \
         patch('app.routes.orders.http', http), \
         patch('app.mail.resend', resend), \
         patch('app.routes.orders.SQUARE_ACCESS_TOKEN', 'test-token'), \
         patch('app.routes.orders.RESEND_API_KEY', 'k'), \
         patch('app.routes.orders.CONTACT_TO_EMAIL', 'admin@example.com'):
        return TestClient(app, raise_server_exceptions=False).post(
            '/api/orders/recover', json={'checkout_id': CID_A}, headers=headers or {})


def _snapshot_updates(sb) -> list[dict]:
    """checkout_attempts に保存した snapshot（値の入ったもの）を順に返す。

    Args:
        sb: _env で作った DB モック

    Returns:
        snapshot の一覧
    """
    # 1. 更新の記録から snapshot の値が入ったものを拾う。
    return [c[1]['snapshot'] for c in sb.attempts.calls if c[0] == 'update' and c[1].get('snapshot')]


# 変数の内容: _BEARER: 会員のトークンを付けたヘッダー（値はダミー。検証は get_user のモックが行う）。
_BEARER = {'Authorization': 'Bearer member-token'}


class TestMemberOrderNew:
    """新しい購入（checkout_id あり）で、会員かゲストかを決める。"""

    def setup_method(self):
        """依存関数の上書きを消す（本物の認証の流れを使う）。"""
        app.dependency_overrides.clear()

    def test_有効な会員のトークンならsnapshotと保存の両方にmember_idが入る(self):
        """確認済み・管理者でない・有効な members の行がある会員なら、snapshot の order と attempt_save_order の p_order に
        その会員のユーザー ID が入り、注文は 200 で完了すること。"""
        sb, http, resend = _env()
        with member_auth(auth_sb(), auth_db()):
            resp = _post(sb, http, resend, _body(CID_A), _BEARER)
        assert resp.status_code == 200
        assert [s['order'].get('member_id') for s in _snapshot_updates(sb)] == [UID_A]
        assert sb.attempts.saved[0][0]['member_id'] == UID_A
        assert sb.attempts.rows[CID_A]['status'] == 'completed'

    def test_会員のmember_idは購入内容の指紋に影響しない(self):
        """会員として作った試行の指紋は、同じ内容のゲストの試行の指紋と同じであること（member_id を指紋に含めない）。"""
        sb_m, http_m, resend_m = _env()
        with member_auth(auth_sb(), auth_db()):
            assert _post(sb_m, http_m, resend_m, _body(CID_A), _BEARER).status_code == 200
        sb_g, http_g, resend_g = _env()
        assert _post(sb_g, http_g, resend_g, _body(CID_A)).status_code == 200
        assert sb_m.attempts.rows[CID_A]['fingerprint'] == sb_g.attempts.rows[CID_A]['fingerprint']

    def test_ヘッダーが無ければゲストでAuthを呼ばない(self):
        """Authorization ヘッダーが無い注文はゲスト（member_id のキー自体が無い）で、Supabase Auth を呼ばないこと。"""
        sb, http, resend = _env()
        asb = auth_sb()
        with member_auth(asb, auth_db()):
            resp = _post(sb, http, resend, _body(CID_A))
        assert resp.status_code == 200
        assert 'member_id' not in sb.attempts.saved[0][0]
        assert all('member_id' not in s['order'] for s in _snapshot_updates(sb))
        asb.auth.get_user.assert_not_called()

    @pytest.mark.parametrize('case', [
        'invalid_token', 'expired_session', 'bad_jwt_403', 'auth_outage', 'auth_unknown_exception',
        'unconfirmed', 'confirmed_without_email', 'admin_users', 'admin_allowlist', 'admin_check_failed',
        'admin_check_odd_value', 'members_table_missing', 'member_row_missing', 'withdrawn', 'withdrawn_odd_value',
        'member_row_other_id', 'member_row_without_withdrawn_at', 'user_without_id', 'empty_bearer', 'not_bearer',
    ])
    def test_会員と確かめられないときはどれも200でゲストになる(self, case):
        """無効・期限切れ・Auth 障害・未確認・メールが取れない・管理者（admin_users・ADMIN_ALLOWED_EMAILS）・管理者判定の失敗・
        members 表が無い・行が無い・退会済み・異常な行・ヘッダーの形が違う、のどれでも 401/403/503 にせず、
        200 でゲスト（member_id なし）として注文が完了すること。"""
        sb, http, resend = _env()
        # 変数の内容: asb・adb・allowed・headers: ケースごとの Auth・DB のモック、許可リスト、ヘッダー。
        asb, adb, allowed, headers = auth_sb(), auth_db(), '', _BEARER
        if case == 'invalid_token':
            asb = auth_sb(exc=invalid_token_error(401))
        elif case == 'expired_session':
            asb = auth_sb(exc=AuthApiError('session expired', 403, 'session_expired'))
        elif case == 'bad_jwt_403':
            asb = auth_sb(exc=invalid_token_error(403))
        elif case == 'auth_outage':
            asb = auth_sb(exc=AuthRetryableError('timeout', 503))
        elif case == 'auth_unknown_exception':
            asb = auth_sb(exc=RuntimeError('boom'))
        elif case == 'unconfirmed':
            asb = auth_sb(confirmed=False)
        elif case == 'confirmed_without_email':
            asb = auth_sb(email=None)
        elif case == 'admin_users':
            adb = auth_db(is_admin=True)
        elif case == 'admin_allowlist':
            allowed = EMAIL_A.upper()
        elif case == 'admin_check_failed':
            adb = auth_db(admin_exc=RuntimeError('db down'))
        elif case == 'admin_check_odd_value':
            adb = auth_db(is_admin=[])
        elif case == 'members_table_missing':
            adb = auth_db(member_exc=Exception('relation "public.members" does not exist'))
        elif case == 'member_row_missing':
            adb = auth_db(member_rows=[])
        elif case == 'withdrawn':
            adb = auth_db(member_rows=[{'user_id': UID_A, 'withdrawn_at': '2026-12-20T00:00:00+00:00'}])
        elif case == 'withdrawn_odd_value':
            adb = auth_db(member_rows=[{'user_id': UID_A, 'withdrawn_at': ''}])
        elif case == 'member_row_other_id':
            adb = auth_db(member_rows=[{'user_id': UID_B, 'withdrawn_at': None}])
        elif case == 'member_row_without_withdrawn_at':
            adb = auth_db(member_rows=[{'user_id': UID_A}])
        elif case == 'user_without_id':
            asb = auth_sb(user_id=None)
        elif case == 'empty_bearer':
            headers = {'Authorization': 'Bearer   '}
        elif case == 'not_bearer':
            headers = {'Authorization': 'Basic abc'}
        with member_auth(asb, adb, allowed):
            resp = _post(sb, http, resend, _body(CID_A), headers)
        assert resp.status_code == 200, resp.text
        assert 'member_id' not in sb.attempts.saved[0][0]
        assert all('member_id' not in s['order'] for s in _snapshot_updates(sb))

    def test_管理者は管理者判定のあとmembersを読まない(self):
        """管理者（admin_users）のトークンは、members を読む前にゲストと決まること（管理者を会員にしない）。"""
        sb, http, resend = _env()
        adb = auth_db(is_admin=True)
        with member_auth(auth_sb(), adb):
            assert _post(sb, http, resend, _body(CID_A), _BEARER).status_code == 200
        adb.members_exec.assert_not_called()
        assert [c.args[0] for c in adb.rpc.call_args_list] == ['is_admin_user']


class TestMemberOrderResend:
    """再送・復旧では会員認証を呼ばず、snapshot の値だけを使う。"""

    def setup_method(self):
        """依存関数の上書きを消す。"""
        app.dependency_overrides.clear()

    def test_会員Aの試行を会員Bのトークンで再送しても会員Aのまま保存する(self):
        """会員 A の snapshot を持つ uncertain の試行（支払い済み）に、会員 B のトークンで再送しても、
        Auth も会員判定も呼ばず、snapshot の会員 A で保存すること。"""
        sb, http, resend = _env(_sq_order('OPEN', _PAID_TENDER), _sq_payment())
        snap = _snap()
        snap['order']['member_id'] = UID_A
        _seed(sb, 'uncertain', square_order_id='sq-order-1', snapshot=snap)
        asb = auth_sb(user_id=UID_B, email=EMAIL_B)
        omn = MagicMock(return_value=UID_B)
        with member_auth(asb, auth_db(user_id=UID_B)), patch('app.routes.orders.order_member_or_none', omn):
            resp = _post(sb, http, resend, _body(CID_A), _BEARER)
        assert resp.status_code == 200
        assert sb.attempts.saved[0][0]['member_id'] == UID_A
        omn.assert_not_called()
        asb.auth.get_user.assert_not_called()

    def test_ゲストの試行をログインしてから再送してもゲストのまま保存する(self):
        """member_id の無い snapshot（ゲストで作った試行）に、ログイン後の会員のトークンで再送しても、ゲストのまま保存すること。"""
        sb, http, resend = _env(_sq_order('OPEN', _PAID_TENDER), _sq_payment())
        _seed(sb, 'uncertain', square_order_id='sq-order-1')
        asb = auth_sb()
        with member_auth(asb, auth_db()):
            resp = _post(sb, http, resend, _body(CID_A), _BEARER)
        assert resp.status_code == 200
        assert 'member_id' not in sb.attempts.saved[0][0]
        asb.auth.get_user.assert_not_called()

    def test_chargedの再送も会員認証を呼ばずsnapshotの会員で保存する(self):
        """charged（決済済み・保存失敗）の試行の再送は、会員認証を呼ばず、snapshot の会員 A で保存すること。"""
        sb, http, resend = _env(None, _sq_payment())
        snap = _snap()
        snap['order']['member_id'] = UID_A
        _seed(sb, 'charged', square_order_id='sq-order-1', square_payment_id='pay-7', snapshot=snap)
        omn = MagicMock(return_value=UID_B)
        with patch('app.routes.orders.order_member_or_none', omn):
            resp = _post(sb, http, resend, _body(CID_A), _BEARER)
        assert resp.status_code == 200
        assert sb.attempts.saved[0][0]['member_id'] == UID_A
        omn.assert_not_called()

    def test_completedの再送は会員認証を呼ばず既存の注文を返す(self):
        """completed の試行の再送は、会員認証を呼ばずに既存の注文 ID を返すこと（期限切れのトークンでも 401 にしない）。"""
        sb, http, resend = _env()
        sb.attempts.seed(CID_A, fingerprint=_fp(), status='completed', order_id='order-existing')
        sb.orders_exec.return_value.data = [{'id': 'order-existing', 'prefecture': '東京都'}]
        asb = auth_sb(exc=invalid_token_error(401))
        with member_auth(asb, auth_db()):
            resp = _post(sb, http, resend, _body(CID_A), _BEARER)
        assert resp.status_code == 200 and resp.json() == {'order_id': 'order-existing'}
        asb.auth.get_user.assert_not_called()

    def test_処理中の再送は会員認証を呼ばず429(self):
        """5 分以内の processing の再送は、会員認証を呼ばずに 429 になること（checkout_id を捨てさせる 401/403 にならない）。"""
        sb, http, resend = _env()
        _seed(sb, 'processing')
        asb = auth_sb(exc=invalid_token_error(401))
        with member_auth(asb, auth_db()):
            resp = _post(sb, http, resend, _body(CID_A), _BEARER)
        assert resp.status_code == 429
        asb.auth.get_user.assert_not_called()

    def test_failedのあとの新しい試行はその時点のログインで会員かを決める(self):
        """failed（在庫は戻し済み・snapshot なし）から次の試行に進むときは、新しい snapshot を作るので、その時点の会員のトークンで
        member_id が入ること（新しい決済なので、前の試行の状態を引き継がない）。"""
        sb, http, resend = _env()
        _seed(sb, 'failed', square_order_id='old-order', snapshot=None, stock_state='released')
        sb.attempts.stock['product-1'] = 5
        with member_auth(auth_sb(), auth_db()):
            resp = _post(sb, http, resend, _body(CID_A), _BEARER)
        assert resp.status_code == 200
        assert sb.attempts.rows[CID_A]['attempt_no'] == 2
        assert sb.attempts.saved[0][0]['member_id'] == UID_A

    def test_recoverは会員認証を呼ばずsnapshotの会員で保存する(self):
        """/api/orders/recover は認証不要のまま、会員認証を呼ばず、snapshot の会員 A で決済済みの注文を保存すること。"""
        sb, http, resend = _env(None, _sq_payment())
        snap = _snap()
        snap['order']['member_id'] = UID_A
        _seed(sb, 'charged', square_order_id='sq-order-1', square_payment_id='pay-7', snapshot=snap)
        asb = auth_sb(user_id=UID_B, email=EMAIL_B)
        omn = MagicMock(return_value=UID_B)
        with member_auth(asb, auth_db(user_id=UID_B)), patch('app.routes.orders.order_member_or_none', omn):
            resp = _recover(sb, http, resend, _BEARER)
        assert resp.status_code == 200
        assert sb.attempts.saved[0][0]['member_id'] == UID_A
        omn.assert_not_called()
        asb.auth.get_user.assert_not_called()

    def test_旧snapshot_member_idなし_でもrecoverで復旧できる(self):
        """038 より前に作られた member_id の無い snapshot でも、recover で決済済みの注文を保存でき、member_id は入らないこと。"""
        sb, http, resend = _env(None, _sq_payment())
        _seed(sb, 'charged', square_order_id='sq-order-1', square_payment_id='pay-7')
        assert 'member_id' not in sb.attempts.rows[CID_A]['snapshot']['order']
        resp = _recover(sb, http, resend)
        assert resp.status_code == 200
        assert sb.attempts.rows[CID_A]['status'] == 'completed'
        assert 'member_id' not in sb.attempts.saved[0][0]
        assert _rpc_names(sb) == ['attempt_save_order']

    def test_旧snapshotでも再送で復旧できる(self):
        """member_id の無い旧 snapshot の uncertain（支払い済み）を、会員のトークン付きで再送しても保存でき、member_id は入らないこと。"""
        sb, http, resend = _env(_sq_order('COMPLETED', _PAID_TENDER), _sq_payment())
        _seed(sb, 'uncertain', square_order_id='sq-order-1')
        with member_auth(auth_sb(), auth_db()):
            resp = _post(sb, http, resend, _body(CID_A), _BEARER)
        assert resp.status_code == 200
        assert 'member_id' not in sb.attempts.saved[0][0]


class TestMemberOrderPlain:
    """checkout_id の無い従来の流れ。"""

    def setup_method(self):
        """依存関数の上書きを消す。"""
        app.dependency_overrides.clear()

    def test_従来の流れは有効な会員のトークンでもmember_idを入れずAuthも呼ばない(self):
        """checkout_id の無い注文は、有効な会員のトークンが付いていても orders の INSERT に member_id を入れず、
        Supabase Auth も呼ばないこと（会員の注文は checkout_id の流れだけ）。"""
        sb, http, resend = _env()
        asb = auth_sb()
        with member_auth(asb, auth_db()):
            resp = _post(sb, http, resend, {**ORDER_REQUEST}, _BEARER)
        assert resp.status_code == 200
        # 変数の内容: inserted: orders などへの INSERT に渡した行。
        inserted = [c.args[0] for c in sb.table.return_value.insert.call_args_list]
        assert any(isinstance(r, dict) and r.get('customer_email') == ORDER_REQUEST['customer_email'] for r in inserted)
        assert all('member_id' not in r for r in inserted if isinstance(r, dict))
        asb.auth.get_user.assert_not_called()
        assert sb.attempts.calls == []
