-- 041: 会員のポイント（ネット購入で貯める・使う）の表と DB 関数を作る（段階 2-2 の第 1 段階：DB）。
--
-- 作るもの:
--   0. 039（Codex の古い案）の撤去: point_pending_grants・point_confirm_pending・point_accounts.debt・point_ledger.debt_offset
--   1. point_accounts（会員 1 人 1 行の残高。符号付き）と point_ledger（台帳。追記のみ）
--   2. point_settings（1 行だけの設定。機能のスイッチ enabled と付与率 rate_bp）と point_rate_history（設定の変更履歴。追記のみ）
--   3. checkout_attempts に points_used・point_state・points_member_id・reserved_at と不変条件の CHECK
--      orders に points_used・points_awarded・point_rate_bp と CHECK（合計の式に合わない既存の注文が 1 件でもあれば止める）
--   4. 台帳に書く内部関数（point_ledger_append・point_expire_if_due・point_release_hold。だれにも EXECUTE を与えない）
--   5. 在庫とポイントを一緒に確保する attempt_reserve_v2（古い attempt_reserve_stock は残す）
--   6. 返却の組み込み: attempt_release_stock・attempt_advance・attempt_seal_recovery・attempt_save_order（引数は変えない）
--   7. attempt_save_order への組み込み: 使用の確定（consumed）・付与（grant:<checkout_id>）・最終購入日と期限・orders の points_*
--   8. order_cancel（付与の取り消し・使用の返却・status の変更を 1 トランザクションで）と orders のトリガー
--   9. point_admin_adjust（管理者の手動調整）・point_set_rate・point_set_enabled・point_get_balance
--  10. attempt_settle_charged_points（charged のまま止まった試行を snapshot から保存して決着させる。SQL Editor 専用）
--  11. member_withdraw への組み込み（口座と台帳を削除。ポイントは没収）
--
-- 前提: 030・033・035・036・038 を流し済みであること（039・040 は流していてもいなくてもよい）。
--
-- 決めたこと（設計方針と改訂 R1〜R5・M1〜M7 による）:
--   - 1 ポイント = 1 円。使えるのは 100 ポイント単位。付与は floor((小計 - 使用ポイント) × rate_bp / 10000)。
--     rate_bp は 0〜1000（0〜10%）。既定は 100（1%）。スイッチ（enabled）の既定は OFF。
--   - 有効期限は最後の購入から 1 年。期限切れは「残高を変える関数が口座をロックした直後に」台帳へ expire を書いて 0 にする
--     （遅延の失効）。負の残高は失効させない。読むだけの関数（point_get_balance）は書かずに 0 を返す。
--   - 台帳の operation_key（UNIQUE）で冪等にする:
--       確保 hold:<checkout_id>:<attempt_no>／返却 release:<checkout_id>:<attempt_no>／付与 grant:<checkout_id>／
--       付与の取り消し revoke:<checkout_id>／キャンセルでの使用の返却 refund:<checkout_id>／
--       管理者の調整 adjust:<operation_id>／失効 expire:<乱数>
--   - 台帳に order_id を持たない（退会で切った注文との結びつきを台帳から戻せないようにする）。
--   - ロック順は全関数で: checkout_attempts → point_settings → members → point_accounts → products → orders / order_items
--   - point_state・points_used・points_member_id・reserved_at と、orders の points_*、orders の cancelled への変更は、
--     DB 関数の中（set_config でトランザクション内だけの印を付けたとき）だけ許す（トリガーで守る）。
--   - 表は RLS を有効にし、service_role は SELECT だけ。書き込みは SECURITY DEFINER の関数だけが行う。
--
-- 本番の順番（R4）: この SQL を流す → 末尾の確認用 SELECT で確かめる → サーバーをデプロイ（スイッチは OFF のまま）
--   → 画面を出す → スイッチを ON。古いサーバーのままでも動く（引数を変えた関数は無い。attempt_reserve_v2 は新しい名前）。
--   ただし、この SQL を流したあと、古いサーバーの PATCH で注文を cancelled にすると、トリガーが拒んで 500 になる
--   （新しいサーバーは order_cancel を使う）。SQL とサーバーのデプロイの間は、管理画面でキャンセルしない。
--
-- 何度流しても同じ結果になる（IF NOT EXISTS・CREATE OR REPLACE・DROP ... IF EXISTS・ON CONFLICT）。
-- ポイントを使った注文ができたあとに流し直しても止まらない（合計の確認は「小計 - 使ったポイント + 送料」で見る。
-- 初回は使ったポイントの列が既定値の 0 で入るので、「小計 + 送料」で見るのと同じになる）。
-- 039 の表は、039 の形（debt 列など）のまま残っているときだけ、空であることを確かめてから作り直す。
-- 041 の形の表（運用が始まったあと）は消さない。
--
-- ============================================================
-- 流す前の確認（コメントを外して実行する）
-- ============================================================
-- (前-1) 合計が「小計 - 使ったポイント + 送料」と合わない注文が無いか。0 でなければ流さない
--       （流しても最初の方で止まり、何も変わらない）。合わない注文があれば、中身を確かめて直してから流す。
--       初回（orders に points_used 列がまだ無いとき）は上の SELECT、流し直し（列があるとき）は下の SELECT を使う
-- SELECT count(*) FROM public.orders WHERE total <> subtotal + shipping_fee;
-- SELECT count(*) FROM public.orders WHERE total <> subtotal - points_used + shipping_fee OR points_used > subtotal;
-- (前-2) 039 の表にデータが無いか（どれも 0 か、表が無くてエラーなら正しい。0 でなければ止まる）
-- SELECT count(*) FROM public.point_pending_grants;
-- SELECT count(*) FROM public.point_ledger;
-- SELECT count(*) FROM public.point_accounts;
-- (前-3) 決済の途中の試行が残っていないか（status が processing・uncertain・charged の行。流す前に決着させておくと安全）
-- SELECT status, stock_state, count(*) FROM public.checkout_attempts
-- WHERE status IN ('processing', 'uncertain', 'charged') GROUP BY 1, 2;
-- (前-4) 表の持ち主と、postgres が RLS を通れるか（SECURITY DEFINER の関数は持ち主の権限で動くので、RLS のかかった表を
--       読み書きできるかの確認）。4 つの表の持ち主が postgres で、rolbypassrls が true なら正しい
-- SELECT relname, relowner::regrole FROM pg_class WHERE relname IN ('orders', 'products', 'checkout_attempts', 'members');
-- SELECT rolbypassrls FROM pg_roles WHERE rolname = 'postgres';
--
-- 流し方の注意:
--   - 流している間は orders・checkout_attempts などにロックがかかり、購入が待たされる。注文の少ない空いている時間に流す。
--   - 041 は SQL Editor で全体を 1 回で流す。流したあと、関数を手で呼ぶときは 1 つずつ単独で流す
--     （1 つのトランザクションの中で関数を呼んだあとに、続けて手で UPDATE しない。関数が付けたトランザクション内だけの印
--     （set_config）が残り、トリガーの守りを通ってしまうため）。

BEGIN;

-- 0. 前提の確認: members（038）・checkout_attempts（030）・admin_users（036）が無ければ止める（何も変わらない）
DO $$
BEGIN
    IF to_regclass('public.members') IS NULL THEN
        RAISE EXCEPTION '先に 038_members.sql を流してください（public.members がありません）';
    END IF;
    IF to_regclass('public.checkout_attempts') IS NULL THEN
        RAISE EXCEPTION '先に 030_checkout_attempts.sql を流してください（public.checkout_attempts がありません）';
    END IF;
    IF to_regclass('public.admin_users') IS NULL THEN
        RAISE EXCEPTION '先に 036_admin_users.sql を流してください（public.admin_users がありません）';
    END IF;
END;
$$;

-- ============================================================
-- 0. 039 の古いものの撤去
-- ============================================================
-- 039 の確定関数・保留の表・debt 列は使わない（購入時に付与する方式に変えたため）。
-- 039 の形の表は、空のときだけ作り直す。データがあれば止める（トランザクションごと取り消す）。
DROP FUNCTION IF EXISTS public.point_confirm_pending(uuid);
DO $$
BEGIN
    -- 1. 保留の表（039）にデータがあれば止める
    IF to_regclass('public.point_pending_grants') IS NOT NULL THEN
        IF EXISTS (SELECT 1 FROM public.point_pending_grants) THEN
            RAISE EXCEPTION '039 の point_pending_grants にデータがあります。中身を確かめてから流してください';
        END IF;
    END IF;
    -- 2. 039 の形の台帳（debt_offset 列がある）は、空なら消す
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name = 'point_ledger' AND column_name = 'debt_offset') THEN
        IF EXISTS (SELECT 1 FROM public.point_ledger) THEN
            RAISE EXCEPTION '039 の point_ledger にデータがあります。中身を確かめてから流してください';
        END IF;
        DROP TABLE public.point_ledger;
    END IF;
    -- 3. 039 の形の口座（debt 列がある）は、空なら消す
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name = 'point_accounts' AND column_name = 'debt') THEN
        IF EXISTS (SELECT 1 FROM public.point_accounts) THEN
            RAISE EXCEPTION '039 の point_accounts にデータがあります。中身を確かめてから流してください';
        END IF;
        DROP TABLE public.point_accounts;
    END IF;
END;
$$;
DROP TABLE IF EXISTS public.point_pending_grants;

-- ============================================================
-- 1. point_accounts・point_ledger
-- ============================================================
-- point_accounts: 会員 1 人 1 行の残高。
--   balance: 残高（符号付き。キャンセルで付与を取り消すと負になることがある。JavaScript で正確に扱える範囲に限る）
--   last_purchase_at: 最後の購入の日時（付与の有無にかかわらず、会員の注文を保存したときに延ばす）
--   expires_at: 有効期限（最後の購入から 1 年。残高が正なら必ず値がある）
CREATE TABLE IF NOT EXISTS public.point_accounts (
    member_id        uuid        PRIMARY KEY REFERENCES public.members(user_id),
    balance          bigint      NOT NULL DEFAULT 0,
    last_purchase_at timestamptz,
    expires_at       timestamptz,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT point_accounts_balance_range CHECK (balance BETWEEN -9007199254740991 AND 9007199254740991),
    CONSTRAINT point_accounts_expiry_required CHECK (balance <= 0 OR expires_at IS NOT NULL)
);

-- point_ledger: 残高の増減の記録（追記のみ。UPDATE・DELETE・TRUNCATE はトリガーが拒む。退会の関数の中だけ DELETE を許す）。
--   operation_key: 操作ごとの一意なキー（上の「決めたこと」の形。同じ操作を 2 回書かない）
--   kind: 種類（hold=確保・release=確保の返却・grant=付与・revoke=付与の取り消し・refund=キャンセルでの使用の返却・
--         expire=失効・adjust=管理者の調整）
--   delta: 増減（0 は不可。種類ごとに符号が決まる）／balance_after: 書いたあとの残高
--   reason: 管理者の調整の理由（1〜200 文字）／actor_id: 調整した管理者のユーザー ID
CREATE TABLE IF NOT EXISTS public.point_ledger (
    id            bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    member_id     uuid        NOT NULL REFERENCES public.members(user_id),
    operation_key text        NOT NULL UNIQUE,
    kind          text        NOT NULL,
    delta         bigint      NOT NULL,
    balance_after bigint      NOT NULL,
    reason        text,
    actor_id      uuid,
    created_at    timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT point_ledger_kind_check
        CHECK (kind IN ('hold', 'release', 'grant', 'revoke', 'refund', 'expire', 'adjust')),
    CONSTRAINT point_ledger_delta_sign_check
        CHECK ((kind IN ('grant', 'release', 'refund') AND delta > 0)
            OR (kind IN ('hold', 'revoke', 'expire') AND delta < 0)
            OR (kind = 'adjust' AND delta <> 0)),
    CONSTRAINT point_ledger_balance_after_range
        CHECK (balance_after BETWEEN -9007199254740991 AND 9007199254740991),
    CONSTRAINT point_ledger_adjust_reason_check
        CHECK (kind <> 'adjust' OR (reason IS NOT NULL AND length(reason) BETWEEN 1 AND 200 AND actor_id IS NOT NULL))
);
-- 会員ごとの履歴を新しい順に読むための索引
CREATE INDEX IF NOT EXISTS point_ledger_member_created_idx ON public.point_ledger (member_id, created_at DESC, id DESC);

-- ============================================================
-- 2. point_settings・point_rate_history
-- ============================================================
-- point_settings: 1 行だけ（id = 1）。enabled = 機能のスイッチ（OFF の間は使用を断る）、rate_bp = 付与率（1 = 0.01%）
CREATE TABLE IF NOT EXISTS public.point_settings (
    id         smallint    PRIMARY KEY DEFAULT 1,
    enabled    boolean     NOT NULL DEFAULT false,
    rate_bp    integer     NOT NULL DEFAULT 100,
    updated_at timestamptz NOT NULL DEFAULT now(),
    updated_by uuid,
    CONSTRAINT point_settings_single_row CHECK (id = 1),
    CONSTRAINT point_settings_rate_range CHECK (rate_bp BETWEEN 0 AND 1000)
);
-- point_rate_history: 設定の変更の記録（追記のみ）。changed_by が NULL の行は、この SQL が入れた初期値
CREATE TABLE IF NOT EXISTS public.point_rate_history (
    id         bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    rate_bp    integer     NOT NULL CHECK (rate_bp BETWEEN 0 AND 1000),
    enabled    boolean     NOT NULL,
    changed_by uuid,
    changed_at timestamptz NOT NULL DEFAULT now()
);
-- 初期の設定（OFF・1%）を 1 行入れる。すでにあれば何もしない（初期値の履歴も入れたときだけ書く）
WITH ins AS (
    INSERT INTO public.point_settings (id, enabled, rate_bp) VALUES (1, false, 100)
    ON CONFLICT (id) DO NOTHING
    RETURNING rate_bp, enabled
)
INSERT INTO public.point_rate_history (rate_bp, enabled, changed_by) SELECT rate_bp, enabled, NULL FROM ins;

-- ============================================================
-- 1-2. 表の RLS と権限・追記のみのトリガー
-- ============================================================
-- RLS を有効にし、ポリシーは作らない。Supabase は新しい表に anon・authenticated・service_role の権限を既定で付けるので、
-- いったん全部取り上げてから service_role に SELECT だけを付ける（書き込みは SECURITY DEFINER の関数だけ）。
ALTER TABLE public.point_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.point_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.point_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.point_rate_history ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.point_accounts, public.point_ledger, public.point_settings, public.point_rate_history
    FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.point_accounts, public.point_ledger, public.point_settings, public.point_rate_history TO service_role;

-- point_ledger_append_only: 台帳の UPDATE・DELETE・TRUNCATE を拒む。
--   退会（member_withdraw）の中で set_config('app.point_ledger_delete', 'on', true) したときだけ DELETE を許す。
CREATE OR REPLACE FUNCTION public.point_ledger_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    -- 1. 退会の関数の中の DELETE だけは通す
    IF TG_OP = 'DELETE' AND COALESCE(current_setting('app.point_ledger_delete', true), '') = 'on' THEN
        RETURN OLD;
    END IF;
    -- 2. それ以外の変更はすべて拒む
    RAISE EXCEPTION 'point_ledger_append_only: 台帳は追記のみです（%）', TG_OP USING ERRCODE = 'P0001';
END;
$$;
DROP TRIGGER IF EXISTS point_ledger_append_only ON public.point_ledger;
CREATE TRIGGER point_ledger_append_only
    BEFORE UPDATE OR DELETE ON public.point_ledger
    FOR EACH ROW EXECUTE FUNCTION public.point_ledger_append_only();
DROP TRIGGER IF EXISTS point_ledger_no_truncate ON public.point_ledger;
CREATE TRIGGER point_ledger_no_truncate
    BEFORE TRUNCATE ON public.point_ledger
    FOR EACH STATEMENT EXECUTE FUNCTION public.point_ledger_append_only();

-- point_rate_history_append_only: 設定の履歴の UPDATE・DELETE・TRUNCATE を常に拒む
CREATE OR REPLACE FUNCTION public.point_rate_history_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    RAISE EXCEPTION 'point_rate_history_append_only: 設定の履歴は追記のみです（%）', TG_OP USING ERRCODE = 'P0001';
END;
$$;
DROP TRIGGER IF EXISTS point_rate_history_append_only ON public.point_rate_history;
CREATE TRIGGER point_rate_history_append_only
    BEFORE UPDATE OR DELETE ON public.point_rate_history
    FOR EACH ROW EXECUTE FUNCTION public.point_rate_history_append_only();
DROP TRIGGER IF EXISTS point_rate_history_no_truncate ON public.point_rate_history;
CREATE TRIGGER point_rate_history_no_truncate
    BEFORE TRUNCATE ON public.point_rate_history
    FOR EACH STATEMENT EXECUTE FUNCTION public.point_rate_history_append_only();

-- ============================================================
-- 3. checkout_attempts・orders の列と CHECK
-- ============================================================
-- checkout_attempts の列:
--   points_used: この試行で使うポイント（100 単位。使わなければ 0）
--   point_state: none = 使わない／held = 確保中（口座から減らし済み）／consumed = 注文に確定／released = 口座に返却済み
--   points_member_id: 確保した会員（確保の時点で DB の中で snapshot の member_id から決める。終わりの状態では NULL）
--   reserved_at: 在庫とポイントを確保した日時（attempt_reserve_v2 が入れる。最終購入日と期限の起点。決済の直前の時刻）
ALTER TABLE public.checkout_attempts ADD COLUMN IF NOT EXISTS points_used integer NOT NULL DEFAULT 0;
ALTER TABLE public.checkout_attempts ADD COLUMN IF NOT EXISTS point_state text NOT NULL DEFAULT 'none';
ALTER TABLE public.checkout_attempts ADD COLUMN IF NOT EXISTS points_member_id uuid;
ALTER TABLE public.checkout_attempts ADD COLUMN IF NOT EXISTS reserved_at timestamptz;
-- 値の制約と不変条件（DROP してから作るので、何度流しても最新の定義になる。既存の行は既定値なので必ず満たす）
--   held → 在庫は reserved・使用数 > 0・会員あり／consumed → 在庫は sold・使用数 > 0・会員なし／
--   released → 在庫は released・使用数 > 0・会員なし／none → 使用数 0・会員なし
ALTER TABLE public.checkout_attempts DROP CONSTRAINT IF EXISTS checkout_attempts_point_state_check;
ALTER TABLE public.checkout_attempts ADD CONSTRAINT checkout_attempts_point_state_check
    CHECK (point_state IN ('none', 'held', 'consumed', 'released'));
ALTER TABLE public.checkout_attempts DROP CONSTRAINT IF EXISTS checkout_attempts_points_used_check;
ALTER TABLE public.checkout_attempts ADD CONSTRAINT checkout_attempts_points_used_check
    CHECK (points_used >= 0 AND points_used % 100 = 0);
ALTER TABLE public.checkout_attempts DROP CONSTRAINT IF EXISTS checkout_attempts_point_invariants_check;
ALTER TABLE public.checkout_attempts ADD CONSTRAINT checkout_attempts_point_invariants_check
    CHECK ((point_state <> 'none' OR (points_used = 0 AND points_member_id IS NULL))
       AND (point_state <> 'held' OR (stock_state = 'reserved' AND points_used > 0 AND points_member_id IS NOT NULL))
       AND (point_state <> 'consumed' OR (stock_state = 'sold' AND points_used > 0 AND points_member_id IS NULL))
       AND (point_state <> 'released' OR (stock_state = 'released' AND points_used > 0 AND points_member_id IS NULL)));
-- 確保中のポイントを持つ会員の試行を探す索引（退会・スイッチ OFF の前の確認に使う）
CREATE INDEX IF NOT EXISTS checkout_attempts_points_held_idx
    ON public.checkout_attempts (points_member_id) WHERE point_state = 'held';

-- orders の列:
--   points_used: 使ったポイント（値引きした額）／points_awarded: この注文で付与したポイント／
--   point_rate_bp: 付与に使った率（snapshot を確保した時点の値）
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS points_used integer NOT NULL DEFAULT 0;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS points_awarded integer NOT NULL DEFAULT 0;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS point_rate_bp integer NOT NULL DEFAULT 0;
-- 列の値の範囲（既存の行はすべて既定値の 0 なので、すぐに確かめて付ける）
ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_points_columns_check;
ALTER TABLE public.orders ADD CONSTRAINT orders_points_columns_check
    CHECK (points_used >= 0 AND points_used % 100 = 0 AND points_awarded >= 0 AND point_rate_bp BETWEEN 0 AND 1000);
-- 合計の式（total = subtotal - points_used + shipping_fee、使用は小計まで）の CHECK。
-- 合わない既存の注文があると、NOT VALID で付けても、total を変えない UPDATE（状態の変更・着払いの通知・order_cancel・
-- 退会の member_id = NULL）まで CHECK 違反で失敗するようになる。そのため、合わない注文が 1 件でもあれば
-- 例外で止めてトランザクションごと取り消し（何も変わらない）、0 件なら CHECK を付けてすぐ確かめた（VALID の）状態にする。
-- 前の版で NOT VALID のまま付いていたときは、ここで確かめ直す。
-- 確認の式は CHECK と同じ「total = subtotal - points_used + shipping_fee かつ points_used <= subtotal」にする。
--   初回: points_used 列はすぐ上の ADD COLUMN で既定値 0 として入るので、従来の「total = subtotal + shipping_fee」と同じ。
--   流し直し: ポイントを使った注文（total が使った分だけ小さい）があっても止まらない。
--   （この DO の時点では points_used 列は上の ADD COLUMN で必ずあるので、列の有無で式を分ける必要は無い）
DO $$
BEGIN
    -- 1. 合わない注文が 1 件でもあれば止める
    IF EXISTS (SELECT 1 FROM public.orders
               WHERE total <> subtotal - points_used + shipping_fee OR points_used > subtotal) THEN
        RAISE EXCEPTION '合計が「小計 - 使ったポイント + 送料」と合わない注文があります。流す前の確認 (前-1) の注文を確かめて直してから流してください';
    END IF;
    -- 2. 無ければ付ける（すぐ確かめる）。NOT VALID のまま付いていれば確かめる
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conname = 'orders_total_points_check' AND conrelid = 'public.orders'::regclass) THEN
        ALTER TABLE public.orders ADD CONSTRAINT orders_total_points_check
            CHECK (total = subtotal - points_used + shipping_fee AND points_used <= subtotal);
    ELSIF EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'orders_total_points_check' AND conrelid = 'public.orders'::regclass AND NOT convalidated) THEN
        ALTER TABLE public.orders VALIDATE CONSTRAINT orders_total_points_check;
    END IF;
END;
$$;

-- checkout_attempts_guard_points: ポイントの列（point_state・points_used・points_member_id・reserved_at）は
--   DB 関数の中（set_config('app.points_writer', 'on', true) したとき）だけ変えられる。
--   サーバー（service_role）の直接の UPDATE・INSERT で変えようとしたら拒む。確保中（held）の行の DELETE も拒む。
CREATE OR REPLACE FUNCTION public.checkout_attempts_guard_points()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    -- 1. DB 関数の中なら通す
    IF COALESCE(current_setting('app.points_writer', true), '') = 'on' THEN
        RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
    END IF;
    -- 2. 直接の操作: INSERT は既定値だけ、UPDATE はポイントの列を変えない、DELETE は確保中でない行だけ
    IF TG_OP = 'INSERT' THEN
        IF NEW.point_state <> 'none' OR NEW.points_used <> 0 OR NEW.points_member_id IS NOT NULL OR NEW.reserved_at IS NOT NULL THEN
            RAISE EXCEPTION 'checkout_attempts_guard_points: ポイントの列は DB 関数でだけ変えられます' USING ERRCODE = 'P0001';
        END IF;
        RETURN NEW;
    ELSIF TG_OP = 'UPDATE' THEN
        IF NEW.point_state IS DISTINCT FROM OLD.point_state OR NEW.points_used IS DISTINCT FROM OLD.points_used
           OR NEW.points_member_id IS DISTINCT FROM OLD.points_member_id OR NEW.reserved_at IS DISTINCT FROM OLD.reserved_at THEN
            RAISE EXCEPTION 'checkout_attempts_guard_points: ポイントの列は DB 関数でだけ変えられます' USING ERRCODE = 'P0001';
        END IF;
        RETURN NEW;
    END IF;
    IF OLD.point_state = 'held' THEN
        RAISE EXCEPTION 'checkout_attempts_guard_points: ポイントを確保中の試行は消せません' USING ERRCODE = 'P0001';
    END IF;
    RETURN OLD;
END;
$$;
DROP TRIGGER IF EXISTS checkout_attempts_guard_points ON public.checkout_attempts;
CREATE TRIGGER checkout_attempts_guard_points
    BEFORE INSERT OR UPDATE OR DELETE ON public.checkout_attempts
    FOR EACH ROW EXECUTE FUNCTION public.checkout_attempts_guard_points();

-- orders_guard_points_and_status: orders の次の変更を守る。
--   a. cancelled の注文の status は変えられない（常に拒む）
--   b. cancelled への変更は order_cancel の中（set_config('app.order_cancel', 'on', true) したとき）だけ許す
--   c. points_used・points_awarded・point_rate_bp は DB 関数の中（app.points_writer）だけで入れる・変える
CREATE OR REPLACE FUNCTION public.orders_guard_points_and_status()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
    -- DB 関数の中（ポイントの列を書いてよい）か
    v_writer boolean := COALESCE(current_setting('app.points_writer', true), '') = 'on';
BEGIN
    -- 1. INSERT: ポイントの列は 0 だけ（DB 関数の中なら値を入れてよい）
    IF TG_OP = 'INSERT' THEN
        IF NOT v_writer AND (NEW.points_used <> 0 OR NEW.points_awarded <> 0 OR NEW.point_rate_bp <> 0) THEN
            RAISE EXCEPTION 'orders_points_readonly: ポイントの列は DB 関数でだけ入れられます' USING ERRCODE = 'P0001';
        END IF;
        RETURN NEW;
    END IF;
    -- 2. cancelled からの status の変更は拒む
    IF OLD.status = 'cancelled' AND NEW.status IS DISTINCT FROM 'cancelled' THEN
        RAISE EXCEPTION 'order_cancelled_immutable: キャンセル済みの注文の状態は変えられません' USING ERRCODE = 'P0001';
    END IF;
    -- 3. cancelled への変更は order_cancel の中だけ
    IF NEW.status = 'cancelled' AND OLD.status IS DISTINCT FROM 'cancelled'
       AND COALESCE(current_setting('app.order_cancel', true), '') <> 'on' THEN
        RAISE EXCEPTION 'order_cancel_required: キャンセルは order_cancel で行ってください' USING ERRCODE = 'P0001';
    END IF;
    -- 4. ポイントの列は DB 関数の中だけ
    IF NOT v_writer AND (NEW.points_used IS DISTINCT FROM OLD.points_used OR NEW.points_awarded IS DISTINCT FROM OLD.points_awarded
                         OR NEW.point_rate_bp IS DISTINCT FROM OLD.point_rate_bp) THEN
        RAISE EXCEPTION 'orders_points_readonly: ポイントの列は DB 関数でだけ変えられます' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS orders_guard_points_and_status ON public.orders;
CREATE TRIGGER orders_guard_points_and_status
    BEFORE INSERT OR UPDATE ON public.orders
    FOR EACH ROW EXECUTE FUNCTION public.orders_guard_points_and_status();

-- ============================================================
-- 4. 台帳に書く内部関数（だれにも EXECUTE を与えない。SECURITY DEFINER の関数の中からだけ呼ぶ）
-- ============================================================
-- point_ledger_append: 台帳に 1 行追記し、口座の残高を同じ量だけ変える。
--   呼び出し側は、先に members（FOR SHARE か FOR UPDATE）を取ってから呼ぶ（ロック順）。口座はここで FOR UPDATE する。
--   引数: p_member_id = 会員、p_operation_key = 一意なキー、p_kind = 種類、p_delta = 増減（0 不可）、
--         p_reason = 調整の理由（adjust だけ）、p_actor_id = 調整した管理者（adjust だけ）
--   戻り値: 書いたあとの残高。同じ operation_key がすでにあれば何も変えず NULL（冪等）
--   例外: 口座が無い（P0002）・残高が安全な整数の範囲を超える（22003）・delta が 0 か NULL（22023）
CREATE OR REPLACE FUNCTION public.point_ledger_append(
    p_member_id uuid, p_operation_key text, p_kind text, p_delta bigint, p_reason text DEFAULT NULL, p_actor_id uuid DEFAULT NULL
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    -- 書く前の残高
    v_balance bigint;
    -- 書いたあとの残高
    v_after bigint;
    -- 台帳に入れた行の ID（同じキーがあって入らなければ NULL）
    v_id bigint;
BEGIN
    -- 1. 入力の確認
    IF p_delta IS NULL OR p_delta = 0 OR p_operation_key IS NULL THEN
        RAISE EXCEPTION 'point_ledger_append: delta と operation_key が必要です' USING ERRCODE = '22023';
    END IF;
    -- 2. 口座を FOR UPDATE で読む（呼び出し側がすでに持っていれば、そのまま通る）
    SELECT pa.balance INTO v_balance FROM public.point_accounts pa WHERE pa.member_id = p_member_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'point_ledger_append: 口座がありません' USING ERRCODE = 'P0002';
    END IF;
    -- 3. 同じキーがすでにあれば何もしない（再送で二重に書かない）
    IF EXISTS (SELECT 1 FROM public.point_ledger l WHERE l.operation_key = p_operation_key) THEN
        RETURN NULL;
    END IF;
    -- 4. 書いたあとの残高が安全な整数の範囲に収まるか
    v_after := v_balance + p_delta;
    IF v_after > 9007199254740991 OR v_after < -9007199254740991 THEN
        RAISE EXCEPTION 'point_ledger_append: 残高が上限を超えます' USING ERRCODE = '22003';
    END IF;
    -- 5. 台帳に追記し、残高を変える
    INSERT INTO public.point_ledger (member_id, operation_key, kind, delta, balance_after, reason, actor_id)
    VALUES (p_member_id, p_operation_key, p_kind, p_delta, v_after, p_reason, p_actor_id)
    ON CONFLICT (operation_key) DO NOTHING
    RETURNING id INTO v_id;
    IF v_id IS NULL THEN
        RETURN NULL;
    END IF;
    UPDATE public.point_accounts SET balance = v_after, updated_at = now() WHERE member_id = p_member_id;
    RETURN v_after;
END;
$$;

-- point_expire_if_due: 期限切れなら残高を失効させる（遅延の失効）。残高が正のときだけ（負の残高は失効させない）。
--   引数: p_member_id = 会員、p_at = 期限と比べる時刻（ふつうは now()。注文の保存では購入の時刻）
--   戻り値: 失効させたポイント数（何もしなければ 0。口座が無くても 0）
CREATE OR REPLACE FUNCTION public.point_expire_if_due(p_member_id uuid, p_at timestamptz)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    -- 口座の残高と期限
    v_balance bigint;
    v_expires timestamptz;
BEGIN
    -- 1. 口座を FOR UPDATE で読む
    SELECT pa.balance, pa.expires_at INTO v_balance, v_expires
    FROM public.point_accounts pa WHERE pa.member_id = p_member_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN 0;
    END IF;
    -- 2. 残高が正で期限を過ぎていれば、全額を失効として台帳に書く
    IF v_balance > 0 AND v_expires IS NOT NULL AND v_expires <= COALESCE(p_at, now()) THEN
        PERFORM public.point_ledger_append(p_member_id, 'expire:' || gen_random_uuid()::text, 'expire', -v_balance);
        RETURN v_balance;
    END IF;
    RETURN 0;
END;
$$;

-- point_release_hold: 確保中のポイントを口座に戻す（返却の全経路から呼ぶ）。
--   会員が退会済み（行が無い・withdrawn_at あり）か、口座が無い（退会で消えた）ときは口座に触れない（没収済み）。
--   返却では口座を INSERT しない。会員の行を FOR SHARE で取ってから口座を FOR UPDATE する（ロック順）。
--   引数: p_checkout_id・p_attempt_no = 確保した試行（台帳のキー release:<checkout_id>:<attempt_no> に使う）、
--         p_member_id = 確保した会員（points_member_id）、p_points = 戻すポイント
--   戻り値: 口座に戻したら true（同じキーで戻し済みのときも true）。退会済み・口座なし・0 以下なら false
CREATE OR REPLACE FUNCTION public.point_release_hold(p_checkout_id uuid, p_attempt_no integer, p_member_id uuid, p_points integer)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    -- 1. 戻すものが無ければ何もしない
    IF p_member_id IS NULL OR COALESCE(p_points, 0) <= 0 THEN
        RETURN false;
    END IF;
    -- 2. 有効な会員の行を FOR SHARE で取る（退会の FOR UPDATE と直列にする）。退会済みなら没収済みとして何もしない
    PERFORM 1 FROM public.members m WHERE m.user_id = p_member_id AND m.withdrawn_at IS NULL FOR SHARE;
    IF NOT FOUND THEN
        RETURN false;
    END IF;
    -- 3. 口座を FOR UPDATE で取る（無ければ戻さない。INSERT はしない）
    PERFORM 1 FROM public.point_accounts pa WHERE pa.member_id = p_member_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN false;
    END IF;
    -- 4. 期限切れなら先に失効させてから、確保した分を戻す（戻した分の期限は今の期限のまま。延ばさない）
    PERFORM public.point_expire_if_due(p_member_id, now());
    PERFORM public.point_ledger_append(p_member_id, 'release:' || p_checkout_id::text || ':' || p_attempt_no::text,
                                       'release', p_points);
    RETURN true;
END;
$$;

-- ============================================================
-- 5. 在庫の返却の内部関数（030 の版を、スキーマ付き・search_path 空に書き直す。動きは同じ）
-- ============================================================
-- attempt_restore_stock_items: 商品の行を ID の昇順にロックしてから、商品ごとの合計数量を在庫に足す。
--   引数: p_items = [{"product_id": uuid, "quantity": 数}, ...]（同じ商品が複数あれば合計する。行が無い商品は無視）
--   SECURITY DEFINER の関数（search_path が空）から呼ばれても動くよう、名前をスキーマ付きにした。
CREATE OR REPLACE FUNCTION public.attempt_restore_stock_items(p_items jsonb)
RETURNS void
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    -- 1. 対象の商品の行を ID の昇順にロックする
    PERFORM 1 FROM public.products
    WHERE id IN (SELECT (e->>'product_id')::uuid FROM jsonb_array_elements(p_items) AS e)
    ORDER BY id
    FOR UPDATE;
    -- 2. ロック済みの行へ、商品ごとの合計数量を加算する
    UPDATE public.products p SET stock = p.stock + s.quantity
    FROM (
        SELECT (e->>'product_id')::uuid AS product_id, sum((e->>'quantity')::integer) AS quantity
        FROM jsonb_array_elements(p_items) AS e
        GROUP BY 1
    ) AS s
    WHERE p.id = s.product_id;
END;
$$;

-- ============================================================
-- 6. 古い在庫の確保（attempt_reserve_stock）: ポイントを使う snapshot を断る 1 行だけを足す
-- ============================================================
-- 030 の版と同じ動き。ただし、snapshot の order.points_used が 0 でない・point_state が none でないときは false を返す
-- （ポイントを確保せずに在庫だけ確保して、値引きした額で決済されることを防ぐ。ポイントを使う注文は attempt_reserve_v2 を使う）。
CREATE OR REPLACE FUNCTION public.attempt_reserve_stock(p_checkout_id uuid, p_attempt_no integer, p_items jsonb)
RETURNS boolean
LANGUAGE plpgsql
AS $$
DECLARE
    -- 対象の試行の行
    a public.checkout_attempts%ROWTYPE;
    -- ループで取り出す商品 1 件
    it record;
    -- UPDATE が減らせた行数
    updated integer;
BEGIN
    -- 1. 試行の行を FOR UPDATE で読む（同じ試行の確保・返却・保存を直列にする）
    SELECT * INTO a FROM public.checkout_attempts WHERE checkout_id = p_checkout_id FOR UPDATE;
    IF NOT FOUND OR a.attempt_no IS DISTINCT FROM p_attempt_no OR a.status <> 'processing'
       OR a.snapshot IS NULL OR a.stock_state <> 'none' THEN
        RETURN false;
    END IF;
    -- 1-2. （041 で追加）ポイントを使う snapshot・ポイントの状態が none でない行は扱わない
    IF a.point_state <> 'none' OR COALESCE(NULLIF(a.snapshot->'order'->>'points_used', '')::integer, 0) <> 0 THEN
        RETURN false;
    END IF;
    IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
        RETURN false;
    END IF;
    -- 2. 全商品を減らす。失敗は例外にして、このブロックの変更をまとめて取り消す
    BEGIN
        FOR it IN
            SELECT (e->>'product_id')::uuid AS product_id, (e->>'quantity')::integer AS quantity
            FROM jsonb_array_elements(p_items) AS e
            ORDER BY 1
        LOOP
            IF it.quantity IS NULL OR it.quantity <= 0 THEN
                RAISE EXCEPTION 'bad quantity' USING ERRCODE = 'P0001';
            END IF;
            UPDATE public.products SET stock = stock - it.quantity
            WHERE id = it.product_id AND stock >= it.quantity;
            GET DIAGNOSTICS updated = ROW_COUNT;
            IF updated = 0 THEN
                RAISE EXCEPTION 'out of stock' USING ERRCODE = 'P0001';
            END IF;
        END LOOP;
    EXCEPTION WHEN raise_exception THEN
        RETURN false;
    END;
    -- 3. 確保中にする
    UPDATE public.checkout_attempts SET stock_state = 'reserved', updated_at = now() WHERE checkout_id = p_checkout_id;
    RETURN true;
END;
$$;

-- ============================================================
-- 7. attempt_reserve_v2: 在庫とポイントを一緒に確保する（両方取れるか、どちらも取れないか）
-- ============================================================
-- 引数: p_checkout_id = 購入の UUID、p_attempt_no = 試行の番号、p_points_to_use = 使うポイント（0 か 100 単位。NULL は 0）
--   商品と数量は、呼び出し側の入力ではなく、試行の行の snapshot の items から読む（返却と同じ数量を使う）。
--   snapshot の order には subtotal・shipping_fee・total と、使うときは points_used（= p_points_to_use）が入っていること。
--   member_id は snapshot の order.member_id から読み、有効な会員かを DB の中で確かめる（points_member_id に入れる）。
-- 戻り値: 1 行 (ok, reason, points_used, point_rate_bp)
--   ok = true・reason = 'ok': 確保した。points_used = 使ったポイント、point_rate_bp = 付与に使う率
--     （snapshot の order.point_rate_bp にも書き込む。スイッチ OFF・ゲストなら 0）
--   ok = false のとき（何も変えていない。失効の遅延処理で台帳に expire を書いたことだけは残る）:
--     'superseded'          行が無い・試行の番号が違う・status が processing でない・snapshot が無い・
--                           stock_state / point_state が none でない（ほかの要求に追い越された）
--     'invalid_items'       snapshot の items が空・数量が 1 未満
--     'invalid_points'      使うポイントが負・100 単位でない・snapshot の points_used と違う・小計を超える・
--                           合計が 1 円未満になる・snapshot の total が subtotal - points_used + shipping_fee と違う
--     'points_disabled'     ポイントを使うのに、スイッチ（point_settings.enabled）が OFF
--     'member_unavailable'  ポイントを使うのに、snapshot の会員が有効でない（無い・退会済み・uuid でない）
--     'points_insufficient' 残高が足りない（失効させたあとの残高で比べる）・口座が無い
--     'out_of_stock'        どれかの商品の在庫が足りない・商品が無い
-- 例外: snapshot の order が無い・金額が数でない（サーバーの誤り。呼び出し側が 500 にする）
-- ロック順: checkout_attempts → point_settings（FOR SHARE）→ members（FOR SHARE）→ point_accounts（FOR UPDATE）→ products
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
    IF v_points < 0 OR v_points % 100 <> 0 OR v_snap_points <> v_points OR v_points > v_subtotal
       OR v_total <> v_subtotal - v_points + v_shipping OR v_total < 1 THEN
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
-- 8. 返却の組み込み（引数・戻り値は 030・035 と同じ）
-- ============================================================
-- attempt_release_stock: stock_state が reserved のときだけ、在庫と（確保中なら）ポイントを戻して released にする。
--   引数・戻り値は 030 と同じ（戻したら true。reserved でない・試行の番号が違う・行が無い・snapshot が無いなら false）。
--   （041 で追加）ポイントを確保中（held）で、status が charged・completed（決済済み）なら、何も戻さず false
--   （支払い済みの注文の値引きを口座に戻さない。attempt_settle_charged_points で決着させる）。
--   ポイントを使わない試行（point_state = none）は 030 と同じ動き（status を見ない）。
--   戻す順: 会員 → 口座 → 商品（ロック順）。退会済みの会員なら口座に触れず released にする。
CREATE OR REPLACE FUNCTION public.attempt_release_stock(p_checkout_id uuid, p_attempt_no integer)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    -- 対象の試行の行
    a public.checkout_attempts%ROWTYPE;
BEGIN
    PERFORM set_config('app.points_writer', 'on', true);
    -- 1. 試行の行を FOR UPDATE で読み、戻してよい状態かを確かめる
    SELECT * INTO a FROM public.checkout_attempts WHERE checkout_id = p_checkout_id FOR UPDATE;
    IF NOT FOUND OR a.attempt_no IS DISTINCT FROM p_attempt_no OR a.stock_state <> 'reserved' OR a.snapshot IS NULL THEN
        RETURN false;
    END IF;
    -- 2. 決済済み（charged・completed）の試行の確保中のポイントは戻さない
    IF a.point_state = 'held' AND a.status IN ('charged', 'completed') THEN
        RETURN false;
    END IF;
    -- 3. 確保中のポイントを先に戻す（会員 → 口座の順にロック）
    IF a.point_state = 'held' THEN
        PERFORM public.point_release_hold(p_checkout_id, a.attempt_no, a.points_member_id, a.points_used);
    END IF;
    -- 4. 在庫を戻す（商品のロックはポイントのあと）
    PERFORM public.attempt_restore_stock_items(a.snapshot->'items');
    -- 5. 返却済みにし、個人情報を含む snapshot を消す
    UPDATE public.checkout_attempts
    SET stock_state = 'released',
        point_state = CASE WHEN point_state = 'held' THEN 'released' ELSE point_state END,
        points_member_id = NULL,
        snapshot = NULL,
        updated_at = now()
    WHERE checkout_id = p_checkout_id;
    RETURN true;
END;
$$;

-- attempt_advance: 次の試行へ進む（引数・戻り値・理由の条件は 030 と同じ）。
--   （041 で追加）在庫が reserved でポイントが確保中なら、在庫より先にポイントを戻す。
--   新しい試行では point_state = none・points_used = 0・points_member_id = NULL・reserved_at = NULL に戻す。
CREATE OR REPLACE FUNCTION public.attempt_advance(p_checkout_id uuid, p_attempt_no integer, p_reason text)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    -- 対象の試行の行
    a public.checkout_attempts%ROWTYPE;
    -- 新しい試行の番号
    v_next integer;
BEGIN
    PERFORM set_config('app.points_writer', 'on', true);
    -- 1. 試行の行を FOR UPDATE で読み、進めてよい状態かを確かめる
    SELECT * INTO a FROM public.checkout_attempts WHERE checkout_id = p_checkout_id FOR UPDATE;
    IF NOT FOUND OR a.attempt_no IS DISTINCT FROM p_attempt_no OR a.status NOT IN ('processing', 'uncertain', 'failed') THEN
        RETURN NULL;
    END IF;
    -- 2. 理由ごとの条件（030 と同じ）
    IF p_reason = 'no_square_order' THEN
        IF a.square_order_id IS NOT NULL OR a.square_payment_id IS NOT NULL OR a.status = 'failed' THEN
            RETURN NULL;
        END IF;
    ELSIF p_reason = 'failed' THEN
        IF a.status <> 'failed' THEN
            RETURN NULL;
        END IF;
    ELSIF p_reason IS DISTINCT FROM 'square_canceled' THEN
        RETURN NULL;
    END IF;
    -- 3. 在庫が確保中なら、ポイント → 在庫の順に戻す（snapshot が無いと数量が分からないので進めない）
    IF a.stock_state = 'reserved' THEN
        IF a.snapshot IS NULL THEN
            RETURN NULL;
        END IF;
        IF a.point_state = 'held' THEN
            PERFORM public.point_release_hold(p_checkout_id, a.attempt_no, a.points_member_id, a.points_used);
        END IF;
        PERFORM public.attempt_restore_stock_items(a.snapshot->'items');
    END IF;
    -- 4. 新しい試行にする（ポイントの列も初期化する）
    v_next := a.attempt_no + 1;
    UPDATE public.checkout_attempts
    SET attempt_no = v_next, status = 'processing', stock_state = 'none',
        point_state = 'none', points_used = 0, points_member_id = NULL, reserved_at = NULL,
        square_order_id = NULL, square_payment_id = NULL, snapshot = NULL, updated_at = now()
    WHERE checkout_id = p_checkout_id;
    RETURN v_next;
END;
$$;

-- attempt_seal_recovery: recover が「注文なし」と返した購入 ID を封鎖する（引数・戻り値・条件は 035 と同じ）。
--   封鎖するのは在庫が none・released の試行だけ。不変条件（held → 在庫 reserved）により、ポイントを確保中の試行は
--   ここに来ないが、念のため point_state = held なら封鎖しない（ポイントを持ったまま封鎖して戻せなくなるのを防ぐ）。
CREATE OR REPLACE FUNCTION public.attempt_seal_recovery(p_checkout_id uuid, p_attempt_no integer)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    -- 対象の試行の行
    a public.checkout_attempts%ROWTYPE;
BEGIN
    -- 1. 行が無いと判断した場合だけ封鎖行の挿入を試す
    IF p_attempt_no IS NULL THEN
        INSERT INTO public.checkout_attempts (checkout_id, fingerprint, attempt_no, status, stock_state)
        VALUES (p_checkout_id, '-', 1, 'blocked', 'none')
        ON CONFLICT (checkout_id) DO NOTHING;
        IF FOUND THEN RETURN true; END IF;
    END IF;
    -- 2. 先行処理に勝った場合以外は、同一試行の未決済確定状態だけを封鎖する
    SELECT * INTO a FROM public.checkout_attempts WHERE checkout_id = p_checkout_id FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
    IF a.status = 'blocked' THEN RETURN true; END IF;
    IF p_attempt_no IS NULL OR a.attempt_no <> p_attempt_no THEN RETURN false; END IF;
    IF a.point_state = 'held' THEN RETURN false; END IF;
    IF (a.status = 'failed' AND a.stock_state IN ('none', 'released'))
       OR (a.status IN ('processing', 'uncertain') AND a.stock_state = 'released') THEN
        UPDATE public.checkout_attempts SET status = 'blocked', fingerprint = '-', snapshot = NULL, updated_at = now()
        WHERE checkout_id = p_checkout_id;
        RETURN true;
    END IF;
    RETURN false;
END;
$$;

-- ============================================================
-- 9. attempt_save_order: 注文の保存（038 の版に、ポイントの確定・付与・返却を足す。引数・戻り値は同じ）
-- ============================================================
-- 038 からの変更点:
--   a. 新しく保存するとき（手順 3）:
--      - 使用数は checkout_attempts.points_used から読む。p_order の points_used（無ければ 0）と違えば例外。
--        使用数 > 0 なのに point_state が held でない（または 0 なのに held）も例外。
--      - 付与の率は試行の行の snapshot の order.point_rate_bp（無ければ 0）だけを使う。
--      - 有効な会員（FOR SHARE で取れた v_member_id）のときだけ付与する。points_member_id と違う会員なら例外。
--      - 会員のときは口座を（無ければ作って）FOR UPDATE し、購入の時刻（reserved_at）で失効を確かめてから、
--        付与（grant:<checkout_id>。0 なら台帳に書かない）と、最終購入日・期限（購入の時刻 + 1 年）の更新を行う。
--      - orders に points_used・points_awarded・point_rate_bp を入れる。試行を consumed（在庫は sold）にする。
--   b. 既存の注文を採用するとき（手順 7）: 在庫と一緒に、確保中のポイントを（在庫より先に）戻して released にする。
--      ただし試行が決済済み（charged・completed）でポイントを確保中なら、戻さずに例外で止める（何も変えない）。
--   c. SECURITY DEFINER・search_path 空・名前はスキーマ付きにした（台帳の内部関数を呼ぶため）。
-- 失効は購入の時刻（reserved_at）で確かめる。復旧（再送）が遅れて保存が期限のあとになっても、購入の時刻が期限の前なら
-- 失効させずに期限を延ばす。このため、確保と保存の間に切れるはずだった残高が、期限の延長で生き返ることがある
-- （復旧が遅れたときだけで、金額への影響は小さい）。
-- ポイントのキーが無い snapshot（古いサーバー・ポイントを使わない注文）は、使用 0・率 0 として 038 と同じ結果になる
-- （会員の注文なら、口座を作って最終購入日と期限を延ばすことだけが加わる。残高は変わらない）。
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
-- 10. order_cancel: 注文のキャンセル（付与の取り消し・使用の返却・status の変更を 1 トランザクションで）
-- ============================================================
-- 引数: p_order_id = 注文の ID
-- 戻り値: jsonb {"result": 結果, "points_revoked": 取り消した付与, "points_refunded": 返した使用}
--   result: 'cancelled'（今回キャンセルした）／'already_cancelled'（キャンセル済み。何も変えない）／'not_found'（注文が無い）
-- 量は台帳から探さず orders.points_awarded・points_used を元にする。checkout_id の無い注文・会員でない（退会済みを含む）
-- 注文はポイントに触れず status だけ変える。返したポイントの期限は今の期限のまま（延ばさない）。最終購入日は戻さない。
-- 付与の取り消しで残高が負になることがある（すでに使った分）。
-- 期限切れの口座は、取り消しと返却を先に行ってから失効させる（期限切れの付与分を負の残高として請求しないため）。
-- ロック順: 注文を読んで member_id を知る → members（FOR SHARE）→ point_accounts（FOR UPDATE）→ orders（FOR UPDATE）
--   → member_id が変わっていないか確かめ直す（変わっていれば 40001 の例外。呼び出し側が再試行する）
-- Square の返金はしない（管理画面に明記する。Square で返金したら、管理画面でもキャンセルする運用）。
CREATE OR REPLACE FUNCTION public.order_cancel(p_order_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    -- 注文の行
    o public.orders%ROWTYPE;
    -- 最初に読んだ注文の会員
    v_member_id uuid;
    -- FOR SHARE で取れた有効な会員（退会済みなら NULL）
    v_locked_member uuid;
    -- ポイントに触れるか（会員あり・checkout_id あり・付与か使用がある）
    v_touch_points boolean := false;
    -- 取り消した付与・返した使用
    v_revoked integer := 0;
    v_refunded integer := 0;
BEGIN
    PERFORM set_config('app.points_writer', 'on', true);
    -- 1. 注文を（ロックせずに）読み、会員を知る
    SELECT * INTO o FROM public.orders WHERE id = p_order_id;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('result', 'not_found', 'points_revoked', 0, 'points_refunded', 0);
    END IF;
    IF o.status = 'cancelled' THEN
        RETURN jsonb_build_object('result', 'already_cancelled', 'points_revoked', 0, 'points_refunded', 0);
    END IF;
    v_member_id := o.member_id;
    -- 2. 会員の行を FOR SHARE、口座を FOR UPDATE で取る（ポイントがある注文のときだけ口座を作る）
    IF v_member_id IS NOT NULL THEN
        SELECT m.user_id INTO v_locked_member FROM public.members m
        WHERE m.user_id = v_member_id AND m.withdrawn_at IS NULL FOR SHARE;
        IF v_locked_member IS NOT NULL AND o.checkout_id IS NOT NULL AND (o.points_awarded > 0 OR o.points_used > 0) THEN
            -- 口座を新しく作るときは期限を今から 1 年にする（使用の返却で残高が正になると「残高が正なら期限あり」の CHECK に
            -- 反するため。ふつうは確保・付与で口座ができているので、ここで作ることはまれ）
            INSERT INTO public.point_accounts (member_id, expires_at) VALUES (v_locked_member, now() + interval '1 year')
            ON CONFLICT (member_id) DO NOTHING;
            PERFORM 1 FROM public.point_accounts pa WHERE pa.member_id = v_locked_member FOR UPDATE;
            v_touch_points := true;
        END IF;
    END IF;
    -- 3. 注文を FOR UPDATE で読み直し、会員が変わっていないか・キャンセル済みでないかを確かめる
    SELECT * INTO o FROM public.orders WHERE id = p_order_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('result', 'not_found', 'points_revoked', 0, 'points_refunded', 0);
    END IF;
    IF o.member_id IS DISTINCT FROM v_member_id THEN
        RAISE EXCEPTION 'order_cancel: 注文の会員が変わりました。やり直してください' USING ERRCODE = '40001';
    END IF;
    IF o.status = 'cancelled' THEN
        RETURN jsonb_build_object('result', 'already_cancelled', 'points_revoked', 0, 'points_refunded', 0);
    END IF;
    -- 4. 付与を取り消し、使用を返す（台帳のキーで二重に書かない）。そのあとで期限切れなら失効させる
    IF v_touch_points THEN
        IF o.points_awarded > 0 THEN
            IF public.point_ledger_append(v_locked_member, 'revoke:' || o.checkout_id::text, 'revoke', -o.points_awarded) IS NOT NULL THEN
                v_revoked := o.points_awarded;
            END IF;
        END IF;
        IF o.points_used > 0 THEN
            IF public.point_ledger_append(v_locked_member, 'refund:' || o.checkout_id::text, 'refund', o.points_used) IS NOT NULL THEN
                v_refunded := o.points_used;
            END IF;
        END IF;
        PERFORM public.point_expire_if_due(v_locked_member, now());
    END IF;
    -- 5. status を cancelled にする（トリガーは、この印があるときだけ cancelled への変更を通す）
    PERFORM set_config('app.order_cancel', 'on', true);
    UPDATE public.orders SET status = 'cancelled' WHERE id = p_order_id;
    PERFORM set_config('app.order_cancel', 'off', true);
    RETURN jsonb_build_object('result', 'cancelled', 'points_revoked', v_revoked, 'points_refunded', v_refunded);
END;
$$;

-- ============================================================
-- 11. 管理者の手動調整・設定の変更・残高の読み取り
-- ============================================================
-- point_admin_adjust: 管理者が会員のポイントを増減する。
--   引数: p_member_id = 対象の会員、p_delta = 増減（1〜100,000 の正負。0 不可）、p_reason = 理由（前後の空白を除いて 1〜200 文字）、
--         p_operation_id = 操作の ID（画面が 1 回の操作ごとに作る UUID。再送で二重に調整しない）、p_actor_id = 管理者のユーザー ID
--   戻り値: jsonb
--     成功: {"ok": true, "result": "applied" | "duplicate", "balance": 調整後の残高}
--       duplicate = 同じ operation_id・同じ内容ですでに調整済み（何も変えない）
--     拒否: {"ok": false, "reason": 理由コード}（何も変えない。失効の遅延処理だけは残ることがある）
--       'invalid_input'（NULL がある）／'invalid_delta'（0・上限超え）／'invalid_reason'（理由が空・200 文字超え）／
--       'self_adjust'（自分自身）／'member_unavailable'（会員が無い・退会済み）／'target_admin'（対象が管理者）／
--       'operation_conflict'（同じ operation_id で内容が違う）／'insufficient_balance'（調整後の残高が 0 を下回る）
--   増やすとき、口座が無ければ作る。期限が無い・過ぎているなら、今から 1 年にする（期限の切れた口座に足すと、
--   すぐ失効してしまうため）。期限が残っていれば延ばさない。
--   ロック順: members（FOR SHARE）→ point_accounts（FOR UPDATE）
CREATE OR REPLACE FUNCTION public.point_admin_adjust(
    p_member_id uuid, p_delta integer, p_reason text, p_operation_id uuid, p_actor_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    -- 前後の空白を除いた理由
    v_reason text := btrim(p_reason);
    -- 台帳のキー
    v_key text;
    -- 同じキーの台帳の行（再送の確認に使う）
    v_existing public.point_ledger%ROWTYPE;
    -- 口座の残高と期限
    v_balance bigint;
    v_expires timestamptz;
BEGIN
    -- 1. 入力の確認
    IF p_member_id IS NULL OR p_delta IS NULL OR p_operation_id IS NULL OR p_actor_id IS NULL THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input');
    END IF;
    -- abs は使わない（p_delta = -2147483648 で abs が桁あふれの例外になるため）
    IF p_delta = 0 OR p_delta < -100000 OR p_delta > 100000 THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'invalid_delta');
    END IF;
    IF v_reason IS NULL OR length(v_reason) < 1 OR length(v_reason) > 200 THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'invalid_reason');
    END IF;
    IF p_actor_id = p_member_id THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'self_adjust');
    END IF;
    v_key := 'adjust:' || p_operation_id::text;
    -- 2. 有効な会員の行を FOR SHARE で取る（退会と直列にする）
    PERFORM 1 FROM public.members m WHERE m.user_id = p_member_id AND m.withdrawn_at IS NULL FOR SHARE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'member_unavailable');
    END IF;
    -- 3. 対象が管理者なら断る
    IF EXISTS (SELECT 1 FROM public.admin_users au WHERE au.user_id = p_member_id) THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'target_admin');
    END IF;
    -- 4. 口座を FOR UPDATE で取る（増やすときだけ、無ければ作る）
    IF p_delta > 0 THEN
        INSERT INTO public.point_accounts (member_id) VALUES (p_member_id) ON CONFLICT (member_id) DO NOTHING;
    END IF;
    SELECT pa.balance INTO v_balance FROM public.point_accounts pa WHERE pa.member_id = p_member_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'insufficient_balance');
    END IF;
    -- 5. 同じ operation_id の再送か（内容が同じなら何もせず duplicate、違えば operation_conflict）
    SELECT * INTO v_existing FROM public.point_ledger l WHERE l.operation_key = v_key;
    IF FOUND THEN
        IF v_existing.member_id = p_member_id AND v_existing.delta = p_delta
           AND v_existing.reason IS NOT DISTINCT FROM v_reason AND v_existing.actor_id IS NOT DISTINCT FROM p_actor_id THEN
            RETURN jsonb_build_object('ok', true, 'result', 'duplicate', 'balance', v_balance);
        END IF;
        RETURN jsonb_build_object('ok', false, 'reason', 'operation_conflict');
    END IF;
    -- 6. 期限切れなら先に失効させ、調整後の残高が 0 を下回らないかを確かめる（減らすときだけ）
    PERFORM public.point_expire_if_due(p_member_id, now());
    SELECT pa.balance, pa.expires_at INTO v_balance, v_expires FROM public.point_accounts pa WHERE pa.member_id = p_member_id;
    IF p_delta < 0 AND v_balance + p_delta < 0 THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'insufficient_balance');
    END IF;
    -- 7. 増やすとき、期限が無い・過ぎているなら今から 1 年にする（先に期限を入れないと、残高が正で期限なしの CHECK に反する）
    IF p_delta > 0 AND (v_expires IS NULL OR v_expires <= now()) THEN
        UPDATE public.point_accounts SET expires_at = now() + interval '1 year', updated_at = now() WHERE member_id = p_member_id;
    END IF;
    -- 8. 台帳に書く
    v_balance := public.point_ledger_append(p_member_id, v_key, 'adjust', p_delta, v_reason, p_actor_id);
    RETURN jsonb_build_object('ok', true, 'result', 'applied', 'balance', v_balance);
END;
$$;

-- point_set_rate: 付与率を変える（履歴に追記する）。これから確保する購入から新しい率が使われる（確保済みの snapshot は変わらない）。
--   引数: p_rate_bp = 新しい率（0〜1000）、p_actor_id = 変えた管理者のユーザー ID
--   戻り値: jsonb {"enabled": スイッチ, "rate_bp": 率, "changed": 変えたか（同じ値なら false で履歴も書かない）}
--   例外: 率が範囲外・NULL（22023）
CREATE OR REPLACE FUNCTION public.point_set_rate(p_rate_bp integer, p_actor_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    -- 設定の行
    s public.point_settings%ROWTYPE;
BEGIN
    -- 1. 入力の確認
    IF p_rate_bp IS NULL OR p_rate_bp < 0 OR p_rate_bp > 1000 OR p_actor_id IS NULL THEN
        RAISE EXCEPTION 'point_set_rate: 率は 0〜1000 です' USING ERRCODE = '22023';
    END IF;
    -- 2. 設定の行を FOR UPDATE で読む（無ければ作る）
    INSERT INTO public.point_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
    SELECT * INTO s FROM public.point_settings WHERE id = 1 FOR UPDATE;
    IF s.rate_bp = p_rate_bp THEN
        RETURN jsonb_build_object('enabled', s.enabled, 'rate_bp', s.rate_bp, 'changed', false);
    END IF;
    -- 3. 変えて、履歴に追記する
    UPDATE public.point_settings SET rate_bp = p_rate_bp, updated_at = now(), updated_by = p_actor_id WHERE id = 1;
    INSERT INTO public.point_rate_history (rate_bp, enabled, changed_by) VALUES (p_rate_bp, s.enabled, p_actor_id);
    RETURN jsonb_build_object('enabled', s.enabled, 'rate_bp', p_rate_bp, 'changed', true);
END;
$$;

-- point_set_enabled: 機能のスイッチを切り替える（履歴に追記する）。
--   引数: p_enabled = ON / OFF、p_actor_id = 切り替えた管理者のユーザー ID
--   戻り値: jsonb {"enabled", "rate_bp", "changed", "held_count": 今ポイントを確保中の試行の数}
--   OFF にしても、確保中のポイントの返却・確定・付与・キャンセルは動く（スイッチは新しい確保だけを止める）。
--   OFF にするときは held_count が 0 になるのを待つ手順を release-ops の手順書に書く。
CREATE OR REPLACE FUNCTION public.point_set_enabled(p_enabled boolean, p_actor_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    -- 設定の行
    s public.point_settings%ROWTYPE;
    -- 確保中の試行の数
    v_held bigint;
BEGIN
    -- 1. 入力の確認
    IF p_enabled IS NULL OR p_actor_id IS NULL THEN
        RAISE EXCEPTION 'point_set_enabled: 引数が足りません' USING ERRCODE = '22023';
    END IF;
    -- 2. 設定の行を FOR UPDATE で読む（無ければ作る）
    INSERT INTO public.point_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
    SELECT * INTO s FROM public.point_settings WHERE id = 1 FOR UPDATE;
    -- 3. 変わるときだけ変えて、履歴に追記する
    IF s.enabled IS DISTINCT FROM p_enabled THEN
        UPDATE public.point_settings SET enabled = p_enabled, updated_at = now(), updated_by = p_actor_id WHERE id = 1;
        INSERT INTO public.point_rate_history (rate_bp, enabled, changed_by) VALUES (s.rate_bp, p_enabled, p_actor_id);
    END IF;
    -- 4. 確保中の試行の数を数える（ロックしない）
    SELECT count(*) INTO v_held FROM public.checkout_attempts ca WHERE ca.point_state = 'held';
    RETURN jsonb_build_object('enabled', p_enabled, 'rate_bp', s.rate_bp,
                              'changed', s.enabled IS DISTINCT FROM p_enabled, 'held_count', v_held);
END;
$$;

-- point_get_balance: 会員の残高を読む（書かない）。期限切れで残高が正なら 0 を返す（失効は次に残高を変える関数が書く）。
--   引数: p_member_id = 会員
--   戻り値: 0 行（口座が無い）か 1 行 (balance = 使える残高（負のときはそのまま）, expires_at, last_purchase_at, expired = 期限切れか)
CREATE OR REPLACE FUNCTION public.point_get_balance(p_member_id uuid)
RETURNS TABLE (balance bigint, expires_at timestamptz, last_purchase_at timestamptz, expired boolean)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT CASE WHEN pa.balance > 0 AND pa.expires_at <= now() THEN 0 ELSE pa.balance END,
           pa.expires_at, pa.last_purchase_at,
           COALESCE(pa.balance > 0 AND pa.expires_at <= now(), false)
    FROM public.point_accounts pa
    WHERE pa.member_id = p_member_id;
$$;

-- ============================================================
-- 12. attempt_settle_charged_points: charged のまま止まった試行を手で決着させる（SQL Editor 専用）
-- ============================================================
-- 使う場面: 決済済み（status = charged）でポイントを確保中（held）のまま、お客様の再送の復旧が来ず、注文が保存されていない
--   とき。attempt_release_stock は charged の確保中のポイントを戻さないので、この関数で注文を保存して決着させる。
--   先に Square の管理画面で、この試行の支払い（square_payment_id）が完了していて返金されていないことを確かめる。
-- 引数: p_checkout_id・p_attempt_no = 試行
-- 戻り値: 1 行 (result, saved_order_id)
--   'settled'        snapshot の内容で注文を保存した（attempt_save_order と同じ処理。使用の確定・付与・期限の更新を含む）
--   'superseded'     行が無い・試行の番号が違う
--   'not_applicable' status が charged でない・ポイントが確保中でない・snapshot か支払い ID が無い
--   'order_exists'   この購入の注文がすでにある（手で作った注文など。何も変えない。中身を確かめて個別に直す）
-- 管理者が注文を手で作るのではなく、この関数で保存する（手で作ると合計の式の CHECK とポイントの列の守りに当たるため）。
-- 実行は SQL Editor（postgres）だけ。service_role にも EXECUTE を与えない。
-- 作業中の版（引数 3 つ）が残っていれば消す（本番には流していない）
DROP FUNCTION IF EXISTS public.attempt_settle_charged_points(uuid, integer, uuid);
CREATE OR REPLACE FUNCTION public.attempt_settle_charged_points(p_checkout_id uuid, p_attempt_no integer)
RETURNS TABLE (result text, saved_order_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
    -- 試行の行
    a public.checkout_attempts%ROWTYPE;
    -- attempt_save_order の結果
    v_saved uuid;
    v_created boolean;
BEGIN
    -- 1. 試行の行を FOR UPDATE で読み、charged・held・snapshot と支払い ID があるかを確かめる
    SELECT * INTO a FROM public.checkout_attempts WHERE checkout_id = p_checkout_id FOR UPDATE;
    IF NOT FOUND OR a.attempt_no IS DISTINCT FROM p_attempt_no THEN
        RETURN QUERY SELECT 'superseded'::text, NULL::uuid;
        RETURN;
    END IF;
    IF a.status <> 'charged' OR a.point_state <> 'held' OR a.snapshot IS NULL OR a.square_payment_id IS NULL THEN
        RETURN QUERY SELECT 'not_applicable'::text, NULL::uuid;
        RETURN;
    END IF;
    -- 2. この購入の注文がすでにあれば何もしない（attempt_save_order に渡すと、確保中のポイントを戻してしまうため）
    IF EXISTS (SELECT 1 FROM public.orders o WHERE o.checkout_id = p_checkout_id) THEN
        RETURN QUERY SELECT 'order_exists'::text, NULL::uuid;
        RETURN;
    END IF;
    -- 3. snapshot の内容（支払い ID を足す）で attempt_save_order を呼ぶ（同じトランザクション・同じロック順）
    SELECT s.saved_order_id, s.created INTO v_saved, v_created
    FROM public.attempt_save_order(
        p_checkout_id, p_attempt_no,
        (a.snapshot->'order') || jsonb_build_object('square_payment_id', a.square_payment_id),
        a.snapshot->'items'
    ) AS s;
    IF v_saved IS NULL OR NOT v_created THEN
        RAISE EXCEPTION 'attempt_settle_charged_points: 注文を保存できませんでした' USING ERRCODE = 'P0001';
    END IF;
    RETURN QUERY SELECT 'settled'::text, v_saved;
END;
$$;

-- ============================================================
-- 13. member_withdraw: 退会（038 の版に、口座と台帳の削除を足す。引数・戻り値は同じ）
-- ============================================================
-- 038 からの変更点:
--   - 管理者の確認のあと、口座を FOR UPDATE してから、台帳と口座を削除する（ポイントは没収。規約・退会画面に書く）。
--     すでに退会済みの再実行でも、残っていれば削除する。
--   - 台帳の追記のみのトリガーは、set_config('app.point_ledger_delete', 'on', true) の間だけ DELETE を通す。
--   - 台帳の DELETE 権限は service_role に無いので SECURITY DEFINER にした。
--   ポイントを確保中の試行（point_state = held）は残す。あとで返却されるときは、退会済みなので口座に触れずに released になる。
CREATE OR REPLACE FUNCTION public.member_withdraw(p_user_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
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
    -- 1-2. 管理者に登録済みなら、何も変えずに返す
    IF EXISTS (SELECT 1 FROM public.admin_users a WHERE a.user_id = p_user_id) THEN
        RETURN 'admin_account';
    END IF;
    -- 1-3. （041）口座を FOR UPDATE してから、台帳と口座を削除する（ポイントは没収）
    PERFORM 1 FROM public.point_accounts pa WHERE pa.member_id = p_user_id FOR UPDATE;
    PERFORM set_config('app.point_ledger_delete', 'on', true);
    DELETE FROM public.point_ledger WHERE member_id = p_user_id;
    PERFORM set_config('app.point_ledger_delete', 'off', true);
    DELETE FROM public.point_accounts WHERE member_id = p_user_id;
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

-- ============================================================
-- 14. 関数の実行権限
-- ============================================================
-- PostgreSQL は関数の実行権限を既定で PUBLIC に付け、Supabase は anon・authenticated・service_role にも付けるので、
-- いったん全部取り上げてから、サーバーが呼ぶものだけ service_role に付ける。
-- 内部関数・トリガーの関数・手で決着させる関数は、だれにも付けない（SECURITY DEFINER の関数と SQL Editor からだけ使う）。
REVOKE ALL ON FUNCTION public.point_ledger_append(uuid, text, text, bigint, text, uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.point_expire_if_due(uuid, timestamptz) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.point_release_hold(uuid, integer, uuid, integer) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.attempt_settle_charged_points(uuid, integer) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.point_ledger_append_only() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.point_rate_history_append_only() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.checkout_attempts_guard_points() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.orders_guard_points_and_status() FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.attempt_reserve_v2(uuid, integer, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.attempt_reserve_stock(uuid, integer, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.attempt_restore_stock_items(jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.attempt_release_stock(uuid, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.attempt_advance(uuid, integer, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.attempt_seal_recovery(uuid, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.attempt_save_order(uuid, integer, jsonb, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.order_cancel(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.point_admin_adjust(uuid, integer, text, uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.point_set_rate(integer, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.point_set_enabled(boolean, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.point_get_balance(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.member_withdraw(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.attempt_reserve_v2(uuid, integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.attempt_reserve_stock(uuid, integer, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.attempt_restore_stock_items(jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.attempt_release_stock(uuid, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.attempt_advance(uuid, integer, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.attempt_seal_recovery(uuid, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.attempt_save_order(uuid, integer, jsonb, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.order_cancel(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.point_admin_adjust(uuid, integer, text, uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.point_set_rate(integer, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.point_set_enabled(boolean, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.point_get_balance(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.member_withdraw(uuid) TO service_role;

COMMIT;
NOTIFY pgrst, 'reload schema';

-- ============================================================
-- 流したあとの確認（コメントを外して 1 つずつ実行する）
-- ============================================================
-- (1) 039 の古いものが無いか（2 つとも NULL・debt の行が 0 なら正しい）
-- SELECT to_regclass('public.point_pending_grants'), to_regprocedure('public.point_confirm_pending(uuid)');
-- SELECT count(*) FROM information_schema.columns
-- WHERE table_schema = 'public' AND ((table_name = 'point_accounts' AND column_name = 'debt')
--                                 OR (table_name = 'point_ledger' AND column_name = 'debt_offset'));
--
-- (2) 設定の初期値（1 行・enabled = false・rate_bp = 100 なら正しい。流し直しても変わらない）
-- SELECT * FROM public.point_settings;
--
-- (3) RLS（4 行とも true）と、service_role が SELECT だけか（service_role の行は SELECT の 4 行だけ・anon / authenticated は 0 行）
-- SELECT relname, relrowsecurity FROM pg_class
-- WHERE relnamespace = 'public'::regnamespace AND relname IN ('point_accounts', 'point_ledger', 'point_settings', 'point_rate_history');
-- SELECT table_name, grantee, privilege_type FROM information_schema.role_table_grants
-- WHERE table_schema = 'public' AND table_name IN ('point_accounts', 'point_ledger', 'point_settings', 'point_rate_history')
--   AND grantee IN ('anon', 'authenticated', 'service_role', 'PUBLIC') ORDER BY 1, 2, 3;
--
-- (4) 関数の権限（内部の 3 つと attempt_settle_charged_points は service_role も false。ほかは service_role だけ true）
--     と、SECURITY DEFINER・search_path（prosecdef と proconfig を見る）
-- SELECT p.oid::regprocedure AS fn, p.prosecdef, p.proconfig,
--        has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
--        has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec,
--        has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_exec
-- FROM pg_proc p
-- WHERE p.pronamespace = 'public'::regnamespace
--   AND p.proname IN ('point_ledger_append', 'point_expire_if_due', 'point_release_hold', 'attempt_reserve_v2',
--                     'attempt_reserve_stock', 'attempt_restore_stock_items', 'attempt_release_stock', 'attempt_advance',
--                     'attempt_seal_recovery', 'attempt_save_order', 'order_cancel', 'point_admin_adjust',
--                     'point_set_rate', 'point_set_enabled', 'point_get_balance', 'attempt_settle_charged_points',
--                     'member_withdraw')
-- ORDER BY 1;
--
-- (5) トリガー（6 行なら正しい）
-- SELECT tgrelid::regclass, tgname FROM pg_trigger
-- WHERE tgname IN ('point_ledger_append_only', 'point_ledger_no_truncate', 'point_rate_history_append_only',
--                  'point_rate_history_no_truncate', 'checkout_attempts_guard_points', 'orders_guard_points_and_status')
-- ORDER BY 1, 2;
--
-- (6) 合計の式の CHECK と列の範囲の CHECK が、確かめた状態で付いているか（2 行とも convalidated = true）
-- SELECT conname, convalidated FROM pg_constraint
-- WHERE conrelid = 'public.orders'::regclass AND conname IN ('orders_total_points_check', 'orders_points_columns_check');
--
-- (7) 点検: 残高 = 台帳の合計（0 行なら正しい）と、各会員の最新の balance_after = 残高（0 行なら正しい）
-- SELECT pa.member_id, pa.balance, COALESCE(sum(l.delta), 0) AS ledger_sum
-- FROM public.point_accounts pa LEFT JOIN public.point_ledger l ON l.member_id = pa.member_id
-- GROUP BY pa.member_id, pa.balance HAVING pa.balance <> COALESCE(sum(l.delta), 0);
-- SELECT pa.member_id, pa.balance, last.balance_after
-- FROM public.point_accounts pa
-- JOIN LATERAL (SELECT l.balance_after FROM public.point_ledger l WHERE l.member_id = pa.member_id
--               ORDER BY l.id DESC LIMIT 1) last ON true
-- WHERE last.balance_after <> pa.balance;
--
-- (8) 確保中のまま残っている試行（スイッチを OFF にする前・調査のときに見る。ふつうは決済中の数件だけ）
-- SELECT checkout_id, attempt_no, status, stock_state, points_used, updated_at
-- FROM public.checkout_attempts WHERE point_state = 'held' ORDER BY updated_at;
