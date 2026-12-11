-- 028: イベントの公開／非公開（events.is_published）と、応募一覧のテーブル（event_applications）を作る
--
-- Supabase の SQL Editor で実行する。何度実行しても同じ結果になるように書いている
-- （ADD COLUMN IF NOT EXISTS、CREATE TABLE IF NOT EXISTS、ENABLE ROW LEVEL SECURITY、REVOKE / GRANT は繰り返しても同じ）。
--
-- 目的:
--   1. events.is_published: 非公開のイベントを公開サイト（一覧・詳細・予約・sitemap）に出さない。
--      既存のイベントは既定値により公開のまま。
--   2. event_applications: 応募中のイベントを管理画面で記録する。「出店」で確定すると events に追加される
--      （backend/app/routes/event_applications.py）。出店料・ブースサイズは確定時に event_admin_info の info
--      （jsonb）の booth_fee・booth_size に引き継ぐ。info は jsonb なので、booth_size のための列の追加は要らない。
-- 前提: バックエンドがこれらを使う。デプロイの前に実行する。

BEGIN;

-- 1. イベントの公開／非公開（既存の行は true になる）
ALTER TABLE events ADD COLUMN IF NOT EXISTS is_published boolean NOT NULL DEFAULT true;

-- 2. 応募一覧のテーブル
CREATE TABLE IF NOT EXISTS event_applications (
    -- 応募の ID
    id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    -- イベント名
    name           text        NOT NULL,
    -- 開始日
    start_date     date        NOT NULL,
    -- 終了日（1 日だけなら NULL）
    end_date       date,
    -- 開催時間の文字列（例 '10:00〜17:00'）
    time           text,
    -- 会場名
    location       text        NOT NULL,
    -- 会場の住所
    address        text,
    -- 出店料（円）
    booth_fee      integer,
    -- ブースサイズ（例 '3m×3m'）
    booth_size     text,
    -- 出店するブランド名の一覧
    brands         text[]      NOT NULL DEFAULT '{}',
    -- 主催者の公式サイトの URL
    official_url   text,
    -- 応募の締切日
    apply_deadline date,
    -- 結果の発表日
    result_date    date,
    -- 備考
    notes          text,
    -- 状態（applied = 応募中、accepted = 出店確定、rejected = 落選）
    status         text        NOT NULL DEFAULT 'applied',
    -- 出店確定で作ったイベント（イベントを消したら NULL に戻す）
    event_id       uuid        REFERENCES events(id) ON DELETE SET NULL,
    created_at     timestamptz NOT NULL DEFAULT now(),
    updated_at     timestamptz NOT NULL DEFAULT now()
);

-- 3. status の値の制約（制約名を付け、すでにあれば作らない）
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'event_applications_status_check' AND conrelid = 'public.event_applications'::regclass
    ) THEN
        ALTER TABLE event_applications
            ADD CONSTRAINT event_applications_status_check CHECK (status IN ('applied', 'accepted', 'rejected'));
    END IF;
END $$;

-- 4. 一覧（開始日の新しい順・状態で絞り込み）のための索引
CREATE INDEX IF NOT EXISTS event_applications_start_date_idx ON event_applications (start_date DESC);
CREATE INDEX IF NOT EXISTS event_applications_status_idx ON event_applications (status);

-- 5. RLS を有効にし、anon・authenticated からは読み書きできないようにする（service_role だけが読み書きする）
ALTER TABLE event_applications ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON event_applications FROM anon, authenticated;

-- 6. サーバー（service_role）に権限を付ける
GRANT ALL ON event_applications TO service_role;

COMMIT;

-- 7. Supabase の API に変更を知らせる
NOTIFY pgrst, 'reload schema';
