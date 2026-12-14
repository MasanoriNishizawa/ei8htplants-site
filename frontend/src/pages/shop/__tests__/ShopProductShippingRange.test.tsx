/**
 * pages/shop/ShopProduct.tsx の送料の範囲の注記のテスト。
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
  is_published: true, display_order: 1, category: null, brands: ['ei8htplants'], created_at: '2026-01-01T00:00:00Z',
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

describe('ShopProduct の送料の範囲の注記', () => {
  it('日本語では「¥1,200〜¥1,800」を表示し、古い範囲は出さない', async () => {
    localStorage.setItem('site-lang', 'ja')
    renderPage()
    expect(await screen.findByText(/送料は都道府県により異なります（¥1,200〜¥1,800）/)).toBeInTheDocument()
    expect(document.body.textContent).not.toContain('¥2,114')
  })

  it('英語では「¥1,200–¥1,800」を表示し、古い範囲は出さない', async () => {
    localStorage.setItem('site-lang', 'en')
    renderPage()
    expect(await screen.findByText(/Shipping varies by prefecture \(¥1,200–¥1,800\)/)).toBeInTheDocument()
    expect(document.body.textContent).not.toContain('¥2,114')
  })
})
