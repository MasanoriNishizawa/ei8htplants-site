// @vitest-environment-options {"url": "https://ei8htplants.com/official/shop"}
/**
 * lib/analytics.ts のショップ計測（trackEcommerce・trackPurchaseOnce・createPurchaseMark）のテスト
 * 1. jsdom の URL を本番ドメインにし（先頭の @vitest-environment-options）、vi.stubEnv('PROD', true) で本番ビルド扱いにする
 * 2. window.gtag を偽物にして、送る・送らない条件と、送る中身（項目・値の検査）を確かめる
 * 外部には送信しない
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'
import { ADMIN_SESSION_STORAGE_KEY } from '../member/memberConfig'
import { GA_MEASUREMENT_ID, createPurchaseMark, trackEcommerce, trackPurchaseOnce, type EcommerceItemInput } from '../analytics'

/** 送信内容を記録する偽の gtag */
const gtag = vi.fn()

/**
 * 管理者がログイン中のとき localStorage に入っているキー。
 * 管理用のキーが決まる環境（.env に VITE_SUPABASE_URL がある）ではそのキー、決まらない環境では既定の形のキーを使う
 * （管理者の判定は管理用のキーに完全一致するものだけを見るため、環境によって変わる）
 */
const ADMIN_KEY = ADMIN_SESSION_STORAGE_KEY ?? 'sb-abc-auth-token'

/** 正常な商品の ID（UUID の形） */
const ITEM_ID = '11111111-1111-4111-8111-111111111111'

/**
 * 番号から UUID の形の ID を作る
 * @param n - 番号
 * @returns UUID の形の文字列
 */
function uuidOf(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
}

/** 正常な商品 1 行 */
const ITEM: EcommerceItemInput = { id: '11111111-1111-4111-8111-111111111111', name: '鉢 S', price: 3800, quantity: 2, brand: 'ei8htplants' }

beforeEach(() => {
  gtag.mockReset()
  window.gtag = gtag
  vi.stubEnv('PROD', true)
  window.history.pushState({}, '', '/official/shop')
  localStorage.clear()
  sessionStorage.clear()
  delete (window as unknown as Record<string, unknown>)[`ga-disable-${GA_MEASUREMENT_ID}`]
})

afterEach(() => {
  delete window.gtag
  vi.restoreAllMocks()
})

afterAll(() => {
  vi.unstubAllEnvs()
})

describe('trackEcommerce の送る・送らない条件', () => {
  it('本番ビルド・本番ドメイン・タグありなら、currency・value・items だけを送る', () => {
    trackEcommerce('view_item', { items: [ITEM], value: 3800 })
    expect(gtag).toHaveBeenCalledTimes(1)
    expect(gtag).toHaveBeenCalledWith('event', 'view_item', {
      currency: 'JPY',
      value: 3800,
      items: [{ item_id: ITEM_ID, item_name: '鉢 S', price: 3800, quantity: 2, item_brand: 'ei8htplants' }],
    })
  })

  it('本番ビルドでなければ送らない', () => {
    vi.stubEnv('PROD', false)
    trackEcommerce('view_item', { items: [ITEM], value: 3800 })
    expect(gtag).not.toHaveBeenCalled()
  })

  it('window.gtag が無ければ何もしない（例外も出ない）', () => {
    delete window.gtag
    expect(() => trackEcommerce('view_item', { items: [ITEM] })).not.toThrow()
  })

  it('管理画面のパスでは送らない', () => {
    window.history.pushState({}, '', '/admin/orders')
    trackEcommerce('view_item', { items: [ITEM] })
    expect(gtag).not.toHaveBeenCalled()
  })

  it('ga-disable の印が立っていれば送らない', () => {
    ;(window as unknown as Record<string, unknown>)[`ga-disable-${GA_MEASUREMENT_ID}`] = true
    trackEcommerce('view_item', { items: [ITEM] })
    expect(gtag).not.toHaveBeenCalled()
  })

  it('管理者としてログイン中（Supabase のログイン情報がある）なら送らない', () => {
    localStorage.setItem(ADMIN_KEY, '{"access_token":"x"}')
    trackEcommerce('view_item', { items: [ITEM] })
    expect(gtag).not.toHaveBeenCalled()
  })
})

describe('trackEcommerce の送る項目', () => {
  it('purchase 以外では shipping を送らない', () => {
    trackEcommerce('begin_checkout', { items: [ITEM], value: 7600, shipping: 800 })
    expect(gtag.mock.calls[0][2]).not.toHaveProperty('shipping')
  })

  it('purchase では shipping を送り、省くと 0 になる', () => {
    trackEcommerce('purchase', { items: [ITEM], value: 8400, shipping: 800 })
    expect(gtag.mock.calls[0][2]).toMatchObject({ value: 8400, shipping: 800 })
    trackEcommerce('purchase', { items: [ITEM], value: 7600 })
    expect(gtag.mock.calls[1][2]).toMatchObject({ shipping: 0 })
  })

  it('value を省くと value を送らない', () => {
    trackEcommerce('view_item_list', { items: [ITEM] })
    expect(gtag.mock.calls[0][2]).not.toHaveProperty('value')
  })

  it('ブランドが無ければ item_brand を付けない', () => {
    trackEcommerce('view_item', { items: [{ ...ITEM, brand: undefined }] })
    expect(gtag.mock.calls[0][2].items[0]).not.toHaveProperty('item_brand')
  })

  it('個人情報らしい値を渡しても、決めた項目以外はイベントにも items にも入らない', () => {
    const dirty = {
      items: [{ ...ITEM, customer_email: 'a@example.com', address: '東京都', note: 'メモ' }],
      value: 100,
      shipping: 0,
      customer_name: '山田 花子',
      orderId: 'o-secret',
    } as never
    trackEcommerce('purchase', dirty)
    const params = gtag.mock.calls[0][2]
    expect(Object.keys(params).sort()).toEqual(['currency', 'items', 'shipping', 'value'])
    expect(Object.keys(params.items[0]).sort()).toEqual(['item_brand', 'item_id', 'item_name', 'price', 'quantity'])
    expect(JSON.stringify(gtag.mock.calls)).not.toMatch(/example\.com|山田|o-secret|メモ/)
  })
})

describe('trackEcommerce の値の検査', () => {
  it('小数の金額は整数に丸める', () => {
    trackEcommerce('view_item', { items: [{ ...ITEM, price: 100.6 }], value: 100.4 })
    expect(gtag.mock.calls[0][2].value).toBe(100)
    expect(gtag.mock.calls[0][2].items[0].price).toBe(101)
  })

  it('0 円は送れる・上限（1 億円）ちょうどは送れる・超えると送らない', () => {
    trackEcommerce('view_item', { items: [{ ...ITEM, price: 0 }], value: 0 })
    expect(gtag.mock.calls[0][2].value).toBe(0)
    trackEcommerce('view_item', { items: [ITEM], value: 100_000_000 })
    expect(gtag).toHaveBeenCalledTimes(2)
    trackEcommerce('view_item', { items: [ITEM], value: 100_000_001 })
    expect(gtag).toHaveBeenCalledTimes(2)
  })

  it.each([NaN, Infinity, -1, '100' as unknown as number])('value が壊れた値（%s）ならイベントごと送らない', (v) => {
    trackEcommerce('view_item', { items: [ITEM], value: v })
    expect(gtag).not.toHaveBeenCalled()
  })

  it('purchase の shipping が壊れていればイベントごと送らない', () => {
    trackEcommerce('purchase', { items: [ITEM], value: 100, shipping: -5 })
    trackEcommerce('purchase', { items: [ITEM], value: 100, shipping: NaN })
    expect(gtag).not.toHaveBeenCalled()
  })

  it('単価が壊れた行・数量が範囲外の行は外し、残りの行だけ送る', () => {
    trackEcommerce('view_item_list', {
      items: [
        ITEM,
        { ...ITEM, id: uuidOf(1), price: NaN },
        { ...ITEM, id: uuidOf(2), price: -1 },
        { ...ITEM, id: uuidOf(3), price: 100_000_001 },
        { ...ITEM, id: uuidOf(4), quantity: 0 },
        { ...ITEM, id: uuidOf(5), quantity: 1.5 },
        { ...ITEM, id: uuidOf(6), quantity: 10_000 },
        { ...ITEM, id: '', name: 'ID なし' },
        { ...ITEM, id: uuidOf(7), name: '' },
      ],
    })
    expect(gtag.mock.calls[0][2].items.map((i: { item_id: string }) => i.item_id)).toEqual([ITEM_ID])
  })

  it('数量は 1 と 9999 が境界で送れる', () => {
    trackEcommerce('view_item_list', { items: [{ ...ITEM, id: uuidOf(8), quantity: 1 }, { ...ITEM, id: uuidOf(9), quantity: 9999 }] })
    expect(gtag.mock.calls[0][2].items).toHaveLength(2)
  })

  it('有効な行が 1 つも無ければ送らない', () => {
    trackEcommerce('view_item_list', { items: [] })
    trackEcommerce('view_item_list', { items: [{ ...ITEM, price: NaN }] })
    expect(gtag).not.toHaveBeenCalled()
  })

  it('商品の行は 200 件までに切る', () => {
    const many = Array.from({ length: 250 }, (_, i) => ({ ...ITEM, id: uuidOf(i) }))
    trackEcommerce('view_item_list', { items: many })
    const sent = gtag.mock.calls[0][2].items
    expect(sent).toHaveLength(200)
    expect(sent[199].item_id).toBe(uuidOf(199))
  })

  it('商品名は 100 文字までに切る', () => {
    trackEcommerce('view_item', { items: [{ ...ITEM, name: 'n'.repeat(150) }] })
    expect(gtag.mock.calls[0][2].items[0].item_name).toHaveLength(100)
  })

  it('name を省くと item_name を付けずに、ほかの項目は送る', () => {
    trackEcommerce('purchase', { items: [{ id: ITEM_ID, price: 3800, quantity: 2, brand: 'hue' }], value: 7600, shipping: 0 })
    expect(gtag.mock.calls[0][2].items[0]).toEqual({ item_id: ITEM_ID, price: 3800, quantity: 2, item_brand: 'hue' })
  })

  it('ID は UUID の形でないと外す（長すぎる文字列・別の値・空・大文字の UUID は可）', () => {
    trackEcommerce('view_item_list', {
      items: [
        { ...ITEM, id: 'p-1' },
        { ...ITEM, id: 'i'.repeat(150) },
        { ...ITEM, id: 'o-secret-1' },
        { ...ITEM, id: '11111111-1111-4111-8111-11111111111' },
        { ...ITEM, id: uuidOf(1).toUpperCase() },
      ],
    })
    expect(gtag.mock.calls[0][2].items).toHaveLength(1)
    expect(gtag.mock.calls[0][2].items[0].item_id).toBe(uuidOf(1).toUpperCase())
  })

  it('UUID でない行しか無ければ送らない', () => {
    trackEcommerce('view_item', { items: [{ ...ITEM, id: 'p-1' }] })
    expect(gtag).not.toHaveBeenCalled()
  })

  it('ブランドは ei8htplants・habitat-oides・hue のときだけ item_brand を付け、それ以外は付けない', () => {
    for (const brand of ['ei8htplants', 'habitat-oides', 'hue']) trackEcommerce('view_item', { items: [{ ...ITEM, brand }] })
    expect(gtag.mock.calls.map((c) => c[2].items[0].item_brand)).toEqual(['ei8htplants', 'habitat-oides', 'hue'])
    gtag.mockClear()
    for (const brand of ['other', 'HUE', '山田 花子', 'b'.repeat(150)]) trackEcommerce('view_item', { items: [{ ...ITEM, brand }] })
    expect(gtag).toHaveBeenCalledTimes(4)
    for (const c of gtag.mock.calls) expect(c[2].items[0]).not.toHaveProperty('item_brand')
  })
})

describe('trackEcommerce のお気に入り（add_to_wishlist・remove_from_wishlist）', () => {
  it.each(['add_to_wishlist', 'remove_from_wishlist'] as const)('%s では product_id を付けて送る', (name) => {
    trackEcommerce(name, { items: [ITEM], value: 3800, productId: ITEM_ID })
    expect(gtag).toHaveBeenCalledWith('event', name, {
      currency: 'JPY', value: 3800, product_id: ITEM_ID,
      items: [{ item_id: ITEM_ID, item_name: '鉢 S', price: 3800, quantity: 2, item_brand: 'ei8htplants' }],
    })
  })

  it('productId を渡さなければ product_id は付けない', () => {
    trackEcommerce('add_to_wishlist', { items: [ITEM], value: 3800 })
    expect(gtag.mock.calls[0][2]).not.toHaveProperty('product_id')
  })

  it.each([
    ['UUID でない文字列', 'p1'],
    ['空文字', ''],
    ['空白だけ', '   '],
    ['UUID の後ろに余計な文字', `${ITEM_ID}x`],
    ['長すぎる文字列', 'a'.repeat(101)],
  ])('productId が %s のときは、イベントごと送らない', (_label, bad) => {
    trackEcommerce('add_to_wishlist', { items: [ITEM], value: 3800, productId: bad })
    expect(gtag).not.toHaveBeenCalled()
  })

  it('大文字の UUID は送れる', () => {
    trackEcommerce('add_to_wishlist', { items: [ITEM], productId: ITEM_ID.toUpperCase() })
    expect(gtag).toHaveBeenCalledTimes(1)
  })

  it('お気に入りでも、管理画面のパスでは送らない', () => {
    window.history.pushState({}, '', '/admin/shop')
    trackEcommerce('add_to_wishlist', { items: [ITEM], productId: ITEM_ID })
    expect(gtag).not.toHaveBeenCalled()
  })

  it('お気に入りでは shipping を送らない', () => {
    trackEcommerce('remove_from_wishlist', { items: [ITEM], productId: ITEM_ID, shipping: 800 })
    expect(gtag.mock.calls[0][2]).not.toHaveProperty('shipping')
  })
})

describe('trackEcommerce の失敗の扱い', () => {
  it('gtag が例外を投げても外に出さず、console にも出さない', () => {
    gtag.mockImplementation(() => { throw new Error('gtag 失敗') })
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    expect(() => trackEcommerce('view_item', { items: [ITEM] })).not.toThrow()
    expect(err).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
    expect(log).not.toHaveBeenCalled()
  })

  it('items が壊れた入力（null など）でも例外を出さない', () => {
    expect(() => trackEcommerce('view_item', { items: null } as never)).not.toThrow()
    expect(gtag).not.toHaveBeenCalled()
  })
})

describe('trackPurchaseOnce', () => {
  const input = { items: [ITEM], value: 8400, shipping: 800 }

  it('同じ印では 1 回しか送らない', () => {
    trackPurchaseOnce('mark-1', input)
    trackPurchaseOnce('mark-1', input)
    expect(gtag).toHaveBeenCalledTimes(1)
    expect(gtag.mock.calls[0][1]).toBe('purchase')
    expect(sessionStorage.getItem('ei8ht_ga_purchase_sent')).toBe('mark-1')
  })

  it('別の印なら送れる', () => {
    trackPurchaseOnce('mark-1', input)
    trackPurchaseOnce('mark-2', input)
    expect(gtag).toHaveBeenCalledTimes(2)
  })

  it('送る前に印を書く（gtag の中で印を読むと、すでに書いてある）', () => {
    let seen: string | null = null
    gtag.mockImplementation(() => { seen = sessionStorage.getItem('ei8ht_ga_purchase_sent') })
    trackPurchaseOnce('mark-1', input)
    expect(seen).toBe('mark-1')
  })

  it('sessionStorage の読み取りが例外なら送らず、外にも出さない', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied') })
    expect(() => trackPurchaseOnce('mark-1', input)).not.toThrow()
    expect(gtag).not.toHaveBeenCalled()
  })

  it('sessionStorage の書き込みが例外なら送らない', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    expect(() => trackPurchaseOnce('mark-1', input)).not.toThrow()
    expect(gtag).not.toHaveBeenCalled()
  })

  it('送れない環境（gtag なし・管理画面・管理者ログイン中）では印も書かない', () => {
    delete window.gtag
    trackPurchaseOnce('mark-1', input)
    window.gtag = gtag
    window.history.pushState({}, '', '/admin/x')
    trackPurchaseOnce('mark-1', input)
    window.history.pushState({}, '', '/official/shop')
    localStorage.setItem(ADMIN_KEY, 'x')
    trackPurchaseOnce('mark-1', input)
    expect(gtag).not.toHaveBeenCalled()
    expect(sessionStorage.getItem('ei8ht_ga_purchase_sent')).toBeNull()
  })

  it('本番ビルドでなければ印も書かない', () => {
    vi.stubEnv('PROD', false)
    trackPurchaseOnce('mark-1', input)
    expect(gtag).not.toHaveBeenCalled()
    expect(sessionStorage.getItem('ei8ht_ga_purchase_sent')).toBeNull()
  })
})

describe('createPurchaseMark', () => {
  it('呼ぶたびに違う空でない文字列を返す', () => {
    const a = createPurchaseMark()
    const b = createPurchaseMark()
    expect(a).not.toBe('')
    expect(a).not.toBe(b)
  })

  it('crypto.randomUUID が使えない環境でも文字列を返す', () => {
    vi.spyOn(crypto, 'randomUUID').mockImplementation(() => { throw new Error('no') })
    expect(createPurchaseMark()).toMatch(/\S+/)
  })
})
