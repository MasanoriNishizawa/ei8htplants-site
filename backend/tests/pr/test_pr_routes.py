"""広報部エージェントの API（/api/pr/...・/api/cron/pr-daily）のテスト。

- 認証: 未ログイン 401・会員（admin_users に無い）403、cron は合言葉（CRON_SECRET）
- 入力の厳密な検証（枠外の値・余分なフィールドは 422）
- 編集・採用・却下の状態の条件、記事の下書き化の応答、手動の生成の応答、状態の表示
- cron の dry_run は Gemini と DB の書き込みを触らない。鍵が無ければ 503、全部失敗なら 502
本番・外部には接続しない（Supabase は FakeDB・MagicMock、Gemini は差し替え）。
"""
from datetime import datetime, timezone
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from app.auth import require_admin
from app.main import app
from app.services.pr import gemini_client as G
from tests.pr._fakes import FakeDB, material_tables, use_db

# 変数の内容: client: テスト用の API クライアント、PID: 提案の ID の例。
client = TestClient(app)
PID = '6f1c2f0e-1111-4a5b-9c3d-000000000001'
# 変数の内容: CRON_HEADERS: 正しい合言葉のヘッダー。
CRON_HEADERS = {'Authorization': 'Bearer test-cron-secret'}


@pytest.fixture
def admin():
    """管理者としてログインしている扱いにする（require_admin を差し替える）。

    Yields:
        なし
    """
    # 1. 差し替えて、終わったら戻す
    app.dependency_overrides[require_admin] = lambda: {'id': 'admin-1', 'email': 'a@example.com', 'email_confirmed': True}
    yield
    app.dependency_overrides.pop(require_admin, None)


def _proposal(**kw) -> dict:
    """提案の行を作る。

    Args:
        **kw: 上書きする列

    Returns:
        提案の行
    """
    # 1. 既定の X の提案
    return {'id': PID, 'target_date': '2026-12-17', 'channel': 'x', 'brand': 'hue', 'title': '題', 'body': '本文',
            'hashtags': [], 'status': 'proposed', 'article_id': None, 'updated_at': '2026-12-17T01:00:00+00:00', **kw}


class TestAuth:
    """認証。"""

    def setup_method(self):
        """本物の require_admin を使うため、上書きを消す。"""
        app.dependency_overrides.clear()

    @pytest.mark.parametrize('method,url', [
        ('get', '/api/pr/proposals'), ('get', '/api/pr/runs'), ('get', '/api/pr/status'),
        ('post', '/api/pr/generate'), ('patch', f'/api/pr/proposals/{PID}'),
        ('post', f'/api/pr/proposals/{PID}/adopt'), ('post', f'/api/pr/proposals/{PID}/make-article'),
    ])
    def test_未ログインは401(self, method, url):
        """Authorization ヘッダーが無ければ 401。"""
        assert getattr(client, method)(url).status_code == 401

    def test_会員は403(self, monkeypatch):
        """有効なトークンでも admin_users に無い会員は 403。"""
        monkeypatch.delenv('ADMIN_ALLOWED_EMAILS', raising=False)
        sb = MagicMock()
        sb.auth.get_user.return_value.user = MagicMock(email='m@example.com', id='member-1',
                                                       email_confirmed_at=datetime(2026, 1, 1, tzinfo=timezone.utc))
        db = MagicMock()
        db.table.return_value.select.return_value.eq.return_value.limit.return_value.execute.return_value.data = []
        with patch('app.auth.supabase', sb), patch('app.auth.admin_supabase', db):
            resp = client.get('/api/pr/status', headers={'Authorization': 'Bearer t'})
        assert resp.status_code == 403

    def test_cronは合言葉が無ければ401で違えば401(self):
        """cron の API は合言葉が無い・違うと 401。"""
        with patch('app.routes.cron.CRON_SECRET', 'test-cron-secret'):
            assert client.post('/api/cron/pr-daily').status_code == 401
            assert client.post('/api/cron/pr-daily', headers={'Authorization': 'Bearer wrong'}).status_code == 401

    def test_cronは合言葉が未設定なら503(self):
        """CRON_SECRET が未設定なら 503。"""
        with patch('app.routes.cron.CRON_SECRET', ''):
            assert client.post('/api/cron/pr-daily', headers=CRON_HEADERS).status_code == 503


class TestProposals:
    """提案の一覧・編集・採用・却下。"""

    def test_一覧の絞り込み(self, admin):
        """status・brand・channel・date で絞り込み、列は許可リストで読む。"""
        db = FakeDB({'pr_proposals': [_proposal()]})
        with use_db(db):
            resp = client.get('/api/pr/proposals?status=proposed&brand=hue&channel=x&date=2026-12-17')
        assert resp.status_code == 200 and resp.json()[0]['id'] == PID
        q = db.queries('pr_proposals')[0]
        assert '*' not in q.arg_of('select')[0]
        assert ('status', 'proposed') in [o[1] for o in q.ops if o[0] == 'eq']
        assert resp.headers['cache-control'] == 'no-store'

    @pytest.mark.parametrize('qs', ['status=published', 'brand=other', 'channel=tiktok', 'date=2026-13-40', 'date=yesterday'])
    def test_一覧の枠外の値は422(self, admin, qs):
        """許可しない値は 422。"""
        with use_db(FakeDB({'pr_proposals': []})):
            assert client.get(f'/api/pr/proposals?{qs}').status_code == 422

    def test_編集で編集したかを立てる(self, admin):
        """題・本文・ハッシュタグを変えると edited=true にし、状態の条件つきで更新する。"""
        db = FakeDB({'pr_proposals': lambda q: [_proposal(edited=True, body='新しい本文')] if 'update' in q.op_names() else [_proposal()]})
        with use_db(db):
            resp = client.patch(f'/api/pr/proposals/{PID}', json={'body': '新しい本文', 'hashtags': ['#植物']})
        assert resp.status_code == 200
        upd = [q for q in db.queries('pr_proposals') if 'update' in q.op_names()][0]
        values = upd.arg_of('update')[0]
        assert values['edited'] is True and values['body'] == '新しい本文' and values['hashtags'] == ['植物']
        assert upd.arg_of('in_') == ('status', ['proposed', 'adopted', 'rejected'])

    @pytest.mark.parametrize('body', [{}, {'body': ''}, {'body': '   '}, {'status': 'adopted'}, {'title': 'a' * 61}, {'body': 'x', 'publish': True}])
    def test_編集の入力の検証(self, admin, body):
        """空・空白だけ・余分なフィールド・長すぎる題は 422。"""
        with use_db(FakeDB({'pr_proposals': [_proposal()]})):
            assert client.patch(f'/api/pr/proposals/{PID}', json=body).status_code == 422

    def test_編集のチャンネルの上限(self, admin):
        """X の本文が重み付き 280 を超えたら 422。"""
        with use_db(FakeDB({'pr_proposals': [_proposal()]})):
            assert client.patch(f'/api/pr/proposals/{PID}', json={'body': 'あ' * 141}).status_code == 422

    def test_記事にした提案は変えられない(self, admin):
        """drafted の提案は条件つき更新で 0 行になり 409。"""
        db = FakeDB({'pr_proposals': lambda q: [] if 'update' in q.op_names() else [_proposal(status='drafted')]})
        with use_db(db):
            assert client.post(f'/api/pr/proposals/{PID}/adopt').status_code == 409
            assert client.post(f'/api/pr/proposals/{PID}/reject', json={'reason': '合わない'}).status_code == 409

    def test_却下の理由は任意(self, admin):
        """本文なしでも却下でき、理由は 200 文字まで。"""
        db = FakeDB({'pr_proposals': lambda q: [_proposal(status='rejected')]})
        with use_db(db):
            assert client.post(f'/api/pr/proposals/{PID}/reject').status_code == 200
            assert client.post(f'/api/pr/proposals/{PID}/reject', json={'reason': 'a' * 201}).status_code == 422

    def test_無い提案は404でIDの形が違えば422(self, admin):
        """無い提案は 404、UUID でない ID は 422。"""
        with use_db(FakeDB({'pr_proposals': []})):
            assert client.post(f'/api/pr/proposals/{PID}/adopt').status_code == 404
            assert client.post('/api/pr/proposals/not-a-uuid/adopt').status_code == 422


class TestMakeArticleApi:
    """記事の下書き化の API。"""

    def test_記事の提案から下書きを作る(self, admin):
        """{'article_id', 'created'} を返す。"""
        rows = [_proposal(channel='article', title='冬の記事', body='## 見出し\n\n段落です。')]
        db = FakeDB({'pr_proposals': rows}, rpc=lambda n, p: {'article_id': 'art-1', 'created': True})
        with use_db(db):
            resp = client.post(f'/api/pr/proposals/{PID}/make-article')
        assert resp.status_code == 200 and resp.json() == {'article_id': 'art-1', 'created': True}

    def test_SNSの提案は400(self, admin):
        """article 以外の提案は 400。"""
        with use_db(FakeDB({'pr_proposals': [_proposal()]})):
            assert client.post(f'/api/pr/proposals/{PID}/make-article').status_code == 400

    def test_却下済みは409(self, admin):
        """却下済みの記事の提案は 409。"""
        with use_db(FakeDB({'pr_proposals': [_proposal(channel='article', status='rejected')]})):
            assert client.post(f'/api/pr/proposals/{PID}/make-article').status_code == 409

    def test_記事の形でない本文は422(self, admin):
        """見出しだけの本文は 422。"""
        with use_db(FakeDB({'pr_proposals': [_proposal(channel='article', body='## 見出しだけ')]})):
            assert client.post(f'/api/pr/proposals/{PID}/make-article').status_code == 422


class TestGenerateApi:
    """手動の追加生成の API。"""

    _BODY = {'request_id': '33333333-3333-3333-3333-333333333333', 'brands': ['hue']}

    def test_鍵が無ければ503で何もしない(self, admin):
        """PR_GEMINI_API_KEY が未設定なら 503（GEMINI_API_KEY には切り替えない）。"""
        db = FakeDB(material_tables())
        with use_db(db), patch('app.routes.pr.PR_GEMINI_API_KEY', ''), patch('app.config.GEMINI_API_KEY', 'chat-key'):
            assert client.post('/api/pr/generate', json=self._BODY).status_code == 503
        assert not db.rpcs and not db.executed

    @pytest.mark.parametrize('body', [{}, {'request_id': 'x'}, {'request_id': '33333333-3333-3333-3333-333333333333', 'brands': ['other']},
                                      {'request_id': '33333333-3333-3333-3333-333333333333', 'extra': 1},
                                      {'request_id': '33333333-3333-3333-3333-333333333333', 'brands': []}])
    def test_入力の検証(self, admin, body):
        """request_id が無い・UUID でない・知らないブランド・余分なフィールド・空のブランドは 422。"""
        with patch('app.routes.pr.PR_GEMINI_API_KEY', 'k'):
            assert client.post('/api/pr/generate', json=body).status_code == 422

    @pytest.mark.parametrize('status,code', [('limit', 429), ('in_progress', 409), ('failed', 502), ('no_brands', 400), ('succeeded', 200), ('duplicate', 200)])
    def test_結果の応答(self, admin, status, code):
        """上限 429・実行中 409・全部失敗 502・ブランドなし 400・成功と再送 200。"""
        with patch('app.routes.pr.PR_GEMINI_API_KEY', 'k'), \
                patch('app.routes.pr.runner.run_generation', return_value={'status': status, 'run_id': 'r1'}) as run:
            resp = client.post('/api/pr/generate', json=self._BODY)
        assert resp.status_code == code
        assert run.call_args.args[0] == 'manual'
        assert run.call_args.kwargs['brands'] == ['hue']


class TestStatusApi:
    """状態の API。"""

    def test_状態を返す(self, admin):
        """今月の呼び出し回数と上限・今日の手動の残り・今日の提案の有無・直近の実行。鍵の値は返さない。"""
        db = FakeDB({'pr_settings': [{'monthly_call_limit': 200, 'manual_daily_limit': 5, 'enabled_brands': ['hue']}],
                     'pr_usage': [], 'pr_runs': [{'id': 'r1', 'status': 'succeeded'}], 'pr_proposals': []},
                    counts={'pr_usage': 12, 'pr_runs': 2, 'pr_proposals': 3})
        with use_db(db), patch('app.routes.pr.PR_GEMINI_API_KEY', 'secret-key-value'):
            resp = client.get('/api/pr/status')
        body = resp.json()
        assert resp.status_code == 200
        assert (body['monthly_calls'], body['monthly_limit'], body['manual_remaining_today']) == (12, 200, 3)
        assert body['has_proposals_today'] is True and body['latest_run']['id'] == 'r1'
        assert body['configured'] is True and 'secret-key-value' not in resp.text

    def test_実行の記録は30件(self, admin):
        """最新 30 件を新しい順に読む。"""
        db = FakeDB({'pr_runs': [{'id': 'r1'}]})
        with use_db(db):
            assert client.get('/api/pr/runs').status_code == 200
        assert db.queries('pr_runs')[0].arg_of('limit') == (30,)


class TestCronApi:
    """毎朝の生成の cron。"""

    def test_dry_runはGeminiもDBの書き込みも触らない(self):
        """dry_run=true は鍵が無くても動き、材料の件数と入力の文字数だけを返す。"""
        db = FakeDB(material_tables(), rpc=lambda n, p: pytest.fail('rpc must not be called'))
        with use_db(db), patch('app.routes.cron.CRON_SECRET', 'test-cron-secret'), \
                patch('app.routes.cron.PR_GEMINI_API_KEY', ''), \
                patch.object(G, 'generate', side_effect=AssertionError('must not call')):
            resp = client.post('/api/cron/pr-daily?dry_run=true', headers=CRON_HEADERS)
        assert resp.status_code == 200 and resp.json()['dry_run'] is True
        assert not db.rpcs and not db.writes()

    def test_鍵が無ければ503(self):
        """dry_run でなければ PR_GEMINI_API_KEY が必要。"""
        with patch('app.routes.cron.CRON_SECRET', 'test-cron-secret'), patch('app.routes.cron.PR_GEMINI_API_KEY', ''):
            assert client.post('/api/cron/pr-daily', headers=CRON_HEADERS).status_code == 503

    @pytest.mark.parametrize('status,code', [('failed', 502), ('partial', 200), ('already_done', 200), ('succeeded', 200)])
    def test_結果の応答(self, status, code):
        """全部失敗は 502、一部失敗・実行済み・成功は 200。"""
        with patch('app.routes.cron.CRON_SECRET', 'test-cron-secret'), patch('app.routes.cron.PR_GEMINI_API_KEY', 'k'), \
                patch('app.routes.cron.pr_runner.run_generation', return_value={'status': status}) as run:
            resp = client.post('/api/cron/pr-daily', headers=CRON_HEADERS)
        assert resp.status_code == code
        assert run.call_args.args[0] == 'cron'

    def test_想定外の失敗は502で原文を返さない(self):
        """runner の例外は 502 にし、例外の原文を応答に出さない。"""
        with patch('app.routes.cron.CRON_SECRET', 'test-cron-secret'), patch('app.routes.cron.PR_GEMINI_API_KEY', 'k'), \
                patch('app.routes.cron.pr_runner.run_generation', side_effect=RuntimeError('secret-detail')):
            resp = client.post('/api/cron/pr-daily', headers=CRON_HEADERS)
        assert resp.status_code == 502 and 'secret-detail' not in resp.text
