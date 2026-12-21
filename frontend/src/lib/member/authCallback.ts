// 会員の認証コールバックの画面（メール確認・パスワード再設定の戻り先）で使う小さな関数。
// URL のハッシュ・クエリに付いた値を読み、読んだらすぐ URL から消す（最初の非同期処理より前）

/** URL に付いて戻ってきた認証の結果のうち、画面で使うもの */
export interface AuthCallbackParams {
  /** エラーが付いていたか（リンクの期限切れ・使用済みなど） */
  hasError: boolean
  /** エラーの識別子（例: otp_expired。無ければ null） */
  errorCode: string | null
  /** 戻ってきた種類（signup・recovery など。無ければ null） */
  type: string | null
}

/** 認証コールバックの画面が、表示した時点で URL から読み取った値（URL はすでに消してある） */
export interface CapturedAuthCallback {
  /** エラーの有無・識別子・種類 */
  params: AuthCallbackParams
  /** アクセストークン（無ければ null。setSession に渡したら使わない。リフレッシュトークンとそろっていなければ、画面はリンクが無効と案内する） */
  accessToken: string | null
  /** リフレッシュトークン（無ければ null） */
  refreshToken: string | null
}

/**
 * 認証に関係する URL の値の名前（1 つでも付いていれば、表示した時点で URL からハッシュとクエリを消す）。
 * トークン・エラー・種類のほか、Supabase がリンクに付けることのある値を含める
 */
const AUTH_URL_KEYS = [
  'access_token', 'refresh_token', 'expires_at', 'expires_in', 'token_type', 'provider_token', 'provider_refresh_token',
  'type', 'error', 'error_code', 'error_description', 'code', 'token_hash', 'token',
] as const

/**
 * URL のハッシュとクエリから、値を 1 つ読む関数を作る
 * @param href - 読む URL
 * @returns 名前を受け取り値を返す関数（無ければ null）
 */
function paramReader(href: string): (key: string) => string | null {
  /** 読む URL */
  const url = new URL(href)
  /** ハッシュ（#access_token=...）の値 */
  const hash = new URLSearchParams(url.hash.startsWith('#') ? url.hash.slice(1) : url.hash)
  return (key: string) => hash.get(key) ?? url.searchParams.get(key)
}

/**
 * URL のハッシュとクエリから、認証の結果を読む（トークンそのものは返さない）
 * @param href - 読む URL（通常は window.location.href）
 * @returns 認証の結果
 */
export function readAuthCallbackParams(href: string): AuthCallbackParams {
  // 1. ハッシュとクエリの両方を読む
  /** 値を読む関数 */
  const get = paramReader(href)
  // 2. エラーの有無・識別子・種類だけを返す
  return {
    hasError: Boolean(get('error') || get('error_code') || get('error_description')),
    errorCode: get('error_code'),
    type: get('type'),
  }
}

/**
 * URL からハッシュとクエリ（トークン・エラー）を消す。履歴は増やさずに置き換える
 * （GA・ブラウザの履歴・画面の共有にトークンを残さないため）
 * @returns なし
 */
export function clearAuthParamsFromUrl(): void {
  try {
    window.history.replaceState(window.history.state, '', window.location.pathname)
  } catch {
    // 置き換えられない環境では何もしない（このあと別の画面へ移るので残らない）
  }
}

/**
 * 直前に読み取った値（開発時の StrictMode で、state の初期化の関数が 2 回呼ばれても、2 回目に同じ値を返すため）。
 * pathname が同じ画面のときだけ使う。setSession に渡し終えたら releaseCapturedAuthCallback で消す
 */
let lastCaptured: { pathname: string; value: CapturedAuthCallback } | null = null

/**
 * 認証コールバックの画面で、表示した時点の URL から値を読み取り、すぐに URL から消す（最初の非同期処理より前に呼ぶ）。
 * 1. 今の URL に認証に関係する値（AUTH_URL_KEYS のどれか。トークンが片方だけ・種類だけなど、そろっていなくてもよい）が
 *    1 つでも付いていれば読み取り、覚えてから URL を消す（トークンがそろっているかは、呼び出した画面が確かめる）
 * 2. 付いていなければ（StrictMode の 2 回目の呼び出しなど）、同じ画面で直前に読み取った値を返す
 * 3. どちらも無ければ、何も付いていない結果を返す
 * @returns 読み取った値
 */
export function takeAuthCallback(): CapturedAuthCallback {
  /** 今の URL */
  const href = window.location.href
  /** 今の画面のパス */
  const pathname = window.location.pathname
  /** 値を読む関数 */
  const get = paramReader(href)
  /** 今の URL の認証の結果 */
  const params = readAuthCallbackParams(href)
  // 1. 認証に関係する値が 1 つでも付いていれば読み取って URL を消す
  if (AUTH_URL_KEYS.some((key) => get(key) !== null)) {
    /** 読み取った値 */
    const value: CapturedAuthCallback = { params, accessToken: get('access_token'), refreshToken: get('refresh_token') }
    lastCaptured = { pathname, value }
    clearAuthParamsFromUrl()
    return value
  }
  // 2. 同じ画面で直前に読み取った値
  if (lastCaptured && lastCaptured.pathname === pathname) return lastCaptured.value
  // 3. 何も付いていない
  return { params, accessToken: null, refreshToken: null }
}

/**
 * 覚えておいた値（トークン）を消す。setSession に渡し終えたら呼ぶ
 * @returns なし
 */
export function releaseCapturedAuthCallback(): void {
  lastCaptured = null
}
