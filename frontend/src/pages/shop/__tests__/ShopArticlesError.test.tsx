// @vitest-environment-options {"url": "https://ei8htplants.com/official/shop"}
/**
 * 公式ショップ（pages/shop/Shop.tsx）で、ジャーナル記事の取得だけが失敗したときのテスト
 * - 記事の取得が失敗しても商品は表示し、ジャーナルの欄は出さない
 * - 商品の取得の失敗は従来どおり、読み込みエラーの案内（商品は出ない）
 * api はモックで、本番には接続しない
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import Shop from '../Shop'
import { LangProvider } from '../../../lib/lang/lang'
import { CartProvider } from '../../../lib/cart/cart'
import { api, type Product } from '../../../lib/api/api'

vi.mock('../../../lib/api/api', async (importActual) => {
  const actual = await importActual<typeof import('../../../lib/api/api')>()
  return {
    ...actual,
    api: { articles: { list: vi.fn() }, products: { list: vi.fn(), get: vi.fn(), subscribeRestock: vi.fn() } },
  }
})

/** テスト用の商品 */
const PRODUCT: Product = {
  id: 'e', name: '鉢E', brands: ['ei8htplants'], description: null, price: 1000, stock: 10, image_urls: [], tags: [], is_published: true,
  display_order: 1, category: null, created_at: '2026-01-01T00:00:00Z', shipping_size: 60,
}

/** 公式ショップを描画する */
function renderShop() {
  return render(
    <LangProvider><CartProvider>
      <MemoryRouter initialEntries={['/official/shop']}>
        <Routes><Route path="/official/shop" element={<Shop />} /></Routes>
      </MemoryRouter>
    </CartProvider></LangProvider>,
  )
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  localStorage.setItem('site-lang', 'ja')
  vi.mocked(api.products.list).mockResolvedValue([PRODUCT])
})

describe('ジャーナル記事の取得の失敗', () => {
  it('FE-SA-01 記事の取得だけが失敗しても商品は表示され、ジャーナルの見出しもエラー表示も出ない', async () => {
    vi.mocked(api.articles.list).mockRejectedValue(new Error('articles down'))
    renderShop()
    expect(await screen.findByText('鉢E')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'ジャーナル' })).toBeNull()
    expect(screen.queryByRole('button', { name: '再読み込み' })).toBeNull()
  })

  it('FE-SA-02 商品の取得が失敗したときは従来どおり読み込みエラー（再読み込み）の案内になり、商品は出ない', async () => {
    vi.mocked(api.products.list).mockRejectedValue(new Error('products down'))
    vi.mocked(api.articles.list).mockResolvedValue([])
    renderShop()
    expect(await screen.findByRole('button', { name: /再読み込み/ })).toBeInTheDocument()
    expect(screen.queryByText('鉢E')).toBeNull()
  })

  it('FE-SA-03 商品も記事も失敗したときも、商品の失敗として読み込みエラーを出す', async () => {
    vi.mocked(api.products.list).mockRejectedValue(new Error('products down'))
    vi.mocked(api.articles.list).mockRejectedValue(new Error('articles down'))
    renderShop()
    expect(await screen.findByRole('button', { name: /再読み込み/ })).toBeInTheDocument()
  })

  it('FE-SA-04 記事 API が応答しない（resolve しない）ままでも商品は表示され、ジャーナルもエラー表示も出ない', async () => {
    vi.mocked(api.articles.list).mockReturnValue(new Promise(() => {}))
    renderShop()
    expect(await screen.findByText('鉢E')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'ジャーナル' })).toBeNull()
    expect(screen.queryByRole('button', { name: /再読み込み/ })).toBeNull()
  })
})
