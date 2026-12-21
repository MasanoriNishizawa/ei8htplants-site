/**
 * 管理と会員のログインの分離（会員機能 決定 5）のテスト
 * - 管理用と会員用の両方にログインした状態（localStorage に両方のログイン情報がある状態）で、
 *   会員 API には会員のトークン、管理 API には管理のトークンが Authorization で送られることを、実際の fetch の引数で確かめる
 * - 注文 API は、会員のトークンを渡したときだけ Authorization を付け、ゲストでは付けない（管理のトークンも付けない）
 * - 会員がログインしていなければ、会員 API は fetch せずに止まる（管理のトークンで代わりに送らない）
 * - hasAdminSession（計測の管理者判定）は会員用のキー（ei8ht-member-auth）だけでは true にならない
 *
 * 本物の supabase-js のクライアント（管理用 lib/supabase.ts・会員用 lib/memberSupabase.ts）を使う。
 * 1. VITE_SUPABASE_URL をダミーの URL に差し替えてから、モジュールを読み込み直す（.env の本物の URL は使わない）
 * 2. ログイン情報は localStorage に入れておく（有効期限を先にしておくので、supabase-js はトークンの更新の通信をしない）
 * 3. fetch はスパイで受ける。/api 以外（Supabase など外部）への通信が起きたらテストを失敗させる
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest'

/** テストで使うダミーの Supabase の URL（本物のプロジェクトではない） */
const DUMMY_SUPABASE_URL = 'https://isotestref.supabase.co'
/** ダミーの URL から決まる、管理用クライアントのログイン情報のキー */
const ADMIN_KEY = 'sb-isotestref-auth-token'
/** 会員用クライアントのログイン情報のキー */
const MEMBER_KEY = 'ei8ht-member-auth'
/** 管理者のアクセストークン（ダミー） */
const ADMIN_TOKEN = 'admin-access-token'
/** 会員のアクセストークン（ダミー） */
const MEMBER_TOKEN = 'member-access-token'

/** 読み込み直した api.ts のモジュール */
let apiModule: typeof import('../../api/api')
/** 読み込み直した analytics.ts のモジュール */
let analyticsModule: typeof import('../../analytics')
/** 読み込み直した memberConfig.ts のモジュール */
let configModule: typeof import('../memberConfig')
/** fetch のスパイ */
let fetchSpy: ReturnType<typeof vi.spyOn>

/**
 * localStorage に入れる supabase-js のセッションの形を作る
 * @param token - アクセストークン
 * @param userId - ユーザー ID
 * @param email - メールアドレス
 * @returns JSON 文字列
 */
function sessionJson(token: string, userId: string, email: string): string {
  /** 今の時刻（秒） */
  const now = Math.floor(Date.now() / 1000)
  return JSON.stringify({
    access_token: token, refresh_token: `${token}-refresh`, token_type: 'bearer', expires_in: 3600, expires_at: now + 3600,
    user: { id: userId, aud: 'authenticated', role: 'authenticated', email, app_metadata: {}, user_metadata: {}, created_at: '2026-12-01T00:00:00Z' },
  })
}

/**
 * n 回目の fetch の URL と Authorization ヘッダーを取り出す
 * @param n - 呼び出しの番号（0 始まり）
 * @returns URL・Authorization・fetch のオプション
 */
function callOf(n: number): { url: string; auth: string | undefined; init: RequestInit } {
  const [input, init] = fetchSpy.mock.calls[n] as [RequestInfo | URL, RequestInit]
  /** ヘッダー（オブジェクトの形で渡される） */
  const headers = (init?.headers ?? {}) as Record<string, string>
  return { url: String(input), auth: headers.Authorization, init }
}

beforeAll(async () => {
  // 1. ダミーの URL にしてから、Supabase のクライアントを作るモジュールを読み込み直す
  vi.stubEnv('VITE_SUPABASE_URL', DUMMY_SUPABASE_URL)
  vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'dummy-anon-key')
  vi.resetModules()
  apiModule = await import('../../api/api')
  analyticsModule = await import('../../analytics')
  configModule = await import('../memberConfig')
})

afterAll(async () => {
  // 会員用・管理用のクライアントの自動更新を止め、環境変数を戻す
  const { memberSupabase } = await import('../../memberSupabase')
  const { supabase } = await import('../../supabase')
  await memberSupabase?.auth.stopAutoRefresh()
  await supabase?.auth.stopAutoRefresh()
  vi.unstubAllEnvs()
  vi.resetModules()
})

beforeEach(() => {
  localStorage.clear()
  // /api への通信には 200 と JSON を返し、それ以外（Supabase など外部）は失敗させる
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    /** 送り先 */
    const url = String(input)
    if (!url.startsWith('/api')) throw new Error(`外部への通信は禁止: ${url}`)
    return new Response(JSON.stringify({ items: [], total: 0, page: 1, page_size: 20, order_id: 'o-1' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
})

describe('管理と会員の両方にログインしているときのトークンの使い分け', () => {
  beforeEach(() => {
    // 両方のログイン情報を入れる
    localStorage.setItem(ADMIN_KEY, sessionJson(ADMIN_TOKEN, 'admin-user', 'admin@example.com'))
    localStorage.setItem(MEMBER_KEY, sessionJson(MEMBER_TOKEN, 'member-user', 'member@example.com'))
  })

  it('FE-MB-ISO-01 ダミーの URL から作った管理用のキーは sb-<プロジェクト>-auth-token で、会員用のキーとは違う', () => {
    expect(configModule.ADMIN_SESSION_STORAGE_KEY).toBe(ADMIN_KEY)
    expect(configModule.MEMBER_SESSION_STORAGE_KEY).toBe(MEMBER_KEY)
  })

  it('FE-MB-ISO-02 会員 API（会員情報・購入履歴・会員証）には会員のトークンが付き、no-store で送られる', async () => {
    await apiModule.api.members.me()
    await apiModule.api.members.orders(1)
    await apiModule.api.members.issueCardToken()
    expect(fetchSpy).toHaveBeenCalledTimes(3)
    for (let i = 0; i < 3; i++) {
      const c = callOf(i)
      expect(c.url.startsWith('/api/members/me')).toBe(true)
      expect(c.auth).toBe(`Bearer ${MEMBER_TOKEN}`)
      expect(c.init.cache).toBe('no-store')
    }
  })

  it('FE-MB-ISO-03 管理 API（会員一覧の検索・削除待ちの件数）には管理のトークンが付く', async () => {
    await apiModule.api.adminMembers.search({ q: 'x', page: 1 })
    await apiModule.api.adminMembers.pendingDeletions()
    expect(callOf(0).url).toBe('/api/admin/members/search')
    expect(callOf(0).auth).toBe(`Bearer ${ADMIN_TOKEN}`)
    expect(callOf(1).url).toBe('/api/admin/members/deletions')
    expect(callOf(1).auth).toBe(`Bearer ${ADMIN_TOKEN}`)
  })

  it('FE-MB-ISO-04 注文 API は、ゲストなら Authorization を付けず（管理のトークンも付けない）、会員のトークンを渡したときだけ付ける', async () => {
    /** 注文の本文（中身はこのテストでは見ない） */
    const payload = { delivery_method: 'standard' } as unknown as import('../../api/api').OrderPayload
    await apiModule.api.orders.create(payload)
    await apiModule.api.orders.create(payload, MEMBER_TOKEN)
    expect(callOf(0).url).toBe('/api/orders')
    expect(callOf(0).auth).toBeUndefined()
    expect(callOf(1).auth).toBe(`Bearer ${MEMBER_TOKEN}`)
  })

  it('FE-MB-ISO-05 退会は、渡したログインし直しのトークンで送る（今のセッションのトークンではない）', async () => {
    await apiModule.api.members.withdraw('fresh-token')
    expect(callOf(0).url).toBe('/api/members/me/withdraw')
    expect(callOf(0).auth).toBe('Bearer fresh-token')
  })

  it('FE-MB-ISO-06 Supabase など外部への通信は起きていない（ログイン情報は保存領域から読む）', async () => {
    await apiModule.api.members.me()
    await apiModule.api.adminMembers.pendingDeletions()
    for (const call of fetchSpy.mock.calls) expect(String(call[0]).startsWith('/api')).toBe(true)
  })
})

describe('片方だけログインしているとき', () => {
  it('FE-MB-ISO-07 管理だけにログインしていると、会員 API は fetch せずに MEMBER_NOT_SIGNED_IN で止まる（管理のトークンで送らない）', async () => {
    localStorage.setItem(ADMIN_KEY, sessionJson(ADMIN_TOKEN, 'admin-user', 'admin@example.com'))
    await expect(apiModule.api.members.me()).rejects.toThrow(apiModule.MEMBER_NOT_SIGNED_IN)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('FE-MB-ISO-08 会員だけにログインしていると、管理 API は会員のトークンを使わず 401 で止まる', async () => {
    localStorage.setItem(MEMBER_KEY, sessionJson(MEMBER_TOKEN, 'member-user', 'member@example.com'))
    await expect(apiModule.api.adminMembers.pendingDeletions()).rejects.toThrow('401 Unauthorized')
    for (const call of fetchSpy.mock.calls) {
      const headers = ((call[1] as RequestInit | undefined)?.headers ?? {}) as Record<string, string>
      expect(headers.Authorization).not.toBe(`Bearer ${MEMBER_TOKEN}`)
    }
  })
})

describe('hasAdminSession と会員のログイン', () => {
  it('FE-MB-ISO-09 会員だけがログインしているブラウザは管理者と判定されない（計測は止めない）', () => {
    localStorage.setItem(MEMBER_KEY, sessionJson(MEMBER_TOKEN, 'member-user', 'member@example.com'))
    expect(analyticsModule.hasAdminSession(window.localStorage)).toBe(false)
  })

  it('FE-MB-ISO-10 管理用のキーがあれば、会員のログインの有無に関係なく管理者と判定される', () => {
    localStorage.setItem(ADMIN_KEY, sessionJson(ADMIN_TOKEN, 'admin-user', 'admin@example.com'))
    localStorage.setItem(MEMBER_KEY, sessionJson(MEMBER_TOKEN, 'member-user', 'member@example.com'))
    expect(analyticsModule.hasAdminSession(window.localStorage)).toBe(true)
  })
})
