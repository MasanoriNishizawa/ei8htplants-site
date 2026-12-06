-- 024: workshop_reservations.cancel_token の型を TEXT（文字数の上限なし）にそろえる
--
-- Supabase の SQL Editor で実行する。何度実行しても同じ結果になる（すでに TEXT でも変わらない）。
--
-- 経緯: 2026-12-06 に、本番でワークショップの予約が「送信に失敗しました」で失敗した。
--       本番の cancel_token が varchar(20)（20 文字まで）になっていたが、プログラムは
--       secrets.token_urlsafe(16)（約 22 文字）の合言葉を作るため、保存時に文字数オーバーになった。
--       設計書（05_データベース詳細）では TEXT なので、本番だけ設計と食い違っていた。
--       2026-12-06 に本番で同じ内容の SQL を実行して直している。この SQL はその記録で、
--       新しく環境を作り直すとき（開発・検証用など）にも同じ状態にするためのもの。
--
-- 影響: 既存の予約データは消えない。列の型を広げるだけ。

BEGIN;

-- 1. 合言葉の列を TEXT にする（すでに TEXT なら何も変わらない）
ALTER TABLE workshop_reservations ALTER COLUMN cancel_token TYPE text;

COMMIT;

-- 2. API（PostgREST）に列の変更をすぐ反映させる
NOTIFY pgrst, 'reload schema';
