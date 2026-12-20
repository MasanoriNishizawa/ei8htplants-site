// @vitest-environment-options {"url": "https://ei8htplants.com/official/checkout"}
/**
 * 購入画面の GA4 計測（pages/shop/Checkout.tsx）のテスト
 * - begin_checkout: 商品の取り直しが終わった後に 1 回（カートが空なら送らない）
 * - purchase: 注文成功で 1 回（value=小計＋送料・shipping=送料・個人情報や注文番号は入らない）。
 *   recover 経由・注文失敗では送らない
 * - gtag が例外を投げても、注文の完了処理（カートが空になり完了ページへ移る）が進む
 * Square の決済フォームは Checkout.test.tsx と同じ方法でモックする。api はモックで本番には接続しない
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import type { ComponentType } from 'react'
import { api, ApiError, type Product } from '../../../lib/api/api'
import { LangProvider } from '../../../lib/lang/lang'
import { CartProvider } from '../../../lib/cart/cart'
import { CART_STORAGE_KEY } from '../../../lib/cart/cartContext'
import { CHECKOUT_ID_STORAGE_KEY, makeSignature, resetCheckoutId } from '../../../lib/cart/checkout/checkoutId'
import { createFakeLockManager, installNavigatorLocks, removeNavigatorLocks } from '../../../lib/cart/checkout/__tests__/fakeLockManager'

vi.mock('../../../lib/api/api', async (importActual) => {
  const actual = await importActual<typeof import('../../../lib/api/api')>()
  return {
    ...actual,
    api: {
      products: { get: vi.fn() },
      shipping: { getFees: vi.fn(), getPrefectures: vi.fn() },
      orders: { create: vi.fn(), recover: vi.fn() },
      events: { list: vi.fn() },
    },
  }
})

/** カートに入れる商品（単価 3800・数量 2 で小計 7600） */
const PRODUCT: Product = {
  id: '11111111-1111-4111-8111-111111111111', name: '鉢 S', description: null, price: 3800, stock: 5, image_urls: [], tags: [],
  is_published: true, display_order: 1, category: null, brands: ['ei8htplants'], created_at: '2026-01-01T00:00:00Z', shipping_size: 60,
} as Product

/** 商品 ID（UUID の形） */
const P1 = '11111111-1111-4111-8111-111111111111'

/** 東京都のサイズ別送料（60 サイズは 800 円） */
const FEES_TOKYO: Record<string, number> = { '60': 800, '80': 1000, '100': 1500, '120': 1800, '140': 2200, '160': 2600, '180': 3200, '200': 4000 }

/** 偽の gtag */
const gtag = vi.fn()

/** stubEnv のあとに読み込む Checkout の部品 */
let Checkout: ComponentType

beforeAll(async () => {
  vi.stubEnv('VITE_SQUARE_APP_ID', 'sandbox-app-id')
  vi.stubEnv('VITE_SQUARE_LOCATION_ID', 'loc-id')
  Checkout = (await import('../Checkout')).default
  const card = {
    attach: vi.fn().mockResolvedValue(undefined),
    tokenize: vi.fn().mockResolvedValue({ status: 'OK', token: 'tok-1' }),
    destroy: vi.fn(),
  }
  ;(window as unknown as { Square: unknown }).Square = { payments: () => ({ card: () => Promise.resolve(card) }) }
})

afterAll(() => {
  removeNavigatorLocks()
  vi.unstubAllEnvs()
  delete (window as unknown as { Square?: unknown }).Square
})

beforeEach(() => {
  installNavigatorLocks(createFakeLockManager().manager)
  localStorage.clear()
  sessionStorage.clear()
  resetCheckoutId()
  localStorage.setItem('site-lang', 'ja')
  localStorage.setItem(CART_STORAGE_KEY, JSON.stringify([{ product: PRODUCT, quantity: 2 }]))
  gtag.mockReset()
  window.gtag = gtag
  vi.stubEnv('PROD', true)
  vi.mocked(api.products.get).mockReset().mockResolvedValue(PRODUCT)
  vi.mocked(api.shipping.getFees).mockReset().mockResolvedValue({ prefecture: '東京都', fees: FEES_TOKYO })
  vi.mocked(api.orders.create).mockReset()
  vi.mocked(api.orders.recover).mockReset()
  vi.mocked(api.events.list).mockReset().mockResolvedValue([])
})

afterEach(() => {
  delete window.gtag
})

/**
 * 完了ページの代わり
 * @returns 「注文完了」を出す要素
 */
function CompleteStub() {
  return <p>注文完了</p>
}

/**
 * 購入画面を開き、Square の読み込みを済ませる
 * @returns render の結果
 */
async function renderCheckout() {
  const result = render(
    <LangProvider><CartProvider>
      <MemoryRouter initialEntries={['/official/checkout']}>
        <Routes>
          <Route path="/official/checkout" element={<Checkout />} />
          <Route path="/official/order/complete" element={<CompleteStub />} />
        </Routes>
      </MemoryRouter>
    </CartProvider></LangProvider>,
  )
  const script = await waitFor(() => {
    const s = Array.from(document.head.querySelectorAll('script')).find((el) => el.src.includes('squarecdn'))
    if (!s) throw new Error('SDK の script がまだ無い')
    return s
  })
  await act(async () => { await (script.onload as () => Promise<void>)() })
  return result
}

/**
 * 必須項目を入れて注文を送る
 * @returns なし
 */
async function fillAndSubmit(delivery: 'standard' | 'combined' = 'standard') {
  const { container } = await renderCheckout()
  if (delivery === 'combined') fireEvent.click(screen.getByRole('radio', { name: 'まとめて発送（着払い）' }))
  /**
   * 項目 ID の末尾から入力欄を取る
   * @param suffix - 末尾
   * @returns 入力欄
   */
  const field = (suffix: string) => container.querySelector(`[id$="-${suffix}"]`)!
  fireEvent.change(field('name'), { target: { value: '山田 花子' } })
  fireEvent.change(field('email'), { target: { value: 'hanako@example.com' } })
  fireEvent.change(field('postal'), { target: { value: '150-0001' } })
  fireEvent.change(field('prefecture'), { target: { value: '東京都' } })
  fireEvent.change(field('city'), { target: { value: '渋谷区' } })
  fireEvent.change(field('address1'), { target: { value: '神宮前1-1-1' } })
  if (delivery === 'standard') await waitFor(() => expect(api.shipping.getFees).toHaveBeenCalledWith('東京都'))
  await act(async () => {})
  fireEvent.submit(container.querySelector('form')!)
}

/**
 * gtag に送られた、指定のイベントの呼び出しだけを返す
 * @param name - イベント名
 * @returns 呼び出しの配列
 */
function calls(name: string) {
  return gtag.mock.calls.filter((c) => c[0] === 'event' && c[1] === name)
}

describe('Checkout の begin_checkout', () => {
  it('商品の取り直しが終わった後に 1 回だけ送る（value は最新価格の小計）', async () => {
    vi.mocked(api.products.get).mockResolvedValue({ ...PRODUCT, price: 4000 } as Product)
    const { container } = await renderCheckout()
    await waitFor(() => expect(calls('begin_checkout')).toHaveLength(1))
    expect(calls('begin_checkout')[0][2]).toEqual({
      currency: 'JPY', value: 8000,
      items: [{ item_id: P1, item_name: '鉢 S', price: 4000, quantity: 2, item_brand: 'ei8htplants' }],
    })
    // 都道府県を選んで送料が決まっても、入力しても、送り直さない
    fireEvent.change(container.querySelector('[id$="-prefecture"]')!, { target: { value: '東京都' } })
    await waitFor(() => expect(api.shipping.getFees).toHaveBeenCalled())
    await act(async () => {})
    expect(calls('begin_checkout')).toHaveLength(1)
  })

  it('商品の取り直しに失敗したときは送らず、あとで取り直しに成功したときに 1 回だけ送る', async () => {
    // 1. 最初の取り直しは失敗
    vi.mocked(api.products.get).mockReset().mockRejectedValueOnce(new Error('network')).mockResolvedValue(PRODUCT)
    vi.mocked(api.orders.create).mockRejectedValue(new ApiError(409, '409', { code: 'price_changed', message: '商品の価格が変わりました', subtotal: 7600, shipping_fee: 1600 }))
    await fillAndSubmit()
    await waitFor(() => expect(api.orders.create).toHaveBeenCalledTimes(1))
    // 2. 取り直しに成功したら、そこで 1 回だけ送る（失敗した最初の取り直しでは送っていない）
    await waitFor(() => expect(calls('begin_checkout')).toHaveLength(1))
    expect(calls('begin_checkout')[0][2].value).toBe(7600)
    expect(vi.mocked(api.products.get).mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('商品の取り直しに失敗したままなら、begin_checkout は送らない', async () => {
    vi.mocked(api.products.get).mockReset().mockRejectedValue(new Error('network'))
    await renderCheckout()
    await act(async () => { await new Promise((r) => setTimeout(r, 50)) })
    expect(api.products.get).toHaveBeenCalled()
    expect(calls('begin_checkout')).toHaveLength(0)
  })

  it('カートが空なら送らない', async () => {
    localStorage.setItem(CART_STORAGE_KEY, '[]')
    render(
      <LangProvider><CartProvider>
        <MemoryRouter initialEntries={['/official/checkout']}>
          <Routes><Route path="/official/checkout" element={<Checkout />} /></Routes>
        </MemoryRouter>
      </CartProvider></LangProvider>,
    )
    await act(async () => { await new Promise((r) => setTimeout(r, 30)) })
    expect(calls('begin_checkout')).toHaveLength(0)
  })
})

describe('Checkout の purchase', () => {
  it('注文に成功すると 1 回送る（value=小計のみ・shipping=送料・個人情報や注文番号は入らない）', async () => {
    vi.mocked(api.orders.create).mockResolvedValue({ order_id: 'o-secret-1' } as never)
    await fillAndSubmit()
    expect(await screen.findByText('注文完了')).toBeInTheDocument()
    expect(calls('purchase')).toHaveLength(1)
    expect(calls('purchase')[0][2]).toEqual({
      // value は商品の小計 7600 だけ（送料を含めない）。60 サイズ 2 個の送料は 800 円×2=1600 円で shipping に入る
      currency: 'JPY', value: 7600, shipping: 1600,
      items: [{ item_id: P1, item_name: '鉢 S', price: 3800, quantity: 2, item_brand: 'ei8htplants' }],
    })
    expect(JSON.stringify(gtag.mock.calls)).not.toMatch(/o-secret-1|山田|hanako|渋谷|神宮前|150-0001/)
    // 送った印が sessionStorage に残る（注文番号は入らない）
    expect(sessionStorage.getItem('ei8ht_ga_purchase_sent')).toBeTruthy()
    expect(sessionStorage.getItem('ei8ht_ga_purchase_sent')).not.toContain('o-secret-1')
  })

  it('注文に失敗したときは送らない', async () => {
    vi.mocked(api.orders.create).mockRejectedValue(new ApiError(402, '402', 'お支払いに失敗しました'))
    await fillAndSubmit()
    await waitFor(() => expect(api.orders.create).toHaveBeenCalled())
    await act(async () => { await new Promise((r) => setTimeout(r, 30)) })
    expect(calls('purchase')).toHaveLength(0)
    expect(screen.queryByText('注文完了')).toBeNull()
  })

  it('gtag が例外を投げても、カートが空になり完了ページへ移る', async () => {
    gtag.mockImplementation((_: string, name: string) => { if (name === 'purchase') throw new Error('gtag 失敗') })
    vi.mocked(api.orders.create).mockResolvedValue({ order_id: 'o-1' } as never)
    await fillAndSubmit()
    expect(await screen.findByText('注文完了')).toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem(CART_STORAGE_KEY) ?? '[]')).toEqual([])
    expect(localStorage.getItem(CHECKOUT_ID_STORAGE_KEY)).toBeNull()
  })

  it('sessionStorage が使えなくても、注文の完了処理は進む（purchase は送らない）', async () => {
    vi.mocked(api.orders.create).mockResolvedValue({ order_id: 'o-1' } as never)
    // 計測の印の読み取りだけ失敗させる（localStorage のカート・購入 ID は通す）
    const orig = Storage.prototype.getItem
    const spy2 = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key: string) {
      if (key === 'ei8ht_ga_purchase_sent') throw new Error('denied')
      return orig.call(this, key)
    })
    try {
      await fillAndSubmit()
      expect(await screen.findByText('注文完了')).toBeInTheDocument()
      expect(calls('purchase')).toHaveLength(0)
      expect(JSON.parse(localStorage.getItem(CART_STORAGE_KEY) ?? '[]')).toEqual([])
    } finally {
      spy2.mockRestore()
    }
  })
})

describe('Checkout の purchase（商品の取り直しに失敗したまま）', () => {
  it('取り直しに失敗したまま注文が成功すると、purchase の items に item_name を付けず、ほかの項目は送る', async () => {
    vi.mocked(api.products.get).mockReset().mockRejectedValue(new Error('network'))
    vi.mocked(api.orders.create).mockResolvedValue({ order_id: 'o-1' } as never)
    // 取り直しに失敗していると通常発送は送料を確定できないので、送料を使わない「まとめて発送（着払い）」で注文する
    await fillAndSubmit('combined')
    expect(await screen.findByText('注文完了')).toBeInTheDocument()
    expect(calls('purchase')).toHaveLength(1)
    const item = calls('purchase')[0][2].items[0]
    expect(item).not.toHaveProperty('item_name')
    expect(item).toEqual({ item_id: P1, price: 3800, quantity: 2, item_brand: 'ei8htplants' })
  })
})

describe('Checkout の recover 経由', () => {
  it('前回の注文の確認（recover）で完了した場合は purchase を送らない', async () => {
    const savedId = '22222222-2222-4222-8222-222222222222'
    localStorage.setItem(CHECKOUT_ID_STORAGE_KEY, JSON.stringify({ signature: makeSignature([{ product_id: P1, quantity: 2 }], '東京都'), id: savedId }))
    vi.mocked(api.shipping.getFees).mockRejectedValue(new ApiError(503, '503', '送料を確認できませんでした。'))
    vi.mocked(api.orders.recover).mockResolvedValue({ order_id: 'o-recovered' })
    const { container } = await renderCheckout()
    fireEvent.change(container.querySelector('[id$="-prefecture"]')!, { target: { value: '東京都' } })
    // 全体実行のように負荷が高いときでも待てるよう、待ち時間を長くする
    fireEvent.click(await screen.findByRole('button', { name: '前回の注文の状況を確認する' }, { timeout: 5000 }))
    expect(await screen.findByText('注文完了', undefined, { timeout: 5000 })).toBeInTheDocument()
    expect(api.orders.recover).toHaveBeenCalledWith(savedId)
    expect(calls('purchase')).toHaveLength(0)
  })
})
