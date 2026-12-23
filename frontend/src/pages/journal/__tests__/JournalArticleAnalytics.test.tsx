// @vitest-environment-options {"url": "https://ei8htplants.com/official/journal/a1"}
/**
 * ジャーナル記事（pages/journal/JournalArticle.tsx）の「記事で紹介した商品」のカート追加の計測のテスト
 * - 実際に増えたときだけ add_to_cart を送る（在庫の上限までカートにあるときは送らない）
 * - gtag が例外を投げても、カートへの追加は進む
 * api はモックで、本番には接続しない
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import JournalArticle from '../JournalArticle'
import { LangProvider } from '../../../lib/lang/lang'
import { CartProvider } from '../../../lib/cart/cart'
import { CART_STORAGE_KEY } from '../../../lib/cart/cartContext'
import { api, type Product, type Article } from '../../../lib/api/api'

vi.mock('../../../lib/api/api', async (importActual) => {
  const actual = await importActual<typeof import('../../../lib/api/api')>()
  return {
    ...actual,
    api: { articles: { list: vi.fn(), get: vi.fn() }, products: { list: vi.fn(), get: vi.fn() } },
  }
})

/** 紹介する商品の ID（UUID の形） */
const PID = '11111111-1111-4111-8111-111111111111'

/** 偽の gtag */
const gtag = vi.fn()

/**
 * テスト用の商品を作る
 * @param over - 上書きする項目
 * @returns 商品
 */
function prod(over: Partial<Product> = {}): Product {
  return {
    id: PID, name: '紹介の鉢', description: null, price: 2500, stock: 3, image_urls: [], tags: [],
    is_published: true, display_order: 1, category: null, brands: ['hue'], created_at: '2026-01-01T00:00:00Z', shipping_size: 60,
    ...over,
  }
}

/** 紹介商品を 1 つ持つ記事 */
const ARTICLE = {
  id: 'a1', title: '記事タイトル', content: null, image_urls: [], tags: [], product_ids: [PID],
  is_published: true, display_order: 1, published_at: '2026-01-01T00:00:00Z', created_at: '2026-01-01T00:00:00Z',
} as unknown as Article

/**
 * 記事ページを開き、紹介商品が出るまで待つ
 * @returns なし
 */
async function renderArticle() {
  render(
    <LangProvider><CartProvider>
      <MemoryRouter initialEntries={['/official/journal/a1']}>
        <Routes><Route path="/official/journal/:id" element={<JournalArticle />} /></Routes>
      </MemoryRouter>
    </CartProvider></LangProvider>,
  )
  await screen.findByText('紹介の鉢')
}

/**
 * add_to_cart の呼び出しだけを返す
 * @returns 呼び出しの配列
 */
const calls = () => gtag.mock.calls.filter((c) => c[1] === 'add_to_cart')

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('site-lang', 'ja')
  gtag.mockReset()
  window.gtag = gtag
  vi.stubEnv('PROD', true)
  vi.mocked(api.articles.get).mockReset().mockResolvedValue(ARTICLE)
  vi.mocked(api.products.list).mockReset().mockResolvedValue([prod()])
})
afterEach(() => { delete window.gtag })
afterAll(() => { vi.unstubAllEnvs() })

describe('JournalArticle の紹介商品の add_to_cart', () => {
  it('カートに入れると、1 個・value=単価で 1 回送る', async () => {
    await renderArticle()
    fireEvent.click(screen.getByRole('button', { name: /カートに入れる/ }))
    expect(calls()).toHaveLength(1)
    expect(calls()[0][2]).toEqual({
      currency: 'JPY', value: 2500,
      items: [{ item_id: PID, item_name: '紹介の鉢', price: 2500, quantity: 1, item_brand: 'hue' }],
    })
  })

  it('押すたびに増えた分だけ送り、在庫の上限（3 個）に達した後は送らない', async () => {
    await renderArticle()
    const btn = screen.getByRole('button', { name: /カートに入れる/ })
    for (let i = 0; i < 5; i++) fireEvent.click(btn)
    expect(calls()).toHaveLength(3)
    expect(JSON.parse(localStorage.getItem(CART_STORAGE_KEY) ?? '[]')[0].quantity).toBe(3)
  })

  it('すでに在庫の上限までカートにあれば送らない', async () => {
    localStorage.setItem(CART_STORAGE_KEY, JSON.stringify([{ product: prod(), quantity: 3 }]))
    await renderArticle()
    fireEvent.click(screen.getByRole('button', { name: /カートに入れる/ }))
    expect(calls()).toHaveLength(0)
  })

  it('gtag が例外を投げても、カートへの追加は進む', async () => {
    gtag.mockImplementation(() => { throw new Error('gtag 失敗') })
    await renderArticle()
    fireEvent.click(screen.getByRole('button', { name: /カートに入れる/ }))
    expect(JSON.parse(localStorage.getItem(CART_STORAGE_KEY) ?? '[]')[0].quantity).toBe(1)
  })
})

describe('JournalArticle の紹介商品の金額表示', () => {
  it('在庫がある商品には金額と「税込・送料別」が出る', async () => {
    // 1. 在庫 3・2,500 円の紹介商品がある記事を開く
    await renderArticle()
    // 2. 金額と税の注記が出る
    expect(screen.getByText(/¥2,500/)).toBeInTheDocument()
    expect(screen.getByText('税込・送料別')).toBeInTheDocument()
  })

  it('売り切れの商品には金額と「税込・送料別」を出さず、「売り切れ」だけ出す', async () => {
    // 1. 在庫 0 の紹介商品がある記事を開く
    vi.mocked(api.products.list).mockResolvedValue([prod({ stock: 0 })])
    await renderArticle()
    // 2. 金額と税の注記は出ない
    expect(screen.queryByText(/¥2,500/)).toBeNull()
    expect(screen.queryByText('税込・送料別')).toBeNull()
    // 3. 「売り切れ」の表示は出て、カートに入れるボタンは出ない
    expect(screen.getByText('売り切れ')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /カートに入れる/ })).toBeNull()
  })
})
