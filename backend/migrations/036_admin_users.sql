-- 036: 管理者のユーザー ID を入れる表（admin_users）を作る。
-- 会員（購入者）も同じ Supabase Auth にログインできるようになるため、
-- 「ログインできた人」と「管理者」を分ける。バックエンド（app/auth.py）は、
-- この表にユーザー ID がある人（または ADMIN_ALLOWED_EMAILS に載っている人）だけを管理者として通す。
-- 表はバックエンドの service_role だけが読み書きする。anon・authenticated には何の権限も与えない
-- （会員が自分を管理者に書き換えられないようにするため。user_metadata も権限には使わない）。
-- デプロイ前に Supabase SQL Editor で実行する。再実行可能。
BEGIN;

-- 1. 表を作る。auth.users のユーザーが消えたら、管理者の登録も一緒に消える。
--    email は人が見て分かるようにするための控え（判定には user_id だけを使う）。note は誰か・なぜ管理者かのメモ。
CREATE TABLE IF NOT EXISTS public.admin_users (
    user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    email text,
    note text,
    created_at timestamptz NOT NULL DEFAULT now()
);

-- 2. RLS を有効にする。ポリシーは作らない（service_role は RLS を通らずに読み書きできる。それ以外は 0 件に見える）。
ALTER TABLE public.admin_users ENABLE ROW LEVEL SECURITY;

-- 3. 権限は service_role だけに与える（PUBLIC・anon・authenticated からは取り上げる）。
REVOKE ALL ON public.admin_users FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.admin_users TO service_role;

COMMIT;
NOTIFY pgrst, 'reload schema';

-- 4. 初期の管理者の登録（雛形）。
--    下の 'admin@example.com' を管理者のメールアドレス（Supabase Auth にログインできるもの）に書き換え、
--    コメントを外して実行する。管理者が複数いれば、メールごとに実行する。再実行しても重複しない。
--    実行後に「SELECT * FROM public.admin_users;」で登録を確かめる（0 件なら、メールの綴りか Auth のユーザーを確かめる）。
--
-- INSERT INTO public.admin_users (user_id, email, note)
-- SELECT id, email, '初期の管理者'
-- FROM auth.users
-- WHERE lower(email) = lower('admin@example.com')
-- ON CONFLICT (user_id) DO NOTHING;
