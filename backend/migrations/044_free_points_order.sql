-- 044: 全額ポイント払い（カードの請求が 0 円の注文）を受け付けられるようにする。
--
-- 変えるもの（どちらも引数・戻り値は 041 と同じ。CREATE OR REPLACE で作り直す）:
--   1. attempt_reserve_v2: 合計 0 円を invalid_points で拒否していた確認を、次をすべて満たすときだけ通すようにする。
--        合計がちょうど 0・送料（snapshot の shipping_fee）が 0・使うポイント = 小計・使うポイントが 1 以上・
--        受け取り方法（snapshot の delivery_method）が 'event' か 'combined'。
--      それ以外（通常発送・送料のある注文・ポイントを使わない 0 円など）は今までどおり invalid_points。
--   2. attempt_save_order: 合計 0 円の新規保存は、試行の status が 'processing'・square_order_id と square_payment_id が
--      どちらも NULL・試行の points_used = 小計（1 以上）・送料 0・合計 0（p_order と snapshot の両方）・受け取り方法が
--      event か combined・p_order に支払い ID なし、のときだけ許す。満たさなければ例外で止める（何も変えない）:
--        'free order attempt not processing'（試行の状態が合わない。recover・5 分後の再送が先に試行を片付けた）
--        'free order amounts invalid'（金額・受け取り方法が全額ポイント払いの条件に合わない）
--      試行は charged にしない（processing → completed。charged で支払い ID が無いと、再送の照会が 502 を返すため）。
--      合計が 1 円以上の注文の動きは 041 と同じ。
--   3. 2 つの関数の実行権限を 041 と同じ形でやり直す（PUBLIC・anon・authenticated から取り上げ、service_role にだけ付ける）。
--
-- 前提: 041 を流し済みであること（無ければ最初で止まる。何も変わらない）。
--   042・043 は attempt_reserve_v2・attempt_save_order を作り直していない（043 は attempt_reserve_v2 のロック順を
--   コメントで参照しているだけ）。そのため、この 2 つの今の版は 041 のもの。044 は 041 の本体に上の変更だけを足したもの。
--
-- 社長の決定:
--   - イベント受け取り（event）・まとめて発送（combined）で送料が 0 円のとき、商品代金の全額をポイントで払える。
--   - カードの請求は「0 円か 100 円以上」。小計が 100 の倍数でないときは、使えるポイントの上限を floor100(小計 - 100) にして
--     端数をカードで払う（全額ポイントにできるのは小計が 100 の倍数のときだけ）。この上限はサーバー（orders.py の
--     _max_points_for）が確かめる。DB は「合計 0 か 1 円以上」と上の 0 円の条件だけを確かめる。
--   - 通常発送（standard）は今までどおり（送料があり、カードの請求が残る）。
--
-- 付与: 全額ポイント払いでは、付与 = floor((小計 - 使用ポイント) × 率 / 10000) = 0 になる（式は 041 のまま）。
--   会員の最終購入日と期限（購入の時刻 + 1 年）の延長は、ほかの注文と同じく行う。
-- キャンセル: order_cancel（041）のまま。使ったポイントを戻すだけ（付与は 0。Square の返金は元からしない）。
--
-- 何度流しても同じ結果になる（CREATE OR REPLACE・REVOKE・GRANT だけ）。
-- 流す前の確認は不要。流したあとの確認は末尾のコメントを外して 1 つずつ実行する。
-- 本番の順番: この SQL を流す → 末尾の確認 → サーバーをデプロイ（古いサーバーは合計 0 円の注文を送らないので、先に流してよい）。

BEGIN;

-- 0. 前提の確認: 041 の列（checkout_attempts.points_used）と関数が無ければ止める（何も変わらない）
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = 'public' AND table_name = 'checkout_attempts' AND column_name = 'points_used') THEN
        RAISE EXCEPTION '先に 041_points.sql を流してください（checkout_attempts.points_used がありません）';
    END IF;
    IF to_regprocedure('public.attempt_reserve_v2(uuid, integer, integer)') IS NULL THEN
        RAISE EXCEPTION '先に 041_points.sql を流してください（attempt_reserve_v2 がありません）';
    END IF;
    IF to_regprocedure('public.point_release_hold(uuid, integer, uuid, integer)') IS NULL THEN
        RAISE EXCEPTION '先に 041_points.sql を流してください（point_release_hold がありません）';
    END IF;
END $$;

-- ============================================================
-- 1. attempt_reserve_v2: 在庫とポイントを一緒に確保する（041 の版に、全額ポイント払いの 0 円を通す条件を足す）
-- ============================================================
-- 引数・戻り値・理由コード・ロック順は 041 と同じ。変えたのは手順 2 の金額の確認（2-1）だけ。
--   'invalid_points' の条件: 使うポイントが負・100 単位でない・snapshot の points_used と違う・小計を超える・
--     snapshot の total が subtotal - points_used + shipping_fee と違う・合計が 1 円未満（ただし全額ポイント払いの条件を
--     すべて満たす 0 円は除く）
CREATE OR REPLACE FUNCTION public.attempt_reserve_v2(p_checkout_id uuid, p_attempt_no integer, p_points_to_use integer)
RETURNS TABLE (ok boolean, reason text, points_used integer, point_rate_bp integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
    -- 対象の試行の行
    a public.checkout_attempts%ROWTYPE;
    -- 使うポイント（NULL は 0）
    v_points integer := COALESCE(p_points_to_use, 0);
    -- snapshot の order と items
    v_order jsonb;
    v_items jsonb;
    -- snapshot の金額（小計・送料・合計・snapshot に入っている使用ポイント）
    v_subtotal integer;
    v_shipping integer;
    v_total integer;
    v_snap_points integer;
    -- 設定（スイッチと付与率）
    v_enabled boolean := false;
    v_rate integer := 0;
    -- snapshot の member_id の文字列と、有効な会員だったときの ID
    v_member_text text;
    v_member_id uuid;
    -- 失効させたあとの残高
    v_balance bigint;
    -- ループで取り出す商品 1 件・UPDATE が減らせた行数
    it record;
    v_updated integer;
BEGIN
    -- 0. この関数の中ではポイントの列を書いてよい（トランザクションの中だけの印）
    PERFORM set_config('app.points_writer', 'on', true);
    -- 1. 試行の行を FOR UPDATE で読み、確保してよい状態かを確かめる
    SELECT * INTO a FROM public.checkout_attempts WHERE checkout_id = p_checkout_id FOR UPDATE;
    IF NOT FOUND OR a.attempt_no IS DISTINCT FROM p_attempt_no OR a.status <> 'processing'
       OR a.snapshot IS NULL OR a.stock_state <> 'none' OR a.point_state <> 'none' THEN
        RETURN QUERY SELECT false, 'superseded'::text, 0, 0;
        RETURN;
    END IF;
    -- 2. snapshot の items と金額を確かめる
    v_order := a.snapshot->'order';
    v_items := a.snapshot->'items';
    IF v_items IS NULL OR jsonb_typeof(v_items) <> 'array' OR jsonb_array_length(v_items) = 0
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(v_items) AS e
                  WHERE COALESCE((e->>'quantity')::integer, 0) <= 0 OR e->>'product_id' IS NULL) THEN
        RETURN QUERY SELECT false, 'invalid_items'::text, 0, 0;
        RETURN;
    END IF;
    IF v_order IS NULL OR jsonb_typeof(v_order) <> 'object' THEN
        RAISE EXCEPTION 'attempt_reserve_v2: snapshot に order がありません' USING ERRCODE = '22023';
    END IF;
    v_subtotal := (v_order->>'subtotal')::integer;
    v_shipping := (v_order->>'shipping_fee')::integer;
    v_total := (v_order->>'total')::integer;
    v_snap_points := COALESCE(NULLIF(v_order->>'points_used', '')::integer, 0);
    IF v_subtotal IS NULL OR v_shipping IS NULL OR v_total IS NULL THEN
        RAISE EXCEPTION 'attempt_reserve_v2: snapshot の金額がありません' USING ERRCODE = '22023';
    END IF;
    -- 2-1. （044）合計が 1 円未満の注文は、次をすべて満たす「全額ポイント払い」のときだけ通す（それ以外は従来どおり拒否）:
    --        合計がちょうど 0・送料が 0・使うポイント = 小計・使うポイントが 1 以上・受け取り方法が event か combined。
    --        通常発送（standard）・ポイントを使わない 0 円（0 円の商品だけ）・送料のある 0 円は invalid_points のまま
    IF v_points < 0 OR v_points % 100 <> 0 OR v_snap_points <> v_points OR v_points > v_subtotal
       OR v_total <> v_subtotal - v_points + v_shipping
       OR (v_total < 1 AND NOT (
               v_total = 0 AND v_shipping = 0 AND v_points = v_subtotal AND v_points > 0
               AND COALESCE(v_order->>'delivery_method', 'standard') IN ('event', 'combined'))) THEN
        RETURN QUERY SELECT false, 'invalid_points'::text, 0, 0;
        RETURN;
    END IF;
    -- 3. 設定を FOR SHARE で読む（確保の間に率・スイッチが変わらないようにする）。行が無ければ OFF・0% として扱う
    SELECT s.enabled, s.rate_bp INTO v_enabled, v_rate FROM public.point_settings s WHERE s.id = 1 FOR SHARE;
    IF NOT FOUND THEN
        v_enabled := false;
        v_rate := 0;
    END IF;
    -- 4. snapshot の会員が有効なら、その行を FOR SHARE で取る（退会と直列にする）
    v_member_text := NULLIF(btrim(v_order->>'member_id'), '');
    IF v_member_text IS NOT NULL
       AND v_member_text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        SELECT m.user_id INTO v_member_id FROM public.members m
        WHERE m.user_id = v_member_text::uuid AND m.withdrawn_at IS NULL
        FOR SHARE;
    END IF;
    -- 付与の率: スイッチ OFF・ゲスト（有効な会員でない）なら 0（保存では snapshot のこの値だけを使う）
    IF NOT v_enabled OR v_member_id IS NULL THEN
        v_rate := 0;
    END IF;
    -- 5. ポイントを使うなら、スイッチ・会員・残高を確かめる（口座を FOR UPDATE し、期限切れなら先に失効させる）
    IF v_points > 0 THEN
        IF NOT v_enabled THEN
            RETURN QUERY SELECT false, 'points_disabled'::text, 0, 0;
            RETURN;
        END IF;
        IF v_member_id IS NULL THEN
            RETURN QUERY SELECT false, 'member_unavailable'::text, 0, 0;
            RETURN;
        END IF;
        PERFORM 1 FROM public.point_accounts pa WHERE pa.member_id = v_member_id FOR UPDATE;
        IF NOT FOUND THEN
            RETURN QUERY SELECT false, 'points_insufficient'::text, 0, 0;
            RETURN;
        END IF;
        PERFORM public.point_expire_if_due(v_member_id, now());
        SELECT pa.balance INTO v_balance FROM public.point_accounts pa WHERE pa.member_id = v_member_id;
        IF v_balance < v_points THEN
            RETURN QUERY SELECT false, 'points_insufficient'::text, 0, 0;
            RETURN;
        END IF;
    END IF;
    -- 6. 在庫を減らす（商品 ID の昇順。同じ商品は合計する）。1 つでも足りなければ、このブロックの変更をまとめて取り消す
    BEGIN
        FOR it IN
            SELECT (e->>'product_id')::uuid AS product_id, sum((e->>'quantity')::integer) AS quantity
            FROM jsonb_array_elements(v_items) AS e
            GROUP BY 1
            ORDER BY 1
        LOOP
            UPDATE public.products SET stock = stock - it.quantity
            WHERE id = it.product_id AND stock >= it.quantity;
            GET DIAGNOSTICS v_updated = ROW_COUNT;
            IF v_updated = 0 THEN
                RAISE EXCEPTION 'out of stock' USING ERRCODE = 'P0001';
            END IF;
        END LOOP;
    EXCEPTION WHEN raise_exception THEN
        RETURN QUERY SELECT false, 'out_of_stock'::text, 0, 0;
        RETURN;
    END;
    -- 7. ポイントを口座から減らす（台帳に hold を書く。同じキーがすでにあるのは状態の食い違いなので例外）
    IF v_points > 0 THEN
        IF public.point_ledger_append(v_member_id,
               'hold:' || p_checkout_id::text || ':' || p_attempt_no::text, 'hold', -v_points) IS NULL THEN
            RAISE EXCEPTION 'attempt_reserve_v2: 確保の記録がすでにあります' USING ERRCODE = 'P0001';
        END IF;
    END IF;
    -- 8. 試行を確保中にし、付与の率を snapshot に書く
    UPDATE public.checkout_attempts
    SET stock_state = 'reserved',
        point_state = CASE WHEN v_points > 0 THEN 'held' ELSE 'none' END,
        points_used = v_points,
        points_member_id = CASE WHEN v_points > 0 THEN v_member_id END,
        reserved_at = now(),
        snapshot = jsonb_set(snapshot, '{order,point_rate_bp}', to_jsonb(v_rate), true),
        updated_at = now()
    WHERE checkout_id = p_checkout_id;
    RETURN QUERY SELECT true, 'ok'::text, v_points, v_rate;
END;
$$;

-- ============================================================
-- 2. attempt_save_order: 注文の保存（041 の版に、全額ポイント払いの 0 円の保存条件を足す）
-- ============================================================
-- 引数・戻り値・ロック順は 041 と同じ。変えたのは、新しく保存するとき（手順 3）の 3-0-1 だけ。
--   合計 0 円（p_order か snapshot の total が 0）の新規保存は、試行が processing で、Square の注文 ID・支払い ID が空で、
--   金額が全額ポイント払いの条件に合うときだけ行う。合わなければ例外（何も変えない）。
--   既存の注文を採用するとき（手順 6・7）・合計 1 円以上の新規保存は 041 と同じ。
CREATE OR REPLACE FUNCTION public.attempt_save_order(p_checkout_id uuid, p_attempt_no integer, p_order jsonb, p_items jsonb)
RETURNS TABLE (saved_order_id uuid, created boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
    -- 対象の試行の行
    a public.checkout_attempts%ROWTYPE;
    -- 保存した（または既にあった）注文の ID
    v_order_id uuid;
    -- 今回の呼び出しで新しく保存したか
    v_created boolean := false;
    -- snapshot に入っていた member_id の文字列（無い・空なら NULL）
    v_member_text text;
    -- 注文に保存する会員の ID（有効な会員のときだけ値が入る。それ以外は NULL）
    v_member_id uuid;
    -- 使ったポイント（試行の行の値）と、p_order に入っていた値
    v_points integer;
    v_order_points integer;
    -- 付与の率（snapshot の値）と、付与するポイント
    v_rate integer;
    v_awarded integer := 0;
    -- 商品の小計
    v_subtotal integer;
    -- 購入の時刻（最終購入日・期限の起点。確保した時刻。無ければ今）
    v_purchase_at timestamptz;
    -- （044）p_order の合計と、試行の行の snapshot の合計（どちらかが 0 なら全額ポイント払いの注文として扱う）
    v_order_total integer;
    v_snap_total integer;
BEGIN
    PERFORM set_config('app.points_writer', 'on', true);
    -- 1. 試行の行を FOR UPDATE で読む（同じ購入の保存・返却・次の試行への遷移を直列にする）
    SELECT * INTO a FROM public.checkout_attempts WHERE checkout_id = p_checkout_id FOR UPDATE;
    IF NOT FOUND OR a.attempt_no IS DISTINCT FROM p_attempt_no THEN
        RAISE EXCEPTION 'attempt not found or attempt_no mismatch' USING ERRCODE = 'P0001';
    END IF;
    -- 2. すでにこの購入の注文があるかを見る
    SELECT o.id INTO v_order_id FROM public.orders o WHERE o.checkout_id = p_checkout_id;
    IF v_order_id IS NULL THEN
        -- 3. 注文が無い。在庫がこの試行で確保中（reserved）のときだけ新規に保存する
        IF a.stock_state <> 'reserved' THEN
            RETURN QUERY SELECT NULL::uuid, false;
            RETURN;
        END IF;
        -- 3-0. （041）使用数は試行の行から読み、p_order と食い違えば止める
        v_points := a.points_used;
        v_order_points := COALESCE(NULLIF(p_order->>'points_used', '')::integer, 0);
        IF v_order_points <> v_points THEN
            RAISE EXCEPTION 'points_used mismatch' USING ERRCODE = 'P0001';
        END IF;
        IF (v_points > 0) <> (a.point_state = 'held') THEN
            RAISE EXCEPTION 'point_state mismatch' USING ERRCODE = 'P0001';
        END IF;
        -- 3-0-1. （044）合計 0 円（全額ポイント払い）の新規保存は、カードの決済が無いので「決済済み」を前提にできない。
        --        試行がまだ processing で、Square の注文 ID・支払い ID がどちらも空のときだけ保存する。
        --        recover（_fail_unlinked_attempt は failed に確定 → 在庫の返却の順）や、5 分を過ぎた再送の attempt_advance と
        --        競合したとき、failed などに変わった試行の注文を保存しない（在庫・ポイントの返却と食い違わないようにする）。
        --        金額も、使うポイント = 小計（1 以上）・送料 0・合計 0（p_order と snapshot の両方）・受け取り方法が event か
        --        combined・支払い ID なしであることを確かめる。満たさなければ例外で止める（何も変えない）。
        --        試行を charged にはしない（charged で支払い ID が無いと、再送の照会が 502 を返すため）
        v_order_total := NULLIF(p_order->>'total', '')::integer;
        v_snap_total := NULLIF(a.snapshot->'order'->>'total', '')::integer;
        IF v_order_total = 0 OR v_snap_total = 0 THEN
            IF a.status <> 'processing' OR a.square_order_id IS NOT NULL OR a.square_payment_id IS NOT NULL THEN
                RAISE EXCEPTION 'free order attempt not processing' USING ERRCODE = 'P0001';
            END IF;
            IF v_order_total IS DISTINCT FROM 0 OR v_snap_total IS DISTINCT FROM 0
               OR NULLIF(p_order->>'shipping_fee', '')::integer IS DISTINCT FROM 0
               OR v_points <= 0
               OR v_points IS DISTINCT FROM NULLIF(p_order->>'subtotal', '')::integer
               OR COALESCE(p_order->>'delivery_method', 'standard') NOT IN ('event', 'combined')
               OR NULLIF(p_order->>'square_payment_id', '') IS NOT NULL THEN
                RAISE EXCEPTION 'free order amounts invalid' USING ERRCODE = 'P0001';
            END IF;
        END IF;
        v_rate := COALESCE(NULLIF(a.snapshot->'order'->>'point_rate_bp', '')::integer, 0);
        IF v_rate < 0 OR v_rate > 1000 THEN
            RAISE EXCEPTION 'point_rate_bp out of range' USING ERRCODE = 'P0001';
        END IF;
        -- 3-1. （038）snapshot の member_id が有効な会員なら、その行を FOR SHARE でロックして ID を控える
        v_member_text := NULLIF(btrim(p_order->>'member_id'), '');
        IF v_member_text IS NOT NULL
           AND v_member_text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
            SELECT m.user_id INTO v_member_id
            FROM public.members m
            WHERE m.user_id = v_member_text::uuid
              AND m.withdrawn_at IS NULL
            FOR SHARE;
        END IF;
        -- 3-2. （041）ポイントを確保した会員と注文の会員が違えば止める（退会で NULL になったときはそのまま保存する）
        IF a.point_state = 'held' AND v_member_id IS NOT NULL AND v_member_id IS DISTINCT FROM a.points_member_id THEN
            RAISE EXCEPTION 'points member mismatch' USING ERRCODE = 'P0001';
        END IF;
        -- 3-3. （041）会員なら口座を（無ければ作って）FOR UPDATE し、付与するポイントを計算する（端数は切り捨て）
        v_subtotal := (p_order->>'subtotal')::integer;
        v_purchase_at := LEAST(COALESCE(a.reserved_at, now()), now());
        IF v_member_id IS NOT NULL THEN
            INSERT INTO public.point_accounts (member_id) VALUES (v_member_id) ON CONFLICT (member_id) DO NOTHING;
            PERFORM 1 FROM public.point_accounts pa WHERE pa.member_id = v_member_id FOR UPDATE;
            v_awarded := (GREATEST(v_subtotal - v_points, 0)::bigint * v_rate / 10000)::integer;
        END IF;
        INSERT INTO public.orders (
            customer_name, customer_email, customer_phone, postal_code, prefecture, city,
            address_line1, address_line2, note, subtotal, shipping_fee, total, status, square_payment_id, checkout_id,
            delivery_method, event_id, event_name, pickup_code, member_id,
            points_used, points_awarded, point_rate_bp
        ) VALUES (
            p_order->>'customer_name', p_order->>'customer_email', p_order->>'customer_phone', p_order->>'postal_code',
            p_order->>'prefecture', p_order->>'city', p_order->>'address_line1', p_order->>'address_line2',
            p_order->>'note', v_subtotal, (p_order->>'shipping_fee')::integer,
            (p_order->>'total')::integer, 'paid', p_order->>'square_payment_id', p_checkout_id,
            COALESCE(p_order->>'delivery_method', 'standard'), NULLIF(p_order->>'event_id', '')::uuid,
            p_order->>'event_name', p_order->>'pickup_code', v_member_id,
            v_points, v_awarded, v_rate
        )
        ON CONFLICT (checkout_id) WHERE checkout_id IS NOT NULL DO NOTHING
        RETURNING id INTO v_order_id;
        IF v_order_id IS NOT NULL THEN
            v_created := true;
            -- 4. 明細を挿入する（商品が消えていても保存できるよう、商品が無ければ product_id は NULL にする）
            INSERT INTO public.order_items (order_id, product_id, product_name, price, quantity)
            SELECT v_order_id,
                   (SELECT pr.id FROM public.products pr WHERE pr.id = (e->>'product_id')::uuid),
                   e->>'product_name', (e->>'price')::integer, (e->>'quantity')::integer
            FROM jsonb_array_elements(p_items) AS e;
            -- 5. 在庫とポイントを注文に確定する
            UPDATE public.checkout_attempts
            SET stock_state = 'sold',
                point_state = CASE WHEN point_state = 'held' THEN 'consumed' ELSE point_state END,
                points_member_id = NULL
            WHERE checkout_id = p_checkout_id;
            -- 5-1. （041）会員なら、購入の時刻で失効を確かめてから、最終購入日と期限を延ばし、付与する
            --      （期限を先に入れる。新しい口座に付与すると「残高が正なら期限あり」の CHECK に反するため）
            IF v_member_id IS NOT NULL THEN
                PERFORM public.point_expire_if_due(v_member_id, v_purchase_at);
                UPDATE public.point_accounts
                SET last_purchase_at = GREATEST(COALESCE(last_purchase_at, v_purchase_at), v_purchase_at),
                    expires_at = GREATEST(COALESCE(expires_at, v_purchase_at + interval '1 year'), v_purchase_at + interval '1 year'),
                    updated_at = now()
                WHERE member_id = v_member_id;
                IF v_awarded > 0 THEN
                    PERFORM public.point_ledger_append(v_member_id, 'grant:' || p_checkout_id::text, 'grant', v_awarded);
                END IF;
            END IF;
        ELSE
            SELECT o.id INTO v_order_id FROM public.orders o WHERE o.checkout_id = p_checkout_id;
        END IF;
    END IF;
    IF NOT v_created THEN
        -- 6. 既存の注文を採用する場合。明細が無ければ、何も変えずに返す（呼び出し側が明細欠落として扱う）
        IF NOT EXISTS (SELECT 1 FROM public.order_items oi WHERE oi.order_id = v_order_id) THEN
            RETURN QUERY SELECT v_order_id, false;
            RETURN;
        END IF;
        -- 7-0. （041）決済済み（charged・completed）の試行がポイントを確保中なら、戻さずに例外で止める（M1: 決済済みは戻さない）。
        --      何も変えないので、試行は charged・held・snapshot ありのまま残る。呼び出し側は 500 と管理者への通知にし、
        --      管理者が既存の注文と Square の支払いを確かめて個別に直す（attempt_settle_charged_points は order_exists を返す）。
        IF a.stock_state = 'reserved' AND a.point_state = 'held' AND a.status IN ('charged', 'completed') THEN
            RAISE EXCEPTION 'held points on paid attempt with existing order' USING ERRCODE = 'P0001';
        END IF;
        -- 7. 今回は保存しなかったのに、この試行の在庫が確保中のままなら、ポイント → 在庫の順に戻して released にする
        IF a.stock_state = 'reserved' AND a.snapshot IS NOT NULL THEN
            IF a.point_state = 'held' THEN
                PERFORM public.point_release_hold(p_checkout_id, a.attempt_no, a.points_member_id, a.points_used);
            END IF;
            PERFORM public.attempt_restore_stock_items(a.snapshot->'items');
            UPDATE public.checkout_attempts
            SET stock_state = 'released',
                point_state = CASE WHEN point_state = 'held' THEN 'released' ELSE point_state END,
                points_member_id = NULL
            WHERE checkout_id = p_checkout_id;
        END IF;
    END IF;
    -- 8. 完了にし、注文 ID を記録し、個人情報を含む snapshot を消す
    --    （確保中のまま残った行（snapshot が無く戻せなかった）は、会員の ID を残す。不変条件のため）
    UPDATE public.checkout_attempts
    SET status = 'completed', order_id = v_order_id, snapshot = NULL, updated_at = now(),
        points_member_id = CASE WHEN point_state = 'held' THEN points_member_id END
    WHERE checkout_id = p_checkout_id;
    RETURN QUERY SELECT v_order_id, v_created;
END;
$$;

-- ============================================================
-- 3. 関数の実行権限（041 の「14. 関数の実行権限」と同じ形）
-- ============================================================
-- CREATE OR REPLACE は権限を引き継ぐが、念のため（041 より前の状態から流した環境など）やり直す。
REVOKE ALL ON FUNCTION public.attempt_reserve_v2(uuid, integer, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.attempt_save_order(uuid, integer, jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.attempt_reserve_v2(uuid, integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.attempt_save_order(uuid, integer, jsonb, jsonb) TO service_role;

COMMIT;
NOTIFY pgrst, 'reload schema';

-- ============================================================
-- 流したあとの確認（コメントを外して 1 つずつ実行する）
-- ============================================================
-- (1) 2 つの関数が 044 の版になったか（2 列とも true なら正しい）
-- SELECT position('delivery_method' IN pg_get_functiondef('public.attempt_reserve_v2(uuid, integer, integer)'::regprocedure)) > 0 AS reserve_is_044,
--        position('free order attempt not processing' IN pg_get_functiondef('public.attempt_save_order(uuid, integer, jsonb, jsonb)'::regprocedure)) > 0 AS save_is_044;
--
-- (2) 関数の権限（anon・authenticated は false、service_role は true）と、SECURITY DEFINER・search_path が空のままか
-- SELECT p.oid::regprocedure AS fn, p.prosecdef, p.proconfig,
--        has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
--        has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec,
--        has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_exec
-- FROM pg_proc p
-- WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('attempt_reserve_v2', 'attempt_save_order')
-- ORDER BY 1;
