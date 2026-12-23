"""042（会場での QR 会員証によるポイントの付与）を、ネットワークを遮断した使い捨ての PostgreSQL で流して確かめる。

実行の条件:
    環境変数 POINTS_V2_TEST_CONTAINER に、テスト専用のコンテナ名（claude-points-test-041）を入れる。
    コンテナは `docker run -d --name claude-points-test-041 --network none -e POSTGRES_HOST_AUTH_METHOD=trust postgres:15-alpine`
    で作る（ネットワークなし・ローカルのイメージだけ）。指定が無ければ全部スキップする（本番にはつながない）。
    041 のテスト（test_points_v2_postgres.py）と同じコンテナを使うが、DB の名前を分けている（vp_ で始まる）。

やること:
    Supabase の役割・auth.users・events の最小の形を入れてから、本物のマイグレーション
    （010・029・030・033・035・036・038・041、最後に 042 を 2 回）を流し、付与・二重付与・同時の付与・取り消し・
    退会・スイッチ OFF・上限・期限の延び・0 ポイントの付与の拒否・041 の流し直しのあとの 042 の流し直しを確かめる。
    API の関数（venue_points.grant_venue_points）を、DB の呼び出しだけこのコンテナに向けて通し、
    付与でトークンが消えたあとの同じ操作の再送が duplicate になることも確かめる。
"""
import concurrent.futures
import hashlib
from unittest.mock import patch
import json
import os
from pathlib import Path
import secrets
import subprocess
import time
import uuid

import pytest
from fastapi import HTTPException

from app.routes import venue_points

# 変数の内容: CONTAINER: 検証用コンテナの名前（未指定なら空）、EXPECTED_CONTAINER: 許すコンテナ名（ほかへの接続を防ぐ）。
CONTAINER = os.environ.get('POINTS_V2_TEST_CONTAINER', '')
EXPECTED_CONTAINER = 'claude-points-test-041'
pytestmark = pytest.mark.skipif(not CONTAINER, reason='隔離された検証用 PostgreSQL（POINTS_V2_TEST_CONTAINER）が未指定')

# 変数の内容: MIGRATIONS: マイグレーションのフォルダ、SQL_041・SQL_042: 041・042 のファイル。
MIGRATIONS = Path(__file__).resolve().parents[2] / 'migrations'
SQL_041 = MIGRATIONS / '041_points.sql'
SQL_042 = MIGRATIONS / '042_venue_points.sql'
# 変数の内容: BASE_MIGRATIONS: 041 の前に流すマイグレーション（ファイル名）。
BASE_MIGRATIONS = (
    '010_shop.sql', '029_orders_checkout_id.sql', '030_checkout_attempts.sql', '033_order_delivery_methods.sql',
    '035_recover_seal_checkout.sql', '036_admin_users.sql', '038_members.sql',
)
# 変数の内容: DB: ふだんのテストで使う DB。
DB = 'vp_042'
# 変数の内容: ACTOR・ACTOR2: 付与する管理者のユーザー ID（会員ではない）。
ACTOR = '33333333-3333-4333-8333-333333333333'
ACTOR2 = '44444444-4444-4444-8444-444444444444'

# 変数の内容: BOOTSTRAP: Supabase の役割・auth.users・events の最小の形・既定の権限を真似る SQL（何度流してもよい）。
BOOTSTRAP = """
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
END $$;
CREATE SCHEMA IF NOT EXISTS auth;
CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY, email text, email_confirmed_at timestamptz, last_sign_in_at timestamptz);
CREATE TABLE IF NOT EXISTS public.events (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), title text);
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
"""


def sql(statement: str, *, db: str = DB, check: bool = True) -> subprocess.CompletedProcess:
    """テスト専用コンテナの中の PostgreSQL に SQL を送る。

    Args:
        statement: 流す SQL（複数の文でよい）
        db: 接続する DB の名前
        check: True なら失敗を assert で止める

    Returns:
        psql の実行結果（stdout は -A -t の形）
    """
    # 1. psql を docker exec で動かし、標準入力から SQL を渡す（ON_ERROR_STOP で最初の失敗で止める）
    result = subprocess.run(
        ['docker', 'exec', '-i', CONTAINER, 'psql', '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1',
         '-U', 'postgres', '-d', db],
        input=statement, text=True, capture_output=True, timeout=60,
    )
    # 2. 指定があれば成功を確かめる
    if check:
        assert result.returncode == 0, result.stderr
    return result


def val(statement: str, *, db: str = DB) -> str:
    """SQL を流して、出力（前後の空白を除いた文字列）を返す。"""
    return sql(statement, db=db).stdout.strip()


def fresh_db(name: str, *, run_042: bool = True) -> None:
    """DB を作り直し、土台・前提のマイグレーション・041（と 042 を 2 回）を流す。"""
    sql(f'DROP DATABASE IF EXISTS {name};', db='postgres')
    sql(f'CREATE DATABASE {name};', db='postgres')
    sql(BOOTSTRAP, db=name)
    for file in BASE_MIGRATIONS:
        sql((MIGRATIONS / file).read_text(encoding='utf-8'), db=name)
    sql(SQL_041.read_text(encoding='utf-8'), db=name)
    if run_042:
        sql(SQL_042.read_text(encoding='utf-8'), db=name)
        sql(SQL_042.read_text(encoding='utf-8'), db=name)


@pytest.fixture(scope='module', autouse=True)
def prepare():
    """専用コンテナかを確かめ、DB を作り直して、マイグレーションを流す。"""
    # 1. 専用・ネットワーク遮断のコンテナ以外には接続しない
    assert CONTAINER == EXPECTED_CONTAINER, '専用コンテナ以外への接続を禁止'
    inspect = subprocess.run(['docker', 'inspect', '--format', '{{.HostConfig.NetworkMode}} {{.Config.Image}}', CONTAINER],
                             capture_output=True, text=True, check=True)
    assert inspect.stdout.strip() == 'none postgres:15-alpine', 'ネットワーク遮断された専用 DB が必要'
    # 2. DB を作り直して流す
    fresh_db(DB)


# ------------------------------------------------------------
# テスト用のデータを作る補助
# ------------------------------------------------------------

def new_member(name: str | None = '山田花子', db: str = DB) -> str:
    """有効な会員を 1 人（auth.users にも）作り、ユーザー ID を返す。"""
    member = str(uuid.uuid4())
    name_sql = 'NULL' if name is None else f"'{name}'"
    sql(f"INSERT INTO auth.users (id, email, email_confirmed_at) VALUES ('{member}', 'm-{member[:8]}@example.com', now());"
        f"INSERT INTO public.members (user_id, name) VALUES ('{member}', {name_sql});", db=db)
    return member


def issue_token(member: str, ttl: int = 300, db: str = DB) -> str:
    """会員証のトークンを発行し（member_issue_card_token）、トークンの SHA-256 を返す。"""
    token = secrets.token_urlsafe(32)
    token_hash = hashlib.sha256(token.encode('ascii')).hexdigest()
    out = val(f"SELECT public.member_issue_card_token('{member}', '{token_hash}', {ttl}) IS NOT NULL;", db=db)
    assert out == 't'
    return token_hash


def settings(enabled: bool = True, rate: int = 100, db: str = DB) -> None:
    """スイッチと付与率を設定する。"""
    sql(f"SELECT public.point_set_enabled({str(enabled).lower()}, '{ACTOR}'); SELECT public.point_set_rate({rate}, '{ACTOR}');", db=db)


def grant(token_hash: str, amount: int, expected: int | None = None, *, op: str | None = None, actor: str = ACTOR,
          event: str | None = None, db: str = DB, role: str | None = None) -> dict:
    """point_venue_grant を呼び、戻り値の jsonb を辞書で返す（expected を省けば 1% で計算した値）。"""
    op = op or str(uuid.uuid4())
    expected = amount * 100 // 10000 if expected is None else expected
    event_sql = 'NULL' if event is None else f"'{event}'"
    prefix = f'SET ROLE {role}; ' if role else ''
    return json.loads(val(f"{prefix}SELECT public.point_venue_grant('{token_hash}', {amount}, {expected}, {event_sql}, '{op}', '{actor}');",
                          db=db))


def revoke(grant_id: str, reason: str = '金額の入力ミス', actor: str = ACTOR, db: str = DB) -> dict:
    """point_venue_revoke を呼び、戻り値の jsonb を辞書で返す。"""
    reason_sql = 'NULL' if reason is None else "'" + reason.replace("'", "''") + "'"
    return json.loads(val(f"SELECT public.point_venue_revoke('{grant_id}', {reason_sql}, '{actor}');", db=db))


def resolve(token_hash: str, db: str = DB) -> dict:
    """point_venue_resolve を呼び、戻り値の jsonb を辞書で返す。"""
    return json.loads(val(f"SELECT public.point_venue_resolve('{token_hash}');", db=db))


def balance(member: str, db: str = DB) -> int:
    """口座の残高を返す（口座が無ければ 0）。"""
    out = val(f"SELECT balance FROM public.point_accounts WHERE member_id = '{member}';", db=db)
    return int(out) if out else 0


def ledger_count(member: str, kind: str | None = None, db: str = DB) -> int:
    """会員の台帳の行数（種類を指定すればその種類だけ）を返す。"""
    cond = f" AND kind = '{kind}'" if kind else ''
    return int(val(f"SELECT count(*) FROM public.point_ledger WHERE member_id = '{member}'{cond};", db=db))


def token_exists(token_hash: str, db: str = DB) -> bool:
    """トークンの行がまだあるかを返す。"""
    return val(f"SELECT count(*) FROM public.member_card_tokens WHERE token_hash = '{token_hash}';", db=db) == '1'


def clear_today(actor: str, db: str = DB) -> None:
    """上限のテストのために、この管理者の付与をすべて取り消し扱いにする（トリガーを一時的に外して直接書く。テスト専用）。"""
    sql(f"""ALTER TABLE public.venue_point_grants DISABLE TRIGGER venue_point_grants_guard;
        UPDATE public.venue_point_grants SET revoked_at = now(), revoked_by = '{actor}', revoke_reason = 'テストの片付け'
        WHERE actor_id = '{actor}' AND revoked_at IS NULL;
        ALTER TABLE public.venue_point_grants ENABLE TRIGGER venue_point_grants_guard;""", db=db)


def assert_ledger_consistent(db: str = DB) -> None:
    """全会員で「残高 = 台帳の合計」「最新の balance_after = 残高」が成り立つことを確かめる。"""
    assert val("""SELECT count(*) FROM (
        SELECT pa.member_id FROM public.point_accounts pa LEFT JOIN public.point_ledger l ON l.member_id = pa.member_id
        GROUP BY pa.member_id, pa.balance HAVING pa.balance <> COALESCE(sum(l.delta), 0)) x;""", db=db) == '0'
    assert val("""SELECT count(*) FROM public.point_accounts pa
        JOIN LATERAL (SELECT l.balance_after FROM public.point_ledger l WHERE l.member_id = pa.member_id
                      ORDER BY l.id DESC LIMIT 1) last ON true
        WHERE last.balance_after <> pa.balance;""", db=db) == '0'


@pytest.fixture(autouse=True)
def _reset_actor_limits():
    """テストごとに、管理者の今日の合計を 0 に戻す（上限のテストがほかのテストに響かないようにする）。"""
    clear_today(ACTOR)
    clear_today(ACTOR2)
    yield


# ------------------------------------------------------------
# 移行・権限
# ------------------------------------------------------------

def test_台帳の制約と監査の表と権限():
    """台帳の制約が確かめた状態で作り直され、監査の表は RLS・service_role の SELECT だけ、関数は service_role だけが実行できること。"""
    rows = val("""SELECT string_agg(conname || ':' || convalidated, ',' ORDER BY conname) FROM pg_constraint
        WHERE conrelid = 'public.point_ledger'::regclass
          AND conname IN ('point_ledger_kind_check', 'point_ledger_delta_sign_check', 'point_ledger_venue_actor_check');""")
    assert rows == 'point_ledger_delta_sign_check:true,point_ledger_kind_check:true,point_ledger_venue_actor_check:true'
    assert val("SELECT relrowsecurity FROM pg_class WHERE oid = 'public.venue_point_grants'::regclass;") == 't'
    assert val("SELECT has_table_privilege('service_role', 'public.venue_point_grants', 'SELECT');") == 't'
    for priv in ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'):
        assert val(f"SELECT has_table_privilege('service_role', 'public.venue_point_grants', '{priv}');") == 'f', priv
    for role in ('anon', 'authenticated'):
        assert val(f"SELECT has_table_privilege('{role}', 'public.venue_point_grants', 'SELECT');") == 'f', role
    exposed = ['public.point_venue_resolve(text)', 'public.point_venue_grant(text,integer,integer,uuid,uuid,uuid)',
               'public.point_venue_revoke(uuid,text,uuid)', 'public.member_withdraw(uuid)']
    for fn in exposed:
        assert val(f"SELECT has_function_privilege('service_role', '{fn}', 'EXECUTE');") == 't', fn
        for role in ('anon', 'authenticated'):
            assert val(f"SELECT has_function_privilege('{role}', '{fn}', 'EXECUTE');") == 'f', (fn, role)
    for fn in ('public.venue_point_config()', 'public.venue_point_grants_guard()',
               'public.point_ledger_append(uuid,text,text,bigint,text,uuid)', 'public.point_expire_if_due(uuid,timestamptz)'):
        for role in ('anon', 'authenticated', 'service_role'):
            assert val(f"SELECT has_function_privilege('{role}', '{fn}', 'EXECUTE');") == 'f', (fn, role)
    rows = val("""SELECT string_agg(proname || ':' || prosecdef || ':' || array_to_string(proconfig, ';'), ',' ORDER BY proname)
        FROM pg_proc WHERE pronamespace = 'public'::regnamespace
          AND proname IN ('point_venue_resolve', 'point_venue_grant', 'point_venue_revoke', 'member_withdraw');""")
    for item in rows.split(','):
        name, secdef, config = item.split(':', 2)
        assert secdef == 'true', name
        assert config in ('search_path=""', "search_path=''"), (name, config)
    assert val("SELECT position('venue_point_grants' IN pg_get_functiondef('public.member_withdraw(uuid)'::regprocedure)) > 0;") == 't'


def test_service_roleで確認と付与と取り消しができ表には直接書けない():
    """サーバーと同じ service_role で resolve・grant・revoke が通り、監査の表・台帳へ直接は書けないこと。"""
    settings(True, 100)
    member = new_member()
    th = issue_token(member)
    out = json.loads(val(f"SET ROLE service_role; SELECT public.point_venue_resolve('{th}');"))
    assert out['found'] is True
    result = grant(th, 5000, role='service_role')
    assert result['ok'] is True and result['points'] == 50
    out = json.loads(val(f"SET ROLE service_role; SELECT public.point_venue_revoke('{result['grant_id']}', 'テスト', '{ACTOR}');"))
    assert out['result'] == 'revoked'
    denied = sql(f"SET ROLE service_role; INSERT INTO public.venue_point_grants (actor_id, amount_yen, rate_bp, points, token_hash, operation_id) "
                 f"VALUES ('{ACTOR}', 100, 100, 1, '{'a' * 64}', '{uuid.uuid4()}');", check=False)
    assert denied.returncode != 0 and 'permission denied' in denied.stderr
    denied = sql(f"SET ROLE service_role; SELECT public.venue_point_config();", check=False)
    assert denied.returncode != 0 and 'permission denied' in denied.stderr


def test_監査の表は消せず取り消し以外の書き換えも拒む():
    """postgres でも、監査の表の DELETE・TRUNCATE・金額の書き換え・取り消しの列の直接の UPDATE はトリガーが拒むこと。"""
    settings(True, 100)
    member = new_member()
    result = grant(issue_token(member), 1000)
    gid = result['grant_id']
    for stmt in (f"DELETE FROM public.venue_point_grants WHERE id = '{gid}';",
                 'TRUNCATE public.venue_point_grants;',
                 f"UPDATE public.venue_point_grants SET amount_yen = 2000 WHERE id = '{gid}';",
                 f"UPDATE public.venue_point_grants SET revoked_at = now(), revoked_by = '{ACTOR}', revoke_reason = 'x' WHERE id = '{gid}';",
                 f"UPDATE public.venue_point_grants SET member_id = NULL WHERE id = '{gid}';"):
        res = sql(stmt, check=False)
        assert res.returncode != 0 and 'venue_point_grants_guard' in res.stderr, stmt
    # 一度取り消したら、取り消しの列はもう変えられない
    assert revoke(gid)['result'] == 'revoked'
    res = sql(f"""BEGIN; SELECT set_config('app.venue_grant_revoke', 'on', true);
        UPDATE public.venue_point_grants SET revoke_reason = '書き換え' WHERE id = '{gid}'; COMMIT;""", check=False)
    assert res.returncode != 0 and 'venue_point_grants_guard' in res.stderr


def test_台帳の会場の行は管理者が必須で符号も決まっている():
    """venue_grant は actor_id 必須・正、venue_revoke は負でなければ台帳に入らないこと。"""
    member = new_member()
    sql(f"INSERT INTO public.point_accounts (member_id) VALUES ('{member}') ON CONFLICT DO NOTHING;")
    for kind, delta, actor in (('venue_grant', 10, 'NULL'), ('venue_grant', -10, f"'{ACTOR}'"), ('venue_revoke', 10, f"'{ACTOR}'")):
        res = sql(f"INSERT INTO public.point_ledger (member_id, operation_key, kind, delta, balance_after, actor_id) "
                  f"VALUES ('{member}', 'x:{uuid.uuid4()}', '{kind}', {delta}, 0, {actor});", check=False)
        assert res.returncode != 0 and 'violates check constraint' in res.stderr, (kind, delta, actor)


# ------------------------------------------------------------
# 確認（resolve）
# ------------------------------------------------------------

def test_確認は名前の頭1文字と残高と残り秒数を返しトークンを消費しない():
    """resolve は名前の頭 1 文字・残高・残り秒数・設定を返し、トークンを消さず、何も書かないこと。"""
    settings(True, 150)
    member = new_member('  佐藤一郎')
    th = issue_token(member, ttl=300)
    out = resolve(th)
    assert out['found'] is True and out['user_id'] == member
    assert out['name_initial'] == '佐'
    assert out['balance'] == 0 and out['enabled'] is True and out['rate_bp'] == 150
    assert 290 <= out['ttl_seconds'] <= 300
    assert out['email_confirmed'] is True and out['email'].startswith('m-')
    assert out['recent'] == []
    assert token_exists(th)
    assert val(f"SELECT count(*) FROM public.point_accounts WHERE member_id = '{member}';") == '0'
    # 名前が無ければ name_initial は null
    assert resolve(issue_token(new_member(None)))['name_initial'] is None


def test_確認は期限切れや形の違うトークンや退会済みを見つからない扱いにする():
    """期限切れ・無いトークン・形の違うハッシュは token_invalid、退会済みの会員は member_unavailable。"""
    member = new_member()
    th = issue_token(member)
    sql(f"UPDATE public.member_card_tokens SET expires_at = now() - interval '1 second' WHERE token_hash = '{th}';")
    assert resolve(th) == {'found': False, 'reason': 'token_invalid'}
    assert resolve('0' * 64) == {'found': False, 'reason': 'token_invalid'}
    assert resolve('XYZ') == {'found': False, 'reason': 'token_invalid'}
    other = new_member()
    th2 = issue_token(other)
    sql(f"UPDATE public.members SET withdrawn_at = now() WHERE user_id = '{other}';")
    assert resolve(th2) == {'found': False, 'reason': 'member_unavailable'}


def test_確認は直近10分の会場付与だけを返す():
    """resolve の recent には、その会員への直近 10 分の会場付与だけが新しい順に入ること（取り消しの印つき）。"""
    settings(True, 100)
    member = new_member()
    first = grant(issue_token(member), 1000)
    grant(issue_token(member), 2000)
    revoke(first['grant_id'])
    # 11 分前の付与（直接入れる。台帳には書かない。表示の範囲の確認だけ）
    sql(f"INSERT INTO public.venue_point_grants (member_id, actor_id, amount_yen, rate_bp, points, token_hash, operation_id, created_at) "
        f"VALUES ('{member}', '{ACTOR2}', 3000, 100, 30, '{'b' * 64}', '{uuid.uuid4()}', now() - interval '11 minutes');")
    recent = resolve(issue_token(member))['recent']
    assert [(r['amount_yen'], r['points'], r['revoked']) for r in recent] == [(2000, 20, False), (1000, 10, True)]


# ------------------------------------------------------------
# 付与
# ------------------------------------------------------------

def test_付与は金額の1パーセントを切り捨てで台帳と監査の表に残しトークンを使い捨てる():
    """12,345 円で 123 ポイント。台帳に venue_grant（管理者つき）、監査の表に 1 行、トークンは消える。"""
    settings(True, 100)
    member = new_member()
    th = issue_token(member)
    op = str(uuid.uuid4())
    result = grant(th, 12345, op=op)
    assert result['ok'] is True and result['result'] == 'applied'
    assert result['points'] == 123 and result['balance'] == 123
    assert balance(member) == 123
    row = val(f"SELECT kind||'|'||delta||'|'||actor_id||'|'||COALESCE(reason, '') FROM public.point_ledger "
              f"WHERE operation_key = 'venue:{op}';")
    assert row == f'venue_grant|123|{ACTOR}|'
    audit = val(f"SELECT member_id||'|'||amount_yen||'|'||rate_bp||'|'||points||'|'||token_hash||'|'||(revoked_at IS NULL) "
                f"FROM public.venue_point_grants WHERE id = '{result['grant_id']}';")
    assert audit == f'{member}|12345|100|123|{th}|true'
    assert not token_exists(th)
    # 使ったトークンは、新しい操作では無効
    assert grant(th, 1000) == {'ok': False, 'reason': 'token_invalid'}
    assert_ledger_consistent()


def test_同じ操作の再送はduplicateで内容が違えばoperation_conflict():
    """同じ operation_id・同じトークン・金額・管理者なら duplicate（台帳は増えない）、どれかが違えば operation_conflict。"""
    settings(True, 100)
    member = new_member()
    th = issue_token(member)
    op = str(uuid.uuid4())
    first = grant(th, 5000, op=op)
    again = grant(th, 5000, op=op)
    assert again == {'ok': True, 'result': 'duplicate', 'points': 50, 'balance': 50, 'grant_id': first['grant_id'],
                     'name_initial': '山'}
    assert ledger_count(member, 'venue_grant') == 1
    assert grant(th, 6000, 60, op=op) == {'ok': False, 'reason': 'operation_conflict'}
    assert grant(th, 5000, op=op, actor=ACTOR2) == {'ok': False, 'reason': 'operation_conflict'}
    assert grant(issue_token(member), 5000, op=op) == {'ok': False, 'reason': 'operation_conflict'}
    assert balance(member) == 50


def test_同じトークンで同時に付与しても1回だけ():
    """別々の管理者が同じトークンで同時に付与すると、片方だけ applied、もう片方は token_used か token_invalid。"""
    settings(True, 100)
    member = new_member()
    th = issue_token(member)
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda actor: grant(th, 10000, actor=actor), [ACTOR, ACTOR2]))
    oks = [r for r in results if r['ok']]
    ngs = [r for r in results if not r['ok']]
    assert len(oks) == 1 and len(ngs) == 1
    assert ngs[0]['reason'] in ('token_used', 'token_invalid')
    assert balance(member) == 100 and ledger_count(member, 'venue_grant') == 1
    assert_ledger_consistent()


def test_トークンを消す前に待たされた付与はtoken_usedになる():
    """先の付与がトークンを消したまま確定していない間に、別の管理者が同じトークンで付与すると、待ったあと token_used。"""
    settings(True, 100)
    member = new_member()
    th = issue_token(member)
    op1 = str(uuid.uuid4())

    def first():
        """付与してから 1.5 秒待って確定する。"""
        return sql(f"BEGIN; SELECT public.point_venue_grant('{th}', 1000, 10, NULL, '{op1}', '{ACTOR}'); "
                   f"SELECT pg_sleep(1.5); COMMIT;").stdout

    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(first)
        time.sleep(0.5)
        second = grant(th, 1000, actor=ACTOR2)
        future.result()
    assert second == {'ok': False, 'reason': 'token_used'}
    assert balance(member) == 10


def test_同じ操作の同時の再送は1回だけ付与する():
    """同じ管理者・同じ operation_id で同時に 2 回送ると、片方は applied、もう片方は duplicate。"""
    settings(True, 100)
    member = new_member()
    th = issue_token(member)
    op = str(uuid.uuid4())
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: grant(th, 3000, op=op), range(2)))
    assert sorted(r['result'] for r in results) == ['applied', 'duplicate']
    assert balance(member) == 30 and ledger_count(member, 'venue_grant') == 1


def test_スイッチOFFなら付与せずトークンも残る():
    """point_settings.enabled が OFF なら points_disabled で、口座・台帳・監査の表・トークンを変えないこと。"""
    settings(False, 100)
    member = new_member()
    th = issue_token(member)
    assert grant(th, 5000) == {'ok': False, 'reason': 'points_disabled'}
    assert token_exists(th)
    assert val(f"SELECT count(*) FROM public.point_accounts WHERE member_id = '{member}';") == '0'
    assert val(f"SELECT count(*) FROM public.venue_point_grants WHERE member_id = '{member}';") == '0'
    settings(True, 100)


def test_自分自身と管理者への付与は断りトークンは残る():
    """対象が付与する管理者本人なら self_grant、admin_users にいれば target_admin。どちらもトークンを消さない。"""
    settings(True, 100)
    me = new_member()
    th = issue_token(me)
    assert grant(th, 1000, actor=me) == {'ok': False, 'reason': 'self_grant'}
    assert token_exists(th)
    admin = new_member()
    sql(f"INSERT INTO public.admin_users (user_id) VALUES ('{admin}');")
    th2 = issue_token(admin)
    assert grant(th2, 1000) == {'ok': False, 'reason': 'target_admin'}
    assert token_exists(th2) and balance(admin) == 0


def test_率が変わっていればrate_changedでトークンは残る():
    """画面が出したポイントと今の率の計算が違えば rate_changed。トークンは消えない。"""
    settings(True, 200)
    member = new_member()
    th = issue_token(member)
    assert grant(th, 10000, 100) == {'ok': False, 'reason': 'rate_changed'}
    assert token_exists(th)
    assert grant(th, 10000, 200)['points'] == 200
    settings(True, 100)


def test_入力の誤りと1回の上限とイベント():
    """金額 0・負の期待値・形の違うハッシュは invalid_input、100,001 円は over_limit、無いイベントは event_not_found。"""
    settings(True, 100)
    member = new_member()
    th = issue_token(member)
    assert grant(th, 0, 0) == {'ok': False, 'reason': 'invalid_input'}
    assert grant(th, 100, -1) == {'ok': False, 'reason': 'invalid_input'}
    assert grant('A' * 64, 100) == {'ok': False, 'reason': 'invalid_input'}
    assert grant(th, 100001, 1000) == {'ok': False, 'reason': 'over_limit'}
    assert grant(th, 1000, event=str(uuid.uuid4())) == {'ok': False, 'reason': 'event_not_found'}
    assert token_exists(th)
    event = val("INSERT INTO public.events (title) VALUES ('マルシェ') RETURNING id;")
    result = grant(th, 100000, event=event)
    assert result['ok'] is True and result['points'] == 1000
    assert val(f"SELECT event_id FROM public.venue_point_grants WHERE id = '{result['grant_id']}';") == event


def test_管理者1人の1日の合計は30万円までで取り消した分は数えない():
    """同じ管理者で 10 万円を 3 回付与したあとの 1 円は daily_limit。1 件取り消せば、また付与できる。別の管理者は別に数える。"""
    settings(True, 100)
    member = new_member()
    grants = [grant(issue_token(member), 100000) for _ in range(3)]
    assert all(g['ok'] for g in grants)
    th = issue_token(member)
    assert grant(th, 1, 0) == {'ok': False, 'reason': 'daily_limit'}
    assert token_exists(th)
    assert grant(th, 100, 1, actor=ACTOR2)['ok'] is True
    assert revoke(grants[0]['grant_id'], actor=ACTOR2)['result'] == 'revoked'
    assert grant(issue_token(member), 100000)['ok'] is True


def test_同じ管理者の同時の付与でも1日の上限を超えない():
    """今日 25 万円付与済みの管理者が、別々の会員へ 5 万円を 2 件同時に付与しても、通るのは 1 件だけ。"""
    settings(True, 100)
    m1, m2, m3 = new_member(), new_member(), new_member()
    assert grant(issue_token(m1), 100000)['ok'] and grant(issue_token(m1), 100000)['ok'] and grant(issue_token(m1), 50000)['ok']
    tokens = [issue_token(m2), issue_token(m3)]
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda t: grant(t, 50000), tokens))
    assert sorted(r.get('reason', 'ok') for r in results) == ['daily_limit', 'ok']


def test_付与で最終購入日と期限が延び期限切れの残高は先に失効する():
    """期限切れの残高 500 の口座に付与すると、先に expire（-500）を書き、期限は今から 1 年・最終購入日は今になる。"""
    settings(True, 100)
    member = new_member()
    sql(f"""INSERT INTO public.point_accounts (member_id, balance, expires_at, last_purchase_at)
            VALUES ('{member}', 0, now() - interval '1 day', now() - interval '366 days');
        SELECT public.point_admin_adjust('{member}', 500, 'テスト', '{uuid.uuid4()}', '{ACTOR}');
        UPDATE public.point_accounts SET expires_at = now() - interval '1 day' WHERE member_id = '{member}';""")
    result = grant(issue_token(member), 10000)
    assert result['points'] == 100 and result['balance'] == 100
    assert ledger_count(member, 'expire') == 1
    assert val(f"SELECT expires_at BETWEEN now() + interval '1 year' - interval '1 minute' AND now() + interval '1 year' + interval '1 minute' "
               f"AND last_purchase_at > now() - interval '1 minute' FROM public.point_accounts WHERE member_id = '{member}';") == 't'
    assert_ledger_consistent()


def test_0ポイントになる付与はzero_pointsで断り何も変えずトークンも残る():
    """50 円（1% で 0 ポイント）・率 0% の付与は zero_points。口座（期限）・台帳・監査の表・トークンを変えないこと。
    expected_points を 1 にしても（rate_changed より先に）zero_points。ちょうど 1 ポイントの 100 円は通る。"""
    settings(True, 100)
    member = new_member()
    th = issue_token(member)
    assert grant(th, 50, 0) == {'ok': False, 'reason': 'zero_points'}
    assert grant(th, 99, 1) == {'ok': False, 'reason': 'zero_points'}
    settings(True, 0)
    assert grant(th, 100000, 0) == {'ok': False, 'reason': 'zero_points'}
    settings(True, 100)
    assert token_exists(th)
    assert val(f"SELECT count(*) FROM public.point_accounts WHERE member_id = '{member}';") == '0'
    assert val(f"SELECT count(*) FROM public.venue_point_grants WHERE member_id = '{member}';") == '0'
    assert ledger_count(member) == 0
    result = grant(th, 100, 1)
    assert result['ok'] is True and result['points'] == 1 and result['name_initial'] == '山'


def test_監査の表に0ポイントの行は入らない():
    """監査の表の CHECK が points > 0 なので、0 ポイントの行は直接入れても入らないこと。"""
    member = new_member()
    res = sql(f"INSERT INTO public.venue_point_grants (member_id, actor_id, amount_yen, rate_bp, points, token_hash, operation_id) "
              f"VALUES ('{member}', '{ACTOR}', 50, 100, 0, '{'d' * 64}', '{uuid.uuid4()}');", check=False)
    assert res.returncode != 0 and 'venue_point_grants_points_check' in res.stderr


def test_0ポイントの行がある表に042を流し直すと止まり何も変えない():
    """古い 042 で入った 0 ポイントの行が残っていると、新しい CHECK を付けられずに止まり、関数も古いまま（全体の取り消し）。"""
    db = 'vp_zero_rows'
    fresh_db(db)
    member = new_member(db=db)
    sql(f"""ALTER TABLE public.venue_point_grants DROP CONSTRAINT venue_point_grants_points_check;
        INSERT INTO public.venue_point_grants (member_id, actor_id, amount_yen, rate_bp, points, token_hash, operation_id)
        VALUES ('{member}', '{ACTOR}', 50, 100, 0, '{'e' * 64}', '{uuid.uuid4()}');
        CREATE OR REPLACE FUNCTION public.point_venue_grant(
            p_token_hash text, p_amount_yen integer, p_expected_points integer, p_event_id uuid, p_operation_id uuid, p_actor_id uuid)
        RETURNS jsonb LANGUAGE sql AS $$ SELECT '{{"old": true}}'::jsonb $$;""", db=db)
    result = sql(SQL_042.read_text(encoding='utf-8'), db=db, check=False)
    assert result.returncode != 0 and 'venue_point_grants_points_check' in result.stderr
    assert val("SELECT public.point_venue_grant(NULL, NULL, NULL, NULL, NULL, NULL);", db=db) == '{"old": true}'
    assert val("SELECT count(*) FROM pg_constraint WHERE conname = 'venue_point_grants_points_check';", db=db) == '0'


def test_鍵が取れなければlock_timeoutで止まり何も変えない():
    """ほかの接続が台帳の鍵を持ったままだと、042 は 5 秒で lock timeout になって止まり、何も変えないこと（流し直せる）。"""
    db = 'vp_lock'
    fresh_db(db, run_042=False)

    def holder():
        """台帳に強い鍵を取って 8 秒持ち続ける（購入が台帳を長く使っている状態の代わり）。"""
        return sql('BEGIN; LOCK TABLE public.point_ledger IN ACCESS SHARE MODE; SELECT pg_sleep(8); COMMIT;', db=db)

    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(holder)
        time.sleep(1)
        started = time.monotonic()
        result = sql(SQL_042.read_text(encoding='utf-8'), db=db, check=False)
        elapsed = time.monotonic() - started
        future.result()
    assert result.returncode != 0 and 'lock timeout' in result.stderr
    assert elapsed < 7.5, elapsed
    assert val("SELECT to_regclass('public.venue_point_grants') IS NULL;", db=db) == 't'
    # 鍵が外れたあとに流し直せば通る
    sql(SQL_042.read_text(encoding='utf-8'), db=db)
    assert val("SELECT to_regclass('public.venue_point_grants') IS NOT NULL;", db=db) == 't'


# ------------------------------------------------------------
# 取り消し
# ------------------------------------------------------------

def test_取り消しは台帳に書き残高が負になってもよく二度目はduplicate():
    """付与した 100 ポイントのうち 80 を使ったあとで取り消すと、残高は -80。期限・最終購入日は戻らない。二度目は duplicate。"""
    settings(True, 100)
    member = new_member()
    result = grant(issue_token(member), 10000)
    sql(f"SELECT public.point_admin_adjust('{member}', -80, '使った分', '{uuid.uuid4()}', '{ACTOR}');")
    before = val(f"SELECT expires_at||'|'||last_purchase_at FROM public.point_accounts WHERE member_id = '{member}';")
    out = revoke(result['grant_id'], '  金額の入力ミス  ', actor=ACTOR2)
    assert out == {'ok': True, 'result': 'revoked', 'points_revoked': 100, 'balance': -80}
    assert val(f"SELECT kind||'|'||delta||'|'||actor_id FROM public.point_ledger WHERE operation_key = 'venue_revoke:{result['grant_id']}';") \
        == f'venue_revoke|-100|{ACTOR2}'
    assert val(f"SELECT revoked_by||'|'||revoke_reason FROM public.venue_point_grants WHERE id = '{result['grant_id']}';") \
        == f'{ACTOR2}|金額の入力ミス'
    assert val(f"SELECT expires_at||'|'||last_purchase_at FROM public.point_accounts WHERE member_id = '{member}';") == before
    assert revoke(result['grant_id']) == {'ok': True, 'result': 'duplicate', 'points_revoked': 0, 'balance': -80}
    assert ledger_count(member, 'venue_revoke') == 1
    assert_ledger_consistent()


def test_取り消しの入力と24時間の期限():
    """理由が空・長すぎるは invalid_reason、無い付与は not_found、24 時間を過ぎた付与は revoke_expired。"""
    settings(True, 100)
    member = new_member()
    result = grant(issue_token(member), 1000)
    assert revoke(result['grant_id'], '   ') == {'ok': False, 'reason': 'invalid_reason'}
    assert revoke(result['grant_id'], 'x' * 201) == {'ok': False, 'reason': 'invalid_reason'}
    assert revoke(result['grant_id'], None) == {'ok': False, 'reason': 'invalid_reason'}
    assert revoke(str(uuid.uuid4())) == {'ok': False, 'reason': 'not_found'}
    old = val(f"INSERT INTO public.venue_point_grants (member_id, actor_id, amount_yen, rate_bp, points, token_hash, operation_id, created_at) "
              f"VALUES ('{member}', '{ACTOR2}', 1000, 100, 10, '{'c' * 64}', '{uuid.uuid4()}', now() - interval '24 hours 1 second') RETURNING id;")
    assert revoke(old) == {'ok': False, 'reason': 'revoke_expired'}
    assert balance(member) == 10


def test_期限切れの口座の取り消しは取り消してから失効させる():
    """期限切れの口座（残高 100 は全部会場の付与）を取り消すと、-100 のあとで失効は 0 で、残高は 0（負にしない）。"""
    settings(True, 100)
    member = new_member()
    result = grant(issue_token(member), 10000)
    sql(f"UPDATE public.point_accounts SET expires_at = now() - interval '1 second' WHERE member_id = '{member}';")
    assert revoke(result['grant_id'])['balance'] == 0
    assert ledger_count(member, 'expire') == 0
    assert_ledger_consistent()


# ------------------------------------------------------------
# 退会
# ------------------------------------------------------------

def test_退会で監査の表の会員が外れ金額は残り取り消しは断る():
    """退会すると、監査の表の member_id が NULL（金額・管理者は残る）、台帳・口座は消え、取り消しは member_unavailable。"""
    settings(True, 100)
    member = new_member()
    th_unused = issue_token(member)
    th = issue_token(member)
    op = str(uuid.uuid4())
    result = grant(th, 20000, op=op)
    assert val(f"SELECT public.member_withdraw('{member}');") == 'withdrawn'
    assert val(f"SELECT COALESCE(member_id::text, 'NULL')||'|'||amount_yen||'|'||actor_id FROM public.venue_point_grants "
               f"WHERE id = '{result['grant_id']}';") == f'NULL|20000|{ACTOR}'
    assert ledger_count(member) == 0
    assert val(f"SELECT count(*) FROM public.point_accounts WHERE member_id = '{member}';") == '0'
    assert revoke(result['grant_id']) == {'ok': False, 'reason': 'member_unavailable'}
    assert grant(th_unused, 1000) == {'ok': False, 'reason': 'token_invalid'}
    # 同じ操作の再送は duplicate（会員が外れたので残高は null）
    assert grant(th, 20000, op=op) == {'ok': True, 'result': 'duplicate', 'points': 200, 'balance': None,
                                       'grant_id': result['grant_id'], 'name_initial': None}
    # 退会の再実行でも止まらない
    assert val(f"SELECT public.member_withdraw('{member}');") == 'already_withdrawn'


def test_付与の途中の退会は付与の確定を待ってから台帳を消す():
    """付与のトランザクションが確定していない間に退会すると、退会は待たされ、確定後に台帳を消して監査の表の会員を外す。"""
    settings(True, 100)
    member = new_member()
    th = issue_token(member)
    op = str(uuid.uuid4())

    def first():
        """付与してから 1.5 秒待って確定する。"""
        return sql(f"BEGIN; SELECT public.point_venue_grant('{th}', 1000, 10, NULL, '{op}', '{ACTOR}'); "
                   f"SELECT pg_sleep(1.5); COMMIT;").stdout

    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(first)
        time.sleep(0.5)
        out = val(f"SELECT public.member_withdraw('{member}');")
        future.result()
    assert out == 'withdrawn'
    assert ledger_count(member) == 0
    assert val(f"SELECT COALESCE(member_id::text, 'NULL') FROM public.venue_point_grants WHERE operation_id = '{op}';") == 'NULL'


# ------------------------------------------------------------
# 流し直し
# ------------------------------------------------------------

def test_付与のあとに041と042を流し直しても止まらず042の版に戻る():
    """会場の付与・取り消しがある DB で 041 → 042 の順に流し直すと、止まらず、記録は変わらず、member_withdraw は 042 の版。"""
    db = 'vp_rerun'
    fresh_db(db)
    settings(True, 100, db=db)
    member = new_member(db=db)
    first = grant(issue_token(member, db=db), 10000, db=db)
    grant(issue_token(member, db=db), 5000, db=db)
    revoke(first['grant_id'], db=db)
    before = val("SELECT string_agg(id::text||':'||amount_yen||':'||(revoked_at IS NULL), ',' ORDER BY id) FROM public.venue_point_grants;", db=db)
    before_balance = balance(member, db)
    sql(SQL_041.read_text(encoding='utf-8'), db=db)
    # 041 だけを流し直した直後は、member_withdraw が 041 の版に戻っている（だから 042 も流し直す）
    assert val("SELECT position('venue_point_grants' IN pg_get_functiondef('public.member_withdraw(uuid)'::regprocedure)) > 0;", db=db) == 'f'
    sql(SQL_042.read_text(encoding='utf-8'), db=db)
    assert val("SELECT position('venue_point_grants' IN pg_get_functiondef('public.member_withdraw(uuid)'::regprocedure)) > 0;", db=db) == 't'
    assert val("SELECT string_agg(id::text||':'||amount_yen||':'||(revoked_at IS NULL), ',' ORDER BY id) FROM public.venue_point_grants;", db=db) == before
    assert balance(member, db) == before_balance
    assert_ledger_consistent(db)


def test_台帳に新しい制約に反する行があれば042は止まって何も変えない():
    """042 を流す前の台帳に、制約を外して入れた「venue_revoke なのに正の増減」の行があると、042 は止まり、表も関数も作らないこと。"""
    db = 'vp_bad_kind'
    fresh_db(db, run_042=False)
    member = new_member(db=db)
    sql(f"""INSERT INTO public.point_accounts (member_id, balance, expires_at) VALUES ('{member}', 5, now() + interval '1 year');
        ALTER TABLE public.point_ledger DROP CONSTRAINT point_ledger_kind_check;
        ALTER TABLE public.point_ledger DROP CONSTRAINT point_ledger_delta_sign_check;
        INSERT INTO public.point_ledger (member_id, operation_key, kind, delta, balance_after, actor_id)
        VALUES ('{member}', 'odd:1', 'venue_revoke', 5, 5, '{ACTOR}');""", db=db)
    result = sql(SQL_042.read_text(encoding='utf-8'), db=db, check=False)
    assert result.returncode != 0 and 'is violated by some row' in result.stderr
    assert val("SELECT to_regclass('public.venue_point_grants') IS NULL "
               "AND to_regprocedure('public.point_venue_grant(text,integer,integer,uuid,uuid,uuid)') IS NULL;", db=db) == 't'


# ------------------------------------------------------------
# API の関数を通す（DB の呼び出しだけをこのコンテナに向ける）
# ------------------------------------------------------------

def _sql_literal(value) -> str:
    """Python の値を SQL の値の書き方にする（テスト用。None・int・str だけ）。"""
    if value is None:
        return 'NULL'
    if isinstance(value, bool):
        return 'true' if value else 'false'
    if isinstance(value, int):
        return str(value)
    return "'" + str(value).replace("'", "''") + "'"


class _ContainerRpc:
    """venue_points.admin_supabase の代わり。rpc(name, params).execute().data で、このコンテナの DB 関数を呼ぶ。"""

    def __init__(self, db: str = DB):
        """接続する DB の名前を覚える。"""
        self.db = db

    def rpc(self, name: str, params: dict):
        """DB 関数を名前付きの引数で呼び、戻り値の jsonb を辞書にして .execute().data で返す。"""
        args = ', '.join(f'{k} => {_sql_literal(v)}' for k, v in params.items())
        data = json.loads(val(f'SELECT public.{name}({args});', db=self.db))

        class _Exec:
            """execute() の結果の代わり。"""
            def execute(self_inner):
                """data に戻り値を入れたものを返す。"""
                return type('Resp', (), {'data': data})()

        return _Exec()


@pytest.fixture
def api_db():
    """API の関数の DB の呼び出しをこのコンテナに向け、許可リスト・admin_users の判定を「管理者ではない」にする。
    （スレッドから呼ぶテストでも差し替えが競合しないよう、テスト全体で 1 回だけ差し替える）
    今のサーバーは 043 の関数（point_venue_settle・resolve の use_points）を呼ぶので、先に 043 を流す
    （何度流しても同じ結果。API を通すテストはこのファイルの最後にあるので、ほかのテストは 042 だけの状態で動く）。"""
    sql((MIGRATIONS / '043_venue_use.sql').read_text(encoding='utf-8'))
    with patch.object(venue_points, 'admin_supabase', _ContainerRpc()), \
            patch.object(venue_points, '_is_admin_user_strict', lambda _user: False):
        yield


def _api_grant(token: str, amount: int, op: str, expected: int | None = None, actor: str = ACTOR) -> dict:
    """venue_points.grant_venue_points を呼ぶ（api_db の差し替えの中で使う）。HTTPException は {status, code} の辞書にする。"""
    # 1. 期待ポイントを 1% で計算し、本文を作る（回数制限は毎回消す。テストの回数で 429 にしない）
    expected = amount * 100 // 10000 if expected is None else expected
    payload = {'token': token, 'amount_yen': amount, 'expected_points': expected, 'operation_id': op}
    venue_points.venue_grant_limiter.reset()
    # 2. 呼んで、断られたら {status, code} にする
    try:
        return venue_points.grant_venue_points(payload=payload, admin={'id': actor, 'email': 'a@example.com',
                                                                     'email_confirmed': True})
    except HTTPException as e:
        return {'status': e.status_code, 'code': e.detail['code']}


def _issue_raw_token(member: str) -> str:
    """会員証のトークン（QR の文字列そのもの）を発行して返す。"""
    token = secrets.token_urlsafe(32)
    token_hash = hashlib.sha256(token.encode('ascii')).hexdigest()
    assert val(f"SELECT public.member_issue_card_token('{member}', '{token_hash}', 300) IS NOT NULL;") == 't'
    return token


def test_APIで付与のあとトークンが消えた状態の再送はduplicateで別の操作はtoken_invalid(api_db):
    """API の関数で付与 → トークンが消える → 同じ operation_id の再送は 200 duplicate（台帳は 1 行のまま）。
    別の operation_id なら 409 token_invalid。会員が退会したあとの再送も duplicate（表示は「退会済みの会員」）。"""
    settings(True, 100)
    member = new_member()
    token = _issue_raw_token(member)
    op = str(uuid.uuid4())
    first = _api_grant(token, 5000, op)
    assert first['result'] == 'applied' and first['points'] == 50 and first['display_name'] == '山＊＊'
    th = hashlib.sha256(token.encode('ascii')).hexdigest()
    assert not token_exists(th)
    again = _api_grant(token, 5000, op)
    assert again == {'result': 'duplicate', 'amount_yen': 5000, 'used_points': 0, 'points': 50, 'balance': 50,
                     'grant_id': first['grant_id'], 'display_name': '山＊＊'}
    assert _api_grant(token, 5000, str(uuid.uuid4())) == {'status': 409, 'code': 'token_invalid'}
    assert _api_grant(token, 6000, op) == {'status': 409, 'code': 'operation_conflict'}
    assert ledger_count(member, 'venue_grant') == 1 and balance(member) == 50
    # 退会したあとの再送も duplicate（会員が外れたので残高は null）
    assert val(f"SELECT public.member_withdraw('{member}');") == 'withdrawn'
    assert _api_grant(token, 5000, op) == {'result': 'duplicate', 'amount_yen': 5000, 'used_points': 0, 'points': 50,
                                           'balance': None, 'grant_id': first['grant_id'],
                                           'display_name': '退会済みの会員'}


def test_APIで同じ要求を2本続けて送ると2本目はduplicate(api_db):
    """同じ要求が 2 本届いたとき（直列にして確かめる。1 本目の付与の確定後に 2 本目の確認が走る）、2 本目は duplicate。
    同時に 2 本走らせて、片方 applied・片方 duplicate になることも確かめる（どちらの順でも 409 にならない）。"""
    settings(True, 100)
    member = new_member()
    token = _issue_raw_token(member)
    op = str(uuid.uuid4())
    results = [_api_grant(token, 3000, op) for _ in range(2)]
    assert [r['result'] for r in results] == ['applied', 'duplicate']
    assert balance(member) == 30 and ledger_count(member, 'venue_grant') == 1
    # 同時の 2 本
    member2 = new_member()
    token2 = _issue_raw_token(member2)
    op2 = str(uuid.uuid4())
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: _api_grant(token2, 3000, op2), range(2)))
    assert sorted(r.get('result', r.get('code')) for r in results) == ['applied', 'duplicate']
    assert balance(member2) == 30 and ledger_count(member2, 'venue_grant') == 1


def test_APIで0ポイントになる金額は400のzero_pointsでトークンは残る(api_db):
    """API の関数で 99 円（1% で 0 ポイント）を送ると 400 zero_points。トークンは残り、そのあと 100 円は付与できる。"""
    settings(True, 100)
    member = new_member()
    token = _issue_raw_token(member)
    assert _api_grant(token, 99, str(uuid.uuid4()), expected=0) == {'status': 400, 'code': 'zero_points'}
    assert token_exists(hashlib.sha256(token.encode('ascii')).hexdigest())
    assert _api_grant(token, 100, str(uuid.uuid4()))['points'] == 1
