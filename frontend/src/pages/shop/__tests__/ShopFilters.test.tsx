/**
 * pages/shop/Shop.tsx の並び替え・在庫ありのみ・お気に入りだけ・URL クエリ・残りわずかを出さないこと・0 件表示のテスト
 * api はモックで、本番には接続しない。お気に入りは localStorage（useFavorites）をそのまま使う
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom'
import Shop from '../Shop'
import { LangProvider } from '../../../lib/lang/lang'
import { CartProvider } from '../../../lib/cart/cart'
import { FAVORITES_KEY } from '../../../hooks/useFavorites'
import { api, type Product } from '../../../lib/api/api'

vi.mock('../../../lib/api/api', async (importActual) => {
  const actual = await importActual<typeof import('../../../lib/api/api')>()
  return {
    ...actual,
    api: {
      articles: { list: vi.fn() },
      products: { list: vi.fn() },
    },
  }
})

/**
 * テスト用の商品を作る
 * @param over - 上書きする項目
 * @returns 商品
 */
function prod(over: Partial<Product> & { id: string; name: string }): Product {
  return {
    brands: ['ei8htplants'], description: null, price: 1000, stock: 10, image_urls: [], tags: [], is_published: true,
    display_order: 1, category: null, created_at: '2026-01-01T00:00:00Z', shipping_size: 60, ...over,
  }
}

/** 商品の並び（API が返す順 = おすすめ順）。B は売り切れ、C は残り 2、D は残り 3、E は残り 4 */
const PRODUCTS: Product[] = [
  prod({ id: 'a', name: '鉢A', price: 3000, stock: 10, created_at: '2026-01-01T00:00:00Z' }),
  prod({ id: 'b', name: '鉢B', price: 1000, stock: 0, created_at: '2026-03-01T00:00:00Z' }),
  prod({ id: 'c', name: '鉢C', price: 2000, stock: 2, created_at: '2026-02-01T00:00:00Z' }),
  prod({ id: 'd', name: '鉢D', price: 5000, stock: 3, created_at: '2026-04-01T00:00:00Z' }),
  prod({ id: 'e', name: '鉢E', price: 4000, stock: 4, created_at: '2025-12-01T00:00:00Z' }),
]

/** 現在の URL のクエリ文字列を出す要素 */
function Search() {
  return <div data-testid="search">{useLocation().search}</div>
}

/**
 * Shop を描画する
 * @param url - 初期 URL
 * @returns render の結果
 */
function renderShop(url = '/shop') {
  return render(
    <LangProvider>
      <CartProvider>
        <MemoryRouter initialEntries={[url]}>
          <Routes>
            <Route path="/shop" element={<><Shop /><Search /></>} />
          </Routes>
        </MemoryRouter>
      </CartProvider>
    </LangProvider>,
  )
}

/**
 * 画面に並んでいる商品カードの商品 ID を、表示順に返す
 * @returns 商品 ID の配列
 */
function shownIds(): string[] {
  return screen.queryAllByRole('link')
    .map((a) => a.getAttribute('href') ?? '')
    .filter((h) => /^\/official\/shop\/[^/]+$/.test(h))
    .map((h) => h.split('/').pop()!)
}

describe('Shop の並び替え・絞り込み', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('site-lang', 'ja')
    vi.mocked(api.products.list).mockResolvedValue(PRODUCTS)
    vi.mocked(api.articles.list).mockResolvedValue([])
  })

  it('既定ではおすすめ順（API の並びのまま・売り切れだけ後ろ）で、URL にクエリが付かない', async () => {
    renderShop()
    await screen.findByText('鉢A')
    expect(shownIds()).toEqual(['a', 'c', 'd', 'e', 'b'])
    expect(screen.getByTestId('search')).toHaveTextContent('')
  })

  it('新着順にすると created_at の新しい順になり、URL に sort=newest が付く', async () => {
    renderShop()
    await screen.findByText('鉢A')
    await userEvent.selectOptions(screen.getByRole('combobox'), 'newest')
    expect(shownIds()).toEqual(['d', 'c', 'a', 'e', 'b'])
    expect(screen.getByTestId('search')).toHaveTextContent('?sort=newest')
  })

  it('created_at が null の商品が混じっても新着順で落ちず、在庫ありの末尾（売り切れの前）に並ぶ', async () => {
    vi.mocked(api.products.list).mockResolvedValue([
      prod({ id: 'n1', name: '鉢N1', created_at: null as unknown as string }),
      ...PRODUCTS,
      prod({ id: 'n2', name: '鉢N2', created_at: undefined as unknown as string }),
    ])
    renderShop('/shop?sort=newest')
    await screen.findByText('鉢A')
    expect(shownIds()).toEqual(['d', 'c', 'a', 'e', 'n1', 'n2', 'b'])
  })

  it('商品カードのリンク（a）の中にボタンが入っていない（ハートはリンクの外）', async () => {
    renderShop()
    await screen.findByText('鉢A')
    const links = screen.queryAllByRole('link').filter((a) => /^\/official\/shop\/[^/]+$/.test(a.getAttribute('href') ?? ''))
    expect(links).toHaveLength(5)
    for (const a of links) expect(a.querySelector('button, [role="button"]')).toBeNull()
    // ハートのボタンは商品ごとに存在する
    expect(screen.getAllByRole('button', { name: /お気に入り/ }).length).toBeGreaterThanOrEqual(5)
  })

  it('価格の安い順にすると安い順に並び、いちばん安い売り切れの商品は後ろに回る', async () => {
    renderShop()
    await screen.findByText('鉢A')
    await userEvent.selectOptions(screen.getByRole('combobox'), 'priceAsc')
    expect(shownIds()).toEqual(['c', 'a', 'e', 'd', 'b'])
    expect(screen.getByTestId('search')).toHaveTextContent('?sort=priceAsc')
  })

  it('価格の高い順にすると高い順に並ぶ', async () => {
    renderShop()
    await screen.findByText('鉢A')
    await userEvent.selectOptions(screen.getByRole('combobox'), 'priceDesc')
    expect(shownIds()).toEqual(['d', 'e', 'a', 'c', 'b'])
  })

  it('おすすめ順に戻すと URL から sort が消えて元の並びに戻る', async () => {
    renderShop('/shop?sort=priceAsc')
    await screen.findByText('鉢A')
    await userEvent.selectOptions(screen.getByRole('combobox'), 'recommended')
    expect(shownIds()).toEqual(['a', 'c', 'd', 'e', 'b'])
    expect(screen.getByTestId('search')).toHaveTextContent('')
  })

  it('URL の ?sort=priceDesc で開くと、その並びで選択状態になる', async () => {
    renderShop('/shop?sort=priceDesc')
    await screen.findByText('鉢A')
    expect(shownIds()[0]).toBe('d')
    expect(screen.getByRole('combobox')).toHaveValue('priceDesc')
  })

  it('不正な sort の値はおすすめ順として扱う', async () => {
    renderShop('/shop?sort=bogus')
    await screen.findByText('鉢A')
    expect(shownIds()).toEqual(['a', 'c', 'd', 'e', 'b'])
    expect(screen.getByRole('combobox')).toHaveValue('recommended')
  })

  it('「在庫ありのみ表示」をオンにすると売り切れが消え、URL に instock=1 が付く', async () => {
    renderShop()
    await screen.findByText('鉢A')
    await userEvent.click(screen.getByRole('checkbox', { name: '在庫ありのみ表示' }))
    expect(shownIds()).toEqual(['a', 'c', 'd', 'e'])
    expect(screen.getByTestId('search')).toHaveTextContent('?instock=1')
    await userEvent.click(screen.getByRole('checkbox', { name: '在庫ありのみ表示' }))
    expect(shownIds()).toHaveLength(5)
    expect(screen.getByTestId('search')).toHaveTextContent('')
  })

  it('URL の ?instock=1 で開くとチェックが入り、売り切れが出ない', async () => {
    renderShop('/shop?instock=1')
    await screen.findByText('鉢A')
    expect(screen.getByRole('checkbox', { name: '在庫ありのみ表示' })).toBeChecked()
    expect(shownIds()).not.toContain('b')
  })

  it('在庫ありのみと並び替えを同時に使うと両方のクエリが URL に残る', async () => {
    renderShop('/shop?sort=priceAsc')
    await screen.findByText('鉢A')
    await userEvent.click(screen.getByRole('checkbox', { name: '在庫ありのみ表示' }))
    expect(shownIds()).toEqual(['c', 'a', 'e', 'd'])
    const search = screen.getByTestId('search').textContent ?? ''
    expect(search).toContain('sort=priceAsc')
    expect(search).toContain('instock=1')
  })

  it('「お気に入りだけ表示」にすると保存済みのお気に入りだけが出る', async () => {
    localStorage.setItem(FAVORITES_KEY, JSON.stringify(['c', 'e']))
    renderShop()
    await screen.findByText('鉢A')
    await userEvent.click(screen.getByRole('checkbox', { name: 'お気に入りだけ表示' }))
    expect(shownIds()).toEqual(['c', 'e'])
    expect(screen.getByTestId('search')).toHaveTextContent('?fav=1')
  })

  it('ハートを押すと localStorage に保存され、お気に入りだけ表示に反映される', async () => {
    renderShop()
    await screen.findByText('鉢A')
    await userEvent.click(screen.getByRole('button', { name: '鉢A をお気に入りに追加' }))
    expect(JSON.parse(localStorage.getItem(FAVORITES_KEY)!)).toEqual(['a'])
    expect(screen.getByRole('button', { name: '鉢A をお気に入りから外す' })).toHaveAttribute('aria-pressed', 'true')
    await userEvent.click(screen.getByRole('checkbox', { name: 'お気に入りだけ表示' }))
    expect(shownIds()).toEqual(['a'])
  })

  it('お気に入りだけ表示の中でハートを外すと、その商品が一覧から消える', async () => {
    localStorage.setItem(FAVORITES_KEY, JSON.stringify(['a', 'c']))
    renderShop('/shop?fav=1')
    await screen.findByText('鉢A')
    await userEvent.click(screen.getByRole('button', { name: '鉢A をお気に入りから外す' }))
    expect(shownIds()).toEqual(['c'])
  })

  it('ハートを押しても商品ページには遷移しない', async () => {
    renderShop()
    await screen.findByText('鉢A')
    await userEvent.click(screen.getByRole('button', { name: '鉢A をお気に入りに追加' }))
    expect(screen.getByRole('combobox')).toBeInTheDocument()
  })

  it('お気に入りが 0 件のとき「お気に入りだけ」にすると「条件に合う商品はありません。」と出る', async () => {
    renderShop('/shop?fav=1')
    expect(await screen.findByText('条件に合う商品はありません。')).toBeInTheDocument()
    expect(shownIds()).toEqual([])
  })

  it('全商品が売り切れのとき「在庫ありのみ」にすると 0 件の案内が出る', async () => {
    vi.mocked(api.products.list).mockResolvedValue([prod({ id: 'z', name: '鉢Z', stock: 0 })])
    renderShop('/shop?instock=1')
    expect(await screen.findByText('条件に合う商品はありません。')).toBeInTheDocument()
  })

  it('商品が 1 件も無いときは「現在販売中の商品はありません。」と出る', async () => {
    vi.mocked(api.products.list).mockResolvedValue([])
    renderShop()
    expect(await screen.findByText('現在販売中の商品はありません。')).toBeInTheDocument()
  })

  it('在庫が少ない商品（1〜3）にも「残りわずか」は出ない（売り切れの SOLD OUT だけが出る）', async () => {
    renderShop()
    await screen.findByText('鉢A')
    // 1. 鉢C（在庫 2）・鉢D（在庫 3）のカードを含め、一覧のどこにも「残りわずか」は出ない
    expect(screen.queryByText('残りわずか')).toBeNull()
    const card = (name: string) => screen.getByRole('link', { name: new RegExp(name) })
    expect(within(card('鉢C')).queryByText('残りわずか')).toBeNull()
    expect(within(card('鉢D')).queryByText('残りわずか')).toBeNull()
    // 2. 売り切れ（在庫 0）の鉢B には、これまでどおり SOLD OUT が出る
    expect(within(card('鉢B')).getByText('SOLD OUT')).toBeInTheDocument()
  })

  it('売り切れの商品には金額が出ず、在庫がある商品には金額が出る', async () => {
    // 1. 鉢B（在庫 0・1,000 円）と鉢A（在庫 10・3,000 円）を含む一覧を開く
    renderShop()
    await screen.findByText('鉢A')
    const card = (name: string) => screen.getByRole('link', { name: new RegExp(name) })
    // 2. 在庫がある商品のカードには金額が出る
    expect(within(card('鉢A')).getByText('¥3,000')).toBeInTheDocument()
    expect(within(card('鉢C')).getByText('¥2,000')).toBeInTheDocument()
    // 3. 売り切れのカードには金額が出ず、SOLD OUT は残る
    expect(within(card('鉢B')).queryByText('¥1,000')).toBeNull()
    expect(within(card('鉢B')).getByText('SOLD OUT')).toBeInTheDocument()
  })

  it('売り切れの商品には SOLD OUT が出る', async () => {
    renderShop()
    await screen.findByText('鉢A')
    expect(screen.getAllByText('SOLD OUT')).toHaveLength(1)
  })

  it('英語表示では並び替え・チェックが英語になり、Low stock は出ない', async () => {
    localStorage.setItem('site-lang', 'en')
    renderShop()
    await screen.findByText('鉢A')
    expect(screen.getByRole('checkbox', { name: 'In stock only' })).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: 'Favorites only' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Price: Low to High' })).toBeInTheDocument()
    expect(screen.queryByText('Low stock')).toBeNull()
  })
})

describe('Shop の条件の組み合わせ', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('site-lang', 'ja')
    vi.mocked(api.products.list).mockResolvedValue(PRODUCTS)
    vi.mocked(api.articles.list).mockResolvedValue([])
  })

  it('在庫ありのみのあとにお気に入りだけを入れると、両方のクエリが URL に残りチェックも入る', async () => {
    renderShop()
    await screen.findByText('鉢A')
    await userEvent.click(screen.getByRole('checkbox', { name: '在庫ありのみ表示' }))
    await userEvent.click(screen.getByRole('checkbox', { name: 'お気に入りだけ表示' }))
    const search = screen.getByTestId('search').textContent ?? ''
    expect(search).toContain('instock=1')
    expect(search).toContain('fav=1')
    expect(screen.getByRole('checkbox', { name: 'お気に入りだけ表示' })).toBeChecked()
  })
})
