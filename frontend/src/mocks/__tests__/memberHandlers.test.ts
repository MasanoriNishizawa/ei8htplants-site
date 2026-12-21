/**
 * MSW の会員のモック（mocks/memberHandlers.ts）のテスト
 * - 会員用クライアントの印（x-ei8ht-mock-member-client: member）が付いた Supabase Auth の通信は、
 *   モックの会員でないメールアドレス・知らないトークンでも、すべてモックが応答し、外（本物の Supabase）へは通さない
 * - 本物の会員用クライアント（lib/memberSupabase.ts）でログインし、会員 API（memberRequest）まで通ることも確かめる
 *
 * 1. VITE_SUPABASE_URL をダミーの URL にしてから memberHandlers を読み込み直し、全体のモックサーバーに足す
 *    （.env の本物の URL は使わない。ダミーの URL なので、もし外へ通しても本物には届かない）
 * 2. MSW の出来事（response:bypass = 外へ通した）を見張り、1 回も起きないことを確かめる
 * 印の無い通信（管理画面のログイン）は passthrough で外へ通す作りなので、このテストでは送らない（外部への通信の禁止のため）
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { server } from '../node'

/** ダミーの Supabase の URL */
const DUMMY_SUPABASE_URL = 'https://mswtestref.supabase.co'
/** 会員用クライアントの印のヘッダー名 */
const MARK = 'x-ei8ht-mock-member-client'

/** 外へ通した通信の URL（passthrough されたもの） */
let bypassed: string[] = []
/** モックが応答した通信の URL */
let mocked: string[] = []

/**
 * MSW が外へ通したときに記録する
 * @param e - 出来事の中身
 * @returns なし
 */
const onBypass = (e: { request: Request }) => { bypassed.push(e.request.url) }
/**
 * MSW がモックで応答したときに記録する
 * @param e - 出来事の中身
 * @returns なし
 */
const onMocked = (e: { request: Request }) => { mocked.push(e.request.url) }

beforeAll(async () => {
  // 1. ダミーの URL で読み込み直したハンドラを足す（テストごとに resetHandlers で消えるので beforeEach で足し直す）
  vi.stubEnv('VITE_SUPABASE_URL', DUMMY_SUPABASE_URL)
  vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'dummy-anon-key')
  server.events.on('response:bypass', onBypass)
  server.events.on('response:mocked', onMocked)
})

afterAll(async () => {
  server.events.removeListener('response:bypass', onBypass)
  server.events.removeListener('response:mocked', onMocked)
  vi.unstubAllEnvs()
  vi.resetModules()
})

beforeEach(async () => {
  vi.resetModules()
  const { memberHandlers, resetMemberMockData } = await import('../memberHandlers')
  resetMemberMockData()
  server.use(...memberHandlers)
  bypassed = []
  mocked = []
  localStorage.clear()
})

afterEach(() => {
  localStorage.clear()
})

/**
 * 印の付いた Auth の通信を送る
 * @param path - /auth/v1 の後ろのパス
 * @param init - fetch のオプション
 * @returns 応答
 */
async function markedAuth(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${DUMMY_SUPABASE_URL}/auth/v1${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', apikey: 'dummy-anon-key', [MARK]: 'member', ...(init.headers as Record<string, string> | undefined) },
  })
}

describe('会員用クライアントの印の付いた Auth の通信', () => {
  it('FE-MB-MSW-01 モックの会員でないメールアドレスのログインは 400 invalid_credentials を返し、外へは通さない', async () => {
    const res = await markedAuth('/token?grant_type=password', { method: 'POST', body: JSON.stringify({ email: 'someone@example.com', password: 'x' }) })
    expect(res.status).toBe(400)
    expect((await res.json()).error_code).toBe('invalid_credentials')
    expect(bypassed).toEqual([])
  })

  it('FE-MB-MSW-02 モックの会員でないメールアドレスの登録は 400 を返し、外へは通さない', async () => {
    const res = await markedAuth('/signup', { method: 'POST', body: JSON.stringify({ email: 'someone@example.com', password: 'password123' }) })
    expect(res.status).toBe(400)
    expect(bypassed).toEqual([])
  })

  it('FE-MB-MSW-03 知らないトークンでのユーザーの取得・変更・ログアウト、知らないリフレッシュトークンは失敗を返し、外へは通さない', async () => {
    /** 知らないトークン */
    const auth = { Authorization: 'Bearer unknown-token' }
    expect((await markedAuth('/user', { headers: auth })).status).toBe(401)
    expect((await markedAuth('/user', { method: 'PUT', headers: auth, body: JSON.stringify({ password: 'newpass123' }) })).status).toBe(401)
    expect((await markedAuth('/logout?scope=local', { method: 'POST', headers: auth })).status).toBe(401)
    expect((await markedAuth('/token?grant_type=refresh_token', { method: 'POST', body: JSON.stringify({ refresh_token: 'unknown' }) })).status).toBe(400)
    expect(bypassed).toEqual([])
  })

  it('FE-MB-MSW-04 パスワード再設定のメールは、どのメールアドレスでも 200 を返し（アカウントの有無を出さない）、外へは通さない', async () => {
    const res = await markedAuth('/recover', { method: 'POST', body: JSON.stringify({ email: 'someone@example.com' }) })
    expect(res.status).toBe(200)
    expect(bypassed).toEqual([])
  })

  it('FE-MB-MSW-05 想定していない方式（grant_type）も 400 を返し、外へは通さない', async () => {
    const res = await markedAuth('/token?grant_type=pkce', { method: 'POST', body: JSON.stringify({}) })
    expect(res.status).toBe(400)
    expect(bypassed).toEqual([])
  })
})

describe('本物の会員用クライアントとモック', () => {
  it('FE-MB-MSW-06 会員用クライアントで demo@member.test にログインすると、モックのセッションが入り、会員 API で会員情報が読める（外へは通さない）', async () => {
    // 1. ダミーの URL で読み込み直した会員用クライアントと api
    const { memberSupabase } = await import('../../lib/memberSupabase')
    const { api } = await import('../../lib/api/api')
    expect(memberSupabase).not.toBeNull()
    // 2. ログイン（印のヘッダーは自動テストのときだけクライアントが付ける）
    const { data, error } = await memberSupabase!.auth.signInWithPassword({ email: 'demo@member.test', password: 'password123' })
    expect(error).toBeNull()
    expect(data.session?.user.email).toBe('demo@member.test')
    // 3. 会員 API（会員のトークンで送る）
    const profile = await api.members.me()
    expect(profile.name).toBe('山田 花子')
    // 4. この端末だけログアウト
    await memberSupabase!.auth.signOut({ scope: 'local' })
    await memberSupabase!.auth.stopAutoRefresh()
    expect(bypassed).toEqual([])
    expect(mocked.some((u) => u.startsWith(`${DUMMY_SUPABASE_URL}/auth/v1/token`))).toBe(true)
  })

  it('FE-MB-MSW-07 会員用クライアントで知らないメールアドレスにログインしても、失敗が返るだけで外へは通さない', async () => {
    const { memberSupabase } = await import('../../lib/memberSupabase')
    const { error } = await memberSupabase!.auth.signInWithPassword({ email: 'real-person@example.com', password: 'secret-pass' })
    expect(error).not.toBeNull()
    await memberSupabase!.auth.stopAutoRefresh()
    expect(bypassed).toEqual([])
  })
})
