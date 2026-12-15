-- 035: recover が「注文なし」と返した購入 ID を、遅れて届く決済から守る。
-- デプロイ前に Supabase SQL Editor で実行する。再実行可能。
BEGIN;
ALTER TABLE checkout_attempts DROP CONSTRAINT IF EXISTS checkout_attempts_status_check;
ALTER TABLE checkout_attempts ADD CONSTRAINT checkout_attempts_status_check
    CHECK (status IN ('processing', 'uncertain', 'failed', 'charged', 'completed', 'blocked'));

-- 戻り値 true: 封鎖済み。false: 別の処理が先に進んだため読み直しが必要。
-- 新規 POST の INSERT と主キーで競合し、既存行の変更は同じ行ロックで直列化される。
CREATE OR REPLACE FUNCTION attempt_seal_recovery(p_checkout_id uuid, p_attempt_no integer)
RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
    a checkout_attempts%ROWTYPE;
BEGIN
    -- 1. 行が無いと判断した場合だけ封鎖行の挿入を試す。
    IF p_attempt_no IS NULL THEN
        INSERT INTO checkout_attempts (checkout_id, fingerprint, attempt_no, status, stock_state)
        VALUES (p_checkout_id, '-', 1, 'blocked', 'none')
        ON CONFLICT (checkout_id) DO NOTHING;
        IF FOUND THEN RETURN true; END IF;
    END IF;
    -- 2. 先行処理に勝った場合以外は、同一試行の未決済確定状態だけを封鎖する。
    SELECT * INTO a FROM checkout_attempts WHERE checkout_id = p_checkout_id FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
    IF a.status = 'blocked' THEN RETURN true; END IF;
    IF p_attempt_no IS NULL OR a.attempt_no <> p_attempt_no THEN RETURN false; END IF;
    IF (a.status = 'failed' AND a.stock_state IN ('none', 'released'))
       OR (a.status IN ('processing', 'uncertain') AND a.stock_state = 'released') THEN
        UPDATE checkout_attempts SET status = 'blocked', fingerprint = '-', snapshot = NULL, updated_at = now()
        WHERE checkout_id = p_checkout_id;
        RETURN true;
    END IF;
    RETURN false;
END;
$$;
REVOKE EXECUTE ON FUNCTION attempt_seal_recovery(uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION attempt_seal_recovery(uuid, integer) TO service_role;
COMMIT;
NOTIFY pgrst, 'reload schema';
