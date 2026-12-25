-- 045: イベント受け取りの引換番号（6 文字）を、必ず重複しないように確保する表と DB 関数を作る。
--
-- 目的: 引換番号を 16 文字から 6 文字に短くする（会場で管理者が目で見て、注文者の名前と照らすため）。短くすると乱数だけでは
--   重なりうるので、番号を先に表へ登録し、主キーで重ならないことを保証する。
--
-- 作るもの:
--   1. 表 event_pickup_codes: 確保した番号の台帳（番号・確保の鍵・イベントの ID・日時だけ。個人情報は入れない）。
--   2. 関数 reserve_pickup_code(確保の鍵, イベントの ID, 候補の番号): 候補を登録し、その鍵の番号を返す。
--        - 初めての鍵で、候補が空いていれば: 候補を登録して返す
--        - 同じ鍵ですでに確保済みなら: 候補は使わず、前に確保した番号を返す（再送・次の試行でも番号が変わらない）
--        - 候補がほかの鍵の番号と重なったら: 何も登録せず NULL を返す（サーバーが別の候補で呼び直す）
--   3. 権限: 表は service_role の SELECT だけ、関数は service_role の EXECUTE だけ（書き込みは関数を通す）。
--
-- 番号の仕様: 英大文字と数字の 31 種（ABCDEFGHJKMNPQRSTUVWXYZ23456789。読み間違えやすい 0・O・1・I・L なし）の 6 文字。
--   約 8.9 億通り。サーバー（orders.py の _PICKUP_CODE_CHARS）と同じ文字にそろえる。
--
-- 社長の決定: 過ぎたイベントの番号は再利用してよい。これからのイベントの中では必ず重複しない。
--   → 主キーは全イベントで 1 つなので、決定より厳しく「どのイベントとも重複しない」。番号は十分に多いので、再利用のための
--     片付けは要らない（再利用したくなったら、過ぎたイベントの event_id の行を消せばよい）。
--
-- 変えないもの: orders.pickup_code には一意の制約も CHECK も付けない（以前の 16 文字の番号の注文と、決済済みの注文の復旧を
--   止めないため）。044 の attempt_reserve_v2・attempt_save_order も変えない。以前の注文の番号も変えない。
--
-- 前提: 033（orders.pickup_code）を流し済みであること（無ければ最初で止まる。何も変わらない）。
-- 何度流しても同じ結果になる（IF NOT EXISTS・CREATE OR REPLACE・REVOKE・GRANT だけ。確保済みの番号は消えない）。
--
-- 本番の順番: この SQL を流す → 末尾の確認 → サーバーをデプロイ。必ず SQL が先
--   （新しいサーバーは、この関数が無いとイベント受け取りの注文をすべて 503 で断る。古いサーバーはこの表と関数を使わないので、
--     先に流しても今の動きは変わらない）。
--
-- 戻し方: 先にサーバーを前の版に戻す（前の版は 16 文字の番号を自分で作る）。表と関数は残しておいて害は無い。
--   消すときだけ、サーバーを戻したあとで次を流す（確保の記録が消える。注文の番号は orders.pickup_code に残る）:
--     BEGIN;
--     DROP FUNCTION IF EXISTS public.reserve_pickup_code(uuid, uuid, text);
--     DROP TABLE IF EXISTS public.event_pickup_codes;
--     COMMIT;
--     NOTIFY pgrst, 'reload schema';
--   消したあとで 045 を流し直すと台帳は空から始まり、すでに注文に使った 6 文字の番号とは重なりうる。
--   これからのイベントの注文が残っている間は消さない。

BEGIN;

-- 0. 前提の確認: 033 の列（orders.pickup_code）が無ければ止める（何も変わらない）
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = 'public' AND table_name = 'orders' AND column_name = 'pickup_code') THEN
        RAISE EXCEPTION '先に 033_order_delivery_methods.sql を流してください（orders.pickup_code がありません）';
    END IF;
END $$;

-- ============================================================
-- 1. event_pickup_codes: 確保した引換番号の台帳
-- ============================================================
CREATE TABLE IF NOT EXISTS public.event_pickup_codes (
    -- 引換番号（主キー = 全イベントで重ならない）
    code text PRIMARY KEY CHECK (code ~ '^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$'),
    -- 確保の鍵（checkout_id 付きの注文は checkout_id、無い注文は要求ごとの UUID）。1 つの鍵に番号は 1 つだけ
    reservation_key uuid NOT NULL UNIQUE,
    -- 受け取りイベントの ID（調査用の控え。イベントを消しても台帳を残すため、外部キーは付けない）
    event_id uuid NOT NULL,
    -- 確保した日時
    created_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.event_pickup_codes IS 'イベント受け取りの引換番号の台帳（045）。番号の重複を主キーで防ぐ。個人情報は入れない。書き込みは reserve_pickup_code だけ';

-- 公開側（anon・authenticated）から行が見えないように RLS を有効にする（ポリシーは作らない = すべて拒否）
ALTER TABLE public.event_pickup_codes ENABLE ROW LEVEL SECURITY;

-- ============================================================
-- 2. reserve_pickup_code: 候補の番号を確保し、その鍵の番号を返す
-- ============================================================
-- 引数: p_reservation_key = 確保の鍵、p_event_id = 受け取りイベントの ID、p_code = 候補の番号
-- 戻り値: この鍵で確保済みの番号。候補がほかの鍵の番号と重なったときは NULL
-- 例外: 候補の形が違う・引数が NULL のときは、表の CHECK・NOT NULL の違反
-- 注意: INSERT と SELECT は必ず別の文にし、VOLATILE のままにする。同じ鍵の要求が同時に来ると、後の INSERT は先の要求の
--   コミットを待ってから何もせず終わる。そのあとの別の文の SELECT なら、先にコミットされた行が見える
--   （1 つの WITH 文や STABLE にすると、始まったときの古い状態を見るので、確保済みなのに NULL を返してしまう）。
CREATE OR REPLACE FUNCTION public.reserve_pickup_code(p_reservation_key uuid, p_event_id uuid, p_code text)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    -- この鍵で確保済みの番号（無ければ NULL）
    v_code text;
BEGIN
    -- 1. 候補を登録する。番号（ほかの鍵が使用中）か鍵（この鍵は確保済み）のどちらかが重なれば、何もしない
    INSERT INTO public.event_pickup_codes (code, reservation_key, event_id)
    VALUES (p_code, p_reservation_key, p_event_id)
    ON CONFLICT DO NOTHING;
    -- 2. この鍵の番号を読んで返す（今登録した番号か、前に確保した番号。どちらも無ければ NULL）
    SELECT c.code INTO v_code
    FROM public.event_pickup_codes c
    WHERE c.reservation_key = p_reservation_key;
    RETURN v_code;
END;
$$;

-- ============================================================
-- 3. 権限（Supabase の既定で anon・authenticated・service_role に全権限が付くので、明示して取り上げてから付け直す）
-- ============================================================
REVOKE ALL ON public.event_pickup_codes FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.event_pickup_codes TO service_role;
REVOKE ALL ON FUNCTION public.reserve_pickup_code(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_pickup_code(uuid, uuid, text) TO service_role;

COMMIT;
NOTIFY pgrst, 'reload schema';

-- ============================================================
-- 流したあとの確認（コメントを外して 1 つずつ実行する）
-- ============================================================
-- (1) 表の列（4 行: code text・reservation_key uuid・event_id uuid・created_at timestamptz。すべて is_nullable = NO なら正しい）
-- SELECT column_name, data_type, is_nullable FROM information_schema.columns
-- WHERE table_schema = 'public' AND table_name = 'event_pickup_codes' ORDER BY ordinal_position;
--
-- (2) 制約（code の CHECK・code の PRIMARY KEY・reservation_key の UNIQUE の 3 つがあり、FOREIGN KEY が無ければ正しい）
-- SELECT conname, contype, pg_get_constraintdef(oid) FROM pg_constraint
-- WHERE conrelid = 'public.event_pickup_codes'::regclass AND contype IN ('c', 'p', 'u', 'f') ORDER BY 1;
--
-- (3) RLS（true なら正しい）と、表の権限（service_role の SELECT の 1 行だけなら正しい）
-- SELECT relname, relrowsecurity FROM pg_class WHERE oid = 'public.event_pickup_codes'::regclass;
-- SELECT grantee, privilege_type FROM information_schema.role_table_grants
-- WHERE table_schema = 'public' AND table_name = 'event_pickup_codes'
--   AND grantee IN ('anon', 'authenticated', 'service_role', 'PUBLIC') ORDER BY 1, 2;
--
-- (4) 関数の権限（anon・authenticated は false、service_role は true）と、prosecdef = true・proconfig が search_path 空・
--     provolatile = 'v'（VOLATILE）か
-- SELECT p.oid::regprocedure AS fn, p.prosecdef, p.proconfig, p.provolatile,
--        has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
--        has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec,
--        has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_exec
-- FROM pg_proc p
-- WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'reserve_pickup_code';
