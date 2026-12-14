-- 029: 注文に checkout_id（購入ごとの UUID）を追加し、同じ購入の二重保存を防ぐ
--
-- Supabase の SQL Editor で実行する。何度実行しても同じ結果になるように書いている
-- （ADD COLUMN IF NOT EXISTS、CREATE UNIQUE INDEX IF NOT EXISTS は繰り返しても同じ）。
--
-- 目的:
--   購入画面が 1 回の購入ごとに作る checkout_id を注文に保存する。
--   決済は成功したが応答が画面に届かず、購入者が押し直したときに、
--   同じ checkout_id の注文が既にあれば決済せずその注文を返す（二重請求の防止）。
--   同時に 2 回送られても、UNIQUE インデックスで 2 件目の保存が拒否される。
--   checkout_id が NULL の行（既存の注文・checkout_id を付けない要求）は何件あってもよい。
-- 前提: バックエンドが orders.checkout_id を使う。デプロイの前に実行する。

BEGIN;

-- 1. 購入ごとの UUID（NULL 可。既存の行は NULL のまま）
ALTER TABLE orders ADD COLUMN IF NOT EXISTS checkout_id uuid;

-- 2. checkout_id が NULL でない行だけの UNIQUE インデックス
CREATE UNIQUE INDEX IF NOT EXISTS orders_checkout_id_key ON orders (checkout_id) WHERE checkout_id IS NOT NULL;

COMMIT;

-- 3. Supabase の API に変更を知らせる
NOTIFY pgrst, 'reload schema';
