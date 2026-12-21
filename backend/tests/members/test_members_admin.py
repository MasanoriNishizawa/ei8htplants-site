"""管理者の会員の API（/api/admin/members...。backend/app/routes/members.py）のテスト。

- POST /api/admin/members/search（会員一覧の検索・ページ送り・範囲外のページの全件数・入力の検査）
- GET  /api/admin/members/{user_id}（会員の詳細と注文の一覧・404）
- GET  /api/admin/members/deletions と POST /api/admin/members/deletions/retry（削除待ちの件数と再試行）
- 管理者でなければ使えないこと（本物の require_admin を通す）

DB はモック。本番には接続しない。
"""
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from app.auth import require_admin
from app.main import app
from app.routes import members
from tests.members._fakes import UID_A, UID_B, auth_db, auth_sb, member_auth

# 定数の内容: ORDER_ID: 注文 ID（UUID の形）。
ORDER_ID = '0f0f0f0f-1111-4222-8333-444444444444'


@pytest.fixture
def as_admin():
    """with の外で使う、管理者としてログインしている扱い（require_admin を通す）。

    Yields:
        なし
    """
    # 1. require_admin を差し替え、終わったら消す。
    app.dependency_overrides.clear()
    app.dependency_overrides[require_admin] = lambda: {'id': 'admin-1', 'email': 'admin@example.com', 'email_confirmed': True}
    yield
    app.dependency_overrides.clear()


def _client() -> TestClient:
    """サーバー例外を応答として受けるテスト用クライアントを返す。"""
    return TestClient(app, raise_server_exceptions=False)


def _row(user_id=UID_A, total=1, **extra):
    """admin_list_members の 1 行を作る。"""
    return {'user_id': user_id, 'email': 'm@example.com', 'name': '会員', 'name_kana': 'カイイン',
            'created_at': '2026-12-01T00:00:00+00:00', 'order_count': 2, 'last_order_at': None,
            'total_count': total, **extra}


def _search(rdb, body):
    """会員一覧の検索を呼ぶ。"""
    with patch.object(members, 'admin_supabase', rdb):
        return _client().post('/api/admin/members/search', json=body)


class TestAdminGuard:
    """管理者の会員の API は、管理者でなければ使えない。"""

    def setup_method(self):
        """本物の require_admin を通すため、上書きを消す。"""
        app.dependency_overrides.clear()

    @pytest.mark.parametrize('method,url,body', [
        ('post', '/api/admin/members/search', {}),
        ('get', f'/api/admin/members/{UID_A}', None),
        ('get', '/api/admin/members/deletions', None),
        ('post', '/api/admin/members/deletions/retry', None),
    ])
    def test_未ログインは401_会員は403(self, method, url, body):
        """ヘッダーが無ければ 401、会員（管理者でない確認済みアカウント）のトークンなら 403 で、DB を触らないこと。"""
        rdb = MagicMock()
        kwargs = {'json': body} if body is not None else {}
        with patch.object(members, 'admin_supabase', rdb), member_auth(auth_sb(), auth_db(member_rows=[])):
            assert getattr(_client(), method)(url, **kwargs).status_code == 401
            resp = getattr(_client(), method)(url, headers={'Authorization': 'Bearer member-token'}, **kwargs)
        assert resp.status_code == 403
        rdb.rpc.assert_not_called()
        rdb.table.assert_not_called()


class TestAdminSearch:
    """POST /api/admin/members/search。"""

    def test_検索語とページをDB関数に渡し返す列を限定する(self, as_admin):
        """検索語の前後の空白を除き、2 ページ目は offset 20 で DB 関数を呼び、決まった列（total_count・電話などは除く）と
        全件数を返すこと。"""
        rdb = MagicMock()
        rdb.rpc.return_value.execute.return_value.data = [_row(total=21, phone='090-secret')]
        resp = _search(rdb, {'q': '  会員  ', 'page': 2})
        assert resp.status_code == 200
        body = resp.json()
        assert body['total'] == 21 and body['page'] == 2 and body['page_size'] == 20
        assert set(body['items'][0]) == {'user_id', 'email', 'name', 'name_kana', 'created_at', 'order_count', 'last_order_at'}
        assert 'secret' not in resp.text
        rdb.rpc.assert_called_once_with('admin_list_members', {'p_query': '会員', 'p_limit': 20, 'p_offset': 20})

    @pytest.mark.parametrize('body', [{}, {'q': ''}, {'q': '   '}, {'q': None}])
    def test_検索語が無い_空白だけなら全件(self, body, as_admin):
        """検索語が無い・空・空白だけ・null なら p_query=None（全件）で 1 ページ目を読むこと。"""
        rdb = MagicMock()
        rdb.rpc.return_value.execute.return_value.data = [_row()]
        assert _search(rdb, body).status_code == 200
        rdb.rpc.assert_called_once_with('admin_list_members', {'p_query': None, 'p_limit': 20, 'p_offset': 0})

    def test_範囲外のページは先頭の1件で全件数を数え直す(self, as_admin):
        """2 ページ目以降で行が無ければ、先頭の 1 件（limit 1・offset 0）を読み直して正しい全件数を返し、items は空になること。"""
        rdb = MagicMock()
        rdb.rpc.return_value.execute.side_effect = [MagicMock(data=[]), MagicMock(data=[_row(total=21)])]
        resp = _search(rdb, {'q': 'a', 'page': 3})
        assert resp.status_code == 200 and resp.json()['total'] == 21 and resp.json()['items'] == []
        assert [c.args[1] for c in rdb.rpc.call_args_list] == [
            {'p_query': 'a', 'p_limit': 20, 'p_offset': 40}, {'p_query': 'a', 'p_limit': 1, 'p_offset': 0}]

    def test_範囲外のページで該当が0件なら全件数は0(self, as_admin):
        """範囲外のページで、数え直しても 0 件なら total は 0 になること。"""
        rdb = MagicMock()
        rdb.rpc.return_value.execute.side_effect = [MagicMock(data=[]), MagicMock(data=[])]
        assert _search(rdb, {'page': 2}).json()['total'] == 0

    def test_1ページ目が0件なら数え直さず0(self, as_admin):
        """1 ページ目で 0 件なら、数え直しの呼び出しをせず total 0 を返すこと。"""
        rdb = MagicMock()
        rdb.rpc.return_value.execute.return_value.data = []
        resp = _search(rdb, {})
        assert resp.json() == {'items': [], 'total': 0, 'page': 1, 'page_size': 20}
        assert rdb.rpc.call_count == 1

    @pytest.mark.parametrize('body', [
        {'query': 'a'}, {'q': 'a', 'limit': 100}, {'q': 'あ' * 101}, {'page': 0}, {'page': 1001}, {'page': 'x'},
    ])
    def test_知らない項目_長すぎる検索語_範囲外のページ番号は422(self, body, as_admin):
        """知らない項目・101 文字の検索語・page が 0 や 1001 や数字でないなら 422 で、DB 関数を呼ばないこと。"""
        rdb = MagicMock()
        assert _search(rdb, body).status_code == 422
        rdb.rpc.assert_not_called()

    def test_検索語100文字とページ1000は通る(self, as_admin):
        """検索語 100 文字ちょうど・page 1000 ちょうどは 200 になること（境界値）。"""
        rdb = MagicMock()
        rdb.rpc.return_value.execute.side_effect = [MagicMock(data=[]), MagicMock(data=[])]
        assert _search(rdb, {'q': 'あ' * 100, 'page': 1000}).status_code == 200

    @pytest.mark.parametrize('total', ['21', None, True, 1.5])
    def test_全件数の形が想定外なら503(self, total, as_admin):
        """total_count が文字列・null・真偽値・小数なら 503 になること。"""
        rdb = MagicMock()
        rdb.rpc.return_value.execute.return_value.data = [_row(total=total)]
        assert _search(rdb, {}).status_code == 503

    @pytest.mark.parametrize('data', [None, {'user_id': UID_A}, [None], ['x']])
    def test_DB関数の応答がリストの辞書でなければ503(self, data, as_admin):
        """DB 関数の応答がリストでない・辞書でない要素を含むなら 503 になること。"""
        rdb = MagicMock()
        rdb.rpc.return_value.execute.return_value.data = data
        assert _search(rdb, {}).status_code == 503

    def test_DB関数の障害は503(self, as_admin):
        """DB 関数の呼び出しが例外なら 503 になること。"""
        rdb = MagicMock()
        rdb.rpc.return_value.execute.side_effect = Exception('db down')
        assert _search(rdb, {}).status_code == 503

    def test_検索語をGETのクエリでは受け取らない(self, as_admin):
        """GET /api/admin/members?q=... は会員一覧の API ではない（検索語をアクセスログに残る URL で受け取らない）こと。"""
        rdb = MagicMock()
        with patch.object(members, 'admin_supabase', rdb):
            resp = _client().get('/api/admin/members?q=secret@example.com')
        assert '"items"' not in resp.text
        rdb.rpc.assert_not_called()


class TestAdminGetMember:
    """GET /api/admin/members/{user_id}。"""

    def _rdb(self, member_rows, order_rows=()):
        """admin_get_member と注文の読み込みの結果を決めたモックを作る。"""
        rdb = MagicMock()
        rdb.rpc.return_value.execute.return_value.data = member_rows
        chain = rdb.table.return_value.select.return_value.eq.return_value.order.return_value.limit.return_value
        chain.execute.return_value.data = list(order_rows)
        rdb.orders_chain = rdb.table.return_value.select.return_value
        return rdb

    def test_会員の詳細と注文の一覧を返す(self, as_admin):
        """会員の情報（退会済みも含む列）と、member_id で絞った注文（新しい順・最大 200 件・決まった列）を返すこと。"""
        member = {'user_id': UID_A, 'email': 'm@example.com', 'email_confirmed_at': 'x', 'last_sign_in_at': None,
                  'name': '会員', 'withdrawn_at': None, 'secret_col': 'secret'}
        rdb = self._rdb([member], [{'id': ORDER_ID, 'status': 'paid', 'total': 100, 'square_payment_id': 'secret'}])
        with patch.object(members, 'admin_supabase', rdb):
            resp = _client().get(f'/api/admin/members/{UID_A}')
        assert resp.status_code == 200
        body = resp.json()
        assert body['member']['user_id'] == UID_A and body['member']['name'] == '会員'
        assert 'secret' not in resp.text
        assert set(body['orders'][0]) == {'id', 'order_no', 'created_at', 'status', 'total', 'delivery_method', 'event_name'}
        rdb.rpc.assert_called_once_with('admin_get_member', {'p_user_id': UID_A})
        assert rdb.orders_chain.eq.call_args.args == ('member_id', UID_A)
        assert rdb.orders_chain.eq.return_value.order.call_args == (('created_at',), {'desc': True})
        assert rdb.orders_chain.eq.return_value.order.return_value.limit.call_args.args == (200,)

    def test_会員がいなければ404(self, as_admin):
        """admin_get_member が 0 行なら 404 で、注文は読まないこと。"""
        rdb = self._rdb([])
        with patch.object(members, 'admin_supabase', rdb):
            assert _client().get(f'/api/admin/members/{UID_B}').status_code == 404
        rdb.table.assert_not_called()

    def test_UUIDでないIDはDBを引かずに404(self, as_admin):
        """user_id が UUID の形でなければ、DB を引かずに 404 になること。"""
        rdb = self._rdb([])
        with patch.object(members, 'admin_supabase', rdb):
            assert _client().get('/api/admin/members/not-a-uuid').status_code == 404
        rdb.rpc.assert_not_called()

    def test_会員や注文の読み込みの障害は503(self, as_admin):
        """admin_get_member の例外、または注文の読み込みの例外なら 503 になること。"""
        rdb = self._rdb([])
        rdb.rpc.return_value.execute.side_effect = Exception('db down')
        with patch.object(members, 'admin_supabase', rdb):
            assert _client().get(f'/api/admin/members/{UID_A}').status_code == 503
        rdb = self._rdb([{'user_id': UID_A}])
        rdb.orders_chain.eq.return_value.order.return_value.limit.return_value.execute.side_effect = Exception('down')
        with patch.object(members, 'admin_supabase', rdb):
            assert _client().get(f'/api/admin/members/{UID_A}').status_code == 503


class TestAdminDeletions:
    """GET /api/admin/members/deletions と POST /api/admin/members/deletions/retry。"""

    def _rdb(self, targets=(), count=0):
        """削除待ちの読み込み（対象・件数）の結果を決めたモックを作る。"""
        rdb = MagicMock()
        sel = rdb.table.return_value.select.return_value.is_.return_value
        # 件数: select(..., count='exact').is_().limit(1).execute().count
        sel.limit.return_value.execute.return_value = MagicMock(count=count, data=[])
        # 対象: select().is_().order().order().limit(50).execute().data
        sel.order.return_value.order.return_value.limit.return_value.execute.return_value.data = list(targets)
        rdb.sel = sel
        return rdb

    def test_削除待ちの件数を返しdeletionsがuser_idの経路に取られない(self, as_admin):
        """GET /deletions は /{user_id} に取られず、done_at が NULL の件数を {'pending': n} で返すこと。"""
        rdb = self._rdb(count=3)
        with patch.object(members, 'admin_supabase', rdb):
            resp = _client().get('/api/admin/members/deletions')
        assert resp.status_code == 200 and resp.json() == {'pending': 3}
        assert rdb.table.call_args.args == ('member_deletions',)
        assert rdb.table.return_value.select.return_value.is_.call_args.args == ('done_at', 'null')
        rdb.rpc.assert_not_called()

    @pytest.mark.parametrize('count', [None, '3', True])
    def test_件数が取れなければ503(self, count, as_admin):
        """件数が null・文字列・真偽値なら 503 になること。"""
        with patch.object(members, 'admin_supabase', self._rdb(count=count)):
            assert _client().get('/api/admin/members/deletions').status_code == 503

    def test_再試行は未試行から古い順に50件を選び結果ごとに数える(self, as_admin):
        """対象は last_attempt_at の NULL を先・次に requested_at の古い順で 50 件まで。1 件ずつ delete_auth_user_safely に渡し、
        done・pending・skipped_admin を数え、形の違う ID は渡さず failed に数え、残りの件数を返すこと。"""
        uid3 = 'cccccccc-0000-4000-8000-00000000000c'
        rdb = self._rdb(targets=[{'user_id': UID_A}, {'user_id': UID_B}, {'user_id': 'not-a-uuid'}, {'user_id': None},
                                 {'user_id': uid3}], count=2)
        outcomes = {UID_A: members.DELETION_DONE, UID_B: members.DELETION_PENDING, uid3: members.DELETION_SKIPPED_ADMIN}
        fake = MagicMock(side_effect=lambda uid: outcomes[uid])
        with patch.object(members, 'admin_supabase', rdb), patch.object(members, 'delete_auth_user_safely', fake):
            resp = _client().post('/api/admin/members/deletions/retry')
        assert resp.status_code == 200
        assert resp.json() == {'processed': 5, 'done': 1, 'failed': 3, 'skipped': 1, 'remaining': 2}
        assert [c.args[0] for c in fake.call_args_list] == [UID_A, UID_B, uid3]
        first_order = rdb.sel.order
        assert first_order.call_args == (('last_attempt_at',), {'nullsfirst': True})
        assert first_order.return_value.order.call_args == (('requested_at',), {})
        assert first_order.return_value.order.return_value.limit.call_args.args == (50,)

    def test_再試行の残り件数が数えられなければnull(self, as_admin):
        """再試行のあとに残りの件数が数えられなければ remaining は null で、200 のままであること。"""
        rdb = self._rdb(targets=[], count=None)
        with patch.object(members, 'admin_supabase', rdb):
            resp = _client().post('/api/admin/members/deletions/retry')
        assert resp.status_code == 200
        assert resp.json() == {'processed': 0, 'done': 0, 'failed': 0, 'skipped': 0, 'remaining': None}

    def test_再試行の対象が読めなければ503で何も消さない(self, as_admin):
        """対象の読み込みが例外なら 503 で、delete_auth_user_safely を呼ばないこと。"""
        rdb = self._rdb()
        rdb.sel.order.return_value.order.return_value.limit.return_value.execute.side_effect = Exception('db down')
        fake = MagicMock()
        with patch.object(members, 'admin_supabase', rdb), patch.object(members, 'delete_auth_user_safely', fake):
            assert _client().post('/api/admin/members/deletions/retry').status_code == 503
        fake.assert_not_called()

    def test_再試行は本物の安全確認を通して管理者を消さない(self, as_admin):
        """再試行の対象が管理者（is_admin_user が True）なら、本物の delete_auth_user_safely で消さずに skipped に数えること。"""
        rdb = self._rdb(targets=[{'user_id': UID_A}], count=1)
        rdb.auth.admin.get_user_by_id.return_value.user = {'id': UID_A, 'email': 'a@example.com'}
        with patch.object(members, 'admin_supabase', rdb), member_auth(auth_sb(), auth_db(is_admin=True)):
            resp = _client().post('/api/admin/members/deletions/retry')
        assert resp.json()['skipped'] == 1 and resp.json()['done'] == 0
        rdb.auth.admin.delete_user.assert_not_called()
