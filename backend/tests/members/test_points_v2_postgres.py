"""041（ポイントの表と DB 関数）を、ネットワークを遮断した使い捨ての PostgreSQL で流して確かめる。

実行の条件:
    環境変数 POINTS_V2_TEST_CONTAINER に、テスト専用のコンテナ名（claude-points-test-041）を入れる。
    コンテナは `docker run -d --name claude-points-test-041 --network none -e POSTGRES_HOST_AUTH_METHOD=trust postgres:15-alpine`
    で作る（ネットワークなし・ローカルのイメージだけ）。指定が無ければ全部スキップする（本番にはつながない）。

やること:
    コンテナの中に 2 つの DB を作り、Supabase の役割（anon・authenticated・service_role）と auth.users の最小の形、
    Supabase と同じ「新しい表・関数に既定で権限を付ける」設定を入れてから、本物のマイグレーション
    （010・029・030・033・035・036・038、片方だけ 039、最後に 041 を 2 回）を流す。
    pts_039 は 039 のあとに 041 を流した DB、pts_fresh は 039 を流していない DB。
"""
import concurrent.futures
import json
import os
from pathlib import Path
import subprocess
import uuid

import pytest

# 変数の内容: CONTAINER: 検証用コンテナの名前（未指定なら空）、EXPECTED_CONTAINER: 許すコンテナ名（ほかへの接続を防ぐ）。
CONTAINER = os.environ.get('POINTS_V2_TEST_CONTAINER', '')
EXPECTED_CONTAINER = 'claude-points-test-041'
pytestmark = pytest.mark.skipif(not CONTAINER, reason='隔離された検証用 PostgreSQL（POINTS_V2_TEST_CONTAINER）が未指定')

# 変数の内容: MIGRATIONS: マイグレーションのフォルダ、SQL_041: 041 のファイル。
MIGRATIONS = Path(__file__).resolve().parents[2] / 'migrations'
SQL_041 = MIGRATIONS / '041_points.sql'
# 変数の内容: BASE_MIGRATIONS: 041 の前に流すマイグレーション（ファイル名）。039 は pts_039 だけに流す。
BASE_MIGRATIONS = (
    '010_shop.sql', '029_orders_checkout_id.sql', '030_checkout_attempts.sql', '033_order_delivery_methods.sql',
    '035_recover_seal_checkout.sql', '036_admin_users.sql', '038_members.sql',
)
# 変数の内容: DB: ふだんのテストで使う DB（039 のあとに 041 を流したもの）、FRESH_DB: 039 を流していない DB。
DB = 'pts_039'
FRESH_DB = 'pts_fresh'
# 変数の内容: ACTOR: 管理者の調整・設定の変更で使う管理者のユーザー ID（会員ではない）。
ACTOR = '22222222-2222-4222-8222-222222222222'

# 変数の内容: BOOTSTRAP: Supabase の役割・auth.users・既定の権限を真似る SQL（何度流してもよい）。
BOOTSTRAP = """
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
END $$;
CREATE SCHEMA IF NOT EXISTS auth;
CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY, email text, email_confirmed_at timestamptz, last_sign_in_at timestamptz);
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
        psql の実行結果（stdout は -A -t の形。1 行 1 レコード、列は | 区切り）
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


@pytest.fixture(scope='module', autouse=True)
def prepare():
    """専用コンテナかを確かめ、2 つの DB を作り直して、マイグレーションを流す。"""
    # 1. 専用・ネットワーク遮断のコンテナ以外には接続しない
    assert CONTAINER == EXPECTED_CONTAINER, '専用コンテナ以外への接続を禁止'
    inspect = subprocess.run(['docker', 'inspect', '--format', '{{.HostConfig.NetworkMode}} {{.Config.Image}}', CONTAINER],
                             capture_output=True, text=True, check=True)
    assert inspect.stdout.strip() == 'none postgres:15-alpine', 'ネットワーク遮断された専用 DB が必要'
    # 2. DB を作り直す
    for name in (DB, FRESH_DB):
        sql(f'DROP DATABASE IF EXISTS {name};', db='postgres')
        sql(f'CREATE DATABASE {name};', db='postgres')
    # 3. 土台と前提のマイグレーションを流す（039 は pts_039 だけ）
    for name in (DB, FRESH_DB):
        sql(BOOTSTRAP, db=name)
        for file in BASE_MIGRATIONS:
            sql((MIGRATIONS / file).read_text(encoding='utf-8'), db=name)
    sql((MIGRATIONS / '039_points_foundation.sql').read_text(encoding='utf-8'), db=DB)
    # 4. 041 を 2 回ずつ流す（再実行で壊れないこと）
    for name in (DB, FRESH_DB):
        sql(SQL_041.read_text(encoding='utf-8'), db=name)
        sql(SQL_041.read_text(encoding='utf-8'), db=name)


# ------------------------------------------------------------
# テスト用のデータを作る補助
# ------------------------------------------------------------

def new_member(db: str = DB) -> str:
    """有効な会員を 1 人作り、ユーザー ID を返す。"""
    member = str(uuid.uuid4())
    sql(f"INSERT INTO public.members (user_id, name) VALUES ('{member}', 'テスト');", db=db)
    return member


def adjust(member: str, delta: int, *, reason: str = 'テスト', op: str | None = None, actor: str = ACTOR, db: str = DB) -> dict:
    """point_admin_adjust を呼び、戻り値の jsonb を辞書で返す。"""
    op = op or str(uuid.uuid4())
    reason_sql = 'NULL' if reason is None else "'" + reason.replace("'", "''") + "'"
    return json.loads(val(f"SELECT public.point_admin_adjust('{member}', {delta}, {reason_sql}, '{op}', '{actor}');", db=db))


def give(member: str, points: int, db: str = DB) -> None:
    """会員に points ポイントを持たせる（管理者の調整で足す）。"""
    result = adjust(member, points, db=db)
    assert result['ok'] is True, result


def balance(member: str, db: str = DB) -> int:
    """口座の残高を返す（口座が無ければ 0）。"""
    out = val(f"SELECT balance FROM public.point_accounts WHERE member_id = '{member}';", db=db)
    return int(out) if out else 0


def ledger_count(member: str, kind: str | None = None, db: str = DB) -> int:
    """会員の台帳の行数（種類を指定すればその種類だけ）を返す。"""
    cond = f" AND kind = '{kind}'" if kind else ''
    return int(val(f"SELECT count(*) FROM public.point_ledger WHERE member_id = '{member}'{cond};", db=db))


def settings(enabled: bool = True, rate: int = 100, db: str = DB) -> None:
    """スイッチと付与率を設定する。"""
    sql(f"SELECT public.point_set_enabled({str(enabled).lower()}, '{ACTOR}'); SELECT public.point_set_rate({rate}, '{ACTOR}');", db=db)


def new_product(stock: int = 10, price: int = 1000, db: str = DB) -> str:
    """商品を 1 つ作り、ID を返す。"""
    return val(f"INSERT INTO public.products (name, price, stock) VALUES ('鉢', {price}, {stock}) RETURNING id;", db=db)


def stock(product: str, db: str = DB) -> int:
    """商品の在庫を返す。"""
    return int(val(f"SELECT stock FROM public.products WHERE id = '{product}';", db=db))


def new_attempt(member: str | None, items: list[tuple[str, int, int]], points: int = 0, shipping: int = 500,
                db: str = DB, include_points_key: bool = True) -> tuple[str, dict]:
    """processing の試行を snapshot つきで作り、(checkout_id, snapshot) を返す。

    Args:
        member: 会員のユーザー ID（ゲストなら None）
        items: [(商品 ID, 数量, 単価), ...]
        points: 使うポイント（snapshot の order.points_used に入れる）
        shipping: 送料
        db: DB の名前
        include_points_key: False なら snapshot に points_used のキーを入れない（古いサーバーの形）
    """
    # 1. 金額を計算して snapshot を作る
    subtotal = sum(q * p for _, q, p in items)
    order = {
        'customer_name': '山田', 'customer_email': 'test@example.com', 'customer_phone': '0000000000',
        'postal_code': '1000001', 'prefecture': '東京都', 'city': '千代田区', 'address_line1': '1-1',
        'address_line2': None, 'note': None, 'subtotal': subtotal, 'shipping_fee': shipping,
        'total': subtotal - points + shipping, 'delivery_method': 'standard',
    }
    if include_points_key:
        order['points_used'] = points
    if member:
        order['member_id'] = member
    snapshot = {'order': order, 'items': [
        {'product_id': pid, 'product_name': '鉢', 'price': price, 'quantity': qty} for pid, qty, price in items
    ]}
    # 2. 試行の行を入れる
    cid = str(uuid.uuid4())
    body = json.dumps(snapshot, ensure_ascii=False).replace("'", "''")
    sql(f"INSERT INTO public.checkout_attempts (checkout_id, fingerprint, attempt_no, status, snapshot) "
        f"VALUES ('{cid}', 'fp', 1, 'processing', '{body}'::jsonb);", db=db)
    return cid, snapshot


def reserve(cid: str, points: int, attempt: int = 1, db: str = DB) -> tuple[str, str, int, int]:
    """attempt_reserve_v2 を呼び、(ok, reason, points_used, point_rate_bp) を返す。"""
    out = val(f"SELECT ok, reason, points_used, point_rate_bp FROM public.attempt_reserve_v2('{cid}', {attempt}, {points});", db=db)
    ok, reason, used, rate = out.split('|')
    # psql は真偽値を t / f で出すので、読みやすい true / false にそろえる
    return ('true' if ok == 't' else 'false'), reason, int(used), int(rate)


def save(cid: str, snapshot: dict, attempt: int = 1, db: str = DB, check: bool = True) -> subprocess.CompletedProcess:
    """attempt_save_order を snapshot の内容（支払い ID を足す）で呼ぶ。"""
    order = dict(snapshot['order'], square_payment_id='pay_' + cid[:8])
    o = json.dumps(order, ensure_ascii=False).replace("'", "''")
    i = json.dumps(snapshot['items'], ensure_ascii=False).replace("'", "''")
    return sql(f"SELECT saved_order_id, created FROM public.attempt_save_order('{cid}', {attempt}, '{o}'::jsonb, '{i}'::jsonb);",
               db=db, check=check)


def attempt_row(cid: str, db: str = DB) -> str:
    """試行の status|stock_state|point_state|points_used|points_member_id を返す。"""
    return val(f"SELECT status||'|'||stock_state||'|'||point_state||'|'||points_used||'|'||COALESCE(points_member_id::text,'') "
               f"FROM public.checkout_attempts WHERE checkout_id = '{cid}';", db=db)


def assert_ledger_consistent(db: str = DB) -> None:
    """全会員で「残高 = 台帳の合計」「最新の balance_after = 残高」が成り立つことを確かめる。"""
    assert val("""SELECT count(*) FROM (
        SELECT pa.member_id FROM public.point_accounts pa LEFT JOIN public.point_ledger l ON l.member_id = pa.member_id
        GROUP BY pa.member_id, pa.balance HAVING pa.balance <> COALESCE(sum(l.delta), 0)) x;""", db=db) == '0'
    assert val("""SELECT count(*) FROM public.point_accounts pa
        JOIN LATERAL (SELECT l.balance_after FROM public.point_ledger l WHERE l.member_id = pa.member_id
                      ORDER BY l.id DESC LIMIT 1) last ON true
        WHERE last.balance_after <> pa.balance;""", db=db) == '0'


# ------------------------------------------------------------
# 移行・権限
# ------------------------------------------------------------

def test_039の古いものが消え041の表と初期設定がそろう():
    """039 を流した DB でも流していない DB でも、同じ形になり、再実行で初期設定が増えないこと。"""
    for db in (DB, FRESH_DB):
        assert val("SELECT to_regclass('public.point_pending_grants') IS NULL AND to_regprocedure('public.point_confirm_pending(uuid)') IS NULL;", db=db) == 't'
        assert val("""SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public'
            AND ((table_name = 'point_accounts' AND column_name = 'debt') OR (table_name = 'point_ledger' AND column_name = 'debt_offset'));""", db=db) == '0'
        cols = val("""SELECT string_agg(table_name || '.' || column_name, ',' ORDER BY table_name, column_name)
            FROM information_schema.columns WHERE table_schema = 'public'
            AND ((table_name = 'checkout_attempts' AND column_name IN ('points_used', 'point_state', 'points_member_id', 'reserved_at'))
              OR (table_name = 'orders' AND column_name IN ('points_used', 'points_awarded', 'point_rate_bp')));""", db=db)
        assert cols.count(',') == 6
        assert val("SELECT count(*)||','||bool_and(NOT enabled)||','||min(rate_bp) FROM public.point_settings;", db=db) == '1,true,100'
        assert val('SELECT count(*) FROM public.point_rate_history;', db=db) == '1'
        assert val("SELECT convalidated FROM pg_constraint WHERE conname = 'orders_total_points_check';", db=db) == 't'


def test_039の表にデータがあれば止まって何も変えない():
    """039 の形の口座にデータがある DB に 041 を流すと、例外でトランザクションごと取り消すこと。"""
    db = 'pts_039_data'
    sql(f'DROP DATABASE IF EXISTS {db};', db='postgres')
    sql(f'CREATE DATABASE {db};', db='postgres')
    sql(BOOTSTRAP, db=db)
    for file in BASE_MIGRATIONS + ('039_points_foundation.sql',):
        sql((MIGRATIONS / file).read_text(encoding='utf-8'), db=db)
    member = new_member(db)
    sql(f"INSERT INTO public.point_accounts (member_id, balance, expires_at) VALUES ('{member}', 10, now() + interval '1 year');", db=db)
    result = sql(SQL_041.read_text(encoding='utf-8'), db=db, check=False)
    assert result.returncode != 0 and 'point_accounts にデータがあります' in result.stderr
    assert val("SELECT count(*) FROM information_schema.columns WHERE table_name = 'point_accounts' AND column_name = 'debt';", db=db) == '1'
    assert val("SELECT to_regclass('public.point_settings') IS NULL;", db=db) == 't'


def test_合計が合わない既存の注文があれば止まって何も変えない():
    """total <> subtotal + shipping_fee の注文が 1 件でもあれば、041 は例外で止まり、表も列も CHECK も作らないこと。"""
    db = 'pts_bad_total'
    sql(f'DROP DATABASE IF EXISTS {db};', db='postgres')
    sql(f'CREATE DATABASE {db};', db='postgres')
    sql(BOOTSTRAP, db=db)
    for file in BASE_MIGRATIONS:
        sql((MIGRATIONS / file).read_text(encoding='utf-8'), db=db)
    sql("""INSERT INTO public.orders (customer_name, customer_email, postal_code, prefecture, city, address_line1,
        subtotal, shipping_fee, total) VALUES ('a', 'b', 'c', 'd', 'e', 'f', 1000, 500, 1400);""", db=db)
    result = sql(SQL_041.read_text(encoding='utf-8'), db=db, check=False)
    assert result.returncode != 0 and '合計が「小計 - 使ったポイント + 送料」と合わない注文があります' in result.stderr
    assert val("SELECT to_regclass('public.point_settings') IS NULL;", db=db) == 't'
    assert val("SELECT count(*) FROM information_schema.columns WHERE table_name = 'orders' AND column_name = 'points_used';", db=db) == '0'
    assert val("SELECT count(*) FROM pg_constraint WHERE conname = 'orders_total_points_check';", db=db) == '0'
    # 直してから流せば通る
    sql("UPDATE public.orders SET total = 1500;", db=db)
    sql(SQL_041.read_text(encoding='utf-8'), db=db)
    assert val("SELECT convalidated FROM pg_constraint WHERE conname = 'orders_total_points_check';", db=db) == 't'


def test_ポイントを使った注文ができたあとに041を流し直しても止まらない():
    """041 を流す → ポイントを使った注文（確定・キャンセル済み）と確保中の試行を作る → 041 をもう一度流す、が成功すること。

    以前は合計の確認が「total <> subtotal + shipping_fee」だったため、ポイントを使った注文が 1 件でもあると
    流し直しで必ず止まっていた。流し直したあとも、注文・残高・台帳・試行の状態が変わらないことも確かめる。
    """
    # 1. 専用の DB を作り、前提のマイグレーションと 041 を流す
    db = 'pts_rerun'
    sql(f'DROP DATABASE IF EXISTS {db};', db='postgres')
    sql(f'CREATE DATABASE {db};', db='postgres')
    sql(BOOTSTRAP, db=db)
    for file in BASE_MIGRATIONS:
        sql((MIGRATIONS / file).read_text(encoding='utf-8'), db=db)
    sql(SQL_041.read_text(encoding='utf-8'), db=db)
    # 2. ポイントを使った注文を 2 件（1 件はキャンセル済み）と、確保中の試行を 1 件作る
    settings(True, 100, db=db)
    member = new_member(db)
    give(member, 1000, db=db)
    product = new_product(stock=10, price=2000, db=db)
    cid1, snap1 = new_attempt(member, [(product, 1, 2000)], points=300, db=db)
    assert reserve(cid1, 300, db=db) == ('true', 'ok', 300, 100)
    save(cid1, snap1, db=db)
    cid2, snap2 = new_attempt(member, [(product, 1, 2000)], points=100, db=db)
    assert reserve(cid2, 100, db=db) == ('true', 'ok', 100, 100)
    order2 = save(cid2, snap2, db=db).stdout.strip().split('|')[0]
    assert json.loads(val(f"SELECT public.order_cancel('{order2}');", db=db))['result'] == 'cancelled'
    cid3, _ = new_attempt(member, [(product, 1, 2000)], points=200, db=db)
    assert reserve(cid3, 200, db=db) == ('true', 'ok', 200, 100)
    # ポイントを使った注文があり、従来の式（小計 + 送料）では合わないことを確かめておく
    assert val("SELECT count(*) FROM public.orders WHERE total <> subtotal + shipping_fee;", db=db) == '2'
    # 流し直しの前の状態を控える
    snapshot_sql = ("SELECT string_agg(id::text||':'||status||':'||total||':'||points_used||':'||points_awarded, ',' "
                    "ORDER BY id) FROM public.orders;")
    before_orders = val(snapshot_sql, db=db)
    before_balance = balance(member, db)
    before_ledger = ledger_count(member, db=db)
    before_attempts = [attempt_row(c, db) for c in (cid1, cid2, cid3)]
    # 3. 041 をもう一度流す（流す前の確認 (前-1) の流し直し用の SELECT も 0 件になる）
    assert val("SELECT count(*) FROM public.orders WHERE total <> subtotal - points_used + shipping_fee "
               "OR points_used > subtotal;", db=db) == '0'
    sql(SQL_041.read_text(encoding='utf-8'), db=db)
    # 4. 何も変わっておらず、CHECK は確かめた状態のまま・初期設定の履歴も増えない
    assert val(snapshot_sql, db=db) == before_orders
    assert balance(member, db) == before_balance
    assert ledger_count(member, db=db) == before_ledger
    assert [attempt_row(c, db) for c in (cid1, cid2, cid3)] == before_attempts
    assert before_attempts[2].startswith('processing|reserved|held|200|')
    assert val("SELECT convalidated FROM pg_constraint WHERE conname = 'orders_total_points_check';", db=db) == 't'
    assert val('SELECT count(*) FROM public.point_rate_history WHERE changed_by IS NULL;', db=db) == '1'
    assert val('SELECT enabled FROM public.point_settings;', db=db) == 't'
    assert_ledger_consistent(db)


def test_関数と表の権限とsecurity_definer():
    """内部関数は service_role も実行できず、公開の関数は service_role だけ。表は service_role の SELECT だけ。"""
    internal = ['public.point_ledger_append(uuid,text,text,bigint,text,uuid)', 'public.point_expire_if_due(uuid,timestamptz)',
                'public.point_release_hold(uuid,integer,uuid,integer)', 'public.attempt_settle_charged_points(uuid,integer)']
    exposed = ['public.attempt_reserve_v2(uuid,integer,integer)', 'public.attempt_reserve_stock(uuid,integer,jsonb)',
               'public.attempt_release_stock(uuid,integer)', 'public.attempt_advance(uuid,integer,text)',
               'public.attempt_seal_recovery(uuid,integer)', 'public.attempt_save_order(uuid,integer,jsonb,jsonb)',
               'public.order_cancel(uuid)', 'public.point_admin_adjust(uuid,integer,text,uuid,uuid)',
               'public.point_set_rate(integer,uuid)', 'public.point_set_enabled(boolean,uuid)',
               'public.point_get_balance(uuid)', 'public.member_withdraw(uuid)']
    for fn in internal:
        for role in ('anon', 'authenticated', 'service_role'):
            assert val(f"SELECT has_function_privilege('{role}', '{fn}', 'EXECUTE');") == 'f', (fn, role)
    for fn in exposed:
        assert val(f"SELECT has_function_privilege('service_role', '{fn}', 'EXECUTE');") == 't', fn
        for role in ('anon', 'authenticated'):
            assert val(f"SELECT has_function_privilege('{role}', '{fn}', 'EXECUTE');") == 'f', (fn, role)
    definer = ['attempt_reserve_v2', 'attempt_release_stock', 'attempt_advance', 'attempt_seal_recovery', 'attempt_save_order',
               'order_cancel', 'point_admin_adjust', 'point_set_rate', 'point_set_enabled', 'member_withdraw',
               'point_ledger_append', 'point_expire_if_due', 'point_release_hold', 'attempt_settle_charged_points']
    rows = val(f"""SELECT string_agg(proname || ':' || prosecdef || ':' || array_to_string(proconfig, ';'), ',' ORDER BY proname)
        FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN ({','.join("'" + d + "'" for d in definer)});""")
    for item in rows.split(','):
        name, secdef, config = item.split(':', 2)
        assert secdef == 'true', name
        assert config in ('search_path=""', 'search_path=\'\''), (name, config)
    for table in ('point_accounts', 'point_ledger', 'point_settings', 'point_rate_history'):
        assert val(f"SELECT has_table_privilege('service_role', 'public.{table}', 'SELECT');") == 't'
        for priv in ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'):
            assert val(f"SELECT has_table_privilege('service_role', 'public.{table}', '{priv}');") == 'f', (table, priv)
        for role in ('anon', 'authenticated'):
            assert val(f"SELECT has_table_privilege('{role}', 'public.{table}', 'SELECT');") == 'f', (table, role)
    # service_role から内部関数を直接呼ぶと拒まれる
    result = sql(f"SET ROLE service_role; SELECT public.point_ledger_append('{uuid.uuid4()}', 'x', 'adjust', 1);", check=False)
    assert result.returncode != 0 and 'permission denied' in result.stderr


def test_service_roleで確保と保存ができる():
    """サーバーと同じ service_role で、確保 → 保存（使用の確定と付与）が通ること（DEFINER の中から内部関数を呼べる）。"""
    settings(True, 100)
    member = new_member()
    give(member, 500)
    product = new_product(stock=5, price=1500)
    cid, snap = new_attempt(member, [(product, 2, 1500)], points=200)
    out = val(f"SET ROLE service_role; SELECT ok||'|'||reason FROM public.attempt_reserve_v2('{cid}', 1, 200);")
    assert out == 'true|ok'
    order = json.dumps(dict(snap['order'], square_payment_id='pay'), ensure_ascii=False).replace("'", "''")
    items = json.dumps(snap['items'], ensure_ascii=False).replace("'", "''")
    out = val(f"SET ROLE service_role; SELECT created FROM public.attempt_save_order('{cid}', 1, '{order}'::jsonb, '{items}'::jsonb);")
    assert out == 't'
    # 付与 = floor((3000 - 200) × 100 / 10000) = 28
    assert balance(member) == 500 - 200 + 28
    assert attempt_row(cid) == 'completed|sold|consumed|200|'
    assert_ledger_consistent()


# ------------------------------------------------------------
# 確保
# ------------------------------------------------------------

def test_同じ会員の2つの購入で同時に使っても二重に使えない():
    """残高 100 の会員が、2 つの checkout_id で同時に 100 ずつ使うと、片方だけ確保できること。"""
    settings(True, 100)
    member = new_member()
    give(member, 100)
    product = new_product(stock=10)
    first, _ = new_attempt(member, [(product, 1, 1000)], points=100)
    second, _ = new_attempt(member, [(product, 1, 1000)], points=100)
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda c: reserve(c, 100), [first, second]))
    assert sorted(r[1] for r in results) == ['ok', 'points_insufficient']
    assert balance(member) == 0
    assert ledger_count(member, 'hold') == 1
    # 在庫は確保できた片方の分だけ減る（断られた方は在庫も減らさない）
    assert stock(product) == 9
    assert_ledger_consistent()


def test_在庫が足りなければポイントも減らさない():
    """ポイントは足りるが在庫が足りないとき、out_of_stock で口座も台帳も変えないこと。"""
    settings(True, 100)
    member = new_member()
    give(member, 1000)
    product = new_product(stock=1)
    cid, _ = new_attempt(member, [(product, 2, 1000)], points=500)
    assert reserve(cid, 500)[:2] == ('false', 'out_of_stock')
    assert balance(member) == 1000 and ledger_count(member, 'hold') == 0
    assert stock(product) == 1
    assert attempt_row(cid) == 'processing|none|none|0|'


@pytest.mark.parametrize(('points', 'snapshot_points', 'reason'), [
    (150, 150, 'invalid_points'),     # 100 単位でない
    (100, 200, 'invalid_points'),     # snapshot と違う
    (-100, -100, 'invalid_points'),   # 負
    (1100, 1100, 'invalid_points'),   # 小計（1000）を超える
])
def test_使うポイントが不正なら断る(points, snapshot_points, reason):
    """100 単位でない・snapshot と違う・負・小計超えは invalid_points で何も変えないこと。"""
    settings(True, 100)
    member = new_member()
    give(member, 5000)
    product = new_product()
    cid, _ = new_attempt(member, [(product, 1, 1000)], points=snapshot_points)
    assert reserve(cid, points)[:2] == ('false', reason)
    assert balance(member) == 5000


def test_合計が1円未満になる使い方は断る():
    """送料 0 で小計と同じだけ使う（合計 0 円）は invalid_points。"""
    settings(True, 100)
    member = new_member()
    give(member, 5000)
    product = new_product()
    cid, _ = new_attempt(member, [(product, 1, 1000)], points=1000, shipping=0)
    assert reserve(cid, 1000)[:2] == ('false', 'invalid_points')


def test_スイッチOFFなら使用を断り付与率は0():
    """OFF のとき、ポイントを使う確保は points_disabled。使わない確保は通り、snapshot の率は 0。"""
    settings(False, 300)
    member = new_member()
    give(member, 1000)
    product = new_product(stock=3)
    cid, _ = new_attempt(member, [(product, 1, 1000)], points=100)
    assert reserve(cid, 100)[:2] == ('false', 'points_disabled')
    assert stock(product) == 3 and balance(member) == 1000
    cid2, _ = new_attempt(member, [(product, 1, 1000)], points=0)
    assert reserve(cid2, 0) == ('true', 'ok', 0, 0)
    assert val(f"SELECT snapshot->'order'->>'point_rate_bp' FROM public.checkout_attempts WHERE checkout_id = '{cid2}';") == '0'
    settings(True, 100)


def test_ゲストや退会済みの会員はポイントを使えない():
    """snapshot に会員が無い・退会済みなら member_unavailable。ゲストの付与率は 0。"""
    settings(True, 100)
    product = new_product()
    cid, _ = new_attempt(None, [(product, 1, 1000)], points=100)
    assert reserve(cid, 100)[:2] == ('false', 'member_unavailable')
    member = new_member()
    give(member, 1000)
    assert val(f"SELECT public.member_withdraw('{member}');") == 'withdrawn'
    cid2, _ = new_attempt(member, [(product, 1, 1000)], points=100)
    assert reserve(cid2, 100)[:2] == ('false', 'member_unavailable')
    cid3, _ = new_attempt(None, [(product, 1, 1000)])
    assert reserve(cid3, 0) == ('true', 'ok', 0, 0)


def test_追い越された試行は確保しない():
    """試行の番号が違う・status が processing でないなら superseded。"""
    settings(True, 100)
    member = new_member()
    give(member, 1000)
    product = new_product()
    cid, _ = new_attempt(member, [(product, 1, 1000)], points=100)
    assert reserve(cid, 100, attempt=2)[:2] == ('false', 'superseded')
    sql(f"UPDATE public.checkout_attempts SET status = 'failed' WHERE checkout_id = '{cid}';")
    assert reserve(cid, 100)[:2] == ('false', 'superseded')
    assert balance(member) == 1000


def test_期限切れの残高は確保の前に失効する():
    """期限を過ぎた口座は、確保の関数が台帳に expire を書いて 0 にし、残高不足で断ること。読むだけの関数は 0 を返す。"""
    settings(True, 100)
    member = new_member()
    give(member, 500)
    sql(f"UPDATE public.point_accounts SET expires_at = now() - interval '1 day' WHERE member_id = '{member}';")
    assert val(f"SELECT balance||','||expired FROM public.point_get_balance('{member}');") == '0,true'
    assert balance(member) == 500
    product = new_product()
    cid, _ = new_attempt(member, [(product, 1, 1000)], points=100)
    assert reserve(cid, 100)[:2] == ('false', 'points_insufficient')
    assert balance(member) == 0
    assert ledger_count(member, 'expire') == 1
    assert val(f"SELECT delta FROM public.point_ledger WHERE member_id = '{member}' AND kind = 'expire';") == '-500'
    assert_ledger_consistent()


def test_古い確保の関数はポイントを使うsnapshotを断る():
    """attempt_reserve_stock は、snapshot の points_used が 0 でなければ false（在庫だけ確保しない）。"""
    member = new_member()
    product = new_product(stock=2)
    cid, snap = new_attempt(member, [(product, 1, 1000)], points=100)
    items = json.dumps([{'product_id': product, 'quantity': 1}])
    assert val(f"SELECT public.attempt_reserve_stock('{cid}', 1, '{items}'::jsonb);") == 'f'
    assert stock(product) == 2


# ------------------------------------------------------------
# 返却
# ------------------------------------------------------------

def test_返却は1回だけで在庫とポイントが戻る():
    """attempt_release_stock を 2 回呼んでも、在庫とポイントは 1 回だけ戻ること。"""
    settings(True, 100)
    member = new_member()
    give(member, 1000)
    product = new_product(stock=5)
    cid, _ = new_attempt(member, [(product, 2, 1000)], points=300)
    assert reserve(cid, 300)[1] == 'ok'
    assert balance(member) == 700 and stock(product) == 3
    assert val(f"SELECT public.attempt_release_stock('{cid}', 1);") == 't'
    assert val(f"SELECT public.attempt_release_stock('{cid}', 1);") == 'f'
    assert balance(member) == 1000 and stock(product) == 5
    assert ledger_count(member, 'release') == 1
    assert attempt_row(cid) == 'processing|released|released|300|'
    assert_ledger_consistent()


def test_決済済みの試行のポイントは戻さない():
    """status が charged のとき、attempt_release_stock は在庫もポイントも戻さず false。"""
    settings(True, 100)
    member = new_member()
    give(member, 1000)
    product = new_product(stock=5)
    cid, _ = new_attempt(member, [(product, 1, 1000)], points=100)
    assert reserve(cid, 100)[1] == 'ok'
    sql(f"UPDATE public.checkout_attempts SET status = 'charged', square_payment_id = 'pay_x' WHERE checkout_id = '{cid}';")
    assert val(f"SELECT public.attempt_release_stock('{cid}', 1);") == 'f'
    assert balance(member) == 900 and stock(product) == 4
    assert attempt_row(cid) == f'charged|reserved|held|100|{member}'
    # 封鎖もしない
    assert val(f"SELECT public.attempt_seal_recovery('{cid}', 1);") == 'f'
    # 手で決着させると、snapshot から注文を保存して consumed になる
    assert val(f"SELECT result FROM public.attempt_settle_charged_points('{cid}', 1);") == 'settled'
    assert attempt_row(cid) == 'completed|sold|consumed|100|'
    assert val(f"SELECT points_used||','||points_awarded||','||total FROM public.orders WHERE checkout_id = '{cid}';") == '100,9,1400'
    assert balance(member) == 909
    assert_ledger_consistent()


def test_ポイントを使わない試行の返却は従来どおり():
    """point_state = none の試行は、status を見ずに在庫だけ戻る（030 と同じ）。"""
    product = new_product(stock=3)
    cid, _ = new_attempt(None, [(product, 1, 1000)])
    assert reserve(cid, 0)[1] == 'ok'
    sql(f"UPDATE public.checkout_attempts SET status = 'charged' WHERE checkout_id = '{cid}';")
    assert val(f"SELECT public.attempt_release_stock('{cid}', 1);") == 't'
    assert stock(product) == 3


def test_退会後の返却は口座を作らずreleasedにする():
    """確保中に退会すると口座と台帳は消え、あとの返却は口座に触れず released になること。"""
    settings(True, 100)
    member = new_member()
    give(member, 1000)
    product = new_product(stock=5)
    cid, _ = new_attempt(member, [(product, 1, 1000)], points=200)
    assert reserve(cid, 200)[1] == 'ok'
    assert val(f"SELECT public.member_withdraw('{member}');") == 'withdrawn'
    assert val(f"SELECT count(*) FROM public.point_accounts WHERE member_id = '{member}';") == '0'
    assert ledger_count(member) == 0
    assert val(f"SELECT public.attempt_release_stock('{cid}', 1);") == 't'
    assert val(f"SELECT count(*) FROM public.point_accounts WHERE member_id = '{member}';") == '0'
    assert stock(product) == 5
    assert attempt_row(cid) == 'processing|released|released|200|'


def test_次の試行へ進むとポイントを戻して初期化する():
    """attempt_advance は、確保中のポイントを戻し、新しい試行の point_state を none・points_used を 0 にする。"""
    settings(True, 100)
    member = new_member()
    give(member, 1000)
    product = new_product(stock=5)
    cid, _ = new_attempt(member, [(product, 1, 1000)], points=100)
    assert reserve(cid, 100)[1] == 'ok'
    sql(f"UPDATE public.checkout_attempts SET status = 'failed' WHERE checkout_id = '{cid}';")
    assert val(f"SELECT public.attempt_advance('{cid}', 1, 'failed');") == '2'
    assert balance(member) == 1000 and stock(product) == 5
    assert attempt_row(cid) == 'processing|none|none|0|'
    assert val(f"SELECT reserved_at IS NULL FROM public.checkout_attempts WHERE checkout_id = '{cid}';") == 't'
    assert_ledger_consistent()


def test_既存の注文を採用する保存は確保中のポイントを戻す():
    """同じ checkout_id の注文がすでにあるとき、attempt_save_order の手順 7 で在庫とポイントを戻すこと。"""
    settings(True, 100)
    member = new_member()
    give(member, 1000)
    product = new_product(stock=5)
    cid, snap = new_attempt(member, [(product, 1, 1000)], points=100)
    assert reserve(cid, 100)[1] == 'ok'
    # ほかの経路が先に保存した注文（ポイントなし・明細あり）を置く
    order_id = val(f"""INSERT INTO public.orders (customer_name, customer_email, postal_code, prefecture, city, address_line1,
        subtotal, shipping_fee, total, checkout_id) VALUES ('a', 'b', 'c', 'd', 'e', 'f', 1000, 500, 1500, '{cid}') RETURNING id;""")
    sql(f"INSERT INTO public.order_items (order_id, product_name, price, quantity) VALUES ('{order_id}', '鉢', 1000, 1);")
    out = save(cid, snap).stdout.strip()
    assert out == f'{order_id}|f'
    assert balance(member) == 1000 and stock(product) == 5
    assert attempt_row(cid) == 'completed|released|released|100|'


def test_決済済みの試行で既存の注文があれば確保中のポイントを戻さず止める():
    """charged・held の試行に、同じ checkout_id の注文がすでにあるとき、attempt_save_order は例外で何も変えないこと。"""
    settings(True, 100)
    member = new_member()
    give(member, 1000)
    product = new_product(stock=5)
    cid, snap = new_attempt(member, [(product, 1, 1000)], points=100)
    assert reserve(cid, 100)[1] == 'ok'
    sql(f"UPDATE public.checkout_attempts SET status = 'charged', square_payment_id = 'pay_y' WHERE checkout_id = '{cid}';")
    order_id = val(f"""INSERT INTO public.orders (customer_name, customer_email, postal_code, prefecture, city, address_line1,
        subtotal, shipping_fee, total, checkout_id) VALUES ('a', 'b', 'c', 'd', 'e', 'f', 1000, 500, 1500, '{cid}') RETURNING id;""")
    sql(f"INSERT INTO public.order_items (order_id, product_name, price, quantity) VALUES ('{order_id}', '鉢', 1000, 1);")
    result = save(cid, snap, check=False)
    assert result.returncode != 0 and 'held points on paid attempt with existing order' in result.stderr
    assert attempt_row(cid) == f'charged|reserved|held|100|{member}'
    assert balance(member) == 900 and stock(product) == 4
    assert val(f"SELECT snapshot IS NOT NULL FROM public.checkout_attempts WHERE checkout_id = '{cid}';") == 't'
    # 手で決着させる関数も、注文があるので何もしない
    assert val(f"SELECT result FROM public.attempt_settle_charged_points('{cid}', 1);") == 'order_exists'


def test_ポイントの列はDB関数の外から変えられない():
    """checkout_attempts のポイントの列を直接変えようとすると、トリガーが拒むこと。"""
    product = new_product()
    cid, _ = new_attempt(None, [(product, 1, 1000)])
    result = sql(f"UPDATE public.checkout_attempts SET points_used = 100 WHERE checkout_id = '{cid}';", check=False)
    assert result.returncode != 0 and 'checkout_attempts_guard_points' in result.stderr
    # ほかの列（status）の直接の更新は従来どおり通る
    sql(f"UPDATE public.checkout_attempts SET status = 'failed' WHERE checkout_id = '{cid}';")


# ------------------------------------------------------------
# 保存（使用の確定と付与）
# ------------------------------------------------------------

def test_保存の再送でも付与は1回():
    """attempt_save_order を 2 回呼んでも、注文 1 件・付与 1 回。付与は端数を切り捨てる。"""
    settings(True, 150)
    member = new_member()
    give(member, 1000)
    product = new_product(stock=5, price=1999)
    cid, snap = new_attempt(member, [(product, 1, 1999)], points=0)
    assert reserve(cid, 0) == ('true', 'ok', 0, 150)
    first = save(cid, snap).stdout.strip()
    second = save(cid, snap).stdout.strip()
    order_id = first.split('|')[0]
    assert first.endswith('|t') and second == f'{order_id}|f'
    # 付与 = floor(1999 × 150 / 10000) = floor(29.985) = 29
    assert val(f"SELECT points_awarded||','||point_rate_bp||','||points_used FROM public.orders WHERE id = '{order_id}';") == '29,150,0'
    assert ledger_count(member, 'grant') == 1
    assert balance(member) == 1029
    assert val(f"SELECT operation_key FROM public.point_ledger WHERE member_id = '{member}' AND kind = 'grant';") == f'grant:{cid}'
    assert_ledger_consistent()
    settings(True, 100)


def test_付与が0でも最終購入日と期限は延びる():
    """率 0 のとき台帳には書かないが、口座の最終購入日と期限（購入から 1 年）は入ること。"""
    settings(True, 0)
    member = new_member()
    product = new_product()
    cid, snap = new_attempt(member, [(product, 1, 1000)])
    assert reserve(cid, 0)[1] == 'ok'
    assert save(cid, snap).stdout.strip().endswith('|t')
    assert ledger_count(member) == 0
    assert val(f"""SELECT balance||','||(expires_at = last_purchase_at + interval '1 year')||','||(last_purchase_at IS NOT NULL)
        FROM public.point_accounts WHERE member_id = '{member}';""") == '0,true,true'
    settings(True, 100)


def test_使用数がp_orderと違えば保存しない():
    """p_order の points_used が試行の行の値と違えば例外で、注文もポイントも変えないこと。"""
    settings(True, 100)
    member = new_member()
    give(member, 1000)
    product = new_product()
    cid, snap = new_attempt(member, [(product, 1, 1000)], points=100)
    assert reserve(cid, 100)[1] == 'ok'
    bad = {'order': dict(snap['order'], points_used=0, total=1500), 'items': snap['items']}
    result = save(cid, bad, check=False)
    assert result.returncode != 0 and 'points_used mismatch' in result.stderr
    assert val(f"SELECT count(*) FROM public.orders WHERE checkout_id = '{cid}';") == '0'
    assert attempt_row(cid) == f'processing|reserved|held|100|{member}'


def test_ポイントのキーが無い古いsnapshotは従来どおり保存する():
    """古いサーバーの形（points_used・point_rate_bp のキーが無い）・古い確保の関数でも、使用 0・率 0 で保存できること。"""
    product = new_product(stock=3)
    cid, snap = new_attempt(None, [(product, 1, 1000)], include_points_key=False)
    items = json.dumps([{'product_id': product, 'quantity': 1}])
    assert val(f"SELECT public.attempt_reserve_stock('{cid}', 1, '{items}'::jsonb);") == 't'
    out = save(cid, snap).stdout.strip()
    assert out.endswith('|t')
    order_id = out.split('|')[0]
    assert val(f"SELECT points_used||','||points_awarded||','||point_rate_bp||','||total||','||status FROM public.orders WHERE id = '{order_id}';") == '0,0,0,1500,paid'
    assert attempt_row(cid) == 'completed|sold|none|0|'
    assert stock(product) == 2


def test_合計が式と合わない注文は新しく入れられない():
    """NOT VALID の CHECK でも、新しい行の total = subtotal - points_used + shipping_fee は確かめること。"""
    result = sql("""INSERT INTO public.orders (customer_name, customer_email, postal_code, prefecture, city, address_line1,
        subtotal, shipping_fee, total) VALUES ('a', 'b', 'c', 'd', 'e', 'f', 1000, 500, 1400);""", check=False)
    assert result.returncode != 0 and 'orders_total_points_check' in result.stderr


# ------------------------------------------------------------
# キャンセル
# ------------------------------------------------------------

def _paid_order_with_points(points: int = 100, price: int = 3000) -> tuple[str, str, str]:
    """ポイントを使った会員の注文を 1 件作り、(会員, checkout_id, 注文 ID) を返す。"""
    settings(True, 100)
    member = new_member()
    give(member, 1000)
    product = new_product(stock=5, price=price)
    cid, snap = new_attempt(member, [(product, 1, price)], points=points)
    assert reserve(cid, points)[1] == 'ok'
    order_id = save(cid, snap).stdout.strip().split('|')[0]
    return member, cid, order_id


def test_キャンセルで付与を取り消し使用を返す():
    """order_cancel は付与（29）を取り消し、使用（100）を返し、status を cancelled にする。2 回目は already_cancelled。"""
    member, cid, order_id = _paid_order_with_points()
    # 1000 - 100 + floor(2900 × 1%) = 929
    assert balance(member) == 929
    result = json.loads(val(f"SELECT public.order_cancel('{order_id}');"))
    assert result == {'result': 'cancelled', 'points_revoked': 29, 'points_refunded': 100}
    assert balance(member) == 1000
    assert val(f"SELECT status FROM public.orders WHERE id = '{order_id}';") == 'cancelled'
    assert json.loads(val(f"SELECT public.order_cancel('{order_id}');"))['result'] == 'already_cancelled'
    assert ledger_count(member, 'revoke') == 1 and ledger_count(member, 'refund') == 1
    assert json.loads(val(f"SELECT public.order_cancel('{uuid.uuid4()}');"))['result'] == 'not_found'
    assert_ledger_consistent()


def test_付与を使い切ったあとのキャンセルは残高が負になる():
    """付与を使ってからキャンセルすると、取り消しで残高が負になる（符号付きの残高）。"""
    settings(True, 1000)
    member = new_member()
    product = new_product(stock=5, price=5000)
    cid, snap = new_attempt(member, [(product, 1, 5000)])
    assert reserve(cid, 0)[1] == 'ok'
    order_id = save(cid, snap).stdout.strip().split('|')[0]
    assert balance(member) == 500
    assert adjust(member, -500)['ok'] is True
    json.loads(val(f"SELECT public.order_cancel('{order_id}');"))
    assert balance(member) == -500
    # 負の残高は失効させない
    sql(f"UPDATE public.point_accounts SET expires_at = now() - interval '1 day' WHERE member_id = '{member}';")
    assert adjust(member, 100)['ok'] is True
    assert balance(member) == -400 and ledger_count(member, 'expire') == 0
    assert_ledger_consistent()
    settings(True, 100)


def test_キャンセル済みの注文の状態は変えられずPATCHでのキャンセルも拒む():
    """cancelled からの変更は常に拒み、cancelled への直接の変更（order_cancel の外）も拒むこと。"""
    member, cid, order_id = _paid_order_with_points()
    result = sql(f"UPDATE public.orders SET status = 'cancelled' WHERE id = '{order_id}';", check=False)
    assert result.returncode != 0 and 'order_cancel_required' in result.stderr
    sql(f"UPDATE public.orders SET status = 'shipped' WHERE id = '{order_id}';")
    json.loads(val(f"SELECT public.order_cancel('{order_id}');"))
    result = sql(f"UPDATE public.orders SET status = 'paid' WHERE id = '{order_id}';", check=False)
    assert result.returncode != 0 and 'order_cancelled_immutable' in result.stderr
    result = sql(f"UPDATE public.orders SET points_awarded = 0 WHERE id = '{order_id}';", check=False)
    assert result.returncode != 0 and 'orders_points_readonly' in result.stderr


def test_口座が無い会員の注文をキャンセルすると期限つきの口座を作る():
    """order_cancel が口座を新しく作るとき、期限（今から 1 年）を入れ、使用の返却で残高が正になっても CHECK に反しないこと。"""
    member, cid, order_id = _paid_order_with_points()
    # 口座と台帳を消して「口座が無い」状態を作る（テストだけ。台帳の削除の印を付けて 1 トランザクションで消す）
    sql(f"""BEGIN; SELECT set_config('app.point_ledger_delete', 'on', true);
        DELETE FROM public.point_ledger WHERE member_id = '{member}';
        DELETE FROM public.point_accounts WHERE member_id = '{member}'; COMMIT;""")
    result = json.loads(val(f"SELECT public.order_cancel('{order_id}');"))
    assert result == {'result': 'cancelled', 'points_revoked': 29, 'points_refunded': 100}
    # -29 + 100 = 71。期限はおよそ今から 1 年
    assert val(f"""SELECT balance||','||(expires_at BETWEEN now() + interval '364 days' AND now() + interval '366 days')
        FROM public.point_accounts WHERE member_id = '{member}';""") == '71,true'
    assert_ledger_consistent()


def test_退会した会員の注文のキャンセルはポイントに触れない():
    """退会で orders.member_id が NULL になった注文は、status だけ変わること。"""
    member, cid, order_id = _paid_order_with_points()
    assert val(f"SELECT public.member_withdraw('{member}');") == 'withdrawn'
    result = json.loads(val(f"SELECT public.order_cancel('{order_id}');"))
    assert result == {'result': 'cancelled', 'points_revoked': 0, 'points_refunded': 0}
    assert val(f"SELECT count(*) FROM public.point_accounts WHERE member_id = '{member}';") == '0'


# ------------------------------------------------------------
# 管理者の調整・設定
# ------------------------------------------------------------

def test_管理者の調整の拒否条件と冪等():
    """自分自身・管理者・退会済み・上限超え・理由なし・残高不足を断り、同じ操作の再送は duplicate になること。"""
    member = new_member()
    assert adjust(member, 100, actor=member) == {'ok': False, 'reason': 'self_adjust'}
    assert adjust(member, 100001)['reason'] == 'invalid_delta'
    assert adjust(member, 0)['reason'] == 'invalid_delta'
    assert adjust(member, -100001)['reason'] == 'invalid_delta'
    # integer の最小値でも桁あふれの例外（500）にならず invalid_delta
    assert adjust(member, -2147483648)['reason'] == 'invalid_delta'
    assert adjust(member, 2147483647)['reason'] == 'invalid_delta'
    assert adjust(member, 100, reason='   ')['reason'] == 'invalid_reason'
    assert adjust(member, 100, reason='あ' * 201)['reason'] == 'invalid_reason'
    assert adjust(member, -100)['reason'] == 'insufficient_balance'
    op = str(uuid.uuid4())
    assert adjust(member, 300, op=op) == {'ok': True, 'result': 'applied', 'balance': 300}
    assert adjust(member, 300, op=op) == {'ok': True, 'result': 'duplicate', 'balance': 300}
    assert adjust(member, 200, op=op) == {'ok': False, 'reason': 'operation_conflict'}
    assert adjust(member, -301)['reason'] == 'insufficient_balance'
    assert adjust(member, -300)['balance'] == 0
    admin = new_member()
    sql(f"INSERT INTO auth.users (id) VALUES ('{admin}'); INSERT INTO public.admin_users (user_id) VALUES ('{admin}');")
    assert adjust(admin, 100)['reason'] == 'target_admin'
    gone = new_member()
    val(f"SELECT public.member_withdraw('{gone}');")
    assert adjust(gone, 100)['reason'] == 'member_unavailable'
    assert adjust(str(uuid.uuid4()), 100)['reason'] == 'member_unavailable'
    assert_ledger_consistent()


def test_設定の変更は範囲を確かめて履歴に追記する():
    """率は 0〜1000 だけ。変えたときだけ履歴に 1 行足す。履歴は消せない。"""
    sql(f"SELECT public.point_set_rate(100, '{ACTOR}');")
    before = int(val('SELECT count(*) FROM public.point_rate_history;'))
    assert json.loads(val(f"SELECT public.point_set_rate(250, '{ACTOR}');"))['changed'] is True
    assert json.loads(val(f"SELECT public.point_set_rate(250, '{ACTOR}');"))['changed'] is False
    assert int(val('SELECT count(*) FROM public.point_rate_history;')) == before + 1
    assert sql(f"SELECT public.point_set_rate(1001, '{ACTOR}');", check=False).returncode != 0
    assert sql(f"SELECT public.point_set_rate(-1, '{ACTOR}');", check=False).returncode != 0
    assert sql('DELETE FROM public.point_rate_history;', check=False).returncode != 0
    assert 'held_count' in json.loads(val(f"SELECT public.point_set_enabled(true, '{ACTOR}');"))
    sql(f"SELECT public.point_set_rate(100, '{ACTOR}');")


def test_台帳は追記のみ():
    """台帳の UPDATE・DELETE・TRUNCATE は（postgres でも）トリガーが拒むこと。"""
    member = new_member()
    give(member, 100)
    for stmt in (f"UPDATE public.point_ledger SET delta = 1 WHERE member_id = '{member}';",
                 f"DELETE FROM public.point_ledger WHERE member_id = '{member}';",
                 'TRUNCATE public.point_ledger;'):
        result = sql(stmt, check=False)
        assert result.returncode != 0 and 'point_ledger_append_only' in result.stderr, stmt
    assert ledger_count(member) == 1


def test_退会と確保が同時でもどちらかに決まる():
    """同じ会員の退会と確保を同時に流しても、デッドロックせず、どちらの順でも矛盾が残らないこと。"""
    settings(True, 100)
    for _ in range(3):
        member = new_member()
        give(member, 1000)
        product = new_product(stock=5)
        cid, _ = new_attempt(member, [(product, 1, 1000)], points=100)
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            fut_reserve = pool.submit(reserve, cid, 100)
            fut_withdraw = pool.submit(val, f"SELECT public.member_withdraw('{member}');")
            outcome, withdrawn = fut_reserve.result(), fut_withdraw.result()
        assert withdrawn == 'withdrawn'
        assert outcome[1] in ('ok', 'member_unavailable')
        assert val(f"SELECT count(*) FROM public.point_accounts WHERE member_id = '{member}';") == '0'
        if outcome[1] == 'ok':
            # 確保が先: 退会で口座が消え、返却しても口座は作られない
            assert val(f"SELECT public.attempt_release_stock('{cid}', 1);") == 't'
            assert val(f"SELECT count(*) FROM public.point_accounts WHERE member_id = '{member}';") == '0'
        assert stock(product) == 5


def test_保存とキャンセルと調整が同時でも残高と台帳が合う():
    """同じ会員で、新しい注文の保存・前の注文のキャンセル・管理者の調整を同時に流しても、デッドロックせず台帳が合うこと。"""
    member, _, old_order = _paid_order_with_points()
    product = new_product(stock=5, price=2000)
    cid, snap = new_attempt(member, [(product, 1, 2000)], points=200)
    assert reserve(cid, 200)[1] == 'ok'
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        f_save = pool.submit(save, cid, snap)
        f_cancel = pool.submit(val, f"SELECT public.order_cancel('{old_order}');")
        f_adjust = pool.submit(adjust, member, 50)
        assert f_save.result().stdout.strip().endswith('|t')
        assert json.loads(f_cancel.result())['result'] == 'cancelled'
        assert f_adjust.result()['ok'] is True
    # 929（前の注文のあと）- 200（確保）+ 18（付与）+ 100 - 29（キャンセル）+ 50（調整）= 868
    assert balance(member) == 868
    assert_ledger_consistent()


def test_最後に全会員で残高と台帳の合計が一致する():
    """ここまでのテストのあと、全会員で残高 = 台帳の合計・最新の balance_after = 残高。"""
    assert_ledger_consistent()
    assert_ledger_consistent(FRESH_DB)


def test_039を流していないDBでも確保から保存まで動く():
    """pts_fresh（039 なし）でも、確保 → 保存 → キャンセルが動くこと。"""
    settings(True, 100, db=FRESH_DB)
    member = new_member(FRESH_DB)
    give(member, 500, db=FRESH_DB)
    product = new_product(stock=2, price=2000, db=FRESH_DB)
    cid, snap = new_attempt(member, [(product, 1, 2000)], points=100, db=FRESH_DB)
    assert reserve(cid, 100, db=FRESH_DB) == ('true', 'ok', 100, 100)
    order_id = save(cid, snap, db=FRESH_DB).stdout.strip().split('|')[0]
    assert balance(member, FRESH_DB) == 500 - 100 + 19
    assert json.loads(val(f"SELECT public.order_cancel('{order_id}');", db=FRESH_DB))['result'] == 'cancelled'
    assert balance(member, FRESH_DB) == 500
    assert_ledger_consistent(FRESH_DB)
