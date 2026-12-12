"""セキュリティ強化のテスト。

- 管理者の許可リスト（ADMIN_ALLOWED_EMAILS）
- 管理者が入れる URL の形式検証（http:// か https:// のみ）
- Resend Webhook の署名検証（RESEND_WEBHOOK_SECRET）
本番には接続しない（Supabase はモック）。
"""
import base64
import hashlib
import hmac
import time
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient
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

# 変数の内容: PROTECTED_URL: 認証が必要なテスト用 API。
PROTECTED_URL = '/api/events/finances'
# 変数の内容: _FINANCE_ROWS: PROTECTED_URL が成功したときに返るはずの、固定した DB の応答。
_FINANCE_ROWS = [{'event_id': 'e1', 'sales': 1000}]


def _auth_sb(email):
    """get_user が指定メールのユーザーを返す Supabase のモックを作る。

    Args:
        email: ユーザーのメールアドレス

    Returns:
        モック
    """
    # 1. ユーザーを返すモックを組み立てる。
    sb = MagicMock()
    sb.auth.get_user.return_value.user = MagicMock(email=email, id='u1')
    return sb


class TestAdminAllowedEmails:
    """ADMIN_ALLOWED_EMAILS による管理者の絞り込み。"""

    def setup_method(self):
        """本物の require_auth を使うため上書きを消す。"""
        app.dependency_overrides.clear()

    def _get(self, sb):
        """モックの Supabase でログイン必須 API を呼ぶ。

        Args:
            sb: app.auth.supabase の代わりのモック

        Returns:
            レスポンス
        """
        # 1. 認証用の supabase と、API が読む DB の応答（admin_supabase）を固定して呼ぶ。
        # 変数の内容: db: events.py が使う admin_supabase の代わりのモック（財務の一覧として _FINANCE_ROWS を返す）。
        db = MagicMock()
        db.table.return_value.select.return_value.execute.return_value.data = _FINANCE_ROWS
        with patch('app.auth.supabase', sb), patch('app.routes.events.admin_supabase', db):
            return TestClient(app).get(PROTECTED_URL, headers={'Authorization': 'Bearer t'})

    def test_未設定なら制限なし(self, monkeypatch):
        """未設定のときはメールに関わらず 200 で本文が返る。"""
        monkeypatch.delenv('ADMIN_ALLOWED_EMAILS', raising=False)
        resp = self._get(_auth_sb('anyone@example.com'))
        assert resp.status_code == 200
        assert resp.json() == _FINANCE_ROWS

    @pytest.mark.parametrize('value', ['', '   '])
    def test_空文字や空白だけなら制限なし(self, monkeypatch, value):
        """空文字・空白だけは未設定と同じ扱いで 200。"""
        monkeypatch.setenv('ADMIN_ALLOWED_EMAILS', value)
        resp = self._get(_auth_sb('anyone@example.com'))
        assert resp.status_code == 200
        assert resp.json() == _FINANCE_ROWS

    @pytest.mark.parametrize('value', [',', ' , ,, ', ' ,'])
    def test_有効項目が0件なら全員拒否(self, monkeypatch, value):
        """値はあるが有効な項目が 0 件なら、誰でも 403（全員許可にしない）。"""
        monkeypatch.setenv('ADMIN_ALLOWED_EMAILS', value)
        resp = self._get(_auth_sb('anyone@example.com'))
        assert resp.status_code == 403
        assert resp.json() == {'detail': 'Forbidden'}

    def test_一覧にあれば通る_大文字小文字と空白は無視(self, monkeypatch):
        """一覧にあるメールは 200 で本文が返る（大文字小文字・空白は無視）。"""
        monkeypatch.setenv('ADMIN_ALLOWED_EMAILS', ' A@Example.com , b@example.com ')
        resp = self._get(_auth_sb('a@example.COM'))
        assert resp.status_code == 200
        assert resp.json() == _FINANCE_ROWS

    def test_一覧になければ403(self, monkeypatch):
        """一覧に無いメールは 403。"""
        monkeypatch.setenv('ADMIN_ALLOWED_EMAILS', 'a@example.com')
        assert self._get(_auth_sb('other@example.com')).status_code == 403

    def test_メールが取れなければ403(self, monkeypatch):
        """設定ありでメールが無いユーザーは 403。"""
        monkeypatch.setenv('ADMIN_ALLOWED_EMAILS', 'a@example.com')
        assert self._get(_auth_sb(None)).status_code == 403

    def test_optional_authも揃える(self, monkeypatch):
        """optional_auth も一覧に無ければ 403、あれば True。"""
        from fastapi import HTTPException
        from app.auth import optional_auth
        monkeypatch.setenv('ADMIN_ALLOWED_EMAILS', 'a@example.com')
        with patch('app.auth.supabase', _auth_sb('other@example.com')):
            with pytest.raises(HTTPException) as e:
                optional_auth('Bearer t')
            assert e.value.status_code == 403
        with patch('app.auth.supabase', _auth_sb('a@example.com')):
            assert optional_auth('Bearer t') is True


    def test_商品詳細の非公開プレビューは許可リストの管理者だけ(self, monkeypatch):
        """非公開商品の詳細は、許可リストの管理者なら 200、リスト外は 403、未ログインは 404。"""
        from fastapi.testclient import TestClient
        from app.main import app
        monkeypatch.setenv('ADMIN_ALLOWED_EMAILS', 'a@example.com')
        draft = {'id': 'p2', 'name': '非公開商品', 'is_published': False}

        def _sb():
            # 非公開フィルタ（is_published）を付けた検索は 0 件、付けない検索は 1 件になる商品モック。
            sb = MagicMock()
            eq_id = sb.table.return_value.select.return_value.eq.return_value
            eq_id.single.return_value.execute.return_value.data = draft
            eq_id.eq.return_value.single.return_value.execute.side_effect = Exception('not found')
            return sb

        client = TestClient(app)
        with patch('app.routes.products.admin_supabase', _sb()), \
             patch('app.auth.supabase', _auth_sb('a@example.com')):
            ok = client.get('/api/products/p2', headers={'Authorization': 'Bearer t'})
        assert ok.status_code == 200
        with patch('app.routes.products.admin_supabase', _sb()), patch('app.auth.supabase', _auth_sb('other@example.com')):
            ng = client.get('/api/products/p2', headers={'Authorization': 'Bearer t'})
        assert ng.status_code == 403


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
