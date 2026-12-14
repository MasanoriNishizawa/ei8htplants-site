/**
 * カートページ（pages/shop/Cart.tsx）のテスト
 * - 商品の表示（名前・単価・数量・小計）と合計
 * - 数量の増減（在庫数が上限・1 で減らすと外れる）と削除
 * - 空のときの案内、購入手続き・買い物を続けるへの導線（ブランド別のパス）
 * api（商品の取り直し）はモックにして本番には接続しない
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import { api, type Product } from '../../../lib/api/api'
import { LangProvider } from '../../../lib/lang/lang'
import { CartProvider } from '../../../lib/cart/cart'
import { CART_STORAGE_KEY } from '../../../lib/cart/cartContext'
import { ShopScopeRoute, HUE_SHOP_SCOPE } from '../../../lib/shop/shopScope'
import Cart from '../Cart'

// 使う api の関数だけをモックする
vi.mock('../../../lib/api/api', async (importActual) => {
  const actual = await importActual<typeof import('../../../lib/api/api')>()
  return { ...actual, api: { products: { get: vi.fn() } } }
})

/** カートに入れる商品 A（在庫 3） */
const A: Product = {
  id: 'a', name: '鉢 A', description: null, price: 1000, stock: 3, image_urls: [], tags: [],
  is_published: true, display_order: 1, category: null, brands: ['hue'], created_at: '2026-01-01T00:00:00Z', shipping_size: 60,
} as Product
/** カートに入れる商品 B（在庫 5） */
const B: Product = { ...A, id: 'b', name: '鉢 B', price: 2500, stock: 5 }

/**
 * カートページを開く
 * @param opts.hue - true なら HUE のショップのスコープの中で開く
 * @returns 描画結果
 */
function open(opts: { hue?: boolean } = {}) {
  const page = <Cart />
  return render(
    <LangProvider>
      <CartProvider>
        <MemoryRouter initialEntries={['/x']}>
          <Routes>
            {opts.hue
              ? <Route element={<ShopScopeRoute scope={HUE_SHOP_SCOPE} />}><Route path="/x" element={page} /></Route>
              : <Route path="/x" element={page} />}
          </Routes>
        </MemoryRouter>
      </CartProvider>
    </LangProvider>,
  )
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('site-lang', 'ja')
  localStorage.setItem(CART_STORAGE_KEY, JSON.stringify([{ product: A, quantity: 1 }, { product: B, quantity: 2 }]))
  // 取り直しは同じ内容を返す（変更なし）
  vi.mocked(api.products.get).mockReset().mockImplementation((id: string) => Promise.resolve(id === 'a' ? A : B))
})

describe('カートページ', () => {
  it('商品の一覧・小計・合計を表示する', async () => {
    open()
    const rows = screen.getAllByTestId('cart-row')
    expect(rows).toHaveLength(2)
    expect(within(rows[0]).getByText('鉢 A')).toBeInTheDocument()
    expect(within(rows[1]).getByText('¥5,000')).toBeInTheDocument()
    expect(screen.getByTestId('cart-subtotal')).toHaveTextContent('¥6,000')
    await waitFor(() => expect(api.products.get).toHaveBeenCalledTimes(2))
  })

  it('数量を増減でき、在庫数で増やせなくなる', async () => {
    open()
    // 鉢 A（在庫 3）を 1 → 3 に増やす。3 で + が押せなくなる
    const plus = screen.getByRole('button', { name: '鉢 A の数量を増やす' })
    fireEvent.click(plus)
    fireEvent.click(plus)
    expect(within(screen.getAllByTestId('cart-row')[0]).getByTestId('cart-qty')).toHaveTextContent('3')
    expect(plus).toBeDisabled()
    // 減らすと 2 になる
    fireEvent.click(screen.getByRole('button', { name: '鉢 A の数量を減らす' }))
    expect(within(screen.getAllByTestId('cart-row')[0]).getByTestId('cart-qty')).toHaveTextContent('2')
    await waitFor(() => expect(api.products.get).toHaveBeenCalled())
  })

  it('数量 1 で減らすとカートから外れる', async () => {
    open()
    fireEvent.click(screen.getByRole('button', { name: '鉢 A の数量を減らす' }))
    expect(screen.getAllByTestId('cart-row')).toHaveLength(1)
    await waitFor(() => expect(api.products.get).toHaveBeenCalled())
  })

  it('削除ボタンで商品がカートから消え、合計が更新される', async () => {
    open()
    fireEvent.click(screen.getByRole('button', { name: '鉢 B をカートから削除' }))
    expect(screen.queryByText('鉢 B')).not.toBeInTheDocument()
    expect(screen.getByTestId('cart-subtotal')).toHaveTextContent('¥1,000')
    await waitFor(() => expect(api.products.get).toHaveBeenCalled())
  })

  it('最後の 1 件を削除すると空の案内とショップへのリンクが出る', async () => {
    localStorage.setItem(CART_STORAGE_KEY, JSON.stringify([{ product: A, quantity: 1 }]))
    open()
    fireEvent.click(screen.getByRole('button', { name: '鉢 A をカートから削除' }))
    expect(screen.getByText('カートに商品がありません。')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'ショップへ戻る' })).toHaveAttribute('href', '/official/shop')
    await waitFor(() => expect(api.products.get).toHaveBeenCalled())
  })

  it('カートが最初から空なら案内を出し、商品の取り直しはしない', () => {
    localStorage.setItem(CART_STORAGE_KEY, '[]')
    open()
    expect(screen.getByText('カートに商品がありません。')).toBeInTheDocument()
    expect(api.products.get).not.toHaveBeenCalled()
  })

  it('購入手続きへ進む・買い物を続けるのリンク先は公式のパス', async () => {
    open()
    expect(screen.getByRole('link', { name: '購入手続きへ進む' })).toHaveAttribute('href', '/official/checkout')
    expect(screen.getByRole('link', { name: '買い物を続ける' })).toHaveAttribute('href', '/official/shop')
    await waitFor(() => expect(api.products.get).toHaveBeenCalled())
  })

  it('ブランド別ショップの中ではそのブランドのパスへ進む', async () => {
    open({ hue: true })
    expect(screen.getByRole('link', { name: '購入手続きへ進む' })).toHaveAttribute('href', '/hue/shop/checkout')
    expect(screen.getByRole('link', { name: '買い物を続ける' })).toHaveAttribute('href', '/hue/shop')
    await waitFor(() => expect(api.products.get).toHaveBeenCalled())
  })

  it('開いたとき最新の価格に更新し、お知らせを出す', async () => {
    vi.mocked(api.products.get).mockImplementation((id: string) => Promise.resolve(id === 'a' ? { ...A, price: 1200 } : B))
    open()
    expect(await screen.findByRole('status')).toHaveTextContent('価格が ¥1,000 から ¥1,200 に変わりました')
    await waitFor(() => expect(screen.getByTestId('cart-subtotal')).toHaveTextContent('¥6,200'))
  })
})
