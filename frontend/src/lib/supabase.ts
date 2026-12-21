// 管理画面のログイン（Supabase Auth）に使うクライアントを作るファイル。
// 会員（お客様）のログインは別のクライアント（lib/memberSupabase.ts）で扱い、ここでは作らない
import { createClient } from '@supabase/supabase-js'

/** Supabase のプロジェクト URL（.env の VITE_SUPABASE_URL） */
const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL as string
/** ブラウザに出してよい公開用のキー（.env の VITE_SUPABASE_ANON_KEY） */
const SUPABASE_ANON_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY as string

/**
 * 管理用のクライアント。環境変数が未設定の場合は null にして、認証不要な環境でもビルドを通す。
 * - storageKey は指定しない（supabase-js の既定のキー sb-<プロジェクト>-auth-token のまま。今のログイン状態を保つ）
 * - detectSessionInUrl: false。会員のメール確認・パスワード再設定のリンクで URL に付いたトークンを、
 *   管理用のクライアントが拾って管理用のログイン情報を上書きしないようにする（URL のトークンは会員用クライアントだけが扱う）
 */
export const supabase = SUPABASE_URL && SUPABASE_ANON_KEY
  ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { detectSessionInUrl: false } })
  : null
