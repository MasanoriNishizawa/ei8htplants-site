"""セキュリティ強化のテスト。

- 管理者の判定（admin_users・ADMIN_ALLOWED_EMAILS。未設定なら拒否。許可リストはメール確認済みが必須）と GET /api/admin/me
- 認証の応答の分け方（無効なトークン 401・権限なし 403・認証基盤や DB の障害 503・空の Bearer 401）
- 管理者が入れる URL の形式検証（http:// か https:// のみ）
- Resend Webhook の署名検証（RESEND_WEBHOOK_SECRET）
本番には接続しない（Supabase はモック）。
"""
import base64
import hashlib
import hmac
import logging
import time
from datetime import datetime, timezone
from unittest.mock import MagicMock, patch

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from gotrue.errors import AuthApiError, AuthInvalidJwtError, AuthRetryableError, AuthUnknownError
from pydantic import ValidationError

from app.main import app
from app.routes.collaborations import CollaborationBody
from app.routes.event_applications import ApplicationBody
from app.routes.events import EventBody
from app.routes.gallery import GalleryBody
from app.routes.media_appearances import MediaAppearanceBody
from app.routes.reserve import verify_svix_signature
from app.routes.stockists import StockistBody
from app.utils.urls import normalize_url
from tests._helpers import invalid_token_error

# 変数の内容: PROTECTED_URL: 認証が必要なテスト用 API。
PROTECTED_URL = '/api/events/finances'
# 変数の内容: _FINANCE_ROWS: PROTECTED_URL が成功したときに返るはずの、固定した DB の応答。
_FINANCE_ROWS = [{'event_id': 'e1', 'sales': 1000}]


# 変数の内容: _CONFIRMED_AT: メール確認済みのユーザーの email_confirmed_at（supabase-py では datetime で入る）。
_CONFIRMED_AT = datetime(2026, 1, 1, tzinfo=timezone.utc)


def _auth_sb(email, user_id='u1', confirmed=True):
    """get_user が指定メール・ID のユーザーを返す Supabase のモックを作る。

    Args:
        email: ユーザーのメールアドレス
        user_id: ユーザー ID
        confirmed: True ならメール確認済み（email_confirmed_at に日時）、False なら未確認（None）

    Returns:
        モック
    """
    # 1. ユーザーを返すモックを組み立てる（email_confirmed_at は確認済みなら日時、未確認なら None）。
    sb = MagicMock()
    sb.auth.get_user.return_value.user = MagicMock(
        email=email, id=user_id, email_confirmed_at=_CONFIRMED_AT if confirmed else None,
    )
    return sb


def _admin_db(user_ids=(), exc=None):
    """app.auth.admin_supabase の代わりに、admin_users の検索結果を返すモックを作る。

    Args:
        user_ids: admin_users に登録されているユーザー ID の一覧
        exc: 検索で投げる例外（表が無い・DB 障害の再現。指定したときは user_ids を無視）

    Returns:
        モック（table().select().eq(user_id).limit().execute().data が一致行のリストになる）
    """
    # 1. eq('user_id', X) で渡された ID が登録済みなら 1 行、なければ 0 行を返すようにする。
    db = MagicMock()

    def _eq(_col, value):
        """admin_users の user_id 検索（.eq）のモック。

        引数: _col - 列名（無視する） / value - 検索する user_id。
        戻り値: limit().execute() が、登録済みなら該当行・未登録なら空、exc 指定なら例外になる検索のモック。
        """
        # 変数の内容: q: limit().execute() の結果を持つ検索のモック。
        q = MagicMock()
        if exc is not None:
            q.limit.return_value.execute.side_effect = exc
        else:
            q.limit.return_value.execute.return_value.data = [{'user_id': value}] if value in user_ids else []
        return q

    db.table.return_value.select.return_value.eq.side_effect = _eq
    return db


class TestAdminAllowedEmails:
    """管理者の判定（admin_users と ADMIN_ALLOWED_EMAILS）。会員のトークンでは管理 API に入れない。"""

    def setup_method(self):
        """本物の require_admin（require_auth）を使うため上書きを消す。"""
        app.dependency_overrides.clear()

    def _get(self, sb, db=None, url=PROTECTED_URL):
        """モックの Supabase でログイン必須 API を呼ぶ。

        Args:
            sb: app.auth.supabase の代わりのモック（トークンの検証）
            db: app.auth.admin_supabase の代わりのモック（admin_users の検索）。省略時は登録 0 件
            url: 呼ぶ API

        Returns:
            レスポンス
        """
        # 1. 認証用の supabase・admin_users の検索・API が読む DB の応答（events の admin_supabase）を固定して呼ぶ。
        # 変数の内容: events_db: events.py が使う admin_supabase の代わりのモック（財務の一覧として _FINANCE_ROWS を返す）。
        events_db = MagicMock()
        events_db.table.return_value.select.return_value.execute.return_value.data = _FINANCE_ROWS
        with patch('app.auth.supabase', sb), patch('app.auth.admin_supabase', db or _admin_db()), \
                patch('app.routes.events.admin_supabase', events_db):
            return TestClient(app).get(url, headers={'Authorization': 'Bearer t'})

    def test_未設定でadmin_usersにも無ければ403(self, monkeypatch):
        """ADMIN_ALLOWED_EMAILS 未設定で admin_users にも無いユーザー（会員）は 403（全員許可にしない）。"""
        monkeypatch.delenv('ADMIN_ALLOWED_EMAILS', raising=False)
        resp = self._get(_auth_sb('member@example.com'))
        assert resp.status_code == 403
        assert resp.json() == {'detail': 'Forbidden'}

    @pytest.mark.parametrize('value', ['', '   ', ',', ' , ,, '])
    def test_空や有効項目0件でadmin_usersに無ければ403(self, monkeypatch, value):
        """空文字・空白だけ・有効項目 0 件は「一覧が空」で、admin_users にも無ければ 403。"""
        monkeypatch.setenv('ADMIN_ALLOWED_EMAILS', value)
        resp = self._get(_auth_sb('anyone@example.com'))
        assert resp.status_code == 403
        assert resp.json() == {'detail': 'Forbidden'}

    def test_admin_usersにあれば未設定でも通る(self, monkeypatch):
        """ADMIN_ALLOWED_EMAILS 未設定でも、admin_users にユーザー ID があれば 200 で本文が返る。"""
        monkeypatch.delenv('ADMIN_ALLOWED_EMAILS', raising=False)
        db = _admin_db(user_ids=('admin-1',))
        resp = self._get(_auth_sb('owner@example.com', user_id='admin-1'), db)
        assert resp.status_code == 200
        assert resp.json() == _FINANCE_ROWS
        # admin_users をトークンのユーザー ID で引いていること
        db.table.assert_called_with('admin_users')
        db.table.return_value.select.return_value.eq.assert_called_with('user_id', 'admin-1')

    def test_admin_usersに無い別のIDの会員は403(self, monkeypatch):
        """admin_users に別の人が登録されていても、自分の ID が無ければ 403。"""
        monkeypatch.delenv('ADMIN_ALLOWED_EMAILS', raising=False)
        resp = self._get(_auth_sb('member@example.com', user_id='member-1'), _admin_db(user_ids=('admin-1',)))
        assert resp.status_code == 403

    def test_一覧にあれば通る_大文字小文字と空白は無視(self, monkeypatch):
        """ADMIN_ALLOWED_EMAILS にあるメールは admin_users に無くても 200（移行のための互換）。"""
        monkeypatch.setenv('ADMIN_ALLOWED_EMAILS', ' A@Example.com , b@example.com ')
        resp = self._get(_auth_sb('a@example.COM'))
        assert resp.status_code == 200
        assert resp.json() == _FINANCE_ROWS

    def test_一覧になくadmin_usersにも無ければ403(self, monkeypatch):
        """一覧に無いメールで admin_users にも無ければ 403。"""
        monkeypatch.setenv('ADMIN_ALLOWED_EMAILS', 'a@example.com')
        assert self._get(_auth_sb('other@example.com')).status_code == 403

    def test_一覧になくてもadmin_usersにあれば通る(self, monkeypatch):
        """ADMIN_ALLOWED_EMAILS が設定されていても、admin_users にあれば 200（どちらか一方で管理者）。"""
        monkeypatch.setenv('ADMIN_ALLOWED_EMAILS', 'a@example.com')
        assert self._get(_auth_sb('other@example.com', user_id='admin-1'), _admin_db(user_ids=('admin-1',))).status_code == 200

    def test_メールが取れなければ403(self, monkeypatch):
        """設定ありでメールが無く、admin_users にも無いユーザーは 403。"""
        monkeypatch.setenv('ADMIN_ALLOWED_EMAILS', 'a@example.com')
        assert self._get(_auth_sb(None)).status_code == 403

    def test_admin_usersの障害時は一覧の人だけ通り_それ以外は503_ログは秘密を含まない(self, monkeypatch, caplog):
        """admin_users の検索が失敗したら、ADMIN_ALLOWED_EMAILS の人は 200、それ以外は 503（403 にしない）。

        エラーは型名だけログに残り、応答の detail は一般的な文言で例外の原文を含まない。
        """
        monkeypatch.setenv('ADMIN_ALLOWED_EMAILS', 'a@example.com')
        # 変数の内容: secret_text: 例外の文字列。ログにも応答にも出てはいけない値の代わり。
        secret_text = 'relation admin_users does not exist key=sk-should-not-leak'
        with caplog.at_level('ERROR', logger='app.auth'):
            ng = self._get(_auth_sb('other@example.com'), _admin_db(exc=RuntimeError(secret_text)))
        assert ng.status_code == 503
        assert ng.json() == {'detail': 'Service Unavailable'}
        assert secret_text not in ng.text
        assert 'admin_users' in caplog.text and 'RuntimeError' in caplog.text
        assert secret_text not in caplog.text
        ok = self._get(_auth_sb('a@example.com'), _admin_db(exc=RuntimeError(secret_text)))
        assert ok.status_code == 200

    def test_admin_usersの障害時に一覧も無ければ503で管理情報は返さない(self, monkeypatch):
        """admin_users が使えず ADMIN_ALLOWED_EMAILS も未設定なら 503（fail closed。管理情報は返さない）。"""
        monkeypatch.delenv('ADMIN_ALLOWED_EMAILS', raising=False)
        resp = self._get(_auth_sb('owner@example.com', user_id='admin-1'), _admin_db(exc=TimeoutError('db down')))
        assert resp.status_code == 503
        assert resp.json() == {'detail': 'Service Unavailable'}

    def test_許可リストにあってもメール未確認なら通さない(self, monkeypatch):
        """ADMIN_ALLOWED_EMAILS にあるメールでも、email_confirmed_at が空（未確認）なら admin_users に無い限り 403。"""
        monkeypatch.setenv('ADMIN_ALLOWED_EMAILS', 'a@example.com')
        resp = self._get(_auth_sb('a@example.com', confirmed=False))
        assert resp.status_code == 403
        assert resp.json() == {'detail': 'Forbidden'}

    def test_許可リストでメール未確認かつadmin_usersの障害なら503(self, monkeypatch):
        """未確認のため許可リストで通らず、admin_users も調べられなければ 503（管理情報は返さない）。"""
        monkeypatch.setenv('ADMIN_ALLOWED_EMAILS', 'a@example.com')
        resp = self._get(_auth_sb('a@example.com', confirmed=False), _admin_db(exc=RuntimeError('db down')))
        assert resp.status_code == 503

    def test_許可リストにあってもユーザーIDが取れなければ通さない(self, monkeypatch):
        """ADMIN_ALLOWED_EMAILS にあり確認済みでも、検証済みのユーザー ID が無ければ 403。"""
        monkeypatch.setenv('ADMIN_ALLOWED_EMAILS', 'a@example.com')
        assert self._get(_auth_sb('a@example.com', user_id=None)).status_code == 403

    def test_admin_usersならメール未確認でも通る(self, monkeypatch):
        """admin_users 経由はユーザー ID の一致だけで判定する（メール確認は問わない）。"""
        monkeypatch.delenv('ADMIN_ALLOWED_EMAILS', raising=False)
        resp = self._get(_auth_sb('owner@example.com', user_id='admin-1', confirmed=False), _admin_db(user_ids=('admin-1',)))
        assert resp.status_code == 200

    @pytest.mark.parametrize('confirmed_at, expected', [
        ('2026-01-01T00:00:00Z', 200),
        ('', 403),
        ('   ', 403),
        (None, 403),
    ], ids=['日時の文字列', '空文字', '空白だけ', 'None'])
    def test_dictの応答でもemail_confirmed_atの文字列で確認済みを判定する(self, monkeypatch, confirmed_at, expected):
        """get_user の user が dict（email_confirmed_at が ISO 形式の文字列）でも、空でなければ確認済みとして扱う。"""
        monkeypatch.setenv('ADMIN_ALLOWED_EMAILS', 'a@example.com')
        sb = MagicMock()
        sb.auth.get_user.return_value.user = {'id': 'u1', 'email': 'a@example.com', 'email_confirmed_at': confirmed_at}
        assert self._get(sb).status_code == expected

    def test_admin_usersの応答が想定外の形なら管理者にしない(self, monkeypatch):
        """data がリストでない（MagicMock など）ときは登録なし扱いで 403。"""
        monkeypatch.delenv('ADMIN_ALLOWED_EMAILS', raising=False)
        assert self._get(_auth_sb('x@example.com'), MagicMock()).status_code == 403

    @pytest.mark.parametrize('exc', [
        invalid_token_error(401),
        invalid_token_error(403),
        AuthApiError('invalid token', 401, None),
        AuthApiError('forbidden', 403, None),
        AuthApiError('invalid JWT', 400, 'bad_jwt'),
        AuthApiError('session not found', 403, 'session_not_found'),
        AuthApiError('session expired', 403, 'session_expired'),
        AuthApiError('user not found', 403, 'user_not_found'),
        AuthApiError('user not found', 404, 'user_not_found'),
        AuthApiError('banned', 403, 'user_banned'),
        AuthApiError('no authorization', 401, 'no_authorization'),
        AuthInvalidJwtError('Invalid JWT structure'),
    ], ids=['401_bad_jwt', '403_bad_jwt', '401_コードなし', '403_コードなし', '400_bad_jwt', 'session_not_found',
            'session_expired', '403_user_not_found', '404_user_not_found', 'user_banned', 'no_authorization',
            'InvalidJwt'])
    def test_Supabaseがトークンを無効と答えたら401でadmin_usersは見ない(self, monkeypatch, exc):
        """Supabase がトークンの無効・期限切れ・ユーザー削除を答えたら 401。メールや admin_users だけで管理者にしない。

        401 にするのは status 401・403 と、無効トークンを表すコード（bad_jwt・invalid_jwt・session_not_found・
        session_expired・user_not_found・user_banned・no_authorization）だけ。
        """
        monkeypatch.setenv('ADMIN_ALLOWED_EMAILS', 'a@example.com')
        sb = MagicMock()
        sb.auth.get_user.side_effect = exc
        db = _admin_db(user_ids=('u1',))
        resp = self._get(sb, db)
        assert resp.status_code == 401
        assert resp.json() == {'detail': 'Unauthorized'}
        db.table.assert_not_called()

    @pytest.mark.parametrize('exc', [
        AuthRetryableError('connect timeout secret-detail', 0),
        AuthRetryableError('bad gateway secret-detail', 502),
        AuthApiError('internal secret-detail', 500, None),
        AuthApiError('rate limited secret-detail', 429, 'over_request_rate_limit'),
        AuthApiError('rate limited secret-detail', 429, None),
        AuthApiError('timeout secret-detail', 408, None),
        AuthApiError('timeout secret-detail', 408, 'request_timeout'),
        AuthApiError('timeout secret-detail', 400, 'request_timeout'),
        AuthApiError('timeout secret-detail', 403, 'request_timeout'),
        AuthApiError('hook secret-detail', 500, 'hook_timeout'),
        AuthApiError('hook secret-detail', 422, 'hook_timeout_after_retry'),
        AuthApiError('unexpected secret-detail', 500, 'unexpected_failure'),
        AuthApiError('timeout secret-detail', 408, 'bad_jwt'),
        AuthApiError('server secret-detail', 500, 'user_not_found'),
        AuthApiError('bad request secret-detail', 400, None),
        AuthApiError('not found secret-detail', 404, None),
        AuthApiError('validation secret-detail', 422, 'validation_failed'),
        AuthApiError('conflict secret-detail', 409, 'conflict'),
        AuthUnknownError('not json secret-detail', ValueError('x')),
        RuntimeError('network secret-detail'),
        TimeoutError('timeout secret-detail'),
        ConnectionError('refused secret-detail'),
    ], ids=['接続エラー', '502', '500', '429_コードあり', '429_コードなし', '408_コードなし', '408_request_timeout',
            '400_request_timeout', '403_request_timeout', 'hook_timeout', 'hook_timeout_after_retry',
            'unexpected_failure', '408はbad_jwtでも障害', '500はuser_not_foundでも障害', '400_コードなし',
            '404_コードなし', '422_validation_failed', '409_conflict', '読めない応答', 'RuntimeError',
            'TimeoutError', 'ConnectionError'])
    def test_認証基盤の障害は503で原文を出さず管理情報も返さない(self, monkeypatch, caplog, exc):
        """Supabase Auth の障害（接続エラー・タイムアウト・5xx・408・429・一時障害のコード・想定外の例外）は 503。

        無効トークンと判断できない 4xx（コードの無い 400・404、validation_failed など）も保守的に 503 にする。

        正常な管理者を障害のたびにログアウトさせない（401 にしない）。許可リストにあっても管理情報は返さない（fail closed）。
        応答の detail は一般的な文言で、ログにも応答にも例外の原文は出さない。
        """
        monkeypatch.setenv('ADMIN_ALLOWED_EMAILS', 'a@example.com')
        sb = MagicMock()
        sb.auth.get_user.side_effect = exc
        db = _admin_db(user_ids=('u1',))
        with caplog.at_level(logging.DEBUG, logger='app.auth'):
            resp = self._get(sb, db)
        assert resp.status_code == 503
        assert resp.json() == {'detail': 'Service Unavailable'}
        assert 'secret-detail' not in resp.text
        assert 'secret-detail' not in caplog.text
        assert type(exc).__name__ in caplog.text
        db.table.assert_not_called()

    def test_障害のログには型名とステータスとエラーコードだけを残す(self, monkeypatch, caplog):
        """408 request_timeout の障害では、ログに型名・status・code を残し、例外のメッセージは残さない。"""
        # 1. 許可リストにある人のトークンを確かめる途中で、Supabase Auth が 408 request_timeout を返すようにする。
        monkeypatch.setenv('ADMIN_ALLOWED_EMAILS', 'a@example.com')
        # 変数の内容: sb: get_user が 408 request_timeout の例外を投げる Supabase のモック。
        sb = MagicMock()
        sb.auth.get_user.side_effect = AuthApiError('timeout secret-detail', 408, 'request_timeout')
        # 2. API を呼び、503 とログの中身を確かめる。
        with caplog.at_level(logging.DEBUG, logger='app.auth'):
            # 変数の内容: resp: 管理者だけの API の応答。
            resp = self._get(sb)
        assert resp.status_code == 503
        assert 'AuthApiError(status=408, code=request_timeout)' in caplog.text
        assert 'secret-detail' not in caplog.text

    @pytest.mark.parametrize('header', ['Bearer ', 'Bearer    ', 'Bearer \t '])
    def test_空のBearerはSupabaseを呼ばずに401(self, header):
        """'Bearer ' だけ・空白だけのヘッダーは、get_user を呼ぶ前に 401（require_auth・optional_auth・require_member）。"""
        from app.auth import optional_auth, require_auth, require_member
        sb = _auth_sb('a@example.com')
        with patch('app.auth.supabase', sb):
            for dep in (require_auth, optional_auth, require_member):
                with pytest.raises(HTTPException) as e:
                    dep(header)
                assert e.value.status_code == 401
        sb.auth.get_user.assert_not_called()

    def test_トークンの前後の空白は除いてSupabaseに渡す(self, monkeypatch):
        """'Bearer  tok ' のような前後の空白は除き、トークン本体だけで get_user を呼ぶ。"""
        from app.auth import require_member
        sb = _auth_sb('member@example.com', user_id='member-1')
        with patch('app.auth.supabase', sb):
            require_member('Bearer  tok ')
        sb.auth.get_user.assert_called_once_with('tok')

    def test_optional_authもadmin_usersの障害は503で非公開データを返さない(self, monkeypatch):
        """optional_auth で、許可リストに無く admin_users を調べられないときは False（公開扱い）ではなく 503。"""
        from app.auth import optional_auth
        monkeypatch.delenv('ADMIN_ALLOWED_EMAILS', raising=False)
        with patch('app.auth.supabase', _auth_sb('owner@example.com', user_id='admin-1')), \
                patch('app.auth.admin_supabase', _admin_db(exc=RuntimeError('db down'))):
            with pytest.raises(HTTPException) as e:
                optional_auth('Bearer t')
        assert e.value.status_code == 503

    def test_require_memberは認証基盤の障害なら503(self, monkeypatch):
        """require_member も、Supabase Auth の障害は 401 ではなく 503。"""
        from app.auth import require_member
        sb = MagicMock()
        sb.auth.get_user.side_effect = AuthRetryableError('timeout', 0)
        with patch('app.auth.supabase', sb), pytest.raises(HTTPException) as e:
            require_member('Bearer t')
        assert e.value.status_code == 503

    def test_admin_meは障害なら503(self, monkeypatch):
        """GET /api/admin/me: admin_users の障害で確かめられず許可リストにも無ければ 503（管理画面は再試行画面にする）。"""
        monkeypatch.delenv('ADMIN_ALLOWED_EMAILS', raising=False)
        resp = self._get(_auth_sb('owner@example.com', user_id='admin-1'), _admin_db(exc=RuntimeError('db down')), url='/api/admin/me')
        assert resp.status_code == 503
        assert resp.json() == {'detail': 'Service Unavailable'}

    def test_admin_meは管理者なら200で会員は403で未ログインは401(self, monkeypatch):
        """GET /api/admin/me: 管理者は {'ok': True}、会員は 403、ヘッダーなしは 401。"""
        monkeypatch.delenv('ADMIN_ALLOWED_EMAILS', raising=False)
        db = _admin_db(user_ids=('admin-1',))
        ok = self._get(_auth_sb('owner@example.com', user_id='admin-1'), db, url='/api/admin/me')
        assert ok.status_code == 200
        assert ok.json() == {'ok': True}
        assert ok.headers['Cache-Control'] == 'no-store'
        ng = self._get(_auth_sb('member@example.com', user_id='member-1'), db, url='/api/admin/me')
        assert ng.status_code == 403
        assert TestClient(app).get('/api/admin/me').status_code == 401

    def test_optional_authは会員ならFalseで管理者ならTrue(self, monkeypatch):
        """optional_auth は会員（管理者でない有効なトークン）なら 403 ではなく False、管理者なら True。"""
        from app.auth import optional_auth
        monkeypatch.setenv('ADMIN_ALLOWED_EMAILS', 'a@example.com')
        with patch('app.auth.supabase', _auth_sb('other@example.com')), patch('app.auth.admin_supabase', _admin_db()):
            assert optional_auth('Bearer t') is False
        with patch('app.auth.supabase', _auth_sb('a@example.com')), patch('app.auth.admin_supabase', _admin_db()):
            assert optional_auth('Bearer t') is True
        monkeypatch.delenv('ADMIN_ALLOWED_EMAILS', raising=False)
        with patch('app.auth.supabase', _auth_sb('owner@example.com', user_id='admin-1')), \
                patch('app.auth.admin_supabase', _admin_db(user_ids=('admin-1',))):
            assert optional_auth('Bearer t') is True

    def test_require_memberは管理者かどうかに関わらず有効なトークンを通す(self, monkeypatch):
        """require_member / optional_member は有効なトークンならユーザー情報を返し、admin_users は見ない。"""
        from fastapi import HTTPException
        from app.auth import optional_member, require_member
        monkeypatch.delenv('ADMIN_ALLOWED_EMAILS', raising=False)
        db = _admin_db()
        with patch('app.auth.supabase', _auth_sb('member@example.com', user_id='member-1')), patch('app.auth.admin_supabase', db):
            assert require_member('Bearer t') == {'id': 'member-1', 'email': 'member@example.com', 'email_confirmed': True}
            assert optional_member('Bearer t') == {'id': 'member-1', 'email': 'member@example.com', 'email_confirmed': True}
            assert optional_member(None) is None
            with pytest.raises(HTTPException) as e:
                require_member(None)
            assert e.value.status_code == 401
        db.table.assert_not_called()

    def test_商品詳細の非公開プレビューは管理者だけ(self, monkeypatch):
        """非公開商品の詳細は、管理者なら 200、会員（管理者でない有効なトークン）は公開扱いで 404。"""
        monkeypatch.setenv('ADMIN_ALLOWED_EMAILS', 'a@example.com')
        # 変数の内容: draft: DB にある非公開の商品 1 件（管理者だけが見られる）。
        draft = {'id': 'p2', 'name': '非公開商品', 'is_published': False}

        def _sb():
            """products.py が使う admin_supabase の代わりに、非公開の商品 1 件を返すモックを作る。

            非公開フィルタ（.eq('is_published', True)）を付けた検索は 0 件（PGRST116 の例外）、
            付けない検索（管理者向け）は draft の 1 件になるようにする。

            Returns:
                商品の検索のモック
            """
            # 1. 0 件を表す PostgREST の例外を作る道具を読み込む。
            from tests._helpers import not_found_error
            # 変数の内容: sb: products.py の admin_supabase の代わりのモック。
            sb = MagicMock()
            # 変数の内容: eq_id: table().select().eq('id', …) までの検索のモック（ここから先で分かれる）。
            eq_id = sb.table.return_value.select.return_value.eq.return_value
            # 2. フィルタを付けない検索（.single()）は非公開の商品を返す。
            eq_id.single.return_value.execute.return_value.data = draft
            # 3. 非公開フィルタを付けた検索（.eq().single()）は 0 件の例外にする。
            eq_id.eq.return_value.single.return_value.execute.side_effect = not_found_error()
            return sb

        client = TestClient(app)
        with patch('app.routes.products.admin_supabase', _sb()), patch('app.auth.admin_supabase', _admin_db()), \
             patch('app.auth.supabase', _auth_sb('a@example.com')):
            ok = client.get('/api/products/p2', headers={'Authorization': 'Bearer t'})
        assert ok.status_code == 200
        with patch('app.routes.products.admin_supabase', _sb()), patch('app.auth.admin_supabase', _admin_db()), \
             patch('app.auth.supabase', _auth_sb('member@example.com', user_id='member-1')):
            ng = client.get('/api/products/p2', headers={'Authorization': 'Bearer t'})
        assert ng.status_code == 404


class TestUrlValidation:
    """URL の形式検証。"""

    @pytest.mark.parametrize('bad', ['javascript:alert(1)', 'data:text/html,x', 'ftp://x', '//evil.example', '/rel', 'http://', 'https://a b', 'JavaScript:alert(1)',
                                     'https://', 'https://?x=1', 'https:///x', 'http://#a', 'https://exa\u3000mple.com', 'https://a.example/\u00a0x', 'https://a.example/\u2003x', 'https://a.example/\x85x', 'https://a.example:99999999/'])
    def test_危険な形は拒否(self, bad):
        """http(s) 以外は ValueError。"""
        with pytest.raises(ValueError):
            normalize_url(bad)

    def test_httpとhttpsと空(self):
        """http・https は通り、空は None。"""
        assert normalize_url('https://a.example/x') == 'https://a.example/x'
        assert normalize_url(' http://a.example ') == 'http://a.example'
        assert normalize_url('') is None
        assert normalize_url(None) is None
        # 大文字のスキームは許可のまま
        assert normalize_url('HTTPS://A.example/x') == 'HTTPS://A.example/x'

    def test_相対パスは許可指定のときだけ(self):
        """allow_relative のときだけ '/' 始まりを許す（'//' は不可）。"""
        assert normalize_url('/img/a.png', allow_relative=True) == '/img/a.png'
        with pytest.raises(ValueError):
            normalize_url('//evil.example', allow_relative=True)

    def test_各モデルが危険なURLを拒否(self):
        """各入力モデルが javascript: を 422 相当（ValidationError）にする。"""
        bad = 'javascript:alert(1)'
        with pytest.raises(ValidationError):
            EventBody(name='e', start_date='2026-01-01', location='l', official_url=bad)
        with pytest.raises(ValidationError):
            ApplicationBody(name='e', start_date='2026-01-01', location='l', official_url=bad)
        with pytest.raises(ValidationError):
            StockistBody(name='s', url=bad)
        with pytest.raises(ValidationError):
            MediaAppearanceBody(title='t', youtube_url=bad)
        with pytest.raises(ValidationError):
            GalleryBody(url=bad)
        with pytest.raises(ValidationError):
            CollaborationBody(title='t', video_url=bad)
        with pytest.raises(ValidationError):
            CollaborationBody(title='t', image_url=bad)

    def test_各モデルが正しいURLと空を受け付ける(self):
        """https は通り、空文字は None になる。"""
        ok = 'https://example.com/a'
        assert EventBody(name='e', start_date='2026-01-01', location='l', official_url=ok).official_url == ok
        assert EventBody(name='e', start_date='2026-01-01', location='l', official_url='').official_url is None
        assert ApplicationBody(name='e', start_date='2026-01-01', location='l', official_url='').official_url is None
        assert StockistBody(name='s', url='').url is None
        assert MediaAppearanceBody(title='t', youtube_url=ok).youtube_url == ok
        assert GalleryBody(url='/img/a.png').url == '/img/a.png'
        assert CollaborationBody(title='t', video_url='', image_url='/a.png').image_url == '/a.png'


# 変数の内容: _SECRET_RAW / _SECRET: テスト用の Webhook 秘密の鍵（生）と 'whsec_' 付きの値。
_SECRET_RAW = b'0123456789abcdef0123456789abcdef'
_SECRET = 'whsec_' + base64.b64encode(_SECRET_RAW).decode()
# 変数の内容: _BODY: テスト用の Webhook 本文（配信失敗）。
_BODY = b'{"type":"email.failed","data":{"email_id":"mail-1"}}'


def _sign(body: bytes, ts: int, msg_id: str = 'msg_1') -> str:
    """Svix 形式の署名ヘッダー値を作る。

    Args:
        body: 本文
        ts: タイムスタンプ（UNIX 秒）
        msg_id: svix-id

    Returns:
        'v1,<base64>' の文字列
    """
    # 1. '{id}.{ts}.{body}' の HMAC-SHA256 を base64 にする。
    digest = hmac.new(_SECRET_RAW, f'{msg_id}.{ts}.'.encode() + body, hashlib.sha256).digest()
    return 'v1,' + base64.b64encode(digest).decode()


class TestResendWebhookSignature:
    """Resend Webhook の署名検証。"""

    def _post(self, headers):
        """Webhook を送る（DB はモック）。

        Args:
            headers: 追加するヘッダー

        Returns:
            (レスポンス, admin_supabase のモック)
        """
        # 1. DB をモックして本文を送る。
        sb = MagicMock()
        with patch('app.routes.reserve.admin_supabase', sb):
            resp = TestClient(app).post('/api/reserve/webhook/resend', content=_BODY,
                                        headers={'content-type': 'application/json', **headers})
        return resp, sb

    def test_未設定なら署名なしでも通る(self, monkeypatch):
        """RESEND_WEBHOOK_SECRET 未設定なら従来どおり 200 で処理する。"""
        monkeypatch.delenv('RESEND_WEBHOOK_SECRET', raising=False)
        resp, sb = self._post({})
        assert resp.status_code == 200
        sb.table.return_value.update.assert_called_once_with({'email_failed': True})

    def test_正しい署名は通る(self, monkeypatch):
        """正しい署名は 200 で処理される。"""
        monkeypatch.setenv('RESEND_WEBHOOK_SECRET', _SECRET)
        ts = int(time.time())
        resp, sb = self._post({'svix-id': 'msg_1', 'svix-timestamp': str(ts), 'svix-signature': _sign(_BODY, ts)})
        assert resp.status_code == 200
        sb.table.return_value.update.assert_called_once_with({'email_failed': True})

    def test_誤った署名は401(self, monkeypatch):
        """署名が違えば 401 で DB を更新しない。"""
        monkeypatch.setenv('RESEND_WEBHOOK_SECRET', _SECRET)
        ts = int(time.time())
        resp, sb = self._post({'svix-id': 'msg_1', 'svix-timestamp': str(ts), 'svix-signature': 'v1,AAAA'})
        assert resp.status_code == 401
        sb.table.assert_not_called()

    def test_ヘッダーなしは401(self, monkeypatch):
        """設定ありでヘッダーが無ければ 401。"""
        monkeypatch.setenv('RESEND_WEBHOOK_SECRET', _SECRET)
        resp, sb = self._post({})
        assert resp.status_code == 401
        sb.table.assert_not_called()

    def test_古いタイムスタンプは401(self, monkeypatch):
        """署名が正しくても 5 分より古ければ 401。"""
        monkeypatch.setenv('RESEND_WEBHOOK_SECRET', _SECRET)
        ts = int(time.time()) - 601
        resp, _ = self._post({'svix-id': 'msg_1', 'svix-timestamp': str(ts), 'svix-signature': _sign(_BODY, ts)})
        assert resp.status_code == 401

    def test_本文が改ざんされたら401(self, monkeypatch):
        """別の本文の署名は 401。"""
        monkeypatch.setenv('RESEND_WEBHOOK_SECRET', _SECRET)
        ts = int(time.time())
        resp, _ = self._post({'svix-id': 'msg_1', 'svix-timestamp': str(ts), 'svix-signature': _sign(b'{}', ts)})
        assert resp.status_code == 401

    def test_300秒ちょうどは通り301秒は通らない(self):
        """許容の境界。300 秒のずれは通り、301 秒は拒否。"""
        now = 1_800_000_000
        for delta, expected in ((300, True), (-300, True), (301, False), (-301, False)):
            ts = now - delta
            assert verify_svix_signature(_SECRET, _BODY, 'msg_1', str(ts), _sign(_BODY, ts), now=now) is expected

    @pytest.mark.parametrize('secret', ['whsec_', 'whsec_!!!!', 'whsec_abc', 'whsec_ab cd', 'whsec_AAAA\nBBBB'])
    def test_不正な秘密の値は空の鍵で検証せず401(self, monkeypatch, secret, caplog):
        """接頭辞だけ・不正な Base64 のときは、空の鍵で作った署名でも 401。ログに警告（秘密の値は出さない）。"""
        monkeypatch.setenv('RESEND_WEBHOOK_SECRET', secret)
        ts = int(time.time())
        # 空の鍵で作った「正しそうに見える」署名を送っても通らないことを確かめる。
        digest = hmac.new(b'', f'msg_1.{ts}.'.encode() + _BODY, hashlib.sha256).digest()
        sig = 'v1,' + base64.b64encode(digest).decode()
        with caplog.at_level('WARNING'):
            resp, sb = self._post({'svix-id': 'msg_1', 'svix-timestamp': str(ts), 'svix-signature': sig})
        assert resp.status_code == 401
        sb.table.assert_not_called()
        assert 'RESEND_WEBHOOK_SECRET' in caplog.text
        assert secret not in caplog.text

    @pytest.mark.parametrize('ts', ['9' * 400, '9' * 13, '1e9', '-1', '+5', '12 3', '0x10', '1.5'])
    def test_時刻ヘッダーの形が不正なら500にならず401(self, monkeypatch, ts):
        """巨大な数・符号・全角数字などでも例外にならず 401。"""
        monkeypatch.setenv('RESEND_WEBHOOK_SECRET', _SECRET)
        resp, sb = self._post({'svix-id': 'msg_1', 'svix-timestamp': ts, 'svix-signature': 'v1,AAAA'})
        assert resp.status_code == 401
        sb.table.assert_not_called()

    def test_全角数字の時刻は関数で拒否(self):
        """全角数字は int() で読めてしまうので、形の検証で False にする（HTTP ヘッダーには入れられないため関数で確かめる）。"""
        assert verify_svix_signature(_SECRET, _BODY, 'msg_1', '１７００００００００', 'v1,AAAA') is False

    def test_Svixの公式の署名例と一致する(self):
        """Svix の公式ライブラリのテストにある固定の値（鍵・id・時刻・本文・署名）と一致する。"""
        secret = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw'
        body = b'{"test": 2432232314}'
        msg_id = 'msg_p5jXN8AQM9LWM0D4loKWxJek'
        ts = 1614265330
        sig = 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE='
        assert verify_svix_signature(secret, body, msg_id, str(ts), sig, now=ts) is True
        # 本文を 1 文字変えると不一致
        assert verify_svix_signature(secret, b'{"test": 2432232315}', msg_id, str(ts), sig, now=ts) is False

    def test_複数署名がHTTP経由でも通る(self, monkeypatch):
        """svix-signature に複数並び、どれかが合えば HTTP でも 200（合うものが無ければ 401）。"""
        monkeypatch.setenv('RESEND_WEBHOOK_SECRET', _SECRET)
        ts = int(time.time())
        headers = {'svix-id': 'msg_1', 'svix-timestamp': str(ts), 'svix-signature': 'v1,AAAA v2,BBBB ' + _sign(_BODY, ts)}
        resp, sb = self._post(headers)
        assert resp.status_code == 200
        sb.table.return_value.update.assert_called_once_with({'email_failed': True})
        resp, sb = self._post({**headers, 'svix-signature': 'v1,AAAA v1,BBBB'})
        assert resp.status_code == 401
        sb.table.assert_not_called()

    def test_複数署名のどれかが合えば通る(self):
        """'v1,xxx v1,yyy' の形で、どれかが正しければ True。"""
        ts = int(time.time())
        header = 'v1,AAAA ' + _sign(_BODY, ts)
        assert verify_svix_signature(_SECRET, _BODY, 'msg_1', str(ts), header) is True
        assert verify_svix_signature(_SECRET, _BODY, 'msg_1', 'abc', header) is False


class TestAcceptValidatesBeforeStateChange:
    """出店確定（accept）は、状態を変える前に応募の内容を検証する。"""

    def setup_method(self):
        """認証を差し替える（管理者として扱う）。"""
        from tests._helpers import as_admin
        # 変数の内容: self._admin: as_admin のコンテキスト（teardown で閉じる）。
        self._admin = as_admin()
        self._admin.__enter__()

    def teardown_method(self):
        """認証の差し替えを戻す。"""
        self._admin.__exit__(None, None, None)

    def test_旧データの不正なURLは状態を変えず422(self):
        """official_url が不正な応募は 422 と日本語の説明を返し、_claim（状態変更）・events への書き込みをしない。"""
        # 変数の内容: row: DB から読んだ（旧データの）応募の行。official_url が javascript: になっている。
        row = {'id': 'a1', 'status': 'applied', 'name': 'e', 'start_date': '2026-01-01', 'end_date': None,
               'time': None, 'location': 'l', 'address': None, 'official_url': 'javascript:alert(1)', 'brands': []}
        db = MagicMock()
        with patch('app.routes.event_applications._load', return_value=row), \
                patch('app.routes.event_applications._claim') as claim, \
                patch('app.routes.event_applications.admin_supabase', db):
            resp = TestClient(app).post('/api/event-applications/a1/accept')
        assert resp.status_code == 422
        assert resp.json()['detail'] == '公式サイトの URL の形が正しくありません。応募の編集で直してください'
        claim.assert_not_called()
        db.table.assert_not_called()
