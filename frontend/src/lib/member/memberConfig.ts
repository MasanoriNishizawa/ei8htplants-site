// 会員機能（段階 2-0・2-1）の設定をまとめたファイル。
// 公開フラグ・会員の画面のパス・ログイン情報の保存キーを置く。
// 計測（lib/analytics.ts）や公開ヘッダーからも読むので、Supabase のライブラリ（約 200KB）はここでは読み込まない

/**
 * 会員機能を公開サイトに出すか（ビルド時の環境変数 VITE_MEMBERS_ENABLED が 'true' のときだけ true）。
 * false のときは、ヘッダーの会員リンク・購入画面の「ログインして購入」を出さず、/member/... のルートも作らない（404 になる）。
 * 管理画面の会員一覧はこのフラグに関係なく出す
 */
export const MEMBERS_ENABLED: boolean = import.meta.env.VITE_MEMBERS_ENABLED === 'true'

/** 会員の画面のパス（公開サイト。ブランドに関係なく ei8htplants.com の /member 以下に置く） */
export const MEMBER_PATHS = {
  /** マイページ（会員情報の概要・購入履歴・会員証・退会への入口） */
  home: '/member',
  /** ログイン */
  login: '/member/login',
  /** 会員登録 */
  register: '/member/register',
  /** パスワードの再設定のメールを送る画面 */
  forgotPassword: '/member/forgot-password',
  /** 会員情報の入力・編集 */
  profile: '/member/profile',
  /** 購入履歴の一覧 */
  orders: '/member/orders',
  /** 会員証（QR） */
  card: '/member/card',
  /** 退会 */
  withdraw: '/member/withdraw',
  /** 退会の完了の案内（ログアウト後に出す） */
  withdrawn: '/member/withdrawn',
  /** メール確認のリンクの戻り先（認証コールバック。URL にトークンが付いて戻ってくる） */
  authConfirm: '/member/auth/confirm',
  /** パスワード再設定のリンクの戻り先（認証コールバック） */
  authResetPassword: '/member/auth/reset-password',
} as const

/**
 * 会員の画面かを判定するために、パスをルーター（React Router）の照合と同じ形にそろえる。
 * 1. パーセントエンコードを戻す（%6Dember のような書き方も同じ画面になるため。戻せない書き方ならそのまま使う）
 * 2. 大文字・小文字をそろえる（React Router は既定で大文字・小文字を区別せずに照合するため。/Member/... も同じ画面になる）
 * 3. 続いた「/」を 1 つにまとめる
 * @param pathname - URL のパス
 * @returns 判定に使う形のパス
 */
function normalizeMemberPathname(pathname: string): string {
  // 1. パーセントエンコードを戻す
  /** エンコードを戻したパス */
  let decoded = pathname
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    // 戻せない書き方（% の後ろが 16 進数でないなど）なら、そのままのパスで判定する
  }
  // 2・3. 小文字にそろえ、続いた「/」をまとめる
  return decoded.toLowerCase().replace(/\/{2,}/g, '/')
}

/**
 * 会員の画面（/member と /member/ 以下）かを判定する。
 * 会員の画面は GA の計測から外す（購入履歴の URL に注文 ID が入るなど、個人に結び付く値がパスに出るため）。
 * ルーターと同じく、大文字・小文字の違いとパーセントエンコードを無視して判定する（normalizeMemberPathname）
 * @param pathname - URL のパス
 * @returns 会員の画面なら true
 */
export function isMemberPath(pathname: string): boolean {
  /** 判定に使う形のパス */
  const path = normalizeMemberPathname(pathname)
  return path === MEMBER_PATHS.home || path.startsWith(`${MEMBER_PATHS.home}/`)
}

/**
 * 会員用クライアントの Supabase Auth への通信に付ける印のヘッダー名（開発用のモック npm run mock と自動テストのときだけ付ける）。
 * MSW のモック（mocks/memberHandlers.ts）は、この印の付いた通信だけを会員の通信として受け、外へは通さない。
 * 印の無い通信（管理画面のログイン）は今までどおり本物へ通す。本番のビルドでは付けない（Supabase の CORS で止まらないように）
 */
export const MOCK_MEMBER_CLIENT_HEADER = 'x-ei8ht-mock-member-client'

/** 認証コールバックの画面のパスの頭（この下では GA を読み込まず、画面が URL のトークンを読んだらすぐ URL から消す） */
const MEMBER_AUTH_CALLBACK_PREFIX = '/member/auth/'

/**
 * 会員の認証コールバックの画面（メール確認・パスワード再設定の戻り先）かを判定する。
 * この画面では URL にアクセストークンが付いているため、GA を読み込まない
 * @param pathname - URL のパス
 * @returns コールバックの画面なら true
 */
export function isMemberAuthCallbackPath(pathname: string): boolean {
  // 会員の画面の判定と同じく、大文字・小文字の違いとパーセントエンコードを無視する
  return normalizeMemberPathname(pathname).startsWith(MEMBER_AUTH_CALLBACK_PREFIX)
}

/**
 * パスワード再設定のリンクの戻り先の画面かを判定する（大文字・小文字の違いとパーセントエンコードは無視する）。
 * この画面のトークンは、会員用の共有クライアントには渡さない（再設定の一時のクライアントだけで使う）
 * @param pathname - URL のパス
 * @returns パスワード再設定の戻り先なら true
 */
export function isMemberPasswordResetPath(pathname: string): boolean {
  /** 判定に使う形のパス（末尾の「/」は外す） */
  const path = normalizeMemberPathname(pathname).replace(/\/+$/, '')
  return path === MEMBER_PATHS.authResetPassword
}

/** 会員用の Supabase クライアントがログイン情報を localStorage に保存するキー（管理用のキーと分ける） */
export const MEMBER_SESSION_STORAGE_KEY = 'ei8ht-member-auth'

/**
 * 管理用の Supabase クライアントがログイン情報を保存するキー（supabase-js の既定のキー）を、プロジェクトの URL から作る。
 * supabase-js は `sb-<URL のホスト名の最初の区切り>-auth-token` を既定のキーにしている（SupabaseClient.ts の defaultStorageKey）。
 * 管理用クライアントは storageKey を指定しないので、このキーのまま（これまでのログイン状態を保つ）
 * @param supabaseUrl - Supabase のプロジェクト URL（無ければ null を返す）
 * @returns 管理用のキー。URL が無い・読めないときは null
 */
export function adminSessionStorageKeyOf(supabaseUrl: string | undefined): string | null {
  // 1. URL が無ければ、管理用クライアント自体が作られないので null
  if (!supabaseUrl) return null
  try {
    // 2. ホスト名の最初の区切り（例: abcdef.supabase.co → abcdef）からキーを作る
    /** プロジェクトのホスト名の最初の区切り */
    const ref = new URL(supabaseUrl).hostname.split('.')[0]
    return ref ? `sb-${ref}-auth-token` : null
  } catch {
    // 3. URL として読めなければ null
    return null
  }
}

/** このビルドの管理用のログイン情報のキー（環境変数 VITE_SUPABASE_URL から作る。無ければ null） */
export const ADMIN_SESSION_STORAGE_KEY: string | null = adminSessionStorageKeyOf(import.meta.env.VITE_SUPABASE_URL as string | undefined)

/** 会員のパスワードの最小の文字数（Supabase の設定と合わせる） */
export const MEMBER_PASSWORD_MIN_LENGTH = 8

/**
 * 戻り先として受け付けるパスかを確かめる（サイト内の相対パスだけ。// で始まる別サイトへの移動は受け付けない）
 * @param from - 画面の state で渡された戻り先
 * @returns 受け付けられる戻り先。だめなら null
 */
export function safeMemberReturnPath(from: unknown): string | null {
  if (typeof from !== 'string' || !from.startsWith('/') || from.startsWith('//')) return null
  // 認証コールバックの画面には戻さない（URL のトークンを扱う画面のため）
  if (isMemberAuthCallbackPath(from)) return null
  return from
}
