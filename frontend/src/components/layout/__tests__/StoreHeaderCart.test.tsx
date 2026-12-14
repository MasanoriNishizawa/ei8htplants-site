/**
 * StoreHeader（ショップ・ジャーナル用ヘッダー）のカートボタンのテスト
 * - カートに商品があるとき、Cart ボタンはカートページ（/official/cart）へ進む（チェックアウトへ直行しない）
 * - カートページ・チェックアウト上ではリンクではなく点数の文字表示になる
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import StoreHeader from '../StoreHeader'
import { LangProvider } from '../../../lib/lang/lang'
import { CartProvider } from '../../../lib/cart/cart'
import { CART_STORAGE_KEY } from '../../../lib/cart/cartContext'
import type { Product } from '../../../lib/api/api'

/** カートに入れる商品 */
const P = {
  id: 'p', name: '鉢', description: null, price: 1000, stock: 3, image_urls: [], tags: [],
  is_published: true, display_order: 1, category: null, brands: ['hue'], created_at: '2026-01-01T00:00:00Z', shipping_size: 60,
} as Product

/**
 * 指定のパスで StoreHeader を描画する
 * @param path - 開くパス
 * @returns 戻り値なし。
 */
function open(path: string) {
  render(
    <LangProvider><CartProvider><MemoryRouter initialEntries={[path]}><StoreHeader /></MemoryRouter></CartProvider></LangProvider>,
  )
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('site-lang', 'ja')
  localStorage.setItem(CART_STORAGE_KEY, JSON.stringify([{ product: P, quantity: 2 }]))
})

describe('StoreHeader のカートボタン', () => {
  it('ショップ上では /official/cart へのリンクになる', () => {
    open('/official/shop')
    expect(screen.getByRole('link', { name: /Cart/ })).toHaveAttribute('href', '/official/cart')
  })

  it.each(['/official/cart', '/official/checkout', '/official/order/complete'])('%s ではリンクにならず点数の文字になる', (path) => {
    open(path)
    expect(screen.queryByRole('link', { name: /Cart/ })).not.toBeInTheDocument()
    expect(screen.getByText('2 items')).toBeInTheDocument()
  })
})
