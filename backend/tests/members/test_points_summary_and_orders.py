"""マイページの注文履歴のポイント項目と、管理画面のポイント概要 API のテスト（backend/app/routes/members.py）。

確かめること:
- GET /api/members/me/orders・/{id}: points_used・points_awarded が応答に入る。本人の ID で絞る・他人の注文は 404
- GET /api/admin/points/summary: 期限・負の残高・取り消しを引く・042 の表が無いとき・ページ送り・個人情報が出ない
- 認可（ヘッダーなし 401・会員 403）・DB の障害 503・回数制限 429

DB はすべてモック。本番には接続しない。
"""
from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from app.auth import require_admin, require_confirmed_member
from app.main import app
from app.rate_limit import admin_points_summary_limiter
from app.routes import members
from tests.members._fakes import UID_A, UID_B, auth_db, auth_sb, member_auth

# 変数の内容: ADMIN_ID: テストの管理者の ID。ORDER_ID: 注文の ID（UUID の形）。
ADMIN_ID = 'cccccccc-0000-4000-8000-00000000000c'
ORDER_ID = '11111111-0000-4000-8000-000000000001'
_BEARER = {'Authorization': 'Bearer member-token'}


@pytest.fixture(autouse=True)
def _clean():
    """依存関数の上書きと回数制限の記録をテストの前後で消す。"""
    app.dependency_overrides.clear()
    admin_points_summary_limiter.reset()
    yield
    app.dependency_overrides.clear()
    admin_points_summary_limiter.reset()


def _iso(delta: timedelta) -> str:
    """今から delta 後の日時を ISO 文字列にする。"""
    return (datetime.now(timezone.utc) + delta).isoformat()


class _Query:
    """PostgREST の検索の連鎖（select・gt・lt・is_・order・range・limit）を真似る簡易モック。"""

    def __init__(self, rows, count=None, exc=None):
        """rows: 返す全行。count: count='exact' の値。exc: execute で投げる例外。"""
        self.rows, self.count, self.exc, self.window = rows, count, exc, None

    def select(self, *a, **k):
        return self

    def gt(self, *a):
        return self

    def lt(self, *a):
        return self

    def is_(self, *a):
        return self

    def order(self, *a, **k):
        return self

    def limit(self, *a):
        return self

    def range(self, start, end):
        """ページ送りの範囲を覚える（start から end まで）。"""
        self.window = (start, end)
        return self

    def execute(self):
        """範囲があればその分だけ、無ければ空の行と count を返す。"""
        if self.exc is not None:
            raise self.exc
        rows = self.rows if self.window is None else self.rows[self.window[0]:self.window[1] + 1]
        return MagicMock(data=rows, count=self.count)


class _Db:
    """表の名前ごとに _Query を返す DB モック。"""

    def __init__(self, accounts=(), negative=0, venue=(), venue_exc=None, accounts_exc=None):
        self.accounts = accounts
        self.negative = negative
        self.venue = venue
        self.venue_exc = venue_exc
        self.accounts_exc = accounts_exc
        self.calls = []

    def table(self, name):
        """point_accounts は件数取得（lt の後の limit）と行の読み込みで同じ _Query を返す。"""
        self.calls.append(name)
        if name == 'point_accounts':
            return _AccountsTable(self)
        return _Query(list(self.venue), exc=self.venue_exc)


class _AccountsTable(_Query):
    """point_accounts 用。lt（マイナス）で呼ばれたときは count を返す。"""

    def __init__(self, db):
        super().__init__(list(db.accounts), exc=db.accounts_exc)
        self.db = db

    def lt(self, *a):
        self.count = self.db.negative
        self.rows = []
        return self


def _admin_get(db, headers=None, override=True):
    """管理者として概要を GET する。"""
    if override:
        app.dependency_overrides[require_admin] = lambda: {'id': ADMIN_ID, 'email': 'a@example.com', 'email_confirmed': True}
    with patch.object(members, 'admin_supabase', db):
        return TestClient(app, raise_server_exceptions=False).get('/api/admin/points/summary', headers=headers or {})


def _acct(i, balance, expires):
    """point_accounts の 1 行（member_id は返さないことを確かめるためのダミー）。"""
    return {'member_id': f'secret-member-{i}', 'balance': balance, 'expires_at': expires}


class TestSummary:
    """GET /api/admin/points/summary。"""

    def test_残高と期限と負の残高とマイナスを集計する(self):
        """期限切れは数えず、30 日以内を expiring に入れ、負の人数と会場付与（取り消し除く）を返すこと。"""
        db = _Db(
            accounts=[_acct(1, 100, _iso(timedelta(days=10))), _acct(2, 50, _iso(timedelta(days=200))),
                      _acct(3, 70, _iso(timedelta(days=-1))), _acct(4, 30, _iso(timedelta(days=29)))],
            negative=2,
            venue=[{'id': 'a', 'points': 30, 'amount_yen': 3000, 'used_points': 0},
                   {'id': 'b', 'points': 7, 'amount_yen': 1000, 'used_points': 300}])
        resp = _admin_get(db)
        assert resp.status_code == 200
        assert resp.json() == {
            'members_with_balance': 3, 'total_balance': 180,
            'expiring_30d': {'members': 2, 'points': 130},
            'venue_total_granted': 37, 'venue_total_amount_yen': 4000, 'venue_total_used': 300, 'negative_members': 2,
        }

    def test_個人情報を返さない(self):
        """会員 ID などの列が応答に出ないこと。"""
        db = _Db(accounts=[_acct(1, 100, _iso(timedelta(days=10)))])
        resp = _admin_get(db)
        assert 'secret-member' not in resp.text and 'member_id' not in resp.text

    def test_取り消しを除く条件で読む(self):
        """会場付与は revoked_at が NULL のものだけを読む（is_ の条件が付く）こと。"""
        calls = []
        orig = _Query.is_

        def spy(self, *a):
            calls.append(a)
            return orig(self, *a)

        with patch.object(_Query, 'is_', spy):
            _admin_get(_Db())
        assert calls == [('revoked_at', 'null')]

    def test_042の表が無ければ会場付与は0(self):
        """venue_point_grants が無い（42P01・PGRST205）とき、会場付与を 0 にして 200 を返すこと。"""
        for code in ('42P01', 'PGRST205'):
            err = Exception({'code': code, 'message': 'relation does not exist'})
            resp = _admin_get(_Db(venue_exc=err))
            assert resp.status_code == 200, code
            assert resp.json()['venue_total_granted'] == 0 and resp.json()['venue_total_amount_yen'] == 0
            assert resp.json()['venue_total_used'] == 0

    def test_ページ送りで全件を集める(self):
        """1000 件を超える口座も、複数ページに分けて全部数えること。"""
        db = _Db(accounts=[_acct(i, 1, _iso(timedelta(days=100))) for i in range(2500)])
        body = _admin_get(db).json()
        assert body['members_with_balance'] == 2500 and body['total_balance'] == 2500

    def test_口座の障害は503(self):
        """point_accounts の読み込みで障害なら 503 になり、code は概要用の summary_unavailable（member_unavailable ではない）。"""
        resp = _admin_get(_Db(accounts_exc=RuntimeError('boom')))
        assert resp.status_code == 503 and resp.json()['detail']['code'] == 'summary_unavailable'
        assert 'boom' not in resp.text

    def test_表が無い以外の会場付与の障害は503(self):
        """042 の表の障害が「表が無い」以外なら、隠さず 503（code=summary_unavailable）にすること。"""
        resp = _admin_get(_Db(venue_exc=RuntimeError('boom')))
        assert resp.status_code == 503 and resp.json()['detail']['code'] == 'summary_unavailable'

    def test_ヘッダーなしは401会員は403(self):
        """管理者以外は 401・403 で、DB を読まないこと。"""
        db = _Db()
        assert _admin_get(db, override=False).status_code == 401
        with member_auth(auth_sb(), auth_db(member_rows=[])):
            assert _admin_get(db, headers=_BEARER, override=False).status_code == 403
        assert db.calls == []

    def test_回数制限(self):
        """1 分 12 回を超えると 429 になること。"""
        db = _Db()
        codes = [_admin_get(db).status_code for _ in range(13)]
        assert codes[:12] == [200] * 12 and codes[12] == 429


def _orders_db(rows):
    """注文の一覧・詳細の DB モック。"""
    db = MagicMock()
    sel = db.table.return_value.select.return_value
    sel.eq.return_value.order.return_value.range.return_value.execute.return_value = MagicMock(data=rows, count=len(rows))
    sel.eq.return_value.eq.return_value.limit.return_value.execute.return_value.data = rows
    return db


def _member_get(db, path):
    """会員として GET する。"""
    app.dependency_overrides[require_confirmed_member] = lambda: {'id': UID_A, 'email': 'a@example.com', 'email_confirmed': True}
    with patch.object(members, 'admin_supabase', db):
        return TestClient(app, raise_server_exceptions=False).get(path)


class TestOrderPoints:
    """注文の履歴・詳細のポイント項目。"""

    def test_一覧と詳細にポイントが入る(self):
        """points_used・points_awarded が一覧・詳細の両方に入り、select の列にも含まれること。"""
        row = {'id': ORDER_ID, 'points_used': 200, 'points_awarded': 15, 'order_items': []}
        db = _orders_db([row])
        lst = _member_get(db, '/api/members/me/orders').json()['items'][0]
        assert lst['points_used'] == 200 and lst['points_awarded'] == 15
        assert 'points_used' in db.table.return_value.select.call_args.args[0]
        db = _orders_db([row])
        det = _member_get(db, f'/api/members/me/orders/{ORDER_ID}').json()
        assert det['points_used'] == 200 and det['points_awarded'] == 15
        assert 'points_awarded' in db.table.return_value.select.call_args.args[0]

    def test_他人の注文は404のまま(self):
        """member_id でも絞り、他人の注文（0 件）は 404 になること。"""
        db = _orders_db([])
        resp = _member_get(db, f'/api/members/me/orders/{ORDER_ID}')
        assert resp.status_code == 404
        assert db.table.return_value.select.return_value.eq.return_value.eq.call_args.args == ('member_id', UID_A)
