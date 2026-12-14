-- 031: 送料（都道府県別の固定額）を管理画面から変更できるようにする表 shipping_rates
--
-- Supabase の SQL Editor で実行する。何度実行しても同じ結果になるように書いている
-- （CREATE TABLE IF NOT EXISTS、INSERT ... ON CONFLICT DO NOTHING、ENABLE ROW LEVEL SECURITY、REVOKE / GRANT は繰り返しても同じ）。
--
-- 目的:
--   これまでコード内（routes/shipping.py の RATES）に固定していた 47 都道府県の送料を DB に持ち、管理画面から変更できるようにする。
--   初期値は現在の RATES と同じなので、実行しただけでは送料は変わらない。
--   既に値がある場合の再実行では上書きしない（管理画面で変えた値を保つ）。
--   表がまだ無い（この移行の前）か、空（0 行）のときだけ、バックエンドがコード内の既定値 RATES で動く。
--   それ以外（読み込みの失敗・47 件に欠け・不正値・重複・未対応の名前）は障害とみなし、注文は決済を始めず 503 を返す。
--   この表は、サーバー（service_role）だけが読み書きする。公開の読み取りは許さない（公開 API はバックエンド経由）。

BEGIN;

-- 1. 送料の表
CREATE TABLE IF NOT EXISTS shipping_rates (
    -- 都道府県名（例 '東京都'）
    prefecture text        PRIMARY KEY,
    -- 送料（円）。0 以上 100000 以下の整数
    fee        integer     NOT NULL CHECK (fee >= 0 AND fee <= 100000),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- 2. RLS を有効にし、anon・authenticated からは読み書きできないようにする（service_role だけが読み書きする）
ALTER TABLE shipping_rates ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON shipping_rates FROM anon, authenticated;

-- 3. サーバー（service_role）に権限を付ける
GRANT ALL ON shipping_rates TO service_role;

-- 4. 現在の送料を初期投入する（すでにある都道府県は上書きしない）
INSERT INTO shipping_rates (prefecture, fee) VALUES
    ('北海道', 1600),
    ('青森県', 1200),
    ('岩手県', 1200),
    ('宮城県', 1200),
    ('秋田県', 1200),
    ('山形県', 1200),
    ('福島県', 1200),
    ('茨城県', 1000),
    ('栃木県', 1000),
    ('群馬県', 1000),
    ('埼玉県', 1000),
    ('千葉県', 1000),
    ('東京都', 1000),
    ('神奈川県', 1000),
    ('山梨県', 1000),
    ('長野県', 1000),
    ('新潟県', 1000),
    ('富山県', 1100),
    ('石川県', 1100),
    ('福井県', 1100),
    ('静岡県', 1100),
    ('愛知県', 1100),
    ('三重県', 1100),
    ('岐阜県', 1100),
    ('大阪府', 1200),
    ('京都府', 1200),
    ('兵庫県', 1200),
    ('奈良県', 1200),
    ('和歌山県', 1200),
    ('滋賀県', 1200),
    ('鳥取県', 1300),
    ('島根県', 1300),
    ('岡山県', 1300),
    ('広島県', 1300),
    ('山口県', 1300),
    ('香川県', 1300),
    ('徳島県', 1300),
    ('愛媛県', 1300),
    ('高知県', 1300),
    ('福岡県', 1400),
    ('佐賀県', 1400),
    ('長崎県', 1400),
    ('熊本県', 1400),
    ('大分県', 1400),
    ('宮崎県', 1400),
    ('鹿児島県', 1400),
    ('沖縄県', 1800)
ON CONFLICT (prefecture) DO NOTHING;

COMMIT;

-- 5. Supabase の API に変更を知らせる
NOTIFY pgrst, 'reload schema';
