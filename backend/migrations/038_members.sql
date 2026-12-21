-- 038: 会員機能（段階 2-1）の表・列・DB 関数を作る。
--
-- 作るもの:
--   1. members（会員の情報。1 ユーザー 1 行）
--   2. member_card_tokens（会員証 QR の一時トークンのハッシュ。複数端末で同時に表示できるよう別表）
--   3. member_deletions（退会で Supabase Auth のユーザーを消す作業の記録。Auth の削除に失敗した分を再試行する）
--   4. orders.member_id（注文した会員。ゲスト注文は NULL）と索引
--   5. attempt_save_order の差し替え（033 をベースに「会員行の確認」と「member_id の INSERT」だけを足す）
--   6. admin_list_members / admin_get_member（管理画面の会員一覧・会員詳細。auth.users のメールを一緒に返す）
--   7. member_withdraw（退会の DB 側の処理を 1 トランザクションで行う）
--   8. member_issue_card_token（会員証のトークンの発行。有効な会員かの確認と INSERT を 1 トランザクションで行う）
--   9. member_deletion_record_attempt（Auth のユーザー削除を試した記録。試行回数・最後に試した日時・完了日時）
--  10. is_admin_user（admin_users にユーザー ID があるかを真偽値 1 つで返す。会員 API の管理者判定・削除前の確認用）
--  11. admin_users のトリガー（削除待ち・退会済みの会員を管理者に登録させない）
--
-- 前提: 036_admin_users.sql（admin_users 表）を流し済みであること。無ければ最初で止まる（何も変わらない）。
--
-- 決めたこと:
--   - members.user_id は auth.users への外部キーを付けない（ON DELETE CASCADE にしない）。
--     退会で Auth のユーザーを消したあとも、members の行（個人情報の列は空・withdrawn_at あり）を退会の記録として残すため。
--     user_id はバックエンドが検証済みのトークンから取った値だけを入れる（会員は直接書き込めない）。
--   - 決済済みの注文は、会員の状態にかかわらず必ず保存する。attempt_save_order は snapshot の member_id が
--     有効な会員（withdrawn_at IS NULL）のときだけ列に入れ、それ以外（行が無い・退会済み・uuid でない）は NULL で保存する。
--   - 表はすべて RLS を有効にし、ポリシーは作らない。権限は service_role だけ（anon・authenticated からは取り上げる）。
--   - DB 関数は service_role だけが実行できる。auth.users を読む関数は SECURITY DEFINER で search_path を空にする。
--
-- 本番の順番: この SQL を Supabase SQL Editor で流す → 末尾の確認用 SELECT で確かめる → コードをデプロイする。
-- 再実行しても壊れない（IF NOT EXISTS・CREATE OR REPLACE・ON CONFLICT を使う）。
BEGIN;

-- 0. 前提の確認: admin_users（036）が無ければ、ここで止めてトランザクションごと取り消す
DO $$
BEGIN
    IF to_regclass('public.admin_users') IS NULL THEN
        RAISE EXCEPTION '先に 036_admin_users.sql を流してください（public.admin_users がありません）';
    END IF;
END;
$$;

-- ============================================================
-- 1. members: 会員の情報
-- ============================================================
-- 列の名前と長さは注文 API（routes/orders.py の OrderBody）に合わせ、購入画面へそのまま入れられるようにする。
--   name: 氏名（注文の customer_name に入れる）／name_kana: フリガナ（注文には無い）
--   phone: 電話（注文の customer_phone）／postal_code・prefecture・city・address_line1・address_line2: 注文と同じ
--   withdrawn_at: 退会した日時（NULL なら有効な会員）。退会すると個人情報の列は NULL にする
CREATE TABLE IF NOT EXISTS public.members (
    user_id       uuid PRIMARY KEY,
    name          text,
    name_kana     text,
    phone         text,
    postal_code   text,
    prefecture    text,
    city          text,
    address_line1 text,
    address_line2 text,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    withdrawn_at  timestamptz
);

ALTER TABLE public.members ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.members FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.members TO service_role;

-- 管理画面の一覧を登録日の新しい順に並べるための索引
CREATE INDEX IF NOT EXISTS members_created_at_idx ON public.members (created_at DESC);

-- ============================================================
-- 2. member_card_tokens: 会員証 QR の一時トークン
-- ============================================================
-- QR に入れるのは 32 バイトの乱数だけ。DB には SHA-256（16 進 64 文字）だけを保存する（乱数そのものは保存しない）。
-- 1 人が複数の行を持てる（スマホと PC で同時に表示できる）。有効期限は発行から 5 分（バックエンドが決める）。
-- 退会すると member_withdraw がその人の行をすべて消す。
CREATE TABLE IF NOT EXISTS public.member_card_tokens (
    token_hash text PRIMARY KEY,
    user_id    uuid NOT NULL REFERENCES public.members(user_id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.member_card_tokens ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.member_card_tokens FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.member_card_tokens TO service_role;

-- 1 人分の期限切れのトークンを消す・退会で全部消すときに使う索引
CREATE INDEX IF NOT EXISTS member_card_tokens_user_id_idx ON public.member_card_tokens (user_id);
-- 期限切れの行をまとめて掃除するときに使う索引
CREATE INDEX IF NOT EXISTS member_card_tokens_expires_at_idx ON public.member_card_tokens (expires_at);

-- ============================================================
-- 3. member_deletions: 退会で Auth のユーザーを消す作業の記録
-- ============================================================
-- Auth のユーザーを消しても消えない別表（外部キーなし）。持つのは user_id と日時・回数だけ（個人情報は入れない）。
--   requested_at: 退会を受け付けた日時／done_at: Auth のユーザーを消し終えた日時（NULL なら再試行の対象）
--   last_attempt_at: 最後に削除を試した日時（NULL なら未試行）／attempts: 削除を試した回数
--   再試行は「未試行（last_attempt_at が NULL）→ 最後に試したのが古い順」に選ぶ。失敗し続ける行が先頭に居座って
--   後ろの行がいつまでも選ばれない、ということを防ぐ。
CREATE TABLE IF NOT EXISTS public.member_deletions (
    user_id         uuid PRIMARY KEY,
    requested_at    timestamptz NOT NULL DEFAULT now(),
    done_at         timestamptz,
    last_attempt_at timestamptz,
    attempts        integer NOT NULL DEFAULT 0
);
-- この SQL の古い版（列が無い）を流した DB でも、再実行で列がそろうようにする
ALTER TABLE public.member_deletions ADD COLUMN IF NOT EXISTS last_attempt_at timestamptz;
ALTER TABLE public.member_deletions ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0;

ALTER TABLE public.member_deletions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.member_deletions FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.member_deletions TO service_role;

-- 再試行の対象（done_at が NULL）を「未試行 → 古い試行」の順に探すための索引
-- （古い版の索引 member_deletions_pending_idx は並び順が違うので消す）
DROP INDEX IF EXISTS public.member_deletions_pending_idx;
CREATE INDEX IF NOT EXISTS member_deletions_pending_retry_idx
    ON public.member_deletions (last_attempt_at ASC NULLS FIRST, requested_at) WHERE done_at IS NULL;

-- ============================================================
-- 4. orders.member_id: 注文した会員
-- ============================================================
-- ゲスト注文・退会した会員の注文は NULL。members の行は通常消さないが、消したときは注文を残して NULL にする。
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS member_id uuid REFERENCES public.members(user_id) ON DELETE SET NULL;
-- 会員の購入履歴（新しい順）と、管理画面の注文数・最終購入日の集計に使う索引
CREATE INDEX IF NOT EXISTS orders_member_id_created_at_idx
    ON public.orders (member_id, created_at DESC) WHERE member_id IS NOT NULL;

-- ============================================================
-- 5. attempt_save_order の差し替え
-- ============================================================
-- 033 の関数をベースに、次の 2 点だけを変えた（それ以外は 033 と同じ。引数・戻り値の形も同じ）。
--   a. 注文を INSERT する直前に、snapshot の member_id が有効な会員かを確かめ、行を FOR SHARE でロックする。
--      退会（member_withdraw の FOR UPDATE）と同時に走っても、どちらかが待つ。退会が先に確定していれば
--      条件（withdrawn_at IS NULL）に合わなくなり NULL で保存する。注文が先なら、退会の処理がその注文の member_id を消す。
--      uuid の形でない値・行が無い・退会済みは、例外にせず NULL で保存する（決済済みの注文の保存を止めない）。
--   b. orders の INSERT に member_id の列を足す。
-- 旧 snapshot（member_id のキーが無い）でも NULL で保存され、従来どおり動く。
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
    -- snapshot に入っていた member_id の文字列（無い・空なら NULL）
    v_member_text text;
    -- 注文に保存する会員の ID（有効な会員のときだけ値が入る。それ以外は NULL）
    v_member_id uuid;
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
        -- 3-1. （038 で追加）snapshot の member_id が有効な会員なら、その行を FOR SHARE でロックして ID を控える。
        --      uuid の形でなければ変換せず NULL のまま（例外にしない）。行が無い・退会済みも NULL のまま保存する
        v_member_text := NULLIF(btrim(p_order->>'member_id'), '');
        IF v_member_text IS NOT NULL
           AND v_member_text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
            SELECT m.user_id INTO v_member_id
            FROM public.members m
            WHERE m.user_id = v_member_text::uuid
              AND m.withdrawn_at IS NULL
            FOR SHARE;
        END IF;
        INSERT INTO orders (
            customer_name, customer_email, customer_phone, postal_code, prefecture, city,
            address_line1, address_line2, note, subtotal, shipping_fee, total, status, square_payment_id, checkout_id,
            delivery_method, event_id, event_name, pickup_code, member_id
        ) VALUES (
            p_order->>'customer_name', p_order->>'customer_email', p_order->>'customer_phone', p_order->>'postal_code',
            p_order->>'prefecture', p_order->>'city', p_order->>'address_line1', p_order->>'address_line2',
            p_order->>'note', (p_order->>'subtotal')::integer, (p_order->>'shipping_fee')::integer,
            (p_order->>'total')::integer, 'paid', p_order->>'square_payment_id', p_checkout_id,
            COALESCE(p_order->>'delivery_method', 'standard'), NULLIF(p_order->>'event_id', '')::uuid,
            p_order->>'event_name', p_order->>'pickup_code', v_member_id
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

-- ============================================================
-- 6. 管理画面の会員一覧・会員詳細
-- ============================================================
-- admin_list_members: 有効な会員（withdrawn_at IS NULL）を登録日の新しい順に返す。
--   p_query: 検索語（メール・氏名・フリガナの部分一致。大文字小文字を区別しない。NULL・空なら全件）
--   p_limit: 1 ページの件数（1〜100 に丸める）／p_offset: 読み飛ばす件数（0 未満は 0）
--   戻り値の total_count は、検索条件に合う全件数（ページ送りに使う）。ページが範囲外で行が返らないときは、
--   バックエンドが p_offset = 0・p_limit = 1 で呼び直して全件数を取る
--   注文数と最終購入日は、キャンセル（status = 'cancelled'）を除いた注文で数える。
-- 検索語は strpos で比べる（LIKE の % や _ を特別扱いしない）。
-- auth.users を読むため SECURITY DEFINER（関数の持ち主の権限で動く）にし、search_path を空にして
-- 名前はすべてスキーマ付きで書く。実行できるのは service_role だけ。
CREATE OR REPLACE FUNCTION public.admin_list_members(p_query text, p_limit integer, p_offset integer)
RETURNS TABLE (
    user_id uuid,
    email text,
    name text,
    name_kana text,
    created_at timestamptz,
    order_count bigint,
    last_order_at timestamptz,
    total_count bigint
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    WITH q AS (
        -- 検索語を小文字にそろえ、前後の空白を除く（空なら NULL）
        SELECT NULLIF(lower(btrim(COALESCE(p_query, ''))), '') AS term
    ), base AS (
        -- 有効な会員とメール（auth.users）を結び、検索語で絞る
        SELECT m.user_id, u.email::text AS email, m.name, m.name_kana, m.created_at
        FROM public.members m
        LEFT JOIN auth.users u ON u.id = m.user_id
        CROSS JOIN q
        WHERE m.withdrawn_at IS NULL
          AND (
              q.term IS NULL
              OR strpos(lower(COALESCE(u.email::text, '')), q.term) > 0
              OR strpos(lower(COALESCE(m.name, '')), q.term) > 0
              OR strpos(lower(COALESCE(m.name_kana, '')), q.term) > 0
          )
    ), page AS (
        -- 全件数を数えたうえで、登録日の新しい順に 1 ページ分を取り出す
        SELECT b.*, count(*) OVER () AS total_count
        FROM base b
        ORDER BY b.created_at DESC, b.user_id
        LIMIT LEAST(GREATEST(COALESCE(p_limit, 20), 1), 100)
        OFFSET GREATEST(COALESCE(p_offset, 0), 0)
    )
    -- ページ内の会員ごとに、キャンセルを除いた注文数と最終購入日を付ける
    SELECT p.user_id, p.email, p.name, p.name_kana, p.created_at,
           COALESCE(o.order_count, 0) AS order_count, o.last_order_at, p.total_count
    FROM page p
    LEFT JOIN LATERAL (
        SELECT count(*) AS order_count, max(od.created_at) AS last_order_at
        FROM public.orders od
        WHERE od.member_id = p.user_id AND od.status <> 'cancelled'
    ) o ON true
    ORDER BY p.created_at DESC, p.user_id;
$$;
REVOKE EXECUTE ON FUNCTION public.admin_list_members(text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_list_members(text, integer, integer) TO service_role;

-- admin_get_member: 会員 1 人の情報（退会済みも含む）と、メール・メール確認日時・最終ログイン日時を返す。
--   退会して Auth のユーザーを消したあとは email などが NULL になる。行が無ければ 0 行。
CREATE OR REPLACE FUNCTION public.admin_get_member(p_user_id uuid)
RETURNS TABLE (
    user_id uuid,
    email text,
    email_confirmed_at timestamptz,
    last_sign_in_at timestamptz,
    name text,
    name_kana text,
    phone text,
    postal_code text,
    prefecture text,
    city text,
    address_line1 text,
    address_line2 text,
    created_at timestamptz,
    updated_at timestamptz,
    withdrawn_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT m.user_id, u.email::text, u.email_confirmed_at, u.last_sign_in_at,
           m.name, m.name_kana, m.phone, m.postal_code, m.prefecture, m.city,
           m.address_line1, m.address_line2, m.created_at, m.updated_at, m.withdrawn_at
    FROM public.members m
    LEFT JOIN auth.users u ON u.id = m.user_id
    WHERE m.user_id = p_user_id;
$$;
REVOKE EXECUTE ON FUNCTION public.admin_get_member(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_get_member(uuid) TO service_role;

-- ============================================================
-- 7. member_withdraw: 退会の DB 側の処理
-- ============================================================
-- 1 トランザクションで次を行う。Supabase Auth のユーザーの削除は、この関数が確定したあとにバックエンドが行う。
--   1. 会員の行を FOR UPDATE でロックする（注文保存の FOR SHARE と直列にする）
--   2. withdrawn_at を入れ、個人情報の列を NULL にする
--   3. 会員証のトークンをすべて消す（失効）
--   4. その会員の注文の member_id を NULL にする（注文そのものは取引記録として残す）
--   5. member_deletions に記録する（Auth の削除の再試行に使う）
-- 注文の取引情報（氏名・住所・金額・明細など）は消さずに残し、会員との結びつき（orders.member_id）だけを外す。
-- checkout_attempts の snapshot には触れない（決済済みの注文の復旧に必要なため）。
--   1-2. ロックを取ったすぐあとに admin_users を確かめ直す。登録済みなら何も変えずに 'admin_account' を返す
--        （管理者の登録が退会より先に確定していた場合に、管理者のアカウントを退会・削除予約させない）
-- 戻り値: 'withdrawn'（今回退会にした）／'already_withdrawn'（すでに退会済み。記録が無ければ作り直す）／
--         'not_found'（行が無い）／'admin_account'（admin_users に登録済み。何も変えていない）
CREATE OR REPLACE FUNCTION public.member_withdraw(p_user_id uuid)
RETURNS text
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
    -- 対象の会員の退会日時（行を読めたかどうかは FOUND で見る）
    v_withdrawn_at timestamptz;
BEGIN
    -- 1. 会員の行をロックして読む
    SELECT m.withdrawn_at INTO v_withdrawn_at FROM public.members m WHERE m.user_id = p_user_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN 'not_found';
    END IF;
    -- 1-2. 管理者に登録済みなら、個人情報の消去・注文との結びつきの解除・削除予約をせずに返す。
    --      admin_users への登録は、トリガーがこの会員の行を FOR SHARE でロックするので、ここで FOR UPDATE を
    --      持っている間は確定しない（登録が先に確定していれば、ここで見える）
    IF EXISTS (SELECT 1 FROM public.admin_users a WHERE a.user_id = p_user_id) THEN
        RETURN 'admin_account';
    END IF;
    IF v_withdrawn_at IS NOT NULL THEN
        -- すでに退会済み。Auth の削除の記録だけは必ずあるようにする（再試行できるように）
        INSERT INTO public.member_deletions (user_id) VALUES (p_user_id) ON CONFLICT (user_id) DO NOTHING;
        RETURN 'already_withdrawn';
    END IF;
    -- 2. 退会にして、個人情報の列を消す
    UPDATE public.members
    SET withdrawn_at = now(), updated_at = now(),
        name = NULL, name_kana = NULL, phone = NULL, postal_code = NULL, prefecture = NULL,
        city = NULL, address_line1 = NULL, address_line2 = NULL
    WHERE user_id = p_user_id;
    -- 3. 会員証のトークンをすべて失効させる
    DELETE FROM public.member_card_tokens WHERE user_id = p_user_id;
    -- 4. 注文との結びつきを外す（注文は残す）
    UPDATE public.orders SET member_id = NULL WHERE member_id = p_user_id;
    -- 5. Auth のユーザーを消す作業を記録する
    INSERT INTO public.member_deletions (user_id) VALUES (p_user_id) ON CONFLICT (user_id) DO NOTHING;
    RETURN 'withdrawn';
END;
$$;
REVOKE EXECUTE ON FUNCTION public.member_withdraw(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.member_withdraw(uuid) TO service_role;

-- ============================================================
-- 8. member_issue_card_token: 会員証のトークンの発行
-- ============================================================
-- 有効な会員（withdrawn_at IS NULL）の行を FOR SHARE でロックして確かめてから、同じトランザクションでトークンの
-- ハッシュを INSERT する。退会（member_withdraw の FOR UPDATE → トークン全削除）と同時に走っても、
--   - 退会が先に確定: 条件に合わなくなり発行しない（NULL を返す）
--   - 発行が先に確定: 退会がそのあとで、発行したトークンも含めて全部消す
-- となり、「退会したのにトークンが残る」ことが無い。ついでにこの人の期限切れのトークンを消す。
--   p_user_id: 検証済みトークンのユーザー ID／p_token_hash: 乱数の SHA-256（16 進 64 文字）
--   p_ttl_seconds: 有効期限までの秒数（60〜600 に丸める）
--   戻り値: 有効期限（発行できなかったときは NULL）
CREATE OR REPLACE FUNCTION public.member_issue_card_token(p_user_id uuid, p_token_hash text, p_ttl_seconds integer)
RETURNS timestamptz
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
    -- 発行するトークンの有効期限
    v_expires_at timestamptz;
BEGIN
    -- 1. 有効な会員の行をロックして確かめる（無い・退会済みなら発行しない）
    PERFORM 1 FROM public.members m WHERE m.user_id = p_user_id AND m.withdrawn_at IS NULL FOR SHARE;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    -- 2. ハッシュの形を確かめる（16 進 64 文字でなければ例外。バックエンドの誤りなので止める）
    IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION 'invalid token hash' USING ERRCODE = '22023';
    END IF;
    -- 3. この人の期限切れのトークンを消す
    DELETE FROM public.member_card_tokens WHERE user_id = p_user_id AND expires_at < now();
    -- 4. 新しいトークンを保存する
    v_expires_at := now() + make_interval(secs => LEAST(GREATEST(COALESCE(p_ttl_seconds, 300), 60), 600));
    INSERT INTO public.member_card_tokens (token_hash, user_id, expires_at) VALUES (p_token_hash, p_user_id, v_expires_at);
    RETURN v_expires_at;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.member_issue_card_token(uuid, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.member_issue_card_token(uuid, text, integer) TO service_role;

-- ============================================================
-- 9. member_deletion_record_attempt: Auth のユーザー削除を試した記録
-- ============================================================
-- 試した回数を 1 増やし、最後に試した日時を今にする。p_done が true なら done_at も入れる（再試行の対象から外れる）。
-- すでに done_at がある行の done_at は変えない。行が無ければ何もしない。
--   戻り値: 更新した行があれば true
CREATE OR REPLACE FUNCTION public.member_deletion_record_attempt(p_user_id uuid, p_done boolean)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    UPDATE public.member_deletions
    SET attempts = attempts + 1,
        last_attempt_at = now(),
        done_at = CASE WHEN p_done THEN COALESCE(done_at, now()) ELSE done_at END
    WHERE user_id = p_user_id;
    RETURN FOUND;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.member_deletion_record_attempt(uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.member_deletion_record_attempt(uuid, boolean) TO service_role;

-- ============================================================
-- 10. is_admin_user: admin_users にユーザー ID があるか
-- ============================================================
-- 必ず真偽値を 1 つ返す（表の検索だと、HTTP の応答本文が空のとき SDK が「0 件」と区別できないため）。
-- バックエンドの会員 API の管理者判定と、退会の Auth ユーザー削除の前の確認で使う（管理画面の require_admin は従来どおり）。
-- 実行できるのは service_role だけ。
CREATE OR REPLACE FUNCTION public.is_admin_user(p_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT EXISTS (SELECT 1 FROM public.admin_users a WHERE a.user_id = p_user_id);
$$;
REVOKE EXECUTE ON FUNCTION public.is_admin_user(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.is_admin_user(uuid) TO service_role;

-- ============================================================
-- 11. admin_users のトリガー: 削除待ち・退会済みの会員を管理者に登録させない
-- ============================================================
-- admin_users への INSERT・UPDATE のとき、その user_id が次のどちらかならエラーにして登録させない。
--   - member_deletions に未完了（done_at IS NULL）の行がある（Auth のユーザー削除を待っている）
--   - members で退会済み（withdrawn_at がある）
-- 退会の処理（member_withdraw）は members の行を FOR UPDATE でロックしてから member_deletions の行を作る。
-- このトリガーは先に同じ members の行を FOR SHARE でロックするので、退会と同時に登録されても直列になる。
--   - 退会が先に確定: トリガーがそのあとで読み直し、削除待ちの行を見つけて拒む
--   - 登録が先に確定: 退会のあと、バックエンドが削除の直前に is_admin_user で管理者だと気づき、消さずに残す
-- このため「削除の直前の確認」と「Auth のユーザー削除」の間に admin_users 経由で管理者になることは無い。
-- DELETE（管理者の登録を外す）は止めない。admin_users の auth.users への ON DELETE CASCADE も変えない。
-- 環境変数 ADMIN_ALLOWED_EMAILS への追加はここでは防げないので、運用で防ぐ（手順書に記載）。
CREATE OR REPLACE FUNCTION public.admin_users_block_withdrawn_member()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    -- 1. 会員の行があれば FOR SHARE でロックする（進行中の退会の確定を待つ。行が無ければ何もロックしない）
    PERFORM 1 FROM public.members m WHERE m.user_id = NEW.user_id FOR SHARE;
    -- 2. 削除待ち・退会済みならエラーにする
    IF EXISTS (SELECT 1 FROM public.member_deletions d WHERE d.user_id = NEW.user_id AND d.done_at IS NULL)
       OR EXISTS (SELECT 1 FROM public.members m WHERE m.user_id = NEW.user_id AND m.withdrawn_at IS NOT NULL) THEN
        RAISE EXCEPTION '退会した会員（削除待ち・退会済み）のアカウントは管理者に登録できません'
            USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.admin_users_block_withdrawn_member() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS admin_users_block_withdrawn_member ON public.admin_users;
CREATE TRIGGER admin_users_block_withdrawn_member
    BEFORE INSERT OR UPDATE ON public.admin_users
    FOR EACH ROW EXECUTE FUNCTION public.admin_users_block_withdrawn_member();

COMMIT;
NOTIFY pgrst, 'reload schema';

-- ============================================================
-- 流したあとの確認（コメントを外して 1 つずつ実行する）
-- ============================================================
-- (1) 表と列ができたか（列ごとに 1 行。members 12 行・member_card_tokens 4 行・member_deletions 5 行・orders.member_id 1 行の計 22 行）
-- SELECT table_name, column_name, data_type FROM information_schema.columns
-- WHERE table_schema = 'public'
--   AND (table_name IN ('members', 'member_card_tokens', 'member_deletions')
--        OR (table_name = 'orders' AND column_name = 'member_id'))
-- ORDER BY table_name, ordinal_position;
--
-- (2) RLS が有効か（3 行とも relrowsecurity = true）
-- SELECT relname, relrowsecurity FROM pg_class
-- WHERE relname IN ('members', 'member_card_tokens', 'member_deletions') AND relnamespace = 'public'::regnamespace;
--
-- (3) anon・authenticated に権限が無いか（0 行なら正しい）
-- SELECT table_name, grantee, privilege_type FROM information_schema.role_table_grants
-- WHERE table_schema = 'public' AND table_name IN ('members', 'member_card_tokens', 'member_deletions')
--   AND grantee IN ('anon', 'authenticated', 'PUBLIC');
--
-- (4) 関数を anon・authenticated が実行できないか（すべて false なら正しい。service_role は true）
-- SELECT p.proname,
--        has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
--        has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec,
--        has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_exec
-- FROM pg_proc p
-- WHERE p.pronamespace = 'public'::regnamespace
--   AND p.proname IN ('attempt_save_order', 'admin_list_members', 'admin_get_member', 'member_withdraw',
--                     'member_issue_card_token', 'member_deletion_record_attempt', 'is_admin_user');
--
-- (4-2) admin_users のトリガーがあるか（1 行なら正しい）
-- SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.admin_users'::regclass AND tgname = 'admin_users_block_withdrawn_member';
--
-- (5) attempt_save_order が 038 の版になったか（member_id を含んでいれば true）
-- SELECT position('v_member_id' IN pg_get_functiondef('public.attempt_save_order(uuid, integer, jsonb, jsonb)'::regprocedure)) > 0 AS is_038;
--
-- (6) orders.member_id の外部キーと索引（ON DELETE SET NULL の外部キーが 1 行・索引が 1 行）
-- SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint
-- WHERE conrelid = 'public.orders'::regclass AND contype = 'f' AND pg_get_constraintdef(oid) LIKE '%members%';
-- SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'orders_member_id_created_at_idx';
--
-- (7) 会員一覧の関数が動くか（会員がまだいなければ 0 行で正しい）
-- SELECT * FROM public.admin_list_members(NULL, 20, 0);
