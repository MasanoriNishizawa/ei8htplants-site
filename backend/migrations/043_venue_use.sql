-- 043: 会場（イベント）で、管理者が会員の QR 会員証を 1 回読み取る操作で、ポイントの「使用」と「付与」を同時に行う。
--
-- 作るもの・変えるもの:
--   1. point_ledger の制約の作り直し（種類に venue_use（会場での使用・delta < 0）・venue_use_refund（使用の戻し・delta > 0）を足す。
--      会場の 4 種類は actor_id 必須）
--   2. venue_point_grants に used_points（使ったポイント）を足し、CHECK を作り直す。書き換えを拒むトリガーの関数も作り直す
--   3. member_card_tokens に use_points（会員が自分のスマホで選んだ「使う量」）を足す
--   4. venue_use_config（使用の単位・使用つきトークンの有効時間の定数。042 の venue_point_config の戻り値の形は変えない）
--   5. member_issue_card_token_v2（会員証の発行。使う量 p_use_points を受ける。旧 member_issue_card_token は旧サーバー用に残す）
--   6. point_venue_resolve（引数・名前は 042 と同じ。応答に use_points を足す。recent に used_points を足す）
--   7. point_venue_settle（新しい関数。使用と付与を 1 トランザクションで確定する）
--   8. point_venue_grant（引数・名前は 042 と同じ。中身を point_venue_settle(..., 使用 0, ...) の呼び出しにする。
--      旧サーバーが使用つきのトークンで「付与だけ」を確定してしまわないようにするため。旧サーバーの撤去後に別番号で DROP する）
--   9. point_venue_revoke（引数・名前は 042 と同じ。使用の戻し venue_use_refund と付与の取り消し venue_revoke を
--      1 トランザクションで行う。応答に points_refunded を足す）
--  10. member_withdraw（中身は 042 の版と同じ。041 の版＋会場の記録の member_id を NULL にする処理。
--      041・042 を流し直したあとでも、043 だけを流し直せば 042 の版の退会に戻るように、043 にも入れる）
--
-- 前提: 038・041・042 を流し済みであること（無ければ最初で止まる。何も変わらない）。
--
-- 決めたこと（社長の決定・設計会議・セキュリティ担当の条件による）:
--   - 購入金額 A（円）、使用ポイント U、付与 P = floor((A − U) × rate_bp / 10000)。
--     U は 100 の倍数（0 も可）・U ≤ 残高・U ≤ A。全額をポイントで払ってもよい（会場に最低決済額はない）。
--   - 同意の取り方（案 B）: 会員が自分のスマホで U を選んでから QR を出す。トークンに U を結びつけ（member_card_tokens.use_points）、
--     確定の関数は「管理者が送る used_points = トークンの use_points」でなければ use_points_mismatch で断る。
--     付与だけ（U = 0）のトークンは 042 と同じ動き。使用つきのトークンの有効時間は 120 秒（付与だけは 300 秒のまま）。
--     会員証を作り直したら、同じ会員の古い「使用つき」のトークンを消す（付与だけのものは 042 のとおり残す）。
--   - 率が 0: U > 0 なら付与 0 で使用だけ確定してよい。U = 0 で P = 0 は 042 と同じく zero_points で断る。
--   - 台帳のキー: 使用 venue_use:<operation_id>／付与 venue:<operation_id>（042 と同じ）／
--                 付与の取り消し venue_revoke:<grant_id>（042 と同じ）／使用の戻し venue_use_refund:<grant_id>
--   - 書く順: venue_use（−U）→ 期限・最終購入日の延長 → venue_grant（+P。P > 0 のときだけ）
--   - 断る理由の確認（入力・冪等・イベント・設定・会員・自分自身と管理者・1 日の上限・ポイント 0・率の変更・
--     use_points_mismatch・残高）を全部終えてから、トークンを消し、そのあとで書き込む。書き込みのあとの食い違いは RETURN でなく
--     RAISE（トランザクションごと取り消す）。確認の前に書いてよいのは point_expire_if_due（期限切れの失効）だけ。
--   - ロック順（確定）: 勧告ロック（操作 ID → 管理者）→ point_settings（FOR SHARE）→ members（FOR SHARE）
--       → point_accounts（FOR UPDATE）→ point_expire_if_due → 残高 ≥ U を口座のロックの中で確かめる
--       → member_card_tokens の DELETE（0 行なら token_used）→ 台帳
--     オンラインの購入（attempt_reserve_v2: point_settings → members → point_accounts）・退会（members FOR UPDATE →
--     point_accounts → member_card_tokens）と同じ向きなので、デッドロックにならない。残高は resolve の値・画面の値を使わない。
--   - 冪等の比較に used_points を加える（違えば operation_conflict）。冪等の確認はトークンの確認より前（042 と同じ）。
--
-- 本番の順番: この SQL を流す → 末尾の確認用 SELECT で確かめる → サーバーをデプロイ → 画面を出す。
--   サーバーより先に流しても、古いサーバーの呼ぶ関数（point_venue_grant・point_venue_resolve・member_issue_card_token・
--   point_venue_revoke）は引数と、古いサーバーが読む応答の項目を変えていないので、そのまま動く。
--
-- 流し直しの順番（大切）:
--   041・042 を流し直したら、そのあとに必ずこの 043 も流し直す。038 → 041 → 042 → 043 の順に流す
--   （041 を流し直すと member_withdraw が 041 の版に、042 を流し直すと point_venue_resolve・point_venue_grant・
--   point_venue_revoke・トリガーの関数が 042 の版に戻るため）。
--   042 が使用の記録で止まる場合は 043 だけを流し直す: 会場での使用（venue_use）の台帳の行や used_points > 0 の監査の行が
--   できたあとは、042 は台帳の種類の CHECK・監査の表のポイントの CHECK に反して止まる（トランザクションごと取り消され、
--   何も変わらない）。043 は member_withdraw も含めて作り直すので、041 のあとに 043 だけを流せば、すべて 043 の版に戻る。
--
-- 鍵の待ち時間（lock_timeout）:
--   BEGIN の直後に SET LOCAL lock_timeout = '5s' を設定している。台帳（point_ledger）・監査の表・会員証のトークンの表の
--   ALTER TABLE は、COMMIT まで強い鍵（ACCESS EXCLUSIVE）をかける。ほかの処理（購入・会場の付与・会員証の表示など）が
--   表を使っていると、この 043 が鍵を待ち続け、そのうしろに並んだ処理も止まってしまう。そこで鍵が 5 秒で取れなければ
--   エラー（canceling statement due to lock timeout）で止め、トランザクション全体を取り消す（何も変わらない。データは壊れない）。
--   SET LOCAL なので、この設定はこのトランザクションの中だけで効く。失敗したら少し（数十秒〜数分）待ってから、
--   もう一度この SQL をはじめから流す（何度流しても同じ結果になる）。
--
-- 何度流しても同じ結果になる（ADD COLUMN IF NOT EXISTS・CREATE OR REPLACE・DROP ... IF EXISTS）。
--
-- ============================================================
-- 流す前の確認（コメントを外して実行する）
-- ============================================================
-- (前-1) 042 を流し済みか（3 つとも NULL でなければ正しい）
-- SELECT to_regclass('public.venue_point_grants'),
--        to_regprocedure('public.point_venue_grant(text, integer, integer, uuid, uuid, uuid)'),
--        to_regprocedure('public.point_venue_revoke(uuid, text, uuid)');
-- (前-2) 台帳の今の種類（hold・release・grant・revoke・refund・expire・adjust・venue_grant・venue_revoke と、
--        流し直しなら venue_use・venue_use_refund のどれかだけなら正しい。ほかがあれば止まる）
-- SELECT kind, count(*) FROM public.point_ledger GROUP BY 1 ORDER BY 1;
-- (前-3) 監査の表に、新しいポイントの CHECK に反する行が無いか（0 なら正しい。042 の行は points > 0 で式どおりなので満たす）
--        初めて流すときは used_points の列がまだ無いので、次の 1 つ目を使う。流し直しのときは 2 つ目を使う。
-- SELECT count(*) FROM public.venue_point_grants WHERE points <= 0 OR points <> (amount_yen::bigint * rate_bp / 10000);
-- SELECT count(*) FROM public.venue_point_grants
-- WHERE NOT (used_points >= 0 AND used_points % 100 = 0 AND used_points <= amount_yen
--            AND points >= 0 AND points = ((amount_yen - used_points)::bigint * rate_bp / 10000) AND (points > 0 OR used_points > 0));
-- (前-4) 表の持ち主が postgres か（relowner が postgres なら正しい）
-- SELECT relname, relowner::regrole FROM pg_class
-- WHERE relname IN ('point_ledger', 'point_accounts', 'members', 'member_card_tokens', 'venue_point_grants');

BEGIN;

-- 鍵が 5 秒で取れなければ止めて、全体を取り消す（先頭のコメント「鍵の待ち時間」を参照。このトランザクションの中だけ）
SET LOCAL lock_timeout = '5s';

-- 0. 前提の確認: 038・041・042 の表と関数が無ければ止める（何も変わらない）
DO $$
BEGIN
    IF to_regclass('public.members') IS NULL OR to_regclass('public.member_card_tokens') IS NULL THEN
        RAISE EXCEPTION '先に 038_members.sql を流してください（public.members・member_card_tokens がありません）';
    END IF;
    IF to_regclass('public.point_ledger') IS NULL OR to_regclass('public.point_accounts') IS NULL
       OR to_regclass('public.point_settings') IS NULL
       OR to_regprocedure('public.point_ledger_append(uuid, text, text, bigint, text, uuid)') IS NULL
       OR to_regprocedure('public.point_expire_if_due(uuid, timestamptz)') IS NULL THEN
        RAISE EXCEPTION '先に 041_points.sql を流してください（ポイントの表・関数がありません）';
    END IF;
    IF to_regclass('public.venue_point_grants') IS NULL
       OR to_regprocedure('public.venue_point_config()') IS NULL
       OR to_regprocedure('public.point_venue_revoke(uuid, text, uuid)') IS NULL THEN
        RAISE EXCEPTION '先に 042_venue_points.sql を流してください（会場の付与の表・関数がありません）';
    END IF;
    IF to_regclass('public.events') IS NULL OR to_regclass('public.admin_users') IS NULL THEN
        RAISE EXCEPTION 'public.events・public.admin_users がありません';
    END IF;
END;
$$;

-- ============================================================
-- 1. point_ledger の制約の作り直し（3 つをまとめて）
-- ============================================================
-- 種類: 042 の 9 種類に、venue_use（会場での使用）・venue_use_refund（会場での使用の戻し）を足す。
-- 符号: venue_use は減る（delta < 0）、venue_use_refund は増える（delta > 0）。
-- 会場の 4 種類（venue_grant・venue_revoke・venue_use・venue_use_refund）は、操作した管理者（actor_id）が必ず入る。
-- 今ある行（042 までの 9 種類）はすべて満たすので、すぐ確かめた（VALID の）状態で付ける。
-- 満たさない行があれば ADD CONSTRAINT が失敗し、トランザクションごと取り消す（何も変わらない）。
ALTER TABLE public.point_ledger DROP CONSTRAINT IF EXISTS point_ledger_kind_check;
ALTER TABLE public.point_ledger ADD CONSTRAINT point_ledger_kind_check
    CHECK (kind IN ('hold', 'release', 'grant', 'revoke', 'refund', 'expire', 'adjust',
                    'venue_grant', 'venue_revoke', 'venue_use', 'venue_use_refund'));
ALTER TABLE public.point_ledger DROP CONSTRAINT IF EXISTS point_ledger_delta_sign_check;
ALTER TABLE public.point_ledger ADD CONSTRAINT point_ledger_delta_sign_check
    CHECK ((kind IN ('grant', 'release', 'refund', 'venue_grant', 'venue_use_refund') AND delta > 0)
        OR (kind IN ('hold', 'revoke', 'expire', 'venue_revoke', 'venue_use') AND delta < 0)
        OR (kind = 'adjust' AND delta <> 0));
ALTER TABLE public.point_ledger DROP CONSTRAINT IF EXISTS point_ledger_venue_actor_check;
ALTER TABLE public.point_ledger ADD CONSTRAINT point_ledger_venue_actor_check
    CHECK (kind NOT IN ('venue_grant', 'venue_revoke', 'venue_use', 'venue_use_refund') OR actor_id IS NOT NULL);

-- ============================================================
-- 2. venue_point_grants: 使ったポイントの列と CHECK の作り直し
-- ============================================================
-- used_points: 会場での購入で使ったポイント（0 か 100 の倍数。購入金額 amount_yen 以下）。042 の行は 0（付与だけ）。
-- 列を足すだけなので、既存の行は書き換わらない（トリガーも動かない）。
ALTER TABLE public.venue_point_grants ADD COLUMN IF NOT EXISTS used_points integer NOT NULL DEFAULT 0;
-- 使ったポイントの CHECK（流し直しでも新しい定義になるよう、DROP してから付ける）
ALTER TABLE public.venue_point_grants DROP CONSTRAINT IF EXISTS venue_point_grants_used_points_check;
ALTER TABLE public.venue_point_grants ADD CONSTRAINT venue_point_grants_used_points_check
    CHECK (used_points >= 0 AND used_points % 100 = 0 AND used_points <= amount_yen);
-- ポイントの CHECK: 付与 = floor((金額 − 使用) × 率 / 10000)。付与が 0 でも使用があれば記録してよい
-- （率が 0 で使用だけ確定したとき）。付与も使用も 0 の行は入れない（042 と同じく、何も起きない操作を記録しない）。
ALTER TABLE public.venue_point_grants DROP CONSTRAINT IF EXISTS venue_point_grants_points_check;
ALTER TABLE public.venue_point_grants ADD CONSTRAINT venue_point_grants_points_check
    CHECK (points >= 0 AND points = ((amount_yen - used_points)::bigint * rate_bp / 10000) AND (points > 0 OR used_points > 0));

-- venue_point_grants_guard: 監査の表の書き換えを守る（042 の版に、used_points も「変えてはいけない列」に足す）。
--   a. DELETE・TRUNCATE は常に拒む
--   b. 取り消し（point_venue_revoke の中で set_config('app.venue_grant_revoke', 'on', true) したとき）:
--      取り消しの 3 列が NULL → 値あり になる UPDATE だけを許す（ほかの列は変えない）
--   c. 退会（member_withdraw の中で set_config('app.venue_grant_withdraw', 'on', true) したとき）:
--      member_id を NULL にする UPDATE だけを許す（ほかの列は変えない）
--   d. それ以外の UPDATE は拒む
CREATE OR REPLACE FUNCTION public.venue_point_grants_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
    -- 取り消しと member_id 以外の列（金額・使用・率・ポイントなど）が変わっていないか
    v_core_same boolean;
BEGIN
    -- 1. DELETE・TRUNCATE は拒む
    IF TG_OP <> 'UPDATE' THEN
        RAISE EXCEPTION 'venue_point_grants_guard: 会場の付与の記録は消せません（%）', TG_OP USING ERRCODE = 'P0001';
    END IF;
    v_core_same := (NEW.id, NEW.actor_id, NEW.event_id, NEW.amount_yen, NEW.used_points, NEW.rate_bp, NEW.points,
                    NEW.token_hash, NEW.operation_id, NEW.created_at)
                   IS NOT DISTINCT FROM
                   (OLD.id, OLD.actor_id, OLD.event_id, OLD.amount_yen, OLD.used_points, OLD.rate_bp, OLD.points,
                    OLD.token_hash, OLD.operation_id, OLD.created_at);
    -- 2. 取り消しの関数の中: 取り消しの列を NULL から値ありにする 1 回だけ
    IF COALESCE(current_setting('app.venue_grant_revoke', true), '') = 'on'
       AND v_core_same AND NEW.member_id IS NOT DISTINCT FROM OLD.member_id
       AND OLD.revoked_at IS NULL AND OLD.revoked_by IS NULL AND OLD.revoke_reason IS NULL
       AND NEW.revoked_at IS NOT NULL AND NEW.revoked_by IS NOT NULL AND NEW.revoke_reason IS NOT NULL THEN
        RETURN NEW;
    END IF;
    -- 3. 退会の関数の中: member_id を NULL にするだけ
    IF COALESCE(current_setting('app.venue_grant_withdraw', true), '') = 'on'
       AND v_core_same AND NEW.member_id IS NULL
       AND (NEW.revoked_at, NEW.revoked_by, NEW.revoke_reason) IS NOT DISTINCT FROM (OLD.revoked_at, OLD.revoked_by, OLD.revoke_reason) THEN
        RETURN NEW;
    END IF;
    -- 4. それ以外は拒む
    RAISE EXCEPTION 'venue_point_grants_guard: 会場の付与の記録は書き換えられません' USING ERRCODE = 'P0001';
END;
$$;
-- トリガーは 042 で作ってある（関数の中身だけを差し替える）。念のため作り直して、042 と同じ形にそろえる
DROP TRIGGER IF EXISTS venue_point_grants_guard ON public.venue_point_grants;
CREATE TRIGGER venue_point_grants_guard
    BEFORE UPDATE OR DELETE ON public.venue_point_grants
    FOR EACH ROW EXECUTE FUNCTION public.venue_point_grants_guard();
DROP TRIGGER IF EXISTS venue_point_grants_no_truncate ON public.venue_point_grants;
CREATE TRIGGER venue_point_grants_no_truncate
    BEFORE TRUNCATE ON public.venue_point_grants
    FOR EACH STATEMENT EXECUTE FUNCTION public.venue_point_grants_guard();

-- ============================================================
-- 3. member_card_tokens: 使う量の列
-- ============================================================
-- use_points: 会員が会員証の画面で選んだ「この QR で使うポイント」（0 か 100 の倍数）。0 は付与だけ（042 と同じ）。
-- 既存の行（付与だけのトークン）は 0 になる。行を書き換える経路は無い（発行の INSERT と、使い捨ての DELETE だけ）。
ALTER TABLE public.member_card_tokens ADD COLUMN IF NOT EXISTS use_points integer NOT NULL DEFAULT 0;
ALTER TABLE public.member_card_tokens DROP CONSTRAINT IF EXISTS member_card_tokens_use_points_check;
ALTER TABLE public.member_card_tokens ADD CONSTRAINT member_card_tokens_use_points_check
    CHECK (use_points >= 0 AND use_points % 100 = 0);

-- ============================================================
-- 4. venue_use_config: 会場での使用の定数（042 の venue_point_config の戻り値の形は変えない。旧関数が壊れないように別にする）
-- ============================================================
-- 戻り値: 1 行
--   use_unit: 使うポイントの単位（100 の倍数だけ使える）。バックエンドの VENUE_USE_UNIT と同じ値にする
--   use_token_ttl_seconds: 使用つきのトークンの有効時間の上限（秒）。バックエンドの CARD_TOKEN_USE_TTL_SECONDS と同じ値にする
--   grant_token_ttl_seconds: 付与だけのトークンの有効時間の上限（秒。038 の member_issue_card_token と同じ 600）
-- 単位を変えるときは、venue_point_grants_used_points_check・member_card_tokens_use_points_check の CHECK も合わせて作り直す。
CREATE OR REPLACE FUNCTION public.venue_use_config()
RETURNS TABLE (use_unit integer, use_token_ttl_seconds integer, grant_token_ttl_seconds integer)
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
    SELECT 100, 120, 600;
$$;

-- ============================================================
-- 5. member_issue_card_token_v2: 会員証のトークンの発行（使う量つき）
-- ============================================================
-- 038 の member_issue_card_token と同じく、有効な会員の行を FOR SHARE でロックして確かめてから、同じトランザクションで
-- トークンのハッシュを INSERT する（退会と同時でも、退会後にトークンが残らない）。
-- 038 からの変更点:
--   - 使う量 p_use_points を受け、トークンに結びつける（0 なら付与だけ。038 と同じ）
--   - 使う量が 1 以上なら、スイッチが ON か・100 の倍数か・残高が足りるかを確かめる（最終の判定は確定の関数が行う。
--     ここでは口座をロックしない。期限切れの残高は point_get_balance と同じく 0 として比べ、書かない）
--   - 使用つきのトークンの有効時間は 60〜120 秒に丸める（付与だけは 038 と同じ 60〜600 秒）
--   - 発行のたびに、この会員の「使用つき」の古いトークンを消す（付与だけのトークンは消さない。複数の端末で表示できる）
-- 引数: p_user_id = 検証済みトークンのユーザー ID、p_token_hash = 乱数の SHA-256（16 進 64 文字）、
--       p_ttl_seconds = 有効期限までの秒数（上の範囲に丸める）、p_use_points = 使うポイント（NULL は 0）
-- 戻り値: jsonb
--   成功: {"ok": true, "expires_at": 有効期限, "ttl_seconds": 丸めたあとの秒数, "use_points": 使う量}
--   拒否: {"ok": false, "reason": 理由コード}（何も変えない）
--     'member_withdrawn'     会員が無い・退会済み
--     'invalid_use_points'   使う量が負・100 の倍数でない
--     'points_disabled'      使う量が 1 以上なのに、スイッチが OFF（設定の行が無いときも）
--     'insufficient_balance' 使う量が今の残高（期限切れなら 0）を超える・口座が無い
-- 例外: ハッシュの形が違う（22023。バックエンドの誤りなので止める）
CREATE OR REPLACE FUNCTION public.member_issue_card_token_v2(
    p_user_id uuid, p_token_hash text, p_ttl_seconds integer, p_use_points integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    -- 定数（使用の単位と有効時間の上限）
    cfg record;
    -- 使う量（NULL は 0）
    v_use integer := COALESCE(p_use_points, 0);
    -- 設定のスイッチ
    v_enabled boolean;
    -- 今の残高（期限切れなら 0）
    v_balance bigint;
    -- 丸めたあとの有効時間（秒）と有効期限
    v_ttl integer;
    v_expires_at timestamptz;
BEGIN
    SELECT * INTO cfg FROM public.venue_use_config();
    -- 1. 有効な会員の行をロックして確かめる（無い・退会済みなら発行しない）
    PERFORM 1 FROM public.members m WHERE m.user_id = p_user_id AND m.withdrawn_at IS NULL FOR SHARE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'member_withdrawn');
    END IF;
    -- 2. ハッシュの形を確かめる（16 進 64 文字でなければ例外。バックエンドの誤りなので止める）
    IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION 'invalid token hash' USING ERRCODE = '22023';
    END IF;
    -- 3. 使う量の形を確かめる
    IF v_use < 0 OR v_use % cfg.use_unit <> 0 THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'invalid_use_points');
    END IF;
    -- 4. 使う量が 1 以上なら、スイッチと残高を確かめる（ロックしない。最終の判定は確定の関数が口座のロックの中で行う）
    IF v_use > 0 THEN
        SELECT s.enabled INTO v_enabled FROM public.point_settings s WHERE s.id = 1;
        IF NOT COALESCE(v_enabled, false) THEN
            RETURN jsonb_build_object('ok', false, 'reason', 'points_disabled');
        END IF;
        SELECT CASE WHEN pa.balance > 0 AND pa.expires_at <= now() THEN 0 ELSE pa.balance END INTO v_balance
        FROM public.point_accounts pa WHERE pa.member_id = p_user_id;
        IF COALESCE(v_balance, 0) < v_use THEN
            RETURN jsonb_build_object('ok', false, 'reason', 'insufficient_balance');
        END IF;
    END IF;
    -- 5. この人の期限切れのトークンと、使用つきの古いトークンを消す（付与だけのトークンは残す）
    DELETE FROM public.member_card_tokens WHERE user_id = p_user_id AND (expires_at < now() OR use_points > 0);
    -- 6. 有効時間を丸めて、新しいトークンを保存する
    IF v_use > 0 THEN
        v_ttl := LEAST(GREATEST(COALESCE(p_ttl_seconds, cfg.use_token_ttl_seconds), 60), cfg.use_token_ttl_seconds);
    ELSE
        v_ttl := LEAST(GREATEST(COALESCE(p_ttl_seconds, 300), 60), cfg.grant_token_ttl_seconds);
    END IF;
    v_expires_at := now() + make_interval(secs => v_ttl);
    INSERT INTO public.member_card_tokens (token_hash, user_id, expires_at, use_points)
    VALUES (p_token_hash, p_user_id, v_expires_at, v_use);
    RETURN jsonb_build_object('ok', true, 'expires_at', v_expires_at, 'ttl_seconds', v_ttl, 'use_points', v_use);
END;
$$;

-- ============================================================
-- 6. point_venue_resolve: QR のトークンから、確認用の表示に使う情報を返す（読み取りだけ。引数・名前は 042 と同じ）
-- ============================================================
-- 042 からの変更点:
--   - 応答に use_points（このトークンに結びついた使う量。0 は付与だけ）を足す
--   - recent の各行に used_points（その会場での操作で使ったポイント）を足す
-- ほかの項目と動き（トークンを消費しない・何も書かない・期限切れの残高は 0 として返す）は 042 と同じ。
-- 戻り値: jsonb
--   見つからない: {"found": false, "reason": "token_invalid" | "member_unavailable"}
--   見つかった:   {"found": true, "user_id", "name_initial", "email", "email_confirmed", "balance", "ttl_seconds",
--                  "enabled", "rate_bp", "use_points",
--                  "recent": [{"created_at", "amount_yen", "used_points", "points", "revoked"}]}
CREATE OR REPLACE FUNCTION public.point_venue_resolve(p_token_hash text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    -- 定数
    cfg record;
    -- トークンの持ち主・有効期限・使う量
    v_user_id uuid;
    v_expires timestamptz;
    v_use integer;
    -- 会員の名前と退会日時
    v_name text;
    v_withdrawn timestamptz;
    v_found_member boolean;
    -- 認証のメールと確認日時
    v_email text;
    v_confirmed timestamptz;
    -- 残高
    v_balance bigint := 0;
    -- 設定
    v_enabled boolean := false;
    v_rate integer := 0;
    -- 直近の会場での操作
    v_recent jsonb;
BEGIN
    SELECT * INTO cfg FROM public.venue_point_config();
    -- 1. ハッシュの形を確かめる（違えば見つからない扱い）
    IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
        RETURN jsonb_build_object('found', false, 'reason', 'token_invalid');
    END IF;
    -- 2. 期限内のトークンを読む（ロックしない）
    SELECT t.user_id, t.expires_at, t.use_points INTO v_user_id, v_expires, v_use
    FROM public.member_card_tokens t WHERE t.token_hash = p_token_hash AND t.expires_at > now();
    IF NOT FOUND THEN
        RETURN jsonb_build_object('found', false, 'reason', 'token_invalid');
    END IF;
    -- 3. 有効な会員かを確かめる
    SELECT true, m.name, m.withdrawn_at INTO v_found_member, v_name, v_withdrawn FROM public.members m WHERE m.user_id = v_user_id;
    IF v_found_member IS NULL OR v_withdrawn IS NOT NULL THEN
        RETURN jsonb_build_object('found', false, 'reason', 'member_unavailable');
    END IF;
    -- 4. メール（許可リストの確認用）・残高・設定・直近の会場での操作を読む
    SELECT u.email::text, u.email_confirmed_at INTO v_email, v_confirmed FROM auth.users u WHERE u.id = v_user_id;
    SELECT CASE WHEN pa.balance > 0 AND pa.expires_at <= now() THEN 0 ELSE pa.balance END INTO v_balance
    FROM public.point_accounts pa WHERE pa.member_id = v_user_id;
    SELECT s.enabled, s.rate_bp INTO v_enabled, v_rate FROM public.point_settings s WHERE s.id = 1;
    SELECT COALESCE(jsonb_agg(jsonb_build_object('created_at', g.created_at, 'amount_yen', g.amount_yen,
                                                 'used_points', g.used_points, 'points', g.points,
                                                 'revoked', g.revoked_at IS NOT NULL)
                              ORDER BY g.created_at DESC, g.id DESC), '[]'::jsonb)
    INTO v_recent
    FROM (SELECT * FROM public.venue_point_grants vg
          WHERE vg.member_id = v_user_id AND vg.created_at >= now() - cfg.recent_window
          ORDER BY vg.created_at DESC, vg.id DESC LIMIT 20) g;
    RETURN jsonb_build_object(
        'found', true,
        'user_id', v_user_id,
        'name_initial', NULLIF(left(btrim(COALESCE(v_name, '')), 1), ''),
        'email', v_email,
        'email_confirmed', v_confirmed IS NOT NULL,
        'balance', COALESCE(v_balance, 0),
        'ttl_seconds', GREATEST(ceil(extract(epoch FROM v_expires - now()))::integer, 0),
        'enabled', COALESCE(v_enabled, false),
        'rate_bp', COALESCE(v_rate, 0),
        'use_points', COALESCE(v_use, 0),
        'recent', v_recent
    );
END;
$$;

-- ============================================================
-- 7. point_venue_settle: 会場での使用と付与の確定（新しい関数）
-- ============================================================
-- 引数: p_token_hash = QR のトークンの SHA-256、p_amount_yen = 会場での購入金額 A（円）、
--       p_used_points = 使うポイント U（画面がトークンから受け取って管理者に見せた値。トークンの use_points と違えば断る）、
--       p_expected_points = 画面が確認に出した付与ポイント（floor((A − U) × 今の率 / 10000) と違えば rate_changed で断る）、
--       p_event_id = イベントの ID（任意）、p_operation_id = 操作の UUID（再送で二重に確定しない）、
--       p_actor_id = 操作する管理者のユーザー ID
-- 戻り値: jsonb
--   成功: {"ok": true, "result": "applied" | "duplicate", "amount_yen", "used_points", "points"（付与したポイント）,
--          "balance"（処理のあとの残高。duplicate で会員が退会済みなら null）, "grant_id", "name_initial"}
--     duplicate = 同じ operation_id・同じトークン・同じ金額・同じ使用・同じ管理者ですでに確定済み（何も変えない。
--     amount_yen・used_points・points は記録されている値。balance は今の残高）
--   拒否: {"ok": false, "reason": 理由コード}（何も変えない。期限切れの失効 expire を台帳に書いたことだけは残る）
--     'invalid_input'        NULL がある・ハッシュの形が違う・金額が 1 未満・使用が負か 100 の倍数でない・expected_points が負
--     'over_limit'           金額が 1 回の上限を超える
--     'use_exceeds_amount'   使用 U が金額 A を超える
--     'operation_conflict'   同じ operation_id で内容（トークン・金額・使用・管理者）が違う
--     'event_not_found'      event_id のイベントが無い
--     'points_disabled'      スイッチが OFF（設定の行が無いときも）
--     'token_invalid'        トークンが無い・期限切れ（使用済みで消えたものも含む）
--     'member_unavailable'   会員が無い・退会済み
--     'self_grant'           自分自身への操作
--     'target_admin'         対象が管理者（admin_users にいる）
--     'daily_limit'          この管理者の今日（日本時間）の金額 A の合計が上限を超える
--     'zero_points'          使用が 0 で、付与も 0（(A − U) × 率 < 10000。率が 0 のときも）
--     'rate_changed'         今の率で計算した付与が p_expected_points と違う
--     'use_points_mismatch'  p_used_points がトークンの use_points と違う（会員が選んだ量と違う）
--     'insufficient_balance' 残高（口座のロックの中で、失効させたあとの値）が U に足りない・口座が無い
--     'token_used'           確かめている間に、ほかの確定がこのトークンを使った・会員証が作り直されて消えた
-- 手順（ロック順: 勧告ロック → point_settings → members → point_accounts → member_card_tokens）:
--   1. 入力の確認  2. 勧告ロック（操作の ID → 管理者）  3. 冪等の確認（トークンの確認より前。トークンを使ったあとに
--   応答が失われて再送されたとき、「使用済み」と誤って返さないため）  4. イベント  5. 設定 FOR SHARE
--   6. トークンを読む（ロックしない）  7. 会員 FOR SHARE  8. 自分自身・管理者  9. 1 日の上限（金額 A の合計）
--   10. ポイント 0・率の変更  11. use_points_mismatch  12. 口座 FOR UPDATE・失効・残高 ≥ U
--   13. トークンを消す（使い捨て。0 行なら token_used）  14. 口座が無ければ作る（付与だけのとき）
--   15. venue_use（−U）→ 期限・最終購入日の延長 → venue_grant（+P）  16. 監査の表に 1 行
--   12 までに断る理由をすべて確かめる（断ったときにトークンを無駄にしない・書き込まない）。
--   13 のあとの食い違い（台帳のキーがすでにある）は RAISE でトランザクションごと取り消す。
CREATE OR REPLACE FUNCTION public.point_venue_settle(
    p_token_hash text, p_amount_yen integer, p_used_points integer, p_expected_points integer,
    p_event_id uuid, p_operation_id uuid, p_actor_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    -- 定数（金額の上限・1 日の上限・タイムゾーン）と、使用の定数（単位）
    cfg record;
    ucfg record;
    -- 同じ operation_id の既存の記録
    v_existing public.venue_point_grants%ROWTYPE;
    -- 設定（スイッチと率）
    v_enabled boolean;
    v_rate integer;
    -- トークンの持ち主・トークンに結びついた使う量・会員の名前（応答の name_initial に使う）
    v_member_id uuid;
    v_token_use integer;
    v_name text;
    -- 今日（日本時間）の始まりと、この管理者の今日の金額の合計
    v_day_start timestamptz;
    v_today bigint;
    -- 付与するポイント P
    v_points integer;
    -- 口座のロックの中で読んだ残高（失効させたあと）
    v_locked_balance bigint;
    -- 消したトークンの行数
    v_deleted integer;
    -- 購入の時刻（最終購入日・期限の起点）
    v_purchase_at timestamptz := now();
    -- 処理のあとの残高と、作った監査の行の ID
    v_balance bigint;
    v_grant_id uuid;
BEGIN
    SELECT * INTO cfg FROM public.venue_point_config();
    SELECT * INTO ucfg FROM public.venue_use_config();
    -- 1. 入力の確認
    IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' OR p_amount_yen IS NULL OR p_amount_yen < 1
       OR p_used_points IS NULL OR p_used_points < 0 OR p_used_points % ucfg.use_unit <> 0
       OR p_expected_points IS NULL OR p_expected_points < 0 OR p_operation_id IS NULL OR p_actor_id IS NULL THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input');
    END IF;
    IF p_amount_yen > cfg.max_amount_yen THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'over_limit');
    END IF;
    IF p_used_points > p_amount_yen THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'use_exceeds_amount');
    END IF;
    -- 2. 勧告ロック: 同じ操作の ID の同時の再送と、同じ管理者の同時の確定（1 日の合計の確認）を直列にする。
    --    取る順は常に「操作の ID → 管理者」（042 の付与と同じキー。会場の確定だけが取るので、ほかの関数とは食い違わない）
    PERFORM pg_advisory_xact_lock(hashtextextended('venue_point_op:' || p_operation_id::text, 0));
    PERFORM pg_advisory_xact_lock(hashtextextended('venue_point_actor:' || p_actor_id::text, 0));
    -- 3. 冪等の確認（同じ操作の ID がすでにあれば、内容が同じなら duplicate、違えば operation_conflict）
    SELECT * INTO v_existing FROM public.venue_point_grants g WHERE g.operation_id = p_operation_id;
    IF FOUND THEN
        IF v_existing.token_hash = p_token_hash AND v_existing.amount_yen = p_amount_yen
           AND v_existing.used_points = p_used_points AND v_existing.actor_id = p_actor_id THEN
            IF v_existing.member_id IS NOT NULL THEN
                SELECT CASE WHEN pa.balance > 0 AND pa.expires_at <= now() THEN 0 ELSE pa.balance END INTO v_balance
                FROM public.point_accounts pa WHERE pa.member_id = v_existing.member_id;
                SELECT m.name INTO v_name FROM public.members m WHERE m.user_id = v_existing.member_id;
            END IF;
            RETURN jsonb_build_object('ok', true, 'result', 'duplicate', 'amount_yen', v_existing.amount_yen,
                                      'used_points', v_existing.used_points, 'points', v_existing.points,
                                      'balance', v_balance, 'grant_id', v_existing.id,
                                      'name_initial', NULLIF(left(btrim(COALESCE(v_name, '')), 1), ''));
        END IF;
        RETURN jsonb_build_object('ok', false, 'reason', 'operation_conflict');
    END IF;
    -- 4. イベントの確認（指定があるときだけ）
    IF p_event_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.events e WHERE e.id = p_event_id) THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'event_not_found');
    END IF;
    -- 5. 設定を FOR SHARE で読む（確定の間に率・スイッチが変わらないようにする）。OFF・行なしなら断る
    SELECT s.enabled, s.rate_bp INTO v_enabled, v_rate FROM public.point_settings s WHERE s.id = 1 FOR SHARE;
    IF NOT FOUND OR NOT v_enabled THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'points_disabled');
    END IF;
    -- 6. 期限内のトークンを、ロックせずに読んで持ち主と使う量を知る
    SELECT t.user_id, t.use_points INTO v_member_id, v_token_use FROM public.member_card_tokens t
    WHERE t.token_hash = p_token_hash AND t.expires_at > now();
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'token_invalid');
    END IF;
    -- 7. 有効な会員の行を FOR SHARE で取る（退会の FOR UPDATE と直列にする）
    SELECT m.name INTO v_name FROM public.members m
    WHERE m.user_id = v_member_id AND m.withdrawn_at IS NULL FOR SHARE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'member_unavailable');
    END IF;
    -- 8. 自分自身・管理者への操作を断る（許可リストの管理者はバックエンドが先に確かめる）
    IF v_member_id = p_actor_id THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'self_grant');
    END IF;
    IF EXISTS (SELECT 1 FROM public.admin_users au WHERE au.user_id = v_member_id) THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'target_admin');
    END IF;
    -- 9. この管理者の今日（日本時間）の金額 A の合計（取り消した分は除く）が上限を超えないか（042 と同じ数え方）
    v_day_start := date_trunc('day', now() AT TIME ZONE cfg.time_zone) AT TIME ZONE cfg.time_zone;
    SELECT COALESCE(sum(g.amount_yen), 0) INTO v_today FROM public.venue_point_grants g
    WHERE g.actor_id = p_actor_id AND g.revoked_at IS NULL
      AND g.created_at >= v_day_start AND g.created_at < v_day_start + interval '1 day';
    IF v_today + p_amount_yen > cfg.daily_limit_yen THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'daily_limit');
    END IF;
    -- 10. 付与 P = floor((A − U) × 率 / 10000)。使用も付与も 0 なら zero_points、画面が出した値と違えば rate_changed
    v_points := ((p_amount_yen - p_used_points)::bigint * v_rate / 10000)::integer;
    IF v_points <= 0 AND p_used_points = 0 THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'zero_points');
    END IF;
    IF v_points <> p_expected_points THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'rate_changed');
    END IF;
    -- 11. 管理者が送った使用 U が、会員が選んでトークンに結びつけた量と同じか（同意の確認。案 B）
    IF v_token_use IS DISTINCT FROM p_used_points THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'use_points_mismatch');
    END IF;
    -- 12. 口座があれば FOR UPDATE で取り、期限切れなら失効させてから、使用 U に足りるかを確かめる
    --     （残高の判定は、このロックの中で読んだ値だけを使う。オンラインの確保 attempt_reserve_v2 とはこのロックで直列になる）。
    --     使用があるのに口座が無ければ、作らずに断る（断るときに書き込まない）
    PERFORM 1 FROM public.point_accounts pa WHERE pa.member_id = v_member_id FOR UPDATE;
    IF FOUND THEN
        PERFORM public.point_expire_if_due(v_member_id, v_purchase_at);
        SELECT pa.balance INTO v_locked_balance FROM public.point_accounts pa WHERE pa.member_id = v_member_id;
    END IF;
    IF p_used_points > 0 AND COALESCE(v_locked_balance, 0) < p_used_points THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'insufficient_balance');
    END IF;
    -- 13. トークンを消して使い捨てにする（同じトークンの同時の確定は、ここで行ロックを待ち、あとの方は 0 行になる）。
    --     使う量も条件に入れる（11 で確かめた量のトークンだけを消す）
    DELETE FROM public.member_card_tokens t
    WHERE t.token_hash = p_token_hash AND t.user_id = v_member_id AND t.expires_at > now()
      AND t.use_points = p_used_points;
    GET DIAGNOSTICS v_deleted = ROW_COUNT;
    IF v_deleted = 0 THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'token_used');
    END IF;
    -- ここから下は書き込み。食い違いは RETURN でなく RAISE にして、トークンの削除も含めて取り消す
    -- 14. 口座が無ければ作って FOR UPDATE する（付与だけで初めての会員のとき。使用があるときは 12 で口座があることを確かめ済み）
    INSERT INTO public.point_accounts (member_id) VALUES (v_member_id) ON CONFLICT (member_id) DO NOTHING;
    PERFORM 1 FROM public.point_accounts pa WHERE pa.member_id = v_member_id FOR UPDATE;
    -- 15-1. 使用を台帳に書く（−U）
    IF p_used_points > 0 THEN
        v_balance := public.point_ledger_append(v_member_id, 'venue_use:' || p_operation_id::text, 'venue_use',
                                                -p_used_points, NULL, p_actor_id);
        IF v_balance IS NULL THEN
            RAISE EXCEPTION 'point_venue_settle: 使用の台帳の記録がすでにあります' USING ERRCODE = 'P0001';
        END IF;
        IF v_balance < 0 THEN
            RAISE EXCEPTION 'point_venue_settle: 使用で残高が負になりました' USING ERRCODE = 'P0001';
        END IF;
    END IF;
    -- 15-2. 最終購入日と期限を延ばす（042 の付与・attempt_save_order の 5-1 と同じ式。付与の前に入れないと、
    --       新しい口座に付与したとき「残高が正なら期限あり」の CHECK に反する）
    UPDATE public.point_accounts
    SET last_purchase_at = GREATEST(COALESCE(last_purchase_at, v_purchase_at), v_purchase_at),
        expires_at = GREATEST(COALESCE(expires_at, v_purchase_at + interval '1 year'), v_purchase_at + interval '1 year'),
        updated_at = now()
    WHERE member_id = v_member_id;
    -- 15-3. 付与を台帳に書く（+P。P > 0 のときだけ）
    IF v_points > 0 THEN
        v_balance := public.point_ledger_append(v_member_id, 'venue:' || p_operation_id::text, 'venue_grant',
                                                v_points, NULL, p_actor_id);
        IF v_balance IS NULL THEN
            RAISE EXCEPTION 'point_venue_settle: 付与の台帳の記録がすでにあります' USING ERRCODE = 'P0001';
        END IF;
    END IF;
    -- 16. 監査の表に 1 行入れる
    INSERT INTO public.venue_point_grants (member_id, actor_id, event_id, amount_yen, used_points, rate_bp, points,
                                           token_hash, operation_id)
    VALUES (v_member_id, p_actor_id, p_event_id, p_amount_yen, p_used_points, v_rate, v_points, p_token_hash, p_operation_id)
    RETURNING id INTO v_grant_id;
    RETURN jsonb_build_object('ok', true, 'result', 'applied', 'amount_yen', p_amount_yen, 'used_points', p_used_points,
                              'points', v_points, 'balance', v_balance, 'grant_id', v_grant_id,
                              'name_initial', NULLIF(left(btrim(COALESCE(v_name, '')), 1), ''));
END;
$$;

-- ============================================================
-- 8. point_venue_grant: 042 の付与（旧サーバー用。引数・名前は 042 と同じ）
-- ============================================================
-- 中身を point_venue_settle の「使用 0」の呼び出しにする。動きは 042 と同じ（付与だけのトークンなら同じ結果）だが、
-- 使用つきのトークン（use_points > 0）は use_points_mismatch で断る（042 のままだと、旧サーバー・旧画面から
-- 使用つきの QR を読んだとき、会員が選んだ使用をせずに付与だけを確定してトークンを消してしまうため）。
-- 旧サーバーは use_points_mismatch を知らないので 503 になる（確定しない。安全な側に倒れる）。
-- 応答には 042 の項目（ok・result・points・balance・grant_id・name_initial）がすべて入る（amount_yen・used_points が増えるだけ）。
-- 新しいサーバーは point_venue_settle を呼ぶ。旧サーバーがいなくなったら、別の番号のマイグレーションで DROP する。
CREATE OR REPLACE FUNCTION public.point_venue_grant(
    p_token_hash text, p_amount_yen integer, p_expected_points integer, p_event_id uuid, p_operation_id uuid, p_actor_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    -- 1. 使用 0 として確定の関数に任せる（冪等・上限・率・トークンの使い捨てはすべて point_venue_settle の中）
    RETURN public.point_venue_settle(p_token_hash, p_amount_yen, 0, p_expected_points, p_event_id, p_operation_id, p_actor_id);
END;
$$;

-- ============================================================
-- 9. point_venue_revoke: 会場での確定の取り消し（引数・名前は 042 と同じ）
-- ============================================================
-- 042 からの変更点:
--   - 使用があった（used_points > 0）なら、先に使用の戻し（venue_use_refund。+U。キー venue_use_refund:<grant_id>）を書き、
--     次に付与の取り消し（venue_revoke。−P。キー venue_revoke:<grant_id>。P > 0 のときだけ）を書く。
--     書くべきものがすべて書けたときだけ取り消しを記録する。台帳のキーがすでにある（食い違い）なら RAISE（全体を取り消す）。
--   - 順は「戻し → 取り消し → point_expire_if_due」（order_cancel と同じく、期限切れの付与分を負の残高として請求しない）。
--   - 応答に points_refunded（戻した使用）を足す。
--   - 口座を作るとき（ふつうは無い）は期限を今から 1 年にする（使用の戻しで残高が正になると「残高が正なら期限あり」の
--     CHECK に反するため。order_cancel と同じ）。
-- 引数: p_grant_id = 記録の ID、p_reason = 理由（前後の空白を除いて 1〜200 文字）、p_actor_id = 取り消す管理者
-- 戻り値: jsonb
--   成功: {"ok": true, "result": "revoked" | "duplicate", "points_revoked", "points_refunded", "balance"}
--     duplicate = すでに取り消し済み（何も変えない。points_revoked・points_refunded は 0、balance は今の残高か null）
--   拒否: {"ok": false, "reason": 理由コード}（何も変えない）
--     'invalid_input'／'invalid_reason'／'not_found'／'revoke_expired'（24 時間を過ぎた）／'member_unavailable'（退会済み）
-- 取り消しで残高が負になるのは 042 と同じく認める（すでに使った分）。延ばした期限・最終購入日は戻さない。
-- 管理者ならだれでも取り消せる。
-- ロック順（042・order_cancel と同じ）: 記録を読んで会員を知る → members（FOR SHARE）→ point_accounts（FOR UPDATE）
--   → 記録（FOR UPDATE）→ 会員が変わっていないか確かめ直す
CREATE OR REPLACE FUNCTION public.point_venue_revoke(p_grant_id uuid, p_reason text, p_actor_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    -- 定数
    cfg record;
    -- 前後の空白を除いた理由
    v_reason text := btrim(p_reason);
    -- 監査の行
    g public.venue_point_grants%ROWTYPE;
    -- 最初に読んだ会員
    v_member_id uuid;
    -- 取り消しのあとの残高
    v_balance bigint;
    -- 取り消した付与・戻した使用
    v_revoked integer := 0;
    v_refunded integer := 0;
BEGIN
    SELECT * INTO cfg FROM public.venue_point_config();
    -- 1. 入力の確認
    IF p_grant_id IS NULL OR p_actor_id IS NULL THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input');
    END IF;
    IF v_reason IS NULL OR length(v_reason) < 1 OR length(v_reason) > 200 THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'invalid_reason');
    END IF;
    -- 2. 監査の行を（ロックせずに）読み、会員を知る。取り消し済みなら duplicate
    SELECT * INTO g FROM public.venue_point_grants WHERE id = p_grant_id;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'not_found');
    END IF;
    IF g.revoked_at IS NOT NULL THEN
        IF g.member_id IS NOT NULL THEN
            SELECT pa.balance INTO v_balance FROM public.point_accounts pa WHERE pa.member_id = g.member_id;
        END IF;
        RETURN jsonb_build_object('ok', true, 'result', 'duplicate', 'points_revoked', 0, 'points_refunded', 0,
                                  'balance', v_balance);
    END IF;
    IF g.created_at <= now() - cfg.revoke_window THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'revoke_expired');
    END IF;
    v_member_id := g.member_id;
    IF v_member_id IS NULL THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'member_unavailable');
    END IF;
    -- 3. 有効な会員の行を FOR SHARE で取る（退会と直列にする）
    PERFORM 1 FROM public.members m WHERE m.user_id = v_member_id AND m.withdrawn_at IS NULL FOR SHARE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'member_unavailable');
    END IF;
    -- 4. 口座を FOR UPDATE で取る（確定のときに必ず作っている。無ければ期限を今から 1 年にして作る）
    INSERT INTO public.point_accounts (member_id, expires_at) VALUES (v_member_id, now() + interval '1 year')
    ON CONFLICT (member_id) DO NOTHING;
    PERFORM 1 FROM public.point_accounts pa WHERE pa.member_id = v_member_id FOR UPDATE;
    -- 5. 監査の行を FOR UPDATE で読み直し、会員が変わっていないか・取り消し済みでないかを確かめる
    SELECT * INTO g FROM public.venue_point_grants WHERE id = p_grant_id FOR UPDATE;
    IF g.member_id IS DISTINCT FROM v_member_id THEN
        RAISE EXCEPTION 'point_venue_revoke: 付与の会員が変わりました。やり直してください' USING ERRCODE = '40001';
    END IF;
    IF g.revoked_at IS NOT NULL THEN
        SELECT pa.balance INTO v_balance FROM public.point_accounts pa WHERE pa.member_id = v_member_id;
        RETURN jsonb_build_object('ok', true, 'result', 'duplicate', 'points_revoked', 0, 'points_refunded', 0,
                                  'balance', v_balance);
    END IF;
    -- 6-1. 使用を戻す（+U）。キーがすでにあれば食い違いなので全体を取り消す
    IF g.used_points > 0 THEN
        IF public.point_ledger_append(v_member_id, 'venue_use_refund:' || p_grant_id::text, 'venue_use_refund',
                                      g.used_points, NULL, p_actor_id) IS NULL THEN
            RAISE EXCEPTION 'point_venue_revoke: 使用の戻しの台帳の記録がすでにあります' USING ERRCODE = 'P0001';
        END IF;
        v_refunded := g.used_points;
    END IF;
    -- 6-2. 付与を取り消す（−P。P > 0 のときだけ）。キーがすでにあれば食い違いなので全体を取り消す
    IF g.points > 0 THEN
        IF public.point_ledger_append(v_member_id, 'venue_revoke:' || p_grant_id::text, 'venue_revoke',
                                      -g.points, NULL, p_actor_id) IS NULL THEN
            RAISE EXCEPTION 'point_venue_revoke: 付与の取り消しの台帳の記録がすでにあります' USING ERRCODE = 'P0001';
        END IF;
        v_revoked := g.points;
    END IF;
    -- 6-3. そのあとで期限切れなら失効させる
    PERFORM public.point_expire_if_due(v_member_id, now());
    -- 7. 監査の行に取り消しを記録する（トリガーは、この印があるときだけ 1 回の取り消しを通す）
    PERFORM set_config('app.venue_grant_revoke', 'on', true);
    UPDATE public.venue_point_grants
    SET revoked_at = now(), revoked_by = p_actor_id, revoke_reason = v_reason
    WHERE id = p_grant_id;
    PERFORM set_config('app.venue_grant_revoke', 'off', true);
    SELECT pa.balance INTO v_balance FROM public.point_accounts pa WHERE pa.member_id = v_member_id;
    RETURN jsonb_build_object('ok', true, 'result', 'revoked', 'points_revoked', v_revoked, 'points_refunded', v_refunded,
                              'balance', v_balance);
END;
$$;

-- ============================================================
-- 10. member_withdraw: 退会（中身は 042 の版と同じ。引数・戻り値も同じ）
-- ============================================================
-- 041 の版に、会場の記録（venue_point_grants）の member_id を NULL にする処理を足したもの（042 で決めた内容のまま）。
-- 043 では動きを変えない。043 にも入れる理由: 使用の記録ができたあとは 042 を流し直せない（CHECK で止まる）ので、
-- 041 を流し直して member_withdraw が 041 の版に戻ったときでも、043 だけを流し直せば会場の記録を外す版に戻るようにするため。
-- 使用つきの記録（used_points > 0）も同じく member_id を NULL にする（金額・使用・付与・管理者・日時は残す）。
-- 監査の表のトリガー（venue_point_grants_guard）は、set_config('app.venue_grant_withdraw', 'on', true) の間だけ、この UPDATE を通す。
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
    -- 1-4. （042）会場の付与の記録から会員との結びつきを外す（金額などの記録は残す）
    PERFORM set_config('app.venue_grant_withdraw', 'on', true);
    UPDATE public.venue_point_grants SET member_id = NULL WHERE member_id = p_user_id;
    PERFORM set_config('app.venue_grant_withdraw', 'off', true);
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
-- 11. 関数の実行権限
-- ============================================================
-- いったん全部取り上げてから、サーバーが呼ぶものだけ service_role に付ける。
-- 定数の関数・トリガーの関数は、だれにも付けない（SECURITY DEFINER の関数の中からだけ使う）。
-- member_withdraw も作り直したので、042 と同じく service_role にだけ付け直す。
REVOKE ALL ON FUNCTION public.venue_point_grants_guard() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.venue_use_config() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.member_issue_card_token_v2(uuid, text, integer, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.point_venue_resolve(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.point_venue_settle(text, integer, integer, integer, uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.point_venue_grant(text, integer, integer, uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.point_venue_revoke(uuid, text, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.member_withdraw(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.member_issue_card_token_v2(uuid, text, integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.point_venue_resolve(text) TO service_role;
GRANT EXECUTE ON FUNCTION public.point_venue_settle(text, integer, integer, integer, uuid, uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.point_venue_grant(text, integer, integer, uuid, uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.point_venue_revoke(uuid, text, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.member_withdraw(uuid) TO service_role;

COMMIT;
NOTIFY pgrst, 'reload schema';

-- ============================================================
-- 流したあとの確認（コメントを外して 1 つずつ実行する）
-- ============================================================
-- (1) 台帳の制約が新しい定義で、確かめた状態か（3 行とも convalidated = true。kind_check に venue_use・venue_use_refund が入っている）
-- SELECT conname, convalidated, pg_get_constraintdef(oid) FROM pg_constraint
-- WHERE conrelid = 'public.point_ledger'::regclass
--   AND conname IN ('point_ledger_kind_check', 'point_ledger_delta_sign_check', 'point_ledger_venue_actor_check');
--
-- (2) 列ができたか（2 行。venue_point_grants.used_points・member_card_tokens.use_points が integer・NOT NULL・既定 0）
-- SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns
-- WHERE table_schema = 'public'
--   AND ((table_name = 'venue_point_grants' AND column_name = 'used_points')
--     OR (table_name = 'member_card_tokens' AND column_name = 'use_points'));
--
-- (3) 監査の表・トークンの表の CHECK（3 行とも convalidated = true。points_check に used_points が入っている）
-- SELECT conrelid::regclass, conname, convalidated, pg_get_constraintdef(oid) FROM pg_constraint
-- WHERE conname IN ('venue_point_grants_points_check', 'venue_point_grants_used_points_check', 'member_card_tokens_use_points_check');
--
-- (4) 関数の権限（member_issue_card_token_v2・point_venue_resolve・point_venue_settle・point_venue_grant・point_venue_revoke・
--     member_withdraw は
--     service_role だけ true。venue_use_config・venue_point_grants_guard はすべて false。prosecdef はトリガー以外 true）
-- SELECT p.oid::regprocedure AS fn, p.prosecdef, p.proconfig,
--        has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
--        has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec,
--        has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_exec
-- FROM pg_proc p
-- WHERE p.pronamespace = 'public'::regnamespace
--   AND p.proname IN ('member_issue_card_token_v2', 'point_venue_resolve', 'point_venue_settle', 'point_venue_grant',
--                     'point_venue_revoke', 'venue_use_config', 'venue_point_grants_guard', 'member_withdraw')
-- ORDER BY 1;
--
-- (5) 関数が 043 の版か（4 つとも true なら正しい）
-- SELECT position('use_points' IN pg_get_functiondef('public.point_venue_resolve(text)'::regprocedure)) > 0 AS resolve_043,
--        position('point_venue_settle' IN pg_get_functiondef('public.point_venue_grant(text, integer, integer, uuid, uuid, uuid)'::regprocedure)) > 0 AS grant_043,
--        position('venue_use_refund' IN pg_get_functiondef('public.point_venue_revoke(uuid, text, uuid)'::regprocedure)) > 0 AS revoke_043,
--        position('used_points' IN pg_get_functiondef('public.venue_point_grants_guard()'::regprocedure)) > 0 AS guard_043;
--
-- (6) member_withdraw が venue_point_grants を触る版か（is_venue_version が true なら正しい。041 の版に戻っていない）と、
--     権限（service_role だけ true）
-- SELECT position('venue_point_grants' IN pg_get_functiondef('public.member_withdraw(uuid)'::regprocedure)) > 0 AS is_venue_version,
--        has_function_privilege('anon', 'public.member_withdraw(uuid)', 'EXECUTE') AS anon_exec,
--        has_function_privilege('authenticated', 'public.member_withdraw(uuid)', 'EXECUTE') AS auth_exec,
--        has_function_privilege('service_role', 'public.member_withdraw(uuid)', 'EXECUTE') AS service_exec;
--
-- (7) 定数（1 行。100・120・600）
-- SELECT * FROM public.venue_use_config();
--
-- (8) 点検（運用が始まったあと）: 監査の表と台帳の食い違い（0 行なら正しい。使用（used_points > 0）には venue_use:<operation_id>、
--     付与（points > 0）には venue:<operation_id> の台帳の行がある。取り消し済みなら、それぞれ venue_use_refund:<id>・venue_revoke:<id> もある）
-- SELECT g.id FROM public.venue_point_grants g
-- WHERE g.member_id IS NOT NULL
--   AND ((g.used_points > 0 AND NOT EXISTS (SELECT 1 FROM public.point_ledger l WHERE l.operation_key = 'venue_use:' || g.operation_id::text))
--     OR (g.points > 0 AND NOT EXISTS (SELECT 1 FROM public.point_ledger l WHERE l.operation_key = 'venue:' || g.operation_id::text))
--     OR (g.revoked_at IS NOT NULL AND g.used_points > 0
--         AND NOT EXISTS (SELECT 1 FROM public.point_ledger l WHERE l.operation_key = 'venue_use_refund:' || g.id::text))
--     OR (g.revoked_at IS NOT NULL AND g.points > 0
--         AND NOT EXISTS (SELECT 1 FROM public.point_ledger l WHERE l.operation_key = 'venue_revoke:' || g.id::text)));
