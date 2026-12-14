-- 030: 購入手続きごとの決済の途中経過を記録する表 checkout_attempts と、在庫・注文保存の DB 関数を作る
--
-- Supabase の SQL Editor で実行する。何度実行しても同じ結果になるように書いている
-- （CREATE TABLE IF NOT EXISTS、ADD COLUMN IF NOT EXISTS、CREATE OR REPLACE FUNCTION、
--   ENABLE ROW LEVEL SECURITY、REVOKE / GRANT は繰り返しても同じ）。
--
-- 目的:
--   購入画面が 1 回の購入ごとに作る checkout_id（029）に、決済の途中経過と確保した在庫の状態を結び付けて記録する。
--   checkout_attempts を「この購入が今どこまで進んだか」の唯一の状態の源にする。
--   - 在庫の確保・返却・注文の保存を、DB の関数（1 トランザクション）で原子的に行う。
--     在庫の返却は stock_state が 'reserved' のときだけ 1 度だけ行われ、二重に戻らない。
--     注文の保存（orders・order_items・状態の更新）は 1 つの関数で行われ、途中で止まった中途半端な注文が残らない。
--   - 決済の前に購入内容（商品名・単価・送料・お届け先など）を snapshot に確定して保存する。
--     結果不明からの復旧では、再送時の価格や入力ではなく snapshot の内容で注文を保存する。
--     注文を保存して完了したら snapshot は NULL にして、個人情報をこの表に残さない。
--   - attempt_no が変われば Square の冪等キーも変わるので、取り消した Square の注文を再利用しない。
--   この表と関数は、サーバー（service_role）だけが使う。公開の読み取り・実行は許さない。
-- 前提: 029（orders.checkout_id とその UNIQUE インデックス）が適用済みで、バックエンドが 030 を使う。
--   デプロイの前に実行する。表や関数が無い状態で checkout_id 付きの注文が来ると、決済の前に 500 で止まる（お金は動かない）。

BEGIN;

-- 1. 決済の途中経過の表
CREATE TABLE IF NOT EXISTS checkout_attempts (
    -- 購入ごとの UUID（orders.checkout_id と同じ値）
    checkout_id        uuid        PRIMARY KEY,
    -- 購入内容の指紋（商品 ID・数量・都道府県の sha256。メールアドレスは含めない）
    fingerprint        text        NOT NULL,
    -- 何回目の試行か（未払いと確定して決済をやり直すたびに 1 増える）
    attempt_no         integer     NOT NULL DEFAULT 1,
    -- 状態（processing = 処理中、uncertain = 結果不明、failed = 未決済と確定済み、charged = 決済済み・注文未保存、completed = 注文保存済み）
    status             text        NOT NULL,
    -- この試行で作った Square の注文 ID（作る前は NULL）
    square_order_id    text,
    -- 決済が成功したときの Square の支払い ID（それまでは NULL）
    square_payment_id  text,
    -- 保存した注文（orders.id）。完了するまで NULL
    order_id           uuid,
    -- 決済の前に確定した購入内容（{"order": {orders の列}, "items": [{product_id, product_name, price, quantity}]}）。
    -- カード情報は入れない。完了したら NULL に戻す
    snapshot           jsonb,
    -- この試行で確保した在庫の状態（none = 未確保、reserved = 確保中、released = 返却済み、sold = 注文に確定）
    stock_state        text        NOT NULL DEFAULT 'none',
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now()
);

-- 1-1. 表が前の版で作られていても列がそろうようにする
ALTER TABLE checkout_attempts ADD COLUMN IF NOT EXISTS snapshot jsonb;
ALTER TABLE checkout_attempts ADD COLUMN IF NOT EXISTS stock_state text NOT NULL DEFAULT 'none';

-- 2. status・stock_state の値の制約（制約名を付け、すでにあれば作らない）
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'checkout_attempts_status_check' AND conrelid = 'public.checkout_attempts'::regclass
    ) THEN
        ALTER TABLE checkout_attempts
            ADD CONSTRAINT checkout_attempts_status_check
            CHECK (status IN ('processing', 'uncertain', 'failed', 'charged', 'completed'));
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'checkout_attempts_stock_state_check' AND conrelid = 'public.checkout_attempts'::regclass
    ) THEN
        ALTER TABLE checkout_attempts
            ADD CONSTRAINT checkout_attempts_stock_state_check
            CHECK (stock_state IN ('none', 'reserved', 'released', 'sold'));
    END IF;
END $$;

-- 3. RLS を有効にし、anon・authenticated からは読み書きできないようにする（service_role だけが読み書きする）
ALTER TABLE checkout_attempts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON checkout_attempts FROM anon, authenticated;

-- 4. サーバー（service_role）に権限を付ける
GRANT ALL ON checkout_attempts TO service_role;

-- 4-1. 在庫を戻す内部関数: 商品の行を商品 ID の昇順にすべてロックしてから、まとめて加算する。
--    引数: p_items = [{"product_id": uuid, "quantity": 数}, ...]（同じ商品が複数あれば合計する）
--    在庫の確保（attempt_reserve_stock）は商品 ID の昇順に 1 行ずつ更新するので、返却もロックの順序を ID 昇順にそろえる。
--    順序がそろっていないと、複数の商品を含む 2 つの購入で、確保と返却が同時に走ったときにデッドロックしうる。
--    attempt_release_stock・attempt_advance・attempt_save_order の中からだけ呼ぶ（外部には公開しない）。
CREATE OR REPLACE FUNCTION attempt_restore_stock_items(p_items jsonb)
RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
    -- 1. 対象の商品の行を ID の昇順にロックする（行が無い商品は無視する）
    PERFORM 1 FROM products
    WHERE id IN (SELECT (e->>'product_id')::uuid FROM jsonb_array_elements(p_items) AS e)
    ORDER BY id
    FOR UPDATE;
    -- 2. ロック済みの行へ、商品ごとの合計数量を加算する
    UPDATE products p SET stock = p.stock + s.quantity
    FROM (
        SELECT (e->>'product_id')::uuid AS product_id, sum((e->>'quantity')::integer) AS quantity
        FROM jsonb_array_elements(p_items) AS e
        GROUP BY 1
    ) AS s
    WHERE p.id = s.product_id;
END;
$$;

-- 5. 在庫の確保: 試行の在庫を、decrement_stock と同じ条件（数量が 1 以上・在庫が足りる）で全商品まとめて減らす。
--    引数: p_checkout_id = 購入の UUID、p_attempt_no = 試行の番号、p_items = [{"product_id": uuid, "quantity": 数}, ...]
--    戻り値: 確保できたら true。次のどれかなら何も変えず false
--      （行が無い・試行の番号が違う・status が processing でない・snapshot が無い・stock_state が none でない・
--       数量が不正・どれかの商品の在庫が足りない）。
--    1 つでも足りなければ内側のブロックの変更はすべて取り消される（途中まで減ったままにならない）。
CREATE OR REPLACE FUNCTION attempt_reserve_stock(p_checkout_id uuid, p_attempt_no integer, p_items jsonb)
RETURNS boolean
LANGUAGE plpgsql
AS $$
DECLARE
    -- 対象の試行の行
    a checkout_attempts%ROWTYPE;
    -- ループで取り出す商品 1 件
    it record;
    -- UPDATE が減らせた行数
    updated integer;
BEGIN
    -- 1. 試行の行を FOR UPDATE で読む（同じ試行の確保・返却・保存を直列にする）
    SELECT * INTO a FROM checkout_attempts WHERE checkout_id = p_checkout_id FOR UPDATE;
    IF NOT FOUND OR a.attempt_no IS DISTINCT FROM p_attempt_no OR a.status <> 'processing'
       OR a.snapshot IS NULL OR a.stock_state <> 'none' THEN
        RETURN false;
    END IF;
    IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
        RETURN false;
    END IF;
    -- 2. 全商品を減らす。失敗は例外にして、このブロックの変更をまとめて取り消す
    BEGIN
        -- 商品 ID の順に減らす（同時の注文とロックの順序がそろい、デッドロックしにくい）
        FOR it IN
            SELECT (e->>'product_id')::uuid AS product_id, (e->>'quantity')::integer AS quantity
            FROM jsonb_array_elements(p_items) AS e
            ORDER BY 1
        LOOP
            IF it.quantity IS NULL OR it.quantity <= 0 THEN
                RAISE EXCEPTION 'bad quantity' USING ERRCODE = 'P0001';
            END IF;
            UPDATE products SET stock = stock - it.quantity
            WHERE id = it.product_id AND stock >= it.quantity;
            GET DIAGNOSTICS updated = ROW_COUNT;
            IF updated = 0 THEN
                RAISE EXCEPTION 'out of stock' USING ERRCODE = 'P0001';
            END IF;
        END LOOP;
    EXCEPTION WHEN raise_exception THEN
        RETURN false;
    END;
    -- 3. 確保中にする
    UPDATE checkout_attempts SET stock_state = 'reserved', updated_at = now() WHERE checkout_id = p_checkout_id;
    RETURN true;
END;
$$;

-- 6. 在庫の返却: stock_state が reserved のときだけ、snapshot の商品の在庫を戻して released にする。
--    引数: p_checkout_id = 購入の UUID、p_attempt_no = 試行の番号
--    戻り値: 戻したら true。reserved でない・試行の番号が違う・行が無いときは何もせず false（二重に戻さない）。
--    戻す数量は snapshot の items から読む（呼び出し側の入力は信用しない）。
--    戻したら同じ関数の中で snapshot を NULL にする（未払いと確定した試行に、お届け先などの個人情報を残さない）。
--    運用: checkout_id 付きの試行の在庫は、お客様の再送で自動的に回収される。回収されないまま残った場合は、
--    先に Square で注文が取り消し済みで支払いが無いことを確認してから、
--    管理画面で在庫を足さず、この関数を SQL Editor から呼んで戻す（在庫の加算と状態の変更が同時に行われ、二重に戻らない）。
CREATE OR REPLACE FUNCTION attempt_release_stock(p_checkout_id uuid, p_attempt_no integer)
RETURNS boolean
LANGUAGE plpgsql
AS $$
DECLARE
    -- 対象の試行の行
    a checkout_attempts%ROWTYPE;
BEGIN
    -- 1. 試行の行を FOR UPDATE で読み、戻してよい状態かを確かめる
    SELECT * INTO a FROM checkout_attempts WHERE checkout_id = p_checkout_id FOR UPDATE;
    IF NOT FOUND OR a.attempt_no IS DISTINCT FROM p_attempt_no OR a.stock_state <> 'reserved' OR a.snapshot IS NULL THEN
        RETURN false;
    END IF;
    -- 2. snapshot の商品ごとに在庫を加算する（increment_stock と同じ。商品が消えていれば何も起きない）
    PERFORM attempt_restore_stock_items(a.snapshot->'items');
    -- 3. 返却済みにし、個人情報を含む snapshot を消す
    UPDATE checkout_attempts SET stock_state = 'released', snapshot = NULL, updated_at = now() WHERE checkout_id = p_checkout_id;
    RETURN true;
END;
$$;

-- 7. 注文の保存: orders と order_items の挿入、在庫の確定、完了への更新を 1 トランザクションで行う。
--    引数: p_checkout_id = 購入の UUID、p_attempt_no = 試行の番号、
--          p_order = orders の列（customer_name など。square_payment_id を含む）の jsonb、
--          p_items = [{"product_id", "product_name", "price", "quantity"}, ...]
--    戻り値: 1 行 (saved_order_id, created)。
--      ・新しく保存したとき: (注文の ID, true)。確認メール・管理者通知は created=true の呼び出しだけが送る。
--      ・この購入の注文がすでにあるとき: (既存の注文の ID, false)。何も挿入しない。
--          既存の注文に明細が 1 件も無いとき（別経路が本体だけ保存して止まった）は、試行を完了にせず何も変えない
--          （呼び出し側が明細欠落として 500 と管理者通知にする）。明細があるときは、この試行の在庫が reserved なら
--          同じ関数の中で戻して released にしてから（snapshot を消す前に）completed にする。sold なら在庫に触らない。
--      ・注文が無いのに、この試行の stock_state が reserved でないとき（返却済み・未確保）: 何も保存せず (NULL, false)。
--          在庫が戻されたあとに、支払い済みの注文を保存すると、在庫が合わなくなるため。呼び出し側が CRITICAL 通知と
--          500 にし、支払い済みの注文は管理者が手動で補う。
--    例外: 試行の行が無い・試行の番号が違う（NULL を含む）ときは例外（呼び出し側が 500 にする）。
--    戻り値の型を変えたので、前の版が入っていても作り直せるよう先に消す。
DROP FUNCTION IF EXISTS attempt_save_order(uuid, integer, jsonb, jsonb);
CREATE FUNCTION attempt_save_order(p_checkout_id uuid, p_attempt_no integer, p_order jsonb, p_items jsonb)
RETURNS TABLE (saved_order_id uuid, created boolean)
LANGUAGE plpgsql
AS $$
DECLARE
    -- 対象の試行の行
    a checkout_attempts%ROWTYPE;
    -- 保存した（または既にあった）注文の ID
    v_order_id uuid;
    -- 今回の呼び出しで新しく保存したか
    v_created boolean := false;
BEGIN
    -- 1. 試行の行を FOR UPDATE で読む（同じ購入の保存・返却・次の試行への遷移を直列にする）
    SELECT * INTO a FROM checkout_attempts WHERE checkout_id = p_checkout_id FOR UPDATE;
    IF NOT FOUND OR a.attempt_no IS DISTINCT FROM p_attempt_no THEN
        RAISE EXCEPTION 'attempt not found or attempt_no mismatch' USING ERRCODE = 'P0001';
    END IF;
    -- 2. すでにこの購入の注文があるかを見る
    SELECT id INTO v_order_id FROM orders WHERE checkout_id = p_checkout_id;
    IF v_order_id IS NULL THEN
        -- 3. 注文が無い。在庫がこの試行で確保中（reserved）のときだけ新規に保存する
        IF a.stock_state <> 'reserved' THEN
            RETURN QUERY SELECT NULL::uuid, false;
            RETURN;
        END IF;
        INSERT INTO orders (
            customer_name, customer_email, customer_phone, postal_code, prefecture, city,
            address_line1, address_line2, note, subtotal, shipping_fee, total, status, square_payment_id, checkout_id
        ) VALUES (
            p_order->>'customer_name', p_order->>'customer_email', p_order->>'customer_phone', p_order->>'postal_code',
            p_order->>'prefecture', p_order->>'city', p_order->>'address_line1', p_order->>'address_line2',
            p_order->>'note', (p_order->>'subtotal')::integer, (p_order->>'shipping_fee')::integer,
            (p_order->>'total')::integer, 'paid', p_order->>'square_payment_id', p_checkout_id
        )
        ON CONFLICT (checkout_id) WHERE checkout_id IS NOT NULL DO NOTHING
        RETURNING id INTO v_order_id;
        IF v_order_id IS NOT NULL THEN
            v_created := true;
            -- 4. 明細を挿入する（商品が消えていても保存できるよう、商品が無ければ product_id は NULL にする）
            INSERT INTO order_items (order_id, product_id, product_name, price, quantity)
            SELECT v_order_id,
                   (SELECT pr.id FROM products pr WHERE pr.id = (e->>'product_id')::uuid),
                   e->>'product_name', (e->>'price')::integer, (e->>'quantity')::integer
            FROM jsonb_array_elements(p_items) AS e;
            -- 5. 在庫を注文に確定する
            UPDATE checkout_attempts SET stock_state = 'sold' WHERE checkout_id = p_checkout_id;
        ELSE
            SELECT id INTO v_order_id FROM orders WHERE checkout_id = p_checkout_id;
        END IF;
    END IF;
    IF NOT v_created THEN
        -- 6. 既存の注文を採用する場合。明細が無ければ、何も変えずに返す（呼び出し側が明細欠落として扱う）
        IF NOT EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = v_order_id) THEN
            RETURN QUERY SELECT v_order_id, false;
            RETURN;
        END IF;
        -- 7. 今回は保存しなかったのに、この試行の在庫が確保中のままなら、ここで戻して released にする（snapshot を消す前に）
        IF a.stock_state = 'reserved' AND a.snapshot IS NOT NULL THEN
            PERFORM attempt_restore_stock_items(a.snapshot->'items');
            UPDATE checkout_attempts SET stock_state = 'released' WHERE checkout_id = p_checkout_id;
        END IF;
    END IF;
    -- 8. 完了にし、注文 ID を記録し、個人情報を含む snapshot を消す
    UPDATE checkout_attempts
    SET status = 'completed', order_id = v_order_id, snapshot = NULL, updated_at = now()
    WHERE checkout_id = p_checkout_id;
    RETURN QUERY SELECT v_order_id, v_created;
END;
$$;

-- 7-1. 次の試行へ進む: 在庫の返却・attempt_no の更新・状態の初期化を、行ロック下の 1 トランザクションで行う。
--    引数: p_checkout_id = 購入の UUID、p_attempt_no = 今（古い）の試行の番号、
--          p_reason = 進める理由
--            'no_square_order'  = 決済に必要な Square 注文 ID が無い（決済は送られていない）。行ロック下で
--                                 square_order_id が NULL のままであることを再確認する（元の要求が ID を保存した直後に
--                                 再送が別のキーで決済へ進むのを防ぐ）。
--            'square_canceled'  = 呼び出し側が、Square の注文が取り消し済みで支払いが無いと確認済み
--            'failed'           = status が failed（未決済と確定済み）の再開。status が failed であることを確認する
--    戻り値: 新しい試行の番号（attempt_no + 1）。次のどれかなら何も変えず NULL
--      （行が無い・試行の番号が違う（NULL を含む）・status が processing / uncertain / failed 以外・
--       理由が未知・理由の条件に合わない・在庫が reserved なのに snapshot が無い）。
--    在庫が reserved なら snapshot の数量で戻す。そのうえで attempt_no+1・status=processing・stock_state=none・
--    square_order_id / square_payment_id / snapshot を NULL にする。
--    手動の返却（attempt_release_stock）の前には、Square で注文が取り消し済みで支払いが無いことを必ず確認する。
CREATE OR REPLACE FUNCTION attempt_advance(p_checkout_id uuid, p_attempt_no integer, p_reason text)
RETURNS integer
LANGUAGE plpgsql
AS $$
DECLARE
    -- 対象の試行の行
    a checkout_attempts%ROWTYPE;
    -- 新しい試行の番号
    v_next integer;
BEGIN
    -- 1. 試行の行を FOR UPDATE で読み、進めてよい状態かを確かめる
    SELECT * INTO a FROM checkout_attempts WHERE checkout_id = p_checkout_id FOR UPDATE;
    IF NOT FOUND OR a.attempt_no IS DISTINCT FROM p_attempt_no OR a.status NOT IN ('processing', 'uncertain', 'failed') THEN
        RETURN NULL;
    END IF;
    -- 2. 理由ごとの条件
    IF p_reason = 'no_square_order' THEN
        IF a.square_order_id IS NOT NULL OR a.square_payment_id IS NOT NULL OR a.status = 'failed' THEN
            RETURN NULL;
        END IF;
    ELSIF p_reason = 'failed' THEN
        IF a.status <> 'failed' THEN
            RETURN NULL;
        END IF;
    ELSIF p_reason IS DISTINCT FROM 'square_canceled' THEN
        RETURN NULL;
    END IF;
    -- 3. 在庫が確保中なら戻す（snapshot が無いと数量が分からないので進めない）
    IF a.stock_state = 'reserved' THEN
        IF a.snapshot IS NULL THEN
            RETURN NULL;
        END IF;
        PERFORM attempt_restore_stock_items(a.snapshot->'items');
    END IF;
    -- 4. 新しい試行にする
    v_next := a.attempt_no + 1;
    UPDATE checkout_attempts
    SET attempt_no = v_next, status = 'processing', stock_state = 'none',
        square_order_id = NULL, square_payment_id = NULL, snapshot = NULL, updated_at = now()
    WHERE checkout_id = p_checkout_id;
    RETURN v_next;
END;
$$;

-- 8. 4 つの関数をサーバー（service_role）だけが呼べるようにする
--    PostgreSQL は関数の実行権限を既定で PUBLIC（全員）に付けるので、取り消してから service_role にだけ付ける
REVOKE EXECUTE ON FUNCTION attempt_reserve_stock(uuid, integer, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION attempt_release_stock(uuid, integer) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION attempt_save_order(uuid, integer, jsonb, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION attempt_advance(uuid, integer, text) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION attempt_restore_stock_items(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION attempt_reserve_stock(uuid, integer, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION attempt_release_stock(uuid, integer) TO service_role;
GRANT EXECUTE ON FUNCTION attempt_save_order(uuid, integer, jsonb, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION attempt_advance(uuid, integer, text) TO service_role;
GRANT EXECUTE ON FUNCTION attempt_restore_stock_items(jsonb) TO service_role;

COMMIT;

-- 9. Supabase の API に変更を知らせる
NOTIFY pgrst, 'reload schema';
