/**
 * pages/shop/ShopProduct.tsx の「非公開商品のプレビュー帯」と「写真まとめ」のテスト。
 * api はモックにして本番には接続しない
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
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

/**
 * テスト用の商品を作る
 * @param over - 上書きする項目
 * @returns 商品
 */
function prod(over: Partial<Product> = {}): Product {
  return {
    id: 'p1', name: '鉢A', description: null, price: 3000, stock: 3, image_urls: [], tags: [],
    is_published: true, display_order: 1, category: null, brands: ['ei8htplants'], created_at: '2026-01-01T00:00:00Z', shipping_size: 60,
    ...over,
  }
}

/**
 * 商品ページを描画する
 * @param search - URL のクエリ（例: '?preview=1'）
 * @returns 描画結果
 */
function renderPage(search = '') {
  return render(
    <LangProvider>
      <CartProvider>
        <MemoryRouter initialEntries={[`/shop/p1${search}`]}>
          <Routes><Route path="/shop/:id" element={<ShopProduct />} /></Routes>
        </MemoryRouter>
      </CartProvider>
    </LangProvider>,
  )
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('site-lang', 'ja')
  vi.mocked(api.products.get).mockReset()
})

describe('ShopProduct のプレビュー帯', () => {
  it('非公開の商品を表示しているときは上部にプレビューの帯を出す', async () => {
    vi.mocked(api.products.get).mockResolvedValue(prod({ is_published: false }))
    renderPage('?preview=1')
    expect(await screen.findByTestId('preview-banner')).toHaveTextContent('プレビュー（非公開の商品です。お客様には表示されません）')
  })

  it('公開中の商品には帯を出さない', async () => {
    vi.mocked(api.products.get).mockResolvedValue(prod())
    renderPage()
    await screen.findByRole('heading', { name: '鉢A' })
    expect(screen.queryByTestId('preview-banner')).toBeNull()
  })

  it('非公開のプレビューでは共有ボタンとカート・購入の操作を出さない', async () => {
    vi.mocked(api.products.get).mockResolvedValue(prod({ is_published: false }))
    renderPage('?preview=1')
    await screen.findByTestId('preview-banner')
    expect(screen.queryByRole('button', { name: /カートに入れる/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /すぐに購入する/ })).toBeNull()
    expect(screen.queryByText(/シェア|Share/i)).toBeNull()
  })

  it('公開中の商品にはカート・購入の操作が出る', async () => {
    vi.mocked(api.products.get).mockResolvedValue(prod())
    renderPage()
    expect(await screen.findByRole('button', { name: /カートに入れる/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /すぐに購入する/ })).toBeInTheDocument()
  })

  it('?preview=1 のときだけ preview=true で商品を取得する', async () => {
    vi.mocked(api.products.get).mockResolvedValue(prod())
    renderPage('?preview=1')
    await screen.findByRole('heading', { name: '鉢A' })
    expect(api.products.get).toHaveBeenCalledWith('p1', true)
  })

  it('通常のURLでは preview=false で商品を取得する', async () => {
    vi.mocked(api.products.get).mockResolvedValue(prod())
    renderPage()
    await screen.findByRole('heading', { name: '鉢A' })
    expect(api.products.get).toHaveBeenCalledWith('p1', false)
  })
})

describe('ShopProduct の写真まとめ', () => {
  it('写真が 1 枚だけなら出さない', async () => {
    vi.mocked(api.products.get).mockResolvedValue(prod({ image_urls: ['https://x/a.jpg'] }))
    renderPage()
    await screen.findByRole('heading', { name: '鉢A' })
    expect(screen.queryByTestId('photo-summary')).toBeNull()
  })

  it('商品の画像と説明文内の画像を重複なしで並べ、押すと拡大表示する', async () => {
    const description = JSON.stringify([
      { type: 'image', url: 'https://x/a.jpg' },
      { type: 'image', url: 'https://x/c.jpg' },
    ])
    vi.mocked(api.products.get).mockResolvedValue(prod({ image_urls: ['https://x/a.jpg', 'https://x/b.jpg'], description }))
    renderPage()
    const summary = await screen.findByTestId('photo-summary')
    // a（重複）・b・c の 3 枚
    const thumbs = within(summary).getAllByRole('button')
    expect(thumbs).toHaveLength(3)
    fireEvent.click(thumbs[2])
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByRole('img')).toHaveAttribute('src', 'https://x/c.jpg')
    fireEvent.click(within(dialog).getByRole('button', { name: '閉じる' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
