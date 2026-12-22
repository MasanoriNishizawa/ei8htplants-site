"""会員と管理者のポイントの API のテスト（段階 2-2。backend/app/routes/members.py）。

確かめること:
- GET /api/members/me/points: point_get_balance を使い、負の残高・期限切れ（0）・口座なし・スイッチを返す。本人の ID だけで読む
- GET /api/members/me/points/history: 本人の台帳だけを、個人情報・理由を含めず新しい順に返す
- 管理者の残高・履歴（理由・操作した管理者を含む）・手動調整（拒否の 400/404/409 の分け方・操作した管理者の ID）
- 管理者のポイントの設定の読み取り・変更（OFF のときの確保中の警告）
- 管理者でなければ 401/403

DB と Supabase Auth はすべてモック。本番には接続しない。
"""
import uuid
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from app.auth import require_admin, require_confirmed_member
from app.main import app
from app.routes import members
from tests.members._fakes import UID_A, UID_B, auth_db, auth_sb, member_auth

# 変数の内容: ADMIN_ID: テストの管理者のユーザー ID（UUID の形）。
ADMIN_ID = 'cccccccc-0000-4000-8000-00000000000c'
# 変数の内容: _BEARER: 会員のトークンを付けたヘッダー（値はダミー）。
_BEARER = {'Authorization': 'Bearer member-token'}


@pytest.fixture(autouse=True)
def _clear_overrides():
    """依存関数の上書きをテストの前後で消す。"""
    app.dependency_overrides.clear()
    yield
    app.dependency_overrides.clear()


def _as_member(user_id: str = UID_A) -> None:
    """確認済みの会員としてログインした状態にする。"""
    app.dependency_overrides[require_confirmed_member] = lambda: {'id': user_id, 'email': 'a@example.com', 'email_confirmed': True}


def _as_admin(user_id: str = ADMIN_ID) -> None:
    """管理者としてログインした状態にする。"""
    app.dependency_overrides[require_admin] = lambda: {'id': user_id, 'email': 'admin@example.com', 'email_confirmed': True}


def _db(balance_rows=None, settings_rows=None, balance_exc=None) -> MagicMock:
    """members の DB モックを作る（point_get_balance と point_settings の結果を指定できる）。

    Args:
        balance_rows: point_get_balance の戻り値（None なら口座なし = []）
        settings_rows: point_settings の行（None なら ON・1% の 1 行）
        balance_exc: point_get_balance で投げる例外

    Returns:
        モック
    """
    db = MagicMock()
    rpc_call = MagicMock()
    if balance_exc is not None:
        rpc_call.execute.side_effect = balance_exc
    else:
        rpc_call.execute.return_value.data = balance_rows if balance_rows is not None else []
    db.rpc.return_value = rpc_call
    settings = MagicMock()
    settings.select.return_value.eq.return_value.limit.return_value.execute.return_value.data = (
        settings_rows if settings_rows is not None else [{'enabled': True, 'rate_bp': 100, 'updated_at': None, 'updated_by': None}])
    ledger = MagicMock()
    db.settings_tbl, db.ledger_tbl = settings, ledger
    db.table.side_effect = lambda name: {'point_settings': settings, 'point_ledger': ledger}.get(name, MagicMock())
    return db


def _get(db, path: str, headers: dict | None = None):
    """members の DB をモックにして GET する。"""
    with patch.object(members, 'admin_supabase', db):
        return TestClient(app, raise_server_exceptions=False).get(path, headers=headers or {})


class TestMyPoints:
    """GET /api/members/me/points。"""

    def test_残高と期限とスイッチを返し本人のIDだけで読む(self):
        """point_get_balance の結果の残高・期限と、point_settings のスイッチを返すこと。関数には本人の ID を渡すこと。"""
        _as_member()
        db = _db([{'balance': 1200, 'expires_at': '2027-12-01T00:00:00+00:00', 'last_purchase_at': '2026-12-01T00:00:00+00:00', 'expired': False}])
        resp = _get(db, '/api/members/me/points')
        assert resp.status_code == 200
        assert resp.json() == {'balance': 1200, 'expires_at': '2027-12-01T00:00:00+00:00', 'enabled': True}
        db.rpc.assert_called_once_with('point_get_balance', {'p_member_id': UID_A})

    def test_口座が無ければ0でスイッチOFFも返す(self):
        """口座が無い（0 行）なら残高 0・期限 null。設定の行が無ければ enabled=false。"""
        _as_member()
        resp = _get(_db([], settings_rows=[]), '/api/members/me/points')
        assert resp.status_code == 200 and resp.json() == {'balance': 0, 'expires_at': None, 'enabled': False}

    def test_負の残高はそのまま返す(self):
        """キャンセルで付与を取り消して負になった残高は、0 にせずそのまま返すこと。"""
        _as_member()
        db = _db([{'balance': -30, 'expires_at': None, 'last_purchase_at': None, 'expired': False}])
        assert _get(db, '/api/members/me/points').json()['balance'] == -30

    def test_期限切れはDBが返す0をそのまま返す(self):
        """期限切れ（expired=true・残高 0）は 0 として返すこと（失効の記録は書かない）。"""
        _as_member()
        db = _db([{'balance': 0, 'expires_at': '2020-01-01T00:00:00+00:00', 'last_purchase_at': None, 'expired': True}])
        resp = _get(db, '/api/members/me/points')
        assert resp.status_code == 200 and resp.json()['balance'] == 0

    @pytest.mark.parametrize('rows', [
        [{'balance': 1, 'expires_at': None, 'last_purchase_at': None, 'expired': False}],
        [{'balance': '1', 'expires_at': None, 'last_purchase_at': None, 'expired': False}],
        [{'balance': 9007199254740992, 'expires_at': '2027-01-01T00:00:00+00:00', 'last_purchase_at': None, 'expired': False}],
        [{'balance': 0, 'expires_at': 'not-a-date', 'last_purchase_at': None, 'expired': False}],
        [{'balance': 0, 'expires_at': None, 'last_purchase_at': None}],
        [{'balance': 0}, {'balance': 0}],
        'oops',
    ])
    def test_想定外の値は0とせず503(self, rows):
        """正の残高で期限が無い・整数でない・上限超え・日時でない・expired が無い・2 行・形が違う、は 503。"""
        _as_member()
        assert _get(_db(rows), '/api/members/me/points').status_code == 503

    def test_DB障害は503(self):
        """point_get_balance の障害は 503。設定の読み取りの障害も 503。"""
        _as_member()
        assert _get(_db(balance_exc=RuntimeError('db')), '/api/members/me/points').status_code == 503
        db = _db([])
        db.settings_tbl.select.return_value.eq.return_value.limit.return_value.execute.side_effect = RuntimeError('db')
        assert _get(db, '/api/members/me/points').status_code == 503

    def test_会員でなければ読めない(self):
        """ヘッダーが無ければ 401 で、DB を読まないこと。"""
        db = _db([])
        assert _get(db, '/api/members/me/points').status_code == 401
        db.rpc.assert_not_called()


class TestMyPointHistory:
    """GET /api/members/me/points/history。"""

    def _ledger(self, db, rows):
        """台帳の読み取りの結果を決め、呼び出しの鎖を返す。"""
        chain = db.ledger_tbl.select.return_value.eq.return_value.order.return_value.order.return_value.range.return_value
        chain.execute.return_value.data = rows
        return chain

    def test_本人の台帳を個人情報と理由を含めず返す(self):
        """本人の ID で絞り、kind・delta・balance_after・created_at だけを返すこと（理由・管理者の ID は読まない）。"""
        _as_member()
        db = _db()
        self._ledger(db, [{'kind': 'grant', 'delta': 30, 'balance_after': 30, 'created_at': '2026-12-01T00:00:00+00:00'}])
        resp = _get(db, '/api/members/me/points/history')
        assert resp.status_code == 200
        assert resp.json() == {'items': [{'kind': 'grant', 'delta': 30, 'balance_after': 30, 'created_at': '2026-12-01T00:00:00+00:00'}],
                               'page': 1, 'page_size': members.POINT_HISTORY_PAGE_SIZE, 'has_more': False}
        db.ledger_tbl.select.assert_called_once_with('kind, delta, balance_after, created_at')
        db.ledger_tbl.select.return_value.eq.assert_called_once_with('member_id', UID_A)

    def test_1件多く読んで次のページの有無を返す(self):
        """1 ページ + 1 件を読み、多ければ has_more=true で、1 ページ分だけ返すこと。2 ページ目は OFFSET が進むこと。"""
        _as_member()
        db = _db()
        rows = [{'kind': 'hold', 'delta': -100, 'balance_after': i, 'created_at': '2026-12-01T00:00:00+00:00'}
                for i in range(members.POINT_HISTORY_PAGE_SIZE + 1)]
        self._ledger(db, rows)
        resp = _get(db, '/api/members/me/points/history?page=2')
        assert resp.json()['has_more'] is True and len(resp.json()['items']) == members.POINT_HISTORY_PAGE_SIZE
        size = members.POINT_HISTORY_PAGE_SIZE
        db.ledger_tbl.select.return_value.eq.return_value.order.return_value.order.return_value.range.assert_called_once_with(size, size * 2)

    def test_ページが範囲外なら422でDB障害は503(self):
        """page=0 は 422、台帳の読み取りの障害は 503。"""
        _as_member()
        db = _db()
        assert _get(db, '/api/members/me/points/history?page=0').status_code == 422
        self._ledger(db, []).execute.side_effect = RuntimeError('db')
        assert _get(db, '/api/members/me/points/history').status_code == 503


class TestAdminPoints:
    """管理者の残高・履歴。"""

    def test_有効な会員の残高と期限を返す(self):
        """会員がいれば point_get_balance の結果（残高・期限・最終購入日・期限切れ）を返すこと。"""
        _as_admin()
        db = _db([{'balance': 500, 'expires_at': '2027-12-01T00:00:00+00:00', 'last_purchase_at': '2026-12-01T00:00:00+00:00', 'expired': False}])
        with patch.object(members, '_load_profile_row', return_value={'user_id': UID_B, 'withdrawn_at': None}):
            resp = _get(db, f'/api/admin/members/{UID_B}/points')
        assert resp.status_code == 200
        assert resp.json() == {'balance': 500, 'expires_at': '2027-12-01T00:00:00+00:00',
                               'last_purchase_at': '2026-12-01T00:00:00+00:00', 'expired': False}

    @pytest.mark.parametrize('row', [None, {'user_id': UID_B, 'withdrawn_at': '2026-12-01T00:00:00+00:00'}])
    def test_いない会員や退会済みは404(self, row):
        """会員がいない・退会済みなら、残高・履歴とも 404 で台帳を読まないこと。"""
        _as_admin()
        db = _db()
        with patch.object(members, '_load_profile_row', return_value=row):
            assert _get(db, f'/api/admin/members/{UID_B}/points').status_code == 404
            assert _get(db, f'/api/admin/members/{UID_B}/points/history').status_code == 404
        db.rpc.assert_not_called()
        db.ledger_tbl.select.assert_not_called()

    def test_履歴は理由と操作した管理者を含む(self):
        """管理者の履歴は reason・actor_id も読んで返すこと。"""
        _as_admin()
        db = _db()
        chain = db.ledger_tbl.select.return_value.eq.return_value.order.return_value.order.return_value.range.return_value
        chain.execute.return_value.data = [{'id': 9, 'kind': 'adjust', 'delta': 100, 'balance_after': 100, 'reason': 'お詫び',
                                            'actor_id': ADMIN_ID, 'created_at': '2026-12-01T00:00:00+00:00'}]
        with patch.object(members, '_load_profile_row', return_value={'user_id': UID_B, 'withdrawn_at': None}):
            resp = _get(db, f'/api/admin/members/{UID_B}/points/history')
        assert resp.status_code == 200
        assert resp.json()['items'][0]['reason'] == 'お詫び' and resp.json()['items'][0]['actor_id'] == ADMIN_ID


def _adjust(db, user_id: str = UID_B, body: dict | None = None, headers: dict | None = None):
    """手動調整の窓口を呼ぶ。"""
    payload = body if body is not None else {'delta': 100, 'reason': ' お詫び ', 'operation_id': str(uuid.UUID(int=1))}
    with patch.object(members, 'admin_supabase', db):
        return TestClient(app, raise_server_exceptions=False).post(
            f'/api/admin/members/{user_id}/points/adjust', json=payload, headers=headers or {})


class TestAdminAdjust:
    """POST /api/admin/members/{user_id}/points/adjust。"""

    def test_調整して残高を返し操作した管理者のIDを渡す(self):
        """point_admin_adjust に、対象・増減・前後の空白を除いた理由・操作の ID・ログイン中の管理者の ID を渡し、
        結果（applied）と残高を返すこと。"""
        _as_admin()
        db = MagicMock()
        db.rpc.return_value.execute.return_value.data = {'ok': True, 'result': 'applied', 'balance': 600}
        resp = _adjust(db)
        assert resp.status_code == 200 and resp.json() == {'result': 'applied', 'balance': 600}
        db.rpc.assert_called_once_with('point_admin_adjust', {
            'p_member_id': UID_B, 'p_delta': 100, 'p_reason': 'お詫び',
            'p_operation_id': str(uuid.UUID(int=1)), 'p_actor_id': ADMIN_ID,
        })

    def test_同じ操作の再送はduplicate(self):
        """同じ operation_id の再送は result=duplicate で 200。"""
        _as_admin()
        db = MagicMock()
        db.rpc.return_value.execute.return_value.data = {'ok': True, 'result': 'duplicate', 'balance': 600}
        assert _adjust(db).json()['result'] == 'duplicate'

    @pytest.mark.parametrize('reason,status', [
        ('invalid_input', 400), ('invalid_delta', 400), ('invalid_reason', 400),
        ('member_unavailable', 404),
        ('self_adjust', 409), ('target_admin', 409), ('operation_conflict', 409), ('insufficient_balance', 409),
    ])
    def test_拒否は入力の誤り400と会員なし404と状態の409に分ける(self, reason, status):
        """DB 関数の拒否の理由ごとに、400（入力）・404（会員がいない）・409（状態）に分け、detail.code に理由を入れること。"""
        _as_admin()
        db = MagicMock()
        db.rpc.return_value.execute.return_value.data = {'ok': False, 'reason': reason}
        resp = _adjust(db)
        assert resp.status_code == status and resp.json()['detail']['code'] == reason

    @pytest.mark.parametrize('body', [
        {'delta': 0, 'reason': 'x', 'operation_id': str(uuid.UUID(int=1))},
        {'delta': 100_001, 'reason': 'x', 'operation_id': str(uuid.UUID(int=1))},
        {'delta': 1.5, 'reason': 'x', 'operation_id': str(uuid.UUID(int=1))},
        {'delta': 100, 'reason': '   ', 'operation_id': str(uuid.UUID(int=1))},
        {'delta': 100, 'reason': 'x' * 201, 'operation_id': str(uuid.UUID(int=1))},
        {'delta': 100, 'reason': 'x', 'operation_id': 'not-a-uuid'},
        {'delta': 100, 'reason': 'x', 'operation_id': str(uuid.UUID(int=1)), 'actor_id': ADMIN_ID},
    ])
    def test_形の違う入力は422でDBを呼ばない(self, body):
        """0・上限超え・整数でない・空白だけ・長すぎる理由・UUID でない操作 ID・知らない項目（actor_id を送らせない）は 422。"""
        _as_admin()
        db = MagicMock()
        assert _adjust(db, body=body).status_code == 422
        db.rpc.assert_not_called()

    @pytest.mark.parametrize('data', [None, {'ok': False, 'reason': 'new_reason'}, {'ok': True, 'result': 'applied'}])
    def test_想定外の戻り値やDB障害は503(self, data):
        """形の違う戻り値・知らない理由・残高の無い成功は 503。"""
        _as_admin()
        db = MagicMock()
        db.rpc.return_value.execute.return_value.data = data
        assert _adjust(db).status_code == 503

    def test_UUIDでない会員IDは404で管理者IDが取れなければ503(self):
        """会員 ID が UUID でなければ 404。管理者の ID が UUID でなければ（だれが操作したか記録できない）503。"""
        _as_admin()
        db = MagicMock()
        assert _adjust(db, user_id='abc').status_code == 404
        _as_admin('not-a-uuid')
        assert _adjust(db).status_code == 503
        db.rpc.assert_not_called()

    def test_管理者でなければ調整できない(self):
        """ヘッダーなしは 401、会員のトークンは 403 で、DB 関数を呼ばないこと。"""
        db = MagicMock()
        assert _adjust(db).status_code == 401
        with member_auth(auth_sb(), auth_db(member_rows=[])):
            assert _adjust(db, headers=_BEARER).status_code == 403
        db.rpc.assert_not_called()


def _settings_db(held_count: int = 0) -> MagicMock:
    """ポイントの設定の API のための DB モック（設定・履歴・確保中の件数）。"""
    db = MagicMock()
    settings, history, attempts = MagicMock(), MagicMock(), MagicMock()
    settings.select.return_value.eq.return_value.limit.return_value.execute.return_value.data = [
        {'enabled': False, 'rate_bp': 100, 'updated_at': '2026-12-01T00:00:00+00:00', 'updated_by': None}]
    history.select.return_value.order.return_value.order.return_value.limit.return_value.execute.return_value.data = [
        {'rate_bp': 100, 'enabled': False, 'changed_by': None, 'changed_at': '2026-12-01T00:00:00+00:00'}]
    attempts.select.return_value.eq.return_value.limit.return_value.execute.return_value.count = held_count
    db.table.side_effect = lambda name: {'point_settings': settings, 'point_rate_history': history,
                                         'checkout_attempts': attempts}[name]
    return db


def _put(db, body: dict, headers: dict | None = None):
    """設定の変更の窓口を呼ぶ。"""
    with patch.object(members, 'admin_supabase', db):
        return TestClient(app, raise_server_exceptions=False).put('/api/admin/points/settings', json=body, headers=headers or {})


class TestAdminSettings:
    """GET・PUT /api/admin/points/settings。"""

    def test_設定と確保中の件数と履歴を返す(self):
        """スイッチ・付与率・確保中の件数・変更の履歴を返すこと。"""
        _as_admin()
        resp = _get(_settings_db(held_count=2), '/api/admin/points/settings')
        assert resp.status_code == 200
        body = resp.json()
        assert (body['enabled'], body['rate_bp'], body['held_count']) == (False, 100, 2)
        assert body['history'] == [{'rate_bp': 100, 'enabled': False, 'changed_by': None, 'changed_at': '2026-12-01T00:00:00+00:00'}]

    def test_付与率だけを変える(self):
        """rate_bp だけ送ると point_set_rate だけを、ログイン中の管理者の ID で呼ぶこと。"""
        _as_admin()
        db = MagicMock()
        db.rpc.return_value.execute.return_value.data = {'enabled': True, 'rate_bp': 200, 'changed': True}
        resp = _put(db, {'rate_bp': 200})
        assert resp.status_code == 200
        assert resp.json() == {'enabled': True, 'rate_bp': 200, 'held_count': None, 'warning': None}
        db.rpc.assert_called_once_with('point_set_rate', {'p_rate_bp': 200, 'p_actor_id': ADMIN_ID})

    def test_OFFにして確保中が残れば警告を返す(self):
        """enabled=false で、確保中の件数が 0 でなければ warning を返すこと（OFF にはなる）。"""
        _as_admin()
        db = MagicMock()
        db.rpc.return_value.execute.return_value.data = {'enabled': False, 'rate_bp': 100, 'changed': True, 'held_count': 3}
        resp = _put(db, {'enabled': False})
        assert resp.status_code == 200
        assert resp.json()['held_count'] == 3 and '3 件' in resp.json()['warning']
        db.rpc.assert_called_once_with('point_set_enabled', {'p_enabled': False, 'p_actor_id': ADMIN_ID})

    def test_OFFで確保中が0なら警告なしで両方送ると率からスイッチの順(self):
        """両方送ると point_set_rate → point_set_enabled の順に呼び、確保中が 0 なら warning は null。"""
        _as_admin()
        db = MagicMock()
        db.rpc.return_value.execute.side_effect = [
            MagicMock(data={'enabled': True, 'rate_bp': 50, 'changed': True}),
            MagicMock(data={'enabled': False, 'rate_bp': 50, 'changed': True, 'held_count': 0}),
        ]
        resp = _put(db, {'rate_bp': 50, 'enabled': False})
        assert resp.status_code == 200 and resp.json()['warning'] is None
        assert [c.args[0] for c in db.rpc.call_args_list] == ['point_set_rate', 'point_set_enabled']

    @pytest.mark.parametrize('body', [{}, {'rate_bp': 1001}, {'rate_bp': -1}, {'rate_bp': '100'}, {'enabled': 'false'},
                                      {'enabled': True, 'extra': 1}])
    def test_形の違う入力は422(self, body):
        """何も無い・範囲外・型違い・知らない項目は 422 で、DB 関数を呼ばないこと。"""
        _as_admin()
        db = MagicMock()
        assert _put(db, body).status_code == 422
        db.rpc.assert_not_called()

    def test_DBが入力を拒んだら400で障害は503(self):
        """DB 関数の 22023 は 400、それ以外の障害は 503。"""
        _as_admin()
        db = MagicMock()
        err = Exception('bad')
        err.code = '22023'
        db.rpc.return_value.execute.side_effect = err
        assert _put(db, {'rate_bp': 10}).status_code == 400
        db.rpc.return_value.execute.side_effect = RuntimeError('down')
        assert _put(db, {'rate_bp': 10}).status_code == 503

    def test_管理者でなければ使えない(self):
        """ヘッダーなしは 401、会員のトークンは 403 で、DB を読まない・関数を呼ばないこと。"""
        db = MagicMock()
        with patch.object(members, 'admin_supabase', db):
            client = TestClient(app, raise_server_exceptions=False)
            assert client.get('/api/admin/points/settings').status_code == 401
            assert client.put('/api/admin/points/settings', json={'enabled': True}).status_code == 401
            with member_auth(auth_sb(), auth_db(member_rows=[])):
                assert client.get('/api/admin/points/settings', headers=_BEARER).status_code == 403
                assert client.put('/api/admin/points/settings', json={'enabled': True}, headers=_BEARER).status_code == 403
        db.table.assert_not_called()
        db.rpc.assert_not_called()
