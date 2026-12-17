"""広報部エージェントのマイグレーション（037_pr_agent.sql）の文字列の確認。

本物の PostgreSQL が無いので、SQL を実行しての確認はできない。ここでは、再実行できる書き方・RLS・権限・
原子性のための仕組み（一意制約・ロック・試行番号の照合）・記事を非公開で作ることが、SQL の文に含まれているかを確かめる。
"""
import re
from pathlib import Path

# 変数の内容: SQL: マイグレーションの文。
SQL = (Path(__file__).resolve().parents[2] / 'migrations' / '037_pr_agent.sql').read_text(encoding='utf-8')
# 変数の内容: TABLES: 新しい表、FUNCTIONS: 新しい DB 関数（引数の型つき）。
TABLES = ('pr_settings', 'pr_runs', 'pr_proposals', 'pr_usage')
FUNCTIONS = (
    'pr_claim_run(date, text, uuid, integer)',
    'pr_reserve_call(uuid, integer, text)',
    'pr_settle_call(uuid, text, integer, integer)',
    'pr_finish_run(uuid, integer, text, jsonb, jsonb)',
    'pr_make_article(uuid, timestamptz, text, text, text[])',
)


def test_トランザクションと再実行できる書き方():
    """BEGIN/COMMIT で囲み、表・索引は IF NOT EXISTS、関数は CREATE OR REPLACE、初期の行は ON CONFLICT DO NOTHING。"""
    assert SQL.strip().splitlines()[-1].startswith('NOTIFY pgrst')
    assert re.search(r'^BEGIN;', SQL, re.MULTILINE) and re.search(r'^COMMIT;', SQL, re.MULTILINE)
    assert 'CREATE TABLE public' not in SQL.replace('CREATE TABLE IF NOT EXISTS public', '')
    assert 'CREATE INDEX ' not in SQL.replace('CREATE INDEX IF NOT EXISTS', '').replace('CREATE UNIQUE INDEX IF NOT EXISTS', '')
    assert 'CREATE FUNCTION' not in SQL.replace('CREATE OR REPLACE FUNCTION', '')
    assert 'ON CONFLICT (id) DO NOTHING' in SQL
    # 制約は「無ければ作る」
    assert SQL.count('ADD CONSTRAINT') == SQL.count('IF NOT EXISTS (SELECT 1 FROM pg_constraint')


def test_RLSと権限はservice_roleだけ():
    """新しい表は RLS を有効にし、公開ロールから権限を取り上げ、関数の実行権限も service_role だけ。"""
    for t in TABLES:
        assert f'ALTER TABLE public.{t}' in SQL and 'ENABLE ROW LEVEL SECURITY' in SQL
    assert 'REVOKE ALL ON public.pr_settings, public.pr_runs, public.pr_proposals, public.pr_usage FROM PUBLIC, anon, authenticated;' in SQL
    assert 'GRANT ALL ON public.pr_settings, public.pr_runs, public.pr_proposals, public.pr_usage TO service_role;' in SQL
    assert 'CREATE POLICY' not in SQL
    assert 'SECURITY DEFINER' not in SQL
    for f in FUNCTIONS:
        assert f'REVOKE EXECUTE ON FUNCTION public.{f} FROM PUBLIC, anon, authenticated;' in SQL
        assert f'GRANT EXECUTE ON FUNCTION public.{f} TO service_role;' in SQL
    assert 'TO anon' not in SQL and 'TO authenticated' not in SQL


def test_二重実行と費用の仕組み():
    """cron は対象日 × 種別 × 通し番号の一意制約、手動と予算は advisory lock、終了は試行番号を照合する。"""
    assert 'UNIQUE (target_date, kind, seq)' in SQL
    assert "CHECK (kind <> 'cron' OR seq = 1)" in SQL
    assert 'pr_runs_request_id_key ON public.pr_runs (request_id) WHERE request_id IS NOT NULL' in SQL
    assert "pg_advisory_xact_lock(hashtext('pr_manual:'" in SQL
    assert "pg_advisory_xact_lock(hashtext('pr_budget:'" in SQL
    assert 'r.attempt_no <> p_attempt_no' in SQL
    assert 'attempt_no = p_attempt_no AND status = \'running\'' in SQL


def test_記事は非公開で1回だけ作る():
    """提案の行ロックを取り、作成済みなら前の記事を返し、is_published=false・published_at=NULL で作る。articles に列を足さない。"""
    assert 'FROM public.pr_proposals WHERE id = p_proposal_id FOR UPDATE' in SQL
    assert "VALUES (p_title, p_content, '{}', coalesce(p_tags, '{}'), false, NULL)" in SQL
    assert 'pr_proposals_article_id_key ON public.pr_proposals (article_id) WHERE article_id IS NOT NULL' in SQL
    assert 'ALTER TABLE public.articles' not in SQL and 'ALTER TABLE articles' not in SQL


def test_原文を保存する列が無い():
    """pr_runs にプロンプト・生成文・応答の原文の列を作らない。"""
    runs = SQL.split('CREATE TABLE IF NOT EXISTS public.pr_runs')[1].split(');')[0]
    for col in ('prompt', 'response', 'raw', 'api_key'):
        assert not re.search(rf'^\s+{col}\b', runs, re.MULTILINE)


def test_レビューの指摘の修正():
    """関数の search_path の固定・予算の予約の FOR SHARE と期限・手動の期限切れの片付け・日付をまたぐ再送。"""
    assert SQL.count('SET search_path = public, pg_temp') == len(FUNCTIONS)
    reserve = SQL.split('FUNCTION public.pr_reserve_call')[1].split('$$;')[0]
    assert 'FOR SHARE' in reserve and 'lease_until > now()' in reserve
    claim = SQL.split('FUNCTION public.pr_claim_run')[1].split('$$;')[0]
    assert "pg_advisory_xact_lock(hashtext('pr_request:' || p_request_id::text))" in claim
    assert claim.index("'pr_request:'") < claim.index("'pr_manual:'")
    assert "kind = 'manual' AND status = 'running'" in claim and "'lease_expired'" in claim
    assert 'EXCEPTION WHEN unique_violation' in claim
