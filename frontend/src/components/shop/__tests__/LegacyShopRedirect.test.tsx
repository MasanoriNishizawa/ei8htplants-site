/**
 * 旧ブランド別ショップの転送部品（LegacyShopRedirect・ShopDomainRedirect）のテスト
 * - 旧 URL では旧ショップの画面を描画せず、公式ショップの URL へ履歴を置き換えて移る
 * - 注文完了の転送だけ、履歴の state（注文番号など）を引き継ぐ。ほかの転送では state を渡さない
 * - 独立ドメインの転送は window.location.replace に ei8htplants.com の絶対 URL を渡す
 * - 旧 URL では計測（page_view など）を送らない（App 全体で、公式 URL の 1 回だけが送られる）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { LegacyShopRedirect, ShopDomainRedirect } from '../LegacyShopRedirect'
import OrderComplete from '../../../pages/shop/OrderComplete'
import { LangProvider } from '../../../lib/lang/lang'

// 計測は外部（Google）へ送らないよう偽物にして、呼ばれ方だけ確かめる（App 全体のテストで使う）
vi.mock('../../../lib/analytics', async (importActual) => {
  const actual = await importActual<typeof import('../../../lib/analytics')>()
  return {
    ...actual,
    hasAdminSession: vi.fn(() => false),
    isAnalyticsEnabled: vi.fn(() => true),
    loadGtag: vi.fn(),
    setAnalyticsDisabled: vi.fn(),
    trackPageView: vi.fn(),
    trackEcommerce: vi.fn(),
  }
})
import * as analytics from '../../../lib/analytics'

/** 今の URL（パス・クエリ・ハッシュ）と履歴の state を文字で出す確認用の部品 */
function Where() {
  const { pathname, search, hash, state } = useLocation()
  return (
    <>
      <div data-testid="where">{`${pathname}${search}${hash}`}</div>
      <div data-testid="state">{JSON.stringify(state)}</div>
    </>
  )
}

/** 履歴を 1 つ戻るボタン（転送が履歴を置き換えたかの確認用） */
function Back() {
  const navigate = useNavigate()
  return <button onClick={() => navigate(-1)}>戻る</button>
}

/**
 * 旧ショップの転送ルートだけを持つ小さなアプリを、旧 URL を開いた状態で描画する。
 * 履歴は「/before」→旧 URL の 2 件で、転送が置き換えなら戻ると /before になる
 * @param url - 旧 URL（パス・クエリ・ハッシュ）
 * @param state - 旧 URL の履歴の state
 * @returns render の結果
 */
function renderLegacy(url: string, state?: unknown) {
  return render(
    <LangProvider>
      <MemoryRouter initialEntries={['/before', { pathname: url.split(/[?#]/)[0], search: url.includes('?') ? `?${url.split('?')[1].split('#')[0]}` : '', hash: url.includes('#') ? `#${url.split('#')[1]}` : '', state }]} initialIndex={1}>
        <Back />
        <Routes>
          <Route path="/before" element={<div>転送前のページ</div>} />
          <Route path="/hue/shop/*" element={<LegacyShopRedirect slug="hue" />} />
          <Route path="/habitatoides/shop/*" element={<LegacyShopRedirect slug="habitatoides" />} />
          <Route path="/ei8htplants/shop/*" element={<LegacyShopRedirect slug="ei8htplants" />} />
          <Route path="/official/order/complete" element={<><Where /><OrderComplete /></>} />
          <Route path="/official/*" element={<Where />} />
        </Routes>
      </MemoryRouter>
    </LangProvider>,
  )
}

beforeEach(() => {
  localStorage.setItem('site-lang', 'ja')
})

afterEach(() => {
  cleanup()
})

describe('LegacyShopRedirect（公式ドメインの旧ショップ URL）', () => {
  it('FE-LS-01 一覧は公式ショップの該当ブランドのチェック付き一覧に移り、クエリ・ハッシュも付く', async () => {
    renderLegacy('/habitatoides/shop?brand=hue&sort=newest#top')
    expect(await screen.findByTestId('where')).toHaveTextContent('/official/shop?brand=habitat-oides&sort=newest#top')
  })

  it('FE-LS-02 カート・購入手続き・商品も公式の同じ画面へ移る（brand は足さない）', async () => {
    renderLegacy('/hue/shop/cart?a=1')
    expect(await screen.findByTestId('where')).toHaveTextContent(/^\/official\/cart\?a=1$/)
    cleanup()
    renderLegacy('/ei8htplants/shop/checkout')
    expect(await screen.findByTestId('where')).toHaveTextContent(/^\/official\/checkout$/)
    cleanup()
    renderLegacy('/hue/shop/p-1?x=1')
    expect(await screen.findByTestId('where')).toHaveTextContent(/^\/official\/shop\/p-1\?x=1$/)
  })

  it('FE-LS-03 転送は履歴を置き換える（戻ると旧 URL ではなく転送前のページに戻る）', async () => {
    renderLegacy('/hue/shop')
    await screen.findByTestId('where')
    await userEvent.click(screen.getByRole('button', { name: '戻る' }))
    expect(await screen.findByText('転送前のページ')).toBeInTheDocument()
  })

  it('FE-LS-04 注文完了の転送は履歴の state を引き継ぎ、注文番号が表示される（URL に注文情報は出ない）', async () => {
    renderLegacy('/hue/shop/order/complete', { orderId: 'abcd1234-0000-4000-8000-000000000000', customerName: '山田太郎', customerEmail: 'taro@example.com' })
    expect(await screen.findByText('ABCD1234')).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('山田太郎 様')
    expect(screen.getByTestId('where')).toHaveTextContent(/^\/official\/order\/complete$/)
  })

  it('FE-LS-05 注文完了で state が無いときは、個人情報・注文番号なしの案内を出す', async () => {
    renderLegacy('/habitatoides/shop/order/complete')
    expect(await screen.findByRole('heading', { level: 1 })).toHaveTextContent('ご注文ありがとうございます')
    expect(screen.queryByText('注文番号')).toBeNull()
  })

  it('FE-LS-06 注文完了以外の転送では、元の履歴に state があっても渡さない', async () => {
    renderLegacy('/hue/shop/checkout', { orderId: 'x', customerName: '山田太郎', customerEmail: 'a@example.com' })
    await screen.findByTestId('where')
    expect(screen.getByTestId('state')).toHaveTextContent(/^null$|^$/)
    cleanup()
    renderLegacy('/hue/shop', { orderId: 'x' })
    await screen.findByTestId('where')
    expect(screen.getByTestId('state')).not.toHaveTextContent('orderId')
  })

  it('FE-LS-07 旧ショップの画面（読み込み表示を含む）は描画されず、転送中は何も出さない', () => {
    // 同期で転送先に着くので、旧ショップの見出し・商品一覧は一度も出ない
    renderLegacy('/hue/shop')
    expect(screen.queryByRole('heading', { name: 'すべての商品' })).toBeNull()
    expect(screen.queryByRole('checkbox')).toBeNull()
  })
})

describe('符号化された旧 URL（公式ドメイン）', () => {
  it.each([
    ['/hue/shop/ord%65r/complete', '/official/order/complete'],
    ['/h%75e/shop/order/complete', '/official/order/complete'],
    ['/hue/shop/%63art', '/official/cart'],
    ['/h%75e/shop', '/official/shop?brand=hue'],
    ['/hue/shop/%zz', '/official/shop/%25zz'],
    ['/hue/shop/order%2Fcomplete', '/official/shop/order%2Fcomplete'],
  ] as const)('FE-LS-10 %s は %s へ移る（例外を出さない）', async (url, to) => {
    renderLegacy(url)
    expect(await screen.findByTestId('where')).toHaveTextContent(new RegExp(`^${to.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`))
  })

  it('FE-LS-11 符号化した注文完了の URL（/h%75e/shop/ord%65r/complete）でも履歴の state を引き継ぎ、注文番号が表示される', async () => {
    renderLegacy('/h%75e/shop/ord%65r/complete', { orderId: 'abcd1234-0000-4000-8000-000000000000', customerName: '山田太郎', customerEmail: 'taro@example.com' })
    expect(await screen.findByText('ABCD1234')).toBeInTheDocument()
  })

  it('FE-LS-12 order%2Fcomplete は注文完了ではなく商品扱いで、state を渡さない', async () => {
    renderLegacy('/hue/shop/order%2Fcomplete', { orderId: 'x' })
    await screen.findByTestId('where')
    expect(screen.getByTestId('state')).not.toHaveTextContent('orderId')
  })
})

describe('ShopDomainRedirect（独立ドメインの /shop）', () => {
  /** window.location.replace の呼び出しを記録するモック */
  const replaceMock = vi.fn()
  /** テスト前の window.location */
  const originalLocation = window.location

  beforeEach(() => {
    replaceMock.mockClear()
    Object.defineProperty(window, 'location', { configurable: true, value: { ...originalLocation, replace: replaceMock } })
  })
  afterEach(() => {
    Object.defineProperty(window, 'location', { configurable: true, value: originalLocation })
  })

  /**
   * ShopDomainRedirect を /shop 配下の URL で描画する
   * @param url - 開く URL
   * @param brand - このドメインのブランド
   */
  function renderDomain(url: string, brand: 'hue' | 'habitat-oides') {
    return render(
      <LangProvider><MemoryRouter initialEntries={[url]}>
        <Routes><Route path="/shop/*" element={<ShopDomainRedirect brand={brand} />} /></Routes>
      </MemoryRouter></LangProvider>,
    )
  }

  it.each([
    ['/shop', 'habitat-oides', 'https://ei8htplants.com/official/shop?brand=habitat-oides'],
    ['/shop/', 'hue', 'https://ei8htplants.com/official/shop?brand=hue'],
    ['/shop?brand=x&sort=newest#a', 'hue', 'https://ei8htplants.com/official/shop?brand=hue&sort=newest#a'],
    ['/shop/cart', 'habitat-oides', 'https://ei8htplants.com/official/cart'],
    ['/shop/checkout?a=1', 'hue', 'https://ei8htplants.com/official/checkout?a=1'],
    ['/shop/order/complete', 'hue', 'https://ei8htplants.com/official/order/complete'],
    ['/shop/p-1?utm_source=x', 'hue', 'https://ei8htplants.com/official/shop/p-1?utm_source=x'],
  ] as const)('FE-LS-08 %s（%s）は %s へ移る（別ドメインへ replace）', (url, brand, to) => {
    renderDomain(url, brand)
    expect(replaceMock).toHaveBeenCalledTimes(1)
    expect(replaceMock).toHaveBeenCalledWith(to)
  })

  it.each([
    ['/shop/%63art', 'habitat-oides', 'https://ei8htplants.com/official/cart'],
    ['/shop/ord%65r/complete', 'hue', 'https://ei8htplants.com/official/order/complete'],
    ['/shop/%zz', 'hue', 'https://ei8htplants.com/official/shop/%25zz'],
    ['/shop/order%2Fcomplete', 'hue', 'https://ei8htplants.com/official/shop/order%2Fcomplete'],
  ] as const)('FE-LS-13 符号化した %s（%s）も %s へ移る', (url, brand, to) => {
    renderDomain(url, brand)
    expect(replaceMock).toHaveBeenCalledTimes(1)
    expect(replaceMock).toHaveBeenCalledWith(to)
  })
})

describe('旧 URL を開いたときの計測', () => {
  /** window.location.pathname は MemoryRouter では変わらないので、App を本物の履歴で動かす */
  it('FE-LS-09 /hue/shop/cart を App で開くと、page_view は公式のカート（/official/cart）の 1 回だけで、旧 URL では送られない', async () => {
    const { default: App } = await import('../../../App')
    window.history.replaceState({}, '', '/hue/shop/cart')
    window.matchMedia = ((query: string) => ({
      matches: false, media: query, onchange: null,
      addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia
    vi.mocked(analytics.trackPageView).mockClear()
    render(<App />)
    await vi.waitFor(() => expect(analytics.trackPageView).toHaveBeenCalled(), { timeout: 5000 })
    const paths = vi.mocked(analytics.trackPageView).mock.calls.map((c) => c[0])
    expect(paths).not.toContain('/hue/shop/cart')
    expect(paths).toEqual(['/official/cart'])
    expect(analytics.trackEcommerce).not.toHaveBeenCalled()
    window.history.replaceState({}, '', '/')
  })
})
