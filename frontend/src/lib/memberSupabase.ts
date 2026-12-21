// 会員（お客様）のログイン（Supabase Auth）に使うクライアントを作るファイル。
// 管理用のクライアント（lib/supabase.ts）とはログイン情報の保存先を分け、管理画面からは読み込まない。
// 会員の画面・購入画面から `await import('./memberSupabase')` で遅れて読み込む（公開サイトの最初の表示を重くしないため）
import { createClient } from '@supabase/supabase-js'
import { MEMBER_SESSION_STORAGE_KEY, MOCK_MEMBER_CLIENT_HEADER, isMemberAuthCallbackPath, isMemberPasswordResetPath } from './member/memberConfig'

/** Supabase のプロジェクト URL（.env の VITE_SUPABASE_URL） */
const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL as string
/** ブラウザに出してよい公開用のキー（.env の VITE_SUPABASE_ANON_KEY） */
const SUPABASE_ANON_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY as string

/**
 * 会員用クライアントの通信に、モック用の印のヘッダーを付けるか。
 * 自動テスト（MODE が test）と、開発用のモック（開発サーバーで VITE_MSW=true）のときだけ付ける。
 * 本番のビルド（DEV が false）では付けない（Supabase の CORS で、知らないヘッダーの通信が止まらないように）
 */
const MARK_MEMBER_REQUESTS = import.meta.env.MODE === 'test' || (import.meta.env.DEV && import.meta.env.VITE_MSW === 'true')

/**
 * URL に付いた認証の情報を、会員用クライアントが処理してよいかを決める（supabase-js の detectSessionInUrl に渡す）。
 * 会員の認証コールバックの画面（/member/auth/...。パスワード再設定の戻り先は除く）で、トークンかエラーが付いているときだけ処理する。
 * それ以外の画面では URL を見ない（ほかの画面の URL を誤って読まない）。
 * なお、コールバックの画面は表示した時点でトークンを読んで URL から消し、setSession で渡すので（pages/member/MemberAuthConfirm.tsx・
 * MemberAuthResetPassword.tsx。再設定は一時のクライアントに渡す）、
 * ふだんはこの関数が処理する前に URL は空になっている。画面より先にこのクライアントが作られた場合の備えとして残している
 * @param url - 今の URL
 * @param params - URL のハッシュ・クエリから読んだ値
 * @returns 処理してよければ true
 */
function detectMemberSessionInUrl(url: URL, params: { [parameter: string]: string }): boolean {
  // 1. コールバックの画面でなければ処理しない。パスワード再設定の戻り先も処理しない
  //    （そのトークンは再設定の一時のクライアントだけで使い、共有のセッションにしない）
  if (!isMemberAuthCallbackPath(url.pathname) || isMemberPasswordResetPath(url.pathname)) return false
  // 2. トークンかエラーが付いているときだけ処理する（supabase-js の既定の判定と同じ項目）
  return Boolean(params.access_token || params.error || params.error_description || params.error_code)
}

/**
 * 会員用のクライアント。環境変数が未設定なら null（会員の画面は「利用できません」と案内する）。
 * - storageKey: 'ei8ht-member-auth'（管理用の sb-<プロジェクト>-auth-token と分ける。計測の管理者判定にも引っかからない）
 * - flowType: 'implicit'（スマホで、登録した端末と別の端末・ブラウザでメールを開いても確認できるようにする。PKCE は採らない）
 * - detectSessionInUrl: 会員の認証コールバックの画面（パスワード再設定の戻り先を除く）だけで URL のトークンを処理する
 * - global.headers: モック・自動テストのときだけ、会員の通信の印を付ける（MSW のモックが会員の通信だけを受けるため）
 */
export const memberSupabase = SUPABASE_URL && SUPABASE_ANON_KEY
  ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: {
      storageKey: MEMBER_SESSION_STORAGE_KEY,
      flowType: 'implicit',
      detectSessionInUrl: detectMemberSessionInUrl,
      persistSession: true,
      autoRefreshToken: true,
    },
    ...(MARK_MEMBER_REQUESTS ? { global: { headers: { [MOCK_MEMBER_CLIENT_HEADER]: 'member' } } } : {}),
  })
  : null

/** 一時クライアントの保存先の名前に付ける通し番号（作るたびに増やす。同じ名前のクライアントが重ならないようにする） */
let temporaryClientSeq = 0

/**
 * パスワード再設定のリンクのトークンだけに結び付ける、一時の会員用クライアントを作る。
 * 共有の会員用クライアント（memberSupabase）とはセッションを共有しないので、別のタブで別の会員がログインしても、
 * このクライアントで変えるのは再設定のリンクの会員のパスワードだけになる。
 * - persistSession: false（ブラウザに保存しない。メモリの中だけ。タブ間の知らせ（BroadcastChannel）も作られない）
 * - autoRefreshToken: false（トークンを裏で更新しない）
 * - detectSessionInUrl: false（URL のトークンを読まない。画面が読み取って setSession で渡す）
 * - storageKey: 会員用（ei8ht-member-auth）・管理用（sb-<プロジェクト>-auth-token）のどちらとも違う、作るたびに別の名前
 * - global.headers: モック・自動テストのときだけ、会員の通信の印を付ける（共有の会員用クライアントと同じ）
 * 使い終わったら（成功・失敗・画面を離れたとき）呼び出し側で auth.dispose() を呼ぶ
 * @returns 一時のクライアント（環境変数が未設定なら null）
 */
export function createMemberTemporaryClient() {
  // 1. 環境変数が無ければ作らない
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) return null
  // 2. 作るたびに別の保存先の名前にする
  temporaryClientSeq += 1
  // 3. 保存しない・更新しない・URL を読まない設定で作る
  return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: {
      storageKey: `ei8ht-member-reset-temp-${temporaryClientSeq}`,
      flowType: 'implicit',
      detectSessionInUrl: false,
      persistSession: false,
      autoRefreshToken: false,
    },
    ...(MARK_MEMBER_REQUESTS ? { global: { headers: { [MOCK_MEMBER_CLIENT_HEADER]: 'member' } } } : {}),
  })
}

/** 一時の会員用クライアントの型（createMemberTemporaryClient の戻り値。null は除く） */
export type MemberTemporaryClient = NonNullable<ReturnType<typeof createMemberTemporaryClient>>
