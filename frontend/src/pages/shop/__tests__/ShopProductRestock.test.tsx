/**
 * pages/shop/ShopProduct.tsx の再入荷通知フォームの出し分けのテスト
 * 売り切れのときだけフォームが出て、在庫があるときは出ないことを確かめる。api はモック
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import ShopProduct from '../ShopProduct'
import { LangProvider } from '../../../lib/lang/lang'
import { CartProvider } from '../../../lib/cart/cart'
import { api, type Product } from '../../../lib/api/api'

vi.mock('../../../lib/api/api', async (importActual) => {
  const actual = await importActual<typeof import('../../../lib/api/api')>()
  return {
    ...actual,
    api: {
      products: { get: vi.fn(), list: vi.fn(), subscribeRestock: vi.fn() },
    },
  }
})

/**
 * テスト用の商品を作る
 * @param stock - 在庫数
 * @returns 商品
 */
function prod(stock: number): Product {
  return {
    id: 'p1', name: '鉢A', description: null, price: 3000, stock, image_urls: [], tags: [],
    is_published: true, display_order: 1, category: null, brands: ['ei8htplants'], created_at: '2026-01-01T00:00:00Z', shipping_size: 60,
  }
}

/** 商品ページを描画する */
function renderPage() {
  return render(
    <LangProvider>
      <CartProvider>
        <MemoryRouter initialEntries={['/shop/p1']}>
          <Routes><Route path="/shop/:id" element={<ShopProduct />} /></Routes>
        </MemoryRouter>
      </CartProvider>
    </LangProvider>,
  )
}

describe('ShopProduct の再入荷通知フォーム', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('site-lang', 'ja')
  })

  it('売り切れ商品では再入荷通知フォームが出て、カートに入れるボタンは出ない', async () => {
    vi.mocked(api.products.get).mockResolvedValue(prod(0))
    renderPage()
    expect(await screen.findByLabelText('メールアドレス')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '再入荷を知らせる' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /カートに入れる/ })).toBeNull()
  })

  it('在庫がある商品では再入荷通知フォームが出ず、カートに入れるボタンが出る', async () => {
    vi.mocked(api.products.get).mockResolvedValue(prod(5))
    renderPage()
    expect(await screen.findByRole('button', { name: /カートに入れる/ })).toBeInTheDocument()
    expect(screen.queryByLabelText('メールアドレス')).toBeNull()
  })

  it('売り切れ商品では金額と「税込・送料別」を出さず、「売り切れ」の表示は残る', async () => {
    // 1. 在庫 0（3,000 円）の商品ページを開く
    vi.mocked(api.products.get).mockResolvedValue(prod(0))
    renderPage()
    await screen.findByLabelText('メールアドレス')
    // 2. 金額と税の注記は出ない
    expect(screen.queryByText('¥3,000')).toBeNull()
    expect(screen.queryByText('税込・送料別')).toBeNull()
    // 3. 「売り切れ」の表示は出る
    expect(screen.getAllByText('売り切れ').length).toBeGreaterThan(0)
  })

  it('在庫がある商品では金額と「税込・送料別」が出る', async () => {
    // 1. 在庫 5（3,000 円）の商品ページを開く
    vi.mocked(api.products.get).mockResolvedValue(prod(5))
    renderPage()
    await screen.findByRole('button', { name: /カートに入れる/ })
    // 2. 金額と税の注記が出る
    expect(screen.getByText('¥3,000')).toBeInTheDocument()
    expect(screen.getByText('税込・送料別')).toBeInTheDocument()
  })

  it.each([1, 2, 3])('在庫が %i の商品ページでは「残りわずか」が出ず、カートに入れるボタンは出る', async (stock) => {
    // 1. 在庫が少ない商品ページを開く
    vi.mocked(api.products.get).mockResolvedValue(prod(stock))
    renderPage()
    await screen.findByRole('button', { name: /カートに入れる/ })
    // 2. 「残りわずか」も「売り切れ」も出ない
    expect(screen.queryByText(/残りわずか/)).toBeNull()
    expect(screen.queryByText('売り切れ')).toBeNull()
  })

  it('在庫 0 の商品ページでは「残りわずか」は出ず、「売り切れ」が出る', async () => {
    vi.mocked(api.products.get).mockResolvedValue(prod(0))
    renderPage()
    await screen.findByLabelText('メールアドレス')
    expect(screen.queryByText(/残りわずか/)).toBeNull()
    expect(screen.getAllByText('売り切れ').length).toBeGreaterThan(0)
  })

  it('英語表示では在庫 1〜3 に「Low stock」が出ず、在庫 0 では「Sold out」が出る', async () => {
    localStorage.setItem('site-lang', 'en')
    // 1. 在庫 2 では Low stock も Sold out も出ない
    vi.mocked(api.products.get).mockResolvedValue(prod(2))
    const first = renderPage()
    await screen.findByRole('button', { name: /add to cart/i })
    expect(screen.queryByText(/Low stock/i)).toBeNull()
    expect(screen.queryByText('Sold out')).toBeNull()
    first.unmount()
    // 2. 在庫 0 では Sold out が出る
    vi.mocked(api.products.get).mockResolvedValue(prod(0))
    renderPage()
    expect((await screen.findAllByText('Sold out')).length).toBeGreaterThan(0)
    expect(screen.queryByText(/Low stock/i)).toBeNull()
  })
})
