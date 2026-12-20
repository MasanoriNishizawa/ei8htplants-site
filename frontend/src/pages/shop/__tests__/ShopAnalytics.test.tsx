// @vitest-environment-options {"url": "https://ei8htplants.com/official/shop"}
/**
 * ショップの GA4 計測（pages/shop/Shop.tsx・ShopProduct.tsx）のテスト
 * - Shop: view_item_list が取得後に 1 回（並び替えで増えない・0 件や取得前は送らない）
 * - ShopProduct: view_item が商品 ID ごとに 1 回（プレビューは送らない）・add_to_cart は実際に追加できた数が 1 以上のときだけ
 * window.gtag を偽物にし、PROD を true にして計測を有効にする。api はモックで、本番には接続しない
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route, Link, useLocation } from 'react-router-dom'
import { ShopScopeRoute, HUE_SHOP_SCOPE, EI8HTPLANTS_SHOP_SCOPE } from '../../../lib/shop/shopScope'
import Shop from '../Shop'
import ShopProduct from '../ShopProduct'
import { LangProvider } from '../../../lib/lang/lang'
import { CartProvider } from '../../../lib/cart/cart'
import { CART_STORAGE_KEY } from '../../../lib/cart/cartContext'
import { api, type Product } from '../../../lib/api/api'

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

/** 商品 ID（UUID の形） */
const P1 = '11111111-1111-4111-8111-111111111111'
const PA = '22222222-2222-4222-8222-222222222222'
const PB = '33333333-3333-4333-8333-333333333333'

/** 偽の gtag */
const gtag = vi.fn()

/**
 * テスト用の商品を作る
 * @param over - 上書きする項目
 * @returns 商品
 */
function prod(over: Partial<Product> = {}): Product {
  return {
    id: '11111111-1111-4111-8111-111111111111', name: '鉢A', description: null, price: 3000, stock: 3, image_urls: [], tags: [],
    is_published: true, display_order: 1, category: null, brands: ['ei8htplants'], created_at: '2026-01-01T00:00:00Z', shipping_size: 60,
    ...over,
  }
}

/** 現在のパスを出す要素（「すぐに購入する」の移動先の確認用） */
function Where() {
  return <div data-testid="where">{useLocation().pathname}</div>
}

/**
 * Shop を描画する
 * @returns render の結果
 */
function renderShop(url = '/shop') {
  return render(
    <LangProvider><CartProvider>
      <MemoryRouter initialEntries={[url]}>
        <Routes><Route path="/shop" element={<Shop />} /></Routes>
      </MemoryRouter>
    </CartProvider></LangProvider>,
  )
}

/**
 * ShopProduct を描画する
 * @param id - 商品 ID
 * @param search - URL のクエリ
 * @returns render の結果
 */
function renderProduct(id = P1, search = '') {
  return render(
    <LangProvider><CartProvider>
      <MemoryRouter initialEntries={[`/shop/${id}${search}`]}>
        <Routes>
          <Route path="/shop/:id" element={<ShopProduct />} />
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>
    </CartProvider></LangProvider>,
  )
}

/**
 * gtag に送られた、指定のイベントの呼び出しだけを返す
 * @param name - イベント名
 * @returns 呼び出しの配列
 */
function calls(name: string) {
  return gtag.mock.calls.filter((c) => c[0] === 'event' && c[1] === name)
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('site-lang', 'ja')
  gtag.mockReset()
  window.gtag = gtag
  vi.stubEnv('PROD', true)
  vi.mocked(api.articles.list).mockResolvedValue([])
  vi.mocked(api.products.list).mockReset()
  vi.mocked(api.products.get).mockReset()
})

afterEach(() => {
  delete window.gtag
})

afterAll(() => {
  vi.unstubAllEnvs()
})

describe('Shop の view_item_list（ブランド別ショップの切り替え）', () => {
  it('ブランド別ショップを移ったとき、前のブランドの一覧では送らず、新しい一覧が届いてから 1 回送る', async () => {
    // 1. HUE の一覧はすぐ返し、ei8ht plants の一覧は手元で返すまで待たせる
    let resolveEi8: (v: Product[]) => void = () => {}
    vi.mocked(api.products.list).mockImplementation((_all?: boolean, brand?: string) =>
      brand === 'hue'
        ? Promise.resolve([prod({ id: PA, name: '鉢HUE', brands: ['hue'] })])
        : new Promise<Product[]>((r) => { resolveEi8 = r }))
    render(
      <LangProvider><CartProvider>
        <MemoryRouter initialEntries={['/hue/shop']}>
          <Link to="/ei8/shop">移動</Link>
          <Routes>
            <Route element={<ShopScopeRoute scope={HUE_SHOP_SCOPE} />}><Route path="/hue/shop" element={<Shop />} /></Route>
            <Route element={<ShopScopeRoute scope={EI8HTPLANTS_SHOP_SCOPE} />}><Route path="/ei8/shop" element={<Shop />} /></Route>
          </Routes>
        </MemoryRouter>
      </CartProvider></LangProvider>,
    )
    await screen.findByText('鉢HUE')
    await waitFor(() => expect(calls('view_item_list')).toHaveLength(1))
    // 2. ei8ht plants のショップへ移る（新しい一覧が届くまでは、前の HUE の一覧を送らない）
    fireEvent.click(screen.getByRole('link', { name: '移動' }))
    await waitFor(() => expect(api.products.list).toHaveBeenCalledWith(false, 'ei8htplants'))
    await act(async () => { await new Promise((r) => setTimeout(r, 30)) })
    expect(calls('view_item_list')).toHaveLength(1)
    // 3. 新しい一覧が届いたら、そのブランドの商品で 1 回だけ送る
    await act(async () => { resolveEi8([prod({ id: PB, name: '鉢E8', brands: ['ei8htplants'] })]) })
    await screen.findByText('鉢E8')
    await waitFor(() => expect(calls('view_item_list')).toHaveLength(2))
    expect(calls('view_item_list')[1][2].items.map((i: { item_id: string }) => i.item_id)).toEqual([PB])
    expect(calls('view_item_list')[1][2].items[0].item_brand).toBe('ei8htplants')
  })
})

describe('Shop の view_item_list', () => {
  it('商品を取り終えたら 1 回送る（商品の行・並びは API の順・value は無し）', async () => {
    vi.mocked(api.products.list).mockResolvedValue([prod({ id: PA, name: '鉢A', price: 3000 }), prod({ id: PB, name: '鉢B', price: 1000, brands: ['hue'] })])
    renderShop()
    await screen.findByText('鉢A')
    await waitFor(() => expect(calls('view_item_list')).toHaveLength(1))
    const params = calls('view_item_list')[0][2]
    expect(params.currency).toBe('JPY')
    expect(params).not.toHaveProperty('value')
    expect(params.items).toEqual([
      { item_id: PA, item_name: '鉢A', price: 3000, quantity: 1, item_brand: 'ei8htplants' },
      { item_id: PB, item_name: '鉢B', price: 1000, quantity: 1, item_brand: 'hue' },
    ])
  })

  it('並び替えをしても送り直さない', async () => {
    vi.mocked(api.products.list).mockResolvedValue([prod({ id: PA, name: '鉢A', price: 3000 }), prod({ id: PB, name: '鉢B', price: 1000 })])
    renderShop()
    await screen.findByText('鉢A')
    await userEvent.selectOptions(screen.getByRole('combobox'), 'priceAsc')
    await userEvent.selectOptions(screen.getByRole('combobox'), 'newest')
    expect(calls('view_item_list')).toHaveLength(1)
  })

  it('画面に出した商品を、画面の並びで送る（価格の安い順なら安い順）', async () => {
    vi.mocked(api.products.list).mockResolvedValue([prod({ id: PA, name: '鉢A', price: 3000 }), prod({ id: PB, name: '鉢B', price: 1000 })])
    renderShop('/shop?sort=priceAsc')
    await screen.findByText('鉢A')
    await waitFor(() => expect(calls('view_item_list')).toHaveLength(1))
    expect(calls('view_item_list')[0][2].items.map((i: { item_id: string }) => i.item_id)).toEqual([PB, PA])
  })

  it('絞り込みで表示が 0 件のときは送らず、あとで表示されたら 1 回だけ送る（絞り込みを変えても増えない）', async () => {
    vi.mocked(api.products.list).mockResolvedValue([prod({ id: PA, name: '鉢A', stock: 0 }), prod({ id: PB, name: '鉢B', stock: 2 })])
    // 1. 在庫ありのみ。在庫のある鉢 B だけが出る
    renderShop('/shop?instock=1')
    await screen.findByText('鉢B')
    await waitFor(() => expect(calls('view_item_list')).toHaveLength(1))
    expect(calls('view_item_list')[0][2].items.map((i: { item_id: string }) => i.item_id)).toEqual([PB])
    // 2. 絞り込みを外して鉢 A も出ても、送り直さない
    await userEvent.click(screen.getByRole('checkbox', { name: '在庫ありのみ表示' }))
    await screen.findByText('鉢A')
    expect(calls('view_item_list')).toHaveLength(1)
  })

  it('最初の絞り込みで 0 件なら送らず、絞り込みを外して表示されたら 1 回送る', async () => {
    vi.mocked(api.products.list).mockResolvedValue([prod({ id: PA, name: '鉢A', stock: 0 })])
    renderShop('/shop?instock=1')
    await screen.findByText('条件に合う商品はありません。')
    await new Promise((r) => setTimeout(r, 30))
    expect(calls('view_item_list')).toHaveLength(0)
    await userEvent.click(screen.getByRole('checkbox', { name: '在庫ありのみ表示' }))
    await screen.findByText('鉢A')
    await waitFor(() => expect(calls('view_item_list')).toHaveLength(1))
    expect(calls('view_item_list')[0][2].items.map((i: { item_id: string }) => i.item_id)).toEqual([PA])
  })

  it('商品が 0 件のときは送らない', async () => {
    vi.mocked(api.products.list).mockResolvedValue([])
    renderShop()
    await waitFor(() => expect(api.products.list).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, 30))
    expect(gtag).not.toHaveBeenCalled()
  })

  it('取得に失敗したときは送らない', async () => {
    vi.mocked(api.products.list).mockRejectedValue(new Error('fail'))
    renderShop()
    await waitFor(() => expect(api.products.list).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, 30))
    expect(calls('view_item_list')).toHaveLength(0)
  })

  it('gtag が例外を投げても一覧は表示される', async () => {
    gtag.mockImplementation(() => { throw new Error('gtag 失敗') })
    vi.mocked(api.products.list).mockResolvedValue([prod({ id: PA, name: '鉢A' })])
    renderShop()
    expect(await screen.findByText('鉢A')).toBeInTheDocument()
  })
})

describe('ShopProduct の view_item', () => {
  it('商品を取り終えたら 1 回送る（value は単価・数量 1）', async () => {
    vi.mocked(api.products.get).mockResolvedValue(prod())
    renderProduct()
    await screen.findByRole('heading', { name: '鉢A' })
    await waitFor(() => expect(calls('view_item')).toHaveLength(1))
    expect(calls('view_item')[0][2]).toEqual({
      currency: 'JPY', value: 3000,
      items: [{ item_id: P1, item_name: '鉢A', price: 3000, quantity: 1, item_brand: 'ei8htplants' }],
    })
  })

  it('数量を変えたり再描画しても送り直さない', async () => {
    vi.mocked(api.products.get).mockResolvedValue(prod())
    renderProduct()
    await screen.findByRole('heading', { name: '鉢A' })
    fireEvent.click(screen.getByRole('button', { name: '数量を増やす' }))
    expect(calls('view_item')).toHaveLength(1)
  })

  it('非公開商品のプレビューでは送らない', async () => {
    vi.mocked(api.products.get).mockResolvedValue(prod({ is_published: false }))
    renderProduct(P1, '?preview=1')
    await screen.findByRole('heading', { name: '鉢A' })
    await new Promise((r) => setTimeout(r, 30))
    expect(calls('view_item')).toHaveLength(0)
  })

  it('商品が見つからないときは送らない', async () => {
    vi.mocked(api.products.get).mockRejectedValue(new Error('404'))
    renderProduct()
    await waitFor(() => expect(api.products.get).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, 30))
    expect(calls('view_item')).toHaveLength(0)
  })
})

describe('ShopProduct の add_to_cart', () => {
  it('カートに入れると、追加した数・value=単価×数量で 1 回送る', async () => {
    vi.mocked(api.products.get).mockResolvedValue(prod())
    renderProduct()
    await screen.findByRole('heading', { name: '鉢A' })
    fireEvent.click(screen.getByRole('button', { name: '数量を増やす' }))
    fireEvent.click(screen.getByRole('button', { name: /カートに入れる/ }))
    expect(calls('add_to_cart')).toHaveLength(1)
    expect(calls('add_to_cart')[0][2]).toEqual({
      currency: 'JPY', value: 6000,
      items: [{ item_id: P1, item_name: '鉢A', price: 3000, quantity: 2, item_brand: 'ei8htplants' }],
    })
  })

  it('在庫の上限までカートにあるときは、追加できないので送らない', async () => {
    // すでに在庫 3 個すべてがカートにある
    localStorage.setItem(CART_STORAGE_KEY, JSON.stringify([{ product: prod(), quantity: 3 }]))
    vi.mocked(api.products.get).mockResolvedValue(prod({ stock: 3 }))
    renderProduct()
    await screen.findByRole('heading', { name: '鉢A' })
    // 追加できない状態では「カートに入れる」ボタン自体が出ず、何も送られない
    expect(screen.queryByRole('button', { name: /カートに入れる/ })).toBeNull()
    expect(calls('add_to_cart')).toHaveLength(0)
  })

  it('在庫の残りが少なく一部しか入らないときは、実際に入った数だけ送る', async () => {
    // 在庫 3・カートに 2 個ある・数量 2 を選ぶと追加できるのは 1 個
    localStorage.setItem(CART_STORAGE_KEY, JSON.stringify([{ product: prod(), quantity: 2 }]))
    vi.mocked(api.products.get).mockResolvedValue(prod({ stock: 3 }))
    renderProduct()
    await screen.findByRole('heading', { name: '鉢A' })
    fireEvent.click(screen.getByRole('button', { name: '数量を増やす' }))
    fireEvent.click(screen.getByRole('button', { name: /カートに入れる/ }))
    const sent = calls('add_to_cart')
    expect(sent).toHaveLength(1)
    expect(sent[0][2].items[0].quantity).toBe(1)
    expect(sent[0][2].value).toBe(3000)
  })

  it('非公開のプレビューでは送らない', async () => {
    vi.mocked(api.products.get).mockResolvedValue(prod({ is_published: false }))
    renderProduct(P1, '?preview=1')
    await screen.findByRole('heading', { name: '鉢A' })
    const btn = screen.queryByRole('button', { name: /カートに入れる/ })
    if (btn) fireEvent.click(btn)
    expect(calls('add_to_cart')).toHaveLength(0)
  })

  it('「すぐに購入する」でも追加できた分を送り、購入画面へ移る', async () => {
    vi.mocked(api.products.get).mockResolvedValue(prod())
    renderProduct()
    await screen.findByRole('heading', { name: '鉢A' })
    fireEvent.click(screen.getByRole('button', { name: 'すぐに購入する' }))
    expect(calls('add_to_cart')).toHaveLength(1)
    expect(calls('add_to_cart')[0][2].items[0]).toMatchObject({ item_id: P1, quantity: 1 })
    expect(await screen.findByTestId('where')).toHaveTextContent('/official/checkout')
  })

  it('gtag が例外を投げても、カートへの追加は進む', async () => {
    gtag.mockImplementation(() => { throw new Error('gtag 失敗') })
    vi.mocked(api.products.get).mockResolvedValue(prod())
    renderProduct()
    await screen.findByRole('heading', { name: '鉢A' })
    fireEvent.click(screen.getByRole('button', { name: /カートに入れる/ }))
    expect(await screen.findByRole('button', { name: /カートに追加しました/ })).toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem(CART_STORAGE_KEY) ?? '[]')).toHaveLength(1)
  })
})

describe('お気に入り（ハート）の計測', () => {
  it('Shop: 一覧を表示しただけでは送らず、ハートを押すと add_to_wishlist、もう一度押すと remove_from_wishlist を送る', async () => {
    vi.mocked(api.products.list).mockResolvedValue([prod({ id: PA, name: '鉢A', price: 3000 })])
    renderShop()
    await screen.findByText('鉢A')
    await waitFor(() => expect(calls('view_item_list')).toHaveLength(1))
    // 1. 表示だけでは送られない
    expect(calls('add_to_wishlist')).toHaveLength(0)
    expect(calls('remove_from_wishlist')).toHaveLength(0)
    // 2. 付ける
    await userEvent.click(screen.getByRole('button', { name: '鉢A をお気に入りに追加' }))
    expect(calls('add_to_wishlist')).toHaveLength(1)
    expect(calls('add_to_wishlist')[0][2]).toEqual({
      currency: 'JPY', value: 3000, product_id: PA,
      items: [{ item_id: PA, item_name: '鉢A', price: 3000, quantity: 1, item_brand: 'ei8htplants' }],
    })
    expect(calls('remove_from_wishlist')).toHaveLength(0)
    // 3. 外す
    await userEvent.click(await screen.findByRole('button', { name: '鉢A をお気に入りから外す' }))
    expect(calls('remove_from_wishlist')).toHaveLength(1)
    expect(calls('remove_from_wishlist')[0][2].product_id).toBe(PA)
    expect(calls('add_to_wishlist')).toHaveLength(1)
  })

  it('Shop: すでにお気に入りに入っている商品は、表示だけでは送らず、押すと remove_from_wishlist を送る', async () => {
    localStorage.setItem('ei8ht_favorites', JSON.stringify([PA]))
    vi.mocked(api.products.list).mockResolvedValue([prod({ id: PA, name: '鉢A' })])
    renderShop()
    await screen.findByText('鉢A')
    expect(calls('add_to_wishlist')).toHaveLength(0)
    expect(calls('remove_from_wishlist')).toHaveLength(0)
    await userEvent.click(screen.getByRole('button', { name: '鉢A をお気に入りから外す' }))
    expect(calls('remove_from_wishlist')).toHaveLength(1)
    expect(calls('add_to_wishlist')).toHaveLength(0)
  })

  it('Shop: 別のタブでお気に入りが変わっても（storage イベント）、計測は送らない', async () => {
    vi.mocked(api.products.list).mockResolvedValue([prod({ id: PA, name: '鉢A' })])
    renderShop()
    await screen.findByText('鉢A')
    await act(async () => {
      localStorage.setItem('ei8ht_favorites', JSON.stringify([PA]))
      window.dispatchEvent(new StorageEvent('storage', { key: 'ei8ht_favorites' }))
    })
    expect(calls('add_to_wishlist')).toHaveLength(0)
    expect(calls('remove_from_wishlist')).toHaveLength(0)
  })

  it('Shop: gtag が例外を投げても、お気に入りの付け外しは保存される', async () => {
    vi.mocked(api.products.list).mockResolvedValue([prod({ id: PA, name: '鉢A' })])
    renderShop()
    await screen.findByText('鉢A')
    gtag.mockImplementation(() => { throw new Error('gtag 失敗') })
    await userEvent.click(screen.getByRole('button', { name: '鉢A をお気に入りに追加' }))
    expect(await screen.findByRole('button', { name: '鉢A をお気に入りから外す' })).toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem('ei8ht_favorites') ?? '[]')).toEqual([PA])
  })

  it('ShopProduct: 商品ページを表示しただけでは送らず、ハートを押すと add、もう一度押すと remove を送る', async () => {
    vi.mocked(api.products.get).mockResolvedValue(prod())
    renderProduct()
    await screen.findByRole('heading', { name: '鉢A' })
    await waitFor(() => expect(calls('view_item')).toHaveLength(1))
    expect(calls('add_to_wishlist')).toHaveLength(0)
    expect(calls('remove_from_wishlist')).toHaveLength(0)
    await userEvent.click(screen.getByRole('button', { name: '鉢A をお気に入りに追加' }))
    expect(calls('add_to_wishlist')).toHaveLength(1)
    expect(calls('add_to_wishlist')[0][2]).toEqual({
      currency: 'JPY', value: 3000, product_id: P1,
      items: [{ item_id: P1, item_name: '鉢A', price: 3000, quantity: 1, item_brand: 'ei8htplants' }],
    })
    await userEvent.click(await screen.findByRole('button', { name: '鉢A をお気に入りから外す' }))
    expect(calls('remove_from_wishlist')).toHaveLength(1)
    expect(calls('add_to_wishlist')).toHaveLength(1)
  })

  it('ShopProduct: すでにお気に入りの商品は、表示だけでは送らず、押すと remove を送る', async () => {
    localStorage.setItem('ei8ht_favorites', JSON.stringify([P1]))
    vi.mocked(api.products.get).mockResolvedValue(prod())
    renderProduct()
    await screen.findByRole('heading', { name: '鉢A' })
    expect(calls('add_to_wishlist')).toHaveLength(0)
    await userEvent.click(screen.getByRole('button', { name: '鉢A をお気に入りから外す' }))
    expect(calls('remove_from_wishlist')).toHaveLength(1)
    expect(calls('add_to_wishlist')).toHaveLength(0)
  })

  it('ShopProduct: 別タブで先にお気に入りに入れた直後（画面は未反映）に押すと、外したとして remove を送る', async () => {
    vi.mocked(api.products.get).mockResolvedValue(prod())
    renderProduct()
    await screen.findByRole('heading', { name: '鉢A' })
    // 別タブが保存した状態を、storage イベントを起こさずに作る（この画面はまだ「入っていない」表示のまま）
    localStorage.setItem('ei8ht_favorites', JSON.stringify([P1]))
    await userEvent.click(screen.getByRole('button', { name: '鉢A をお気に入りに追加' }))
    expect(JSON.parse(localStorage.getItem('ei8ht_favorites') ?? '[]')).toEqual([])
    expect(calls('remove_from_wishlist')).toHaveLength(1)
    expect(calls('add_to_wishlist')).toHaveLength(0)
  })

  it('ShopProduct: 非公開のプレビューでハートを押すと、お気に入りは保存されるが GA4 には送らない', async () => {
    vi.mocked(api.products.get).mockResolvedValue(prod({ is_published: false }))
    renderProduct(P1, '?preview=1')
    await screen.findByRole('heading', { name: '鉢A' })
    await userEvent.click(screen.getByRole('button', { name: '鉢A をお気に入りに追加' }))
    expect(JSON.parse(localStorage.getItem('ei8ht_favorites') ?? '[]')).toEqual([P1])
    expect(calls('add_to_wishlist')).toHaveLength(0)
  })
})
