"""044（全額ポイント払い。attempt_reserve_v2・attempt_save_order の作り直し）を、ネットワークを遮断した使い捨ての PostgreSQL で流して確かめる。

実行の条件:
    環境変数 POINTS_V2_TEST_CONTAINER に、テスト専用のコンテナ名（claude-points-test-041）を入れる。
    コンテナは `docker run -d --name claude-points-test-041 --network none -e POSTGRES_HOST_AUTH_METHOD=trust postgres:15-alpine`
    で作る（ネットワークなし・ローカルのイメージだけ）。指定が無ければ全部スキップする（本番にはつながない）。
    041・042・043 のテストと同じコンテナを使うが、DB の名前を分けている（fp_ で始まる）。

やること:
    Supabase の役割・auth.users・events の最小の形を入れてから、本物のマイグレーション
    （010・029・030・033・035・036・038・041・042・043、最後に 044 を 2 回）を流し、次を確かめる。
    - 確保: 合計 0 円は event・combined・送料 0・使用 = 小計（1 以上）のときだけ通り、standard・送料あり・ポイントなしの 0 円は
      invalid_points のまま。合計 1 円以上の確保は 041 と同じ
    - 保存: 合計 0 円は processing・Square の ID なしのときだけ保存し（completed・consumed・付与 0・期限の延長）、
      failed（recover が先に確定）・Square の注文 ID あり・charged・金額の食い違いでは例外で何も変えない
    - 権限: 2 つの関数は service_role だけが実行でき、SECURITY DEFINER・search_path 空のまま
"""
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

# 変数の内容: MIGRATIONS: マイグレーションのフォルダ、SQL_044: 044 のファイル。
MIGRATIONS = Path(__file__).resolve().parents[2] / 'migrations'
SQL_044 = MIGRATIONS / '044_free_points_order.sql'
# 変数の内容: BASE_MIGRATIONS: 044 の前に流すマイグレーション（ファイル名。本番と同じ順）。
BASE_MIGRATIONS = (
    '010_shop.sql', '029_orders_checkout_id.sql', '030_checkout_attempts.sql', '033_order_delivery_methods.sql',
    '035_recover_seal_checkout.sql', '036_admin_users.sql', '038_members.sql', '041_points.sql',
    '042_venue_points.sql', '043_venue_use.sql',
)
# 変数の内容: DB: このテストで使う DB の名前。
DB = 'fp_044'
# 変数の内容: ACTOR: 設定の変更・管理者の調整で使う管理者のユーザー ID（会員ではない）。
ACTOR = '55555555-5555-4555-8555-555555555555'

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


@pytest.fixture(scope='module', autouse=True)
def prepare():
    """専用コンテナかを確かめ、DB を作り直して、044 までのマイグレーションを流す（044 は 2 回）。"""
    # 1. 専用・ネットワーク遮断のコンテナ以外には接続しない
    assert CONTAINER == EXPECTED_CONTAINER, '専用コンテナ以外への接続を禁止'
    inspect = subprocess.run(['docker', 'inspect', '--format', '{{.HostConfig.NetworkMode}} {{.Config.Image}}', CONTAINER],
                             capture_output=True, text=True, check=True)
    assert inspect.stdout.strip() == 'none postgres:15-alpine', 'ネットワーク遮断された専用 DB が必要'
    # 2. DB を作り直し、土台・前提のマイグレーション・044（2 回。流し直しで壊れないこと）を流す
    sql(f'DROP DATABASE IF EXISTS {DB};', db='postgres')
    sql(f'CREATE DATABASE {DB};', db='postgres')
    sql(BOOTSTRAP)
    for file in BASE_MIGRATIONS:
        sql((MIGRATIONS / file).read_text(encoding='utf-8'))
    sql(SQL_044.read_text(encoding='utf-8'))
    sql(SQL_044.read_text(encoding='utf-8'))
    # 3. ポイント機能を ON・率 1% にする
    sql(f"SELECT public.point_set_enabled(true, '{ACTOR}'); SELECT public.point_set_rate(100, '{ACTOR}');")


# ------------------------------------------------------------
# テスト用のデータを作る補助
# ------------------------------------------------------------

def new_member(points: int) -> str:
    """有効な会員を 1 人作り、points ポイントを持たせて、ユーザー ID を返す。"""
    member = str(uuid.uuid4())
    sql(f"INSERT INTO public.members (user_id, name) VALUES ('{member}', 'テスト');")
    if points:
        out = json.loads(val(f"SELECT public.point_admin_adjust('{member}', {points}, 'テスト', '{uuid.uuid4()}', '{ACTOR}');"))
        assert out['ok'] is True, out
    return member


def new_product(price: int, stock: int = 10) -> str:
    """商品を 1 つ作り、ID を返す。"""
    return val(f"INSERT INTO public.products (name, price, stock) VALUES ('鉢', {price}, {stock}) RETURNING id;")


def balance(member: str) -> int:
    """口座の残高を返す（口座が無ければ 0）。"""
    out = val(f"SELECT balance FROM public.point_accounts WHERE member_id = '{member}';")
    return int(out) if out else 0


def stock(product: str) -> int:
    """商品の在庫を返す。"""
    return int(val(f"SELECT stock FROM public.products WHERE id = '{product}';"))


def new_attempt(member: str | None, product: str, price: int, points: int, shipping: int = 0,
                method: str = 'combined') -> tuple[str, dict]:
    """processing の試行を snapshot つきで作り、(checkout_id, snapshot) を返す（商品 1 個）。

    Args:
        member: 会員のユーザー ID（ゲストなら None）
        product: 商品の ID
        price: 単価（= 小計）
        points: 使うポイント（snapshot の order.points_used）
        shipping: 送料
        method: 受け取り方法（standard・combined・event）
    """
    # 1. 金額を計算して snapshot を作る
    order = {
        'customer_name': '山田', 'customer_email': 'test@example.com', 'customer_phone': None,
        'postal_code': '1000001', 'prefecture': '東京都', 'city': '千代田区', 'address_line1': '1-1',
        'address_line2': None, 'note': None, 'subtotal': price, 'shipping_fee': shipping,
        'total': price - points + shipping, 'delivery_method': method, 'points_used': points,
    }
    if member:
        order['member_id'] = member
    snapshot = {'order': order, 'items': [{'product_id': product, 'product_name': '鉢', 'price': price, 'quantity': 1}]}
    # 2. 試行の行を入れる
    cid = str(uuid.uuid4())
    body = json.dumps(snapshot, ensure_ascii=False).replace("'", "''")
    sql(f"INSERT INTO public.checkout_attempts (checkout_id, fingerprint, attempt_no, status, snapshot) "
        f"VALUES ('{cid}', 'fp', 1, 'processing', '{body}'::jsonb);")
    return cid, snapshot


def reserve(cid: str, points: int) -> tuple[str, str]:
    """attempt_reserve_v2 を service_role で呼び、(ok, reason) を返す（ok は true / false）。"""
    out = val(f"SET ROLE service_role; SELECT ok||'|'||reason FROM public.attempt_reserve_v2('{cid}', 1, {points});")
    ok, reason = out.split('|')
    return ok, reason


def save(cid: str, snapshot: dict, payment_id: str | None = None, order_patch: dict | None = None,
         check: bool = True) -> subprocess.CompletedProcess:
    """attempt_save_order を service_role で呼ぶ（p_order は snapshot の order に支払い ID と上書きを足したもの）。"""
    order = dict(snapshot['order'], square_payment_id=payment_id, **(order_patch or {}))
    o = json.dumps(order, ensure_ascii=False).replace("'", "''")
    i = json.dumps(snapshot['items'], ensure_ascii=False).replace("'", "''")
    return sql(f"SET ROLE service_role; SELECT saved_order_id||'|'||created FROM public.attempt_save_order("
               f"'{cid}', 1, '{o}'::jsonb, '{i}'::jsonb);", check=check)


def attempt_row(cid: str) -> str:
    """試行の status|stock_state|point_state|points_used を返す。"""
    return val(f"SELECT status||'|'||stock_state||'|'||point_state||'|'||points_used "
               f"FROM public.checkout_attempts WHERE checkout_id = '{cid}';")


def order_count(cid: str) -> int:
    """この購入の注文の数を返す。"""
    return int(val(f"SELECT count(*) FROM public.orders WHERE checkout_id = '{cid}';"))


# ------------------------------------------------------------
# 確保（attempt_reserve_v2）
# ------------------------------------------------------------

@pytest.mark.parametrize('method', ['combined', 'event'])
def test_送料0のまとめて発送とイベント受け取りは全額ポイントで確保できる(method):
    """小計 3000・送料 0・3000 ポイントの確保は ok で、在庫とポイントが減り、held になること。"""
    member = new_member(5000)
    product = new_product(3000)
    cid, _ = new_attempt(member, product, 3000, 3000, method=method)
    assert reserve(cid, 3000) == ('true', 'ok')
    assert balance(member) == 2000 and stock(product) == 9
    assert attempt_row(cid) == 'processing|reserved|held|3000'


@pytest.mark.parametrize('method,shipping,points,price', [
    ('standard', 0, 3000, 3000),   # 通常発送は 0 円にできない
    ('combined', 0, 0, 0),         # ポイントを使わない 0 円（0 円の商品だけ）
])
def test_条件に合わない0円の確保はinvalid_pointsのまま(method, shipping, points, price):
    """standard の 0 円・ポイントなしの 0 円は invalid_points で、在庫も口座も変えないこと。"""
    member = new_member(5000)
    product = new_product(price)
    cid, _ = new_attempt(member, product, price, points, shipping=shipping, method=method)
    assert reserve(cid, points) == ('false', 'invalid_points')
    assert balance(member) == 5000 and stock(product) == 10
    assert attempt_row(cid) == 'processing|none|none|0'


def test_送料がある0円の確保はinvalid_pointsのまま():
    """snapshot の送料が 100 で合計が 0 になる形（合計の式に合わない）は invalid_points のままであること。"""
    member = new_member(5000)
    product = new_product(3000)
    cid, snap = new_attempt(member, product, 3000, 3000, shipping=0, method='combined')
    # 送料だけ 100 に書き換え、合計は 0 のまま（式と合わない）
    sql(f"UPDATE public.checkout_attempts SET snapshot = jsonb_set(snapshot, '{{order,shipping_fee}}', '100') "
        f"WHERE checkout_id = '{cid}';")
    assert reserve(cid, 3000) == ('false', 'invalid_points')
    assert balance(member) == 5000


def test_合計1円以上の確保は041と同じ():
    """combined・小計 3050・2900 ポイント（合計 150）は ok。"""
    member = new_member(5000)
    product = new_product(3050)
    cid, _ = new_attempt(member, product, 3050, 2900)
    assert reserve(cid, 2900) == ('true', 'ok')
    assert attempt_row(cid) == 'processing|reserved|held|2900'


# ------------------------------------------------------------
# 保存（attempt_save_order）
# ------------------------------------------------------------

def test_全額ポイントの保存はprocessingからcompletedにして付与0で期限を延ばす():
    """確保した 0 円の試行を支払い ID なしで保存すると、注文が 1 件でき（合計 0・支払い ID なし・付与 0）、
    試行は completed・sold・consumed、口座は減ったまま（付与なし）で、期限が入ること。"""
    member = new_member(5000)
    product = new_product(3000)
    cid, snap = new_attempt(member, product, 3000, 3000)
    assert reserve(cid, 3000) == ('true', 'ok')
    out = save(cid, snap).stdout.strip()
    assert out.endswith('|true')
    assert val(f"SELECT total||'|'||points_used||'|'||points_awarded||'|'||COALESCE(square_payment_id,'-')||'|'||status "
               f"FROM public.orders WHERE checkout_id = '{cid}';") == '0|3000|0|-|paid'
    assert attempt_row(cid) == 'completed|sold|consumed|3000'
    assert balance(member) == 2000
    assert val(f"SELECT count(*) FROM public.point_ledger WHERE member_id = '{member}' AND kind = 'grant';") == '0'
    assert val(f"SELECT expires_at IS NOT NULL AND last_purchase_at IS NOT NULL FROM public.point_accounts "
               f"WHERE member_id = '{member}';") == 't'


def test_recoverが先にfailedにした0円の試行は保存しない():
    """status が failed（在庫はまだ確保中）の 0 円の試行は 'free order attempt not processing' で止まり、注文を作らず、
    試行・口座・在庫を変えないこと。"""
    member = new_member(5000)
    product = new_product(3000)
    cid, snap = new_attempt(member, product, 3000, 3000)
    assert reserve(cid, 3000) == ('true', 'ok')
    sql(f"UPDATE public.checkout_attempts SET status = 'failed' WHERE checkout_id = '{cid}';")
    result = save(cid, snap, check=False)
    assert result.returncode != 0 and 'free order attempt not processing' in result.stderr
    assert order_count(cid) == 0
    assert attempt_row(cid) == 'failed|reserved|held|3000'
    assert balance(member) == 2000 and stock(product) == 9


@pytest.mark.parametrize('column,value', [('square_order_id', "'sq-order-1'"), ('square_payment_id', "'pay-1'")])
def test_Squareの注文IDか支払いIDがある0円の試行は保存しない(column, value):
    """0 円の試行に Square の注文 ID か支払い ID が入っていれば 'free order attempt not processing' で止まること。"""
    member = new_member(5000)
    product = new_product(3000)
    cid, snap = new_attempt(member, product, 3000, 3000)
    assert reserve(cid, 3000) == ('true', 'ok')
    sql(f"UPDATE public.checkout_attempts SET {column} = {value} WHERE checkout_id = '{cid}';")
    result = save(cid, snap, check=False)
    assert result.returncode != 0 and 'free order attempt not processing' in result.stderr
    assert order_count(cid) == 0


@pytest.mark.parametrize('patch_', [
    {'square_payment_id': 'pay-1'},       # p_order に支払い ID がある
    {'delivery_method': 'standard'},      # 受け取り方法が standard
    {'subtotal': 3100},                   # 使用 ≠ 小計
])
def test_金額や受け取り方法が合わない0円の保存は止める(patch_):
    """p_order の支払い ID・受け取り方法・小計が全額ポイント払いの条件に合わなければ 'free order amounts invalid' で止まり、
    注文を作らないこと。"""
    member = new_member(5000)
    product = new_product(3000)
    cid, snap = new_attempt(member, product, 3000, 3000)
    assert reserve(cid, 3000) == ('true', 'ok')
    payment = patch_.pop('square_payment_id', None)
    result = save(cid, snap, payment_id=payment, order_patch=patch_, check=False)
    assert result.returncode != 0 and 'free order amounts invalid' in result.stderr
    assert order_count(cid) == 0
    assert attempt_row(cid) == 'processing|reserved|held|3000'


def test_合計1円以上の保存は041と同じでchargedでも保存できる():
    """合計 150 円の試行は、charged・支払い ID ありでも 041 と同じく保存できること（0 円の条件は掛からない）。"""
    member = new_member(5000)
    product = new_product(3050)
    cid, snap = new_attempt(member, product, 3050, 2900)
    assert reserve(cid, 2900) == ('true', 'ok')
    sql(f"UPDATE public.checkout_attempts SET status = 'charged', square_order_id = 'sq-1', square_payment_id = 'pay-1' "
        f"WHERE checkout_id = '{cid}';")
    assert save(cid, snap, payment_id='pay-1').stdout.strip().endswith('|true')
    assert attempt_row(cid) == 'completed|sold|consumed|2900'


def test_全額ポイントの注文のキャンセルは使用を戻すだけ():
    """保存した 0 円の注文を order_cancel でキャンセルすると、付与の取り消し 0・使用 3000 を戻すこと。"""
    member = new_member(5000)
    product = new_product(3000)
    cid, snap = new_attempt(member, product, 3000, 3000)
    assert reserve(cid, 3000) == ('true', 'ok')
    order_id = save(cid, snap).stdout.strip().split('|')[0]
    out = json.loads(val(f"SET ROLE service_role; SELECT public.order_cancel('{order_id}');"))
    assert out == {'result': 'cancelled', 'points_revoked': 0, 'points_refunded': 3000}
    assert balance(member) == 5000


# ------------------------------------------------------------
# 権限
# ------------------------------------------------------------

def test_2つの関数の権限とsecurity_definer():
    """attempt_reserve_v2・attempt_save_order は anon・authenticated が実行できず、service_role だけが実行でき、
    SECURITY DEFINER・search_path 空のままであること。044 の版になっていること。"""
    rows = val("""SELECT p.proname||'|'||p.prosecdef||'|'||array_to_string(p.proconfig, ',')||'|'
                     ||has_function_privilege('anon', p.oid, 'EXECUTE')||'|'
                     ||has_function_privilege('authenticated', p.oid, 'EXECUTE')||'|'
                     ||has_function_privilege('service_role', p.oid, 'EXECUTE')
                  FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
                    AND p.proname IN ('attempt_reserve_v2', 'attempt_save_order') ORDER BY 1;""").splitlines()
    assert rows == ['attempt_reserve_v2|true|search_path=""|false|false|true',
                    'attempt_save_order|true|search_path=""|false|false|true']
    assert val("""SELECT position('delivery_method' IN pg_get_functiondef('public.attempt_reserve_v2(uuid, integer, integer)'::regprocedure)) > 0
                     AND position('free order attempt not processing' IN pg_get_functiondef('public.attempt_save_order(uuid, integer, jsonb, jsonb)'::regprocedure)) > 0;""") == 't'
