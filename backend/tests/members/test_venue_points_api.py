"""会場での QR 会員証によるポイントの付与の API のテスト（段階 2-3。backend/app/routes/venue_points.py）。

確かめること:
- 4 つの API とも管理者だけ（ヘッダーなし 401・会員 403）。DB 関数を呼ばない
- 確認（resolve）: 名前は頭 1 文字＋伏せ字（無ければ「お名前未登録」）、メール・ユーザー ID は返さない。
  対象が管理者（admin_users・許可リスト）・自分自身・スイッチ OFF なら付与できない印を返す
- 付与（grant）: 本文の形（整数だけ・知らない項目・UUID）、トークンの形、理由コードごとのステータス、
  管理者・許可リストの人への付与を DB を呼ぶ前に断ること、DB 関数へ渡す引数（ハッシュ・管理者の ID）、
  付与の前の確認でトークンがもう無い（token_invalid・member_unavailable）ときも DB 関数を呼んで冪等の判定を任せること
  （1 回目の付与でトークンが消えたあとの再送が duplicate になる）、0 ポイントになる金額を zero_points（400）で断ること
- 取り消し（revoke）・一覧（list）
- トークン・ハッシュ・メールがログ・422 の応答に出ないこと
- 回数制限（管理者ごと。確認は失敗も数える）

DB と Supabase Auth はすべてモック。本番には接続しない。
"""
import hashlib
import logging
import os
import uuid
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from app.auth import require_admin
from app.main import app
from app.routes import venue_points
from tests.members._fakes import UID_A, auth_db, auth_sb, member_auth

# 変数の内容: ADMIN_ID: テストの管理者のユーザー ID。TOKEN: 会員証のトークン（43 文字の base64url）と、その SHA-256。
ADMIN_ID = 'cccccccc-0000-4000-8000-00000000000c'
TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_abcde'
TOKEN_HASH = hashlib.sha256(TOKEN.encode('ascii')).hexdigest()
# 変数の内容: MEMBER_EMAIL: 対象の会員のメール（応答・ログに出ないことを確かめる）。GRANT_ID: 付与の ID。
MEMBER_EMAIL = 'venue-member@example.com'
GRANT_ID = '99999999-0000-4000-8000-000000000009'
# 変数の内容: _SETTLE_EXTRA: point_venue_settle の成功の戻り値に必ず入る、金額と使用の項目（043）。
_SETTLE_EXTRA = {'amount_yen': 5000, 'used_points': 0}
# 変数の内容: _BEARER: 会員のトークンを付けたヘッダー（値はダミー）。
_BEARER = {'Authorization': 'Bearer member-token'}


@pytest.fixture(autouse=True)
def _clear_overrides():
    """依存関数の上書きをテストの前後で消す。"""
    app.dependency_overrides.clear()
    yield
    app.dependency_overrides.clear()


def _as_admin(user_id: str = ADMIN_ID) -> None:
    """管理者としてログインした状態にする。"""
    app.dependency_overrides[require_admin] = lambda: {'id': user_id, 'email': 'admin@example.com', 'email_confirmed': True}


def _resolved(**over) -> dict:
    """point_venue_resolve の「見つかった」の戻り値を作る。"""
    data = {
        'found': True, 'user_id': UID_A, 'name_initial': '山', 'email': MEMBER_EMAIL, 'email_confirmed': True,
        'balance': 1200, 'ttl_seconds': 240, 'enabled': True, 'rate_bp': 100, 'use_points': 0,
        'recent': [{'created_at': '2026-12-23T01:00:00+00:00', 'amount_yen': 3000, 'used_points': 0, 'points': 30,
                    'revoked': False}],
    }
    data.update(over)
    return data


def _db(resolve=None, grant=None, revoke=None, exc: dict | None = None) -> MagicMock:
    """venue_points の DB モックを作る（DB 関数の名前ごとに戻り値・例外を決める）。

    Args:
        resolve: point_venue_resolve の戻り値（None なら _resolved()）
        grant: point_venue_settle の戻り値
        revoke: point_venue_revoke の戻り値
        exc: {関数名: 例外} 呼んだときに投げる例外

    Returns:
        モック（db.rpc.call_args_list で呼び出しを確かめられる）
    """
    db = MagicMock()
    values = {'point_venue_resolve': resolve if resolve is not None else _resolved(),
              'point_venue_settle': grant, 'point_venue_revoke': revoke}

    def rpc(name, _params):
        """DB 関数の呼び出しのモック。"""
        call = MagicMock()
        if exc and name in exc:
            call.execute.side_effect = exc[name]
        else:
            call.execute.return_value.data = values.get(name)
        return call

    db.rpc.side_effect = rpc
    return db


def _admin_check_db(is_admin=False, exc: Exception | None = None) -> MagicMock:
    """app.auth.admin_supabase（対象が admin_users にいるかの is_admin_user）のモックを作る。"""
    db = MagicMock()
    if exc is not None:
        db.rpc.return_value.execute.side_effect = exc
    else:
        db.rpc.return_value.execute.return_value.data = is_admin
    return db


def _call(db, method: str, path: str, *, json=None, admin_db=None, allowed: str = '', headers=None, params=None):
    """DB・管理者判定のモックと許可リストを差し替えて、API を呼ぶ。"""
    with patch.object(venue_points, 'admin_supabase', db), \
            patch('app.auth.admin_supabase', admin_db if admin_db is not None else _admin_check_db()), \
            patch.dict(os.environ, {'ADMIN_ALLOWED_EMAILS': allowed}):
        client = TestClient(app, raise_server_exceptions=False)
        if method == 'get':
            return client.get(path, headers=headers or {}, params=params)
        return client.post(path, json=json, headers=headers or {})


def _grant_body(**over) -> dict:
    """付与の本文を作る。"""
    body = {'token': TOKEN, 'amount_yen': 5000, 'expected_points': 50, 'operation_id': str(uuid.UUID(int=7))}
    body.update(over)
    return body


def _rpc_names(db) -> list[str]:
    """呼ばれた DB 関数の名前の一覧。"""
    return [c.args[0] for c in db.rpc.call_args_list]


# ------------------------------------------------------------
# 認可
# ------------------------------------------------------------

class TestAuthorization:
    """4 つの API とも管理者だけ。"""

    @pytest.mark.parametrize('method,path,body', [
        ('post', '/api/admin/venue-points/resolve', {'token': TOKEN}),
        ('post', '/api/admin/venue-points/grant', _grant_body()),
        ('post', f'/api/admin/venue-points/{GRANT_ID}/revoke', {'reason': 'x'}),
        ('get', '/api/admin/venue-points', None),
    ])
    def test_ヘッダーなしは401で会員は403でDBを呼ばない(self, method, path, body):
        """ヘッダーが無ければ 401、会員のトークンなら 403。どちらも DB 関数を呼ばないこと。"""
        db = _db()
        assert _call(db, method, path, json=body).status_code == 401
        with member_auth(auth_sb(), auth_db(member_rows=[])):
            with patch.object(venue_points, 'admin_supabase', db):
                client = TestClient(app, raise_server_exceptions=False)
                resp = client.get(path, headers=_BEARER) if method == 'get' else client.post(path, json=body, headers=_BEARER)
        assert resp.status_code == 403
        db.rpc.assert_not_called()
        db.table.assert_not_called()

    def test_管理者のIDが取れなければ503(self):
        """require_admin の結果の ID が UUID でなければ（だれが操作したか記録できない）503。"""
        _as_admin('not-a-uuid')
        db = _db()
        assert _call(db, 'post', '/api/admin/venue-points/grant', json=_grant_body()).status_code == 503
        db.rpc.assert_not_called()


# ------------------------------------------------------------
# 確認
# ------------------------------------------------------------

class TestResolve:
    """POST /api/admin/venue-points/resolve。"""

    def test_確認用の項目だけを返しメールとユーザーIDは返さない(self):
        """名前の頭 1 文字＋伏せ字・残高・残り秒数・率・直近の付与を返し、メール・ユーザー ID は応答に入れないこと。"""
        _as_admin()
        db = _db()
        resp = _call(db, 'post', '/api/admin/venue-points/resolve', json={'token': TOKEN})
        assert resp.status_code == 200
        body = resp.json()
        assert body == {
            'display_name': '山＊＊', 'balance': 1200, 'ttl_seconds': 240, 'enabled': True, 'rate_bp': 100, 'use_points': 0,
            'max_amount_yen': 100000, 'min_amount_yen': 100, 'grantable': True, 'blocked_reason': None, 'blocked_message': None,
            'recent': [{'created_at': '2026-12-23T01:00:00+00:00', 'amount_yen': 3000, 'used_points': 0, 'points': 30,
                        'revoked': False}],
        }
        assert MEMBER_EMAIL not in resp.text and UID_A not in resp.text
        # DB 関数にはトークンではなく、サーバーで計算した SHA-256 を渡す
        db.rpc.assert_called_once_with('point_venue_resolve', {'p_token_hash': TOKEN_HASH})

    def test_名前が無ければお名前未登録(self):
        """name_initial が null なら「お名前未登録」。"""
        _as_admin()
        resp = _call(_db(resolve=_resolved(name_initial=None)), 'post', '/api/admin/venue-points/resolve', json={'token': TOKEN})
        assert resp.json()['display_name'] == 'お名前未登録'

    @pytest.mark.parametrize('kwargs,reason', [
        ({'admin_db': _admin_check_db(True)}, 'target_admin'),
        ({'allowed': MEMBER_EMAIL}, 'target_admin'),
    ])
    def test_対象が管理者なら付与できない印を返す(self, kwargs, reason):
        """対象が admin_users にいる、またはメールが許可リストにあれば、grantable=false・blocked_reason=target_admin。"""
        _as_admin()
        resp = _call(_db(), 'post', '/api/admin/venue-points/resolve', json={'token': TOKEN}, **kwargs)
        assert resp.status_code == 200
        assert resp.json()['grantable'] is False and resp.json()['blocked_reason'] == reason

    def test_自分自身とスイッチOFFも付与できない印を返す(self):
        """読み取ったのが自分の会員証なら self_grant、スイッチ OFF なら points_disabled。"""
        _as_admin(UID_A)
        resp = _call(_db(), 'post', '/api/admin/venue-points/resolve', json={'token': TOKEN})
        assert resp.json()['blocked_reason'] == 'self_grant'
        _as_admin()
        resp = _call(_db(resolve=_resolved(enabled=False)), 'post', '/api/admin/venue-points/resolve', json={'token': TOKEN})
        assert resp.json()['blocked_reason'] == 'points_disabled' and resp.json()['grantable'] is False

    def test_管理者かどうかを確かめられなければ503(self):
        """is_admin_user の障害なら、管理者ではないとせず 503。"""
        _as_admin()
        resp = _call(_db(), 'post', '/api/admin/venue-points/resolve', json={'token': TOKEN},
                     admin_db=_admin_check_db(exc=RuntimeError('db')))
        assert resp.status_code == 503

    @pytest.mark.parametrize('rate_bp,min_amount', [(100, 100), (150, 67), (1000, 10), (1, 10000), (3, 3334)])
    def test_ポイントが付く最小の金額を返す(self, rate_bp, min_amount):
        """min_amount_yen は ceil(10000 / rate_bp)（その金額で 1 ポイント以上、1 円少ないと 0 ポイント）。"""
        _as_admin()
        resp = _call(_db(resolve=_resolved(rate_bp=rate_bp)), 'post', '/api/admin/venue-points/resolve', json={'token': TOKEN})
        assert resp.status_code == 200 and resp.json()['min_amount_yen'] == min_amount
        assert min_amount * rate_bp // 10000 >= 1 and (min_amount - 1) * rate_bp // 10000 == 0
        assert resp.json()['grantable'] is True

    def test_率が0なら最小の金額はnullで付与できない印を返す(self):
        """rate_bp が 0 なら、どの金額でも 0 ポイントなので min_amount_yen=null・blocked_reason=zero_points。"""
        _as_admin()
        resp = _call(_db(resolve=_resolved(rate_bp=0)), 'post', '/api/admin/venue-points/resolve', json={'token': TOKEN})
        body = resp.json()
        assert resp.status_code == 200 and body['min_amount_yen'] is None
        assert body['grantable'] is False and body['blocked_reason'] == 'zero_points' and body['blocked_message']

    @pytest.mark.parametrize('data,status,code', [
        ({'found': False, 'reason': 'token_invalid'}, 409, 'token_invalid'),
        ({'found': False, 'reason': 'member_unavailable'}, 404, 'member_unavailable'),
    ])
    def test_見つからないときの理由(self, data, status, code):
        """トークンが無い・期限切れは 409 token_invalid、退会済みは 404 member_unavailable。"""
        _as_admin()
        resp = _call(_db(resolve=data), 'post', '/api/admin/venue-points/resolve', json={'token': TOKEN})
        assert resp.status_code == status and resp.json()['detail']['code'] == code

    @pytest.mark.parametrize('data', [
        {'found': False, 'reason': 'odd'}, 'oops', {'found': 'yes'},
        _resolved(user_id='abc'), _resolved(balance='1'), _resolved(email_confirmed=None), _resolved(recent=None),
        _resolved(recent=[{'created_at': 'x', 'amount_yen': 1, 'points': 0, 'revoked': False}]), _resolved(rate_bp=5000),
    ])
    def test_想定外の応答は503(self, data):
        """知らない理由・形の違う応答・値の型が違う応答は 503（管理者ではない・0 と取り違えない）。"""
        _as_admin()
        resp = _call(_db(resolve=data), 'post', '/api/admin/venue-points/resolve', json={'token': TOKEN})
        assert resp.status_code == 503 and resp.json()['detail']['code'] == 'venue_unavailable'

    @pytest.mark.parametrize('token', ['short', TOKEN + 'x', TOKEN[:-1] + '+', 'https://example.com/' + 'a' * 23])
    def test_トークンの形が違えば400でDBを呼ばない(self, token):
        """43 文字の base64url でなければ 400 token_malformed。トークンは応答に出さない。"""
        _as_admin()
        db = _db()
        resp = _call(db, 'post', '/api/admin/venue-points/resolve', json={'token': token})
        assert resp.status_code == 400 and resp.json()['detail']['code'] == 'token_malformed'
        assert token not in resp.text
        db.rpc.assert_not_called()

    def test_失敗も回数に数え管理者ごとに1分30回まで(self):
        """形の違うトークンの失敗も数え、31 回目は 429。別の管理者は別に数える。"""
        _as_admin()
        db = _db()
        for _ in range(30):
            assert _call(db, 'post', '/api/admin/venue-points/resolve', json={'token': 'bad'}).status_code == 400
        assert _call(db, 'post', '/api/admin/venue-points/resolve', json={'token': TOKEN}).status_code == 429
        _as_admin('dddddddd-0000-4000-8000-00000000000d')
        assert _call(db, 'post', '/api/admin/venue-points/resolve', json={'token': TOKEN}).status_code == 200


# ------------------------------------------------------------
# 付与
# ------------------------------------------------------------

class TestGrant:
    """POST /api/admin/venue-points/grant。"""

    def test_付与してDB関数にハッシュと管理者のIDを渡す(self):
        """成功なら結果・ポイント・残高・ID・表示名を返し、DB 関数にはハッシュ・金額・期待値・操作 ID・管理者の ID を渡す。"""
        _as_admin()
        db = _db(grant={'ok': True, 'result': 'applied', 'points': 50, 'balance': 1250, 'grant_id': GRANT_ID, **_SETTLE_EXTRA})
        event = str(uuid.UUID(int=99))
        resp = _call(db, 'post', '/api/admin/venue-points/grant', json=_grant_body(event_id=event))
        assert resp.status_code == 200
        assert resp.json() == {'result': 'applied', 'amount_yen': 5000, 'used_points': 0, 'points': 50, 'balance': 1250,
                               'grant_id': GRANT_ID, 'display_name': '山＊＊'}
        assert _rpc_names(db) == ['point_venue_resolve', 'point_venue_settle']
        assert db.rpc.call_args_list[1].args[1] == {
            'p_token_hash': TOKEN_HASH, 'p_amount_yen': 5000, 'p_used_points': 0, 'p_expected_points': 50, 'p_event_id': event,
            'p_operation_id': str(uuid.UUID(int=7)), 'p_actor_id': ADMIN_ID,
        }
        assert MEMBER_EMAIL not in resp.text and UID_A not in resp.text

    def test_イベントなしと再送のduplicate(self):
        """event_id を省けば p_event_id は null。duplicate で会員が退会済みなら残高は null のまま返す。"""
        _as_admin()
        db = _db(grant={'ok': True, 'result': 'duplicate', 'points': 50, 'balance': None, 'grant_id': GRANT_ID, **_SETTLE_EXTRA})
        resp = _call(db, 'post', '/api/admin/venue-points/grant', json=_grant_body())
        assert resp.status_code == 200 and resp.json()['result'] == 'duplicate' and resp.json()['balance'] is None
        assert db.rpc.call_args_list[1].args[1]['p_event_id'] is None

    @pytest.mark.parametrize('kwargs,actor,code', [
        ({'admin_db': _admin_check_db(True)}, ADMIN_ID, 'target_admin'),
        ({'allowed': f'other@example.com, {MEMBER_EMAIL.upper()}'}, ADMIN_ID, 'target_admin'),
        ({}, UID_A, 'self_grant'),
    ])
    def test_管理者と許可リストの人と自分自身への付与はDB関数を呼ぶ前に断る(self, kwargs, actor, code):
        """対象が admin_users・許可リスト（大文字小文字は無視）・自分自身なら 409 で、point_venue_settle を呼ばないこと。"""
        _as_admin(actor)
        db = _db(grant={'ok': True, 'result': 'applied', 'points': 50, 'balance': 50, 'grant_id': GRANT_ID, **_SETTLE_EXTRA})
        resp = _call(db, 'post', '/api/admin/venue-points/grant', json=_grant_body(), **kwargs)
        assert resp.status_code == 409 and resp.json()['detail']['code'] == code
        assert 'point_venue_settle' not in _rpc_names(db)

    def test_許可リストでもメール未確認の人は会員として扱う(self):
        """許可リストにあってもメール未確認なら管理者とはみなさない（require_admin と同じ条件）。"""
        _as_admin()
        db = _db(resolve=_resolved(email_confirmed=False),
                 grant={'ok': True, 'result': 'applied', 'points': 50, 'balance': 50, 'grant_id': GRANT_ID, **_SETTLE_EXTRA})
        resp = _call(db, 'post', '/api/admin/venue-points/grant', json=_grant_body(), allowed=MEMBER_EMAIL)
        assert resp.status_code == 200

    @pytest.mark.parametrize('reason,status', [
        ('invalid_input', 400), ('over_limit', 400), ('zero_points', 400),
        ('event_not_found', 404), ('member_unavailable', 404),
        ('token_invalid', 409), ('token_used', 409), ('points_disabled', 409), ('self_grant', 409),
        ('target_admin', 409), ('daily_limit', 409), ('rate_changed', 409), ('operation_conflict', 409),
    ])
    def test_拒否の理由ごとのステータス(self, reason, status):
        """DB 関数の拒否の理由ごとに、決めたステータスと detail.code（理由）・日本語の文言を返すこと。"""
        _as_admin()
        resp = _call(_db(grant={'ok': False, 'reason': reason}), 'post', '/api/admin/venue-points/grant', json=_grant_body())
        assert resp.status_code == status
        assert resp.json()['detail']['code'] == reason and resp.json()['detail']['message']

    def test_確認との時間差で期限が切れていればDBの判定でtoken_invalid(self):
        """付与の前の確認でトークンがもう無くても断らずに point_venue_settle を呼び、DB が token_invalid なら 409。"""
        _as_admin()
        db = _db(resolve={'found': False, 'reason': 'token_invalid'}, grant={'ok': False, 'reason': 'token_invalid'})
        resp = _call(db, 'post', '/api/admin/venue-points/grant', json=_grant_body())
        assert resp.status_code == 409 and resp.json()['detail']['code'] == 'token_invalid'
        assert _rpc_names(db) == ['point_venue_resolve', 'point_venue_settle']

    @pytest.mark.parametrize('missing', ['token_invalid', 'member_unavailable'])
    def test_付与のあとトークンが消えた状態の再送はduplicate(self, missing):
        """1 回目の付与でトークンが消えた（確認が token_invalid）・会員が退会した（member_unavailable）あとに
        同じ operation_id で再送すると、DB の冪等の確認に届いて 200 duplicate になること（409 で「QR を読み直す」にしない）。
        対象の確認（管理者かどうか）は飛ばすので、is_admin_user の障害があっても 503 にならない。"""
        _as_admin()
        balance = None if missing == 'member_unavailable' else 1250
        db = _db(resolve={'found': False, 'reason': missing},
                 grant={'ok': True, 'result': 'duplicate', 'points': 50, 'balance': balance, 'grant_id': GRANT_ID, **_SETTLE_EXTRA,
                        'name_initial': None if missing == 'member_unavailable' else '山'})
        resp = _call(db, 'post', '/api/admin/venue-points/grant', json=_grant_body(),
                     admin_db=_admin_check_db(exc=RuntimeError('db')))
        assert resp.status_code == 200
        expected_name = '退会済みの会員' if missing == 'member_unavailable' else '山＊＊'
        assert resp.json() == {'result': 'duplicate', 'amount_yen': 5000, 'used_points': 0, 'points': 50, 'balance': balance,
                               'grant_id': GRANT_ID, 'display_name': expected_name}
        assert _rpc_names(db) == ['point_venue_resolve', 'point_venue_settle']
        assert db.rpc.call_args_list[1].args[1]['p_operation_id'] == str(uuid.UUID(int=7))

    def test_トークンが消えた状態で別のoperation_idならtoken_invalid(self):
        """トークンが消えたあと、別の operation_id（新しい操作）で送ると、DB が token_invalid を返して 409。"""
        _as_admin()
        db = _db(resolve={'found': False, 'reason': 'token_invalid'}, grant={'ok': False, 'reason': 'token_invalid'})
        resp = _call(db, 'post', '/api/admin/venue-points/grant', json=_grant_body(operation_id=str(uuid.UUID(int=8))))
        assert resp.status_code == 409 and resp.json()['detail']['code'] == 'token_invalid'

    def test_確認を飛ばしたときのDB障害と想定外の応答は503(self):
        """確認が token_invalid でも、point_venue_settle の障害・想定外の戻り値は 503（確認の障害の扱いは変えない）。"""
        _as_admin()
        missing = {'found': False, 'reason': 'token_invalid'}
        assert _call(_db(resolve=missing, exc={'point_venue_settle': RuntimeError('db')}), 'post',
                     '/api/admin/venue-points/grant', json=_grant_body()).status_code == 503
        assert _call(_db(resolve=missing, grant=None), 'post', '/api/admin/venue-points/grant',
                     json=_grant_body()).status_code == 503
        # 確認そのものの障害は今までどおり 503 で、付与の関数を呼ばない
        db = _db(exc={'point_venue_resolve': RuntimeError('db')})
        assert _call(db, 'post', '/api/admin/venue-points/grant', json=_grant_body()).status_code == 503
        assert _rpc_names(db) == ['point_venue_resolve']

    def test_同時の2本は2本目がトークンの消えたあとでもduplicate(self):
        """同じ要求が 2 本届き、1 本目の付与でトークンが消えたあとに 2 本目の確認が走っても、2 本目は duplicate。
        （直列にして確かめる: 1 本目は確認が成功→applied、2 本目は確認が token_invalid→DB が duplicate）"""
        _as_admin()
        first = _db(grant={'ok': True, 'result': 'applied', 'points': 50, 'balance': 1250, 'grant_id': GRANT_ID, **_SETTLE_EXTRA})
        second = _db(resolve={'found': False, 'reason': 'token_invalid'},
                     grant={'ok': True, 'result': 'duplicate', 'points': 50, 'balance': 1250, 'grant_id': GRANT_ID, **_SETTLE_EXTRA,
                            'name_initial': '山'})
        r1 = _call(first, 'post', '/api/admin/venue-points/grant', json=_grant_body())
        r2 = _call(second, 'post', '/api/admin/venue-points/grant', json=_grant_body())
        assert (r1.status_code, r1.json()['result']) == (200, 'applied')
        assert (r2.status_code, r2.json()['result']) == (200, 'duplicate')
        assert r1.json()['grant_id'] == r2.json()['grant_id']

    def test_トークンが生きていれば管理者への付与は今までどおりDBを呼ぶ前に断る(self):
        """確認が成功したとき（トークンが生きている）は、許可リストの管理者を point_venue_settle の前に断る。"""
        _as_admin()
        db = _db(grant={'ok': True, 'result': 'duplicate', 'points': 50, 'balance': 50, 'grant_id': GRANT_ID, **_SETTLE_EXTRA})
        resp = _call(db, 'post', '/api/admin/venue-points/grant', json=_grant_body(), allowed=MEMBER_EMAIL)
        assert resp.status_code == 409 and resp.json()['detail']['code'] == 'target_admin'
        assert _rpc_names(db) == ['point_venue_resolve']

    @pytest.mark.parametrize('amount,rate_bp', [(99, 100), (1, 100), (66, 150), (9, 1000), (100000, 0)])
    def test_0ポイントになる金額はDBを呼ぶ前に400のzero_points(self, amount, rate_bp):
        """金額 × 率が 10000 未満（付与が 0 ポイント）なら 400 zero_points で、point_venue_settle を呼ばない。"""
        _as_admin()
        db = _db(resolve=_resolved(rate_bp=rate_bp),
                 grant={'ok': True, 'result': 'applied', 'points': 0, 'balance': 0, 'grant_id': GRANT_ID, **_SETTLE_EXTRA})
        resp = _call(db, 'post', '/api/admin/venue-points/grant', json=_grant_body(amount_yen=amount, expected_points=0))
        assert resp.status_code == 400 and resp.json()['detail']['code'] == 'zero_points'
        assert resp.json()['detail']['message']
        assert _rpc_names(db) == ['point_venue_resolve']

    def test_ちょうど1ポイントになる金額は通りスイッチOFFの判定はDBに任せる(self):
        """100 円・1% はちょうど 1 ポイントで付与の関数を呼ぶ。スイッチ OFF なら 0 ポイントでも DB の points_disabled。"""
        _as_admin()
        db = _db(grant={'ok': True, 'result': 'applied', 'points': 1, 'balance': 1201, 'grant_id': GRANT_ID, **_SETTLE_EXTRA})
        resp = _call(db, 'post', '/api/admin/venue-points/grant', json=_grant_body(amount_yen=100, expected_points=1))
        assert resp.status_code == 200 and resp.json()['points'] == 1
        db = _db(resolve=_resolved(enabled=False), grant={'ok': False, 'reason': 'points_disabled'})
        resp = _call(db, 'post', '/api/admin/venue-points/grant', json=_grant_body(amount_yen=50, expected_points=0))
        assert resp.status_code == 409 and resp.json()['detail']['code'] == 'points_disabled'

    @pytest.mark.parametrize('over', [
        {'amount_yen': True}, {'amount_yen': 1000.0}, {'amount_yen': 1.5}, {'amount_yen': '1000'},
        {'amount_yen': 0}, {'amount_yen': 100001}, {'expected_points': -1}, {'expected_points': '10'},
        {'operation_id': 'not-a-uuid'}, {'event_id': 'abc'}, {'actor_id': ADMIN_ID}, {'member_id': UID_A},
        {'token': 123},
    ])
    def test_形の違う本文は422でDBを呼ばない(self, over):
        """金額は整数だけ（true・小数・文字列は不可）・範囲外・負の期待値・UUID でない・知らない項目は 422。"""
        _as_admin()
        db = _db()
        resp = _call(db, 'post', '/api/admin/venue-points/grant', json=_grant_body(**over))
        assert resp.status_code == 422
        db.rpc.assert_not_called()

    def test_項目が足りない422の応答にトークンを入れない(self):
        """amount_yen が無い本文の 422 の応答に、トークンの値（本文の中身）が出ないこと。"""
        _as_admin()
        body = _grant_body()
        del body['amount_yen']
        resp = _call(_db(), 'post', '/api/admin/venue-points/grant', json=body)
        assert resp.status_code == 422
        assert TOKEN not in resp.text and 'input' not in resp.text

    @pytest.mark.parametrize('data', [
        None, {'ok': False, 'reason': 'new_reason'}, {'ok': True, 'result': 'applied'},
        {'ok': True, 'result': 'applied', 'points': 50, 'balance': None, 'grant_id': GRANT_ID, **_SETTLE_EXTRA},
        {'ok': True, 'result': 'applied', 'points': 50, 'balance': 50, 'grant_id': 'x'},
    ])
    def test_想定外の戻り値は503(self, data):
        """形の違う戻り値・知らない理由・applied で残高が無い・ID が UUID でないは 503。"""
        _as_admin()
        assert _call(_db(grant=data), 'post', '/api/admin/venue-points/grant', json=_grant_body()).status_code == 503

    def test_DB障害のログにトークンもハッシュもメールも出さない(self, caplog):
        """DB 関数の例外のログは型名とコードだけ。トークン・ハッシュ・メールは出さない。"""
        _as_admin()

        class FakeApiError(Exception):
            """PostgREST の例外の代わり（本文にトークンとメールを入れておく）。"""
            code = 'XX000'

        db = _db(exc={'point_venue_settle': FakeApiError(f'{TOKEN} {TOKEN_HASH} {MEMBER_EMAIL}')})
        with caplog.at_level(logging.DEBUG):
            resp = _call(db, 'post', '/api/admin/venue-points/grant', json=_grant_body())
        assert resp.status_code == 503
        assert 'FakeApiError' in caplog.text
        for secret in (TOKEN, TOKEN_HASH, MEMBER_EMAIL):
            assert secret not in caplog.text and secret not in resp.text

    def test_管理者ごとに1分10回まで(self):
        """11 回目は 429（拒否された回も数える）。"""
        _as_admin()
        db = _db(grant={'ok': False, 'reason': 'daily_limit'})
        for _ in range(10):
            assert _call(db, 'post', '/api/admin/venue-points/grant', json=_grant_body()).status_code == 409
        assert _call(db, 'post', '/api/admin/venue-points/grant', json=_grant_body()).status_code == 429


# ------------------------------------------------------------
# 取り消し
# ------------------------------------------------------------

class TestRevoke:
    """POST /api/admin/venue-points/{grant_id}/revoke。"""

    def test_取り消してDB関数に理由と管理者のIDを渡す(self):
        """成功なら結果・取り消したポイント・残高。理由は前後の空白を除いて渡す。"""
        _as_admin()
        db = _db(revoke={'ok': True, 'result': 'revoked', 'points_revoked': 50, 'points_refunded': 0, 'balance': -20})
        resp = _call(db, 'post', f'/api/admin/venue-points/{GRANT_ID}/revoke', json={'reason': '  金額の入力ミス '})
        assert resp.status_code == 200
        assert resp.json() == {'result': 'revoked', 'points_revoked': 50, 'points_refunded': 0, 'balance': -20}
        db.rpc.assert_called_once_with('point_venue_revoke', {'p_grant_id': GRANT_ID, 'p_reason': '金額の入力ミス',
                                                              'p_actor_id': ADMIN_ID})

    @pytest.mark.parametrize('reason,status', [
        ('invalid_input', 400), ('invalid_reason', 400), ('not_found', 404),
        ('revoke_expired', 409), ('member_unavailable', 409),
    ])
    def test_拒否の理由ごとのステータス(self, reason, status):
        """DB 関数の拒否の理由ごとに、決めたステータスと detail.code を返すこと。"""
        _as_admin()
        resp = _call(_db(revoke={'ok': False, 'reason': reason}), 'post',
                     f'/api/admin/venue-points/{GRANT_ID}/revoke', json={'reason': 'x'})
        assert resp.status_code == status and resp.json()['detail']['code'] == reason

    @pytest.mark.parametrize('body', [None, {}, {'reason': '   '}, {'reason': 'x' * 201}, {'reason': 1},
                                      {'reason': '秘密のメモ', 'actor_id': ADMIN_ID}, ['x']])
    def test_理由の形が違えば422でcodeとmessageの形(self, body):
        """理由が無い・空白だけ・長すぎる・文字列でない・知らない項目は 422 で、DB 関数を呼ばない。
        detail は {code: invalid_reason, message} で、入力の値（理由の文字列）を応答に入れない。"""
        _as_admin()
        db = _db()
        resp = _call(db, 'post', f'/api/admin/venue-points/{GRANT_ID}/revoke', json=body)
        assert resp.status_code == 422
        assert resp.json()['detail'] == {'code': 'invalid_reason', 'message': '理由を 1〜200 文字で入力してください。'}
        assert '秘密のメモ' not in resp.text and 'x' * 201 not in resp.text
        db.rpc.assert_not_called()

    def test_UUIDでないIDは404で同時の退会と重なれば409(self):
        """ID が UUID でなければ 404 not_found。DB 関数が 40001 で止まれば 409 retry。"""
        _as_admin()
        db = _db()
        resp = _call(db, 'post', '/api/admin/venue-points/abc/revoke', json={'reason': 'x'})
        assert resp.status_code == 404 and resp.json()['detail']['code'] == 'not_found'
        db.rpc.assert_not_called()

        class SerializationError(Exception):
            """PostgREST の例外の代わり（40001）。"""
            code = '40001'

        resp = _call(_db(exc={'point_venue_revoke': SerializationError()}), 'post',
                     f'/api/admin/venue-points/{GRANT_ID}/revoke', json={'reason': 'x'})
        assert resp.status_code == 409 and resp.json()['detail']['code'] == 'retry'

    @pytest.mark.parametrize('data', [None, {'ok': True, 'result': 'done'}, {'ok': True, 'result': 'revoked', 'points_revoked': -1, 'balance': 0}])
    def test_想定外の戻り値は503(self, data):
        """形の違う戻り値・知らない結果・負の取り消しポイントは 503。"""
        _as_admin()
        assert _call(_db(revoke=data), 'post', f'/api/admin/venue-points/{GRANT_ID}/revoke', json={'reason': 'x'}).status_code == 503


# ------------------------------------------------------------
# 一覧
# ------------------------------------------------------------

def _list_db(rows=None, exc=None) -> MagicMock:
    """一覧の DB モック（table('venue_point_grants').select().order().order().range().execute()）。"""
    db = MagicMock()
    query = db.table.return_value.select.return_value
    query.eq.return_value = query
    exe = query.order.return_value.order.return_value.range.return_value.execute
    if exc is not None:
        exe.side_effect = exc
    else:
        exe.return_value.data = rows if rows is not None else []
    return db


class TestList:
    """GET /api/admin/venue-points。"""

    def test_会員は伏せ字で取り消せるかと自分の付与かの印を付ける(self):
        """名前は頭 1 文字＋伏せ字・退会済みは「退会済みの会員」。会員の ID は返さない。"""
        from datetime import datetime, timedelta, timezone
        now = datetime.now(timezone.utc)
        rows = [
            {'id': GRANT_ID, 'member_id': UID_A, 'actor_id': ADMIN_ID, 'event_id': None, 'amount_yen': 5000, 'rate_bp': 100,
             'points': 50, 'created_at': now.isoformat(), 'revoked_at': None, 'revoked_by': None, 'revoke_reason': None,
             'members': {'name': '山田花子'}},
            {'id': str(uuid.UUID(int=2)), 'member_id': None, 'actor_id': 'eeeeeeee-0000-4000-8000-00000000000e', 'event_id': None,
             'amount_yen': 1000, 'rate_bp': 100, 'points': 10, 'created_at': (now - timedelta(hours=1)).isoformat(),
             'revoked_at': None, 'revoked_by': None, 'revoke_reason': None, 'members': None},
            {'id': str(uuid.UUID(int=3)), 'member_id': UID_A, 'actor_id': ADMIN_ID, 'event_id': None, 'amount_yen': 2000,
             'rate_bp': 100, 'points': 20, 'created_at': (now - timedelta(hours=25)).isoformat(), 'revoked_at': None,
             'revoked_by': None, 'revoke_reason': None, 'members': {'name': None}},
        ]
        _as_admin()
        resp = _call(_list_db(rows), 'get', '/api/admin/venue-points')
        assert resp.status_code == 200
        items = resp.json()['items']
        assert [i['display_name'] for i in items] == ['山＊＊', '退会済みの会員', 'お名前未登録']
        assert [i['revocable'] for i in items] == [True, False, False]
        assert [i['by_me'] for i in items] == [True, False, True]
        assert resp.json()['has_more'] is False and resp.json()['page'] == 1
        assert UID_A not in resp.text and '山田花子' not in resp.text

    def test_1件多く読んで次のページの有無を決めイベントで絞れる(self):
        """21 件返れば has_more=true で 20 件だけ返す。event_id は UUID でなければ 422。"""
        _as_admin()
        row = {'id': GRANT_ID, 'member_id': UID_A, 'actor_id': ADMIN_ID, 'event_id': None, 'amount_yen': 1, 'rate_bp': 100,
               'points': 0, 'created_at': '2026-12-23T00:00:00+00:00', 'revoked_at': None, 'revoked_by': None,
               'revoke_reason': None, 'members': {'name': '山'}}
        db = _list_db([row] * 21)
        resp = _call(db, 'get', '/api/admin/venue-points', params={'page': 2, 'event_id': str(uuid.UUID(int=5))})
        assert resp.status_code == 200 and len(resp.json()['items']) == 20 and resp.json()['has_more'] is True
        db.table.return_value.select.return_value.eq.assert_called_once_with('event_id', str(uuid.UUID(int=5)))
        db.table.return_value.select.return_value.order.return_value.order.return_value.range.assert_called_once_with(20, 40)
        assert _call(db, 'get', '/api/admin/venue-points', params={'event_id': 'abc'}).status_code == 422

    def test_DB障害は503(self):
        """一覧の読み込みの障害は 503。"""
        _as_admin()
        assert _call(_list_db(exc=RuntimeError('db')), 'get', '/api/admin/venue-points').status_code == 503


# ------------------------------------------------------------
# 会場での使用（043）
# ------------------------------------------------------------

def _settled(**over) -> dict:
    """point_venue_settle の成功の戻り値を作る（使用 300・金額 5000・付与 47）。"""
    data = {'ok': True, 'result': 'applied', 'amount_yen': 5000, 'used_points': 300, 'points': 47, 'balance': 947,
            'grant_id': GRANT_ID, 'name_initial': '山'}
    data.update(over)
    return data


class TestVenueUse:
    """使用つきの QR の確認・確定・取り消し・一覧（043）。"""

    def test_確認はトークンの使う量を返し最小の金額は使う量(self):
        """resolve の use_points はトークンの値。使用があれば min_amount_yen は use_points、直近の行に used_points が入る。"""
        _as_admin()
        recent = [{'created_at': '2026-12-23T01:00:00+00:00', 'amount_yen': 5000, 'used_points': 300, 'points': 47,
                   'revoked': False}]
        resp = _call(_db(resolve=_resolved(use_points=300, recent=recent)), 'post', '/api/admin/venue-points/resolve',
                     json={'token': TOKEN})
        body = resp.json()
        assert resp.status_code == 200 and body['use_points'] == 300 and body['min_amount_yen'] == 300
        assert body['grantable'] is True and body['recent'] == recent

    def test_使う量が残高より多ければ確定できない印(self):
        """use_points が今の残高より多ければ grantable=false・blocked_reason=insufficient_balance（最終の判定は DB）。"""
        _as_admin()
        resp = _call(_db(resolve=_resolved(use_points=1300, balance=1200)), 'post', '/api/admin/venue-points/resolve',
                     json={'token': TOKEN})
        assert resp.json()['grantable'] is False and resp.json()['blocked_reason'] == 'insufficient_balance'
        assert resp.json()['blocked_message']

    def test_率が0でも使う量があれば確定できる(self):
        """rate_bp 0 でも use_points > 0 なら zero_points にしない（使用だけ確定できる）。"""
        _as_admin()
        resp = _call(_db(resolve=_resolved(rate_bp=0, use_points=200)), 'post', '/api/admin/venue-points/resolve',
                     json={'token': TOKEN})
        assert resp.json()['grantable'] is True and resp.json()['min_amount_yen'] == 200

    @pytest.mark.parametrize('use', [None, 150, -100, '100'])
    def test_確認の使う量が想定外なら503(self, use):
        """resolve の use_points が無い・100 の倍数でない・負・文字列なら 503。"""
        _as_admin()
        data = _resolved()
        if use is None:
            del data['use_points']
        else:
            data['use_points'] = use
        resp = _call(_db(resolve=data), 'post', '/api/admin/venue-points/resolve', json={'token': TOKEN})
        assert resp.status_code == 503

    def test_使用つきで確定しDB関数に使う量を渡す(self):
        """used_points 300 を送ると p_used_points 300 で point_venue_settle を呼び、金額・使用・付与・残高を返す。"""
        _as_admin()
        db = _db(resolve=_resolved(use_points=300), grant=_settled())
        resp = _call(db, 'post', '/api/admin/venue-points/grant', json=_grant_body(used_points=300, expected_points=47))
        assert resp.status_code == 200
        assert resp.json() == {'result': 'applied', 'amount_yen': 5000, 'used_points': 300, 'points': 47, 'balance': 947,
                               'grant_id': GRANT_ID, 'display_name': '山＊＊'}
        params = db.rpc.call_args_list[1].args[1]
        assert params['p_used_points'] == 300 and params['p_expected_points'] == 47

    def test_使う量を省けば0を渡す(self):
        """used_points を省けば p_used_points は 0（付与だけ。042 と同じ動き）。"""
        _as_admin()
        db = _db(grant=_settled(used_points=0, points=50))
        assert _call(db, 'post', '/api/admin/venue-points/grant', json=_grant_body()).status_code == 200
        assert db.rpc.call_args_list[1].args[1]['p_used_points'] == 0

    def test_全額ポイントは付与0でも通る(self):
        """金額 300・使用 300（付与 0）は zero_points にせず DB を呼ぶ。率 0 で使用ありも同じ。"""
        _as_admin()
        db = _db(resolve=_resolved(use_points=300), grant=_settled(amount_yen=300, points=0, balance=900))
        resp = _call(db, 'post', '/api/admin/venue-points/grant',
                     json=_grant_body(amount_yen=300, used_points=300, expected_points=0))
        assert resp.status_code == 200 and resp.json()['points'] == 0
        db = _db(resolve=_resolved(rate_bp=0, use_points=200), grant=_settled(points=0, used_points=200))
        resp = _call(db, 'post', '/api/admin/venue-points/grant', json=_grant_body(used_points=200, expected_points=0))
        assert resp.status_code == 200

    def test_使う量が金額を超えれば400でDBを呼ばない(self):
        """used_points > amount_yen は 400 use_exceeds_amount で、確認も確定も呼ばない。"""
        _as_admin()
        db = _db()
        resp = _call(db, 'post', '/api/admin/venue-points/grant', json=_grant_body(amount_yen=200, used_points=300,
                                                                                 expected_points=0))
        assert resp.status_code == 400 and resp.json()['detail']['code'] == 'use_exceeds_amount'
        db.rpc.assert_not_called()

    @pytest.mark.parametrize('used', [150, -100, True, '100', 100.0, 100100])
    def test_使う量の形が違えば422でDBを呼ばない(self, used):
        """used_points が 100 の倍数でない・負・整数でない・上限を超えるなら 422（入力の値は応答に入れない）。"""
        _as_admin()
        db = _db()
        resp = _call(db, 'post', '/api/admin/venue-points/grant', json=_grant_body(used_points=used))
        assert resp.status_code == 422 and TOKEN not in resp.text
        db.rpc.assert_not_called()

    @pytest.mark.parametrize('reason,status', [('use_points_mismatch', 409), ('insufficient_balance', 409),
                                               ('use_exceeds_amount', 400)])
    def test_使用の拒否の理由ごとのステータス(self, reason, status):
        """DB の use_points_mismatch・insufficient_balance は 409、use_exceeds_amount は 400。"""
        _as_admin()
        resp = _call(_db(resolve=_resolved(use_points=300), grant={'ok': False, 'reason': reason}), 'post',
                     '/api/admin/venue-points/grant', json=_grant_body(used_points=300, expected_points=47))
        assert resp.status_code == status and resp.json()['detail']['code'] == reason and resp.json()['detail']['message']

    @pytest.mark.parametrize('over', [{'used_points': None}, {'used_points': -100}, {'used_points': '300'},
                                      {'amount_yen': None}, {'amount_yen': 0}])
    def test_確定の戻り値の金額と使用が想定外なら503(self, over):
        """point_venue_settle の成功の amount_yen・used_points が無い・形が違えば 503。"""
        _as_admin()
        resp = _call(_db(resolve=_resolved(use_points=300), grant=_settled(**over)), 'post',
                     '/api/admin/venue-points/grant', json=_grant_body(used_points=300, expected_points=47))
        assert resp.status_code == 503

    def test_取り消しは戻した使用を返す(self):
        """取り消しの応答に points_refunded（戻した使用）が入る。無い・負なら 503。"""
        _as_admin()
        db = _db(revoke={'ok': True, 'result': 'revoked', 'points_revoked': 47, 'points_refunded': 300, 'balance': 1000})
        resp = _call(db, 'post', f'/api/admin/venue-points/{GRANT_ID}/revoke', json={'reason': '入力ミス'})
        assert resp.json() == {'result': 'revoked', 'points_revoked': 47, 'points_refunded': 300, 'balance': 1000}
        for bad in (None, -1, '300'):
            data = {'ok': True, 'result': 'revoked', 'points_revoked': 47, 'points_refunded': bad, 'balance': 1000}
            assert _call(_db(revoke=data), 'post', f'/api/admin/venue-points/{GRANT_ID}/revoke',
                         json={'reason': '入力ミス'}).status_code == 503

    def test_一覧の各行に使ったポイントが入る(self):
        """一覧は used_points の列を読み、各行に返す。"""
        _as_admin()
        row = {'id': GRANT_ID, 'member_id': UID_A, 'actor_id': ADMIN_ID, 'event_id': None, 'amount_yen': 5000,
               'used_points': 300, 'rate_bp': 100, 'points': 47, 'created_at': '2026-12-23T00:00:00+00:00',
               'revoked_at': None, 'revoked_by': None, 'revoke_reason': None, 'members': {'name': '山'}}
        db = _list_db([row])
        resp = _call(db, 'get', '/api/admin/venue-points')
        assert resp.json()['items'][0]['used_points'] == 300
        assert 'used_points' in db.table.return_value.select.call_args.args[0]
