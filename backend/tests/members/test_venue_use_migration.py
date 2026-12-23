"""043（会場での QR 会員証によるポイントの使用と付与の同時の確定）の SQL の文を、PostgreSQL を使わずに確かめる。

実際に流しての確認は test_venue_use_postgres.py（Docker の検証用コンテナがあるときだけ動く）で行う。
ここでは、ふだんのテストでも次のことが崩れていないかを見る:
    - BEGIN / COMMIT で囲み、BEGIN の直後に SET LOCAL lock_timeout、最後が NOTIFY pgrst であること
    - 先頭のコメントに流し直しの順（038 → 041 → 042 → 043）が書いてあること
    - 台帳の種類・符号・管理者の CHECK に venue_use・venue_use_refund を足すこと
    - 監査の表の used_points と CHECK、トークンの表の use_points と CHECK、トリガーの関数が used_points も守ること
    - 新しい関数は REVOKE ALL FROM PUBLIC, anon, authenticated のあと service_role にだけ GRANT。定数とトリガーはだれにも付けない
    - 確定の関数のロック順と、断りの確認がすべてトークンの削除より前にあること。削除のあとの食い違いは RAISE
    - 取り消しは「戻し → 取り消し → 失効」の順で、台帳のキーの食い違いは RAISE
    - 042 のファイルを変えていないこと。member_withdraw は 042 の版と同じ中身で作り直し、service_role にだけ付けること
"""
import re
from pathlib import Path

# 変数の内容: MIGRATIONS: マイグレーションのフォルダ、SQL: 043 の文。
MIGRATIONS = Path(__file__).resolve().parents[2] / 'migrations'
SQL = (MIGRATIONS / '043_venue_use.sql').read_text(encoding='utf-8')


def _body(name: str) -> str:
    """SQL から CREATE OR REPLACE FUNCTION public.<name>( ... $$; の範囲を取り出す。"""
    # 1. 関数の定義の開始から、本体の終わり（行頭の $$;）までを返す
    match = re.search(r'CREATE OR REPLACE FUNCTION public\.' + re.escape(name) + r'\(.*?^\$\$;', SQL, re.S | re.M)
    assert match, name
    return match.group(0)


def _code(text: str) -> str:
    """コメント（-- から行末まで）を除いた文を返す。"""
    return '\n'.join(line.split('--', 1)[0] for line in text.splitlines())


def _assert_order(body: str, order: list[str]) -> None:
    """body の中に order の文字列がすべてあり、この順に並んでいることを確かめる。"""
    positions = [body.find(s) for s in order]
    assert all(p >= 0 for p in positions), list(zip(order, positions))
    assert positions == sorted(positions), list(zip(order, positions))


def test_トランザクションと鍵の待ち時間と流し直しの順():
    """BEGIN の次が SET LOCAL lock_timeout = '5s'、コメントでない最後の文が NOTIFY pgrst。038 → 041 → 042 → 043 の順を書く。"""
    code_lines = [l.strip() for l in _code(SQL).splitlines() if l.strip()]
    i_begin = code_lines.index('BEGIN;')
    assert code_lines[i_begin + 1] == "SET LOCAL lock_timeout = '5s';"
    assert code_lines[-1].startswith('NOTIFY pgrst') and code_lines[-2] == 'COMMIT;'
    assert re.search(r'^\s*SET\s+lock_timeout', _code(SQL), re.M) is None
    header = SQL[:SQL.index('BEGIN;')]
    assert '038 → 041 → 042 → 043' in header and '041・042 を流し直したら' in header
    assert '流す前の確認' in SQL and '流したあとの確認' in SQL
    # 再実行できる書き方（表は作らない・関数は CREATE OR REPLACE・列は IF NOT EXISTS・制約は DROP してから）
    assert 'CREATE TABLE' not in _code(SQL)
    assert 'CREATE FUNCTION' not in SQL.replace('CREATE OR REPLACE FUNCTION', '')
    assert 'NOT VALID' not in _code(SQL)
    for con in ('point_ledger_kind_check', 'point_ledger_delta_sign_check', 'point_ledger_venue_actor_check',
                'venue_point_grants_points_check', 'venue_point_grants_used_points_check', 'member_card_tokens_use_points_check'):
        assert f'DROP CONSTRAINT IF EXISTS {con};' in SQL, con


def test_台帳の種類と符号と管理者の制約():
    """venue_use（負）・venue_use_refund（正）を足し、会場の 4 種類は actor_id 必須。"""
    code = _code(SQL)
    assert "'venue_grant', 'venue_revoke', 'venue_use', 'venue_use_refund'));" in code
    assert "(kind IN ('grant', 'release', 'refund', 'venue_grant', 'venue_use_refund') AND delta > 0)" in code
    assert "(kind IN ('hold', 'revoke', 'expire', 'venue_revoke', 'venue_use') AND delta < 0)" in code
    assert "CHECK (kind NOT IN ('venue_grant', 'venue_revoke', 'venue_use', 'venue_use_refund') OR actor_id IS NOT NULL)" in code


def test_監査の表とトークンの表の列とCHECKとトリガー():
    """used_points・use_points の列と CHECK。ポイントの CHECK は (金額 − 使用) の式。トリガーは used_points を変えさせない。"""
    code = _code(SQL)
    assert 'ALTER TABLE public.venue_point_grants ADD COLUMN IF NOT EXISTS used_points integer NOT NULL DEFAULT 0;' in code
    assert 'CHECK (used_points >= 0 AND used_points % 100 = 0 AND used_points <= amount_yen)' in code
    assert ('CHECK (points >= 0 AND points = ((amount_yen - used_points)::bigint * rate_bp / 10000) '
            'AND (points > 0 OR used_points > 0))') in code
    assert 'ALTER TABLE public.member_card_tokens ADD COLUMN IF NOT EXISTS use_points integer NOT NULL DEFAULT 0;' in code
    assert 'CHECK (use_points >= 0 AND use_points % 100 = 0)' in code
    guard = _code(_body('venue_point_grants_guard'))
    assert 'NEW.used_points' in guard and 'OLD.used_points' in guard


def test_関数の権限とsecurity_definer():
    """公開の関数は SECURITY DEFINER・search_path 空・REVOKE ALL のあと service_role にだけ GRANT。定数とトリガーはだれにも付けない。"""
    code = _code(SQL)
    exposed = ('member_issue_card_token_v2(uuid, text, integer, integer)', 'point_venue_resolve(text)',
               'point_venue_settle(text, integer, integer, integer, uuid, uuid, uuid)',
               'point_venue_grant(text, integer, integer, uuid, uuid, uuid)', 'point_venue_revoke(uuid, text, uuid)',
               'member_withdraw(uuid)')
    for sig in exposed:
        revoke = f'REVOKE ALL ON FUNCTION public.{sig} FROM PUBLIC, anon, authenticated;'
        grant = f'GRANT EXECUTE ON FUNCTION public.{sig} TO service_role;'
        assert revoke in code and grant in code, sig
        assert code.index(revoke) < code.index(grant), sig
        name = sig.split('(')[0]
        body = _body(name)
        assert 'SECURITY DEFINER' in body and "SET search_path = ''" in body, name
    for sig in ('venue_point_grants_guard()', 'venue_use_config()'):
        assert f'REVOKE ALL ON FUNCTION public.{sig} FROM PUBLIC, anon, authenticated, service_role;' in code, sig
        assert f'GRANT EXECUTE ON FUNCTION public.{sig}' not in code, sig
    assert re.search(r'GRANT EXECUTE ON FUNCTION public\.(point_ledger_append|point_expire_if_due)', code) is None
    # 流したあとの確認の SELECT に新しい関数が入っている
    after = SQL[SQL.index('流したあとの確認'):]
    for name in ('member_issue_card_token_v2', 'point_venue_settle', 'venue_use_config'):
        assert name in after, name


def test_確定のロック順と断りの位置():
    """勧告ロック → 冪等（used_points も比べる）→ 設定 → トークンを読む → 会員 → 断りの確認 → 口座 FOR UPDATE → 失効 →
    残高 → トークンを消す → venue_use → 期限の延長 → venue_grant → 監査の表、の順。"""
    body = _code(_body('point_venue_settle'))
    _assert_order(body, [
        "'invalid_input'", "'over_limit'", "'use_exceeds_amount'",
        "pg_advisory_xact_lock(hashtextextended('venue_point_op:'",
        "pg_advisory_xact_lock(hashtextextended('venue_point_actor:'",
        'FROM public.venue_point_grants g WHERE g.operation_id = p_operation_id',
        'v_existing.used_points = p_used_points',
        "'operation_conflict'",
        "'event_not_found'",
        'FROM public.point_settings s WHERE s.id = 1 FOR SHARE',
        'SELECT t.user_id, t.use_points INTO v_member_id, v_token_use FROM public.member_card_tokens t',
        'm.withdrawn_at IS NULL FOR SHARE',
        "'self_grant'", "'target_admin'", "'daily_limit'", "'zero_points'", "'rate_changed'", "'use_points_mismatch'",
        'FROM public.point_accounts pa WHERE pa.member_id = v_member_id FOR UPDATE',
        'public.point_expire_if_due(v_member_id, v_purchase_at)',
        "'insufficient_balance'",
        'DELETE FROM public.member_card_tokens t',
        "'venue_use:' || p_operation_id::text, 'venue_use'",
        "GREATEST(COALESCE(expires_at, v_purchase_at + interval '1 year'), v_purchase_at + interval '1 year')",
        "'venue:' || p_operation_id::text, 'venue_grant'",
        'INSERT INTO public.venue_point_grants',
    ])
    # トークンを消したあとは、断りの RETURN をしない（食い違いは RAISE）
    after_delete = body.split("RETURN jsonb_build_object('ok', false, 'reason', 'token_used');", 1)[1]
    assert "jsonb_build_object('ok', false" not in after_delete
    assert after_delete.count('RAISE EXCEPTION') >= 2
    # 削除はトークンの使う量も条件にする
    assert 't.use_points = p_used_points' in body
    # 率 0 で使用ありは確定してよい（zero_points は使用 0 のときだけ）
    assert 'IF v_points <= 0 AND p_used_points = 0 THEN' in body


def test_旧関数のpoint_venue_grantは使用0の確定に任せる():
    """point_venue_grant（042 の引数）の中身は point_venue_settle(..., 0, ...) の呼び出しだけ。"""
    body = _code(_body('point_venue_grant'))
    assert ('public.point_venue_settle(p_token_hash, p_amount_yen, 0, p_expected_points, p_event_id, p_operation_id, '
            'p_actor_id)') in body
    assert 'DELETE' not in body and 'INSERT' not in body


def test_取り消しは戻してから取り消して失効させる():
    """使用の戻し（venue_use_refund）→ 付与の取り消し（venue_revoke）→ 失効 → 取り消しの記録。キーの食い違いは RAISE。"""
    body = _code(_body('point_venue_revoke'))
    _assert_order(body, [
        'SELECT * INTO g FROM public.venue_point_grants WHERE id = p_grant_id;',
        'm.withdrawn_at IS NULL FOR SHARE',
        'FROM public.point_accounts pa WHERE pa.member_id = v_member_id FOR UPDATE',
        'SELECT * INTO g FROM public.venue_point_grants WHERE id = p_grant_id FOR UPDATE',
        "'venue_use_refund:' || p_grant_id::text, 'venue_use_refund'",
        "'venue_revoke:' || p_grant_id::text, 'venue_revoke'",
        'public.point_expire_if_due(v_member_id, now())',
        "set_config('app.venue_grant_revoke', 'on', true)",
    ])
    assert body.count("'points_refunded'") == 3
    refund_part = body.split("'venue_use_refund:'", 1)[1].split("'venue_revoke:'", 1)[0]
    assert 'RAISE EXCEPTION' in refund_part
    assert 'RAISE EXCEPTION' in body.split("'venue_revoke:'", 1)[1].split('point_expire_if_due', 1)[0]


def test_発行の関数は使用つきの古いトークンを消し有効時間を丸める():
    """member_issue_card_token_v2 は会員 FOR SHARE のあと、使う量の形・スイッチ・残高を確かめ、使用つきの古いトークンを消す。"""
    body = _code(_body('member_issue_card_token_v2'))
    _assert_order(body, [
        'm.withdrawn_at IS NULL FOR SHARE',
        "'invalid_use_points'",
        "'points_disabled'",
        "'insufficient_balance'",
        'DELETE FROM public.member_card_tokens WHERE user_id = p_user_id AND (expires_at < now() OR use_points > 0);',
        'INSERT INTO public.member_card_tokens (token_hash, user_id, expires_at, use_points)',
    ])
    assert 'cfg.use_token_ttl_seconds' in body
    assert 'SELECT 100, 120, 600;' in _code(_body('venue_use_config'))


def test_確認の関数は使う量を返す():
    """point_venue_resolve の応答に use_points、recent に used_points が入る。"""
    body = _code(_body('point_venue_resolve'))
    assert "'use_points', COALESCE(v_use, 0)" in body and "'used_points', g.used_points" in body


def test_member_withdrawは042の版と同じ中身で作り直し042のファイルは変えていない():
    """043 の member_withdraw は 042 の版と一字一句同じ本体（会場の記録の member_id を NULL にする）。
    041 のあとに 043 だけを流せば戻ることを先頭のコメントに書く。042 のファイルには使用の種類が無い（本番で流し済みなので書き換えない）。"""
    import re as _re
    sql_042 = (MIGRATIONS / '042_venue_points.sql').read_text(encoding='utf-8')
    body_042 = _re.search(r'CREATE OR REPLACE FUNCTION public\.member_withdraw\(.*?^\$\$;', sql_042, _re.S | _re.M).group(0)
    assert _body('member_withdraw') == body_042
    body = _code(_body('member_withdraw'))
    _assert_order(body, [
        'DELETE FROM public.point_ledger WHERE member_id = p_user_id;',
        "set_config('app.venue_grant_withdraw', 'on', true)",
        'UPDATE public.venue_point_grants SET member_id = NULL WHERE member_id = p_user_id;',
        "RETURN 'already_withdrawn';",
    ])
    header = SQL[:SQL.index('BEGIN;')]
    assert '043 だけを流し直す' in header
    after = SQL[SQL.index('流したあとの確認'):]
    assert "position('venue_point_grants' IN pg_get_functiondef('public.member_withdraw(uuid)'::regprocedure))" in after
    assert 'venue_use' not in sql_042 and 'used_points' not in sql_042
