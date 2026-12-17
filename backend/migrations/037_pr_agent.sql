-- 037: 広報部エージェント（段階 1）の表と DB 関数を作る。
--
-- Supabase の SQL Editor で実行する。何度実行しても同じ結果になるように書いている
-- （CREATE TABLE IF NOT EXISTS・ADD COLUMN IF NOT EXISTS・CREATE INDEX IF NOT EXISTS・
--   CREATE OR REPLACE FUNCTION・制約は「無ければ作る」・INSERT ... ON CONFLICT DO NOTHING・REVOKE / GRANT）。
-- 書き換え前の 037（pr_reserve_call に p_month がある版・pr_make_article に版の引数が無い版）がすでに流れている DB に
-- もう一度流しても同じ結果になるよう、引数の形を変えた関数は、作る前に古い形を DROP FUNCTION IF EXISTS で消す
-- （CREATE OR REPLACE は引数の形が違うと別の関数として増えるため、消さないと古い形が呼べるまま残る）。
--
-- 目的:
--   公開済みの自社情報をもとに、3 ブランドの SNS・記事の発信案を毎朝 AI（Gemini）に作らせ、
--   管理画面で見て、編集・採用・却下・記事の下書き化をする。この段階では自動公開も SNS 投稿もしない。
--
-- 表:
--   pr_settings  : 設定（1 行だけ）。月の呼び出し上限・手動生成の 1 日上限・動かすブランド
--   pr_runs      : 生成の実行 1 回分の記録（対象日・種別・状態・試行番号・期限・件数・捨てた理由の種類別の数・トークン数）
--   pr_proposals : 発信案（提案）1 件ずつ
--   pr_usage     : Gemini の呼び出し 1 回ごとの予算の予約と実績（月ごとに数える）
--
-- DB 関数（すべて service_role だけが実行できる）:
--   pr_claim_run      : 実行枠の確保（毎朝の cron は「対象日 × cron」で 1 件だけ。手動は 1 日の上限まで。冪等）
--   pr_reserve_call   : Gemini を呼ぶ前に月の予算枠を 1 回分予約する（予算の月はその時点の日本時間で関数が決める。
--                       設定の行が無い・ブランドが無効・上限を超えるなら予約しない）
--   pr_settle_call    : 予約した呼び出しの結果（成功・失敗・結果不明・トークン数）を記録する
--   pr_finish_run     : 実行の結果と提案の保存を 1 つのトランザクションで行う（試行番号が今のものと同じときだけ）
--   pr_make_article   : 記事の提案から、非公開の記事（下書き）を 1 回だけ作り、記事 ID を提案に保存する
--                       （読んだときの版 updated_at が行ロックのあとも同じときだけ）
--
-- 方針:
--   - 二重実行・費用の上限は、Python の「確認してから実行」ではなく、この DB 関数の中で原子的に確保する
--     （同じキーの処理は pg_advisory_xact_lock または行ロックで直列にする）。Gemini との通信中はロックを持たない
--   - 新しい表は RLS を有効にし、ポリシーは作らない。anon・authenticated には何の権限も与えない（019・036 と同じ）
--   - articles には列を足さない（公開の API が select('*') で返すため、内部の情報を載せない）
--   - プロンプト・生成文の原文・エラーの原文・API キーは pr_runs に保存しない（error_summary は型名とコードだけ）
-- 前提: 011（articles）・012（articles.product_ids）が適用済み。バックエンド（app/services/pr・app/routes/pr.py）のデプロイ前に実行する。

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. 設定（1 行だけの表）
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.pr_settings (
    -- 常に 1（1 行だけにするための主キー）
    id                  smallint    PRIMARY KEY DEFAULT 1,
    -- 1 か月（日本時間の暦月）に Gemini を呼んでよい回数の上限。結果不明の通信失敗・再試行も 1 回と数える
    monthly_call_limit  integer     NOT NULL DEFAULT 200,
    -- 管理画面からの手動の追加生成を、1 日（日本時間）に何回まで許すか
    manual_daily_limit  integer     NOT NULL DEFAULT 5,
    -- 提案を作るブランドのキー（'ei8htplants' / 'habitat-oides' / 'hue'。商品の brands と同じ表記）
    enabled_brands      text[]      NOT NULL DEFAULT '{ei8htplants,habitat-oides,hue}',
    updated_at          timestamptz NOT NULL DEFAULT now()
);

DO $$
BEGIN
    -- 1-1. 1 行だけにする（id = 1 以外を入れさせない）
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pr_settings_singleton_check' AND conrelid = 'public.pr_settings'::regclass) THEN
        ALTER TABLE public.pr_settings ADD CONSTRAINT pr_settings_singleton_check CHECK (id = 1);
    END IF;
    -- 1-2. 上限の値の範囲（0 以下や極端に大きい値で費用が膨らまないようにする）
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pr_settings_limits_check' AND conrelid = 'public.pr_settings'::regclass) THEN
        ALTER TABLE public.pr_settings ADD CONSTRAINT pr_settings_limits_check
            CHECK (monthly_call_limit BETWEEN 0 AND 2000 AND manual_daily_limit BETWEEN 0 AND 20);
    END IF;
    -- 1-3. ブランドのキーは 3 つのどれか
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pr_settings_brands_check' AND conrelid = 'public.pr_settings'::regclass) THEN
        ALTER TABLE public.pr_settings ADD CONSTRAINT pr_settings_brands_check
            CHECK (enabled_brands <@ ARRAY['ei8htplants','habitat-oides','hue']::text[]);
    END IF;
END $$;

-- 1-4. 既定の 1 行を入れる（すでにあれば何もしない。管理者が変えた値は上書きしない）
INSERT INTO public.pr_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 2. 実行の記録
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.pr_runs (
    id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    -- 対象日（日本時間の日付）
    target_date      date        NOT NULL,
    -- 種別（cron = 毎朝の自動、manual = 管理画面からの手動の追加生成）
    kind             text        NOT NULL,
    -- その日・その種別の中での通し番号（cron は常に 1。manual は 1 から上限まで）
    seq              integer     NOT NULL DEFAULT 1,
    -- 手動の追加生成で画面が作るリクエスト固有の ID（同じ ID の再送は同じ実行として扱う）。cron は NULL
    request_id       uuid,
    -- 状態（running = 実行中、succeeded = 全ブランド成功、partial = 一部のブランドが失敗、failed = 全部失敗）
    status           text        NOT NULL DEFAULT 'running',
    -- 試行番号（期限切れで再開するたびに 1 増える。古い試行が戻ってきても結果を採用しないために使う）
    attempt_no       integer     NOT NULL DEFAULT 1,
    -- この試行の期限。過ぎても running のままなら、落ちたとみなして再開してよい
    lease_until      timestamptz,
    -- 保存した提案の数
    proposals_saved  integer     NOT NULL DEFAULT 0,
    -- 検査に通らず捨てた案の数
    discarded_count  integer     NOT NULL DEFAULT 0,
    -- 捨てた理由の種類ごとの数（例 {"banned_phrase": 1, "unknown_number": 2}）。文の原文は入れない
    discard_reasons  jsonb       NOT NULL DEFAULT '{}'::jsonb,
    -- ブランドごとの結果（例 {"hue": "ok", "ei8htplants": "failed"}）
    brand_results    jsonb       NOT NULL DEFAULT '{}'::jsonb,
    -- この試行で Gemini を呼んだ回数（再試行を含む）
    gemini_calls     integer     NOT NULL DEFAULT 0,
    -- 入力・出力のトークン数の合計（応答に無ければ 0）
    input_tokens     integer     NOT NULL DEFAULT 0,
    output_tokens    integer     NOT NULL DEFAULT 0,
    -- 失敗したときの要約（例外の型名とコードだけ。例 'ServerError(code=503)'）。原文は入れない
    error_summary    text,
    started_at       timestamptz NOT NULL DEFAULT now(),
    finished_at      timestamptz,
    created_at       timestamptz NOT NULL DEFAULT now()
);

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pr_runs_kind_check' AND conrelid = 'public.pr_runs'::regclass) THEN
        ALTER TABLE public.pr_runs ADD CONSTRAINT pr_runs_kind_check CHECK (kind IN ('cron', 'manual'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pr_runs_status_check' AND conrelid = 'public.pr_runs'::regclass) THEN
        ALTER TABLE public.pr_runs ADD CONSTRAINT pr_runs_status_check
            CHECK (status IN ('running', 'succeeded', 'partial', 'failed'));
    END IF;
    -- 2-1. 「対象日 × 種別 × 通し番号」で 1 件だけ（cron は通し番号 1 だけなので、1 日 1 件になる）
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pr_runs_target_kind_seq_key' AND conrelid = 'public.pr_runs'::regclass) THEN
        ALTER TABLE public.pr_runs ADD CONSTRAINT pr_runs_target_kind_seq_key UNIQUE (target_date, kind, seq);
    END IF;
    -- 2-2. cron の通し番号は 1 だけ
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pr_runs_cron_seq_check' AND conrelid = 'public.pr_runs'::regclass) THEN
        ALTER TABLE public.pr_runs ADD CONSTRAINT pr_runs_cron_seq_check CHECK (kind <> 'cron' OR seq = 1);
    END IF;
END $$;

-- 2-3. 手動のリクエスト固有 ID は重複させない（同じ ID の再送を同じ実行にする）
CREATE UNIQUE INDEX IF NOT EXISTS pr_runs_request_id_key ON public.pr_runs (request_id) WHERE request_id IS NOT NULL;
-- 2-4. 管理画面の「最新 30 件」用
CREATE INDEX IF NOT EXISTS pr_runs_created_at_idx ON public.pr_runs (created_at DESC);

-- ---------------------------------------------------------------------------
-- 3. 提案
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.pr_proposals (
    id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    -- 対象日（日本時間の日付。どの日の提案か）
    target_date      date        NOT NULL,
    -- チャンネル（instagram / x / threads / article）
    channel          text        NOT NULL,
    -- ブランドのキー（ei8htplants / habitat-oides / hue）
    brand            text        NOT NULL,
    -- 題（SNS は管理画面で見分けるための短い題、記事は記事のタイトル）
    title            text        NOT NULL,
    -- 本文（SNS は投稿文。記事は「## 見出し」の行と段落を空行で区切ったテキスト）。差し込み記法はサーバーが実際の値に置き換え済み
    body             text        NOT NULL,
    -- ハッシュタグ（先頭の # は付けない文字列の配列）
    hashtags         jsonb       NOT NULL DEFAULT '[]'::jsonb,
    -- この話題を選んだ理由（管理者向けの説明）
    rationale        text,
    -- 材料の参照（[{"type": "event", "id": "..."}] の配列）
    source_refs      jsonb       NOT NULL DEFAULT '[]'::jsonb,
    -- 画像の案（どんな写真を使うとよいか。文だけ。画像は作らない）
    image_idea       text,
    -- 話題のキー（英小文字・数字・-・_。重複を避けるために次回の生成へ渡す）
    topic_key        text        NOT NULL,
    -- 状態（proposed = 提案、adopted = 採用、rejected = 却下、drafted = 記事の下書きにした）
    status           text        NOT NULL DEFAULT 'proposed',
    -- 却下の理由（任意）
    reject_reason    text,
    -- 管理者が題・本文・ハッシュタグを編集したか
    edited           boolean     NOT NULL DEFAULT false,
    -- 下書きにした記事の ID（記事の提案だけ。1 つの提案から記事は 1 つだけ）
    article_id       uuid        REFERENCES public.articles(id) ON DELETE SET NULL,
    -- この提案を作った実行
    run_id           uuid        REFERENCES public.pr_runs(id) ON DELETE SET NULL,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now()
);

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pr_proposals_channel_check' AND conrelid = 'public.pr_proposals'::regclass) THEN
        ALTER TABLE public.pr_proposals ADD CONSTRAINT pr_proposals_channel_check
            CHECK (channel IN ('instagram', 'x', 'threads', 'article'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pr_proposals_brand_check' AND conrelid = 'public.pr_proposals'::regclass) THEN
        ALTER TABLE public.pr_proposals ADD CONSTRAINT pr_proposals_brand_check
            CHECK (brand IN ('ei8htplants', 'habitat-oides', 'hue'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pr_proposals_status_check' AND conrelid = 'public.pr_proposals'::regclass) THEN
        ALTER TABLE public.pr_proposals ADD CONSTRAINT pr_proposals_status_check
            CHECK (status IN ('proposed', 'adopted', 'rejected', 'drafted'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pr_proposals_json_check' AND conrelid = 'public.pr_proposals'::regclass) THEN
        ALTER TABLE public.pr_proposals ADD CONSTRAINT pr_proposals_json_check
            CHECK (jsonb_typeof(hashtags) = 'array' AND jsonb_typeof(source_refs) = 'array');
    END IF;
    -- 3-1. 長さの上限（API でも確かめるが、DB でも守る）
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pr_proposals_length_check' AND conrelid = 'public.pr_proposals'::regclass) THEN
        ALTER TABLE public.pr_proposals ADD CONSTRAINT pr_proposals_length_check
            CHECK (char_length(title) BETWEEN 1 AND 100 AND char_length(body) BETWEEN 1 AND 4000
                   AND char_length(coalesce(reject_reason, '')) <= 200);
    END IF;
    -- 3-2. 記事にした提案は記事の提案だけ
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pr_proposals_article_channel_check' AND conrelid = 'public.pr_proposals'::regclass) THEN
        ALTER TABLE public.pr_proposals ADD CONSTRAINT pr_proposals_article_channel_check
            CHECK (article_id IS NULL OR channel = 'article');
    END IF;
END $$;

-- 3-3. 1 つの記事は 1 つの提案からだけ（二重作成の防止）
CREATE UNIQUE INDEX IF NOT EXISTS pr_proposals_article_id_key ON public.pr_proposals (article_id) WHERE article_id IS NOT NULL;
-- 3-4. 一覧（対象日の新しい順）と絞り込み・重複避け（ブランドごとの直近の話題）用
CREATE INDEX IF NOT EXISTS pr_proposals_target_date_idx ON public.pr_proposals (target_date DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS pr_proposals_brand_date_idx ON public.pr_proposals (brand, target_date DESC);
CREATE INDEX IF NOT EXISTS pr_proposals_status_idx ON public.pr_proposals (status);

-- ---------------------------------------------------------------------------
-- 4. 呼び出しの予算
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.pr_usage (
    id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    -- どの実行の呼び出しか
    run_id         uuid        REFERENCES public.pr_runs(id) ON DELETE SET NULL,
    -- 数える月（日本時間の 'YYYY-MM'）
    month          text        NOT NULL,
    -- どのブランドの生成か
    brand          text        NOT NULL,
    -- 状態（reserved = 予約して呼び出し中、succeeded = 成功、failed = 失敗の応答、unknown = 結果不明の通信失敗）。
    -- どの状態も月の回数に 1 回として数える
    status         text        NOT NULL DEFAULT 'reserved',
    input_tokens   integer     NOT NULL DEFAULT 0,
    output_tokens  integer     NOT NULL DEFAULT 0,
    created_at     timestamptz NOT NULL DEFAULT now(),
    settled_at     timestamptz
);

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pr_usage_status_check' AND conrelid = 'public.pr_usage'::regclass) THEN
        ALTER TABLE public.pr_usage ADD CONSTRAINT pr_usage_status_check
            CHECK (status IN ('reserved', 'succeeded', 'failed', 'unknown'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pr_usage_month_check' AND conrelid = 'public.pr_usage'::regclass) THEN
        ALTER TABLE public.pr_usage ADD CONSTRAINT pr_usage_month_check CHECK (month ~ '^[0-9]{4}-[0-9]{2}$');
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS pr_usage_month_idx ON public.pr_usage (month);

-- ---------------------------------------------------------------------------
-- 5. RLS と権限（service_role だけ）
-- ---------------------------------------------------------------------------
ALTER TABLE public.pr_settings  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pr_runs      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pr_proposals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pr_usage     ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.pr_settings, public.pr_runs, public.pr_proposals, public.pr_usage FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.pr_settings, public.pr_runs, public.pr_proposals, public.pr_usage TO service_role;

-- ---------------------------------------------------------------------------
-- 6. 実行枠の確保
-- ---------------------------------------------------------------------------
-- 引数:
--   p_target_date   : 対象日（日本時間）
--   p_kind          : 'cron' / 'manual'
--   p_request_id    : 手動のリクエスト固有 ID（cron は NULL）
--   p_lease_seconds : この試行の期限（秒）
-- 戻り値（jsonb）:
--   {"result": "claimed",   "run_id", "attempt_no"}  確保できた（この試行で生成してよい）
--   {"result": "done",      "run_id", "status"}      その日の cron はもう終わっている（succeeded / partial）
--   {"result": "busy",      "run_id"}                別の試行が期限内で実行中
--   {"result": "duplicate", "run_id", "status"}      同じリクエスト固有 ID の手動の実行がもうある
--   {"result": "limit"}                              その日の手動の上限に達している
CREATE OR REPLACE FUNCTION public.pr_claim_run(
    p_target_date date, p_kind text, p_request_id uuid, p_lease_seconds integer
)
RETURNS jsonb
LANGUAGE plpgsql
-- 関数の中の名前の解決先を固定する（呼び出し側の search_path に左右されないようにする）
SET search_path = public, pg_temp
AS $$
DECLARE
    -- 既存の実行の行
    r public.pr_runs%ROWTYPE;
    -- 確保した実行の ID
    v_id uuid;
    -- その日の手動の実行の数
    v_count integer;
    -- 手動の 1 日の上限（pr_settings。無ければ 5）
    v_limit integer;
BEGIN
    IF p_kind = 'cron' THEN
        -- 1. cron: まず挿入を試す（一意制約で 1 日 1 件だけ）
        INSERT INTO public.pr_runs (target_date, kind, seq, status, attempt_no, lease_until)
        VALUES (p_target_date, 'cron', 1, 'running', 1, now() + make_interval(secs => p_lease_seconds))
        ON CONFLICT (target_date, kind, seq) DO NOTHING
        RETURNING id INTO v_id;
        IF v_id IS NOT NULL THEN
            RETURN jsonb_build_object('result', 'claimed', 'run_id', v_id, 'attempt_no', 1);
        END IF;
        -- 2. すでに行がある: 行ロックを取って状態を見る
        SELECT * INTO r FROM public.pr_runs
        WHERE target_date = p_target_date AND kind = 'cron' AND seq = 1 FOR UPDATE;
        IF r.status IN ('succeeded', 'partial') THEN
            RETURN jsonb_build_object('result', 'done', 'run_id', r.id, 'status', r.status);
        END IF;
        IF r.status = 'running' AND r.lease_until IS NOT NULL AND r.lease_until > now() THEN
            RETURN jsonb_build_object('result', 'busy', 'run_id', r.id);
        END IF;
        -- 3. 失敗した・期限切れの実行は、試行番号を 1 増やして再開する（集計は新しい試行のものにする）
        UPDATE public.pr_runs SET
            status = 'running', attempt_no = r.attempt_no + 1,
            lease_until = now() + make_interval(secs => p_lease_seconds),
            proposals_saved = 0, discarded_count = 0, discard_reasons = '{}'::jsonb, brand_results = '{}'::jsonb,
            gemini_calls = 0, input_tokens = 0, output_tokens = 0, error_summary = NULL,
            started_at = now(), finished_at = NULL
        WHERE id = r.id;
        RETURN jsonb_build_object('result', 'claimed', 'run_id', r.id, 'attempt_no', r.attempt_no + 1);
    ELSIF p_kind = 'manual' THEN
        IF p_request_id IS NULL THEN
            RAISE EXCEPTION 'request_id_required' USING ERRCODE = 'P0001';
        END IF;
        -- 4. 手動: 同じリクエスト固有 ID の確保を直列にする（日付をまたぐ再送でも同じロックになるよう、キーに日付を含めない）。
        --    続けて、同じ日の手動の確保を直列にする。ロックを取る順番は常に「ID → 日付」なので、互いに待ち合って止まることはない
        --    （どちらもトランザクションの終わりで自動的に解放される）
        PERFORM pg_advisory_xact_lock(hashtext('pr_request:' || p_request_id::text));
        PERFORM pg_advisory_xact_lock(hashtext('pr_manual:' || p_target_date::text));
        -- 4-1. 期限を過ぎても running のままの手動の実行（途中で落ちた・結果の保存に失敗した）を failed にする。
        --      cron の期限切れの再開と同じ考え方。手動は再開せず閉じるだけ（費用がかかった可能性があるので、1 日の回数には数えたまま）
        UPDATE public.pr_runs SET
            status = 'failed', error_summary = coalesce(error_summary, 'lease_expired'),
            lease_until = NULL, finished_at = now()
        WHERE kind = 'manual' AND status = 'running' AND lease_until IS NOT NULL AND lease_until <= now();
        -- 5. 同じリクエスト固有 ID の再送なら、前の実行を返す（もう 1 回は数えない）
        SELECT * INTO r FROM public.pr_runs WHERE request_id = p_request_id;
        IF FOUND THEN
            RETURN jsonb_build_object('result', 'duplicate', 'run_id', r.id, 'status', r.status);
        END IF;
        -- 6. その日の残りの回数を確かめる（失敗した実行も費用がかかるので 1 回と数える）
        SELECT coalesce((SELECT manual_daily_limit FROM public.pr_settings WHERE id = 1), 5) INTO v_limit;
        SELECT count(*) INTO v_count FROM public.pr_runs WHERE target_date = p_target_date AND kind = 'manual';
        IF v_count >= v_limit THEN
            RETURN jsonb_build_object('result', 'limit');
        END IF;
        -- 7. 通し番号を付けて確保する。万一、一意制約にぶつかったら（同じ ID が別の経路で先に入った）、
        --    500 にせず「再送」として前の実行を返す
        BEGIN
            INSERT INTO public.pr_runs (target_date, kind, seq, request_id, status, attempt_no, lease_until)
            VALUES (p_target_date, 'manual', v_count + 1, p_request_id, 'running', 1, now() + make_interval(secs => p_lease_seconds))
            RETURNING id INTO v_id;
        EXCEPTION WHEN unique_violation THEN
            SELECT * INTO r FROM public.pr_runs WHERE request_id = p_request_id;
            IF FOUND THEN
                RETURN jsonb_build_object('result', 'duplicate', 'run_id', r.id, 'status', r.status);
            END IF;
            RAISE;
        END;
        RETURN jsonb_build_object('result', 'claimed', 'run_id', v_id, 'attempt_no', 1);
    ELSE
        RAISE EXCEPTION 'invalid_kind' USING ERRCODE = 'P0001';
    END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 7. 予算の予約（Gemini を呼ぶ前）。予算の月は引数で受け取らず、関数の中でその時点の日本時間から決める
-- ---------------------------------------------------------------------------
-- 7-1. 書き換え前の 037 の引数の形（p_month つき）を消す（再実行のとき。残すと古い形でも、対象日の月で予約できてしまう）
DROP FUNCTION IF EXISTS public.pr_reserve_call(uuid, integer, text, text);

-- 引数: p_run_id・p_attempt_no（今の試行か確かめる）、p_brand（ブランドのキー）
-- 戻り値（jsonb）:
--   {"ok": true,  "usage_id", "month", "used", "limit"}       予約できた（呼んでよい）。month は計上した月（日本時間の 'YYYY-MM'）
--   {"ok": false, "reason": "budget", "month", "used", "limit"} 月の上限に達している（呼ばない）
--   {"ok": false, "reason": "stale"}                          試行が古い・実行中でない・期限切れ（呼ばない）
--   {"ok": false, "reason": "no_settings"}                    設定の行が無い（呼ばない）
--   {"ok": false, "reason": "disabled"}                       ブランドが設定で有効でない（呼ばない）
CREATE OR REPLACE FUNCTION public.pr_reserve_call(
    p_run_id uuid, p_attempt_no integer, p_brand text
)
RETURNS jsonb
LANGUAGE plpgsql
-- 関数の中の名前の解決先を固定する（呼び出し側の search_path に左右されないようにする）
SET search_path = public, pg_temp
AS $$
DECLARE
    -- 予算を数える月（この呼び出しの時点の日本時間の 'YYYY-MM'。ロック・集計・予約のすべてに同じ値を使う）
    v_month text := to_char(now() AT TIME ZONE 'Asia/Tokyo', 'YYYY-MM');
    -- その月にすでに予約・使用した回数
    v_used integer;
    -- 月の上限（pr_settings）
    v_limit integer;
    -- 有効なブランド（pr_settings）
    v_brands text[];
    -- 予約した行の ID
    v_id uuid;
BEGIN
    -- 1. 同じ月の予約を直列にする（数えてから入れるまでの間に別の予約が入らないようにする）
    PERFORM pg_advisory_xact_lock(hashtext('pr_budget:' || v_month));
    -- 2. 試行が今のもので、実行中で、期限内か確かめる（古い試行・期限切れの試行に費用を使わせない）。
    --    行を FOR SHARE で読み、確かめてから予約を入れるまでの間に、実行の再開（pr_claim_run の UPDATE）や
    --    終了（pr_finish_run の FOR UPDATE）が割り込まないようにする
    PERFORM 1 FROM public.pr_runs
    WHERE id = p_run_id AND attempt_no = p_attempt_no AND status = 'running'
      AND lease_until IS NOT NULL AND lease_until > now()
    FOR SHARE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'stale');
    END IF;
    -- 3. 設定を読む。行が無ければ予約しない（既定の上限では動かさない）
    SELECT monthly_call_limit, enabled_brands INTO v_limit, v_brands FROM public.pr_settings WHERE id = 1;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'no_settings');
    END IF;
    -- 4. ブランドが設定で有効か確かめる（止めたブランドに費用を使わせない）
    IF p_brand IS NULL OR v_brands IS NULL OR NOT (p_brand = ANY (v_brands)) THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'disabled');
    END IF;
    -- 5. 上限と使用回数を比べる（どの状態の行も 1 回と数える）
    SELECT count(*) INTO v_used FROM public.pr_usage WHERE month = v_month;
    IF v_used >= v_limit THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'budget', 'month', v_month, 'used', v_used, 'limit', v_limit);
    END IF;
    -- 6. 1 回分を予約する
    INSERT INTO public.pr_usage (run_id, month, brand, status) VALUES (p_run_id, v_month, p_brand, 'reserved')
    RETURNING id INTO v_id;
    RETURN jsonb_build_object('ok', true, 'usage_id', v_id, 'month', v_month, 'used', v_used + 1, 'limit', v_limit);
END;
$$;

-- ---------------------------------------------------------------------------
-- 8. 予約した呼び出しの結果の記録
-- ---------------------------------------------------------------------------
-- 予約中（reserved）の行だけを更新する。何回呼んでも 1 回目の結果が残る。
CREATE OR REPLACE FUNCTION public.pr_settle_call(
    p_usage_id uuid, p_status text, p_input_tokens integer, p_output_tokens integer
)
RETURNS boolean
LANGUAGE plpgsql
-- 関数の中の名前の解決先を固定する（呼び出し側の search_path に左右されないようにする）
SET search_path = public, pg_temp
AS $$
BEGIN
    IF p_status NOT IN ('succeeded', 'failed', 'unknown') THEN
        RAISE EXCEPTION 'invalid_status' USING ERRCODE = 'P0001';
    END IF;
    UPDATE public.pr_usage SET
        status = p_status,
        input_tokens = greatest(coalesce(p_input_tokens, 0), 0),
        output_tokens = greatest(coalesce(p_output_tokens, 0), 0),
        settled_at = now()
    WHERE id = p_usage_id AND status = 'reserved';
    RETURN FOUND;
END;
$$;

-- ---------------------------------------------------------------------------
-- 9. 実行の終了（結果と提案の保存）
-- ---------------------------------------------------------------------------
-- 引数:
--   p_run_id・p_attempt_no: 今の試行か確かめる（違えば何もしないで false を返す）
--   p_status   : 'succeeded' / 'partial' / 'failed'
--   p_stats    : {"discarded_count", "discard_reasons", "brand_results", "gemini_calls",
--                 "input_tokens", "output_tokens", "error_summary"}
--   p_proposals: [{"target_date", "channel", "brand", "title", "body", "hashtags", "rationale",
--                  "source_refs", "image_idea", "topic_key"}, ...]（サーバーが検査済みのものだけ）
-- 戻り値: true = 保存した、false = 試行が古い・実行中でないので何もしなかった
CREATE OR REPLACE FUNCTION public.pr_finish_run(
    p_run_id uuid, p_attempt_no integer, p_status text, p_stats jsonb, p_proposals jsonb
)
RETURNS boolean
LANGUAGE plpgsql
-- 関数の中の名前の解決先を固定する（呼び出し側の search_path に左右されないようにする）
SET search_path = public, pg_temp
AS $$
DECLARE
    -- 実行の行
    r public.pr_runs%ROWTYPE;
    -- 保存した提案の数
    v_saved integer := 0;
BEGIN
    IF p_status NOT IN ('succeeded', 'partial', 'failed') THEN
        RAISE EXCEPTION 'invalid_status' USING ERRCODE = 'P0001';
    END IF;
    -- 1. 行ロックを取り、今の試行で実行中のときだけ進む
    SELECT * INTO r FROM public.pr_runs WHERE id = p_run_id FOR UPDATE;
    IF NOT FOUND OR r.attempt_no <> p_attempt_no OR r.status <> 'running' THEN
        RETURN false;
    END IF;
    -- 2. 提案を保存する（同じトランザクションなので、実行の更新と一緒に入るか、一緒に入らないかのどちらか）
    IF p_proposals IS NOT NULL AND jsonb_typeof(p_proposals) = 'array' AND jsonb_array_length(p_proposals) > 0 THEN
        INSERT INTO public.pr_proposals
            (target_date, channel, brand, title, body, hashtags, rationale, source_refs, image_idea, topic_key, run_id)
        SELECT x.target_date, x.channel, x.brand, x.title, x.body,
               coalesce(x.hashtags, '[]'::jsonb), x.rationale, coalesce(x.source_refs, '[]'::jsonb),
               x.image_idea, x.topic_key, p_run_id
        FROM jsonb_to_recordset(p_proposals) AS x(
            target_date date, channel text, brand text, title text, body text, hashtags jsonb,
            rationale text, source_refs jsonb, image_idea text, topic_key text
        );
        GET DIAGNOSTICS v_saved = ROW_COUNT;
    END IF;
    -- 3. 実行の結果を書く
    UPDATE public.pr_runs SET
        status = p_status,
        proposals_saved = v_saved,
        discarded_count = coalesce((p_stats->>'discarded_count')::integer, 0),
        discard_reasons = coalesce(p_stats->'discard_reasons', '{}'::jsonb),
        brand_results = coalesce(p_stats->'brand_results', '{}'::jsonb),
        gemini_calls = coalesce((p_stats->>'gemini_calls')::integer, 0),
        input_tokens = coalesce((p_stats->>'input_tokens')::integer, 0),
        output_tokens = coalesce((p_stats->>'output_tokens')::integer, 0),
        error_summary = left(p_stats->>'error_summary', 500),
        lease_until = NULL,
        finished_at = now()
    WHERE id = p_run_id;
    RETURN true;
END;
$$;

-- ---------------------------------------------------------------------------
-- 10. 記事の下書き化（読んだときの版 updated_at を受け取り、行ロックのあとに一致を確かめる）
-- ---------------------------------------------------------------------------
-- 10-1. 書き換え前の 037 の引数の形（版なし）を消す（再実行のとき。残すと版を確かめずに作れてしまう）
DROP FUNCTION IF EXISTS public.pr_make_article(uuid, text, text, text[]);

-- 引数:
--   p_proposal_id          : 記事の提案の ID
--   p_expected_updated_at  : サーバーが提案を読んだときの updated_at（版）。行ロックのあとの値と違えば作らない
--   p_title                : 記事のタイトル（サーバーが検査済み）
--   p_content              : 本文（BlockEditor の形のブロック配列を 1 度だけ JSON 文字列にしたもの。サーバーが検査済み）
--   p_tags                 : 記事のタグ
-- 戻り値（jsonb）: {"article_id", "created"}（created = false は、すでに作ってあった記事を返したとき）
-- 例外:
--   P0002 not_found        : 提案が無い
--   P0003 not_article      : 記事の提案ではない
--   P0004 invalid_status   : 却下済みの提案
--   P0005 stale            : 読んだあとに提案が変わった（版が違う・版が渡されていない）
-- 記事は必ず非公開（is_published = false・published_at = NULL）で作る。公開はこの関数ではしない。
CREATE OR REPLACE FUNCTION public.pr_make_article(
    p_proposal_id uuid, p_expected_updated_at timestamptz, p_title text, p_content text, p_tags text[]
)
RETURNS jsonb
LANGUAGE plpgsql
-- 関数の中の名前の解決先を固定する（呼び出し側の search_path に左右されないようにする）
SET search_path = public, pg_temp
AS $$
DECLARE
    -- 提案の行
    p public.pr_proposals%ROWTYPE;
    -- 作った記事の ID
    v_article_id uuid;
BEGIN
    -- 1. 提案の行ロックを取る（同じ提案の同時の下書き化・編集を直列にする）
    SELECT * INTO p FROM public.pr_proposals WHERE id = p_proposal_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
    END IF;
    IF p.channel <> 'article' THEN
        RAISE EXCEPTION 'not_article' USING ERRCODE = 'P0003';
    END IF;
    -- 2. すでに記事にしてあれば、その記事を返す（二重に作らない。版は問わない）
    IF p.article_id IS NOT NULL THEN
        RETURN jsonb_build_object('article_id', p.article_id, 'created', false);
    END IF;
    IF p.status = 'rejected' THEN
        RAISE EXCEPTION 'invalid_status' USING ERRCODE = 'P0004';
    END IF;
    -- 3. 行ロックのあとの版が、サーバーが読んだ版と同じか確かめる（違えば、渡された題・本文は古いので作らない）
    IF p_expected_updated_at IS NULL OR p.updated_at IS DISTINCT FROM p_expected_updated_at THEN
        RAISE EXCEPTION 'stale' USING ERRCODE = 'P0005';
    END IF;
    -- 4. 非公開の記事を作る
    INSERT INTO public.articles (title, content, image_urls, tags, is_published, published_at)
    VALUES (p_title, p_content, '{}', coalesce(p_tags, '{}'), false, NULL)
    RETURNING id INTO v_article_id;
    -- 5. 提案に記事 ID を保存し、状態を drafted にする
    UPDATE public.pr_proposals SET article_id = v_article_id, status = 'drafted', updated_at = now()
    WHERE id = p_proposal_id;
    RETURN jsonb_build_object('article_id', v_article_id, 'created', true);
END;
$$;

-- ---------------------------------------------------------------------------
-- 11. 関数の実行権限（service_role だけ）
-- ---------------------------------------------------------------------------
REVOKE EXECUTE ON FUNCTION public.pr_claim_run(date, text, uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pr_claim_run(date, text, uuid, integer) TO service_role;
REVOKE EXECUTE ON FUNCTION public.pr_reserve_call(uuid, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pr_reserve_call(uuid, integer, text) TO service_role;
REVOKE EXECUTE ON FUNCTION public.pr_settle_call(uuid, text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pr_settle_call(uuid, text, integer, integer) TO service_role;
REVOKE EXECUTE ON FUNCTION public.pr_finish_run(uuid, integer, text, jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pr_finish_run(uuid, integer, text, jsonb, jsonb) TO service_role;
REVOKE EXECUTE ON FUNCTION public.pr_make_article(uuid, timestamptz, text, text, text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pr_make_article(uuid, timestamptz, text, text, text[]) TO service_role;

COMMIT;
NOTIFY pgrst, 'reload schema';
