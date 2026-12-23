"""043（会場での QR 会員証によるポイントの使用と付与の同時の確定）を、ネットワークを遮断した使い捨ての PostgreSQL で流して確かめる。

実行の条件:
    環境変数 POINTS_V2_TEST_CONTAINER に、テスト専用のコンテナ名（claude-points-test-041）を入れる。
    コンテナは `docker run -d --name claude-points-test-041 --network none -e POSTGRES_HOST_AUTH_METHOD=trust postgres:15-alpine`
    で作る（ネットワークなし・ローカルのイメージだけ）。指定が無ければ全部スキップする（本番にはつながない）。
    041・042 のテストと同じコンテナを使うが、DB の名前を分けている（vu_ で始まる）。

やること:
    Supabase の役割・auth.users・events の最小の形を入れてから、本物のマイグレーション
    （010・029・030・033・035・036・038・041・042、最後に 043 を 2 回）を流し、
    会員証の発行（使う量つき）・確認・使用と付与の確定・冪等（内容違いの再送・トークンが消えたあとの再送）・
    同時実行（同じ会員の 2 重の確定・オンラインの購入の確保 attempt_reserve_v2 との競合）・残高不足・use_points_mismatch・
    取り消し（使用の戻し）・権限・流し直し（043 の 2 回目・042 のあとの 043・041 → 042 → 043）を確かめる。
    API の関数（venue_points.grant_venue_points）も、DB の呼び出しだけこのコンテナに向けて通す。
"""
import concurrent.futures
import hashlib
import json
import os
from pathlib import Path
import secrets
import subprocess
import time
import uuid
from unittest.mock import patch

import pytest
from fastapi import HTTPException

from app.routes import venue_points

# 変数の内容: CONTAINER: 検証用コンテナの名前（未指定なら空）、EXPECTED_CONTAINER: 許すコンテナ名（ほかへの接続を防ぐ）。
CONTAINER = os.environ.get('POINTS_V2_TEST_CONTAINER', '')
EXPECTED_CONTAINER = 'claude-points-test-041'
pytestmark = pytest.mark.skipif(not CONTAINER, reason='隔離された検証用 PostgreSQL（POINTS_V2_TEST_CONTAINER）が未指定')

# 変数の内容: MIGRATIONS: マイグレーションのフォルダ、SQL_041・SQL_042・SQL_043: それぞれのファイル。
MIGRATIONS = Path(__file__).resolve().parents[2] / 'migrations'
SQL_041 = MIGRATIONS / '041_points.sql'
SQL_042 = MIGRATIONS / '042_venue_points.sql'
SQL_043 = MIGRATIONS / '043_venue_use.sql'
# 変数の内容: BASE_MIGRATIONS: 041 の前に流すマイグレーション（ファイル名）。
BASE_MIGRATIONS = (
    '010_shop.sql', '029_orders_checkout_id.sql', '030_checkout_attempts.sql', '033_order_delivery_methods.sql',
    '035_recover_seal_checkout.sql', '036_admin_users.sql', '038_members.sql',
)
# 変数の内容: DB: ふだんのテストで使う DB。
DB = 'vu_043'
# 変数の内容: ACTOR・ACTOR2: 操作する管理者のユーザー ID（会員ではない）。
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


def run_file(path: Path, db: str, check: bool = True) -> subprocess.CompletedProcess:
    """マイグレーションのファイルを 1 つ流す。"""
    return sql(path.read_text(encoding='utf-8'), db=db, check=check)


def fresh_db(name: str, *, run_043: bool = True) -> None:
    """DB を作り直し、土台・前提のマイグレーション・041・042（と 043 を 2 回）を流す。"""
    sql(f'DROP DATABASE IF EXISTS {name};', db='postgres')
    sql(f'CREATE DATABASE {name};', db='postgres')
    sql(BOOTSTRAP, db=name)
    for file in BASE_MIGRATIONS:
        run_file(MIGRATIONS / file, name)
    run_file(SQL_041, name)
    run_file(SQL_042, name)
    if run_043:
        run_file(SQL_043, name)
        run_file(SQL_043, name)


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


def give(member: str, points: int, db: str = DB) -> None:
    """会員に points ポイントを持たせる（管理者の調整で足す）。"""
    out = json.loads(val(f"SELECT public.point_admin_adjust('{member}', {points}, 'テスト', '{uuid.uuid4()}', '{ACTOR}');", db=db))
    assert out['ok'] is True, out


def issue(member: str, use: int = 0, ttl: int | None = None, db: str = DB) -> tuple[str, dict]:
    """member_issue_card_token_v2 で会員証のトークンを発行し、(トークンの SHA-256, 戻り値の辞書) を返す。"""
    token = secrets.token_urlsafe(32)
    token_hash = hashlib.sha256(token.encode('ascii')).hexdigest()
    ttl = (120 if use > 0 else 300) if ttl is None else ttl
    out = json.loads(val(f"SELECT public.member_issue_card_token_v2('{member}', '{token_hash}', {ttl}, {use});", db=db))
    return token_hash, out


def issue_ok(member: str, use: int = 0, db: str = DB) -> str:
    """発行が成功することを確かめて、トークンの SHA-256 を返す。"""
    token_hash, out = issue(member, use, db=db)
    assert out['ok'] is True, out
    return token_hash


def raw_token(member: str, use: int, db: str = DB) -> str:
    """発行の関数を通さずにトークンの行を直接入れ、SHA-256 を返す（同じ会員に使用つきのトークンを 2 つ持たせる試験用）。"""
    token_hash = hashlib.sha256(secrets.token_bytes(32)).hexdigest()
    sql(f"INSERT INTO public.member_card_tokens (token_hash, user_id, expires_at, use_points) "
        f"VALUES ('{token_hash}', '{member}', now() + interval '2 minutes', {use});", db=db)
    return token_hash


def settings(enabled: bool = True, rate: int = 100, db: str = DB) -> None:
    """スイッチと付与率を設定する。"""
    sql(f"SELECT public.point_set_enabled({str(enabled).lower()}, '{ACTOR}'); SELECT public.point_set_rate({rate}, '{ACTOR}');", db=db)


def settle(token_hash: str, amount: int, used: int = 0, expected: int | None = None, *, op: str | None = None,
           actor: str = ACTOR, rate: int = 100, db: str = DB, role: str | None = None) -> dict:
    """point_venue_settle を呼び、戻り値の jsonb を辞書で返す（expected を省けば rate で (A − U) から計算した値）。"""
    op = op or str(uuid.uuid4())
    expected = (amount - used) * rate // 10000 if expected is None else expected
    prefix = f'SET ROLE {role}; ' if role else ''
    return json.loads(val(f"{prefix}SELECT public.point_venue_settle('{token_hash}', {amount}, {used}, {expected}, NULL, "
                          f"'{op}', '{actor}');", db=db))


def revoke(grant_id: str, reason: str = '金額の入力ミス', actor: str = ACTOR, db: str = DB) -> dict:
    """point_venue_revoke を呼び、戻り値の jsonb を辞書で返す。"""
    return json.loads(val(f"SELECT public.point_venue_revoke('{grant_id}', '{reason}', '{actor}');", db=db))


def resolve(token_hash: str, db: str = DB) -> dict:
    """point_venue_resolve を呼び、戻り値の jsonb を辞書で返す。"""
    return json.loads(val(f"SELECT public.point_venue_resolve('{token_hash}');", db=db))


def balance(member: str, db: str = DB) -> int:
    """口座の残高を返す（口座が無ければ 0）。"""
    out = val(f"SELECT balance FROM public.point_accounts WHERE member_id = '{member}';", db=db)
    return int(out) if out else 0


def ledger(member: str, db: str = DB) -> list[tuple[str, int]]:
    """会員の台帳を書いた順に [(種類, 増減)] で返す。"""
    out = val(f"SELECT string_agg(kind||':'||delta, ',' ORDER BY id) FROM public.point_ledger WHERE member_id = '{member}';", db=db)
    return [(k, int(d)) for k, d in (item.split(':') for item in out.split(','))] if out else []


def token_exists(token_hash: str, db: str = DB) -> bool:
    """トークンの行がまだあるかを返す。"""
    return val(f"SELECT count(*) FROM public.member_card_tokens WHERE token_hash = '{token_hash}';", db=db) == '1'


def clear_today(actor: str, db: str = DB) -> None:
    """上限に響かないよう、この管理者の記録をすべて取り消し扱いにする（トリガーを一時的に外して直接書く。テスト専用）。"""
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
def _reset():
    """テストごとに、管理者の今日の合計を 0 に戻し、スイッチ ON・1% に戻す。"""
    clear_today(ACTOR)
    clear_today(ACTOR2)
    settings(True, 100)
    yield


# ------------------------------------------------------------
# 移行・権限
# ------------------------------------------------------------

def test_新しい関数はservice_roleだけが実行でき定数とトリガーはだれも実行できない():
    """043 で作った・作り直した関数は SECURITY DEFINER・search_path 空で service_role だけ。定数とトリガーの関数はだれも実行できない。"""
    exposed = ['public.member_issue_card_token_v2(uuid,text,integer,integer)', 'public.point_venue_resolve(text)',
               'public.point_venue_settle(text,integer,integer,integer,uuid,uuid,uuid)',
               'public.point_venue_grant(text,integer,integer,uuid,uuid,uuid)', 'public.point_venue_revoke(uuid,text,uuid)',
               'public.member_withdraw(uuid)']
    for fn in exposed:
        assert val(f"SELECT has_function_privilege('service_role', '{fn}', 'EXECUTE');") == 't', fn
        for role in ('anon', 'authenticated'):
            assert val(f"SELECT has_function_privilege('{role}', '{fn}', 'EXECUTE');") == 'f', (fn, role)
        assert val(f"SELECT prosecdef||'|'||array_to_string(proconfig, ';') FROM pg_proc WHERE oid = '{fn}'::regprocedure;") \
            in ('true|search_path=""', "true|search_path=''"), fn
    for fn in ('public.venue_use_config()', 'public.venue_point_grants_guard()', 'public.venue_point_config()'):
        for role in ('anon', 'authenticated', 'service_role'):
            assert val(f"SELECT has_function_privilege('{role}', '{fn}', 'EXECUTE');") == 'f', (fn, role)
    # 制約は確かめた状態
    rows = val("""SELECT string_agg(conname || ':' || convalidated, ',' ORDER BY conname) FROM pg_constraint
        WHERE conname IN ('point_ledger_kind_check', 'point_ledger_delta_sign_check', 'point_ledger_venue_actor_check',
                          'venue_point_grants_points_check', 'venue_point_grants_used_points_check',
                          'member_card_tokens_use_points_check');""")
    assert rows.count(':true') == 6 and ':false' not in rows
    # member_withdraw は会場の記録を外す版（042 と同じ中身）
    assert val("SELECT position('venue_point_grants' IN pg_get_functiondef('public.member_withdraw(uuid)'::regprocedure)) > 0;") == 't'


def test_service_roleで発行と確定と取り消しができる():
    """サーバーと同じ service_role で、発行（v2）・確定（settle）・取り消しが通ること。"""
    member = new_member()
    give(member, 1000)
    th = hashlib.sha256(secrets.token_bytes(32)).hexdigest()
    out = json.loads(val(f"SET ROLE service_role; SELECT public.member_issue_card_token_v2('{member}', '{th}', 120, 300);"))
    assert out['ok'] is True and out['use_points'] == 300
    result = settle(th, 5000, 300, role='service_role')
    assert result['ok'] is True and result['used_points'] == 300
    out = json.loads(val(f"SET ROLE service_role; SELECT public.point_venue_revoke('{result['grant_id']}', 'テスト', '{ACTOR}');"))
    assert out['result'] == 'revoked' and out['points_refunded'] == 300


def test_台帳の会場の使用と戻しは符号と管理者が決まっている():
    """venue_use は負・actor_id 必須、venue_use_refund は正・actor_id 必須でなければ台帳に入らないこと。"""
    member = new_member()
    sql(f"INSERT INTO public.point_accounts (member_id) VALUES ('{member}') ON CONFLICT DO NOTHING;")
    for kind, delta, actor in (('venue_use', 10, f"'{ACTOR}'"), ('venue_use', -10, 'NULL'),
                               ('venue_use_refund', -10, f"'{ACTOR}'"), ('venue_use_refund', 10, 'NULL')):
        res = sql(f"INSERT INTO public.point_ledger (member_id, operation_key, kind, delta, balance_after, actor_id) "
                  f"VALUES ('{member}', 'x:{uuid.uuid4()}', '{kind}', {delta}, 0, {actor});", check=False)
        assert res.returncode != 0 and 'violates check constraint' in res.stderr, (kind, delta, actor)


def test_監査の表のCHECKと使用の列の書き換えはトリガーが拒む():
    """used_points は 100 の倍数・金額以下・付与と使用のどちらかが正。used_points の書き換えはトリガーが拒む。"""
    member = new_member()
    base = ("INSERT INTO public.venue_point_grants (member_id, actor_id, amount_yen, used_points, rate_bp, points, token_hash, "
            "operation_id) VALUES ('{m}', '{a}', {amt}, {used}, 100, {pts}, '{h}', '{op}');")
    for amt, used, pts in ((1000, 150, 8), (100, 200, 0), (1000, 0, 0), (1000, 300, 10)):
        res = sql(base.format(m=member, a=ACTOR, amt=amt, used=used, pts=pts, h='a' * 64, op=uuid.uuid4()), check=False)
        assert res.returncode != 0 and 'violates check constraint' in res.stderr, (amt, used, pts)
    # 全額ポイント（付与 0・使用あり）は入る
    sql(base.format(m=member, a=ACTOR, amt=300, used=300, pts=0, h='a' * 64, op=uuid.uuid4()))
    give(member, 1000)
    gid = settle(issue_ok(member, 500), 5000, 500)['grant_id']
    res = sql(f"UPDATE public.venue_point_grants SET used_points = 0 WHERE id = '{gid}';", check=False)
    assert res.returncode != 0 and 'venue_point_grants_guard' in res.stderr


# ------------------------------------------------------------
# 会員証の発行（使う量つき）
# ------------------------------------------------------------

def test_発行は使う量をトークンに結びつけ有効時間は使用つき120秒付与だけ300秒():
    """使う量 300 のトークンは 120 秒（長く頼んでも 120 秒まで）、付与だけは 300 秒。use_points がトークンに入る。"""
    member = new_member()
    give(member, 1000)
    th, out = issue(member, 300, ttl=600)
    assert out['ok'] is True and out['use_points'] == 300 and out['ttl_seconds'] == 120
    assert val(f"SELECT use_points FROM public.member_card_tokens WHERE token_hash = '{th}';") == '300'
    th0, out0 = issue(member, 0, ttl=300)
    assert out0['ttl_seconds'] == 300 and out0['use_points'] == 0
    assert val(f"SELECT use_points FROM public.member_card_tokens WHERE token_hash = '{th0}';") == '0'


def test_発行は100の倍数とスイッチと残高を確かめ断ればトークンを作らない():
    """150・負は invalid_use_points、スイッチ OFF は points_disabled、残高（期限切れは 0）より多いと insufficient_balance。"""
    member = new_member()
    give(member, 500)
    for use, reason in ((150, 'invalid_use_points'), (-100, 'invalid_use_points'), (600, 'insufficient_balance')):
        th, out = issue(member, use)
        assert out == {'ok': False, 'reason': reason}, use
        assert not token_exists(th)
    assert issue(member, 500)[1]['ok'] is True
    settings(False, 100)
    assert issue(member, 100)[1] == {'ok': False, 'reason': 'points_disabled'}
    # 付与だけはスイッチ OFF でも発行できる（042 と同じ。付与のときに DB が断る）
    assert issue(member, 0)[1]['ok'] is True
    settings(True, 100)
    sql(f"UPDATE public.point_accounts SET expires_at = now() - interval '1 second' WHERE member_id = '{member}';")
    assert issue(member, 100)[1] == {'ok': False, 'reason': 'insufficient_balance'}
    # 口座が無い会員・退会済みの会員
    assert issue(new_member(), 100)[1] == {'ok': False, 'reason': 'insufficient_balance'}
    gone = new_member()
    sql(f"UPDATE public.members SET withdrawn_at = now() WHERE user_id = '{gone}';")
    assert issue(gone, 0)[1] == {'ok': False, 'reason': 'member_withdrawn'}


def test_作り直すと古い使用つきのトークンは消え付与だけのトークンは残る():
    """会員証を作り直すと、同じ会員の使用つきのトークンは消える（確定は token_invalid）。付与だけのトークンは残る。"""
    member = new_member()
    give(member, 1000)
    grant_only = issue_ok(member, 0)
    old_use = issue_ok(member, 300)
    new_use = issue_ok(member, 200)
    assert not token_exists(old_use) and token_exists(grant_only) and token_exists(new_use)
    assert settle(old_use, 5000, 300) == {'ok': False, 'reason': 'token_invalid'}
    # 付与だけを作り直しても、使用つきは消える
    issue_ok(member, 0)
    assert not token_exists(new_use) and token_exists(grant_only)


# ------------------------------------------------------------
# 確認（resolve）
# ------------------------------------------------------------

def test_確認はトークンの使う量と直近の使用を返す():
    """resolve の use_points はトークンの値。recent の各行に used_points が入る。"""
    member = new_member()
    give(member, 1000)
    th = issue_ok(member, 300)
    out = resolve(th)
    assert out['found'] is True and out['use_points'] == 300 and out['balance'] == 1000
    assert out['recent'] == []
    settle(th, 5000, 300)
    recent = resolve(issue_ok(member, 0))['recent']
    assert [(r['amount_yen'], r['used_points'], r['points'], r['revoked']) for r in recent] == [(5000, 300, 47, False)]
    assert resolve(issue_ok(member, 0))['use_points'] == 0


# ------------------------------------------------------------
# 確定（settle）
# ------------------------------------------------------------

def test_使用と付与を1回で確定し台帳は使用から先に書く():
    """残高 1000・金額 5000・使用 300・率 1% → 付与 47。台帳は venue_use(-300) → venue_grant(+47)、残高 747、トークンは消える。"""
    member = new_member()
    give(member, 1000)
    th = issue_ok(member, 300)
    op = str(uuid.uuid4())
    result = settle(th, 5000, 300, op=op)
    assert result['ok'] is True and result['result'] == 'applied'
    assert (result['amount_yen'], result['used_points'], result['points'], result['balance']) == (5000, 300, 47, 747)
    assert ledger(member)[-2:] == [('venue_use', -300), ('venue_grant', 47)]
    assert val(f"SELECT actor_id FROM public.point_ledger WHERE operation_key = 'venue_use:{op}';") == ACTOR
    assert val(f"SELECT count(*) FROM public.point_ledger WHERE operation_key = 'venue:{op}';") == '1'
    assert val(f"SELECT amount_yen||'|'||used_points||'|'||points FROM public.venue_point_grants "
               f"WHERE id = '{result['grant_id']}';") == '5000|300|47'
    assert not token_exists(th) and balance(member) == 747
    assert val(f"SELECT expires_at > now() + interval '364 days' AND last_purchase_at > now() - interval '1 minute' "
               f"FROM public.point_accounts WHERE member_id = '{member}';") == 't'
    assert_ledger_consistent()


def test_全額ポイントは付与0で使用だけを記録する():
    """金額 300・使用 300 は付与 0。台帳は venue_use だけ、監査の表は points 0・used_points 300。"""
    member = new_member()
    give(member, 300)
    result = settle(issue_ok(member, 300), 300, 300)
    assert result['ok'] is True and result['points'] == 0 and result['balance'] == 0
    assert ledger(member)[-1] == ('venue_use', -300)
    assert val(f"SELECT count(*) FROM public.point_ledger WHERE member_id = '{member}' AND kind = 'venue_grant';") == '0'
    assert_ledger_consistent()


def test_率が0なら使用だけ確定し使用も0ならzero_points():
    """率 0%: 使用 200 なら付与 0 で確定。使用 0 なら zero_points で断りトークンは残る。"""
    settings(True, 0)
    member = new_member()
    give(member, 500)
    result = settle(issue_ok(member, 200), 10000, 200, rate=0)
    assert result['ok'] is True and result['points'] == 0 and result['balance'] == 300
    th = issue_ok(member, 0)
    assert settle(th, 10000, 0, rate=0) == {'ok': False, 'reason': 'zero_points'}
    assert token_exists(th)


def test_使う量がトークンと違えばuse_points_mismatchで何も変えない():
    """トークンが 300 なのに 0・200 を送る、トークンが 0 なのに 300 を送ると use_points_mismatch。トークン・台帳・口座は変わらない。"""
    member = new_member()
    give(member, 1000)
    th = issue_ok(member, 300)
    before = ledger(member)
    assert settle(th, 5000, 0) == {'ok': False, 'reason': 'use_points_mismatch'}
    assert settle(th, 5000, 200) == {'ok': False, 'reason': 'use_points_mismatch'}
    assert token_exists(th) and ledger(member) == before and balance(member) == 1000
    th0 = raw_token(member, 0)
    assert settle(th0, 5000, 300) == {'ok': False, 'reason': 'use_points_mismatch'}
    assert token_exists(th0)
    # 旧サーバー用の point_venue_grant（使用 0 として確定）は、使用つきのトークンを断る
    out = json.loads(val(f"SELECT public.point_venue_grant('{th}', 5000, 50, NULL, '{uuid.uuid4()}', '{ACTOR}');"))
    assert out == {'ok': False, 'reason': 'use_points_mismatch'}
    assert token_exists(th)


def test_残高が足りなければinsufficient_balanceで何も書かない():
    """発行のあとで残高が減っていれば insufficient_balance。トークンは残り、台帳・監査の表は変わらない。口座が無ければ作らない。"""
    member = new_member()
    give(member, 500)
    th = issue_ok(member, 500)
    give(member, -200)
    before = ledger(member)
    assert settle(th, 5000, 500) == {'ok': False, 'reason': 'insufficient_balance'}
    assert token_exists(th) and ledger(member) == before
    assert val(f"SELECT count(*) FROM public.venue_point_grants WHERE member_id = '{member}';") == '0'
    nobody = new_member()
    th2 = raw_token(nobody, 100)
    assert settle(th2, 5000, 100) == {'ok': False, 'reason': 'insufficient_balance'}
    assert val(f"SELECT count(*) FROM public.point_accounts WHERE member_id = '{nobody}';") == '0'


def test_期限切れの残高は確かめる前に失効させ足りなければ断る():
    """期限切れの残高 500 で使用 300 を送ると、失効（expire）は書かれ、確定は insufficient_balance（トークンは残る）。"""
    member = new_member()
    give(member, 500)
    th = issue_ok(member, 300)
    sql(f"UPDATE public.point_accounts SET expires_at = now() - interval '1 second' WHERE member_id = '{member}';")
    assert settle(th, 5000, 300) == {'ok': False, 'reason': 'insufficient_balance'}
    assert ledger(member)[-1] == ('expire', -500) and token_exists(th)
    assert_ledger_consistent()


def test_入力の誤りと使用が金額を超える():
    """使用 150 は invalid_input、使用 > 金額は use_exceeds_amount、100,001 円は over_limit。トークンは残る。"""
    member = new_member()
    give(member, 1000)
    th = issue_ok(member, 300)
    assert settle(th, 5000, 150) == {'ok': False, 'reason': 'invalid_input'}
    assert settle(th, 5000, -100) == {'ok': False, 'reason': 'invalid_input'}
    assert settle(th, 200, 300, expected=0) == {'ok': False, 'reason': 'use_exceeds_amount'}
    assert settle(th, 100001, 300) == {'ok': False, 'reason': 'over_limit'}
    assert token_exists(th)


def test_スイッチOFF_率の変更_自分自身_1日の上限はトークンを消す前に断る():
    """points_disabled・rate_changed・self_grant・daily_limit はトークンを残し、台帳を変えない。1 日の上限は金額 A の合計で数える。"""
    member = new_member()
    give(member, 1000)
    th = issue_ok(member, 300)
    settings(False, 100)
    assert settle(th, 5000, 300) == {'ok': False, 'reason': 'points_disabled'}
    settings(True, 200)
    assert settle(th, 5000, 300, expected=47) == {'ok': False, 'reason': 'rate_changed'}
    settings(True, 100)
    assert settle(th, 5000, 300, actor=member) == {'ok': False, 'reason': 'self_grant'}
    others = new_member()
    for _ in range(3):
        assert settle(issue_ok(others, 0), 100000, 0)['ok'] is True
    assert settle(th, 300, 300) == {'ok': False, 'reason': 'daily_limit'}
    assert token_exists(th) and balance(member) == 1000


def test_同じ操作の再送は記録された値でduplicateになり使用が違えばoperation_conflict():
    """同じ operation_id・同じ内容なら duplicate（金額・使用・付与は記録の値）。使用だけ違っても operation_conflict。
    トークンが消えたあとの同じ操作の再送も duplicate（台帳は増えない）。"""
    member = new_member()
    give(member, 1000)
    th = issue_ok(member, 300)
    op = str(uuid.uuid4())
    first = settle(th, 5000, 300, op=op)
    assert not token_exists(th)
    again = settle(th, 5000, 300, op=op)
    assert again == {'ok': True, 'result': 'duplicate', 'amount_yen': 5000, 'used_points': 300, 'points': 47,
                     'balance': 747, 'grant_id': first['grant_id'], 'name_initial': '山'}
    assert settle(th, 5000, 200, op=op) == {'ok': False, 'reason': 'operation_conflict'}
    assert settle(th, 5000, 0, op=op) == {'ok': False, 'reason': 'operation_conflict'}
    assert settle(th, 6000, 300, op=op) == {'ok': False, 'reason': 'operation_conflict'}
    assert len([k for k, _ in ledger(member) if k == 'venue_use']) == 1 and balance(member) == 747


def test_同じ会員の2つの使用つきトークンを同時に確定しても残高を超えない():
    """残高 1000 の会員の 2 つのトークン（各 600）を別々の管理者が同時に確定すると、片方は applied、片方は insufficient_balance。"""
    member = new_member()
    give(member, 1000)
    tokens = [raw_token(member, 600), raw_token(member, 600)]
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda args: settle(args[0], 5000, 600, actor=args[1]), zip(tokens, [ACTOR, ACTOR2])))
    assert sorted(r.get('result', r.get('reason')) for r in results) == ['applied', 'insufficient_balance']
    assert balance(member) == 1000 - 600 + 44
    assert_ledger_consistent()


def test_同じトークンで同時に確定しても1回だけ():
    """別々の管理者が同じ使用つきトークンで同時に確定すると、片方だけ applied、もう片方は token_used か token_invalid。"""
    member = new_member()
    give(member, 1000)
    th = issue_ok(member, 300)
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda actor: settle(th, 5000, 300, actor=actor), [ACTOR, ACTOR2]))
    oks = [r for r in results if r['ok']]
    ngs = [r for r in results if not r['ok']]
    assert len(oks) == 1 and len(ngs) == 1 and ngs[0]['reason'] in ('token_used', 'token_invalid')
    assert balance(member) == 747


def _new_attempt(member: str, points: int, price: int = 1000) -> str:
    """オンラインの購入の試行（processing・snapshot つき）を作り、checkout_id を返す。"""
    product = val(f"INSERT INTO public.products (name, price, stock) VALUES ('鉢', {price}, 10) RETURNING id;")
    snapshot = {'order': {'customer_name': '山田', 'customer_email': 't@example.com', 'customer_phone': '0000000000',
                          'postal_code': '1000001', 'prefecture': '東京都', 'city': '千代田区', 'address_line1': '1-1',
                          'address_line2': None, 'note': None, 'subtotal': price, 'shipping_fee': 500,
                          'total': price - points + 500, 'delivery_method': 'standard', 'points_used': points,
                          'member_id': member},
                'items': [{'product_id': product, 'product_name': '鉢', 'price': price, 'quantity': 1}]}
    cid = str(uuid.uuid4())
    body = json.dumps(snapshot, ensure_ascii=False).replace("'", "''")
    sql(f"INSERT INTO public.checkout_attempts (checkout_id, fingerprint, attempt_no, status, snapshot) "
        f"VALUES ('{cid}', 'fp', 1, 'processing', '{body}'::jsonb);")
    return cid


def test_オンラインの確保が口座を持っている間の確定は待ってから残高不足で断る():
    """オンラインの購入が 600 を確保して確定していない間に、会場で 600 を確定すると、口座のロックを待ってから
    insufficient_balance になる（トークンは残る）。逆の順（会場が先）なら、オンラインの確保が points_insufficient。"""
    member = new_member()
    give(member, 1000)
    cid = _new_attempt(member, 600)
    th = issue_ok(member, 600)

    def online():
        """確保してから 1.5 秒待って確定する。"""
        return sql(f"BEGIN; SELECT ok||'|'||reason FROM public.attempt_reserve_v2('{cid}', 1, 600); "
                   f"SELECT pg_sleep(1.5); COMMIT;").stdout

    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(online)
        time.sleep(0.5)
        started = time.monotonic()
        venue = settle(th, 5000, 600)
        waited = time.monotonic() - started
        assert 'true|ok' in future.result()
    assert venue == {'ok': False, 'reason': 'insufficient_balance'}
    assert waited > 0.5 and token_exists(th) and balance(member) == 400
    # 逆の順: 会場の確定が口座を持っている間のオンラインの確保
    member2 = new_member()
    give(member2, 1000)
    cid2 = _new_attempt(member2, 600)
    th2 = issue_ok(member2, 600)
    op = str(uuid.uuid4())

    def venue_first():
        """会場で確定してから 1.5 秒待って確定する。"""
        return sql(f"BEGIN; SELECT public.point_venue_settle('{th2}', 5000, 600, 44, NULL, '{op}', '{ACTOR}'); "
                   f"SELECT pg_sleep(1.5); COMMIT;").stdout

    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(venue_first)
        time.sleep(0.5)
        online_out = val(f"SELECT ok||'|'||reason FROM public.attempt_reserve_v2('{cid2}', 1, 600);")
        assert '"applied"' in future.result()
    assert online_out == 'false|points_insufficient'
    assert balance(member2) == 444
    assert_ledger_consistent()


def test_確定の途中の退会は確定を待ってから台帳を消す():
    """確定のトランザクションが終わっていない間に退会すると、退会は待たされ、確定後に台帳を消して監査の表の会員を外す。"""
    member = new_member()
    give(member, 1000)
    th = issue_ok(member, 300)
    op = str(uuid.uuid4())

    def first():
        """確定してから 1.5 秒待って確定する。"""
        return sql(f"BEGIN; SELECT public.point_venue_settle('{th}', 5000, 300, 47, NULL, '{op}', '{ACTOR}'); "
                   f"SELECT pg_sleep(1.5); COMMIT;").stdout

    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(first)
        time.sleep(0.5)
        out = val(f"SELECT public.member_withdraw('{member}');")
        future.result()
    assert out == 'withdrawn'
    assert ledger(member) == []
    assert val(f"SELECT COALESCE(member_id::text, 'NULL')||'|'||used_points FROM public.venue_point_grants "
               f"WHERE operation_id = '{op}';") == 'NULL|300'


# ------------------------------------------------------------
# 取り消し
# ------------------------------------------------------------

def test_取り消しは使用を戻してから付与を取り消し二度目はduplicate():
    """使用 300・付与 47 を取り消すと、台帳は venue_use_refund(+300) → venue_revoke(-47)、残高は元の 1000。二度目は duplicate。"""
    member = new_member()
    give(member, 1000)
    result = settle(issue_ok(member, 300), 5000, 300)
    gid = result['grant_id']
    out = revoke(gid, actor=ACTOR2)
    assert out == {'ok': True, 'result': 'revoked', 'points_revoked': 47, 'points_refunded': 300, 'balance': 1000}
    assert ledger(member)[-2:] == [('venue_use_refund', 300), ('venue_revoke', -47)]
    assert val(f"SELECT actor_id FROM public.point_ledger WHERE operation_key = 'venue_use_refund:{gid}';") == ACTOR2
    assert revoke(gid) == {'ok': True, 'result': 'duplicate', 'points_revoked': 0, 'points_refunded': 0, 'balance': 1000}
    assert_ledger_consistent()


def test_全額ポイントの取り消しは使用の戻しだけ():
    """付与 0 の記録を取り消すと、venue_use_refund だけを書き、points_revoked は 0。"""
    member = new_member()
    give(member, 300)
    gid = settle(issue_ok(member, 300), 300, 300)['grant_id']
    out = revoke(gid)
    assert out == {'ok': True, 'result': 'revoked', 'points_revoked': 0, 'points_refunded': 300, 'balance': 300}
    assert ledger(member)[-1] == ('venue_use_refund', 300)


def test_取り消しで付与分を使い切っていれば残高は負になってもよい():
    """使用 300・付与 47 のあと付与分 47 を使い切ってから取り消すと、+300 → -47 で残高は 253（使った分を差し引く）。
    付与だけの記録で付与分を使い切っていれば、取り消しで残高は負になる（042 と同じく認める）。"""
    member = new_member()
    give(member, 300)
    gid = settle(issue_ok(member, 300), 5000, 300)['grant_id']
    assert balance(member) == 47
    give(member, -47)
    out = revoke(gid)
    assert out['balance'] == 300 - 47 and out['points_refunded'] == 300
    # 付与だけの記録で使い切っていれば負になる
    member2 = new_member()
    gid2 = settle(issue_ok(member2, 0), 10000, 0)['grant_id']
    give(member2, -100)
    assert revoke(gid2)['balance'] == -100
    assert_ledger_consistent()


def test_取り消しの台帳のキーが食い違えば全体を取り消す():
    """使用の戻しのキーがすでに台帳にある（食い違い）と、取り消しは例外で止まり、取り消しの記録も付与の取り消しも残らない。"""
    member = new_member()
    give(member, 1000)
    gid = settle(issue_ok(member, 300), 5000, 300)['grant_id']
    sql(f"SELECT public.point_ledger_append('{member}', 'venue_use_refund:{gid}', 'venue_use_refund', 1, NULL, '{ACTOR}');")
    res = sql(f"SELECT public.point_venue_revoke('{gid}', 'テスト', '{ACTOR}');", check=False)
    assert res.returncode != 0 and '使用の戻し' in res.stderr
    assert val(f"SELECT revoked_at IS NULL FROM public.venue_point_grants WHERE id = '{gid}';") == 't'
    assert val(f"SELECT count(*) FROM public.point_ledger WHERE operation_key = 'venue_revoke:{gid}';") == '0'


# ------------------------------------------------------------
# 流し直し
# ------------------------------------------------------------

def test_043の前の042の記録はそのまま残り043のあとも取り消せる():
    """043 を流す前に 042 の関数で付与した記録は used_points = 0 になり、043 の取り消しで venue_revoke だけを書く。"""
    db = 'vu_before'
    fresh_db(db, run_043=False)
    settings(True, 100, db=db)
    member = new_member(db=db)
    token = hashlib.sha256(secrets.token_bytes(32)).hexdigest()
    assert val(f"SELECT public.member_issue_card_token('{member}', '{token}', 300) IS NOT NULL;", db=db) == 't'
    old = json.loads(val(f"SELECT public.point_venue_grant('{token}', 10000, 100, NULL, '{uuid.uuid4()}', '{ACTOR}');", db=db))
    assert old['ok'] is True
    run_file(SQL_043, db)
    assert val(f"SELECT used_points FROM public.venue_point_grants WHERE id = '{old['grant_id']}';", db=db) == '0'
    out = revoke(old['grant_id'], db=db)
    assert out == {'ok': True, 'result': 'revoked', 'points_revoked': 100, 'points_refunded': 0, 'balance': 0}
    assert_ledger_consistent(db)


def test_041と042と043の順に流し直すと止まらず043の版に戻る():
    """付与だけの記録がある DB で 041 → 042 → 043 の順に流し直すと止まらない。042 のあとは関数が 042 の版に戻り
    （resolve に use_points が無い）、043 を流すと 043 の版になる。記録・残高は変わらない。"""
    db = 'vu_rerun'
    fresh_db(db)
    settings(True, 100, db=db)
    member = new_member(db=db)
    settle(issue_ok(member, 0, db=db), 10000, 0, db=db)
    before = val("SELECT string_agg(id::text||':'||amount_yen||':'||used_points, ',' ORDER BY id) FROM public.venue_point_grants;", db=db)
    run_file(SQL_041, db)
    run_file(SQL_042, db)
    th = issue_ok(member, 0, db=db)
    assert 'use_points' not in resolve(th, db=db)
    run_file(SQL_043, db)
    assert resolve(th, db=db)['use_points'] == 0
    assert val("SELECT position('used_points' IN pg_get_functiondef('public.venue_point_grants_guard()'::regprocedure)) > 0;", db=db) == 't'
    assert val("SELECT position('venue_point_grants' IN pg_get_functiondef('public.member_withdraw(uuid)'::regprocedure)) > 0;", db=db) == 't'
    assert val("SELECT string_agg(id::text||':'||amount_yen||':'||used_points, ',' ORDER BY id) FROM public.venue_point_grants;", db=db) == before
    assert balance(member, db) == 100
    assert_ledger_consistent(db)


def test_使用の記録ができたあとの042の流し直しは止まって何も変えず043は流し直せる():
    """venue_use の台帳の行・used_points > 0 の記録があると、042 は CHECK に反して止まる（関数も 043 の版のまま）。
    そのあとの 043 の流し直しは通り、記録は変わらない。"""
    db = 'vu_rerun_use'
    fresh_db(db)
    settings(True, 100, db=db)
    member = new_member(db=db)
    give(member, 1000, db=db)
    settle(issue_ok(member, 300, db=db), 5000, 300, db=db)
    result = run_file(SQL_042, db, check=False)
    assert result.returncode != 0 and 'is violated by some row' in result.stderr
    th = issue_ok(member, 0, db=db)
    assert resolve(th, db=db)['use_points'] == 0
    run_file(SQL_043, db)
    assert val("SELECT count(*)||':'||sum(used_points) FROM public.venue_point_grants;", db=db) == '1:300'
    assert balance(member, db) == 747
    assert_ledger_consistent(db)


def test_041を流し直したあと043だけを流せばmember_withdrawが戻り退会で使用つきの記録も会員が外れる():
    """使用つきの記録がある DB で 041 を流し直すと member_withdraw は 041 の版に戻る（042 は CHECK で止まって直せない）。
    そのあと 043 だけを流せば会場の記録を外す版に戻り、退会で使用つき・付与だけの両方の記録の member_id が NULL になる。"""
    db = 'vu_rerun_041'
    fresh_db(db)
    settings(True, 100, db=db)
    member = new_member(db=db)
    give(member, 1000, db=db)
    used = settle(issue_ok(member, 300, db=db), 5000, 300, db=db)
    plain = settle(issue_ok(member, 0, db=db), 2000, 0, db=db)
    is_venue = ("SELECT position('venue_point_grants' IN "
                "pg_get_functiondef('public.member_withdraw(uuid)'::regprocedure)) > 0;")
    run_file(SQL_041, db)
    assert val(is_venue, db=db) == 'f'
    assert run_file(SQL_042, db, check=False).returncode != 0
    assert val(is_venue, db=db) == 'f'
    run_file(SQL_043, db)
    assert val(is_venue, db=db) == 't'
    for role in ('anon', 'authenticated'):
        assert val(f"SELECT has_function_privilege('{role}', 'public.member_withdraw(uuid)', 'EXECUTE');", db=db) == 'f'
    assert val("SELECT has_function_privilege('service_role', 'public.member_withdraw(uuid)', 'EXECUTE');", db=db) == 't'
    assert val(f"SELECT public.member_withdraw('{member}');", db=db) == 'withdrawn'
    rows = val(f"SELECT string_agg(COALESCE(member_id::text, 'NULL')||':'||amount_yen||':'||used_points||':'||points, ',' "
               f"ORDER BY amount_yen) FROM public.venue_point_grants WHERE id IN ('{used['grant_id']}', '{plain['grant_id']}');",
               db=db)
    assert rows == 'NULL:2000:0:20,NULL:5000:300:47'
    assert ledger(member, db=db) == []


def test_退会で使用つきの記録も会員が外れ取り消しは断る():
    """退会すると、使用つきの記録の member_id も NULL（金額・使用・付与は残る）。取り消しは member_unavailable。"""
    member = new_member()
    give(member, 1000)
    result = settle(issue_ok(member, 300), 5000, 300)
    assert val(f"SELECT public.member_withdraw('{member}');") == 'withdrawn'
    assert val(f"SELECT COALESCE(member_id::text, 'NULL')||'|'||used_points||'|'||points FROM public.venue_point_grants "
               f"WHERE id = '{result['grant_id']}';") == 'NULL|300|47'
    assert revoke(result['grant_id']) == {'ok': False, 'reason': 'member_unavailable'}


def test_鍵が取れなければlock_timeoutで止まり何も変えない():
    """ほかの接続が台帳の鍵を持ったままだと、043 は 5 秒で lock timeout になって止まり、何も変えないこと（流し直せる）。"""
    db = 'vu_lock'
    fresh_db(db, run_043=False)

    def holder():
        """台帳に鍵を取って 8 秒持ち続ける（購入が台帳を長く使っている状態の代わり）。"""
        return sql('BEGIN; LOCK TABLE public.point_ledger IN ACCESS SHARE MODE; SELECT pg_sleep(8); COMMIT;', db=db)

    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(holder)
        time.sleep(1)
        started = time.monotonic()
        result = run_file(SQL_043, db, check=False)
        elapsed = time.monotonic() - started
        future.result()
    assert result.returncode != 0 and 'lock timeout' in result.stderr
    assert elapsed < 7.5, elapsed
    assert val("SELECT to_regprocedure('public.point_venue_settle(text,integer,integer,integer,uuid,uuid,uuid)') IS NULL;", db=db) == 't'
    run_file(SQL_043, db)
    assert val("SELECT to_regprocedure('public.point_venue_settle(text,integer,integer,integer,uuid,uuid,uuid)') IS NOT NULL;", db=db) == 't'


# ------------------------------------------------------------
# API の関数を通す（DB の呼び出しだけをこのコンテナに向ける）
# ------------------------------------------------------------

def _sql_literal(value) -> str:
    """Python の値を SQL の値の書き方にする（テスト用。None・bool・int・str だけ）。"""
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
    """API の関数の DB の呼び出しをこのコンテナに向け、許可リスト・admin_users の判定を「管理者ではない」にする。"""
    with patch.object(venue_points, 'admin_supabase', _ContainerRpc()), \
            patch.object(venue_points, '_is_admin_user_strict', lambda _user: False):
        yield


def _raw(member: str, use: int) -> str:
    """会員証のトークン（QR の文字列そのもの）を v2 で発行して返す。"""
    token = secrets.token_urlsafe(32)
    token_hash = hashlib.sha256(token.encode('ascii')).hexdigest()
    out = json.loads(val(f"SELECT public.member_issue_card_token_v2('{member}', '{token_hash}', 120, {use});"))
    assert out['ok'] is True
    return token


def _api_grant(token: str, amount: int, used: int, op: str, expected: int | None = None) -> dict:
    """venue_points.grant_venue_points を呼ぶ。HTTPException は {status, code} の辞書にする。"""
    # 1. 期待ポイントを 1% で計算し、本文を作る（回数制限は毎回消す）
    expected = (amount - used) * 100 // 10000 if expected is None else expected
    payload = {'token': token, 'amount_yen': amount, 'used_points': used, 'expected_points': expected, 'operation_id': op}
    venue_points.venue_grant_limiter.reset()
    # 2. 呼んで、断られたら {status, code} にする
    try:
        return venue_points.grant_venue_points(payload=payload, admin={'id': ACTOR, 'email': 'a@example.com',
                                                                     'email_confirmed': True})
    except HTTPException as e:
        return {'status': e.status_code, 'code': e.detail['code']}


def test_APIで使用と付与を確定しトークンが消えたあとの再送はduplicate(api_db):
    """API の関数で使用 300・金額 5000 を確定 → 再送は duplicate（同じ値）。使用違いは 409 operation_conflict・
    トークンと違う使用は 409 use_points_mismatch・残高不足は 409 insufficient_balance。"""
    member = new_member()
    give(member, 1000)
    token = _raw(member, 300)
    op = str(uuid.uuid4())
    first = _api_grant(token, 5000, 300, op)
    assert first['result'] == 'applied' and first['used_points'] == 300 and first['points'] == 47 and first['balance'] == 747
    again = _api_grant(token, 5000, 300, op)
    assert again['result'] == 'duplicate' and again['grant_id'] == first['grant_id'] and again['used_points'] == 300
    assert _api_grant(token, 5000, 200, op) == {'status': 409, 'code': 'operation_conflict'}
    token2 = _raw(member, 300)
    assert _api_grant(token2, 5000, 0, str(uuid.uuid4())) == {'status': 409, 'code': 'use_points_mismatch'}
    give(member, -700)
    assert _api_grant(token2, 5000, 300, str(uuid.uuid4())) == {'status': 409, 'code': 'insufficient_balance'}
    assert balance(member) == 47
