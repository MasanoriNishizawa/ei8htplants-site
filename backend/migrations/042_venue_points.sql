-- 042: 会場（イベント）で、管理者が会員の QR 会員証を読み取ってポイントを付与する（段階 2-3）の表と DB 関数を作る。
--
-- 作るもの:
--   1. point_ledger の制約の作り直し（種類に venue_grant・venue_revoke を足す。符号の CHECK。会場の行は actor_id 必須）
--   2. venue_point_grants（会場での付与の監査の表。金額・率・ポイント・管理者・取り消しの記録）と、書き換えを拒むトリガー
--   3. venue_point_config（上限などの定数を 1 か所にまとめた内部関数）
--   4. point_venue_resolve（読み取り専用。QR のトークンから、確認用の表示に使う情報を返す。トークンを消費しない）
--   5. point_venue_grant（付与。トークンの使い捨て・冪等・1 日の上限・台帳への追記を 1 トランザクションで）
--   6. point_venue_revoke（付与の取り消し。24 時間以内・理由必須）
--   7. member_withdraw への組み込み（会場の付与の記録の member_id を NULL にする。金額の記録は残す）
--
-- 前提: 038（members・member_card_tokens）・041（point_ledger・point_accounts・point_settings・point_ledger_append など）
--       を流し済みであること。events 表（イベント）があること。無ければ最初で止まる（何も変わらない）。
--
-- 決めたこと（設計会議・セキュリティ担当の洗い出しによる）:
--   - 1 回の金額は 1〜100,000 円。管理者 1 人の 1 日（日本時間）の合計は 300,000 円まで（取り消した分は数えない）。
--     付与は floor(金額 × rate_bp / 10000)。率は point_settings の今の値。スイッチ（enabled）が OFF なら付与しない。
--   - 付与するポイントが 0 になる金額（金額 × rate_bp < 10000）は zero_points で断る（トークンを消す前）。
--     台帳に何も残らないのに会員の期限だけが延びるのを防ぐため。監査の表の points も 1 以上（CHECK）。
--   - 台帳のキー: 付与 venue:<operation_id>／取り消し venue_revoke:<grant_id>
--   - ロック順（退会の関数と逆にならないようにする）:
--       付与:     （管理者ごとの勧告ロック）→ point_settings（FOR SHARE）→ members（FOR SHARE）
--                 → member_card_tokens（DELETE で行ロック）→ point_accounts（FOR UPDATE）
--       取り消し: 監査の行を読む → members（FOR SHARE）→ point_accounts（FOR UPDATE）→ 監査の行（FOR UPDATE）
--       退会:     members（FOR UPDATE）→ point_accounts → … → member_card_tokens → venue_point_grants
--     勧告ロック（pg_advisory_xact_lock）は会場の付与だけが取るので、ほかの関数との順番の食い違いは起きない。
--   - 付与を断る理由（自分自身・管理者・上限・率の変更）は、トークンを消費する前に確かめる
--     （断ったときにトークンが消えて、会員が QR を出し直さないといけなくなるのを防ぐ）。
--   - 監査の表は RLS を有効にし、service_role は SELECT だけ。書き込みは SECURITY DEFINER の関数だけが行う。
--     取り消しの列は NULL から値が入る 1 回だけ、退会の関数の中だけ member_id を NULL にする UPDATE を許し、
--     ほかの UPDATE・DELETE・TRUNCATE はトリガーが拒む。
--   - 会場での利用（ポイントで払う）は今回の対象外。通知メールも付けない。
--
-- 本番の順番: この SQL を流す → 末尾の確認用 SELECT で確かめる → サーバーをデプロイ → 画面を出す。
--   サーバーより先に流しても、古いサーバーは新しい関数を呼ばないので影響しない。
--   041 を流し直したときは、そのあとに必ずこの 042 も流し直す（041 の member_withdraw に戻ってしまうため）。
--   038 を流し直したときも、member_withdraw が 038 の古い版に戻るので、038 → 041 → 042 の順に流し直す。
--
-- 鍵の待ち時間（lock_timeout）:
--   BEGIN の直後に SET LOCAL lock_timeout = '5s' を設定している。台帳（point_ledger）の制約の作り直し（ALTER TABLE）は、
--   COMMIT まで台帳に強い鍵（ACCESS EXCLUSIVE）をかける。ほかの処理（購入・ポイントの付与など）が台帳を長く使っていると、
--   この 042 が鍵を待ち続け、そのうしろに並んだ購入なども待たされて止まってしまう。そこで、鍵が 5 秒で取れなければ
--   エラー（canceling statement due to lock timeout）で止め、トランザクション全体を取り消す（何も変わらない。データは壊れない）。
--   SET LOCAL なので、この設定はこのトランザクションの中だけで効き、ほかの接続・あとの処理には残らない。
--   鍵が取れずに失敗したら、少し（数十秒〜数分）待ってから、もう一度この SQL をはじめから流す（何度流しても同じ結果になる）。
--
-- 何度流しても同じ結果になる（IF NOT EXISTS・CREATE OR REPLACE・DROP ... IF EXISTS）。
--
-- ============================================================
-- 流す前の確認（コメントを外して実行する）
-- ============================================================
-- (前-1) 041 を流し済みか（4 つとも NULL でなければ正しい）
-- SELECT to_regclass('public.point_ledger'), to_regclass('public.point_accounts'), to_regclass('public.point_settings'),
--        to_regprocedure('public.point_ledger_append(uuid, text, text, bigint, text, uuid)');
-- (前-2) events 表があり、id が uuid か（1 行・uuid なら正しい）
-- SELECT data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'events' AND column_name = 'id';
-- (前-3) 台帳の今の種類（hold・release・grant・revoke・refund・expire・adjust のどれかだけなら正しい。ほかがあれば止まる）
-- SELECT kind, count(*) FROM public.point_ledger GROUP BY 1 ORDER BY 1;
-- (前-4) 表の持ち主が postgres で、postgres が RLS を通れるか（rolbypassrls が true なら正しい）
-- SELECT relname, relowner::regrole FROM pg_class WHERE relname IN ('point_ledger', 'point_accounts', 'members', 'member_card_tokens');
-- SELECT rolbypassrls FROM pg_roles WHERE rolname = 'postgres';
-- (前-5) 流し直しのときだけ（初めて流すときは表が無いのでエラーになる。飛ばしてよい）:
--        監査の表に 0 ポイントの付与が無いか（0 なら正しい。1 以上あれば、points > 0 の CHECK を付けられずに止まる）
-- SELECT count(*) FROM public.venue_point_grants WHERE points <= 0;

BEGIN;

-- 鍵が 5 秒で取れなければ止めて、全体を取り消す（先頭のコメント「鍵の待ち時間」を参照。このトランザクションの中だけ）
SET LOCAL lock_timeout = '5s';

-- 0. 前提の確認: 041 の表と関数・038 の表・events 表が無ければ止める（何も変わらない）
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
    IF to_regclass('public.events') IS NULL THEN
        RAISE EXCEPTION 'public.events がありません（イベントの表が必要です）';
    END IF;
    IF to_regclass('public.admin_users') IS NULL THEN
        RAISE EXCEPTION '先に 036_admin_users.sql を流してください（public.admin_users がありません）';
    END IF;
END;
$$;

-- ============================================================
-- 1. point_ledger の制約の作り直し
-- ============================================================
-- 種類: 041 の 7 種類に、venue_grant（会場での付与）・venue_revoke（会場での付与の取り消し）を足す。
-- 符号: venue_grant は増える（delta > 0）、venue_revoke は減る（delta < 0）。
-- 会場の行は操作した管理者（actor_id）が必ず入る。
-- 今ある行（041 の 7 種類だけ）はすべて満たすので、すぐ確かめた（VALID の）状態で付ける。
-- 満たさない行があれば ADD CONSTRAINT が失敗し、トランザクションごと取り消す（何も変わらない）。
ALTER TABLE public.point_ledger DROP CONSTRAINT IF EXISTS point_ledger_kind_check;
ALTER TABLE public.point_ledger ADD CONSTRAINT point_ledger_kind_check
    CHECK (kind IN ('hold', 'release', 'grant', 'revoke', 'refund', 'expire', 'adjust', 'venue_grant', 'venue_revoke'));
ALTER TABLE public.point_ledger DROP CONSTRAINT IF EXISTS point_ledger_delta_sign_check;
ALTER TABLE public.point_ledger ADD CONSTRAINT point_ledger_delta_sign_check
    CHECK ((kind IN ('grant', 'release', 'refund', 'venue_grant') AND delta > 0)
        OR (kind IN ('hold', 'revoke', 'expire', 'venue_revoke') AND delta < 0)
        OR (kind = 'adjust' AND delta <> 0));
ALTER TABLE public.point_ledger DROP CONSTRAINT IF EXISTS point_ledger_venue_actor_check;
ALTER TABLE public.point_ledger ADD CONSTRAINT point_ledger_venue_actor_check
    CHECK (kind NOT IN ('venue_grant', 'venue_revoke') OR actor_id IS NOT NULL);

-- ============================================================
-- 2. venue_point_grants: 会場での付与の監査の表
-- ============================================================
-- 列:
--   id: 付与の ID（取り消しの API・台帳のキー venue_revoke:<id> に使う）
--   member_id: 付与した会員（退会すると NULL。金額の記録は残す）
--   actor_id: 付与した管理者のユーザー ID
--   event_id: イベントの ID（任意。外部キーは付けない。イベントを消しても記録を残すため。付与のときに存在を確かめる）
--   amount_yen: 会場での購入金額（円。1〜100,000）
--   rate_bp: 付与に使った率（1 = 0.01%）／points: 付与したポイント（floor(amount_yen × rate_bp / 10000)。1 以上。
--     0 になる付与は関数が zero_points で断る。取り消しても points は付与したときの値のまま残す）
--   token_hash: 使った会員証のトークンの SHA-256（16 進 64 文字。同じ操作の再送かを確かめるのに使う）
--   operation_id: 画面が 1 回の操作ごとに作る UUID（再送で二重に付与しない。UNIQUE）
--   created_at: 付与した日時
--   revoked_at・revoked_by・revoke_reason: 取り消した日時・管理者・理由（取り消していなければ 3 つとも NULL）
CREATE TABLE IF NOT EXISTS public.venue_point_grants (
    id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    member_id     uuid        REFERENCES public.members(user_id),
    actor_id      uuid        NOT NULL,
    event_id      uuid,
    amount_yen    integer     NOT NULL,
    rate_bp       integer     NOT NULL,
    points        integer     NOT NULL,
    token_hash    text        NOT NULL,
    operation_id  uuid        NOT NULL UNIQUE,
    created_at    timestamptz NOT NULL DEFAULT now(),
    revoked_at    timestamptz,
    revoked_by    uuid,
    revoke_reason text,
    CONSTRAINT venue_point_grants_amount_check CHECK (amount_yen BETWEEN 1 AND 100000),
    CONSTRAINT venue_point_grants_rate_check CHECK (rate_bp BETWEEN 0 AND 1000),
    CONSTRAINT venue_point_grants_token_hash_check CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    CONSTRAINT venue_point_grants_revoke_check
        CHECK ((revoked_at IS NULL AND revoked_by IS NULL AND revoke_reason IS NULL)
            OR (revoked_at IS NOT NULL AND revoked_by IS NOT NULL AND revoke_reason IS NOT NULL
                AND length(revoke_reason) BETWEEN 1 AND 200))
);
-- ポイントの CHECK: 1 以上で、金額と率からの式どおり。流し直しでも新しい定義になるよう、DROP してから付ける
-- （表を作るときに書くと、IF NOT EXISTS で表があるときに古い定義のまま残るため）。
-- 0 ポイントの行が残っていれば ADD CONSTRAINT が失敗し、トランザクションごと取り消す（流す前の確認 (前-5)）。
ALTER TABLE public.venue_point_grants DROP CONSTRAINT IF EXISTS venue_point_grants_points_check;
ALTER TABLE public.venue_point_grants ADD CONSTRAINT venue_point_grants_points_check
    CHECK (points > 0 AND points = (amount_yen::bigint * rate_bp / 10000));
-- 管理者ごとの 1 日の合計を数えるための索引
CREATE INDEX IF NOT EXISTS venue_point_grants_actor_created_idx ON public.venue_point_grants (actor_id, created_at);
-- 会員ごとの直近の会場付与を読むための索引
CREATE INDEX IF NOT EXISTS venue_point_grants_member_created_idx
    ON public.venue_point_grants (member_id, created_at DESC) WHERE member_id IS NOT NULL;
-- 管理画面の一覧（新しい順）のための索引
CREATE INDEX IF NOT EXISTS venue_point_grants_created_idx ON public.venue_point_grants (created_at DESC, id DESC);

-- RLS を有効にし、ポリシーは作らない。いったん全部取り上げてから service_role に SELECT だけを付ける
ALTER TABLE public.venue_point_grants ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.venue_point_grants FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.venue_point_grants TO service_role;

-- venue_point_grants_guard: 監査の表の書き換えを守る。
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
    -- 取り消しと member_id 以外の列が変わっていないか
    v_core_same boolean;
BEGIN
    -- 1. DELETE・TRUNCATE は拒む
    IF TG_OP <> 'UPDATE' THEN
        RAISE EXCEPTION 'venue_point_grants_guard: 会場の付与の記録は消せません（%）', TG_OP USING ERRCODE = 'P0001';
    END IF;
    v_core_same := (NEW.id, NEW.actor_id, NEW.event_id, NEW.amount_yen, NEW.rate_bp, NEW.points, NEW.token_hash,
                    NEW.operation_id, NEW.created_at)
                   IS NOT DISTINCT FROM
                   (OLD.id, OLD.actor_id, OLD.event_id, OLD.amount_yen, OLD.rate_bp, OLD.points, OLD.token_hash,
                    OLD.operation_id, OLD.created_at);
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
DROP TRIGGER IF EXISTS venue_point_grants_guard ON public.venue_point_grants;
CREATE TRIGGER venue_point_grants_guard
    BEFORE UPDATE OR DELETE ON public.venue_point_grants
    FOR EACH ROW EXECUTE FUNCTION public.venue_point_grants_guard();
DROP TRIGGER IF EXISTS venue_point_grants_no_truncate ON public.venue_point_grants;
CREATE TRIGGER venue_point_grants_no_truncate
    BEFORE TRUNCATE ON public.venue_point_grants
    FOR EACH STATEMENT EXECUTE FUNCTION public.venue_point_grants_guard();

-- ============================================================
-- 3. venue_point_config: 会場の付与の定数（ここだけを変えれば、付与・取り消し・確認のすべてに効く）
-- ============================================================
-- 戻り値: 1 行
--   max_amount_yen: 1 回の金額の上限（円）。バックエンドの VENUE_MAX_AMOUNT_YEN と同じ値にする
--   daily_limit_yen: 管理者 1 人の 1 日（日本時間）の合計の上限（円。取り消した分は数えない）
--   revoke_window: 付与から取り消せるまでの時間
--   recent_window: 確認の画面に出す「直近の会場付与」の範囲
--   time_zone: 「1 日」を区切るタイムゾーン
-- 金額の上限を変えるときは、venue_point_grants_amount_check の CHECK も合わせて作り直す。
CREATE OR REPLACE FUNCTION public.venue_point_config()
RETURNS TABLE (max_amount_yen integer, daily_limit_yen bigint, revoke_window interval, recent_window interval, time_zone text)
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
    SELECT 100000, 300000::bigint, interval '24 hours', interval '10 minutes', 'Asia/Tokyo'::text;
$$;

-- ============================================================
-- 4. point_venue_resolve: QR のトークンから、確認用の表示に使う情報を返す（読み取りだけ）
-- ============================================================
-- トークンを消費しない・何も書かない（STABLE）。期限切れのポイントは書かずに 0 として返す（point_get_balance と同じ）。
-- 引数: p_token_hash = QR のトークンの SHA-256（16 進 64 文字。バックエンドが計算する）
-- 戻り値: jsonb
--   見つからない: {"found": false, "reason": "token_invalid"（無い・期限切れ・形が違う）| "member_unavailable"（退会済み）}
--   見つかった:   {"found": true, "user_id", "name_initial"（名前の頭 1 文字。名前が無ければ null）,
--                  "email"・"email_confirmed"（バックエンドが許可リストの管理者かを確かめるためだけに使う。画面には返さない）,
--                  "balance"（使える残高）, "ttl_seconds"（トークンの残り秒数）, "enabled"・"rate_bp"（今の設定）,
--                  "recent": [{"created_at", "amount_yen", "points", "revoked"}]（直近 10 分のこの会員への会場付与。新しい順）}
-- auth.users を読むため SECURITY DEFINER。管理者が対象かの確認はバックエンドが行う（許可リストは DB から見えないため）。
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
    -- トークンの持ち主と有効期限
    v_user_id uuid;
    v_expires timestamptz;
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
    -- 直近の会場付与
    v_recent jsonb;
BEGIN
    SELECT * INTO cfg FROM public.venue_point_config();
    -- 1. ハッシュの形を確かめる（違えば見つからない扱い）
    IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
        RETURN jsonb_build_object('found', false, 'reason', 'token_invalid');
    END IF;
    -- 2. 期限内のトークンを読む（ロックしない）
    SELECT t.user_id, t.expires_at INTO v_user_id, v_expires
    FROM public.member_card_tokens t WHERE t.token_hash = p_token_hash AND t.expires_at > now();
    IF NOT FOUND THEN
        RETURN jsonb_build_object('found', false, 'reason', 'token_invalid');
    END IF;
    -- 3. 有効な会員かを確かめる
    SELECT true, m.name, m.withdrawn_at INTO v_found_member, v_name, v_withdrawn FROM public.members m WHERE m.user_id = v_user_id;
    IF v_found_member IS NULL OR v_withdrawn IS NOT NULL THEN
        RETURN jsonb_build_object('found', false, 'reason', 'member_unavailable');
    END IF;
    -- 4. メール（許可リストの確認用）・残高・設定・直近の会場付与を読む
    SELECT u.email::text, u.email_confirmed_at INTO v_email, v_confirmed FROM auth.users u WHERE u.id = v_user_id;
    SELECT CASE WHEN pa.balance > 0 AND pa.expires_at <= now() THEN 0 ELSE pa.balance END INTO v_balance
    FROM public.point_accounts pa WHERE pa.member_id = v_user_id;
    SELECT s.enabled, s.rate_bp INTO v_enabled, v_rate FROM public.point_settings s WHERE s.id = 1;
    SELECT COALESCE(jsonb_agg(jsonb_build_object('created_at', g.created_at, 'amount_yen', g.amount_yen,
                                                 'points', g.points, 'revoked', g.revoked_at IS NOT NULL)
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
        'recent', v_recent
    );
END;
$$;

-- ============================================================
-- 5. point_venue_grant: 会場での付与
-- ============================================================
-- 引数: p_token_hash = QR のトークンの SHA-256、p_amount_yen = 会場での購入金額（円）、
--       p_expected_points = 画面が確認に出したポイント（今の率で計算した値と違えば rate_changed で断る）、
--       p_event_id = イベントの ID（任意）、p_operation_id = 操作の UUID（再送で二重に付与しない）、
--       p_actor_id = 付与する管理者のユーザー ID
-- 戻り値: jsonb
--   成功: {"ok": true, "result": "applied" | "duplicate", "points", "balance", "grant_id", "name_initial"}
--     duplicate = 同じ operation_id・同じトークン・同じ金額・同じ管理者ですでに付与済み（何も変えない。
--     balance は今の残高。会員が退会済みなら null）
--     name_initial = 会員の名前の頭 1 文字（名前が無い・退会済みなら null）。バックエンドが付与の前の確認を飛ばしたとき
--     （トークンが消えたあとの再送）に、表示名を作るのに使う
--   拒否: {"ok": false, "reason": 理由コード}（何も変えない）
--     'invalid_input'      NULL がある・ハッシュの形が違う・金額が 1 未満・expected_points が負
--     'over_limit'         金額が 1 回の上限を超える
--     'event_not_found'    event_id のイベントが無い
--     'operation_conflict' 同じ operation_id で内容（トークン・金額・管理者）が違う
--     'points_disabled'    スイッチが OFF（設定の行が無いときも）
--     'token_invalid'      トークンが無い・期限切れ（使用済みで消えたものも含む）
--     'member_unavailable' 会員が無い・退会済み
--     'self_grant'         自分自身への付与
--     'target_admin'       対象が管理者（admin_users にいる）
--     'daily_limit'        この管理者の今日（日本時間）の合計が上限を超える
--     'zero_points'        今の率で計算したポイントが 0（金額 × 率 < 10000。率が 0 のときも）
--     'rate_changed'       今の率で計算したポイントが p_expected_points と違う
--     'token_used'         確かめている間に、ほかの付与がこのトークンを使った
-- 手順（ロック順: 勧告ロック → point_settings → members → member_card_tokens → point_accounts）:
--   1. 入力の確認  2. 勧告ロック（操作の ID・管理者ごと）  3. 冪等の確認（トークンの確認より前。トークンを使ったあとに
--   応答が失われて再送されたとき、「使用済み」と誤って返さないため）  4. イベントの確認  5. 設定 FOR SHARE
--   6. トークンを読む（ロックしない）  7. 会員 FOR SHARE  8. 自分自身・管理者  9. 1 日の上限
--   10. 0 ポイントの確認と率の確認  11. トークンを消す（使い捨て。0 行なら token_used）
--   12. 口座 FOR UPDATE・失効・最終購入日と期限の延長  13. 台帳に追記・監査の表に 1 行
--   8〜10 の断りはトークンを消す前に確かめる（断ったときにトークンを無駄にしない）。
--   3 の冪等の確認は 6 のトークンの確認より前なので、トークンが消えたあとの同じ操作の再送は duplicate になる
--   （バックエンドは、付与の前の確認が token_invalid・member_unavailable でも、この関数を呼んで判定を任せる）。
CREATE OR REPLACE FUNCTION public.point_venue_grant(
    p_token_hash text, p_amount_yen integer, p_expected_points integer, p_event_id uuid, p_operation_id uuid, p_actor_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    -- 定数
    cfg record;
    -- 同じ operation_id の既存の付与
    v_existing public.venue_point_grants%ROWTYPE;
    -- 設定（スイッチと率）
    v_enabled boolean;
    v_rate integer;
    -- トークンの持ち主と、その名前（応答の name_initial に使う）
    v_member_id uuid;
    v_name text;
    -- 今日（日本時間）の始まり（timestamptz）と、この管理者の今日の合計
    v_day_start timestamptz;
    v_today bigint;
    -- 付与するポイント
    v_points integer;
    -- 消したトークンの行数
    v_deleted integer;
    -- 購入の時刻（最終購入日・期限の起点）
    v_purchase_at timestamptz := now();
    -- 付与のあとの残高と、作った監査の行の ID
    v_balance bigint;
    v_grant_id uuid;
BEGIN
    SELECT * INTO cfg FROM public.venue_point_config();
    -- 1. 入力の確認
    IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' OR p_amount_yen IS NULL OR p_amount_yen < 1
       OR p_expected_points IS NULL OR p_expected_points < 0 OR p_operation_id IS NULL OR p_actor_id IS NULL THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input');
    END IF;
    IF p_amount_yen > cfg.max_amount_yen THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'over_limit');
    END IF;
    -- 2. 勧告ロック: 同じ操作の ID の同時の再送と、同じ管理者の同時の付与（1 日の合計の確認）を直列にする。
    --    取る順は常に「操作の ID → 管理者」（会場の付与だけが取るので、ほかの関数とは食い違わない）
    PERFORM pg_advisory_xact_lock(hashtextextended('venue_point_op:' || p_operation_id::text, 0));
    PERFORM pg_advisory_xact_lock(hashtextextended('venue_point_actor:' || p_actor_id::text, 0));
    -- 3. 冪等の確認（同じ操作の ID がすでにあれば、内容が同じなら duplicate、違えば operation_conflict）
    SELECT * INTO v_existing FROM public.venue_point_grants g WHERE g.operation_id = p_operation_id;
    IF FOUND THEN
        IF v_existing.token_hash = p_token_hash AND v_existing.amount_yen = p_amount_yen AND v_existing.actor_id = p_actor_id THEN
            IF v_existing.member_id IS NOT NULL THEN
                SELECT CASE WHEN pa.balance > 0 AND pa.expires_at <= now() THEN 0 ELSE pa.balance END INTO v_balance
                FROM public.point_accounts pa WHERE pa.member_id = v_existing.member_id;
                SELECT m.name INTO v_name FROM public.members m WHERE m.user_id = v_existing.member_id;
            END IF;
            RETURN jsonb_build_object('ok', true, 'result', 'duplicate', 'points', v_existing.points,
                                      'balance', v_balance, 'grant_id', v_existing.id,
                                      'name_initial', NULLIF(left(btrim(COALESCE(v_name, '')), 1), ''));
        END IF;
        RETURN jsonb_build_object('ok', false, 'reason', 'operation_conflict');
    END IF;
    -- 4. イベントの確認（指定があるときだけ）
    IF p_event_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.events e WHERE e.id = p_event_id) THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'event_not_found');
    END IF;
    -- 5. 設定を FOR SHARE で読む（付与の間に率・スイッチが変わらないようにする）。OFF・行なしなら断る
    SELECT s.enabled, s.rate_bp INTO v_enabled, v_rate FROM public.point_settings s WHERE s.id = 1 FOR SHARE;
    IF NOT FOUND OR NOT v_enabled THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'points_disabled');
    END IF;
    -- 6. 期限内のトークンを、ロックせずに読んで持ち主を知る
    SELECT t.user_id INTO v_member_id FROM public.member_card_tokens t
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
    -- 8. 自分自身・管理者への付与を断る（許可リストの管理者はバックエンドが先に確かめる）
    IF v_member_id = p_actor_id THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'self_grant');
    END IF;
    IF EXISTS (SELECT 1 FROM public.admin_users au WHERE au.user_id = v_member_id) THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'target_admin');
    END IF;
    -- 9. この管理者の今日（日本時間）の合計（取り消した分は除く）が上限を超えないか
    v_day_start := date_trunc('day', now() AT TIME ZONE cfg.time_zone) AT TIME ZONE cfg.time_zone;
    SELECT COALESCE(sum(g.amount_yen), 0) INTO v_today FROM public.venue_point_grants g
    WHERE g.actor_id = p_actor_id AND g.revoked_at IS NULL
      AND g.created_at >= v_day_start AND g.created_at < v_day_start + interval '1 day';
    IF v_today + p_amount_yen > cfg.daily_limit_yen THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'daily_limit');
    END IF;
    -- 10. 今の率でポイントを計算する（端数は切り捨て）。0 なら zero_points、画面が出した値と違えば rate_changed で断る
    --     （0 ポイントの付与は、台帳に何も残らないのに期限だけが延びるので認めない。トークンを消す前に断る）
    v_points := (p_amount_yen::bigint * v_rate / 10000)::integer;
    IF v_points <= 0 THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'zero_points');
    END IF;
    IF v_points <> p_expected_points THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'rate_changed');
    END IF;
    -- 11. トークンを消して使い捨てにする（同じトークンの同時の付与は、ここで行ロックを待ち、あとの方は 0 行になる）
    DELETE FROM public.member_card_tokens t
    WHERE t.token_hash = p_token_hash AND t.user_id = v_member_id AND t.expires_at > now();
    GET DIAGNOSTICS v_deleted = ROW_COUNT;
    IF v_deleted = 0 THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'token_used');
    END IF;
    -- 12. 口座を（無ければ作って）FOR UPDATE し、期限切れなら先に失効させてから、最終購入日と期限を延ばす
    --     （attempt_save_order の 5-1 と同じ式。期限を先に入れないと、新しい口座に付与したとき
    --     「残高が正なら期限あり」の CHECK に反する）
    INSERT INTO public.point_accounts (member_id) VALUES (v_member_id) ON CONFLICT (member_id) DO NOTHING;
    PERFORM 1 FROM public.point_accounts pa WHERE pa.member_id = v_member_id FOR UPDATE;
    PERFORM public.point_expire_if_due(v_member_id, v_purchase_at);
    UPDATE public.point_accounts
    SET last_purchase_at = GREATEST(COALESCE(last_purchase_at, v_purchase_at), v_purchase_at),
        expires_at = GREATEST(COALESCE(expires_at, v_purchase_at + interval '1 year'), v_purchase_at + interval '1 year'),
        updated_at = now()
    WHERE member_id = v_member_id;
    -- 13. 台帳に追記し（10 で 1 以上を確かめ済み）、監査の表に 1 行入れる
    v_balance := public.point_ledger_append(v_member_id, 'venue:' || p_operation_id::text, 'venue_grant',
                                            v_points, NULL, p_actor_id);
    IF v_balance IS NULL THEN
        RAISE EXCEPTION 'point_venue_grant: 台帳の記録がすでにあります' USING ERRCODE = 'P0001';
    END IF;
    INSERT INTO public.venue_point_grants (member_id, actor_id, event_id, amount_yen, rate_bp, points, token_hash, operation_id)
    VALUES (v_member_id, p_actor_id, p_event_id, p_amount_yen, v_rate, v_points, p_token_hash, p_operation_id)
    RETURNING id INTO v_grant_id;
    RETURN jsonb_build_object('ok', true, 'result', 'applied', 'points', v_points, 'balance', v_balance, 'grant_id', v_grant_id,
                              'name_initial', NULLIF(left(btrim(COALESCE(v_name, '')), 1), ''));
END;
$$;

-- ============================================================
-- 6. point_venue_revoke: 会場での付与の取り消し
-- ============================================================
-- 引数: p_grant_id = 付与の ID、p_reason = 理由（前後の空白を除いて 1〜200 文字）、p_actor_id = 取り消す管理者
-- 戻り値: jsonb
--   成功: {"ok": true, "result": "revoked" | "duplicate", "points_revoked", "balance"}
--     duplicate = すでに取り消し済み（何も変えない。points_revoked は 0、balance は今の残高か null）
--   拒否: {"ok": false, "reason": 理由コード}（何も変えない）
--     'invalid_input'（NULL がある）／'invalid_reason'（理由が空・200 文字超え）／'not_found'（付与が無い）／
--     'revoke_expired'（付与から 24 時間を過ぎた）／'member_unavailable'（会員が退会済み。ポイントは没収済み）
-- 取り消しで残高が負になるのは認める（すでに使った分）。延ばした期限・最終購入日は戻さない。
-- 期限切れの口座は、取り消しを先に行ってから失効させる（order_cancel と同じ。期限切れの付与分を負の残高として請求しない）。
-- 管理者ならだれでも取り消せる（付与した本人でなくてよい）。
-- ロック順（order_cancel と同じ）: 監査の行を読んで会員を知る → members（FOR SHARE）→ point_accounts（FOR UPDATE）
--   → 監査の行（FOR UPDATE）→ 会員が変わっていないか確かめ直す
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
    -- 取り消したポイント
    v_revoked integer := 0;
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
        RETURN jsonb_build_object('ok', true, 'result', 'duplicate', 'points_revoked', 0, 'balance', v_balance);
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
    -- 4. 口座を FOR UPDATE で取る（付与のときに必ず作っている。無ければ作る。期限は今の期限のまま）
    INSERT INTO public.point_accounts (member_id) VALUES (v_member_id) ON CONFLICT (member_id) DO NOTHING;
    PERFORM 1 FROM public.point_accounts pa WHERE pa.member_id = v_member_id FOR UPDATE;
    -- 5. 監査の行を FOR UPDATE で読み直し、会員が変わっていないか・取り消し済みでないかを確かめる
    SELECT * INTO g FROM public.venue_point_grants WHERE id = p_grant_id FOR UPDATE;
    IF g.member_id IS DISTINCT FROM v_member_id THEN
        RAISE EXCEPTION 'point_venue_revoke: 付与の会員が変わりました。やり直してください' USING ERRCODE = '40001';
    END IF;
    IF g.revoked_at IS NOT NULL THEN
        SELECT pa.balance INTO v_balance FROM public.point_accounts pa WHERE pa.member_id = v_member_id;
        RETURN jsonb_build_object('ok', true, 'result', 'duplicate', 'points_revoked', 0, 'balance', v_balance);
    END IF;
    -- 6. 付与したポイントを台帳で取り消し、そのあとで期限切れなら失効させる
    --    （監査の表の points は CHECK で 1 以上なので常に書く。IF は念のための守り）
    IF g.points > 0 THEN
        IF public.point_ledger_append(v_member_id, 'venue_revoke:' || p_grant_id::text, 'venue_revoke',
                                      -g.points, NULL, p_actor_id) IS NOT NULL THEN
            v_revoked := g.points;
        END IF;
    END IF;
    PERFORM public.point_expire_if_due(v_member_id, now());
    -- 7. 監査の行に取り消しを記録する（トリガーは、この印があるときだけ 1 回の取り消しを通す）
    PERFORM set_config('app.venue_grant_revoke', 'on', true);
    UPDATE public.venue_point_grants
    SET revoked_at = now(), revoked_by = p_actor_id, revoke_reason = v_reason
    WHERE id = p_grant_id;
    PERFORM set_config('app.venue_grant_revoke', 'off', true);
    SELECT pa.balance INTO v_balance FROM public.point_accounts pa WHERE pa.member_id = v_member_id;
    RETURN jsonb_build_object('ok', true, 'result', 'revoked', 'points_revoked', v_revoked, 'balance', v_balance);
END;
$$;

-- ============================================================
-- 7. member_withdraw: 退会（041 の版に、会場の付与の記録の member_id を NULL にする処理を足す。引数・戻り値は同じ）
-- ============================================================
-- 041 からの変更点:
--   - 台帳と口座を消したあと、venue_point_grants の member_id を NULL にする（金額・管理者・日時の記録は残す）。
--     すでに退会済みの再実行でも、残っていれば NULL にする。
--   - 監査の表のトリガーは、set_config('app.venue_grant_withdraw', 'on', true) の間だけ、この UPDATE を通す。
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
-- 8. 関数の実行権限
-- ============================================================
-- いったん全部取り上げてから、サーバーが呼ぶものだけ service_role に付ける。
-- トリガーの関数・定数の関数は、だれにも付けない（SECURITY DEFINER の関数の中からだけ使う。
-- 定数の関数は SECURITY DEFINER の関数の持ち主の権限で呼ばれるので、EXECUTE が無くても動く）。
-- point_ledger_append・point_expire_if_due などの 041 の内部関数は今のまま（だれにも付けない）。
REVOKE ALL ON FUNCTION public.venue_point_grants_guard() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.venue_point_config() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.point_venue_resolve(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.point_venue_grant(text, integer, integer, uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.point_venue_revoke(uuid, text, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.member_withdraw(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.point_venue_resolve(text) TO service_role;
GRANT EXECUTE ON FUNCTION public.point_venue_grant(text, integer, integer, uuid, uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.point_venue_revoke(uuid, text, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.member_withdraw(uuid) TO service_role;

COMMIT;
NOTIFY pgrst, 'reload schema';

-- ============================================================
-- 流したあとの確認（コメントを外して 1 つずつ実行する）
-- ============================================================
-- (1) 台帳の制約が新しい定義で、確かめた状態か（3 行とも convalidated = true。kind_check に venue_grant が入っている）
-- SELECT conname, convalidated, pg_get_constraintdef(oid) FROM pg_constraint
-- WHERE conrelid = 'public.point_ledger'::regclass
--   AND conname IN ('point_ledger_kind_check', 'point_ledger_delta_sign_check', 'point_ledger_venue_actor_check');
--
-- (2) 監査の表の RLS（true）と権限（service_role の SELECT の 1 行だけ。anon・authenticated は 0 行）
-- SELECT relname, relrowsecurity FROM pg_class WHERE oid = 'public.venue_point_grants'::regclass;
-- SELECT grantee, privilege_type FROM information_schema.role_table_grants
-- WHERE table_schema = 'public' AND table_name = 'venue_point_grants'
--   AND grantee IN ('anon', 'authenticated', 'service_role', 'PUBLIC') ORDER BY 1, 2;
--
-- (3) トリガー（2 行なら正しい）
-- SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.venue_point_grants'::regclass AND NOT tgisinternal ORDER BY 1;
--
-- (4) 関数の権限（resolve・grant・revoke・member_withdraw は service_role だけ true。guard・config はすべて false）
-- SELECT p.oid::regprocedure AS fn, p.prosecdef, p.proconfig,
--        has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
--        has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec,
--        has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_exec
-- FROM pg_proc p
-- WHERE p.pronamespace = 'public'::regnamespace
--   AND p.proname IN ('point_venue_resolve', 'point_venue_grant', 'point_venue_revoke', 'venue_point_config',
--                     'venue_point_grants_guard', 'member_withdraw')
-- ORDER BY 1;
--
-- (5) member_withdraw が 042 の版か（true なら正しい）
-- SELECT position('venue_point_grants' IN pg_get_functiondef('public.member_withdraw(uuid)'::regprocedure)) > 0 AS is_042;
--
-- (6) 定数（1 行。100000・300000・24:00:00・00:10:00・Asia/Tokyo）
-- SELECT * FROM public.venue_point_config();
--
-- (6-2) 監査の表のポイントの CHECK が 1 以上の版か（1 行。定義に "points > 0" が入っていて convalidated = true なら正しい）
-- SELECT convalidated, pg_get_constraintdef(oid) FROM pg_constraint
-- WHERE conrelid = 'public.venue_point_grants'::regclass AND conname = 'venue_point_grants_points_check';
--
-- (6-3) 付与の関数が 0 ポイントを断る版か（true なら正しい）
-- SELECT position('zero_points' IN pg_get_functiondef('public.point_venue_grant(text, integer, integer, uuid, uuid, uuid)'::regprocedure)) > 0;
--
-- (7) 点検（運用が始まったあと）: 残高 = 台帳の合計（0 行なら正しい。041 の (7) と同じ）と、
--     監査の表と台帳の食い違い（0 行なら正しい。付与（points は 1 以上）には venue:<operation_id> の台帳の行がある）
-- SELECT g.id FROM public.venue_point_grants g
-- WHERE g.member_id IS NOT NULL
--   AND NOT EXISTS (SELECT 1 FROM public.point_ledger l WHERE l.operation_key = 'venue:' || g.operation_id::text);
