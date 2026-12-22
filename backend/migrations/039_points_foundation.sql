-- 039: ポイントの読み取り専用の基盤。注文・付与・利用はまだ有効にしない。
-- 本番への適用前に設計・テストを完了する。038 が前提。
BEGIN;
CREATE TABLE IF NOT EXISTS public.point_accounts (
    member_id uuid PRIMARY KEY REFERENCES public.members(user_id),
    -- API の数値を JavaScript で正確に扱える最大値までに制限する。
    balance bigint NOT NULL DEFAULT 0 CHECK (balance >= 0 AND balance <= 9007199254740991),
    -- 返金に伴う未相殺分。表示時は balance から引く。まだ書き込みは有効化しない。
    debt bigint NOT NULL DEFAULT 0 CHECK (debt >= 0 AND debt <= 9007199254740991),
    expires_at timestamptz,
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (balance = 0 OR expires_at IS NOT NULL)
);
-- ポイントの履歴。操作キーは将来の処理で重複を防ぐために使う。
-- 確定関数はあるが機能には未接続で、実行権限も与えず、残高変更・利用を提供しない。
CREATE TABLE IF NOT EXISTS public.point_ledger (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    member_id uuid NOT NULL REFERENCES public.members(user_id),
    operation_key text NOT NULL UNIQUE,
    delta bigint NOT NULL CHECK (delta <> 0),
    kind text NOT NULL,
    -- 今回の付与で相殺した債務。残高増加分は delta - debt_offset。
    debt_offset bigint NOT NULL DEFAULT 0 CHECK (debt_offset >= 0 AND debt_offset <= 9007199254740991),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS point_ledger_member_created_idx ON public.point_ledger(member_id, created_at DESC, id DESC);
-- 配達または会場での引渡し完了から所定の日数が経つまで利用できない付与予定。
-- 返金確認中は held_for_review を true にし、確定しない。
CREATE TABLE IF NOT EXISTS public.point_pending_grants (
    order_id uuid PRIMARY KEY REFERENCES public.orders(id),
    member_id uuid NOT NULL REFERENCES public.members(user_id),
    amount bigint NOT NULL CHECK (amount > 0 AND amount <= 9007199254740991),
    completed_on date NOT NULL,
    available_on date GENERATED ALWAYS AS (completed_on + 9) STORED,
    held_for_review boolean NOT NULL DEFAULT false,
    -- 起算日の定義が確定後、信頼できる購入情報から接続側が記録する期限。
    -- 不明なら NULL のままとし、確定関数は拒否する。
    verified_expires_at timestamptz,
    confirmed_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS point_pending_grants_member_idx ON public.point_pending_grants(member_id);
ALTER TABLE public.point_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.point_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.point_pending_grants ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.point_accounts, public.point_ledger, public.point_pending_grants FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.point_accounts, public.point_ledger, public.point_pending_grants TO service_role;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.point_accounts, public.point_ledger, public.point_pending_grants FROM service_role;

-- 非公開の確定基盤。注文・返金との安全な接続設計と検証が完了するまで実行禁止。
-- 接続側による購入期限の検証・保留登録は未実装。
-- true は今回確定、false は確定済みの再送。拒否時は例外で変更を巻き戻す。
CREATE OR REPLACE FUNCTION public.point_confirm_pending(p_order_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    v_pending public.point_pending_grants%ROWTYPE;
    v_account public.point_accounts%ROWTYPE;
    v_order public.orders%ROWTYPE;
    v_offset bigint;
    v_credit bigint;
BEGIN
    -- 1. 会員→口座→注文→保留の順でロックし、最初に仮取得した会員 ID を再検証する。
    SELECT * INTO v_pending FROM public.point_pending_grants WHERE order_id = p_order_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'pending grant not found'; END IF;
    PERFORM 1 FROM public.members WHERE user_id = v_pending.member_id AND withdrawn_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'member unavailable'; END IF;
    INSERT INTO public.point_accounts(member_id) VALUES (v_pending.member_id) ON CONFLICT (member_id) DO NOTHING;
    SELECT * INTO v_account FROM public.point_accounts WHERE member_id = v_pending.member_id FOR UPDATE;
    SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
    IF NOT FOUND OR v_order.member_id IS DISTINCT FROM v_account.member_id THEN
        RAISE EXCEPTION 'order member unavailable';
    END IF;
    SELECT * INTO v_pending FROM public.point_pending_grants WHERE order_id = p_order_id FOR UPDATE;
    IF NOT FOUND OR v_pending.member_id IS DISTINCT FROM v_account.member_id THEN
        RAISE EXCEPTION 'pending grant changed';
    END IF;
    -- 2. 同一注文の確定済み再送は変更しない。
    IF v_pending.confirmed_at IS NOT NULL THEN RETURN false; END IF;
    -- 状態の一致だけでは配達・引渡しの証拠にならない。根拠の検証は接続設計で別途必要。
    IF v_order.status IS DISTINCT FROM 'delivered' OR v_order.delivery_method IS NULL
       OR v_order.delivery_method NOT IN ('standard', 'combined', 'event') THEN
        RAISE EXCEPTION 'order delivery status unavailable';
    END IF;
    IF v_pending.held_for_review THEN RAISE EXCEPTION 'refund review pending'; END IF;
    IF (now() AT TIME ZONE 'Asia/Tokyo')::date < v_pending.available_on THEN
        RAISE EXCEPTION 'grant not yet available';
    END IF;
    IF v_pending.verified_expires_at IS NULL OR v_pending.verified_expires_at <= now() THEN
        RAISE EXCEPTION 'verified purchase expiry unavailable';
    END IF;
    -- 失効処理は未接続。期限切れ残高を新しい購入で復活させない。
    IF v_account.balance > 0 AND v_account.expires_at <= now() THEN
        RAISE EXCEPTION 'expired balance requires reconciliation';
    END IF;
    -- 3. 債務を先に相殺し、残りを口座に加える。上限超過では全体を巻き戻す。
    v_offset := LEAST(v_account.debt, v_pending.amount);
    v_credit := v_pending.amount - v_offset;
    IF v_credit > 9007199254740991 - v_account.balance THEN
        RAISE EXCEPTION 'point balance exceeds safe integer limit';
    END IF;
    INSERT INTO public.point_ledger(member_id, operation_key, delta, kind, debt_offset)
    VALUES (v_pending.member_id, 'grant:' || p_order_id::text, v_pending.amount, 'grant', v_offset);
    UPDATE public.point_accounts SET balance = balance + v_credit, debt = debt - v_offset,
        expires_at = GREATEST(expires_at, v_pending.verified_expires_at), updated_at = now()
    WHERE member_id = v_pending.member_id;
    UPDATE public.point_pending_grants SET confirmed_at = now() WHERE order_id = p_order_id;
    RETURN true;
END;
$$;
-- 再実行時も過去に service_role へ付いた権限を確実に取り消す。
REVOKE ALL ON FUNCTION public.point_confirm_pending(uuid) FROM PUBLIC, anon, authenticated, service_role;
COMMIT;
NOTIFY pgrst, 'reload schema';
