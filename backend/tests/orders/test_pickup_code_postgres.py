"""045（引換番号の台帳と DB 関数 reserve_pickup_code）を、ネットワークを遮断した使い捨ての PostgreSQL で流して確かめる。

実行の条件:
    環境変数 POINTS_V2_TEST_CONTAINER に、テスト専用のコンテナ名（claude-points-test-041）を入れる。
    コンテナは `docker run -d --name claude-points-test-041 --network none -e POSTGRES_HOST_AUTH_METHOD=trust postgres:15-alpine`
    で作る（ネットワークなし・ローカルのイメージだけ）。指定が無ければ全部スキップする（本番にはつながない）。

やること:
    コンテナの中に専用の DB（pkc_045）を作り、Supabase の役割と「新しい表・関数に既定で権限を付ける」設定を入れてから、
    本物のマイグレーション（010〜044 のうち注文に関わるもの）と 045 を流す。033 を流していない DB（pkc_no033）は、
    前提の確認で止まることのテストで作る。
    同時の呼び出しは、先の取引を開いたまま止めて、後の呼び出しが行のロックを待つ状態を必ず作って確かめる。
"""
import concurrent.futures
import json
import os
from pathlib import Path
import subprocess
import time
import uuid

import pytest

from app.routes.orders import _PICKUP_CODE_CHARS, _PICKUP_CODE_LENGTH

# 変数の内容: CONTAINER: 検証用コンテナの名前（未指定なら空）、EXPECTED_CONTAINER: 許すコンテナ名（ほかへの接続を防ぐ）。
CONTAINER = os.environ.get('POINTS_V2_TEST_CONTAINER', '')
EXPECTED_CONTAINER = 'claude-points-test-041'
pytestmark = pytest.mark.skipif(not CONTAINER, reason='隔離された検証用 PostgreSQL（POINTS_V2_TEST_CONTAINER）が未指定')

# 変数の内容: MIGRATIONS: マイグレーションのフォルダ、SQL_045: 045 のファイル。
MIGRATIONS = Path(__file__).resolve().parents[2] / 'migrations'
SQL_045 = MIGRATIONS / '045_pickup_codes.sql'
# 変数の内容: BASE_MIGRATIONS: 045 の前に流すマイグレーション（ファイル名。本番と同じ順）。
BASE_MIGRATIONS = (
    '010_shop.sql', '029_orders_checkout_id.sql', '030_checkout_attempts.sql', '033_order_delivery_methods.sql',
    '035_recover_seal_checkout.sql', '036_admin_users.sql', '038_members.sql', '041_points.sql',
    '042_venue_points.sql', '043_venue_use.sql', '044_free_points_order.sql',
)
# 変数の内容: DB: ふだんのテストで使う DB、NO_033_DB: 033 を流していない DB（どちらもほかのテストの DB と名前を分ける）。
DB = 'pkc_045'
NO_033_DB = 'pkc_no033'
# 変数の内容: EVENT・OTHER_EVENT: 受け取りイベントの ID（ダミー）。
EVENT = '33333333-3333-4333-8333-333333333333'
OTHER_EVENT = '44444444-4444-4444-8444-444444444444'
# 変数の内容: FN: 関数の完全な名前（引数の型つき）、TABLE: 台帳の表。
FN = 'public.reserve_pickup_code(uuid,uuid,text)'
TABLE = 'public.event_pickup_codes'
# 変数の内容: HOLD_SECONDS: 同時実行のテストで、先の取引を開いたままにする秒数。
HOLD_SECONDS = 4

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


def _recreate(name: str) -> None:
    """DB を作り直し、Supabase の土台を入れる。

    Args:
        name: DB の名前
    """
    # 1. 消して作り直し、役割と既定の権限を入れる
    sql(f'DROP DATABASE IF EXISTS {name};', db='postgres')
    sql(f'CREATE DATABASE {name};', db='postgres')
    sql(BOOTSTRAP, db=name)


@pytest.fixture(scope='module', autouse=True)
def prepare():
    """専用コンテナかを確かめ、DB を作り直して、前提のマイグレーションと 045 を流す。"""
    # 1. 専用・ネットワーク遮断のコンテナ以外には接続しない
    assert CONTAINER == EXPECTED_CONTAINER, '専用コンテナ以外への接続を禁止'
    inspect = subprocess.run(['docker', 'inspect', '--format', '{{.HostConfig.NetworkMode}} {{.Config.Image}}', CONTAINER],
                             capture_output=True, text=True, check=True)
    assert inspect.stdout.strip() == 'none postgres:15-alpine', 'ネットワーク遮断された専用 DB が必要'
    # 2. DB を作り直し、前提のマイグレーションと 045 を 1 回流す（2 回目はテストの中で流す）
    _recreate(DB)
    for file in BASE_MIGRATIONS:
        sql((MIGRATIONS / file).read_text(encoding='utf-8'))
    sql(SQL_045.read_text(encoding='utf-8'))


@pytest.fixture(autouse=True)
def empty_ledger(prepare):
    """テストごとに台帳を空にする（番号の重なりをほかのテストに持ち越さない）。"""
    sql(f'TRUNCATE {TABLE};')


# ------------------------------------------------------------
# 補助
# ------------------------------------------------------------

def new_key() -> str:
    """確保の鍵（UUID）を 1 つ作る。"""
    return str(uuid.uuid4())


def call_sql(key: str, code: str, event: str = EVENT) -> str:
    """reserve_pickup_code を呼ぶ SELECT 文を返す（NULL は 'NULL' と出す）。"""
    return f"SELECT COALESCE(public.reserve_pickup_code('{key}', '{event}', '{code}'), 'NULL');"


def reserve(key: str, code: str, event: str = EVENT) -> str:
    """本番と同じ service_role で reserve_pickup_code を呼び、戻り値（NULL なら 'NULL'）を返す。"""
    return val('SET ROLE service_role; ' + call_sql(key, code, event))


def rows() -> list[str]:
    """台帳の全行を「番号|鍵|イベント」の形で、番号の順に返す。"""
    return val(f'SELECT code, reservation_key, event_id FROM {TABLE} ORDER BY code;').splitlines()


def _wait_until(condition: str, message: str) -> None:
    """ほかの接続の状態（pg_stat_activity）が条件に合うまで待つ。

    Args:
        condition: pg_stat_activity の行に対する条件式
        message: 時間内に合わなかったときの説明
    """
    # 1. 自分の接続を除いて、条件に合う接続が現れるまで繰り返し確かめる
    deadline = time.monotonic() + HOLD_SECONDS
    while time.monotonic() < deadline:
        if val(f"SELECT count(*) FROM pg_stat_activity WHERE datname = '{DB}' AND pid <> pg_backend_pid() "
               f"AND ({condition});", db='postgres') != '0':
            return
        time.sleep(0.05)
    pytest.fail(message)


def overlap(first: tuple[str, str], second: tuple[str, str], end: str = 'COMMIT') -> tuple[str, str]:
    """2 つの確保を、必ず重なる順序で同時に流す。

    先の取引は確保したあと開いたまま止まり、後の呼び出しは先の結果が決まるまでロックを待つ。

    Args:
        first: 先に確保する (鍵, 候補)
        second: 先の取引が終わる前に確保しようとする (鍵, 候補)
        end: 先の取引の終わり方（COMMIT か ROLLBACK）

    Returns:
        (先の戻り値, 後の戻り値)
    """
    held = f'BEGIN; SET LOCAL ROLE service_role; {call_sql(*first)} SELECT pg_sleep({HOLD_SECONDS}); {end};'
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        # 1. 先の取引が確保を終えて止まるまで待つ
        f_first = pool.submit(val, held)
        _wait_until("state = 'active' AND query LIKE '%pg_sleep%'", '先の取引が止まった状態にならなかった')
        # 2. 後の呼び出しを始め、本当にロックを待っていること（重なっていること）を確かめる
        f_second = pool.submit(reserve, *second)
        _wait_until("wait_event_type = 'Lock'", '後の呼び出しがロックを待たなかった（同時になっていない）')
        return f_first.result(), f_second.result()


# ------------------------------------------------------------
# 確保の動き
# ------------------------------------------------------------

def test_同じ鍵で2回呼ぶと同じ番号が返る():
    """BE-PUC-PG-01: 同じ鍵・同じ候補の 2 回目も同じ番号で、行は 1 つのまま。"""
    key = new_key()
    assert reserve(key, 'ABC234') == 'ABC234'
    assert reserve(key, 'ABC234') == 'ABC234'
    assert rows() == [f'ABC234|{key}|{EVENT}']


def test_別の鍵で同じ候補を入れるとNULLになる():
    """BE-PUC-PG-02: 使用中の候補は、イベントが違っても NULL で、元の行も変わらない。別の候補なら確保できる。"""
    first, second = new_key(), new_key()
    assert reserve(first, 'ABC234') == 'ABC234'
    assert reserve(second, 'ABC234') == 'NULL'
    assert reserve(second, 'ABC234', OTHER_EVENT) == 'NULL'
    assert rows() == [f'ABC234|{first}|{EVENT}']
    # 作り直した候補で確保できる（サーバーの作り直しと同じ流れ）
    assert reserve(second, 'XYZ789') == 'XYZ789'


def test_同じ鍵なら候補とイベントを変えても最初の番号が返る():
    """BE-PUC-PG-03: 番号もイベントの控えも最初のままで、新しい候補は消費されない。"""
    key = new_key()
    assert reserve(key, 'ABC234') == 'ABC234'
    assert reserve(key, 'XYZ789', OTHER_EVENT) == 'ABC234'
    assert rows() == [f'ABC234|{key}|{EVENT}']
    assert reserve(new_key(), 'XYZ789') == 'XYZ789'


def test_別の鍵で同じ候補を同時に呼ぶと片方だけが番号を得る():
    """BE-PUC-PG-04: 先の取引の確定を待ってから、後の呼び出しは NULL になる。行は先の鍵の 1 つだけ。"""
    first, second = new_key(), new_key()
    assert overlap((first, 'ABC234'), (second, 'ABC234')) == ('ABC234', 'NULL')
    assert rows() == [f'ABC234|{first}|{EVENT}']


def test_多数の鍵が同じ候補を一斉に呼んでも番号を得るのは1つだけ():
    """BE-PUC-PG-05: 8 つの鍵が一斉に同じ候補を呼ぶと、1 つだけが番号を得て、残りは NULL。"""
    keys = [new_key() for _ in range(8)]
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(lambda k: reserve(k, 'ABC234'), keys))
    assert sorted(results) == ['ABC234'] + ['NULL'] * 7
    assert rows() == [f"ABC234|{keys[results.index('ABC234')]}|{EVENT}"]


@pytest.mark.parametrize('second_code', ['ABC234', 'XYZ789'], ids=['同じ候補', '違う候補'])
def test_同じ鍵を同時に呼ぶと両方に同じ番号が返る(second_code):
    """BE-PUC-PG-06: 後の呼び出しは、先の取引が確定した番号を読める（NULL にならない）。行は 1 つ。"""
    key = new_key()
    assert overlap((key, 'ABC234'), (key, second_code)) == ('ABC234', 'ABC234')
    assert rows() == [f'ABC234|{key}|{EVENT}']


def test_先の取引が取り消されたら後の鍵が番号を得る():
    """BE-PUC-PG-07: 先の確保が ROLLBACK なら、待っていた別の鍵が同じ候補を確保できる。"""
    first, second = new_key(), new_key()
    assert overlap((first, 'ABC234'), (second, 'ABC234'), end='ROLLBACK') == ('ABC234', 'ABC234')
    assert rows() == [f'ABC234|{second}|{EVENT}']


@pytest.mark.parametrize('code', ['ABC23', 'ABC2345', 'ABC1234567890123', '', 'abc234', 'ABC230', 'ABC23O', 'ABC231',
                                  'ABC23I', 'ABC23L', 'ABC 23', 'ABC-23'])
def test_6文字の形でない候補は拒否される(code):
    """BE-PUC-PG-08: 長さ違い・小文字・0 と O・1 と I と L・記号は CHECK の違反になり、何も残らない。"""
    result = sql('SET ROLE service_role; ' + call_sql(new_key(), code), check=False)
    assert result.returncode != 0 and 'event_pickup_codes_code_check' in result.stderr
    assert rows() == []


def test_サーバーが使う文字はすべてDBでも通る():
    """BE-PUC-PG-09: orders.py の候補の文字（31 種）と長さが、表の CHECK と食い違わない。"""
    assert len(set(_PICKUP_CODE_CHARS)) == 31
    codes = [ch * _PICKUP_CODE_LENGTH for ch in _PICKUP_CODE_CHARS]
    assert val('\n'.join(call_sql(new_key(), code) for code in codes)).splitlines() == codes


@pytest.mark.parametrize('args', [f"NULL, '{EVENT}', 'ABC234'", f"'{EVENT}', NULL, 'ABC234'", f"'{EVENT}', '{EVENT}', NULL"],
                         ids=['鍵', 'イベント', '候補'])
def test_引数がNULLなら例外で何も残らない(args):
    """BE-PUC-PG-10: 鍵・イベント・候補のどれかが NULL なら、NOT NULL の違反で止まる。"""
    result = sql(f'SELECT public.reserve_pickup_code({args});', check=False)
    assert result.returncode != 0 and 'violates not-null constraint' in result.stderr
    assert rows() == []


# ------------------------------------------------------------
# 権限
# ------------------------------------------------------------

# 変数の内容: WRITES: 台帳を直接書き換える文（どの役割でも拒否されるはずのもの）。
WRITES = {
    'INSERT': f"INSERT INTO {TABLE} (code, reservation_key, event_id) VALUES ('XYZ789', gen_random_uuid(), '{EVENT}');",
    'UPDATE': f"UPDATE {TABLE} SET code = 'XYZ789';",
    'DELETE': f'DELETE FROM {TABLE};',
    'TRUNCATE': f'TRUNCATE {TABLE};',
}


@pytest.mark.parametrize('role', ['anon', 'authenticated'])
def test_公開側の役割は表も関数も使えない(role):
    """BE-PUC-PG-11: anon・authenticated は、表の読み書きも関数の実行も permission denied になる。"""
    reserve(new_key(), 'ABC234')
    before = rows()
    for name, stmt in {'SELECT': f'SELECT * FROM {TABLE};', **WRITES}.items():
        result = sql(f'SET ROLE {role}; {stmt}', check=False)
        assert result.returncode != 0 and 'permission denied for table event_pickup_codes' in result.stderr, name
    result = sql(f'SET ROLE {role}; ' + call_sql(new_key(), 'XYZ789'), check=False)
    assert result.returncode != 0 and 'permission denied for function reserve_pickup_code' in result.stderr
    assert rows() == before


def test_service_roleは読み取りと関数の実行だけできる():
    """BE-PUC-PG-12: service_role は SELECT と関数だけ使え、直接の INSERT・UPDATE・DELETE・TRUNCATE は拒否される。"""
    key = new_key()
    assert reserve(key, 'ABC234') == 'ABC234'
    # 本番の service_role は RLS を通り抜ける役割なので、この取引の中だけ同じ属性にして読む（ほかのテストに影響させない）
    assert val(f'BEGIN; ALTER ROLE service_role BYPASSRLS; SET LOCAL ROLE service_role; SELECT code FROM {TABLE}; ROLLBACK;') \
        == 'ABC234'
    for name, stmt in WRITES.items():
        result = sql(f'SET ROLE service_role; {stmt}', check=False)
        assert result.returncode != 0 and 'permission denied for table event_pickup_codes' in result.stderr, name
    assert rows() == [f'ABC234|{key}|{EVENT}']


def test_関数はsecurity_definerでsearch_pathが空_表はRLSが有効():
    """BE-PUC-PG-13: SECURITY DEFINER・VOLATILE・search_path 空、RLS 有効・ポリシーなし・外部キーなし。"""
    assert val(f"SELECT prosecdef, provolatile, proconfig FROM pg_proc WHERE oid = '{FN}'::regprocedure;") \
        == 't|v|{"search_path=\\"\\""}'
    assert val(f"SELECT relrowsecurity FROM pg_class WHERE oid = '{TABLE}'::regclass;") == 't'
    assert val(f"SELECT count(*) FROM pg_policy WHERE polrelid = '{TABLE}'::regclass;") == '0'
    assert val(f"SELECT string_agg(contype::text, ',' ORDER BY contype) FROM pg_constraint "
               f"WHERE conrelid = '{TABLE}'::regclass;") == 'c,p,u'


# ------------------------------------------------------------
# 移行
# ------------------------------------------------------------

# 変数の内容: STATE_SQL: 045 が作るものの全体（行・表の権限・RLS・制約・関数の定義と権限）を文字にする SQL。
STATE_SQL = f"""
SELECT * FROM {TABLE} ORDER BY code;
SELECT relacl, relrowsecurity FROM pg_class WHERE oid = '{TABLE}'::regclass;
SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = '{TABLE}'::regclass ORDER BY 1;
SELECT pg_get_functiondef(oid), proacl FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'reserve_pickup_code';
"""


def test_045を2回流しても中身と権限と関数が変わらない():
    """BE-PUC-PG-14: 流し直しの前後で、確保済みの行・権限・制約・関数の定義が同じ。確保の動きも続く。"""
    key = new_key()
    assert reserve(key, 'ABC234') == 'ABC234'
    before = val(STATE_SQL)
    assert f'ABC234|{key}' in before and 'service_role' in before
    sql(SQL_045.read_text(encoding='utf-8'))
    assert val(STATE_SQL) == before
    assert reserve(key, 'XYZ789') == 'ABC234'
    assert reserve(new_key(), 'ABC234') == 'NULL'


def test_033の列が無ければ045は止まって何も作らない():
    """BE-PUC-PG-15: orders.pickup_code が無い DB では最初の確認で止まる。033 を流せば通る。"""
    _recreate(NO_033_DB)
    for file in ('010_shop.sql', '029_orders_checkout_id.sql', '030_checkout_attempts.sql'):
        sql((MIGRATIONS / file).read_text(encoding='utf-8'), db=NO_033_DB)
    result = sql(SQL_045.read_text(encoding='utf-8'), db=NO_033_DB, check=False)
    assert result.returncode != 0 and '先に 033_order_delivery_methods.sql を流してください' in result.stderr
    exists = f"SELECT to_regclass('{TABLE}') IS NOT NULL, to_regprocedure('{FN}') IS NOT NULL;"
    assert val(exists, db=NO_033_DB) == 'f|f'
    # 033 を流してからなら通る
    sql((MIGRATIONS / '033_order_delivery_methods.sql').read_text(encoding='utf-8'), db=NO_033_DB)
    sql(SQL_045.read_text(encoding='utf-8'), db=NO_033_DB)
    assert val(exists, db=NO_033_DB) == 't|t'


def test_045のあとも注文に16文字の番号を保存できる():
    """BE-PUC-PG-16: orders.pickup_code に一意・CHECK は無く、復旧で使う attempt_save_order も 16 文字の番号を保存できる。"""
    # 1. orders.pickup_code に関わる制約・索引が無い
    assert val("SELECT count(*) FROM pg_constraint WHERE conrelid = 'public.orders'::regclass "
               "AND pg_get_constraintdef(oid) LIKE '%pickup_code%';") == '0'
    assert val("SELECT count(*) FROM pg_indexes WHERE tablename = 'orders' AND indexdef LIKE '%pickup_code%';") == '0'
    # 2. 045 より前に決済まで進んだ試行（16 文字の番号の snapshot）を作り、在庫を確保して保存する
    old_code = 'ABCD1234EFGH5678'
    product = val("INSERT INTO public.products (name, price, stock) VALUES ('鉢', 1000, 5) RETURNING id;")
    order = {
        'customer_name': '山田', 'customer_email': 'test@example.com', 'customer_phone': '0000000000',
        'postal_code': '', 'prefecture': '', 'city': '', 'address_line1': '', 'address_line2': None, 'note': None,
        'subtotal': 1000, 'shipping_fee': 0, 'total': 1000, 'delivery_method': 'event', 'event_id': EVENT,
        'event_name': '植物市', 'pickup_code': old_code,
    }
    items = [{'product_id': product, 'product_name': '鉢', 'price': 1000, 'quantity': 1}]
    # 2-1. 同じ番号の 2 件を続けて保存しても、一意の違反にならない
    for _ in range(2):
        cid = new_key()
        snapshot = json.dumps({'order': order, 'items': items}, ensure_ascii=False)
        sql(f"INSERT INTO public.checkout_attempts (checkout_id, fingerprint, attempt_no, status, snapshot) "
            f"VALUES ('{cid}', 'fp', 1, 'processing', '{snapshot}'::jsonb);")
        assert val(f"SELECT ok FROM public.attempt_reserve_v2('{cid}', 1, 0);") == 't'
        paid = json.dumps({**order, 'square_payment_id': f'pay_{cid[:8]}'}, ensure_ascii=False)
        body = json.dumps(items, ensure_ascii=False)
        assert val(f"SELECT created FROM public.attempt_save_order('{cid}', 1, '{paid}'::jsonb, '{body}'::jsonb);") == 't'
        assert val(f"SELECT pickup_code FROM public.orders WHERE checkout_id = '{cid}';") == old_code
    # 3. 保存は台帳を使わない
    assert rows() == []
