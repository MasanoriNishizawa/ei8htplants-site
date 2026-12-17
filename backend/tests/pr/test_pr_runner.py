"""広報部エージェントの実行の本体（runner.py）のテスト。

DB 関数（pr_claim_run・pr_reserve_call・pr_settle_call・pr_finish_run・pr_make_article）は本物の PostgreSQL が無いので、
ここでは同じ約束で動く小さな模擬（FakeRpc）で、Python 側の呼び出し方と結果の扱いを確かめる
（DB 関数の中身そのもの＝原子性はこのテストでは確かめられない）。Gemini は gemini_client.generate を差し替える。
"""
from datetime import date
from unittest.mock import patch

import pytest

from app.services.pr import gemini_client as G
from app.services.pr import runner as R
from tests.pr._fakes import FakeDB, article_item, gemini_text, material_tables, sns_items, use_db

# 変数の内容: TODAY: テストの「今日」（木曜。記事の日ではない）、ARTICLE_DAY: 記事の日（火曜。担当は ei8htplants）。
TODAY = date(2026, 12, 17)
ARTICLE_DAY = date(2026, 12, 15)
# 変数の内容: V1・V2: 提案の版（updated_at）の例。
V1 = '2026-12-17T01:00:00.123456+00:00'
V2 = '2026-12-17T01:05:00.654321+00:00'


class FakeRpc:
    """DB 関数の約束（037_pr_agent.sql）に合わせた、メモリ上の模擬。

    Attributes:
        runs: 実行の ID → {'status', 'attempt_no', 'kind', 'target_date', 'request_id'}
        usage: 予約の一覧
        limit: 月の上限
        manual_limit: 手動の 1 日の上限
        saved: pr_finish_run で保存した提案
        finish_calls: pr_finish_run の引数
        month: 予約の時点の「今月」（日本時間の 'YYYY-MM'。DB 関数が now() から決める値の代わり。テストで書き換えて月またぎを再現する）
        enabled_brands: 設定で有効なブランド（None なら設定の行が無い）
        versions: 提案の ID → 今の updated_at（pr_make_article の版の確認用。無ければ確かめない）
    """

    def __init__(self, limit: int = 200, manual_limit: int = 5) -> None:
        """模擬を作る。

        Args:
            limit: 月の上限
            manual_limit: 手動の 1 日の上限

        Returns:
            なし。
        """
        # 1. 状態の初期化
        self.runs: dict[str, dict] = {}
        self.usage: list[dict] = []
        self.limit = limit
        self.manual_limit = manual_limit
        self.saved: list[dict] = []
        self.finish_calls: list[dict] = []
        self.articles: dict[str, str] = {}
        self.month = '2026-12'
        self.enabled_brands: list[str] | None = ['ei8htplants', 'habitat-oides', 'hue']
        self.versions: dict[str, str] = {}

    def __call__(self, name: str, p: dict):
        """DB 関数を呼んだことにする。

        Args:
            name: 関数名
            p: 引数

        Returns:
            関数の戻り値
        """
        # 1. 関数ごとに約束どおりの戻り値を返す
        return getattr(self, name)(p)

    def pr_claim_run(self, p: dict) -> dict:
        """実行枠の確保の模擬。"""
        if p['p_kind'] == 'cron':
            key = f"cron:{p['p_target_date']}"
            r = self.runs.get(key)
            if r is None:
                self.runs[key] = {'status': 'running', 'attempt_no': 1}
                return {'result': 'claimed', 'run_id': key, 'attempt_no': 1}
            if r['status'] in ('succeeded', 'partial'):
                return {'result': 'done', 'run_id': key, 'status': r['status']}
            if r['status'] == 'running' and not r.get('expired'):
                return {'result': 'busy', 'run_id': key}
            r.update(status='running', attempt_no=r['attempt_no'] + 1, expired=False)
            return {'result': 'claimed', 'run_id': key, 'attempt_no': r['attempt_no']}
        for k, r in self.runs.items():
            if r.get('request_id') == p['p_request_id']:
                return {'result': 'duplicate', 'run_id': k, 'status': r['status']}
        n = len([k for k in self.runs if k.startswith(f"manual:{p['p_target_date']}")])
        if n >= self.manual_limit:
            return {'result': 'limit'}
        key = f"manual:{p['p_target_date']}:{n + 1}"
        self.runs[key] = {'status': 'running', 'attempt_no': 1, 'request_id': p['p_request_id']}
        return {'result': 'claimed', 'run_id': key, 'attempt_no': 1}

    def pr_reserve_call(self, p: dict) -> dict:
        """予算の予約の模擬（037 と同じく、月は引数で受け取らず「今月」で数え、設定の行とブランドの有効を確かめる）。"""
        assert set(p) == {'p_run_id', 'p_attempt_no', 'p_brand'}
        r = self.runs.get(p['p_run_id'])
        if not r or r['attempt_no'] != p['p_attempt_no'] or r['status'] != 'running':
            return {'ok': False, 'reason': 'stale'}
        if self.enabled_brands is None:
            return {'ok': False, 'reason': 'no_settings'}
        if p['p_brand'] not in self.enabled_brands:
            return {'ok': False, 'reason': 'disabled'}
        month = self.month
        used = len([u for u in self.usage if u['month'] == month])
        if used >= self.limit:
            return {'ok': False, 'reason': 'budget', 'month': month, 'used': used, 'limit': self.limit}
        self.usage.append({'id': f'u{len(self.usage) + 1}', 'month': month, 'brand': p['p_brand'], 'status': 'reserved'})
        return {'ok': True, 'usage_id': self.usage[-1]['id'], 'month': month, 'used': used + 1, 'limit': self.limit}

    def pr_settle_call(self, p: dict) -> bool:
        """結果の記録の模擬。"""
        for u in self.usage:
            if u['id'] == p['p_usage_id'] and u['status'] == 'reserved':
                u['status'] = p['p_status']
                return True
        return False

    def pr_finish_run(self, p: dict) -> bool:
        """実行の終了の模擬。"""
        self.finish_calls.append(p)
        r = self.runs.get(p['p_run_id'])
        if not r or r['attempt_no'] != p['p_attempt_no'] or r['status'] != 'running':
            return False
        r['status'] = p['p_status']
        self.saved.extend(p['p_proposals'])
        return True

    def pr_make_article(self, p: dict) -> dict:
        """記事の下書き化の模擬（同じ提案なら同じ記事。版が今のものと違えば P0005）。"""
        if p['p_proposal_id'] in self.articles:
            return {'article_id': self.articles[p['p_proposal_id']], 'created': False}
        current = self.versions.get(p['p_proposal_id'])
        if current is not None and current != p['p_expected_updated_at']:
            return _PgError('P0005', 'stale')
        self.articles[p['p_proposal_id']] = f'art-{len(self.articles) + 1}'
        return {'article_id': self.articles[p['p_proposal_id']], 'created': True}


class _PgError(Exception):
    """PostgREST の例外の代わり（code を持つ）。"""

    def __init__(self, code: str, message: str) -> None:
        """例外を作る。

        Args:
            code: PostgreSQL のエラーコード
            message: 文（原文がログに出ないことを確かめるために使う）

        Returns:
            なし。
        """
        # 1. 文とコードを持つ
        super().__init__(message)
        self.code = code


def _ok_response(brand: str, with_article: bool = False) -> G.GeminiResult:
    """検査に通る応答を作る。

    Args:
        brand: ブランドのキー
        with_article: 記事の案も入れるか

    Returns:
        GeminiResult
    """
    # 1. SNS の 3 件（と記事）
    items = sns_items(brand) + ([article_item(brand)] if with_article else [])
    return G.GeminiResult(text=gemini_text(items), input_tokens=1000, output_tokens=500)


def _brand_of(user: str) -> str:
    """入力の task からブランドを取り出す（模擬の Gemini がブランドごとに応答を変えるため）。

    Args:
        user: 入力

    Returns:
        ブランドのキー
    """
    # 1. task の JSON の brand を探す
    for b in ('habitat-oides', 'ei8htplants', 'hue'):
        if f'"brand": "{b}"' in user:
            return b
    raise AssertionError('brand not found')


def _run(rpc: FakeRpc, gen, kind: str = 'cron', target: date = TODAY, **kwargs):
    """模擬の DB と Gemini で run_generation を呼ぶ。

    Args:
        rpc: DB 関数の模擬
        gen: gemini_client.generate の代わり
        kind: 'cron' / 'manual'
        target: 対象日
        **kwargs: run_generation の追加の引数

    Returns:
        (結果, FakeDB)
    """
    # 1. 差し替えて呼ぶ
    db = FakeDB(material_tables(), rpc=rpc)
    with use_db(db), patch.object(G, 'generate', side_effect=gen):
        return R.run_generation(kind, target, **kwargs), db


class TestCronRun:
    """毎朝の実行。"""

    def test_3ブランドの案を保存して成功(self):
        """3 ブランド × 3 件を 1 回の pr_finish_run で保存し、Gemini はブランドごとに 1 回だけ呼ぶ。"""
        rpc = FakeRpc()
        calls = []

        def gen(key, model, system, user):
            """呼ばれたブランドを記録して、通る応答を返す。"""
            calls.append(_brand_of(user))
            return _ok_response(_brand_of(user))

        result, db = _run(rpc, gen)
        assert result['status'] == 'succeeded'
        assert sorted(calls) == ['ei8htplants', 'habitat-oides', 'hue']
        # Habitat Oides は材料にイベントが無いので、E1 を使った 2 件（instagram・x）は unknown_ref で捨てられる
        assert result['proposals_saved'] == len(rpc.saved) == 7
        assert result['discard_reasons'] == {'unknown_ref': 2}
        assert len(rpc.finish_calls) == 1 and rpc.finish_calls[0]['p_stats']['gemini_calls'] == 3
        assert [u['status'] for u in rpc.usage] == ['succeeded'] * 3
        # 提案の表に直接書き込まない（保存は DB 関数の中だけ）
        assert not db.writes()

    def test_成功済みの日は何もしない(self):
        """同じ日の 2 回目は already_done で、Gemini を呼ばず予算も使わない。"""
        rpc = FakeRpc()
        _run(rpc, lambda k, m, s, u: _ok_response(_brand_of(u)))
        calls = []
        result, _ = _run(rpc, lambda k, m, s, u: calls.append(1))
        assert result['status'] == 'already_done'
        assert not calls and len(rpc.usage) == 3

    def test_実行中なら何もしない(self):
        """期限内で実行中なら in_progress で、Gemini を呼ばない。"""
        rpc = FakeRpc()
        rpc.runs[f'cron:{TODAY.isoformat()}'] = {'status': 'running', 'attempt_no': 1}
        calls = []
        result, _ = _run(rpc, lambda k, m, s, u: calls.append(1))
        assert result['status'] == 'in_progress' and not calls

    def test_期限切れの古い試行の結果は採用しない(self):
        """生成の途中で別の試行に引き継がれたら（試行番号が変わったら）、保存しない。"""
        rpc = FakeRpc()

        def gen(key, model, system, user):
            """1 回目の呼び出しの途中で、別の試行が引き継いだことにする。"""
            rpc.runs[f'cron:{TODAY.isoformat()}']['attempt_no'] = 2
            return _ok_response(_brand_of(user))

        result, _ = _run(rpc, gen)
        assert result['status'] == 'stale'
        assert not rpc.saved

    def test_1ブランドの失敗は他を止めない(self):
        """HUE だけ失敗しても他の 2 ブランドは保存し、partial にする。"""
        rpc = FakeRpc()

        def gen(key, model, system, user):
            """HUE だけ 400 で失敗する。"""
            if _brand_of(user) == 'hue':
                raise G.GeminiCallError(False, 'failed', 'ClientError(code=400)')
            return _ok_response(_brand_of(user))

        result, _ = _run(rpc, gen)
        assert result['status'] == 'partial'
        assert result['brand_results'] == {'ei8htplants': 'ok', 'habitat-oides': 'ok', 'hue': 'failed'}
        assert rpc.finish_calls[0]['p_stats']['error_summary'] == 'ClientError(code=400)'
        assert {p['brand'] for p in rpc.saved} == {'ei8htplants', 'habitat-oides'}

    def test_全部失敗ならfailed(self):
        """全ブランドが失敗したら failed で、提案は保存しない。"""
        rpc = FakeRpc()

        def gen(key, model, system, user):
            """常に結果不明の失敗。"""
            raise G.GeminiCallError(False, 'unknown', 'ReadTimeout')

        result, _ = _run(rpc, gen)
        assert result['status'] == 'failed' and not rpc.saved
        # 結果不明の失敗も 1 回分として数える（unknown として記録）
        assert [u['status'] for u in rpc.usage] == ['unknown'] * 3

    def test_5xxは1回だけ再試行する(self):
        """503 のあとは予算をもう 1 回予約して 1 回だけ再試行し、2 回目も失敗ならそのブランドは失敗。"""
        rpc = FakeRpc()
        calls = []

        def gen(key, model, system, user):
            """常に 503。"""
            calls.append(_brand_of(user))
            raise G.GeminiCallError(True, 'failed', 'ServerError(code=503)')

        result, _ = _run(rpc, gen)
        assert len(calls) == 6 and len(rpc.usage) == 6
        assert rpc.finish_calls[0]['p_stats']['gemini_calls'] == 6
        assert result['status'] == 'failed'

    def test_再試行で成功(self):
        """1 回目が 503、2 回目が成功なら、そのブランドは成功。"""
        rpc = FakeRpc()
        seen: dict[str, int] = {}

        def gen(key, model, system, user):
            """ブランドごとに 1 回目だけ 503。"""
            b = _brand_of(user)
            seen[b] = seen.get(b, 0) + 1
            if seen[b] == 1:
                raise G.GeminiCallError(True, 'failed', 'ServerError(code=503)')
            return _ok_response(b)

        result, _ = _run(rpc, gen)
        assert result['status'] == 'succeeded' and all(v == 2 for v in seen.values())

    def test_429は再試行しない(self):
        """429（gemini_client が再試行不可と判定）は再試行せず、予算は 1 回と数えて failed にする。"""
        rpc = FakeRpc()
        calls = []

        def gen(key, model, system, user):
            """常に 429（再試行不可）。"""
            calls.append(1)
            raise G.GeminiCallError(False, 'failed', 'ClientError(code=429)')

        result, _ = _run(rpc, gen)
        assert len(calls) == 3 and [u['status'] for u in rpc.usage] == ['failed'] * 3
        assert result['status'] == 'failed'

    def test_1ブランドの想定外の例外は他を止めない(self):
        """HUE で DB 関数が想定外の例外を投げても、他の 2 ブランドは続けて保存し、partial にする。"""
        def rpc_fn(name, p):
            """HUE の予算の予約だけ例外にする。"""
            if name == 'pr_reserve_call' and p['p_brand'] == 'hue':
                return RuntimeError('db down')
            return rpc(name, p)

        rpc = FakeRpc()
        db = FakeDB(material_tables(), rpc=rpc_fn)
        with use_db(db), patch.object(G, 'generate', side_effect=lambda k, m, s, u: _ok_response(_brand_of(u))):
            result = R.run_generation('cron', TODAY)
        assert result['status'] == 'partial'
        assert result['brand_results'] == {'ei8htplants': 'ok', 'habitat-oides': 'ok', 'hue': 'failed'}
        assert 'RuntimeError' in rpc.finish_calls[0]['p_stats']['error_summary']

    def test_保存に失敗したらfailedだけを記録し直す(self):
        """pr_finish_run の保存が例外になったら、提案なしの failed で記録し直し、running のまま残さない。"""
        rpc = FakeRpc()
        state = {'n': 0}

        def rpc_fn(name, p):
            """1 回目の pr_finish_run だけ例外にする。"""
            if name == 'pr_finish_run':
                state['n'] += 1
                if state['n'] == 1:
                    return RuntimeError('check violation')
            return rpc(name, p)

        db = FakeDB(material_tables(), rpc=rpc_fn)
        with use_db(db), patch.object(G, 'generate', side_effect=lambda k, m, s, u: _ok_response(_brand_of(u))):
            result = R.run_generation('manual', TODAY, request_id='44444444-4444-4444-4444-444444444444', brands=['hue'])
        assert result['status'] == 'failed'
        assert rpc.finish_calls[-1]['p_status'] == 'failed' and rpc.finish_calls[-1]['p_proposals'] == []
        assert 'finish_failed' in rpc.finish_calls[-1]['p_stats']['error_summary']
        assert all(r['status'] == 'failed' for r in rpc.runs.values())

    def test_月の上限に達したら呼ばない(self):
        """予算の残りが 1 回なら、1 ブランドだけ呼び、残りは budget にする。"""
        rpc = FakeRpc(limit=1)
        calls = []

        def gen(key, model, system, user):
            """呼ばれたことを記録する。"""
            calls.append(1)
            return _ok_response(_brand_of(user))

        result, _ = _run(rpc, gen)
        assert len(calls) == 1
        assert result['status'] == 'partial'
        assert list(result['brand_results'].values()).count('budget') == 2

    def test_記事の日は担当ブランドだけ記事を作る(self):
        """火曜は ei8htplants だけに article を指定し、記事の案が保存される。"""
        rpc = FakeRpc()
        tasks = {}

        def gen(key, model, system, user):
            """記事を指定されたかを記録し、指定されたら記事も返す。"""
            b = _brand_of(user)
            tasks[b] = '"article"' in user.split('<<<MATERIALS_JSON_BEGIN>>>')[0]
            return _ok_response(b, with_article=tasks[b])

        result, _ = _run(rpc, gen, target=ARTICLE_DAY)
        assert tasks == {'ei8htplants': True, 'habitat-oides': False, 'hue': False}
        assert [p['brand'] for p in rpc.saved if p['channel'] == 'article'] == ['ei8htplants']

    def test_読めない応答はそのブランドの失敗(self):
        """JSON でない応答は、そのブランドの失敗として数える。"""
        rpc = FakeRpc()
        result, _ = _run(rpc, lambda k, m, s, u: G.GeminiResult(text='not json', input_tokens=0, output_tokens=0))
        assert result['status'] == 'failed'
        assert 'invalid_json' in rpc.finish_calls[0]['p_stats']['error_summary']

    def test_記録に原文を書かない(self):
        """pr_finish_run の記録には、生成文・プロンプトの断片が入らない。"""
        rpc = FakeRpc()
        _run(rpc, lambda k, m, s, u: _ok_response(_brand_of(u)))
        stats = str(rpc.finish_calls[0]['p_stats'])
        assert '冬のマーケット' not in stats and 'あなたは' not in stats


class TestManualRun:
    """手動の追加生成。"""

    def test_同じリクエストIDの再送は数えない(self):
        """同じ request_id の 2 回目は duplicate で、Gemini を呼ばない。"""
        rpc = FakeRpc()
        rid = '11111111-1111-1111-1111-111111111111'
        _run(rpc, lambda k, m, s, u: _ok_response(_brand_of(u)), kind='manual', request_id=rid)
        calls = []
        result, _ = _run(rpc, lambda k, m, s, u: calls.append(1), kind='manual', request_id=rid)
        assert result['status'] == 'duplicate' and not calls

    def test_1日5回まで(self):
        """6 回目は limit で、Gemini を呼ばない。"""
        rpc = FakeRpc()
        for i in range(5):
            r, _ = _run(rpc, lambda k, m, s, u: _ok_response(_brand_of(u)), kind='manual',
                        request_id=f'00000000-0000-0000-0000-00000000000{i}', brands=['hue'])
            assert r['status'] == 'succeeded'
        calls = []
        result, _ = _run(rpc, lambda k, m, s, u: calls.append(1), kind='manual',
                         request_id='00000000-0000-0000-0000-000000000009', brands=['hue'])
        assert result['status'] == 'limit' and not calls

    def test_選んだブランドだけ(self):
        """brands で選んだブランドだけ呼ぶ。"""
        rpc = FakeRpc()
        calls = []

        def gen(key, model, system, user):
            """呼ばれたブランドを記録する。"""
            calls.append(_brand_of(user))
            return _ok_response(_brand_of(user))

        _run(rpc, gen, kind='manual', request_id='22222222-2222-2222-2222-222222222222', brands=['hue'])
        assert calls == ['hue']


class TestDryRun:
    """試走。"""

    def test_GeminiもDBの書き込みも触らない(self):
        """dry_run は Gemini を呼ばず、DB 関数（実行枠・予算・保存）も表への書き込みもしない。"""
        db = FakeDB(material_tables(), rpc=lambda n, p: pytest.fail('rpc must not be called'))
        with use_db(db), patch.object(G, 'generate', side_effect=AssertionError('must not call')):
            result = R.dry_run(TODAY)
        assert result['dry_run'] is True
        assert result['brands']['ei8htplants']['materials']['events'] == 1
        assert result['brands']['hue']['input_chars'] > 0
        assert not db.rpcs and not db.writes()


class TestMakeArticle:
    """記事の下書き化（runner 側）。"""

    def _db(self, proposal: dict, rpc=None) -> FakeDB:
        """提案 1 件を返す FakeDB を作る。

        Args:
            proposal: 提案の行
            rpc: DB 関数の模擬

        Returns:
            FakeDB
        """
        # 1. pr_proposals の読み取りに提案を返す
        return FakeDB({'pr_proposals': [proposal]}, rpc=rpc or FakeRpc())

    def test_ブロックのJSONを渡して非公開の記事を作る(self):
        """DB 関数にブロックの JSON 文字列を渡し、記事の表へは直接書き込まない（公開の値も渡さない）。"""
        import json
        rpc = FakeRpc()
        db = self._db({'id': 'p1', 'channel': 'article', 'title': '冬の記事', 'body': '## 見出し\n\n段落です。',
                       'hashtags': ['冬'], 'status': 'proposed', 'article_id': None, 'updated_at': V1}, rpc)
        with use_db(db):
            r = R.make_article('p1')
        assert r == {'article_id': 'art-1', 'created': True}
        name, params = db.rpcs[0]
        assert name == 'pr_make_article'
        assert json.loads(params['p_content']) == [{'type': 'heading', 'value': '見出し'}, {'type': 'text', 'value': '段落です。'}]
        assert 'is_published' not in params and 'published_at' not in params
        assert params['p_tags'] == ['冬']
        assert not db.writes()

    def test_作成済みなら前の記事を返す(self):
        """article_id がある提案は DB 関数を呼ばずに前の記事を返す。"""
        db = self._db({'id': 'p1', 'channel': 'article', 'title': 't', 'body': 'b', 'hashtags': [], 'status': 'drafted', 'article_id': 'a9'})
        with use_db(db):
            assert R.make_article('p1') == {'article_id': 'a9', 'created': False}
        assert not db.rpcs

    def test_記事の提案でなければエラー(self):
        """SNS の提案は PrNotArticle。"""
        db = self._db({'id': 'p1', 'channel': 'x', 'title': 't', 'body': 'b', 'hashtags': [], 'status': 'proposed', 'article_id': None})
        with use_db(db), pytest.raises(R.PrNotArticle):
            R.make_article('p1')

    def test_同時の作成はDB関数の答えに従う(self):
        """読んだ時点では未作成でも、DB 関数が作成済みと答えたら created=false を返す。"""
        rpc = FakeRpc()
        rpc.articles['p1'] = 'art-x'
        db = self._db({'id': 'p1', 'channel': 'article', 'title': '冬の記事', 'body': '## 見出し\n\n段落です。',
                       'hashtags': [], 'status': 'proposed', 'article_id': None, 'updated_at': V1}, rpc)
        with use_db(db):
            assert R.make_article('p1') == {'article_id': 'art-x', 'created': False}
