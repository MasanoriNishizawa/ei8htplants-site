-- 040: 管理者が確認した配達日・イベント引渡日を訂正履歴付きで記録する。
-- これは管理者の申告であり、返金や配達の外部確認ではない。ポイント処理には接続しない。
BEGIN;
CREATE TABLE IF NOT EXISTS public.order_fulfillment_date_history (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    order_id uuid NOT NULL REFERENCES public.orders(id),
    revision integer NOT NULL CHECK (revision > 0),
    fulfillment_date date NOT NULL,
    operation_id uuid NOT NULL UNIQUE,
    recorded_by uuid NOT NULL,
    reason text CHECK (reason IS NULL OR length(reason) <= 500),
    recorded_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (order_id, revision)
);
ALTER TABLE public.order_fulfillment_date_history ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.order_fulfillment_date_history FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.order_fulfillment_date_history TO service_role;

-- 注文をロックし、取消・並行更新・再送を同じトランザクションで判定する。
CREATE OR REPLACE FUNCTION public.record_order_fulfillment_date(
    p_order_id uuid, p_date date, p_expected_revision integer, p_operation_id uuid, p_actor_id uuid, p_reason text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    o public.orders%ROWTYPE;
    v_existing public.order_fulfillment_date_history%ROWTYPE;
    v_revision integer;
BEGIN
    IF p_order_id IS NULL OR p_date IS NULL OR p_expected_revision IS NULL OR p_expected_revision < 0
       OR p_expected_revision >= 2147483647 OR p_operation_id IS NULL OR p_actor_id IS NULL
       OR (p_reason IS NOT NULL AND length(p_reason) > 500)
       OR p_date > (now() AT TIME ZONE 'Asia/Tokyo')::date THEN
        RAISE EXCEPTION 'invalid fulfillment date input' USING ERRCODE='22023';
    END IF;
    SELECT * INTO o FROM public.orders WHERE id = p_order_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'order not found' USING ERRCODE='P0002'; END IF;
    SELECT * INTO v_existing FROM public.order_fulfillment_date_history WHERE operation_id = p_operation_id;
    IF FOUND THEN
        IF v_existing.order_id IS DISTINCT FROM p_order_id OR v_existing.fulfillment_date IS DISTINCT FROM p_date
           OR v_existing.recorded_by IS DISTINCT FROM p_actor_id OR v_existing.reason IS DISTINCT FROM p_reason
           OR v_existing.revision <> p_expected_revision + 1 THEN
            RAISE EXCEPTION 'operation id conflict' USING ERRCODE='23505';
        END IF;
        RETURN jsonb_build_object('date', v_existing.fulfillment_date, 'revision', v_existing.revision,
                                  'recorded_at', v_existing.recorded_at, 'recorded_by', v_existing.recorded_by, 'reason', v_existing.reason);
    END IF;
    -- cancelled を含む配達完了以外は拒否。返金の有無はこの状態からは判定できない。
    IF o.status IS DISTINCT FROM 'delivered' OR o.delivery_method IS NULL
       OR o.delivery_method NOT IN ('standard', 'combined', 'event') THEN
        RAISE EXCEPTION 'order status or delivery method incompatible' USING ERRCODE='P0001';
    END IF;
    SELECT COALESCE(max(revision), 0) INTO v_revision FROM public.order_fulfillment_date_history WHERE order_id = p_order_id;
    IF v_revision <> p_expected_revision THEN
        RAISE EXCEPTION 'fulfillment date revision conflict' USING ERRCODE='40001';
    END IF;
    INSERT INTO public.order_fulfillment_date_history(order_id, revision, fulfillment_date, operation_id, recorded_by, reason)
    VALUES (p_order_id, v_revision + 1, p_date, p_operation_id, p_actor_id, p_reason) RETURNING * INTO v_existing;
    RETURN jsonb_build_object('date', v_existing.fulfillment_date, 'revision', v_existing.revision,
                              'recorded_at', v_existing.recorded_at, 'recorded_by', v_existing.recorded_by, 'reason', v_existing.reason);
END;
$$;
REVOKE ALL ON FUNCTION public.record_order_fulfillment_date(uuid, date, integer, uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_order_fulfillment_date(uuid, date, integer, uuid, uuid, text) TO service_role;
COMMIT;
NOTIFY pgrst, 'reload schema';
