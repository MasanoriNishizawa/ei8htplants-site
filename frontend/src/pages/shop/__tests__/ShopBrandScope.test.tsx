/**
 * ブランド別ショップ（ShopScopeRoute 配下の Shop / ShopProduct）のテスト
 * - Shop: スコープのブランドを api.products.list に渡し、その商品だけが出る（公式は絞らない）
 * - ShopProduct: ブランド外の商品は「見つかりません」になる。画像ブロックの shape が square なら 1/1 になる
 * api はモックで、本番には接続しない
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import Shop from '../Shop'
import ShopProduct from '../ShopProduct'
import { LangProvider } from '../../../lib/lang/lang'
import { CartProvider } from '../../../lib/cart/cart'
import { ShopScopeRoute, HUE_SHOP_SCOPE, OFFICIAL_SHOP_SCOPE } from '../../../lib/shop/shopScope'
import { api, type Product, type ProductBrand } from '../../../lib/api/api'

vi.mock('../../../lib/api/api', async (importActual) => {
  const actual = await importActual<typeof import('../../../lib/api/api')>()
  return {
    ...actual,
    api: {
      articles: { list: vi.fn() },
      products: { get: vi.fn(), list: vi.fn(), subscribeRestock: vi.fn() },
    },
  }
})

/**
 * テスト用の商品を作る
 * @param id - 商品 ID
 * @param name - 商品名
 * @param brands - 表示するブランド
 * @param description - 本文（ブロックの JSON 文字列）
 * @returns 商品
 */
function prod(id: string, name: string, brands: ProductBrand[], description: string | null = null): Product {
  return {
    id, name, description, price: 1000, stock: 5, image_urls: [], tags: [], is_published: true,
    display_order: 1, category: null, brands, created_at: '2026-01-01T00:00:00Z', shipping_size: 60,
  }
}

/** 全ブランドの商品（モックの API はブランドの絞り込みを自前で再現する） */
const ALL: Product[] = [
  prod('e', '鉢イーエイト', ['ei8htplants']),
  prod('h', '鉢ヒュー', ['hue']),
  prod('b', '鉢ヒューと公式', ['ei8htplants', 'hue']),
]

/**
 * 指定ブランドのスコープで Shop を描画する
 * @param scope - ショップのスコープ
 * @param path - ルートのパス
 * @returns render の結果
 */
function renderShop(scope: typeof HUE_SHOP_SCOPE, path: string) {
  return render(
    <LangProvider><CartProvider>
      <MemoryRouter initialEntries={[path]}>
        <Routes><Route element={<ShopScopeRoute scope={scope} />}><Route path={path} element={<Shop />} /></Route></Routes>
      </MemoryRouter>
    </CartProvider></LangProvider>,
  )
}

/**
 * 指定ブランドのスコープで ShopProduct を描画する
 * @param scope - ショップのスコープ
 * @returns render の結果
 */
function renderProduct(scope: typeof HUE_SHOP_SCOPE) {
  return render(
    <LangProvider><CartProvider>
      <MemoryRouter initialEntries={['/shop/p1']}>
        <Routes><Route element={<ShopScopeRoute scope={scope} />}><Route path="/shop/:id" element={<ShopProduct />} /></Route></Routes>
      </MemoryRouter>
    </CartProvider></LangProvider>,
  )
}

describe('Shop のブランド絞り込み', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('site-lang', 'ja')
    vi.mocked(api.articles.list).mockResolvedValue([])
    // 2 つ目の引数 brand があれば、そのブランドの商品だけを返す
    vi.mocked(api.products.list).mockImplementation(async (_all?: boolean, brand?: ProductBrand) =>
      brand ? ALL.filter((p) => p.brands.includes(brand)) : ALL)
  })

  it('HUE のスコープでは brand=hue で取得し、HUE の商品だけが出る', async () => {
    renderShop(HUE_SHOP_SCOPE, '/hue/shop')
    await screen.findByText('鉢ヒュー')
    expect(api.products.list).toHaveBeenCalledWith(false, 'hue')
    expect(screen.getByText('鉢ヒューと公式')).toBeInTheDocument()
    expect(screen.queryByText('鉢イーエイト')).toBeNull()
  })

  it('HUE のスコープの商品カードは /hue/shop/<id> に向く', async () => {
    renderShop(HUE_SHOP_SCOPE, '/hue/shop')
    await screen.findByText('鉢ヒュー')
    expect(screen.getAllByRole('link').map((a) => a.getAttribute('href'))).toContain('/hue/shop/h')
  })

  it('公式のスコープではブランドを渡さず、全ブランドの商品が出る', async () => {
    renderShop(OFFICIAL_SHOP_SCOPE, '/official/shop')
    await screen.findByText('鉢イーエイト')
    expect(api.products.list).toHaveBeenCalledWith(false, undefined)
    expect(screen.getByText('鉢ヒュー')).toBeInTheDocument()
  })
})

describe('ShopProduct のブランド別の扱い', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('site-lang', 'ja')
  })

  it('そのブランドに属さない商品は「見つかりません」になる', async () => {
    vi.mocked(api.products.get).mockResolvedValue(prod('p1', '鉢イーエイト', ['ei8htplants']))
    renderProduct(HUE_SHOP_SCOPE)
    expect(await screen.findByText('商品が見つかりません。')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /カートに入れる/ })).toBeNull()
  })

  it('そのブランドに属す商品は表示される', async () => {
    vi.mocked(api.products.get).mockResolvedValue(prod('p1', '鉢ヒュー', ['hue']))
    renderProduct(HUE_SHOP_SCOPE)
    expect(await screen.findByRole('heading', { name: '鉢ヒュー' })).toBeInTheDocument()
  })

  it('公式のスコープでは、どのブランドの商品も表示される', async () => {
    vi.mocked(api.products.get).mockResolvedValue(prod('p1', '鉢イーエイト', ['ei8htplants']))
    renderProduct(OFFICIAL_SHOP_SCOPE)
    expect(await screen.findByRole('heading', { name: '鉢イーエイト' })).toBeInTheDocument()
  })

  it('最初の画像ブロックが square なら大きな写真の枠が 1/1、未指定なら 16/10 になる', async () => {
    // 1. square の商品
    vi.mocked(api.products.get).mockResolvedValue(
      prod('p1', '角鉢', ['hue'], JSON.stringify([{ type: 'image', url: 'https://example.com/a.jpg', shape: 'square' }])))
    const { unmount } = renderProduct(HUE_SHOP_SCOPE)
    const squareImg = await screen.findByRole('img', { name: '角鉢' })
    expect(squareImg.parentElement).toHaveStyle({ aspectRatio: '1/1' })
    unmount()
    // 2. shape 未指定の商品
    vi.mocked(api.products.get).mockResolvedValue(
      prod('p1', '丸鉢', ['hue'], JSON.stringify([{ type: 'image', url: 'https://example.com/b.jpg' }])))
    renderProduct(HUE_SHOP_SCOPE)
    const defImg = await screen.findByRole('img', { name: '丸鉢' })
    expect(defImg.parentElement).toHaveStyle({ aspectRatio: '16/10' })
  })

  it('本文の 2 枚目以降の画像は、square なら 1/1、未指定なら 4/3 になる', async () => {
    vi.mocked(api.products.get).mockResolvedValue(prod('p1', '本文鉢', ['hue'], JSON.stringify([
      { type: 'image', url: 'https://example.com/hero.jpg' },
      { type: 'image', url: 'https://example.com/sq.jpg', shape: 'square' },
      { type: 'image', url: 'https://example.com/def.jpg' },
    ])))
    renderProduct(HUE_SHOP_SCOPE)
    const imgs = await screen.findAllByRole('img', { name: '本文鉢 の写真' })
    expect(imgs).toHaveLength(2)
    expect(imgs[0].parentElement).toHaveStyle({ aspectRatio: '1/1' })
    expect(imgs[1].parentElement).toHaveStyle({ aspectRatio: '4/3' })
  })
})
