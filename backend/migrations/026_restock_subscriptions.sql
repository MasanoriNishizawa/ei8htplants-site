-- 026: 再入荷通知の登録テーブル（restock_subscriptions）を作る
--
-- Supabase の SQL Editor で実行する。何度実行しても同じ結果になる
-- （CREATE TABLE IF NOT EXISTS、CREATE UNIQUE INDEX IF NOT EXISTS、ENABLE ROW LEVEL SECURITY、REVOKE / GRANT は繰り返しても同じ）。
--
-- 目的: 売り切れの商品について「再入荷したらメールで知らせてほしい」という登録を保存する。
--       管理者が商品の在庫を 0 から 1 以上にしたとき、バックエンドが未通知の登録者へメールを送り、
--       notified_at に送信日時を入れる（二重送信の防止にも使う。cron.py のリマインドと同じ方式）。
--
-- 前提: サーバー（backend/app/routes/restock.py と products.py）は service_role のキー（admin_supabase）で
--       読み書きする。メールアドレスを含むため、anon・authenticated には一切の権限を付けない。
--       二重オプトイン: 登録直後は未確認で、確認メールのリンクから確認（confirmed_at）が入った登録にだけ再入荷メールを送る。
--       デプロイの前に実行する（実行しないと登録 API が 500 になる）。

BEGIN;

-- 1. テーブルを作る
CREATE TABLE IF NOT EXISTS restock_subscriptions (
    -- 登録の ID
    id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    -- 対象の商品（商品を削除したら登録も消える）
    product_id  UUID        NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    -- 通知先のメールアドレス（API が小文字にそろえて保存する）
    email       TEXT        NOT NULL,
    -- 通知メールの言語（ja か en）
    lang        TEXT        NOT NULL DEFAULT 'ja' CHECK (lang IN ('ja', 'en')),
    -- 登録した日時
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- 再入荷メールを送った日時（NULL なら未通知）
    notified_at TIMESTAMPTZ,
    -- 確認メールのリンクに入れたトークンの SHA-256（16 進文字列）。トークンそのものは保存しない
    confirm_token_hash TEXT,
    -- 確認メールを最後に送った日時（短時間の再送を防ぐのに使う）
    confirm_sent_at TIMESTAMPTZ,
    -- 本人が確認メールのリンクで登録を確認した日時（NULL なら未確認。未確認の登録には再入荷メールを送らない）
    confirmed_at TIMESTAMPTZ
);

-- 2. 同じ商品×同じメールの重複登録を防ぐ（API はこの制約を使って重複を無視する）
--    upsert の on_conflict に使うため、式ではなく列そのものの一意制約にしている
CREATE UNIQUE INDEX IF NOT EXISTS restock_subscriptions_product_email_key
    ON restock_subscriptions (product_id, email);

-- 2-2. 確認トークンのハッシュで登録を引くための一意索引（NULL は対象外）
CREATE UNIQUE INDEX IF NOT EXISTS restock_subscriptions_confirm_token_hash_key
    ON restock_subscriptions (confirm_token_hash) WHERE confirm_token_hash IS NOT NULL;

-- 3. 商品ごとの「確認済みで未通知の登録」を引くための索引
CREATE INDEX IF NOT EXISTS restock_subscriptions_product_pending_idx
    ON restock_subscriptions (product_id) WHERE notified_at IS NULL AND confirmed_at IS NOT NULL;

-- 4. RLS を有効にし、anon・authenticated からは読み書きできないようにする
--    （ポリシーを作らないので、RLS を通らない service_role だけが読み書きできる）
ALTER TABLE restock_subscriptions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON restock_subscriptions FROM anon, authenticated;

-- 5. サーバー（service_role）に必要な権限を付ける（018・020 を参照）
GRANT SELECT, INSERT, UPDATE ON restock_subscriptions TO service_role;

COMMIT;

-- 6. Supabase の API にテーブルの追加を知らせる
NOTIFY pgrst, 'reload schema';
