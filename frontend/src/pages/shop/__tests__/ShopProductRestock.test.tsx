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
})
