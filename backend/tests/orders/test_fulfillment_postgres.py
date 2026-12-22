"""040 をネットワーク遮断された使い捨て PostgreSQL で確認する。"""
import concurrent.futures
import os
from pathlib import Path
import subprocess
import uuid
import pytest

CONTAINER = os.environ.get('FULFILLMENT_TEST_CONTAINER', '')
pytestmark = pytest.mark.skipif(not CONTAINER, reason='隔離 PostgreSQL 未指定')
MIGRATION = Path(__file__).resolve().parents[2] / 'migrations' / '040_order_fulfillment_dates.sql'
ACTOR = '22222222-2222-4222-8222-222222222222'

def sql(statement, check=True):
    result = subprocess.run(['docker', 'exec', '-i', CONTAINER, 'psql', '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'postgres'], input=statement, text=True, capture_output=True, timeout=30)
    if check: assert result.returncode == 0, result.stderr
    return result

@pytest.fixture(scope='module', autouse=True)
def setup_db():
    assert CONTAINER == 'codex-fulfillment-test-040'
    check = subprocess.run(['docker', 'inspect', '--format', '{{.HostConfig.NetworkMode}} {{.Config.Image}}', CONTAINER], capture_output=True, text=True, check=True)
    assert check.stdout.strip() == 'none postgres:15-alpine'
    sql('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE TABLE public.orders(id uuid PRIMARY KEY, status text, delivery_method text);')
    sql(MIGRATION.read_text())

def seed(status='delivered', method='standard'):
    order = str(uuid.uuid4())
    sql(f"INSERT INTO orders VALUES ('{order}', '{status}', '{method}');")
    return order

def call(order, revision=0, op=None, date='2020-01-01', reason='確認'):
    op = op or str(uuid.uuid4())
    return f"SELECT public.record_order_fulfillment_date('{order}', '{date}', {revision}, '{op}', '{ACTOR}', '{reason}');"


def test_権限と移行の再実行():
    sql(MIGRATION.read_text())
    sig = 'public.record_order_fulfillment_date(uuid,date,integer,uuid,uuid,text)'
    for role, permitted in [('anon', 'f'), ('authenticated', 'f'), ('service_role', 't')]:
        assert sql(f"SELECT has_function_privilege('{role}', '{sig}', 'EXECUTE');").stdout.strip() == permitted
    assert sql("SELECT has_table_privilege('service_role','public.order_fulfillment_date_history','INSERT');").stdout.strip() == 'f'


def test_記録訂正と同一操作の再送は履歴を重複させない():
    order, op = seed(), str(uuid.uuid4())
    first = sql(call(order, op=op)).stdout.strip()
    assert sql(call(order, op=op)).stdout.strip() == first
    assert sql(call(order, op=op, date='2020-01-02'), False).returncode != 0
    sql(call(order, revision=1, date='2020-01-02', reason='訂正'))
    assert sql(f"SELECT string_agg(revision||':'||fulfillment_date, ',' ORDER BY revision) FROM order_fulfillment_date_history WHERE order_id='{order}';").stdout.strip() == '1:2020-01-01,2:2020-01-02'


@pytest.mark.parametrize('status', ['paid', 'shipped', 'cancelled'])
def test_配達完了以外は拒否し履歴を残さない(status):
    order = seed(status)
    assert sql(call(order), False).returncode != 0
    assert sql(f"SELECT count(*) FROM order_fulfillment_date_history WHERE order_id='{order}';").stdout.strip() == '0'


def test_未来日と古い版は拒否する():
    order = seed()
    assert sql(call(order, date='2999-01-01'), False).returncode != 0
    sql(call(order))
    assert sql(call(order, revision=0), False).returncode != 0
    assert sql(f"SELECT count(*) FROM order_fulfillment_date_history WHERE order_id='{order}';").stdout.strip() == '1'


def test_同じ版の同時更新は一方だけ成功する():
    order = seed(method='event')
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: sql(call(order), False), range(2)))
    assert sorted(r.returncode == 0 for r in results) == [False, True]
    assert sql(f"SELECT count(*) FROM order_fulfillment_date_history WHERE order_id='{order}';").stdout.strip() == '1'
