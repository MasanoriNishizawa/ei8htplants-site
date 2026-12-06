-- 025: workshop_reservations に reminder_sent_at（前日リマインドメールの送信日時）を追加する
--
-- Supabase の SQL Editor で実行する。何度実行しても同じ結果になる（ADD COLUMN IF NOT EXISTS）。
--
-- 目的: 前日リマインドメールの二重送信を防ぐ。
--       バックエンドは「reminder_sent_at が NULL の予約」だけを送り、送る直前に現在時刻を書き込んで
--       送信の権利を取る（同時に 2 回呼ばれても、片方だけが権利を取れる）。送信に失敗したら NULL に戻す。
--
-- 影響: 既存の予約は NULL（未送信）で始まる。列を足すだけで、既存のデータ・トリガーは変わらない
--       （023 の予約の確認トリガーは session_id・preferred_date・status の更新だけで動くので、この列の更新では動かない）。
--       デプロイの前に実行する（実行しないと、リマインドの API が列を読めず失敗する）。

BEGIN;

-- 1. 前日リマインドを送った日時（NULL なら未送信）
ALTER TABLE workshop_reservations ADD COLUMN IF NOT EXISTS reminder_sent_at timestamptz;

COMMIT;

-- 2. API（PostgREST）に列の変更をすぐ反映させる
NOTIFY pgrst, 'reload schema';
