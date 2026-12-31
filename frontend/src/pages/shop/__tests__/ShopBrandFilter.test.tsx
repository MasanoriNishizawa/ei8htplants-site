// @vitest-environment-options {"url": "https://ei8htplants.com/official/shop"}
/**
 * 公式ショップのブランドのチェックボックス（pages/shop/Shop.tsx）のテスト
 * - 複数選択は OR・全部オフは全商品・URL の ?brand=（知らない値は無視・他のクエリを残す・履歴を積まない）
 * - 在庫あり・カテゴリーとの AND・0 件の案内と「選択を解除」・見出し・ジャーナルの位置
 * - ブランド別ショップにはチェックが出ない
 * - 商品ページから戻ったときの選択の復元・sessionStorage が壊れていても落ちない
 * - GA4 の view_item_list の item_brand
 * api はモックで、本番には接続しない
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route, useLocation, useNavigate } from 'react-router-dom'
import Shop from '../Shop'
import ShopProduct from '../ShopProduct'
import Cart from '../Cart'
import { ShopScopeRoute, HUE_SHOP_SCOPE } from '../../../lib/shop/shopScope'
import { SHOP_LIST_QUERY_KEY } from '../../../lib/shop/shopListQuery'
import { LangProvider } from '../../../lib/lang/lang'
import { CartProvider } from '../../../lib/cart/cart'
import { api, type Product, type Article } from '../../../lib/api/api'

vi.mock('../../../lib/api/api', async (importActual) => {
  const actual = await importActual<typeof import('../../../lib/api/api')>()
  return {
    ...actual,
    api: {
      articles: { list: vi.fn() },
      products: { list: vi.fn(), get: vi.fn(), subscribeRestock: vi.fn() },
    },
  }
})

/** 偽の gtag */
const gtag = vi.fn()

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

/** 商品: E は ei8ht plants だけ・H は Habitat Oides だけ・U は HUE だけ・EU は ei8ht plants と HUE・NB はブランド無し（古いデータ） */
const PRODUCTS: Product[] = [
  prod({ id: 'e', name: '鉢E', brands: ['ei8htplants'], category: 'アガベ' }),
  prod({ id: 'h', name: '鉢H', brands: ['habitat-oides'], category: '鉢', stock: 0 }),
  prod({ id: 'u', name: '鉢U', brands: ['hue'], category: '鉢' }),
  prod({ id: 'eu', name: '鉢EU', brands: ['ei8htplants', 'hue'], category: 'アガベ' }),
  prod({ id: 'nb', name: '鉢NB', brands: [], category: 'サボテン' }),
]

/** 現在の URL のクエリ文字列を出す要素 */
function Search() {
  return <div data-testid="search">{useLocation().search}</div>
}

/** 履歴を 1 つ戻るボタン（ブランドの切り替えが履歴を積んでいないかの確認用） */
function Back() {
  const navigate = useNavigate()
  return <button onClick={() => navigate(-1)}>戻る</button>
}

/**
 * Shop を描画する
 * @param entries - 履歴の初期値（最後が今の URL）
 * @returns render の結果
 */
function renderShop(entries: string[] = ['/official/shop']) {
  return render(
    <LangProvider><CartProvider>
      <MemoryRouter initialEntries={entries} initialIndex={entries.length - 1}>
        <Back />
        <Routes>
          <Route path="/other" element={<div>別のページ</div>} />
          <Route path="/official/shop" element={<><Shop /><Search /></>} />
          <Route path="/official/shop/:id" element={<ShopProduct />} />
          <Route path="/official/cart" element={<Cart />} />
        </Routes>
      </MemoryRouter>
    </CartProvider></LangProvider>,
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

/** 今の URL のクエリ文字列 */
const search = () => screen.getByTestId('search').textContent

/** ブランドのチェックボックス（表示名で取る） */
const box = (name: string) => screen.getByRole('checkbox', { name })

/** カテゴリーのタブの名前の一覧 */
const tabNames = () => screen.queryAllByRole('button')
  .map((b) => b.textContent ?? '')
  .filter((t) => ['すべて', 'アガベ', '鉢', 'サボテン'].includes(t))

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  localStorage.setItem('site-lang', 'ja')
  vi.mocked(api.products.list).mockResolvedValue(PRODUCTS)
  vi.mocked(api.articles.list).mockResolvedValue([])
})

describe('ブランドのチェックボックス（公式ショップ）', () => {
  it('ブランドの 3 つのチェックボックスが出て、初期は全部オフで全商品が出る（解除ボタンは出ない）', async () => {
    renderShop()
    await screen.findByText('鉢E')
    for (const n of ['ei8ht plants', 'Habitat Oides', 'HUE']) expect(box(n)).not.toBeChecked()
    expect(shownIds()).toEqual(['e', 'h', 'u', 'eu', 'nb'])
    expect(screen.queryByRole('button', { name: '選択を解除' })).toBeNull()
    expect(search()).toBe('')
  })

  it('1 つ選ぶとそのブランドの商品だけになり、URL に ?brand= が付く', async () => {
    const user = userEvent.setup()
    renderShop()
    await screen.findByText('鉢E')
    await user.click(box('HUE'))
    expect(shownIds()).toEqual(['u', 'eu'])
    expect(box('HUE')).toBeChecked()
    expect(search()).toBe('?brand=hue')
  })

  it('複数選ぶと、どれか 1 つに入っていれば出る（OR）。URL は選んだ順でなく決まった順', async () => {
    const user = userEvent.setup()
    renderShop()
    await screen.findByText('鉢E')
    await user.click(box('HUE'))
    await user.click(box('Habitat Oides'))
    expect(shownIds()).toEqual(['h', 'u', 'eu'])
    expect(search()).toBe('?brand=habitat-oides&brand=hue')
  })

  it('チェックを全部外すと全商品に戻り、?brand= が消える', async () => {
    const user = userEvent.setup()
    renderShop()
    await screen.findByText('鉢E')
    await user.click(box('HUE'))
    await user.click(box('HUE'))
    expect(shownIds()).toEqual(['e', 'h', 'u', 'eu', 'nb'])
    expect(search()).toBe('')
  })

  it('URL の ?brand= から選択を読み、知らない値は無視し、同じ値の繰り返しは 1 つにする', async () => {
    renderShop(['/official/shop?brand=foo&brand=hue&brand=hue'])
    await screen.findByText('鉢U')
    expect(box('HUE')).toBeChecked()
    expect(box('ei8ht plants')).not.toBeChecked()
    expect(shownIds()).toEqual(['u', 'eu'])
  })

  it('知らない値だけなら全商品（絞り込みなし）', async () => {
    renderShop(['/official/shop?brand=foo'])
    await screen.findByText('鉢E')
    expect(shownIds()).toHaveLength(5)
    expect(screen.queryByRole('button', { name: '選択を解除' })).toBeNull()
  })

  it('ブランドを変えても、ほかのクエリ（sort・instock・utm_）を残す', async () => {
    const user = userEvent.setup()
    renderShop(['/official/shop?sort=newest&utm_source=ig'])
    await screen.findByText('鉢E')
    await user.click(box('ei8ht plants'))
    const q = new URLSearchParams(search() ?? '')
    expect(q.get('sort')).toBe('newest')
    expect(q.get('utm_source')).toBe('ig')
    expect(q.getAll('brand')).toEqual(['ei8htplants'])
  })

  it('ブランドを切り替えても履歴を積まない（戻るで商品一覧の前のページに戻る）', async () => {
    const user = userEvent.setup()
    renderShop(['/other', '/official/shop'])
    await screen.findByText('鉢E')
    await user.click(box('HUE'))
    await user.click(box('ei8ht plants'))
    await user.click(screen.getByRole('button', { name: '戻る' }))
    expect(await screen.findByText('別のページ')).toBeInTheDocument()
  })

  it('在庫ありのみと AND になる（HUE と在庫ありだけを選んだ状態）', async () => {
    const user = userEvent.setup()
    renderShop()
    await screen.findByText('鉢E')
    await user.click(box('Habitat Oides'))
    expect(shownIds()).toEqual(['h'])
    await user.click(screen.getByRole('checkbox', { name: '在庫ありのみ表示' }))
    // 鉢H は売り切れなので 0 件
    expect(shownIds()).toEqual([])
    expect(screen.getByText('条件に合う商品はありません。')).toBeInTheDocument()
  })

  it('「選択を解除」はブランドだけ外し、在庫ありの指定は残す', async () => {
    const user = userEvent.setup()
    renderShop(['/official/shop?brand=hue&instock=1'])
    await screen.findByText('鉢U')
    await user.click(screen.getByRole('button', { name: '選択を解除' }))
    expect(search()).toBe('?instock=1')
    expect(screen.getByRole('checkbox', { name: '在庫ありのみ表示' })).toBeChecked()
    expect(shownIds()).toEqual(['e', 'u', 'eu', 'nb'])
  })

  it('商品が 0 件のとき案内を出し、「選択を解除」が 2 か所に出て、押すと全商品に戻る', async () => {
    const user = userEvent.setup()
    vi.mocked(api.products.list).mockResolvedValue([PRODUCTS[0]])
    renderShop(['/official/shop?brand=hue'])
    expect(await screen.findByText('条件に合う商品はありません。')).toBeInTheDocument()
    const clears = screen.getAllByRole('button', { name: '選択を解除' })
    expect(clears).toHaveLength(2)
    await user.click(clears[1])
    expect(await screen.findByText('鉢E')).toBeInTheDocument()
    expect(search()).toBe('')
  })

  it('商品がもともと 0 件のときは、ブランドを選んでいても「選択を解除」を案内の側には出さない', async () => {
    vi.mocked(api.products.list).mockResolvedValue([])
    renderShop(['/official/shop?brand=hue'])
    expect(await screen.findByText('現在販売中の商品はありません。')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: '選択を解除' })).toHaveLength(1)
  })
})

describe('カテゴリーのタブとの連動', () => {
  it('カテゴリーのタブは、選んだブランドの商品にあるものだけ出る', async () => {
    const user = userEvent.setup()
    renderShop()
    await screen.findByText('鉢E')
    expect(tabNames()).toEqual(['すべて', 'アガベ', 'サボテン', '鉢'])
    await user.click(box('Habitat Oides'))
    expect(tabNames()).toEqual(['すべて', '鉢'])
  })

  it('選んでいたカテゴリーが選んだブランドに無くなったら「すべて」に戻る', async () => {
    const user = userEvent.setup()
    renderShop()
    await screen.findByText('鉢E')
    await user.click(screen.getByRole('button', { name: 'アガベ' }))
    expect(shownIds()).toEqual(['e', 'eu'])
    await user.click(box('Habitat Oides'))
    // アガベは Habitat Oides に無いので「すべて」に戻り、そのブランドの商品が出る
    expect(shownIds()).toEqual(['h'])
    expect(tabNames()).toEqual(['すべて', '鉢'])
  })

  it('カテゴリーを選んだうえでブランドを選ぶと AND になる', async () => {
    const user = userEvent.setup()
    renderShop()
    await screen.findByText('鉢E')
    await user.click(screen.getByRole('button', { name: '鉢' }))
    await user.click(box('HUE'))
    expect(shownIds()).toEqual(['u'])
  })
})

describe('見出し・ジャーナル・ブランド別ショップ', () => {
  it('公式ショップの見出しは「商品一覧」で、ジャーナル記事は商品一覧の下に出る', async () => {
    const article: Article = {
      id: 'a1', title: '記事タイトル', content: null, image_urls: [], tags: [], product_ids: [], is_published: true,
      display_order: 1, published_at: null, created_at: '2026-01-01T00:00:00Z',
    }
    vi.mocked(api.articles.list).mockResolvedValue([article])
    renderShop()
    const productsHeading = await screen.findByRole('heading', { name: '商品一覧' })
    const journalHeading = await screen.findByRole('heading', { name: 'ジャーナル' })
    // compareDocumentPosition: 4 は「後ろにある」
    expect(productsHeading.compareDocumentPosition(journalHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'すべての商品' })).toBeNull()
  })

  it('ブランド別ショップにはチェックが出ず、見出しは「すべての商品」。?brand= は見ない', async () => {
    vi.mocked(api.products.list).mockResolvedValue([PRODUCTS[2]])
    render(
      <LangProvider><CartProvider>
        <MemoryRouter initialEntries={['/hue/shop?brand=ei8htplants']}>
          <Routes>
            <Route element={<ShopScopeRoute scope={HUE_SHOP_SCOPE} />}><Route path="/hue/shop" element={<Shop />} /></Route>
          </Routes>
        </MemoryRouter>
      </CartProvider></LangProvider>,
    )
    await screen.findByText('鉢U')
    expect(screen.queryByRole('checkbox', { name: 'HUE' })).toBeNull()
    expect(screen.queryByRole('checkbox', { name: 'ei8ht plants' })).toBeNull()
    expect(screen.getByRole('heading', { name: 'すべての商品' })).toBeInTheDocument()
    expect(sessionStorage.getItem(SHOP_LIST_QUERY_KEY)).toBeNull()
  })
})

describe('選択の復元（商品ページから戻る）', () => {
  it('一覧の条件を保存し、商品ページの「Shop」リンクから戻ると同じ条件の一覧になる', async () => {
    const user = userEvent.setup()
    vi.mocked(api.products.get).mockResolvedValue(PRODUCTS[2])
    renderShop()
    await screen.findByText('鉢E')
    await user.click(box('HUE'))
    await user.click(screen.getByRole('checkbox', { name: '在庫ありのみ表示' }))
    expect(sessionStorage.getItem(SHOP_LIST_QUERY_KEY)).toBe('?brand=hue&instock=1')
    // 商品ページへ（名前のリンクを押す）
    await user.click(screen.getAllByRole('link').find((a) => a.getAttribute('href') === '/official/shop/u')!)
    const back = await screen.findAllByRole('link', { name: /Shop/ })
    const target = back.find((a) => a.getAttribute('href')?.startsWith('/official/shop?'))
    expect(target?.getAttribute('href')).toBe('/official/shop?brand=hue&instock=1')
    await user.click(target!)
    await waitFor(() => expect(search()).toBe('?brand=hue&instock=1'))
    expect(box('HUE')).toBeChecked()
  })

  it('商品ページに、その商品のブランド名が「・」でつながって出る', async () => {
    vi.mocked(api.products.get).mockResolvedValue(PRODUCTS[3])
    renderShop(['/official/shop/eu'])
    expect(await screen.findByText('ei8ht plants・HUE')).toBeInTheDocument()
  })

  it('ブランドが空の商品では、ブランド名の代わりに店名を出す', async () => {
    vi.mocked(api.products.get).mockResolvedValue(PRODUCTS[4])
    renderShop(['/official/shop/nb'])
    expect(await screen.findByRole('heading', { name: '鉢NB' })).toBeInTheDocument()
    expect(screen.getAllByText('ei8ht plants').length).toBeGreaterThan(0)
  })

  it('カートからの「ショップへ戻る」も、保存した条件の一覧に戻る', async () => {
    sessionStorage.setItem(SHOP_LIST_QUERY_KEY, '?brand=habitat-oides')
    renderShop(['/official/cart'])
    const link = await screen.findByRole('link', { name: 'ショップへ戻る' })
    expect(link.getAttribute('href')).toBe('/official/shop?brand=habitat-oides')
  })

  it('sessionStorage に書き込めない環境でも、一覧は落ちずに絞り込める', async () => {
    const user = userEvent.setup()
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied') })
    try {
      renderShop()
      await screen.findByText('鉢E')
      await user.click(box('HUE'))
      expect(shownIds()).toEqual(['u', 'eu'])
    } finally {
      spy.mockRestore()
    }
  })

  it('sessionStorage に壊れた値が入っていても、商品ページの戻り先は落ちずに作られる', async () => {
    sessionStorage.setItem(SHOP_LIST_QUERY_KEY, '%%%&=&brand=zzz')
    vi.mocked(api.products.get).mockResolvedValue(PRODUCTS[0])
    renderShop(['/official/shop/e'])
    const links = await screen.findAllByRole('link', { name: /Shop/ })
    expect(links.length).toBeGreaterThan(0)
  })
})

describe('GA4 の view_item_list の item_brand', () => {
  /** GA4 に送れるよう、商品 ID を UUID の形にした商品（鉢U・鉢EU・鉢E） */
  const UID = '33333333-3333-4333-8333-333333333333'
  const EUID = '44444444-4444-4444-8444-444444444444'
  const EID = '55555555-5555-4555-8555-555555555555'
  const GA_PRODUCTS: Product[] = [
    prod({ id: EID, name: '鉢E', brands: ['ei8htplants'] }),
    prod({ id: UID, name: '鉢U', brands: ['hue'] }),
    prod({ id: EUID, name: '鉢EU', brands: ['ei8htplants', 'hue'] }),
  ]

  /** gtag に送られた view_item_list の呼び出し */
  const listCalls = () => gtag.mock.calls.filter((c) => c[0] === 'event' && c[1] === 'view_item_list')

  beforeEach(() => {
    gtag.mockReset()
    window.gtag = gtag
    vi.mocked(api.products.list).mockResolvedValue(GA_PRODUCTS)
    vi.stubEnv('PROD', true)
  })
  afterEach(() => { delete window.gtag })
  afterAll(() => { vi.unstubAllEnvs() })

  it('ブランドを 1 つだけ選んでいるとき、商品の item_brand はそのブランドになる', async () => {
    renderShop(['/official/shop?brand=hue'])
    await screen.findByText('鉢U')
    await waitFor(() => expect(listCalls()).toHaveLength(1))
    const items: { item_id: string; item_brand: string }[] = listCalls()[0][2].items
    expect(items.map((i) => i.item_id)).toEqual([UID, EUID])
    // 鉢EU は ei8ht plants と HUE の両方だが、HUE だけ選んでいるので HUE
    expect(items.map((i) => i.item_brand)).toEqual(['hue', 'hue'])
  })

  it('選んでいない・2 つ以上選んでいるときは、商品の 1 つ目のブランドになる', async () => {
    renderShop(['/official/shop?brand=hue&brand=ei8htplants'])
    await screen.findByText('鉢EU')
    await waitFor(() => expect(listCalls()).toHaveLength(1))
    const items: { item_id: string; item_brand: string }[] = listCalls()[0][2].items
    expect(items.find((i) => i.item_id === EUID)?.item_brand).toBe('ei8htplants')
    expect(items.find((i) => i.item_id === UID)?.item_brand).toBe('hue')
  })

  it('チェックを変えても view_item_list は送り直さない', async () => {
    const user = userEvent.setup()
    renderShop()
    await screen.findByText('鉢E')
    await waitFor(() => expect(listCalls()).toHaveLength(1))
    await user.click(box('HUE'))
    await user.click(box('Habitat Oides'))
    expect(shownIds()).toEqual([UID, EUID])
    expect(listCalls()).toHaveLength(1)
  })
})
