"""会員機能のマイグレーション（038_members.sql）の文の確認。

本物の PostgreSQL（使い捨ての DB の仕組み）がテストに無いので、SQL を実行しての確認（ロック・トリガー・再実行）はできない。
ここでは、再実行できる書き方・RLS と権限・attempt_save_order が 033 から「会員行の確認」と「member_id の INSERT」
だけを足したものであること・退会と会員証の関数のロックなどが、SQL の文に含まれているかを確かめる。
"""
import difflib
import re
from pathlib import Path

# 変数の内容: MIGRATIONS: マイグレーションのフォルダ、SQL: 038 の文、SQL_033: 033 の文。
MIGRATIONS = Path(__file__).resolve().parents[2] / 'migrations'
SQL = (MIGRATIONS / '038_members.sql').read_text(encoding='utf-8')
SQL_033 = (MIGRATIONS / '033_order_delivery_methods.sql').read_text(encoding='utf-8')
# 変数の内容: TABLES: 038 で作る表。
TABLES = ('members', 'member_card_tokens', 'member_deletions')
# 変数の内容: FUNCTIONS: 038 で作る・差し替える DB 関数（引数の型つき）。
FUNCTIONS = (
    'attempt_save_order(uuid, integer, jsonb, jsonb)',
    'public.admin_list_members(text, integer, integer)',
    'public.admin_get_member(uuid)',
    'public.member_withdraw(uuid)',
    'public.member_issue_card_token(uuid, text, integer)',
    'public.member_deletion_record_attempt(uuid, boolean)',
    'public.is_admin_user(uuid)',
)


def _function(sql: str, name: str) -> str:
    """SQL から CREATE OR REPLACE FUNCTION <name> ... $$; の範囲を取り出す。"""
    # 1. 関数の定義の開始から、本体の終わり（$$;）までを返す。
    match = re.search(r'CREATE OR REPLACE FUNCTION ' + re.escape(name) + r'\(.*?^\$\$;', sql, re.S | re.M)
    assert match, name
    return match.group(0)


def test_トランザクションと再実行できる書き方():
    """BEGIN/COMMIT で囲み、最後に NOTIFY pgrst。表・索引・列は IF NOT EXISTS、関数は CREATE OR REPLACE、
    トリガーは DROP してから作ること。036 が無ければ最初に止めること。"""
    assert re.search(r'^BEGIN;', SQL, re.M) and re.search(r'^COMMIT;', SQL, re.M)
    # 末尾は確認用の SELECT（コメント）なので、コメントでない最後の文が NOTIFY pgrst であることを見る
    code_lines = [l for l in SQL.splitlines() if l.strip() and not l.strip().startswith('--')]
    assert code_lines[-1].startswith('NOTIFY pgrst') and code_lines[-2] == 'COMMIT;'
    assert 'CREATE TABLE public' not in SQL.replace('CREATE TABLE IF NOT EXISTS public', '')
    assert 'CREATE INDEX ' not in SQL.replace('CREATE INDEX IF NOT EXISTS', '').replace('CREATE UNIQUE INDEX IF NOT EXISTS', '')
    assert 'CREATE FUNCTION' not in SQL.replace('CREATE OR REPLACE FUNCTION', '')
    assert 'ADD COLUMN IF NOT EXISTS member_id' in SQL
    assert 'DROP TRIGGER IF EXISTS admin_users_block_withdrawn_member ON public.admin_users;' in SQL
    assert SQL.index("to_regclass('public.admin_users')") < SQL.index('CREATE TABLE IF NOT EXISTS public.members')


def test_RLSと権限はservice_roleだけ():
    """3 つの表は RLS を有効にし、公開ロールから権限を取り上げ、ポリシーを作らないこと。関数の実行権限も service_role だけ。"""
    for t in TABLES:
        assert f'ALTER TABLE public.{t} ENABLE ROW LEVEL SECURITY;' in SQL
        assert f'REVOKE ALL ON public.{t} FROM PUBLIC, anon, authenticated;' in SQL
        assert f'GRANT ALL ON public.{t} TO service_role;' in SQL
    assert 'CREATE POLICY' not in SQL
    for f in FUNCTIONS:
        assert f'REVOKE EXECUTE ON FUNCTION {f} FROM PUBLIC, anon, authenticated;' in SQL
        assert f'GRANT EXECUTE ON FUNCTION {f} TO service_role;' in SQL


def test_auth_usersを読む関数はSECURITY_DEFINERでsearch_pathが空():
    """auth.users を読む admin_list_members・admin_get_member は SECURITY DEFINER で search_path を空にすること。"""
    for name in ('public.admin_list_members', 'public.admin_get_member'):
        body = _function(SQL, name)
        assert 'SECURITY DEFINER' in body and "SET search_path = ''" in body and 'auth.users' in body


def test_membersはauth_usersへの外部キーを持たず_注文の外部キーはSET_NULL():
    """members.user_id は auth.users への外部キー（CASCADE）を持たず、orders.member_id は ON DELETE SET NULL であること。"""
    members_table = re.search(r'CREATE TABLE IF NOT EXISTS public\.members \((.*?)\n\);', SQL, re.S).group(1)
    assert 'REFERENCES' not in members_table
    assert 'member_id uuid REFERENCES public.members(user_id) ON DELETE SET NULL' in SQL


def test_attempt_save_orderは033に会員行の確認とmember_idだけを足したもの():
    """038 の attempt_save_order は 033 と比べて、減った行が INSERT の列と値の 2 行だけで、増えた行はすべて会員に関するもの
    （宣言・コメント・uuid の形の確認・FOR SHARE の SELECT）であること。引数の形と戻り値も同じ。"""
    old = _function(SQL_033, 'attempt_save_order').splitlines()
    new = _function(SQL, 'attempt_save_order').splitlines()
    removed = [l for l in difflib.ndiff(old, new) if l.startswith('- ')]
    added = [l[2:] for l in difflib.ndiff(old, new) if l.startswith('+ ')]
    assert [l[2:].strip() for l in removed] == [
        'delivery_method, event_id, event_name, pickup_code', "p_order->>'event_name', p_order->>'pickup_code'"]
    structural = {'FROM public.members m', 'AND m.withdrawn_at IS NULL', 'FOR SHARE;', 'END IF;'}
    for line in added:
        assert 'member' in line or line.strip() in structural or line.strip().startswith('--'), line
    assert old[0] == new[0]


def test_attempt_save_orderの会員行の確認はuuidの形と有効な会員だけでFOR_SHARE():
    """member_id は uuid の形のときだけ変換し（例外にしない）、withdrawn_at IS NULL の行を FOR SHARE でロックして控え、
    それ以外は NULL のまま保存すること。"""
    body = _function(SQL, 'attempt_save_order')
    assert "NULLIF(btrim(p_order->>'member_id'), '')" in body
    assert "v_member_text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'" in body
    assert body.index('~*') < body.index('v_member_text::uuid')
    assert re.search(r'AND m\.withdrawn_at IS NULL\s+FOR SHARE;', body)
    assert "pickup_code', v_member_id" in body


def test_退会の関数は行をロックし管理者を先に断り個人情報と会員証と注文の結びつきを消す():
    """member_withdraw は members の行を FOR UPDATE でロックし、管理者なら何も変えず admin_account、退会済みなら記録だけ、
    それ以外は個人情報の列を消し・会員証を消し・注文の member_id を外し・削除待ちに記録すること。"""
    body = _function(SQL, 'public.member_withdraw')
    assert 'FOR UPDATE' in body
    assert body.index("RETURN 'admin_account'") < body.index('UPDATE public.members')
    assert body.index("RETURN 'admin_account'") < body.index("RETURN 'already_withdrawn'")
    for col in ('name', 'name_kana', 'phone', 'postal_code', 'prefecture', 'city', 'address_line1', 'address_line2'):
        assert re.search(rf'\b{col} = NULL', body), col
    assert 'DELETE FROM public.member_card_tokens WHERE user_id = p_user_id;' in body
    assert 'UPDATE public.orders SET member_id = NULL WHERE member_id = p_user_id;' in body
    assert 'checkout_attempts' not in body


def test_会員証の発行は有効な会員をFOR_SHAREで確かめハッシュの形を確かめる():
    """member_issue_card_token は有効な会員の行を FOR SHARE で確かめ（無ければ NULL）、ハッシュが 16 進 64 文字か確かめ、
    有効期限を 60〜600 秒に収めること。"""
    body = _function(SQL, 'public.member_issue_card_token')
    assert re.search(r'withdrawn_at IS NULL FOR SHARE;', body)
    assert body.index('RETURN NULL') < body.index('INSERT INTO public.member_card_tokens')
    assert "'^[0-9a-f]{64}$'" in body
    assert 'LEAST(GREATEST(COALESCE(p_ttl_seconds, 300), 60), 600)' in body


def test_管理者の登録のトリガーは削除待ちと退会済みを断る():
    """admin_users への INSERT・UPDATE の前に、削除待ち（done_at が NULL）・退会済みの会員なら例外にするトリガーがあること。"""
    body = _function(SQL, 'public.admin_users_block_withdrawn_member')
    assert 'd.done_at IS NULL' in body and 'm.withdrawn_at IS NOT NULL' in body and 'RAISE EXCEPTION' in body
    assert 'BEFORE INSERT OR UPDATE ON public.admin_users' in SQL


def test_会員一覧はキャンセルを除いて数え有効な会員だけ():
    """admin_list_members は退会済みを除き、注文数・最終購入日はキャンセルを除いて数え、件数の上限を 100 に収めること。"""
    body = _function(SQL, 'public.admin_list_members')
    assert 'm.withdrawn_at IS NULL' in body
    assert "od.status <> 'cancelled'" in body
    assert 'LEAST(GREATEST(COALESCE(p_limit, 20), 1), 100)' in body
