"""039 をネットワーク遮断した使い捨て PostgreSQL で検証する。

実行には POINTS_TEST_CONTAINER に隔離済みテスト専用コンテナ名を指定する。
Docker を使わない通常のテストではスキップする。本番接続はしない。
"""
import concurrent.futures
import os
from pathlib import Path
import subprocess
import uuid

import pytest

CONTAINER = os.environ.get('POINTS_TEST_CONTAINER', '')
pytestmark = pytest.mark.skipif(not CONTAINER, reason='隔離された検証用 PostgreSQL が未指定')
SQL = Path(__file__).resolve().parents[2] / 'migrations' / '039_points_foundation.sql'


def sql(statement, *, check=True):
    """テスト専用コンテナ内のローカル PostgreSQL に SQL を送る。"""
    result = subprocess.run(['docker', 'exec', '-i', CONTAINER, 'psql', '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'postgres'], input=statement, text=True, capture_output=True, timeout=30)
    if check:
        assert result.returncode == 0, result.stderr
    return result


@pytest.fixture(scope='module', autouse=True)
def prepare():
    """必要な親テーブルとロールだけを隔離 DB に作り 039 を適用する。"""
    assert CONTAINER == 'codex-points-test-039', '専用コンテナ以外への接続を禁止'
    inspect = subprocess.run(['docker', 'inspect', '--format', '{{.HostConfig.NetworkMode}} {{.Config.Image}}', CONTAINER], capture_output=True, text=True, check=True)
    assert inspect.stdout.strip() == 'none postgres:15-alpine', 'ネットワーク遮断された専用 DB が必要'
    sql('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE TABLE public.members(user_id uuid PRIMARY KEY, withdrawn_at timestamptz); CREATE TABLE public.orders(id uuid PRIMARY KEY, member_id uuid, status text, delivery_method text);')
    sql(SQL.read_text())


def seed(*, amount=100, debt=0, days=9, hold=False, balance=0, expiry="now() + interval '1 year'"):
    """独立した会員・注文・保留を作り ID を返す。"""
    member, order = str(uuid.uuid4()), str(uuid.uuid4())
    sql(f"""INSERT INTO members VALUES ('{member}', NULL); INSERT INTO orders VALUES ('{order}', '{member}', 'delivered', 'standard');
      INSERT INTO point_accounts(member_id, balance, debt, expires_at) VALUES ('{member}', {balance}, {debt}, {expiry});
      INSERT INTO point_pending_grants(order_id, member_id, amount, completed_on, held_for_review, verified_expires_at)
      VALUES ('{order}', '{member}', {amount}, (now() AT TIME ZONE 'Asia/Tokyo')::date - {days}, {str(hold).lower()}, now() + interval '1 year');""")
    return member, order


def test_再適用で旧権限を剥奪し一般ロールから実行できない():
    sql('GRANT EXECUTE ON FUNCTION public.point_confirm_pending(uuid) TO service_role, anon, authenticated;')
    sql(SQL.read_text())
    for role in ('service_role', 'anon', 'authenticated'):
        assert sql(f"SELECT has_function_privilege('{role}', 'public.point_confirm_pending(uuid)', 'EXECUTE');").stdout.strip() == 'f'
        result = sql(f"SET ROLE {role}; SELECT public.point_confirm_pending('{uuid.uuid4()}');", check=False)
        assert result.returncode != 0 and 'permission denied' in result.stderr


def test_JSTのDプラス9日から確定できる():
    _, early = seed(days=8)
    assert sql(f"SELECT point_confirm_pending('{early}');", check=False).returncode != 0
    member, order = seed(days=9)
    assert sql(f"SELECT point_confirm_pending('{order}');").stdout.strip() == 't'
    assert sql(f"SELECT balance FROM point_accounts WHERE member_id='{member}';").stdout.strip() == '100'


def test_返金保留なら全変更が巻き戻る():
    member, order = seed(hold=True, debt=20)
    assert sql(f"SELECT point_confirm_pending('{order}');", check=False).returncode != 0
    assert sql(f"SELECT balance||','||debt FROM point_accounts WHERE member_id='{member}';").stdout.strip() == '0,20'
    assert sql(f"SELECT count(*) FROM point_ledger WHERE member_id='{member}';").stdout.strip() == '0'
    assert sql(f"SELECT confirmed_at IS NULL FROM point_pending_grants WHERE order_id='{order}';").stdout.strip() == 't'


def test_債務を相殺し残額だけ加算して再実行で重複しない():
    member, order = seed(amount=100, debt=30, balance=10)
    assert sql(f"SELECT point_confirm_pending('{order}');").stdout.strip() == 't'
    assert sql(f"SELECT point_confirm_pending('{order}');").stdout.strip() == 'f'
    assert sql(f"SELECT balance||','||debt FROM point_accounts WHERE member_id='{member}';").stdout.strip() == '80,0'
    assert sql(f"SELECT count(*)||','||min(debt_offset) FROM point_ledger WHERE member_id='{member}';").stdout.strip() == '1,30'


def test_同じ注文の同時確定は一度だけ反映する():
    member, order = seed()
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: sql(f"SELECT point_confirm_pending('{order}');").stdout.strip(), range(2)))
    assert sorted(results) == ['f', 't']
    assert sql(f"SELECT balance FROM point_accounts WHERE member_id='{member}';").stdout.strip() == '100'
    assert sql(f"SELECT count(*) FROM point_ledger WHERE member_id='{member}';").stdout.strip() == '1'


def test_上限超過の失敗は口座と台帳と保留を巻き戻す():
    member, order = seed(amount=1, balance=9007199254740991)
    assert sql(f"SELECT point_confirm_pending('{order}');", check=False).returncode != 0
    assert sql(f"SELECT balance FROM point_accounts WHERE member_id='{member}';").stdout.strip() == '9007199254740991'
    assert sql(f"SELECT count(*) FROM point_ledger WHERE member_id='{member}';").stdout.strip() == '0'
    assert sql(f"SELECT confirmed_at IS NULL FROM point_pending_grants WHERE order_id='{order}';").stdout.strip() == 't'


@pytest.mark.parametrize(('change', 'reason'), [
    ("member_id='00000000-0000-4000-8000-000000000001'", 'order member unavailable'),
    ("status='shipped'", 'order delivery status unavailable'),
    ("delivery_method='unknown'", 'order delivery status unavailable'),
    ('delivery_method=NULL', 'order delivery status unavailable'),
])
def test_注文の会員や配送状態が不正なら確定せず変更を巻き戻す(change, reason):
    """注文の根拠が異なる場合、口座・台帳・保留状態を変えない。"""
    member, order = seed(balance=10, debt=20)
    sql(f"UPDATE orders SET {change} WHERE id='{order}';")
    result = sql(f"SELECT point_confirm_pending('{order}');", check=False)
    assert result.returncode != 0 and reason in result.stderr
    assert sql(f"SELECT balance||','||debt FROM point_accounts WHERE member_id='{member}';").stdout.strip() == '10,20'
    assert sql(f"SELECT count(*) FROM point_ledger WHERE member_id='{member}';").stdout.strip() == '0'
    assert sql(f"SELECT confirmed_at IS NULL FROM point_pending_grants WHERE order_id='{order}';").stdout.strip() == 't'


def test_同一会員の異なる注文を同時確定しても残高と台帳が一致する():
    """会員行のロックで異なる注文の債務相殺と残高更新を直列化する。"""
    member, first = seed(amount=100, debt=150)
    second = str(uuid.uuid4())
    sql(f"""INSERT INTO orders VALUES ('{second}', '{member}', 'delivered', 'combined');
        INSERT INTO point_pending_grants(order_id, member_id, amount, completed_on, verified_expires_at)
        VALUES ('{second}', '{member}', 100, (now() AT TIME ZONE 'Asia/Tokyo')::date - 9, now() + interval '1 year');""")
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda order: sql(f"SELECT point_confirm_pending('{order}');").stdout.strip(), [first, second]))
    assert results == ['t', 't']
    assert sql(f"SELECT balance||','||debt FROM point_accounts WHERE member_id='{member}';").stdout.strip() == '50,0'
    assert sql(f"SELECT count(*)||','||sum(debt_offset) FROM point_ledger WHERE member_id='{member}';").stdout.strip() == '2,150'
