-- 033: 受け取り方法・イベント引換番号・着払い送料通知を保存する。
-- 本番デプロイ前に Supabase SQL Editor で実行する。再実行しても既存値は保持する。
BEGIN;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_method text NOT NULL DEFAULT 'standard';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS event_id uuid;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS event_name text;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS pickup_code text;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cod_shipping_fee integer;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cod_shipping_notified_at timestamptz;
-- sending は送信結果が不明な場合にも維持し、重複送信を避ける。
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cod_notification_state text;

-- 支払い済み注文の復旧でも、決済前に確定した受け取り情報を同じ取引で保存する。
CREATE OR REPLACE FUNCTION attempt_save_order(p_checkout_id uuid, p_attempt_no integer, p_order jsonb, p_items jsonb)
RETURNS TABLE (saved_order_id uuid, created boolean)
LANGUAGE plpgsql
AS $$
DECLARE
    -- 対象の試行の行
    a checkout_attempts%ROWTYPE;
    -- 保存した（または既にあった）注文の ID
    v_order_id uuid;
    -- 今回の呼び出しで新しく保存したか
    v_created boolean := false;
BEGIN
    -- 1. 試行の行を FOR UPDATE で読む（同じ購入の保存・返却・次の試行への遷移を直列にする）
    SELECT * INTO a FROM checkout_attempts WHERE checkout_id = p_checkout_id FOR UPDATE;
    IF NOT FOUND OR a.attempt_no IS DISTINCT FROM p_attempt_no THEN
        RAISE EXCEPTION 'attempt not found or attempt_no mismatch' USING ERRCODE = 'P0001';
    END IF;
    -- 2. すでにこの購入の注文があるかを見る
    SELECT id INTO v_order_id FROM orders WHERE checkout_id = p_checkout_id;
    IF v_order_id IS NULL THEN
        -- 3. 注文が無い。在庫がこの試行で確保中（reserved）のときだけ新規に保存する
        IF a.stock_state <> 'reserved' THEN
            RETURN QUERY SELECT NULL::uuid, false;
            RETURN;
        END IF;
        INSERT INTO orders (
            customer_name, customer_email, customer_phone, postal_code, prefecture, city,
            address_line1, address_line2, note, subtotal, shipping_fee, total, status, square_payment_id, checkout_id,
            delivery_method, event_id, event_name, pickup_code
        ) VALUES (
            p_order->>'customer_name', p_order->>'customer_email', p_order->>'customer_phone', p_order->>'postal_code',
            p_order->>'prefecture', p_order->>'city', p_order->>'address_line1', p_order->>'address_line2',
            p_order->>'note', (p_order->>'subtotal')::integer, (p_order->>'shipping_fee')::integer,
            (p_order->>'total')::integer, 'paid', p_order->>'square_payment_id', p_checkout_id,
            COALESCE(p_order->>'delivery_method', 'standard'), NULLIF(p_order->>'event_id', '')::uuid,
            p_order->>'event_name', p_order->>'pickup_code'
        )
        ON CONFLICT (checkout_id) WHERE checkout_id IS NOT NULL DO NOTHING
        RETURNING id INTO v_order_id;
        IF v_order_id IS NOT NULL THEN
            v_created := true;
            -- 4. 明細を挿入する（商品が消えていても保存できるよう、商品が無ければ product_id は NULL にする）
            INSERT INTO order_items (order_id, product_id, product_name, price, quantity)
            SELECT v_order_id,
                   (SELECT pr.id FROM products pr WHERE pr.id = (e->>'product_id')::uuid),
                   e->>'product_name', (e->>'price')::integer, (e->>'quantity')::integer
            FROM jsonb_array_elements(p_items) AS e;
            -- 5. 在庫を注文に確定する
            UPDATE checkout_attempts SET stock_state = 'sold' WHERE checkout_id = p_checkout_id;
        ELSE
            SELECT id INTO v_order_id FROM orders WHERE checkout_id = p_checkout_id;
        END IF;
    END IF;
    IF NOT v_created THEN
        -- 6. 既存の注文を採用する場合。明細が無ければ、何も変えずに返す（呼び出し側が明細欠落として扱う）
        IF NOT EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = v_order_id) THEN
            RETURN QUERY SELECT v_order_id, false;
            RETURN;
        END IF;
        -- 7. 今回は保存しなかったのに、この試行の在庫が確保中のままなら、ここで戻して released にする（snapshot を消す前に）
        IF a.stock_state = 'reserved' AND a.snapshot IS NOT NULL THEN
            PERFORM attempt_restore_stock_items(a.snapshot->'items');
            UPDATE checkout_attempts SET stock_state = 'released' WHERE checkout_id = p_checkout_id;
        END IF;
    END IF;
    -- 8. 完了にし、注文 ID を記録し、個人情報を含む snapshot を消す
    UPDATE checkout_attempts
    SET status = 'completed', order_id = v_order_id, snapshot = NULL, updated_at = now()
    WHERE checkout_id = p_checkout_id;
    RETURN QUERY SELECT v_order_id, v_created;
END;
$$;
REVOKE EXECUTE ON FUNCTION attempt_save_order(uuid, integer, jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION attempt_save_order(uuid, integer, jsonb, jsonb) TO service_role;
COMMIT;
NOTIFY pgrst, 'reload schema';
