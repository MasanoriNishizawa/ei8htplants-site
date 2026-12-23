"""会員の API（/api/members/me...。backend/app/routes/members.py）と、会員用の依存関数
（backend/app/auth.py の require_confirmed_account・require_confirmed_member）のテスト。

認可は本物の依存関数を通す（Supabase Auth の get_user・is_admin_user・members の読み込みをモックに差し替える）。
会員 API の DB 操作（app.routes.members.admin_supabase）も別のモックに差し替える。本番には接続しない。
"""
import hashlib
import re
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient
from gotrue.errors import AuthApiError, AuthRetryableError

from app.main import app
from app.routes import members
from tests._helpers import invalid_token_error
from tests.members._fakes import (
    EMAIL_A, UID_A, UID_B, auth_db, auth_sb, jwt_header, member_auth, profile_row, reauth_header,
)

# 定数の内容: ORDER_ID: 注文 ID（UUID の形）。
ORDER_ID = '0f0f0f0f-1111-4222-8333-444444444444'
# 定数の内容: _BEARER: 会員のトークンのヘッダー（値はダミー）。
_BEARER = {'Authorization': 'Bearer member-token'}
# 定数の内容: EXPECTED: PATCH に付ける、取得時の updated_at（profile_row の既定値と同じ時刻）。
EXPECTED = '2026-12-20T05:36:37.409353+00:00'


def _client() -> TestClient:
    """サーバー例外を応答として受けるテスト用クライアントを返す。

    Returns:
        TestClient
    """
    # 1. 500 も応答として確かめられるようにする。
    return TestClient(app, raise_server_exceptions=False)


def _route_db(profile=None, update_rows=None) -> MagicMock:
    """app.routes.members.admin_supabase の代わりのモックを作る。

    Args:
        profile: members の会員情報の読み込み（table().select().eq().limit().execute()）の data（省略時は有効な行 1 件）
        update_rows: PATCH の UPDATE（table().update().eq().is_().eq().execute()）の data（省略時は空のリスト）

    Returns:
        モック。sb.profile_exec・sb.update_chain で結果や呼び出しを確かめられる
    """
    # 1. 読み込みと更新の連鎖の結果を決める。
    sb = MagicMock()
    sb.profile_exec = sb.table.return_value.select.return_value.eq.return_value.limit.return_value.execute
    sb.profile_exec.return_value.data = [profile_row()] if profile is None else profile
    sb.update_chain = sb.table.return_value.update.return_value
    sb.update_exec = sb.update_chain.eq.return_value.is_.return_value.eq.return_value.execute
    sb.update_exec.return_value.data = [] if update_rows is None else update_rows
    return sb


def _call(method: str, url: str, adb=None, asb=None, rdb=None, allowed: str = '', headers=None, **kwargs):
    """認可のモックと会員 API の DB のモックを差し替えて、会員 API を呼ぶ。

    Args:
        method: HTTP メソッド（'get'・'post'・'patch'）
        url: 呼ぶ URL
        adb: app.auth.admin_supabase のモック（省略時は有効な会員 A）
        asb: app.auth.supabase のモック（省略時は確認済みの会員 A）
        rdb: app.routes.members.admin_supabase のモック（省略時は _route_db()）
        allowed: ADMIN_ALLOWED_EMAILS
        headers: ヘッダー（省略時は会員のトークン）
        kwargs: TestClient に渡すその他の引数（json など）

    Returns:
        応答
    """
    # 1. まとめて差し替えて呼ぶ。
    with member_auth(asb or auth_sb(), adb or auth_db(), allowed), \
            patch.object(members, 'admin_supabase', rdb or _route_db()):
        return getattr(_client(), method)(url, headers=_BEARER if headers is None else headers, **kwargs)


@pytest.fixture(autouse=True)
def _clear_overrides():
    """前後で依存関数の上書きを消す（本物の認可を通すため）。

    Yields:
        なし
    """
    # 1. テストの前後で消す。
    app.dependency_overrides.clear()
    yield
    app.dependency_overrides.clear()


# ============================================================
# 認可（require_confirmed_account・require_confirmed_member）
# ============================================================

class TestMemberAuthorization:
    """会員 API の入口の認可。"""

    def test_確認済みの有効な会員は会員情報を受け取れる(self):
        """確認済み・管理者でない・有効な members の行がある会員は 200 で、会員情報とメールが返ること。"""
        resp = _call('get', '/api/members/me')
        assert resp.status_code == 200
        body = resp.json()
        assert body['email'] == EMAIL_A and body['name'] == '会員 太郎'
        assert set(body) == {'email', 'name', 'name_kana', 'phone', 'postal_code', 'prefecture', 'city',
                             'address_line1', 'address_line2', 'created_at', 'updated_at'}

    def test_ヘッダーが無いと401(self):
        """Authorization ヘッダーが無ければ 401 で、Auth を呼ばないこと。"""
        asb = auth_sb()
        resp = _call('get', '/api/members/me', asb=asb, headers={})
        assert resp.status_code == 401
        asb.auth.get_user.assert_not_called()

    def test_無効なトークンは401_Authの障害は503(self):
        """無効なトークンは 401、Supabase Auth の障害は 503 になること（会員 API ではゲスト扱いにしない）。"""
        assert _call('get', '/api/members/me', asb=auth_sb(exc=invalid_token_error())).status_code == 401
        assert _call('get', '/api/members/me', asb=auth_sb(exc=AuthRetryableError('down', 503))).status_code == 503

    def test_メール未確認は403(self):
        """メールが未確認のアカウントは 403（email_not_confirmed）で、管理者判定も members も読まないこと。"""
        adb = auth_db()
        resp = _call('get', '/api/members/me', asb=auth_sb(confirmed=False), adb=adb)
        assert resp.status_code == 403 and resp.json()['detail']['code'] == 'email_not_confirmed'
        adb.rpc.assert_not_called()
        adb.members_exec.assert_not_called()

    def test_確認済みなのにメールが取れなければ503(self):
        """メール確認済みなのにメールが取れない（許可リストの管理者かを確かめられない）ときは 503 になること。"""
        assert _call('get', '/api/members/me', asb=auth_sb(email=None)).status_code == 503

    def test_admin_usersの管理者は403_admin_account(self):
        """admin_users に登録された管理者（is_admin_user が True）は 403（admin_account）で、members を読まないこと。"""
        adb = auth_db(is_admin=True)
        resp = _call('get', '/api/members/me', adb=adb)
        assert resp.status_code == 403 and resp.json()['detail']['code'] == 'admin_account'
        adb.members_exec.assert_not_called()
        assert adb.rpc.call_args_list[0].args == ('is_admin_user', {'p_user_id': UID_A})

    def test_ADMIN_ALLOWED_EMAILSの管理者は403_admin_account(self):
        """ADMIN_ALLOWED_EMAILS に（大文字小文字違いで）載ったメールの管理者は 403（admin_account）で、DB に問い合わせないこと。"""
        adb = auth_db()
        resp = _call('get', '/api/members/me', adb=adb, allowed=f'other@example.com, {EMAIL_A.upper()}')
        assert resp.status_code == 403 and resp.json()['detail']['code'] == 'admin_account'
        adb.rpc.assert_not_called()

    def test_管理者は会員登録の確定もできない(self):
        """管理者は POST /me/initialize でも 403（admin_account）で、members の行を作らないこと。"""
        rdb = _route_db()
        resp = _call('post', '/api/members/me/initialize', adb=auth_db(is_admin=True), rdb=rdb)
        assert resp.status_code == 403 and resp.json()['detail']['code'] == 'admin_account'
        rdb.table.return_value.upsert.assert_not_called()

    def test_退会済みは403_member_withdrawn(self):
        """members の withdrawn_at に日時がある会員は 403（member_withdrawn）で、会員 API の DB を触らないこと。"""
        rdb = _route_db()
        adb = auth_db(member_rows=[{'user_id': UID_A, 'withdrawn_at': '2026-12-20T00:00:00+00:00'}])
        for method, url in (('get', '/api/members/me'), ('get', '/api/members/me/orders'),
                            ('post', '/api/members/me/card-token'), ('post', '/api/members/me/withdraw')):
            resp = _call(method, url, adb=adb, rdb=rdb)
            assert resp.status_code == 403 and resp.json()['detail']['code'] == 'member_withdrawn', url
        rdb.table.assert_not_called()
        rdb.rpc.assert_not_called()

    def test_会員登録の確定の前はmember_not_initialized(self):
        """members の行が無い（initialize の前）なら 403（member_not_initialized）になること。"""
        resp = _call('get', '/api/members/me', adb=auth_db(member_rows=[]))
        assert resp.status_code == 403 and resp.json()['detail']['code'] == 'member_not_initialized'

    @pytest.mark.parametrize('rows', [
        [{}], [None], [{'user_id': UID_B, 'withdrawn_at': None}],
        [{'user_id': UID_A, 'withdrawn_at': None}, {'user_id': UID_A, 'withdrawn_at': None}],
        [{'user_id': UID_A}], [{'user_id': UID_A, 'withdrawn_at': ''}], [{'user_id': UID_A, 'withdrawn_at': False}],
        None, {'user_id': UID_A, 'withdrawn_at': None}, 'x',
    ])
    def test_membersの異常な応答は503(self, rows):
        """members の応答が想定外（空の辞書・None・別の ID・2 行・withdrawn_at が無い／想定外の値・リストでない）なら、
        「行が無い」とも「有効」とも決めずに 503 になること。"""
        resp = _call('get', '/api/members/me', adb=auth_db(member_rows=rows))
        assert resp.status_code == 503

    def test_membersの読み込みの障害は503(self):
        """members の読み込みが例外（表が無い・DB 障害）なら 503 になること。"""
        resp = _call('get', '/api/members/me', adb=auth_db(member_exc=Exception('relation does not exist')))
        assert resp.status_code == 503

    @pytest.mark.parametrize('value', [None, [], [True], [{}], 'true', 1, 0, {'is_admin_user': False}])
    def test_is_admin_userがTrueかFalse以外なら503(self, value):
        """is_admin_user の応答が厳密に True・False でない（None・空のリスト・文字列・数値など）なら 503 にし、
        管理者でないとして通さないこと（members も読まない）。"""
        adb = auth_db(is_admin=value)
        resp = _call('get', '/api/members/me', adb=adb)
        assert resp.status_code == 503
        adb.members_exec.assert_not_called()

    def test_is_admin_userの呼び出しの障害は503(self):
        """is_admin_user の呼び出しが例外なら 503 になること。"""
        assert _call('get', '/api/members/me', adb=auth_db(admin_exc=RuntimeError('db down'))).status_code == 503

    def test_ユーザーIDが取れないトークンは401(self):
        """get_user が ID の無いユーザーを返したら 401 になること（会員の行を絞れないため）。"""
        assert _call('get', '/api/members/me', asb=auth_sb(user_id=None)).status_code == 401


# ============================================================
# 会員登録の確定（initialize）
# ============================================================

class TestInitialize:
    """POST /api/members/me/initialize。"""

    def test_members行が無くても確定でき_本人のIDだけで行を作る(self):
        """members の行が無い（require_confirmed_member なら 403 の）状態でも呼べて、本人のユーザー ID だけで
        ON CONFLICT DO NOTHING の upsert をし、作った行の会員情報を返すこと。"""
        rdb = _route_db(profile=[profile_row(name=None)])
        resp = _call('post', '/api/members/me/initialize', adb=auth_db(member_rows=[]), rdb=rdb)
        assert resp.status_code == 200 and resp.json()['email'] == EMAIL_A
        args, kwargs = rdb.table.return_value.upsert.call_args
        assert args == ({'user_id': UID_A},)
        assert kwargs == {'on_conflict': 'user_id', 'ignore_duplicates': True}

    def test_退会済みの行は復活させず409(self):
        """退会済みの行があるアカウントの initialize は 409（member_withdrawn）になること。"""
        rdb = _route_db(profile=[profile_row(withdrawn_at='2026-12-20T00:00:00+00:00')])
        resp = _call('post', '/api/members/me/initialize', adb=auth_db(member_rows=[]), rdb=rdb)
        assert resp.status_code == 409 and resp.json()['detail']['code'] == 'member_withdrawn'

    def test_作ったのに読めない_upsertの障害は503(self):
        """upsert の後に行が読めない、または upsert が例外なら 503 になること。"""
        assert _call('post', '/api/members/me/initialize', adb=auth_db(member_rows=[]),
                     rdb=_route_db(profile=[])).status_code == 503
        rdb = _route_db()
        rdb.table.return_value.upsert.return_value.execute.side_effect = Exception('db down')
        assert _call('post', '/api/members/me/initialize', adb=auth_db(member_rows=[]), rdb=rdb).status_code == 503

    def test_メール未確認では確定できない(self):
        """メール未確認のアカウントは initialize も 403（email_not_confirmed）になること。"""
        resp = _call('post', '/api/members/me/initialize', asb=auth_sb(confirmed=False), adb=auth_db(member_rows=[]))
        assert resp.status_code == 403 and resp.json()['detail']['code'] == 'email_not_confirmed'


# ============================================================
# 会員情報の更新（PATCH /api/members/me）
# ============================================================

class TestPatchMe:
    """PATCH /api/members/me の照合（expected_updated_at）・入力の検査・応答の確認。"""

    def test_expected_updated_atが一致すれば200で送った項目だけ更新する(self):
        """取得時の updated_at が一致すれば 200。UPDATE は本人・退会していない・updated_at 一致の条件付きで、
        送った項目（空文字は None）と新しい updated_at だけを書き、応答は更新後の行になること。"""
        rdb = _route_db(update_rows=[profile_row(name='新しい名前', address_line2=None,
                                                 updated_at='2026-12-21T00:00:00+00:00')])
        resp = _call('patch', '/api/members/me', rdb=rdb,
                     json={'name': ' 新しい名前 ', 'address_line2': '', 'expected_updated_at': EXPECTED})
        assert resp.status_code == 200
        assert resp.json()['name'] == '新しい名前' and resp.json()['updated_at'] == '2026-12-21T00:00:00+00:00'
        values = rdb.table.return_value.update.call_args.args[0]
        assert set(values) == {'name', 'address_line2', 'updated_at'}
        assert values['name'] == '新しい名前' and values['address_line2'] is None
        assert values['updated_at'] > EXPECTED
        assert rdb.update_chain.eq.call_args.args == ('user_id', UID_A)
        assert rdb.update_chain.eq.return_value.is_.call_args.args == ('withdrawn_at', 'null')
        assert rdb.update_chain.eq.return_value.is_.return_value.eq.call_args.args == (
            'updated_at', '2026-12-20T05:36:37.409353Z')

    def test_別のタイムゾーンの同じ時刻はUTCのZ表記で照合する(self):
        """+09:00 で送った expected_updated_at は、UTC・マイクロ秒まで・末尾 Z の文字列で照合されること。"""
        rdb = _route_db(update_rows=[profile_row()])
        _call('patch', '/api/members/me', rdb=rdb,
              json={'name': 'a', 'expected_updated_at': '2026-12-20T14:36:37.409353+09:00'})
        assert rdb.update_chain.eq.return_value.is_.return_value.eq.call_args.args == (
            'updated_at', '2026-12-20T05:36:37.409353Z')

    def test_未来のexpectedでも新しいupdated_atはそれより後になる(self):
        """expected_updated_at が今より未来（時計のずれ）でも、保存する updated_at はそれより 1 マイクロ秒以上後になること。"""
        rdb = _route_db(update_rows=[profile_row()])
        _call('patch', '/api/members/me', rdb=rdb, json={'name': 'a', 'expected_updated_at': '2999-01-01T00:00:00+00:00'})
        assert rdb.table.return_value.update.call_args.args[0]['updated_at'] == '2999-01-01T00:00:00.000001+00:00'

    def test_expected_updated_atが一致しなければ409_member_conflict(self):
        """UPDATE が 0 行で、読み直した行が有効なら 409（member_conflict）になること。"""
        rdb = _route_db(update_rows=[])
        resp = _call('patch', '/api/members/me', rdb=rdb, json={'name': 'a', 'expected_updated_at': EXPECTED})
        assert resp.status_code == 409 and resp.json()['detail']['code'] == 'member_conflict'

    @pytest.mark.parametrize('profile', [[profile_row(withdrawn_at='2026-12-20T00:00:00+00:00')], []])
    def test_更新の時点で退会済みなら403(self, profile):
        """UPDATE が 0 行で、読み直した行が退会済み（または無い）なら 403（member_withdrawn）になること。"""
        rdb = _route_db(profile=profile, update_rows=[])
        resp = _call('patch', '/api/members/me', rdb=rdb, json={'name': 'a', 'expected_updated_at': EXPECTED})
        assert resp.status_code == 403 and resp.json()['detail']['code'] == 'member_withdrawn'

    @pytest.mark.parametrize('value', [
        '2026-12-20T05:36:37', '2026-12-20', 'not-a-date', '', None,
        '9999-12-31T23:59:59.999999Z', '0001-01-01T00:00:00+09:00',
    ])
    def test_扱えない日時は422(self, value):
        """タイムゾーンの無い日時・日付だけ・日時でない文字列・数値・null・範囲の端（UTC への変換や 1 マイクロ秒の加算で
        あふれるもの）は 422 で、DB を触らないこと。"""
        rdb = _route_db()
        resp = _call('patch', '/api/members/me', rdb=rdb, json={'name': 'a', 'expected_updated_at': value})
        assert resp.status_code == 422
        rdb.table.assert_not_called()

    @pytest.mark.parametrize('value', [12345, 1734700000.5, True])
    def test_数値や真偽値のexpected_updated_atは422(self, value):
        """expected_updated_at に文字列以外（数値・真偽値）を送ると、日時に変換されずに 422 になり、DB に触らないこと。"""
        rdb = _route_db(update_rows=[])
        resp = _call('patch', '/api/members/me', rdb=rdb, json={'name': 'a', 'expected_updated_at': value})
        assert resp.status_code == 422
        rdb.table.assert_not_called()

    def test_expected_updated_atが無いと422(self):
        """expected_updated_at を送らなければ 422 になること。"""
        assert _call('patch', '/api/members/me', json={'name': 'a'}).status_code == 422

    @pytest.mark.parametrize('bad', [
        [{'user_id': UID_A}],
        [profile_row(user_id=UID_B)],
        [profile_row(), profile_row()],
        [profile_row(updated_at='nope')],
        [profile_row(updated_at='2026-12-20T00:00:00')],
        [profile_row(withdrawn_at='2026-12-20T00:00:00+00:00')],
        [profile_row(withdrawn_at='')],
        [None],
        {'user_id': UID_A},
    ])
    def test_成功の応答が不完全なら503(self, bad):
        """UPDATE の応答が不完全な行・別の ID・2 行・updated_at が日時でない（タイムゾーン無しも）・退会済み・
        想定外の withdrawn_at・None・リストでない、のどれかなら 503 になること（成功と決めつけない）。"""
        rdb = _route_db(update_rows=bad)
        resp = _call('patch', '/api/members/me', rdb=rdb, json={'name': 'a', 'expected_updated_at': EXPECTED})
        assert resp.status_code == 503

    def test_UPDATEの障害は503(self):
        """UPDATE が例外なら 503 になること。"""
        rdb = _route_db()
        rdb.update_exec.side_effect = Exception('db down')
        resp = _call('patch', '/api/members/me', rdb=rdb, json={'name': 'a', 'expected_updated_at': EXPECTED})
        assert resp.status_code == 503

    @pytest.mark.parametrize('extra', [
        {'user_id': UID_B}, {'withdrawn_at': None}, {'email': 'x@example.com'}, {'updated_at': EXPECTED},
        {'card_token_hash': 'x'},
    ])
    def test_知らない項目は422(self, extra):
        """user_id・withdrawn_at・email・updated_at など、更新できない項目が入っていたら 422 で DB を触らないこと。"""
        rdb = _route_db()
        resp = _call('patch', '/api/members/me', rdb=rdb, json={'expected_updated_at': EXPECTED, **extra})
        assert resp.status_code == 422
        rdb.table.assert_not_called()

    @pytest.mark.parametrize('field,limit', [
        ('name', 100), ('name_kana', 100), ('phone', 30), ('postal_code', 10), ('prefecture', 10),
        ('city', 100), ('address_line1', 200), ('address_line2', 200),
    ])
    def test_長さの上限ちょうどは通り_1文字超えると422(self, field, limit):
        """各項目は上限ちょうどの長さなら 200、1 文字超えると 422 になること（注文 API の上限に合わせている）。"""
        rdb = _route_db(update_rows=[profile_row(**{field: 'あ' * limit})])
        ok = _call('patch', '/api/members/me', rdb=rdb, json={field: 'あ' * limit, 'expected_updated_at': EXPECTED})
        assert ok.status_code == 200
        ng = _call('patch', '/api/members/me', json={field: 'あ' * (limit + 1), 'expected_updated_at': EXPECTED})
        assert ng.status_code == 422

    def test_更新する項目が無ければ照合せず今の情報を返す(self):
        """expected_updated_at だけを送ったときは UPDATE をせず、今の会員情報を 200 で返すこと。"""
        rdb = _route_db()
        resp = _call('patch', '/api/members/me', rdb=rdb, json={'expected_updated_at': EXPECTED})
        assert resp.status_code == 200 and resp.json()['name'] == '会員 太郎'
        rdb.table.return_value.update.assert_not_called()


# ============================================================
# 購入履歴
# ============================================================

class TestMyOrders:
    """GET /api/members/me/orders と /api/members/me/orders/{order_id}。"""

    def test_一覧は本人のmember_idで絞りページ送りし内部の列を返さない(self):
        """一覧は member_id=本人で絞り、新しい順・2 ページ目は 20〜39 件目を読み、決まった項目だけを返すこと。"""
        rdb = _route_db()
        chain = rdb.table.return_value.select.return_value.eq.return_value.order.return_value.range.return_value
        chain.execute.return_value = MagicMock(data=[{
            'id': ORDER_ID, 'created_at': 'c', 'status': 'paid', 'subtotal': 1, 'shipping_fee': 2, 'total': 3,
            'delivery_method': 'standard', 'event_name': None, 'checkout_id': 'secret', 'square_payment_id': 'secret',
            'order_items': [{'product_name': 'p', 'price': 1, 'quantity': 1, 'product_id': 'secret'}],
        }], count=21)
        resp = _call('get', '/api/members/me/orders?page=2', rdb=rdb)
        assert resp.status_code == 200
        body = resp.json()
        assert body['total'] == 21 and body['page'] == 2 and body['page_size'] == 20
        assert rdb.table.return_value.select.return_value.eq.call_args.args == ('member_id', UID_A)
        assert rdb.table.return_value.select.return_value.eq.return_value.order.return_value.range.call_args.args == (20, 39)
        assert 'secret' not in resp.text
        assert body['items'][0]['items'] == [{'product_name': 'p', 'price': 1, 'quantity': 1}]
        assert re.fullmatch(r'.+', body['items'][0]['order_no'])

    @pytest.mark.parametrize('page', [0, 1001, 'x'])
    def test_一覧のページが範囲外なら422(self, page):
        """page が 0・1001・数字でないなら 422 になること。"""
        assert _call('get', f'/api/members/me/orders?page={page}').status_code == 422

    def test_他人の注文IDは404(self):
        """注文 ID と本人の member_id の両方で絞り、一致しなければ（他人の注文でも）404（order_not_found）になること。"""
        rdb = _route_db()
        sel = rdb.table.return_value.select.return_value
        sel.eq.return_value.eq.return_value.limit.return_value.execute.return_value.data = []
        resp = _call('get', f'/api/members/me/orders/{ORDER_ID}', rdb=rdb)
        assert resp.status_code == 404 and resp.json()['detail']['code'] == 'order_not_found'
        assert sel.eq.call_args.args == ('id', ORDER_ID)
        assert sel.eq.return_value.eq.call_args.args == ('member_id', UID_A)

    def test_UUIDでない注文IDはDBを引かずに404(self):
        """注文 ID が UUID の形でなければ、DB を引かずに 404 になること。"""
        rdb = _route_db()
        resp = _call('get', '/api/members/me/orders/not-a-uuid', rdb=rdb)
        assert resp.status_code == 404 and resp.json()['detail']['code'] == 'order_not_found'
        rdb.table.assert_not_called()

    def test_本人の注文の詳細は内部情報を返さない(self):
        """本人の注文なら 200 で、checkout_id・Square の決済 ID・通知の状態は DB が返しても応答に入らないこと。"""
        rdb = _route_db()
        sel = rdb.table.return_value.select.return_value
        sel.eq.return_value.eq.return_value.limit.return_value.execute.return_value.data = [{
            'id': ORDER_ID, 'status': 'shipped', 'carrier': 'unknown-carrier', 'tracking_number': '123',
            'customer_email': EMAIL_A, 'checkout_id': 'secret-cid', 'square_payment_id': 'secret-pay',
            'cod_notification_state': 'secret-state', 'order_items': [],
        }]
        resp = _call('get', f'/api/members/me/orders/{ORDER_ID}', rdb=rdb)
        assert resp.status_code == 200
        assert 'secret' not in resp.text
        assert resp.json()['customer_email'] == EMAIL_A and resp.json()['tracking_url'] is None
        assert 'checkout_id' not in rdb.table.return_value.select.call_args.args[0]
        assert 'square_payment_id' not in rdb.table.return_value.select.call_args.args[0]

    def test_複数口の追跡番号と番号ごとのURLを返す(self):
        """改行・カンマで保存された複数の番号が tracking_numbers に分かれ、tracking_urls が番号ごとに付くこと。"""
        for carrier, expect in (('佐川急便', 'okurijoNo=2'), ('ヤマト運輸', 'tneko')):
            rdb = _route_db()
            sel = rdb.table.return_value.select.return_value
            sel.eq.return_value.eq.return_value.limit.return_value.execute.return_value.data = [{
                'id': ORDER_ID, 'status': 'shipped', 'carrier': carrier, 'tracking_number': '1\n2,3',
                'customer_email': EMAIL_A, 'order_items': [],
            }]
            body = _call('get', f'/api/members/me/orders/{ORDER_ID}', rdb=rdb).json()
            assert body['tracking_numbers'] == ['1', '2', '3'] and body['tracking_number'] == '1\n2,3'
            assert len(body['tracking_urls']) == 3 and expect in body['tracking_urls'][1]
            # 古い項目 tracking_url は、複数口では URL が 1 つに決まらないので None（改行入りの壊れた URL を返さない）
            assert body['tracking_url'] is None
        # ヤマト運輸は検索ページの URL を各番号に同じく入れる
        assert body['tracking_urls'][0] == body['tracking_urls'][2]

    def test_一口の追跡番号は古い項目にも番号入りのURLを返す(self):
        """番号が 1 件のときは、古い項目 tracking_url にも tracking_urls と同じ URL が入ること（古い画面との互換）。"""
        rdb = _route_db()
        sel = rdb.table.return_value.select.return_value
        sel.eq.return_value.eq.return_value.limit.return_value.execute.return_value.data = [{
            'id': ORDER_ID, 'status': 'shipped', 'carrier': '佐川急便', 'tracking_number': '123',
            'customer_email': EMAIL_A, 'order_items': [],
        }]
        body = _call('get', f'/api/members/me/orders/{ORDER_ID}', rdb=rdb).json()
        assert body['tracking_numbers'] == ['123']
        assert body['tracking_url'] == body['tracking_urls'][0] and 'okurijoNo=123' in body['tracking_url']


# ============================================================
# 会員証 QR
# ============================================================

class TestCardToken:
    """POST /api/members/me/card-token（043 から DB 関数は member_issue_card_token_v2。使う量 use_points つき）。"""

    def _rdb(self, data=None):
        """member_issue_card_token_v2 の戻り値を決めたモックを作る。

        Args:
            data: 関数の戻り値（省略時は付与だけの成功 {ok, expires_at, ttl_seconds: 300, use_points: 0}）

        Returns:
            モック
        """
        # 1. rpc().execute().data に戻り値を入れる。
        rdb = _route_db()
        rdb.rpc.return_value.execute.return_value.data = (
            {'ok': True, 'expires_at': '2026-12-21T00:05:00+00:00', 'ttl_seconds': 300, 'use_points': 0}
            if data is None else data)
        return rdb

    def test_発行の形_乱数だけを返しDBにはハッシュだけを渡す(self):
        """43 文字の URL 安全な乱数・DB が決めた有効期限・300 秒・use_points 0 を返し、DB 関数には本人の ID・乱数の SHA-256・
        300・使う量 0 だけを渡す（乱数そのものは渡さない）こと。2 回発行すると別の乱数になること。"""
        rdb = self._rdb()
        resp = _call('post', '/api/members/me/card-token', rdb=rdb)
        assert resp.status_code == 200
        body = resp.json()
        assert set(body) == {'token', 'expires_at', 'ttl_seconds', 'use_points'}
        assert re.fullmatch(r'[A-Za-z0-9_-]{43}', body['token'])
        assert body['expires_at'] == '2026-12-21T00:05:00+00:00' and body['ttl_seconds'] == 300 and body['use_points'] == 0
        name, params = rdb.rpc.call_args.args
        assert name == 'member_issue_card_token_v2'
        assert params == {'p_user_id': UID_A, 'p_token_hash': hashlib.sha256(body['token'].encode()).hexdigest(),
                          'p_ttl_seconds': 300, 'p_use_points': 0}
        assert body['token'] not in str(params)
        again = _call('post', '/api/members/me/card-token', rdb=rdb).json()['token']
        assert again != body['token']

    def test_使う量を結びつけると有効時間は120秒(self):
        """本文 {use_points: 300} なら DB 関数に 300 と 120 秒を渡し、応答に use_points 300・ttl_seconds 120 を返す。"""
        rdb = self._rdb({'ok': True, 'expires_at': '2026-12-21T00:02:00+00:00', 'ttl_seconds': 120, 'use_points': 300})
        resp = _call('post', '/api/members/me/card-token', rdb=rdb, json={'use_points': 300})
        assert resp.status_code == 200
        assert resp.json()['use_points'] == 300 and resp.json()['ttl_seconds'] == 120
        params = rdb.rpc.call_args.args[1]
        assert params['p_use_points'] == 300 and params['p_ttl_seconds'] == 120

    @pytest.mark.parametrize('body', [{}, {'use_points': 0}])
    def test_空の本文と0は付与だけ(self, body):
        """本文が空・use_points 0 なら付与だけ（300 秒・使う量 0）。"""
        rdb = self._rdb()
        resp = _call('post', '/api/members/me/card-token', rdb=rdb, json=body)
        assert resp.status_code == 200 and resp.json()['use_points'] == 0
        assert rdb.rpc.call_args.args[1]['p_use_points'] == 0 and rdb.rpc.call_args.args[1]['p_ttl_seconds'] == 300

    @pytest.mark.parametrize('body', [{'use_points': 150}, {'use_points': -100}, {'use_points': True}, {'use_points': '100'},
                                      {'use_points': 100.0}, {'use_points': None}, {'other': 1}, ['x'], 'abc'])
    def test_使う量の形が違えば400でDBを呼ばない(self, body):
        """100 の倍数でない・負・整数でない・知らない項目・辞書でない本文は 400 invalid_use_points で、DB 関数を呼ばない。"""
        rdb = self._rdb()
        resp = _call('post', '/api/members/me/card-token', rdb=rdb, json=body)
        assert resp.status_code == 400 and resp.json()['detail']['code'] == 'invalid_use_points'
        rdb.rpc.assert_not_called()

    @pytest.mark.parametrize('reason,status', [('insufficient_balance', 409), ('points_disabled', 409),
                                               ('invalid_use_points', 400), ('member_withdrawn', 403)])
    def test_DB関数の拒否の理由ごとのステータス(self, reason, status):
        """DB 関数が断った理由ごとに、決めたステータスと detail.code を返し、乱数を返さないこと。"""
        resp = _call('post', '/api/members/me/card-token', rdb=self._rdb({'ok': False, 'reason': reason}),
                     json={'use_points': 100})
        assert resp.status_code == status and resp.json()['detail']['code'] == reason
        assert 'token' not in resp.json()

    def test_会員ごとに1分6回までで7回目は429(self):
        """同じ会員は 6 回まで 200、7 回目は 429 で DB 関数を呼ばないこと。別の会員はまだ発行できること。"""
        rdb = self._rdb()
        for _ in range(6):
            assert _call('post', '/api/members/me/card-token', rdb=rdb).status_code == 200
        assert _call('post', '/api/members/me/card-token', rdb=rdb).status_code == 429
        assert rdb.rpc.call_count == 6
        resp = _call('post', '/api/members/me/card-token', rdb=rdb,
                     asb=auth_sb(user_id=UID_B, email='b@example.com'), adb=auth_db(user_id=UID_B))
        assert resp.status_code == 200

    def test_発行の時点で退会済みなら403(self):
        """DB 関数が member_withdrawn を返した（認証のあとに退会された）なら 403（member_withdrawn）になること。"""
        resp = _call('post', '/api/members/me/card-token', rdb=self._rdb({'ok': False, 'reason': 'member_withdrawn'}))
        assert resp.status_code == 403 and resp.json()['detail']['code'] == 'member_withdrawn'

    @pytest.mark.parametrize('data', ['', 123, ['2026-12-21T00:05:00+00:00'], {'expires_at': 'x'},
                                      {'ok': False, 'reason': 'odd'},
                                      {'ok': True, 'expires_at': '', 'ttl_seconds': 300, 'use_points': 0},
                                      {'ok': True, 'expires_at': 'x', 'ttl_seconds': 300, 'use_points': 100},
                                      {'ok': True, 'expires_at': 'x', 'ttl_seconds': 'a', 'use_points': 0}])
    def test_想定外の戻り値は503(self, data):
        """戻り値が辞書でない・知らない理由・有効期限が空・使う量が送った値と違う・秒数が数でないなら 503 で、乱数を返さない。"""
        resp = _call('post', '/api/members/me/card-token', rdb=self._rdb(data))
        assert resp.status_code == 503 and 'token' not in resp.json()

    def test_DB関数の障害は503(self):
        """DB 関数の呼び出しが例外なら 503 になること。"""
        rdb = self._rdb()
        rdb.rpc.return_value.execute.side_effect = Exception('db down')
        assert _call('post', '/api/members/me/card-token', rdb=rdb).status_code == 503


# ============================================================
# 退会
# ============================================================

class TestRecentPasswordLogin:
    """has_recent_password_login（退会の再認証の判定）。"""

    NOW = 1_800_000_000.0

    def _h(self, ts, method='password', sub=UID_A):
        """指定の時刻・方法の amr を持つヘッダーを作る。"""
        return jwt_header({'sub': sub, 'amr': [{'method': method, 'timestamp': ts}]})

    @pytest.mark.parametrize('offset,ok', [
        (0, True), (-300, True), (-301, False), (-299.5, True), (60, True), (61, False),
    ])
    def test_再認証の時間の境目(self, offset, ok):
        """パスワードでのログインが 300 秒前ちょうどまでは有効、301 秒前は無効。未来は 60 秒（時計のずれ）まで有効、61 秒は無効。"""
        assert members.has_recent_password_login(self._h(self.NOW + offset), UID_A, self.NOW) is ok

    @pytest.mark.parametrize('header', [
        'Bearer garbage', 'Bearer a.b', 'Bearer a.!!!.c', 'Bearer a.' + 'W10' + '.c',
    ])
    def test_読めないトークンは無効(self, header):
        """3 つに分けられない・base64 でない・payload が辞書でないトークンは無効になること。"""
        assert members.has_recent_password_login(header, UID_A, self.NOW) is False

    def test_subが違う_amrが無い_パスワード以外は無効(self):
        """sub が別人・amr がリストでない・method が otp など・timestamp が真偽値や文字列なら無効になること。"""
        now = self.NOW
        assert not members.has_recent_password_login(self._h(now, sub=UID_B), UID_A, now)
        assert not members.has_recent_password_login(jwt_header({'sub': UID_A, 'amr': 'password'}), UID_A, now)
        assert not members.has_recent_password_login(jwt_header({'sub': UID_A}), UID_A, now)
        assert not members.has_recent_password_login(self._h(now, method='otp'), UID_A, now)
        assert not members.has_recent_password_login(self._h(True), UID_A, now)
        assert not members.has_recent_password_login(self._h(str(int(now))), UID_A, now)

    def test_amrのどれかが直近のパスワードなら有効(self):
        """amr に古い項目と直近のパスワードの項目が混ざっていれば有効になること。"""
        header = jwt_header({'sub': UID_A, 'amr': [
            {'method': 'otp', 'timestamp': self.NOW}, 'x', {'method': 'password', 'timestamp': self.NOW - 400},
            {'method': 'password', 'timestamp': self.NOW - 5}]})
        assert members.has_recent_password_login(header, UID_A, self.NOW) is True


class _ApiErr(AuthApiError):
    """Auth の admin API の例外（ステータスとエラーコードを指定できる）。"""

    def __init__(self, status, code):
        """例外を作る。

        Args:
            status: HTTP ステータス
            code: GoTrue のエラーコード（None 可）
        """
        # 1. 親の初期化に任せる。
        super().__init__('auth admin error', status, code)


def _withdraw_dbs(outcome='withdrawn', auth_user=None, get_exc=None, delete_exc=None, is_admin=False):
    """退会の API に使う、会員 API の DB のモックと、管理者判定の DB のモックを作る。

    Args:
        outcome: member_withdraw の戻り値
        auth_user: get_user_by_id が返すユーザー（省略時は会員 A のメールつき）
        get_exc: get_user_by_id が投げる例外
        delete_exc: delete_user が投げる例外
        is_admin: 削除の前の is_admin_user の戻り値

    Returns:
        (rdb: app.routes.members.admin_supabase のモック, adb: app.auth.admin_supabase のモック)
    """
    # 1. 会員 API の DB: member_withdraw は outcome、記録の関数は True を返す。
    rdb = _route_db()

    def rpc(name, _params):
        """DB 関数の呼び出しのモック。"""
        # 変数の内容: call: execute() を持つモック。
        call = MagicMock()
        call.execute.return_value.data = outcome if name == 'member_withdraw' else True
        return call

    rdb.rpc.side_effect = rpc
    if get_exc is not None:
        rdb.auth.admin.get_user_by_id.side_effect = get_exc
    else:
        rdb.auth.admin.get_user_by_id.return_value.user = auth_user or {'id': UID_A, 'email': EMAIL_A}
    if delete_exc is not None:
        rdb.auth.admin.delete_user.side_effect = delete_exc
    # 2. 管理者判定の DB（入口の認可と、削除の前の確認の両方で使う）。
    adb = auth_db(is_admin=is_admin)
    return rdb, adb


def _record_done(rdb):
    """member_deletion_record_attempt に渡した p_done の一覧を返す。"""
    return [c.args[1]['p_done'] for c in rdb.rpc.call_args_list if c.args[0] == 'member_deletion_record_attempt']


class TestWithdraw:
    """POST /api/members/me/withdraw。"""

    def test_再認証があれば退会しAuthのユーザーを消して完了を記録する(self):
        """直近のパスワードでのログインなら 200（withdrawn: True）。member_withdraw → 最新の Auth 情報 → 管理者でない確認 →
        削除 → 完了の記録、の順に進むこと。"""
        rdb, adb = _withdraw_dbs()
        resp = _call('post', '/api/members/me/withdraw', adb=adb, rdb=rdb, headers={'Authorization': reauth_header()})
        assert resp.status_code == 200 and resp.json() == {'withdrawn': True}
        assert [c.args[0] for c in rdb.rpc.call_args_list] == ['member_withdraw', 'member_deletion_record_attempt']
        assert rdb.rpc.call_args_list[0].args[1] == {'p_user_id': UID_A}
        rdb.auth.admin.get_user_by_id.assert_called_once_with(UID_A)
        rdb.auth.admin.delete_user.assert_called_once_with(UID_A)
        assert _record_done(rdb) == [True]

    @pytest.mark.parametrize('header', [
        reauth_header(seconds_ago=400), reauth_header(method='otp'), reauth_header(user_id=UID_B),
        jwt_header({'sub': UID_A}), 'Bearer not-a-jwt',
    ])
    def test_直近のパスワードでのログインが無ければreauth_required(self, header):
        """古いログイン・パスワード以外・sub が別人・amr なし・読めないトークンなら 403（reauth_required）で、
        member_withdraw も Auth の削除も呼ばないこと。"""
        rdb, adb = _withdraw_dbs()
        resp = _call('post', '/api/members/me/withdraw', adb=adb, rdb=rdb, headers={'Authorization': header})
        assert resp.status_code == 403 and resp.json()['detail']['code'] == 'reauth_required'
        rdb.rpc.assert_not_called()
        rdb.auth.admin.delete_user.assert_not_called()

    def test_Authの削除に失敗しても200で削除待ちに残す(self):
        """Auth のユーザー削除が失敗（500）しても 200 を返し、記録は p_done=False（削除待ちのまま）になること。"""
        rdb, adb = _withdraw_dbs(delete_exc=_ApiErr(500, None))
        resp = _call('post', '/api/members/me/withdraw', adb=adb, rdb=rdb, headers={'Authorization': reauth_header()})
        assert resp.status_code == 200 and resp.json() == {'withdrawn': True}
        assert _record_done(rdb) == [False]

    def test_記録の失敗でも200(self):
        """完了の記録（member_deletion_record_attempt）が例外でも 200 を返すこと。"""
        rdb, adb = _withdraw_dbs()
        real = rdb.rpc.side_effect

        def rpc(name, params):
            """記録だけ失敗させる。"""
            if name == 'member_deletion_record_attempt':
                raise Exception('db down')
            return real(name, params)

        rdb.rpc.side_effect = rpc
        resp = _call('post', '/api/members/me/withdraw', adb=adb, rdb=rdb, headers={'Authorization': reauth_header()})
        assert resp.status_code == 200

    def test_member_withdrawがadmin_accountを返したら403で何も消さない(self):
        """DB 関数が admin_account（認証のあとに管理者に登録された）を返したら 403（admin_account）で、
        Auth のユーザーを取り直しも削除もしないこと。"""
        rdb, adb = _withdraw_dbs(outcome='admin_account')
        resp = _call('post', '/api/members/me/withdraw', adb=adb, rdb=rdb, headers={'Authorization': reauth_header()})
        assert resp.status_code == 403 and resp.json()['detail']['code'] == 'admin_account'
        rdb.auth.admin.get_user_by_id.assert_not_called()
        rdb.auth.admin.delete_user.assert_not_called()
        assert _record_done(rdb) == []

    def test_member_withdrawがnot_foundなら403_member_not_initialized(self):
        """DB 関数が not_found を返したら 403（member_not_initialized）で、Auth のユーザーを消さないこと。"""
        rdb, adb = _withdraw_dbs(outcome='not_found')
        resp = _call('post', '/api/members/me/withdraw', adb=adb, rdb=rdb, headers={'Authorization': reauth_header()})
        assert resp.status_code == 403 and resp.json()['detail']['code'] == 'member_not_initialized'
        rdb.auth.admin.delete_user.assert_not_called()

    def test_already_withdrawnなら削除を続けて200(self):
        """DB 関数が already_withdrawn（同時に退会した）を返したら、Auth の削除を続けて 200 になること。"""
        rdb, adb = _withdraw_dbs(outcome='already_withdrawn')
        resp = _call('post', '/api/members/me/withdraw', adb=adb, rdb=rdb, headers={'Authorization': reauth_header()})
        assert resp.status_code == 200
        rdb.auth.admin.delete_user.assert_called_once_with(UID_A)

    @pytest.mark.parametrize('outcome', [None, 'unknown', True, ['withdrawn']])
    def test_member_withdrawの想定外の戻り値は503で消さない(self, outcome):
        """DB 関数の戻り値が想定外なら 503 で、Auth のユーザーを消さないこと。"""
        rdb, adb = _withdraw_dbs(outcome=outcome)
        resp = _call('post', '/api/members/me/withdraw', adb=adb, rdb=rdb, headers={'Authorization': reauth_header()})
        assert resp.status_code == 503
        rdb.auth.admin.delete_user.assert_not_called()

    def test_member_withdrawの障害は503(self):
        """DB 関数の呼び出しが例外なら 503 で、Auth のユーザーを消さないこと。"""
        rdb, adb = _withdraw_dbs()
        rdb.rpc.side_effect = Exception('db down')
        resp = _call('post', '/api/members/me/withdraw', adb=adb, rdb=rdb, headers={'Authorization': reauth_header()})
        assert resp.status_code == 503
        rdb.auth.admin.delete_user.assert_not_called()


class TestDeleteAuthUserSafely:
    """delete_auth_user_safely（退会と再試行で共通の、Auth のユーザー削除の前の安全確認）。"""

    def _run(self, rdb, adb, allowed=''):
        """モックを差し替えて削除を試し、(結果, 記録した p_done の一覧) を返す。"""
        with patch.object(members, 'admin_supabase', rdb), member_auth(auth_sb(), adb, allowed):
            out = members.delete_auth_user_safely(UID_A)
        return out, _record_done(rdb)

    @pytest.mark.parametrize('email', [None, '', '   ', 3])
    def test_メールが取れなければ消さずに削除待ち(self, email):
        """最新の Auth 情報のメールが無い・空・空白・文字列でないなら、許可リストと照合できないので消さず pending になること。"""
        rdb, adb = _withdraw_dbs(auth_user={'id': UID_A, 'email': email})
        assert self._run(rdb, adb) == ('pending', [False])
        rdb.auth.admin.delete_user.assert_not_called()

    def test_ADMIN_ALLOWED_EMAILSのメールなら消さない(self):
        """最新のメールが ADMIN_ALLOWED_EMAILS にあれば（大文字小文字違いでも）消さず skipped_admin になること。"""
        rdb, adb = _withdraw_dbs(auth_user={'id': UID_A, 'email': 'Adm@Example.com'})
        assert self._run(rdb, adb, allowed='adm@example.com') == ('skipped_admin', [False])
        rdb.auth.admin.delete_user.assert_not_called()

    def test_admin_usersの管理者なら消さない(self):
        """is_admin_user が True なら消さず skipped_admin になること。"""
        rdb, adb = _withdraw_dbs(is_admin=True)
        assert self._run(rdb, adb) == ('skipped_admin', [False])
        rdb.auth.admin.delete_user.assert_not_called()

    @pytest.mark.parametrize('value', [None, [], 'false', 0])
    def test_管理者判定に失敗したら消さない(self, value):
        """is_admin_user の応答が True・False 以外なら消さず pending になること。"""
        rdb, adb = _withdraw_dbs(is_admin=value)
        assert self._run(rdb, adb) == ('pending', [False])
        rdb.auth.admin.delete_user.assert_not_called()

    def test_管理者判定の呼び出しが例外でも消さない(self):
        """is_admin_user の呼び出しが例外なら消さず pending になること。"""
        rdb, _ = _withdraw_dbs()
        adb = auth_db(admin_exc=RuntimeError('db down'))
        assert self._run(rdb, adb) == ('pending', [False])
        rdb.auth.admin.delete_user.assert_not_called()

    def test_取り直しでuser_not_foundなら消し済みとして完了(self):
        """最新の Auth 情報の取り直しが user_not_found なら、削除を呼ばずに done になること。"""
        rdb, adb = _withdraw_dbs(get_exc=_ApiErr(404, 'user_not_found'))
        assert self._run(rdb, adb) == ('done', [True])
        rdb.auth.admin.delete_user.assert_not_called()

    @pytest.mark.parametrize('exc', [_ApiErr(404, None), _ApiErr(404, 'other_code'), _ApiErr(500, None), RuntimeError('x')])
    def test_取り直しがuser_not_found以外の失敗なら削除待ち(self, exc):
        """取り直しが理由の分からない 404・別のコード・500・想定外の例外なら、消さず pending になること。"""
        rdb, adb = _withdraw_dbs(get_exc=exc)
        assert self._run(rdb, adb) == ('pending', [False])
        rdb.auth.admin.delete_user.assert_not_called()

    def test_取り直したユーザーのIDが違えば消さない(self):
        """取り直した Auth のユーザーの ID が違う（想定外の応答）なら、消さず pending になること。"""
        rdb, adb = _withdraw_dbs(auth_user={'id': UID_B, 'email': EMAIL_A})
        assert self._run(rdb, adb) == ('pending', [False])
        rdb.auth.admin.delete_user.assert_not_called()

    def test_削除がuser_not_foundなら完了(self):
        """削除が user_not_found なら done になること。"""
        rdb, adb = _withdraw_dbs(delete_exc=_ApiErr(404, 'user_not_found'))
        assert self._run(rdb, adb) == ('done', [True])

    def test_削除が理由の分からない404でもう一度取り直していなければ完了(self):
        """削除が理由の分からない 404 で、取り直すと user_not_found なら done になること。"""
        rdb, adb = _withdraw_dbs(delete_exc=_ApiErr(404, None))
        rdb.auth.admin.get_user_by_id.side_effect = [MagicMock(user={'id': UID_A, 'email': EMAIL_A}),
                                                     _ApiErr(404, 'user_not_found')]
        assert self._run(rdb, adb) == ('done', [True])

    def test_削除が理由の分からない404でまだいれば削除待ち(self):
        """削除が理由の分からない 404 で、取り直してもまだいるなら pending になること（user_not_found だけを成功扱いにする）。"""
        rdb, adb = _withdraw_dbs(delete_exc=_ApiErr(404, None))
        assert self._run(rdb, adb) == ('pending', [False])

    @pytest.mark.parametrize('exc', [_ApiErr(500, None), _ApiErr(403, 'not_admin'), RuntimeError('x')])
    def test_削除のそのほかの失敗は削除待ち(self, exc):
        """削除が 500・403・想定外の例外なら pending になること。"""
        rdb, adb = _withdraw_dbs(delete_exc=exc)
        assert self._run(rdb, adb) == ('pending', [False])
