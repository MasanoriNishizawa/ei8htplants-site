-- 027: 商品にブランド（brands）を持たせる
--
-- Supabase の SQL Editor で実行する。何度実行しても同じ結果になる（ADD COLUMN IF NOT EXISTS）。
--
-- 目的: 商品をブランド別のショップに出し分ける。キーは 'ei8htplants' / 'habitat-oides' / 'hue'
--       （フロントの SiteKey と同じ）。複数ブランドに出せるよう配列にする。
--       既存の商品は既定値により ['ei8htplants'] になる。
-- 前提: バックエンド（products.py）が brands を保存・絞り込みに使う。デプロイの前に実行する。

ALTER TABLE products
    ADD COLUMN IF NOT EXISTS brands text[] NOT NULL DEFAULT '{ei8htplants}';

-- 値の制約: 1 件以上、かつ許可された 3 キーだけで構成する。
-- 制約名を付け、すでにあれば作らない（再実行しても壊れない）。
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'products_brands_check' AND conrelid = 'public.products'::regclass
    ) THEN
        ALTER TABLE products
            ADD CONSTRAINT products_brands_check
            CHECK (cardinality(brands) >= 1 AND brands <@ ARRAY['ei8htplants','habitat-oides','hue']::text[]);
    END IF;
END $$;
