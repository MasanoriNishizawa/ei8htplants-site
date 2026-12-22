"""042（会場での QR 会員証によるポイントの付与）の SQL の文を、PostgreSQL を使わずに確かめる。

実際に流しての確認は test_venue_points_postgres.py（Docker の検証用コンテナがあるときだけ動く）で行う。
ここでは、ふだんのテストでも次のことが崩れていないかを見る:
    - BEGIN / COMMIT で囲み、最後が NOTIFY pgrst であること（再実行できる書き方）
    - BEGIN の直後に SET LOCAL lock_timeout があること（台帳の鍵を待ち続けて購入を止めない）
    - 0 ポイントの付与を断ること（関数の zero_points がトークンを消す前・監査の表の CHECK が points > 0）
    - 公開の関数は SECURITY DEFINER・search_path 空・service_role だけが実行でき、定数とトリガーの関数はだれも実行できないこと
    - 監査の表は RLS・service_role の SELECT だけ。041 のファイルは書き換えていないこと
    - 付与のロック順（point_settings → members → member_card_tokens → point_accounts）と、冪等の確認がトークンより前にあること
    - 断りの確認（自分自身・管理者・1 日の上限・率）がトークンを消す前にあること
    - 取り消しのロック順（members → point_accounts → 監査の行 FOR UPDATE）
    - member_withdraw が監査の表の member_id を NULL にすること
"""
import re
from pathlib import Path

# 変数の内容: MIGRATIONS: マイグレーションのフォルダ、SQL: 042 の文。
MIGRATIONS = Path(__file__).resolve().parents[2] / 'migrations'
SQL = (MIGRATIONS / '042_venue_points.sql').read_text(encoding='utf-8')


def _body(name: str) -> str:
    """SQL から CREATE OR REPLACE FUNCTION public.<name>( ... $$; の範囲を取り出す。"""
    # 1. 関数の定義の開始から、本体の終わり（行頭の $$;）までを返す
    match = re.search(r'CREATE OR REPLACE FUNCTION public\.' + re.escape(name) + r'\(.*?^\$\$;', SQL, re.S | re.M)
    assert match, name
    return match.group(0)


def _code(text: str) -> str:
    """コメント（-- から行末まで）を除いた文を返す。"""
    return '\n'.join(line.split('--', 1)[0] for line in text.splitlines())


def test_トランザクションと再実行できる書き方():
    """BEGIN / COMMIT で囲み、コメントでない最後の文が NOTIFY pgrst。表は IF NOT EXISTS、関数は CREATE OR REPLACE、制約は DROP してから作る。"""
    assert re.search(r'^BEGIN;', SQL, re.M) and re.search(r'^COMMIT;', SQL, re.M)
    code_lines = [l for l in SQL.splitlines() if l.strip() and not l.strip().startswith('--')]
    assert code_lines[-1].startswith('NOTIFY pgrst') and code_lines[-2] == 'COMMIT;'
    assert 'CREATE TABLE public' not in SQL.replace('CREATE TABLE IF NOT EXISTS public', '')
    assert 'CREATE FUNCTION' not in SQL.replace('CREATE OR REPLACE FUNCTION', '')
    for con in ('point_ledger_kind_check', 'point_ledger_delta_sign_check', 'point_ledger_venue_actor_check'):
        assert f'DROP CONSTRAINT IF EXISTS {con};' in SQL
    # すぐ確かめた状態で付ける（NOT VALID では付けない）
    assert 'NOT VALID' not in _code(SQL)
    # 流す前と流したあとの確認の SELECT を載せる
    assert '流す前の確認' in SQL and '流したあとの確認' in SQL
    # 0 ポイントの変更の確認（流す前: 0 ポイントの行が無いか／流したあと: CHECK と関数が新しい版か）
    assert 'WHERE points <= 0' in SQL and "conname = 'venue_point_grants_points_check'" in SQL
    assert "position('zero_points' IN pg_get_functiondef" in SQL


def test_BEGINの直後に鍵の待ち時間を設定する():
    """BEGIN の次の文が SET LOCAL lock_timeout = '5s'（このトランザクションの中だけ）で、台帳の ALTER より前にあること。
    先頭のコメントに意味と「失敗したら少し待って流し直す」、038 → 041 → 042 の流し直しの順が書いてあること。"""
    code_lines = [l.strip() for l in _code(SQL).splitlines() if l.strip()]
    i_begin = code_lines.index('BEGIN;')
    assert code_lines[i_begin + 1] == "SET LOCAL lock_timeout = '5s';"
    code = _code(SQL)
    assert code.find("SET LOCAL lock_timeout = '5s';") < code.find('ALTER TABLE public.point_ledger')
    # SET（LOCAL なし）でセッション全体に残す書き方をしていない
    assert re.search(r'^\s*SET\s+lock_timeout', code, re.M) is None
    header = SQL[:SQL.index('BEGIN;')]
    assert 'lock_timeout' in header and 'もう一度' in header
    assert '038 → 041 → 042' in header
    assert '041 を流し直したときは' in header


def test_台帳の種類と符号と管理者の制約():
    """venue_grant・venue_revoke を種類に足し、符号（付与は正・取り消しは負）と actor_id 必須の CHECK を付けること。"""
    code = _code(SQL)
    assert "'adjust', 'venue_grant', 'venue_revoke'))" in code
    assert "(kind IN ('grant', 'release', 'refund', 'venue_grant') AND delta > 0)" in code
    assert "(kind IN ('hold', 'revoke', 'expire', 'venue_revoke') AND delta < 0)" in code
    assert "CHECK (kind NOT IN ('venue_grant', 'venue_revoke') OR actor_id IS NOT NULL)" in code


def test_監査の表の形と権限():
    """監査の表は RLS・service_role の SELECT だけ。金額は 1〜100,000、ポイントは 1 以上で式どおり、operation_id は UNIQUE。
    ポイントの CHECK は流し直しでも新しい定義になるよう、DROP してから付ける。"""
    code = _code(SQL)
    assert 'operation_id  uuid        NOT NULL UNIQUE' in code
    assert 'CHECK (amount_yen BETWEEN 1 AND 100000)' in code
    assert 'CHECK (points > 0 AND points = (amount_yen::bigint * rate_bp / 10000))' in code
    assert 'points >= 0' not in code
    i_drop = code.find('ALTER TABLE public.venue_point_grants DROP CONSTRAINT IF EXISTS venue_point_grants_points_check;')
    i_add = code.find('ALTER TABLE public.venue_point_grants ADD CONSTRAINT venue_point_grants_points_check')
    assert 0 <= i_drop < i_add
    assert 'ALTER TABLE public.venue_point_grants ENABLE ROW LEVEL SECURITY;' in code
    assert 'REVOKE ALL ON public.venue_point_grants FROM PUBLIC, anon, authenticated, service_role;' in code
    assert 'GRANT SELECT ON public.venue_point_grants TO service_role;' in code
    assert re.search(r'GRANT (INSERT|UPDATE|DELETE|ALL)[^;]*venue_point_grants', code) is None
    # 書き換えを拒むトリガー（UPDATE・DELETE・TRUNCATE）
    assert 'BEFORE UPDATE OR DELETE ON public.venue_point_grants' in code
    assert 'BEFORE TRUNCATE ON public.venue_point_grants' in code


def test_関数の権限とsecurity_definer():
    """公開の 3 つの関数と member_withdraw は SECURITY DEFINER・search_path 空で service_role だけ。定数とトリガーの関数はだれにも付けない。"""
    for name in ('point_venue_resolve', 'point_venue_grant', 'point_venue_revoke', 'member_withdraw'):
        body = _body(name)
        assert 'SECURITY DEFINER' in body and "SET search_path = ''" in body, name
    assert 'STABLE' in _body('point_venue_resolve')
    code = _code(SQL)
    for sig in ('point_venue_resolve(text)', 'point_venue_grant(text, integer, integer, uuid, uuid, uuid)',
                'point_venue_revoke(uuid, text, uuid)', 'member_withdraw(uuid)'):
        assert f'REVOKE ALL ON FUNCTION public.{sig} FROM PUBLIC, anon, authenticated;' in code, sig
        assert f'GRANT EXECUTE ON FUNCTION public.{sig} TO service_role;' in code, sig
    for sig in ('venue_point_grants_guard()', 'venue_point_config()'):
        assert f'REVOKE ALL ON FUNCTION public.{sig} FROM PUBLIC, anon, authenticated, service_role;' in code, sig
        assert f'GRANT EXECUTE ON FUNCTION public.{sig}' not in code, sig
    # 041 の内部関数に権限を付け足していない
    assert 'GRANT EXECUTE ON FUNCTION public.point_ledger_append' not in code
    assert 'GRANT EXECUTE ON FUNCTION public.point_expire_if_due' not in code


def test_付与のロック順と冪等と断りの位置():
    """冪等の確認 → 設定 FOR SHARE → トークンを読む → 会員 FOR SHARE → 自分・管理者・上限・率 → トークンを消す → 口座 FOR UPDATE の順。"""
    body = _code(_body('point_venue_grant'))
    order = [
        'pg_advisory_xact_lock',
        'FROM public.venue_point_grants g WHERE g.operation_id = p_operation_id',
        'FROM public.point_settings s WHERE s.id = 1 FOR SHARE',
        'SELECT t.user_id INTO v_member_id FROM public.member_card_tokens t',
        'm.withdrawn_at IS NULL FOR SHARE',
        "'self_grant'",
        "'target_admin'",
        "'daily_limit'",
        "'zero_points'",
        "'rate_changed'",
        'DELETE FROM public.member_card_tokens t',
        'FROM public.point_accounts pa WHERE pa.member_id = v_member_id FOR UPDATE',
        'public.point_expire_if_due(v_member_id, v_purchase_at)',
        "'venue:' || p_operation_id::text, 'venue_grant'",
        'INSERT INTO public.venue_point_grants',
    ]
    positions = [body.find(s) for s in order]
    assert all(p >= 0 for p in positions), list(zip(order, positions))
    assert positions == sorted(positions), list(zip(order, positions))
    # 0 ポイントの付与の分岐（台帳に書かずに監査の表だけ残す ELSE）は無くなっている
    assert 'ELSE' not in body.split("'zero_points'", 1)[1].split('INSERT INTO public.venue_point_grants', 1)[0]
    # 成功・duplicate の応答に name_initial を入れる（確認を飛ばした再送の表示名に使う）
    assert body.count("'name_initial'") == 2
    # 期限の延長は attempt_save_order の 5-1 と同じ式
    assert "GREATEST(COALESCE(expires_at, v_purchase_at + interval '1 year'), v_purchase_at + interval '1 year')" in body
    # 1 日の上限は日本時間の日・取り消し分を除く
    assert 'g.revoked_at IS NULL' in body and "date_trunc('day', now() AT TIME ZONE cfg.time_zone)" in body


def test_取り消しのロック順と24時間():
    """監査の行を読む → 会員 FOR SHARE → 口座 FOR UPDATE → 監査の行 FOR UPDATE の順。台帳のキーは venue_revoke:<id>。"""
    body = _code(_body('point_venue_revoke'))
    order = [
        'SELECT * INTO g FROM public.venue_point_grants WHERE id = p_grant_id;',
        'm.withdrawn_at IS NULL FOR SHARE',
        'FROM public.point_accounts pa WHERE pa.member_id = v_member_id FOR UPDATE',
        'SELECT * INTO g FROM public.venue_point_grants WHERE id = p_grant_id FOR UPDATE',
        "'venue_revoke:' || p_grant_id::text, 'venue_revoke'",
        'public.point_expire_if_due(v_member_id, now())',
        "set_config('app.venue_grant_revoke', 'on', true)",
    ]
    positions = [body.find(s) for s in order]
    assert all(p >= 0 for p in positions), list(zip(order, positions))
    assert positions == sorted(positions), list(zip(order, positions))
    assert 'g.created_at <= now() - cfg.revoke_window' in body
    assert "interval '24 hours'" in _body('venue_point_config')


def test_退会で監査の表の会員を外す():
    """member_withdraw が、台帳と口座を消したあとで、印を付けて venue_point_grants の member_id を NULL にすること。"""
    body = _code(_body('member_withdraw'))
    i_ledger = body.find('DELETE FROM public.point_ledger WHERE member_id = p_user_id;')
    i_flag = body.find("set_config('app.venue_grant_withdraw', 'on', true)")
    i_update = body.find('UPDATE public.venue_point_grants SET member_id = NULL WHERE member_id = p_user_id;')
    i_already = body.find("RETURN 'already_withdrawn';")
    assert 0 <= i_ledger < i_flag < i_update < i_already


def test_041のファイルを書き換えていない():
    """041 の台帳の制約は 7 種類のまま（042 で後ろから作り直す。041 は書き換えない）。"""
    sql_041 = (MIGRATIONS / '041_points.sql').read_text(encoding='utf-8')
    assert "CHECK (kind IN ('hold', 'release', 'grant', 'revoke', 'refund', 'expire', 'adjust'))" in sql_041
    assert 'venue' not in sql_041
