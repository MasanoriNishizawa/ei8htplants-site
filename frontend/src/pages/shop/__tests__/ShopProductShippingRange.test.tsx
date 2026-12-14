/**
 * pages/shop/ShopProduct.tsx の送料の注記のテスト（金額の範囲は書かず、発送サイズと都道府県で異なると案内する）。
 * api はモックにして本番には接続しない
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
    api: { products: { get: vi.fn(), list: vi.fn(), subscribeRestock: vi.fn() } },
  }
})

/** 在庫ありの公開商品 */
const PRODUCT: Product = {
  id: 'p1', name: '鉢A', description: null, price: 3000, stock: 3, image_urls: [], tags: [],
  is_published: true, display_order: 1, category: null, brands: ['ei8htplants'], created_at: '2026-01-01T00:00:00Z', shipping_size: 60,
}

/**
 * 商品ページを描画する
 * @returns render の結果
 */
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

beforeEach(() => {
  localStorage.clear()
  vi.mocked(api.products.get).mockReset()
  vi.mocked(api.products.get).mockResolvedValue(PRODUCT)
})

describe('ShopProduct の送料の注記', () => {
  it('日本語では「発送サイズとお届け先の都道府県により異なります」と書き、金額の範囲や古い金額は出さない', async () => {
    localStorage.setItem('site-lang', 'ja')
    renderPage()
    expect(await screen.findByText(/送料は発送サイズとお届け先の都道府県により異なります/)).toBeInTheDocument()
    expect(document.body.textContent).not.toContain('¥1,200〜¥1,800')
    expect(document.body.textContent).not.toContain('¥2,114')
  })

  it('英語では「package size and destination prefecture」と書き、金額の範囲や古い金額は出さない', async () => {
    localStorage.setItem('site-lang', 'en')
    renderPage()
    expect(await screen.findByText(/Shipping varies by package size and destination prefecture/)).toBeInTheDocument()
    expect(document.body.textContent).not.toContain('¥1,200–¥1,800')
    expect(document.body.textContent).not.toContain('¥2,114')
  })
})

describe('ShopProduct の発送サイズの表示と送料表へのリンク', () => {
  it('日本語では「発送サイズ: 60」と「送料表を見る」（/official/shipping へのリンク）が出る', async () => {
    localStorage.setItem('site-lang', 'ja')
    renderPage()
    expect(await screen.findByText(/発送サイズ: 60/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '送料表を見る' })).toHaveAttribute('href', '/official/shipping')
  })

  it('英語では「Package size: 60」と「View shipping rates」が出る', async () => {
    localStorage.setItem('site-lang', 'en')
    renderPage()
    expect(await screen.findByText(/Package size: 60/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'View shipping rates' })).toHaveAttribute('href', '/official/shipping')
  })

  it('発送サイズが入っていない商品では「発送サイズ」の行を出さず、送料表のリンクは出る', async () => {
    localStorage.setItem('site-lang', 'ja')
    const legacy = { ...PRODUCT } as Partial<Product>
    delete legacy.shipping_size
    vi.mocked(api.products.get).mockResolvedValue(legacy as Product)
    renderPage()
    expect(await screen.findByRole('link', { name: '送料表を見る' })).toBeInTheDocument()
    expect(screen.queryByText(/発送サイズ:/)).not.toBeInTheDocument()
  })

  it('200 サイズの商品は「発送サイズ: 200」と出る', async () => {
    localStorage.setItem('site-lang', 'ja')
    vi.mocked(api.products.get).mockResolvedValue({ ...PRODUCT, shipping_size: 200 })
    renderPage()
    expect(await screen.findByText(/発送サイズ: 200/)).toBeInTheDocument()
  })
})
