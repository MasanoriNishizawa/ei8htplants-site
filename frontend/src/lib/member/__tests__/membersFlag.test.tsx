// @vitest-environment-options {"url": "https://ei8htplants.com/"}
/**
 * 会員機能の公開フラグ（ビルド時の VITE_MEMBERS_ENABLED）のテスト
 * - 未設定: /member・/member/login は公開サイトの 404。公開ヘッダー・ショップのヘッダー・フッターに会員の入口（Account）が無い。
 *   購入画面は会員用の Supabase クライアント（lib/memberSupabase.ts）を読み込まず、「ログインして購入」も出さない
 * - 'true': 入口（Account → /member）が出て、/member/login でログインの画面が開き、購入画面に「ログインして購入」が出る
 *
 * フラグの切り替え方: MEMBERS_ENABLED はモジュールを読み込むときに決まる定数なので、
 * vi.stubEnv で VITE_MEMBERS_ENABLED を変えたあと vi.resetModules で読み込み直し、画面の部品は動的 import で取る。
 * 会員用クライアントは vi.doMock で偽物にし、作られたか（モジュールが読み込まれたか）を数える（本物の Supabase には接続しない）
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import type { ComponentType, ReactNode } from 'react'

/** 会員用クライアントのモジュールが読み込まれた回数（= 会員用クライアントを作ろうとした回数） */
const memberClientLoads = vi.hoisted(() => ({ count: 0 }))

/**
 * 会員用クライアントを偽物にする（ログインしていない状態を返す）。読み込まれたら数える
 * @returns なし
 */
function mockMemberClient() {
  vi.doMock('../../memberSupabase', () => {
    memberClientLoads.count += 1
    return {
      memberSupabase: {
        auth: {
          getSession: async () => ({ data: { session: null } }),
          onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
        },
      },
    }
  })
}

/**
 * フラグを決めて、関係するモジュールを読み込み直す
 * @param enabled - VITE_MEMBERS_ENABLED に 'true' を入れるか（false なら空＝未設定と同じ扱い）
 * @returns 読み込み直した部品
 */
async function loadWithFlag(enabled: boolean) {
  vi.resetModules()
  vi.stubEnv('VITE_MEMBERS_ENABLED', enabled ? 'true' : '')
  mockMemberClient()
  const [{ default: App }, { default: Header }, { default: StoreHeader }, { default: Footer }, lang, cart, router, config] = await Promise.all([
    import('../../../App'),
    import('../../../components/layout/Header'),
    import('../../../components/layout/StoreHeader'),
    import('../../../components/layout/Footer'),
    import('../../lang/lang'),
    import('../../cart/cart'),
    import('react-router-dom'),
    import('../memberConfig'),
  ])
  return { App, Header, StoreHeader, Footer, LangProvider: lang.LangProvider, CartProvider: cart.CartProvider, MemoryRouter: router.MemoryRouter, config }
}

/**
 * 公開ヘッダー・ショップのヘッダー・フッターを並べて描画する
 * @param m - 読み込み直した部品
 * @returns なし
 */
function renderLayouts(m: Awaited<ReturnType<typeof loadWithFlag>>) {
  /** 包む部品の型 */
  const Lang = m.LangProvider as ComponentType<{ children: ReactNode }>
  const Cart = m.CartProvider as ComponentType<{ children: ReactNode }>
  render(
    <Lang><Cart><m.MemoryRouter initialEntries={['/official/shop']}>
      <m.Header />
      <m.StoreHeader />
      <m.Footer />
    </m.MemoryRouter></Cart></Lang>,
  )
}

/**
 * 指定の URL で App 全体を描画する
 * @param App - 読み込み直した App
 * @param url - 開く URL
 * @returns なし
 */
function openApp(App: ComponentType, url: string) {
  window.history.replaceState({}, '', url)
  render(<App />)
}

/**
 * カートに商品を 1 つ入れる（購入画面がフォームを出すように。商品は MSW のモックの p-1）
 * @param m - 読み込み直した部品（カートの保存キーはモジュールの外の定数なので使わない）
 * @returns なし
 */
function seedCart(m: Awaited<ReturnType<typeof loadWithFlag>>) {
  void m
  localStorage.setItem('ei8ht_cart', JSON.stringify([{ product: { id: 'p-1', name: '鉢', description: null, price: 3800, stock: 5, image_urls: [], tags: [], is_published: true, display_order: 1, category: null, brands: ['ei8htplants'], created_at: '2026-01-01T00:00:00Z', shipping_size: 60 }, quantity: 1 }]))
}

beforeEach(() => {
  memberClientLoads.count = 0
  localStorage.clear()
  localStorage.setItem('site-lang', 'ja')
  // 公式ホームの演出が使う window.matchMedia（jsdom には無い）
  window.matchMedia = ((query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
})

afterEach(() => {
  cleanup()
  window.history.replaceState({}, '', '/')
  vi.doUnmock('../../memberSupabase')
  vi.unstubAllEnvs()
  vi.resetModules()
})

describe('公開フラグが未設定のとき', () => {
  it('FE-MB-FLAG-01 MEMBERS_ENABLED は false になる', async () => {
    const m = await loadWithFlag(false)
    expect(m.config.MEMBERS_ENABLED).toBe(false)
  })

  it.each(['/member', '/member/login', '/member/register', '/member/auth/confirm'])('FE-MB-FLAG-02 %s は公開サイトの 404 になり、会員用クライアントを読み込まない', async (path) => {
    const m = await loadWithFlag(false)
    openApp(m.App, path)
    expect(await screen.findByRole('heading', { name: 'お探しのページは見つかりませんでした。' }, { timeout: 5000 })).toBeInTheDocument()
    expect(memberClientLoads.count).toBe(0)
  })

  it('FE-MB-FLAG-03 公開ヘッダー（PC・スマホのメニュー）・ショップのヘッダー・フッターに会員の入口（Account）が無い', async () => {
    const m = await loadWithFlag(false)
    renderLayouts(m)
    expect(screen.queryAllByRole('link', { name: 'Account', hidden: true })).toHaveLength(0)
    expect(document.querySelector('a[href="/member"]')).toBeNull()
  })

  it('FE-MB-FLAG-04 購入画面は会員用クライアントを読み込まず、「ログインして購入」も出さない', async () => {
    const m = await loadWithFlag(false)
    seedCart(m)
    openApp(m.App, '/official/checkout')
    // 購入画面（お客様情報の入力欄）が開くのを待つ
    await screen.findByText('お客様情報', {}, { timeout: 5000 })
    // 少し待っても会員用クライアントは読み込まれない
    await new Promise((r) => setTimeout(r, 100))
    expect(memberClientLoads.count).toBe(0)
    expect(screen.queryByText('ログインして購入')).toBeNull()
  })
})

describe("公開フラグが 'true' のとき", () => {
  it('FE-MB-FLAG-05 公開ヘッダー・ショップのヘッダー・フッターに /member への入口（Account）が出る', async () => {
    const m = await loadWithFlag(true)
    expect(m.config.MEMBERS_ENABLED).toBe(true)
    renderLayouts(m)
    /** Account のリンク（スマホのメニューの中の隠れたものも含む） */
    const links = screen.getAllByRole('link', { name: 'Account', hidden: true })
    // 公開ヘッダー・ショップのヘッダー・フッターのそれぞれに 1 つ以上
    expect(links.length).toBeGreaterThanOrEqual(3)
    for (const a of links) expect(a).toHaveAttribute('href', '/member')
  })

  it('FE-MB-FLAG-06 /member/login でログインの画面が開く（404 にならない）', async () => {
    const m = await loadWithFlag(true)
    openApp(m.App, '/member/login')
    expect(await screen.findByRole('heading', { name: 'ログイン' }, { timeout: 5000 })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'お探しのページは見つかりませんでした。' })).toBeNull()
  })

  it('FE-MB-FLAG-07 購入画面は会員用クライアントを読み込み、未ログインなら「ログインして購入」「ログインせずに購入」を出す', async () => {
    const m = await loadWithFlag(true)
    seedCart(m)
    openApp(m.App, '/official/checkout')
    expect(await screen.findByRole('link', { name: 'ログインして購入' }, { timeout: 5000 })).toHaveAttribute('href', '/member/login')
    expect(screen.getByRole('button', { name: 'ログインせずに購入' })).toBeInTheDocument()
    expect(memberClientLoads.count).toBeGreaterThan(0)
  })
})
