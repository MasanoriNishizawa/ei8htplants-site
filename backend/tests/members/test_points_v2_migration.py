"""041（ポイントの表と DB 関数）の SQL の文を、PostgreSQL を使わずに確かめる。

実際に流しての確認は test_points_v2_postgres.py（Docker の検証用コンテナがあるときだけ動く）で行う。
ここでは、ふだんのテストでも次のことが崩れていないかを見る:
    - BEGIN / COMMIT で囲み、最後が NOTIFY pgrst であること（再実行できる書き方）
    - 書き込む関数は SECURITY DEFINER・search_path 空で、内部関数は service_role にも実行権限を与えないこと
    - ポイントの表は service_role に SELECT だけを与えること
    - ロック順（checkout_attempts → point_settings → members → point_accounts → products → orders）が関数の中で守られていること
    - 台帳の operation_key の形
"""
import re
from pathlib import Path

# 変数の内容: SQL: 041 の文。
SQL = (Path(__file__).resolve().parents[2] / 'migrations' / '041_points.sql').read_text(encoding='utf-8')
# 変数の内容: DEFINER_FUNCTIONS: SECURITY DEFINER・search_path 空で作る関数の名前。
DEFINER_FUNCTIONS = (
    'point_ledger_append', 'point_expire_if_due', 'point_release_hold', 'attempt_reserve_v2', 'attempt_release_stock',
    'attempt_advance', 'attempt_seal_recovery', 'attempt_save_order', 'order_cancel', 'point_admin_adjust',
    'point_set_rate', 'point_set_enabled', 'attempt_settle_charged_points', 'member_withdraw',
)
# 変数の内容: INTERNAL_FUNCTIONS: だれにも実行権限を与えない関数（引数の型つき）。
INTERNAL_FUNCTIONS = (
    'public.point_ledger_append(uuid, text, text, bigint, text, uuid)',
    'public.point_expire_if_due(uuid, timestamptz)',
    'public.point_release_hold(uuid, integer, uuid, integer)',
    'public.attempt_settle_charged_points(uuid, integer)',
)


def _body(name: str) -> str:
    """SQL から CREATE OR REPLACE FUNCTION public.<name>( ... $$; の範囲を取り出す。"""
    # 1. 関数の定義の開始から、本体の終わり（行頭の $$;）までを返す
    match = re.search(r'CREATE OR REPLACE FUNCTION public\.' + re.escape(name) + r'\(.*?^\$\$;', SQL, re.S | re.M)
    assert match, name
    return match.group(0)


def _code(text: str) -> str:
    """コメント（-- から行末まで）を除いた文を返す（ロック順の検査でコメントの語に引っかからないようにする）。"""
    return '\n'.join(line.split('--', 1)[0] for line in text.splitlines())


def test_トランザクションと再実行できる書き方():
    """BEGIN / COMMIT で囲み、コメントでない最後の文が NOTIFY pgrst。表は IF NOT EXISTS、関数は CREATE OR REPLACE。"""
    assert re.search(r'^BEGIN;', SQL, re.M) and re.search(r'^COMMIT;', SQL, re.M)
    code_lines = [l for l in SQL.splitlines() if l.strip() and not l.strip().startswith('--')]
    assert code_lines[-1].startswith('NOTIFY pgrst') and code_lines[-2] == 'COMMIT;'
    assert 'CREATE TABLE public' not in SQL.replace('CREATE TABLE IF NOT EXISTS public', '')
    assert 'CREATE FUNCTION' not in SQL.replace('CREATE OR REPLACE FUNCTION', '')
    # 039 の撤去と、流す前の確認の SELECT（合計の式）
    assert 'DROP FUNCTION IF EXISTS public.point_confirm_pending(uuid);' in SQL
    assert 'DROP TABLE IF EXISTS public.point_pending_grants;' in SQL
    assert 'SELECT count(*) FROM public.orders WHERE total <> subtotal + shipping_fee;' in SQL
    # 合計の式の CHECK は、合わない注文があれば止め、無ければ確かめた状態で付ける（NOT VALID では付けない）
    assert 'CHECK (total = subtotal - points_used + shipping_fee AND points_used <= subtotal);' in SQL
    assert ') NOT VALID' not in SQL
    # 流し直しの確認の SELECT（points_used 列があるとき）も載せる
    assert ('SELECT count(*) FROM public.orders WHERE total <> subtotal - points_used + shipping_fee '
            'OR points_used > subtotal;') in SQL
    # 041 の中の合計の確認は CHECK と同じ式で見る（ポイントを使った注文があっても流し直しで止まらない）
    marker = 'WHERE total <> subtotal - points_used + shipping_fee OR points_used > subtotal) THEN'
    assert 'IF EXISTS (SELECT 1 FROM public.orders WHERE total <> subtotal + shipping_fee) THEN' not in SQL
    block = SQL[SQL.index(marker):]
    assert block.index('RAISE EXCEPTION') < block.index('ADD CONSTRAINT orders_total_points_check')
    # 確認は orders.points_used 列を足したあとに置く（初回でも列があり、既定値 0 なので従来の式と同じになる）
    assert SQL.index('ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS points_used') < SQL.index(marker)
    # 管理者の調整の上限は abs を使わずに比べる（-2147483648 で桁あふれしない）
    assert 'p_delta < -100000 OR p_delta > 100000' in SQL and 'abs(p_delta)' not in SQL


def test_書き込む関数はSECURITY_DEFINERでsearch_pathが空():
    """DB を書き換える関数は SECURITY DEFINER・SET search_path = '' で、本体の表名はスキーマ付き。"""
    for name in DEFINER_FUNCTIONS:
        body = _body(name)
        assert 'SECURITY DEFINER' in body, name
        assert "SET search_path = ''" in body, name
        code = _code(body.split('AS $$', 1)[1])
        for table in ('checkout_attempts', 'point_accounts', 'point_ledger', 'point_settings', 'members', 'products', 'orders'):
            for m in re.finditer(r'\b(FROM|UPDATE|INTO|JOIN)\s+(\w+\.)?' + table + r'\b', code):
                assert m.group(2) == 'public.', (name, m.group(0))


def test_内部関数はだれも実行できず公開の関数はservice_roleだけ():
    """内部関数は service_role からも取り上げ、GRANT しない。表は service_role に SELECT だけ。"""
    for fn in INTERNAL_FUNCTIONS:
        assert f'REVOKE ALL ON FUNCTION {fn} FROM PUBLIC, anon, authenticated, service_role;' in SQL, fn
        assert f'GRANT EXECUTE ON FUNCTION {fn}' not in SQL, fn
    for fn in ('public.attempt_reserve_v2(uuid, integer, integer)', 'public.order_cancel(uuid)',
               'public.point_admin_adjust(uuid, integer, text, uuid, uuid)', 'public.attempt_save_order(uuid, integer, jsonb, jsonb)'):
        assert f'GRANT EXECUTE ON FUNCTION {fn} TO service_role;' in SQL, fn
    tables = 'public.point_accounts, public.point_ledger, public.point_settings, public.point_rate_history'
    assert f'REVOKE ALL ON {tables}\n    FROM PUBLIC, anon, authenticated, service_role;' in SQL
    assert f'GRANT SELECT ON {tables} TO service_role;' in SQL
    assert 'CREATE POLICY' not in SQL


def _lock_positions(body: str) -> list[str]:
    """関数の本体から、ロックを取る（または行を書く）表の順を取り出す。"""
    # 1. FOR UPDATE / FOR SHARE を伴う SELECT・PERFORM の表と、UPDATE の表を、出てくる順に集める
    code = _code(body.split('AS $$', 1)[1])
    found = []
    for m in re.finditer(r'(?:FROM\s+public\.(\w+)[^;]*?FOR (?:UPDATE|SHARE))|(?:UPDATE\s+public\.(\w+))', code, re.S):
        found.append(m.group(1) or m.group(2))
    return found


# 変数の内容: LOCK_ORDER: 決めたロック順（左ほど先に取る）。
LOCK_ORDER = ['checkout_attempts', 'point_settings', 'members', 'point_accounts', 'products', 'orders']


def test_ロック順を守る():
    """確保・キャンセル・調整で、表を初めてロックする順が決めた順（LOCK_ORDER）に沿っていること。"""
    for name in ('attempt_reserve_v2', 'attempt_save_order', 'order_cancel', 'point_admin_adjust', 'point_release_hold',
                 'member_withdraw'):
        seen = []
        for table in _lock_positions(_body(name)):
            if table in LOCK_ORDER and table not in seen:
                seen.append(table)
        assert seen == sorted(seen, key=LOCK_ORDER.index), (name, seen)
    # 返却ではポイント（point_release_hold）を在庫（attempt_restore_stock_items）より先に戻す
    for name in ('attempt_release_stock', 'attempt_advance', 'attempt_save_order'):
        body = _body(name)
        assert body.index('public.point_release_hold(') < body.rindex('public.attempt_restore_stock_items('), name


def test_台帳のキーの形():
    """operation_key は hold・release・grant・revoke・refund・adjust の決めた形で作ること。"""
    assert "'hold:' || p_checkout_id::text || ':' || p_attempt_no::text" in SQL
    assert "'release:' || p_checkout_id::text || ':' || p_attempt_no::text" in SQL
    assert "'grant:' || p_checkout_id::text" in SQL
    assert "'revoke:' || o.checkout_id::text" in SQL
    assert "'refund:' || o.checkout_id::text" in SQL
    assert "'adjust:' || p_operation_id::text" in SQL
    # 台帳に order_id を持たない
    ledger = re.search(r'CREATE TABLE IF NOT EXISTS public\.point_ledger \((.*?)\n\);', SQL, re.S).group(1)
    assert 'order_id' not in ledger
