"""広報部エージェントの Codex レビュー（2026-12-17）の指摘 1・2・3・4・5・8・9・10・11・15 の回帰テスト。

- 1: 記事の下書き化は、読んだときの版（updated_at）を DB 関数に渡し、違えば 409
- 2: 予算の月は DB 関数がその時点の日本時間で決める（Python は月を渡さない。月をまたいだ呼び出しは翌月に数える）
- 3: 設定を読めない・行が無いときは生成しない。予約時にも DB 側でブランドの有効を確かめる
- 4: 想定外の例外の原文・トレースバック・例外の連鎖をログに出さない（ログ出力そのものを検査する）
- 5: 検査を通った案が 0 件のブランドは失敗。全ブランド 0 件なら failed で、cron の同日再実行ができる
- 8・9・10・15: 生成文の検査の抜け（参照の混ざり・在庫数・価格記号・HUE の必須語・連絡先・制御文字・記事の往復）
- 11: イベントは「終わっていない」条件を DB の問い合わせに入れてから件数を制限する
本番・外部には接続しない（Supabase は FakeDB、Gemini は差し替え。DB 関数の中身は SQL の文字列で確かめる）。
"""
import copy
import logging
import re
from pathlib import Path
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from app.auth import require_admin
from app.main import app
from app.services.pr import gemini_client as G
from app.services.pr import materials as M
from app.services.pr import runner as R
from app.services.pr import validate as V
from tests.pr._fakes import EVENT_PUBLIC, FakeDB, article_item, gemini_text, material_tables, sns_items, use_db
from tests.pr.test_pr_runner import TODAY, V1, V2, FakeRpc, _brand_of, _ok_response, _PgError, _run
from tests.pr.test_pr_validate import _check, _reason, _with_body

# 変数の内容: client: テスト用の API クライアント、PID: 提案の ID の例、CRON_HEADERS: 正しい合言葉のヘッダー。
client = TestClient(app)
PID = '6f1c2f0e-1111-4a5b-9c3d-000000000002'
CRON_HEADERS = {'Authorization': 'Bearer test-cron-secret'}
# 変数の内容: SECRET: 例外の原文に入れる目印（ログ・応答に出てはいけない）。
SECRET = 'SECRET-DETAIL-xyz'
# 変数の内容: SQL: マイグレーション 037 の文。
SQL = (Path(__file__).resolve().parents[2] / 'migrations' / '037_pr_agent.sql').read_text(encoding='utf-8')


def _fn(name: str) -> str:
    """マイグレーションから、その DB 関数の定義（CREATE OR REPLACE から $$; まで）を取り出す。

    Args:
        name: 関数名

    Returns:
        定義の文
    """
    # 1. 作成の文から本体の終わりまで
    return SQL.split(f'CREATE OR REPLACE FUNCTION public.{name}(')[1].split('$$;')[0]


@pytest.fixture
def admin():
    """管理者としてログインしている扱いにする。

    Yields:
        なし
    """
    # 1. 差し替えて、終わったら戻す
    app.dependency_overrides[require_admin] = lambda: {'id': 'admin-1', 'email': 'a@example.com', 'email_confirmed': True}
    yield
    app.dependency_overrides.pop(require_admin, None)


def _assert_clean_logs(caplog) -> None:
    """ログに例外の原文・トレースバックが無いことを確かめる。

    Args:
        caplog: pytest のログの記録

    Returns:
        なし。
    """
    # 1. 文に目印が無く、例外の情報（exc_info）を持つ記録も無い
    assert SECRET not in caplog.text
    for rec in caplog.records:
        assert SECRET not in rec.getMessage()
        assert not rec.exc_info and not rec.exc_text


# ---------------------------------------------------------------------------
# 1. 記事の下書き化の版の確認
# ---------------------------------------------------------------------------

class TestMakeArticleVersion:
    """読んだときの版を DB 関数に渡し、違えば作らない。"""

    _ROW = {'id': 'p1', 'channel': 'article', 'title': '冬の記事', 'body': '## 見出し\n\n段落です。',
            'hashtags': [], 'status': 'proposed', 'article_id': None, 'updated_at': V1}

    def test_読んだ版を渡す(self):
        """DB 関数に、読んだときの updated_at を p_expected_updated_at として渡す。"""
        rpc = FakeRpc()
        rpc.versions['p1'] = V1
        db = FakeDB({'pr_proposals': [dict(self._ROW)]}, rpc=rpc)
        with use_db(db):
            assert R.make_article('p1')['created'] is True
        assert db.rpcs[0][1]['p_expected_updated_at'] == V1
        assert 'updated_at' in db.queries('pr_proposals')[0].arg_of('select')[0]

    def test_読んだあとに編集されたら作らない(self):
        """行ロックのあとの版が違えば（別のタブで編集された）、PrConflict で記事を作らない。"""
        rpc = FakeRpc()
        rpc.versions['p1'] = V2
        db = FakeDB({'pr_proposals': [dict(self._ROW)]}, rpc=rpc)
        with use_db(db), pytest.raises(R.PrConflict) as exc:
            R.make_article('p1')
        assert not rpc.articles
        assert exc.value.__cause__ is None and exc.value.__context__ is None

    def test_版が無ければDB関数を呼ばない(self):
        """読んだ行に updated_at が無ければ、確かめようがないので作らない。"""
        db = FakeDB({'pr_proposals': [{**self._ROW, 'updated_at': None}]}, rpc=FakeRpc())
        with use_db(db), pytest.raises(R.PrConflict):
            R.make_article('p1')
        assert not db.rpcs

    def test_APIは409(self, admin):
        """版が違うときの API は 409。"""
        rpc = FakeRpc()
        rpc.versions[PID] = V2
        with use_db(FakeDB({'pr_proposals': [{**self._ROW, 'id': PID}]}, rpc=rpc)):
            resp = client.post(f'/api/pr/proposals/{PID}/make-article')
        assert resp.status_code == 409

    def test_DB関数は行ロックのあとに版を確かめる(self):
        """pr_make_article は版を受け取り、FOR UPDATE のあとに IS DISTINCT FROM で比べ、違えば P0005。"""
        body = _fn('pr_make_article')
        assert 'p_expected_updated_at timestamptz' in body
        assert body.index('FOR UPDATE') < body.index('p.updated_at IS DISTINCT FROM p_expected_updated_at')
        assert body.index('IS DISTINCT FROM') < body.index('INSERT INTO public.articles')
        assert "ERRCODE = 'P0005'" in body


# ---------------------------------------------------------------------------
# 2. 予算の月
# ---------------------------------------------------------------------------

class TestBudgetMonth:
    """予算の月は DB 関数が決める。"""

    def test_Pythonは月を渡さない(self):
        """pr_reserve_call の引数は p_run_id・p_attempt_no・p_brand だけ。"""
        rpc = FakeRpc()
        _, db = _run(rpc, lambda k, m, s, u: _ok_response(_brand_of(u)))
        params = [p for n, p in db.rpcs if n == 'pr_reserve_call']
        assert params and all(set(p) == {'p_run_id', 'p_attempt_no', 'p_brand'} for p in params)

    def test_月をまたいだ呼び出しは翌月に数える(self):
        """最初のブランドの呼び出しのあとに月が変わったら、残りの予約は翌月の予算に数える（対象日は前月のまま）。"""
        rpc = FakeRpc()
        rpc.month = '2026-12'

        def gen(key, model, system, user):
            """最初の呼び出しのあとで月が変わったことにする。"""
            rpc.month = '2027-01'
            return _ok_response(_brand_of(user))

        result, _ = _run(rpc, gen)
        assert [u['month'] for u in rpc.usage] == ['2026-12', '2027-01', '2027-01']
        assert result['target_date'] == TODAY.isoformat()

    def test_DB関数は日本時間の今から月を決める(self):
        """月は now() の日本時間から決め、ロック・集計・予約に同じ値を使う。引数の古い形は先に消す。"""
        body = _fn('pr_reserve_call')
        assert "to_char(now() AT TIME ZONE 'Asia/Tokyo', 'YYYY-MM')" in body
        assert 'p_month' not in body
        assert "hashtext('pr_budget:' || v_month)" in body
        assert 'WHERE month = v_month' in body and 'VALUES (p_run_id, v_month, p_brand' in body
        # 再実行のとき古い形（p_month つき）が残らないよう、作る前に消す
        assert SQL.index('DROP FUNCTION IF EXISTS public.pr_reserve_call(uuid, integer, text, text);') < \
            SQL.index('CREATE OR REPLACE FUNCTION public.pr_reserve_call(')
        assert SQL.index('DROP FUNCTION IF EXISTS public.pr_make_article(uuid, text, text, text[]);') < \
            SQL.index('CREATE OR REPLACE FUNCTION public.pr_make_article(')
        # 古い形への権限の付与は残さない
        assert 'pr_reserve_call(uuid, integer, text, text) TO' not in SQL
        assert 'pr_make_article(uuid, text, text, text[]) TO' not in SQL


# ---------------------------------------------------------------------------
# 3. 設定の取得の失敗・設定の行が無い・ブランドの有効
# ---------------------------------------------------------------------------

class TestSettingsGuard:
    """設定を読めなければ生成しない。"""

    @pytest.mark.parametrize('settings', [RuntimeError(SECRET), [], [{'monthly_call_limit': 200}]])
    def test_設定を読めない行が無い形が違うなら生成しない(self, settings, caplog):
        """読み取りの例外・行なし・形の違いでは PrSettingsUnavailable で止め、実行枠の確保も Gemini も呼ばない。"""
        caplog.set_level(logging.DEBUG)
        db = FakeDB(material_tables(pr_settings=settings), rpc=FakeRpc())
        with use_db(db), patch.object(G, 'generate', side_effect=AssertionError('must not call')), \
                pytest.raises(R.PrSettingsUnavailable) as exc:
            R.run_generation('cron', TODAY)
        assert not db.rpcs
        assert exc.value.__context__ is None and exc.value.__cause__ is None
        _assert_clean_logs(caplog)

    def test_表示用の設定は既定値のまま(self):
        """状態の表示（load_settings）は、読めなくても既定値を返す（生成の判断とは別）。"""
        with use_db(FakeDB({'pr_settings': RuntimeError(SECRET)})):
            assert R.load_settings()['enabled_brands'] == ['ei8htplants', 'habitat-oides', 'hue']

    def test_DB側で無効なブランドは予約しない(self):
        """Python が読んだ設定と DB の設定が食い違っても（読んだあとに止めた）、DB 関数が無効と答えたブランドは呼ばない。"""
        rpc = FakeRpc()
        rpc.enabled_brands = ['ei8htplants']
        calls = []

        def gen(key, model, system, user):
            """呼ばれたブランドを記録する。"""
            calls.append(_brand_of(user))
            return _ok_response(_brand_of(user))

        result, _ = _run(rpc, gen)
        assert calls == ['ei8htplants']
        assert result['brand_results'] == {'ei8htplants': 'ok', 'habitat-oides': 'disabled', 'hue': 'disabled'}
        assert 'brand_disabled' in rpc.finish_calls[0]['p_stats']['error_summary']

    def test_DB側に設定の行が無ければ予約しない(self):
        """DB 関数が no_settings と答えたら、どのブランドも呼ばない。"""
        rpc = FakeRpc()
        rpc.enabled_brands = None
        calls = []
        result, _ = _run(rpc, lambda k, m, s, u: calls.append(1))
        assert not calls and result['status'] == 'failed'

    def test_APIとcronは503(self, admin):
        """設定を読めなければ、手動の生成も cron も 503。"""
        db = FakeDB(material_tables(pr_settings=[]), rpc=FakeRpc())
        with use_db(db), patch('app.routes.pr.PR_GEMINI_API_KEY', 'k'):
            resp = client.post('/api/pr/generate', json={'request_id': '55555555-5555-5555-5555-555555555555'})
        assert resp.status_code == 503
        with use_db(db), patch('app.routes.cron.CRON_SECRET', 'test-cron-secret'), patch('app.routes.cron.PR_GEMINI_API_KEY', 'k'):
            assert client.post('/api/cron/pr-daily', headers=CRON_HEADERS).status_code == 503
        assert not db.rpcs

    def test_DB関数はブランドの有効と設定の行を確かめる(self):
        """pr_reserve_call は設定の行が無ければ no_settings、ブランドが有効でなければ disabled。既定の 200 は使わない。"""
        body = _fn('pr_reserve_call')
        assert "'no_settings'" in body and "'disabled'" in body
        assert 'p_brand = ANY (v_brands)' in body
        assert 'coalesce' not in body
        assert body.index("'disabled'") < body.index('INSERT INTO public.pr_usage')


# ---------------------------------------------------------------------------
# 4. 想定外の例外の原文をログに出さない
# ---------------------------------------------------------------------------

class TestNoRawExceptionInLogs:
    """広報 API・runner・cron の境界で、要約だけを記録する。"""

    def test_保存と記録し直しの両方が失敗しても原文を残さない(self, admin, caplog):
        """pr_finish_run が 2 回とも失敗したら 502 にし、ログには要約だけ（原文・トレースバック・連鎖なし）。"""
        caplog.set_level(logging.DEBUG)
        rpc = FakeRpc()

        def rpc_fn(name, p):
            """pr_finish_run は常に原文つきの例外にする。"""
            if name == 'pr_finish_run':
                return _PgError('XX000', f'{SECRET} details')
            return rpc(name, p)

        db = FakeDB(material_tables(), rpc=rpc_fn)
        with use_db(db), patch('app.routes.pr.PR_GEMINI_API_KEY', 'k'), \
                patch.object(G, 'generate', side_effect=lambda k, m, s, u: _ok_response(_brand_of(u))):
            resp = client.post('/api/pr/generate', json={'request_id': '66666666-6666-6666-6666-666666666666', 'brands': ['hue']})
        assert resp.status_code == 502 and SECRET not in resp.text
        _assert_clean_logs(caplog)
        assert any('_PgError(code=XX000)' in r.getMessage() for r in caplog.records)

    def test_runnerの例外は連鎖を持たない(self):
        """run_generation が上げる PrInternalError は __cause__・__context__ を持たない。"""
        db = FakeDB(material_tables(), rpc=lambda n, p: RuntimeError(SECRET))
        with use_db(db), pytest.raises(R.PrInternalError) as exc:
            R.run_generation('cron', TODAY)
        assert exc.value.__cause__ is None and exc.value.__context__ is None
        assert SECRET not in str(exc.value)

    def test_記事の下書き化の想定外の失敗(self, admin, caplog):
        """決めていないエラーコードの例外は 502 にし、原文をログに出さない。"""
        caplog.set_level(logging.DEBUG)
        row = {**TestMakeArticleVersion._ROW, 'id': PID}
        with use_db(FakeDB({'pr_proposals': [row]}, rpc=lambda n, p: _PgError('23505', SECRET))):
            resp = client.post(f'/api/pr/proposals/{PID}/make-article')
        assert resp.status_code == 502 and SECRET not in resp.text
        _assert_clean_logs(caplog)

    def test_一覧の読み取りの失敗は一般的な500(self, admin, caplog):
        """広報 API の想定外の例外は、境界で要約だけを記録し、一般的な 500（no-store）を返す。"""
        caplog.set_level(logging.DEBUG)
        with use_db(FakeDB({'pr_runs': RuntimeError(SECRET), 'pr_proposals': RuntimeError(SECRET)})):
            for url in ('/api/pr/runs', '/api/pr/proposals'):
                resp = client.get(url)
                assert resp.status_code == 500 and SECRET not in resp.text
                assert resp.headers['cache-control'] == 'no-store'
        _assert_clean_logs(caplog)
        assert any('RuntimeError' in r.getMessage() for r in caplog.records)

    def test_cronの想定外の失敗(self, caplog):
        """cron でも、runner の想定外の失敗は 502 で、ログは要約だけ。"""
        caplog.set_level(logging.DEBUG)
        db = FakeDB(material_tables(), rpc=lambda n, p: RuntimeError(SECRET))
        with use_db(db), patch('app.routes.cron.CRON_SECRET', 'test-cron-secret'), patch('app.routes.cron.PR_GEMINI_API_KEY', 'k'):
            resp = client.post('/api/cron/pr-daily', headers=CRON_HEADERS)
        assert resp.status_code == 502 and SECRET not in resp.text
        _assert_clean_logs(caplog)

    def test_HTTPの例外と入力の検証はそのまま(self, admin):
        """境界は 404・422 を 500 に変えない。"""
        with use_db(FakeDB({'pr_proposals': []})):
            assert client.post(f'/api/pr/proposals/{PID}/adopt').status_code == 404
        assert client.get('/api/pr/proposals?status=other').status_code == 422


# ---------------------------------------------------------------------------
# 5. 検査を通った案が 0 件のブランドは失敗
# ---------------------------------------------------------------------------

class TestZeroValid:
    """0 件は失敗。"""

    def test_全部捨てたブランドは失敗で理由は記録する(self):
        """HUE の案がすべて検査で捨てられたら、HUE は failed で、捨てた理由と数は残す。"""
        rpc = FakeRpc()

        def gen(key, model, system, user):
            """HUE だけ、全件に URL を入れる。"""
            b = _brand_of(user)
            items = sns_items(b)
            if b == 'hue':
                for it in items:
                    it['body'] += ' example.com'
            return G.GeminiResult(text=gemini_text(items), input_tokens=1, output_tokens=1)

        result, _ = _run(rpc, gen)
        assert result['status'] == 'partial'
        assert result['brand_results']['hue'] == 'failed'
        assert result['discard_reasons'].get('url') == 3
        assert 'no_valid_proposals' in rpc.finish_calls[0]['p_stats']['error_summary']

    @pytest.mark.parametrize('items', [[], [{}]])
    def test_全ブランド0件ならfailedで同じ日にやり直せる(self, items):
        """{"proposals": []}・{"proposals": [{}]} は全ブランド 0 件で failed。cron の同じ日の 2 回目は確保し直して生成する。"""
        rpc = FakeRpc()
        result, _ = _run(rpc, lambda k, m, s, u: G.GeminiResult(text=gemini_text(items), input_tokens=0, output_tokens=0))
        assert result['status'] == 'failed' and not rpc.saved
        assert set(result['brand_results'].values()) == {'failed'}
        # 2 回目: failed は「成功済み」ではないので、試行番号を増やして生成し直す
        result2, _ = _run(rpc, lambda k, m, s, u: _ok_response(_brand_of(u)))
        assert result2['status'] == 'succeeded'
        assert rpc.finish_calls[-1]['p_attempt_no'] == 2

    def test_cronは全ブランド0件なら502(self):
        """cron の応答は、全ブランド 0 件（failed）なら 502。"""
        rpc = FakeRpc()
        db = FakeDB(material_tables(), rpc=rpc)
        with use_db(db), patch('app.routes.cron.CRON_SECRET', 'test-cron-secret'), patch('app.routes.cron.PR_GEMINI_API_KEY', 'k'), \
                patch.object(G, 'generate', side_effect=lambda k, m, s, u: G.GeminiResult(text=gemini_text([]), input_tokens=0, output_tokens=0)):
            assert client.post('/api/cron/pr-daily', headers=CRON_HEADERS).status_code == 502


# ---------------------------------------------------------------------------
# 8. 1 つの文に別の材料の参照が混ざる案
# ---------------------------------------------------------------------------

def _ctx_with(**tables):
    """材料を足した資料から、使える記号と書いてよい数字を作る。

    Args:
        **tables: 上書きする表

    Returns:
        (refs, numbers)
    """
    # 1. FakeDB から材料を集めて資料を作る
    with use_db(FakeDB(material_tables(**tables))):
        ms = M.collect_materials(TODAY)
    mats = M.materials_for_brand(ms, 'ei8htplants')
    payload = M.build_brand_payload(ms, 'ei8htplants', mats)
    return M.visible_refs(payload, mats), V.allowed_numbers(payload)


# 変数の内容: PRODUCTS2・EVENTS2: 同じブランドの商品・イベントを 2 件ずつにした材料。
PRODUCTS2 = [
    {'id': 'pr-1', 'name': 'アガベ', 'category': 'agave', 'brands': ['ei8htplants'], 'price': 8800, 'stock': 2, 'is_published': True},
    {'id': 'pr-9', 'name': 'パキポディウム', 'category': 'caudex', 'brands': ['ei8htplants'], 'price': 12000, 'stock': 2, 'is_published': True},
]
EVENTS2 = [EVENT_PUBLIC, {**EVENT_PUBLIC, 'id': 'ev-5', 'slug': 'spring', 'name': '春の市', 'start_date': '2026-12-26', 'end_date': '2026-12-27',
                          'location': '別の会場'}]


class TestMixedRefs:
    """参照の混ざり。"""

    @pytest.mark.parametrize('text', ['{{product:P1:name}}は{{product:P2:price}}です。',
                                      '{{event:E1:name}}は{{event:E2:date}}に開催します。',
                                      '{{event:E1:name}}の会場は{{event:E2:location}}です。'])
    def test_別の材料の事実が混ざる文は捨てる(self, text):
        """1 つの文に別の商品・別のイベントの記号があり、名前以外の項目を差し込んでいれば mixed_ref。"""
        refs, numbers = _ctx_with(products=PRODUCTS2, events=EVENTS2)
        with pytest.raises(V.Discard) as exc:
            V.validate_proposal(_with_body(text), 'ei8htplants', refs, numbers)
        assert exc.value.reason == 'mixed_ref'

    @pytest.mark.parametrize('text', ['{{product:P1:name}}と{{product:P2:name}}が並びます。',
                                      '{{product:P1:name}}は{{product:P1:price}}です。{{product:P2:name}}もあります。',
                                      '{{event:E1:name}}は{{event:E1:date}}、会場は{{event:E1:location}}です。'])
    def test_名前だけ並べる文と文を分けた事実は通す(self, text):
        """名前だけを並べる文、同じ材料の事実だけの文、別の文に分けた事実は通す。"""
        refs, numbers = _ctx_with(products=PRODUCTS2, events=EVENTS2)
        assert V.validate_proposal(_with_body(text), 'ei8htplants', refs, numbers)


# ---------------------------------------------------------------------------
# 9. 在庫数・価格記号・HUE の必須語・根拠と画像案の連絡先
# ---------------------------------------------------------------------------

class TestCheckGaps:
    """検査の抜け。"""

    @pytest.mark.parametrize('text', ['残り十一鉢です。', '在庫は残り一鉢です。', '一鉢のみの入荷です。', 'あと一つです。',
                                      '全品¥2026で販売します。', '全品￥2026で販売します。', '2026年は$12から。'])
    def test_在庫数と価格記号は捨てる(self, text):
        """在庫の数の言い方と、価格の記号のあとの数字（許す数字でも）は unknown_number。"""
        assert _reason(_with_body(text)) == 'unknown_number'

    def test_ブランドの言葉の一鉢は通す(self):
        """在庫の文脈でない「一鉢」は通す（HUE のブランドの言葉）。"""
        assert _check(_with_body('陶器の鉢に仕立てた一鉢を、暮らしの中に。'), 'hue')

    def test_HUEの必須語は本文だけで判定する(self):
        """題にだけ「鉢」があり、本文に「暮らし」「陶器」「鉢」が無ければ hue_theme。"""
        item = copy.deepcopy(sns_items('hue')[2])
        item['title'] = '鉢の紹介'
        item['body'] = '窓辺の冬。'
        assert _reason(item, 'hue') == 'hue_theme'

    def test_HUEの記事も本文で判定する(self):
        """記事は題ではなくブロックの本文で判定する（本文にあれば通る）。"""
        assert _check(article_item('hue'), 'hue')

    @pytest.mark.parametrize('field', ['rationale', 'image_idea'])
    @pytest.mark.parametrize('value', ['問い合わせは03-1234-5678', '電話 03 1234 5678', '連絡は info＠example まで', '０９０１２３４５６７８へ'])
    def test_根拠と画像案の連絡先(self, field, value):
        """根拠・画像案の電話番号・メール・@（全角も）は contact で捨てる。"""
        item = _with_body('冬の窓辺の植物です。')
        item[field] = value
        assert _reason(item) == 'contact'

    def test_根拠の日付は連絡先にしない(self):
        """根拠の日付の数字（2026-12-17）は電話番号として捨てない。"""
        item = _with_body('冬の窓辺の植物です。')
        item['rationale'] = '2026-12-17 の出店に合わせて。'
        assert _check(item)


# ---------------------------------------------------------------------------
# 10. 保存できない文字
# ---------------------------------------------------------------------------

class TestUnstorable:
    """制御文字・壊れたサロゲート。"""

    @pytest.mark.parametrize('field,value', [('rationale', '理由\u0000'), ('image_idea', '写真\u0007'),
                                             ('rationale', '理由\ud800'), ('title', '冬の植物\ud83d'),
                                             ('image_idea', '写真\u0085の案')])
    def test_保存する文字列の制御文字は捨てる(self, field, value):
        """題・根拠・画像案の \\u0000・C1 制御文字・単独のサロゲートは捨てる。

        理由は、制御文字の検査（control_char）・本文の書式の検査（style）・形の検査（単独のサロゲートは pydantic が
        invalid_format で先に拒否する）のどれかになる。どれでも保存はされない。
        """
        item = _with_body('冬の窓辺の植物です。')
        item[field] = value
        assert _reason(item) in ('control_char', 'style', 'invalid_format')

    def test_問題のある案だけを除く(self):
        """1 件に制御文字があっても、同じブランドの他の案は残る。"""
        refs, numbers = _ctx_with()
        items = sns_items()
        items[0]['rationale'] = 'bad\u0000'
        ok, reasons = V.validate_all(items, 'ei8htplants', refs, numbers, ['instagram', 'x', 'threads'])
        assert [v.channel for v in ok] == ['x', 'threads'] and reasons == {'control_char': 1}

    def test_入れ子の値も調べる(self):
        """has_unstorable_text は配列・dict の中まで調べ、改行・タブは許す。"""
        assert V.has_unstorable_text({'a': ['ok', {'b': 'x\u0000'}]})
        assert not V.has_unstorable_text({'a': ['改行\nタブ\t', 1, None, True]})


# ---------------------------------------------------------------------------
# 11. イベントの取得の条件
# ---------------------------------------------------------------------------

class TestEventQuery:
    """終わっていない条件を DB の問い合わせに入れる。"""

    def test_終わっていない条件を件数の制限の前に入れる(self):
        """終了日が今日以降、または終了日が空で開始日が今日以降、を or で入れてから limit する。"""
        db = FakeDB(material_tables())
        with use_db(db):
            M.collect_materials(TODAY)
        q = db.queries('events')[0]
        assert q.arg_of('or_') == ('end_date.gte.2026-12-17,and(end_date.is.null,start_date.gte.2026-12-17)',)
        names = q.op_names()
        assert names.index('or_') < names.index('limit')


# ---------------------------------------------------------------------------
# 15. 記事のブロックの往復
# ---------------------------------------------------------------------------

class TestArticleRoundTrip:
    """保存の形に往復しても数・形が変わらないこと。"""

    def test_段落の中の空行は捨てる(self):
        """段落の中に空行があると、下書き化のときにブロックが増えるので article_blocks で捨てる。"""
        item = article_item()
        v = item['blocks'][1]['value']
        item['blocks'][1]['value'] = v[:150] + '\n\n' + v[150:]
        assert _reason(item) == 'article_blocks'

    def test_見出しの形の段落は捨てる(self):
        """「## 」で始まる 1 行の段落は、戻すと見出しになるので捨てる（Markdown の検査 style が先に捨てることもある）。"""
        item = article_item()
        item['blocks'].append({'type': 'text', 'value': '## 段落のつもり'})
        assert _reason(item) in ('article_blocks', 'style')

    def test_通った記事は往復しても同じ(self):
        """通った記事の本文は、ブロックに戻しても同じ数・形。"""
        v = _check(article_item())
        blocks = V.body_to_blocks(v.body)
        assert len(blocks) == 4 and V.blocks_to_body(blocks) == v.body
        assert re.search(r'^## ', v.body)
