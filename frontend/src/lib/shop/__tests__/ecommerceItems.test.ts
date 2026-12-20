// @vitest-environment-options {"url": "https://ei8htplants.com/official/shop"}
/**
 * lib/shop/ecommerceItems.ts（計測に渡す商品の行の組み立て）のテスト
 * - ecommerceBrandOf: 開いているショップのブランドが商品に含まれるときだけそれ、含まれなければ 1 つ目
 * - toEcommerceItem・cartToEcommerceItems: 渡す項目だけで作る
 * - addedQuantityOf: 実際に増える数（在庫が上限・0 未満にならない）
 * - trackAddToCart: 増えたときだけ add_to_cart を送る
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'
import { addedQuantityOf, cartToEcommerceItems, ecommerceBrandOf, toEcommerceItem, trackAddToCart, trackFavoriteToggle } from '../ecommerceItems'
import type { Product } from '../../api/api'
import type { CartItem } from '../../cart/cart'

/** 偽の gtag */
const gtag = vi.fn()

/** 商品の ID（UUID の形） */
const PID = '11111111-1111-4111-8111-111111111111'

/**
 * テスト用の商品を作る
 * @param over - 上書きする項目
 * @returns 商品
 */
function prod(over: Partial<Product> = {}): Product {
  return {
    id: PID, name: '鉢A', description: null, price: 3000, stock: 5, image_urls: [], tags: [],
    is_published: true, display_order: 1, category: null, brands: ['ei8htplants', 'hue'], created_at: '2026-01-01T00:00:00Z', shipping_size: 60,
    ...over,
  }
}

beforeEach(() => {
  gtag.mockReset()
  window.gtag = gtag
  vi.stubEnv('PROD', true)
  localStorage.clear()
})
afterEach(() => { delete window.gtag })
afterAll(() => { vi.unstubAllEnvs() })

describe('ecommerceBrandOf', () => {
  it('brands が配列以外の壊れた値でも例外にならず、ブランドを付けない（古いカートの値の対策）', () => {
    // 1. localStorage から戻した壊れた値を想定し、配列でない brands を持つ商品を作る
    const broken = prod({ brands: {} as unknown as Product['brands'] })
    // 2. 例外にならず undefined を返す
    expect(() => ecommerceBrandOf(broken, 'hue')).not.toThrow()
    expect(ecommerceBrandOf(broken, 'hue')).toBeUndefined()
  })

  it('開いているショップのブランドが商品に含まれていれば、それを使う', () => {
    expect(ecommerceBrandOf(prod(), 'hue')).toBe('hue')
  })

  it('公式ショップ（null）では商品の 1 つ目のブランド', () => {
    expect(ecommerceBrandOf(prod(), null)).toBe('ei8htplants')
  })

  it('開いているショップのブランドが商品に含まれなければ、商品の 1 つ目のブランド', () => {
    expect(ecommerceBrandOf(prod({ brands: ['ei8htplants'] }), 'hue')).toBe('ei8htplants')
  })

  it('商品にブランドが無ければ undefined（brands が無い古いデータでも落ちない）', () => {
    expect(ecommerceBrandOf(prod({ brands: [] }), 'hue')).toBeUndefined()
    expect(ecommerceBrandOf(prod({ brands: undefined as never }), null)).toBeUndefined()
  })
})

describe('toEcommerceItem・cartToEcommerceItems', () => {
  it('商品の ID・名前・単価・数量・ブランドだけで行を作る', () => {
    expect(toEcommerceItem(prod(), 2, 'hue')).toEqual({ id: PID, name: '鉢A', price: 3000, quantity: 2, brand: 'hue' })
  })

  it('カートの行を、行ごとの数量で変換する', () => {
    const lines: CartItem[] = [{ product: prod(), quantity: 3 }, { product: prod({ id: '22222222-2222-4222-8222-222222222222', brands: ['hue'] }), quantity: 1 }]
    const out = cartToEcommerceItems(lines, null)
    expect(out.map((i) => [i.id, i.quantity, i.brand])).toEqual([[PID, 3, 'ei8htplants'], ['22222222-2222-4222-8222-222222222222', 1, 'hue']])
  })
})

describe('cartToEcommerceItems の withName', () => {
  it('withName が false なら、商品名を除いた行（ID・単価・数量・ブランド）にする', () => {
    const out = cartToEcommerceItems([{ product: prod(), quantity: 2 }], null, false)
    expect(out).toEqual([{ id: PID, price: 3000, quantity: 2, brand: 'ei8htplants' }])
    expect(out[0]).not.toHaveProperty('name')
  })

  it('withName を省く・true なら商品名を付ける', () => {
    expect(cartToEcommerceItems([{ product: prod(), quantity: 1 }], null)[0].name).toBe('鉢A')
    expect(cartToEcommerceItems([{ product: prod(), quantity: 1 }], null, true)[0].name).toBe('鉢A')
  })
})

describe('addedQuantityOf', () => {
  it.each([
    [1, 0, 5, 1],
    [3, 0, 5, 3],
    [10, 0, 5, 5],
    [2, 4, 5, 1],
    [2, 5, 5, 0],
    [2, 7, 5, 0],
    [0, 0, 5, 0],
  ])('希望 %i・カートに %i・在庫 %i なら、増えるのは %i', (requested, inCart, stock, expected) => {
    expect(addedQuantityOf(prod({ stock }), requested, inCart)).toBe(expected)
  })
})

describe('trackAddToCart', () => {
  it('増えるときは追加分と value=単価×増えた数で 1 回送る', () => {
    trackAddToCart(prod({ stock: 3 }), 2, 2, null)
    expect(gtag).toHaveBeenCalledTimes(1)
    expect(gtag).toHaveBeenCalledWith('event', 'add_to_cart', {
      currency: 'JPY', value: 3000,
      items: [{ item_id: PID, item_name: '鉢A', price: 3000, quantity: 1, item_brand: 'ei8htplants' }],
    })
  })

  it('在庫の上限までカートにあるときは送らない', () => {
    trackAddToCart(prod({ stock: 3 }), 1, 3, null)
    expect(gtag).not.toHaveBeenCalled()
  })
})

describe('trackFavoriteToggle', () => {
  it('付けたときは add_to_wishlist を、商品の行（数量 1）・value=単価・product_id 付きで 1 回送る', () => {
    trackFavoriteToggle(prod(), true, null)
    expect(gtag).toHaveBeenCalledTimes(1)
    expect(gtag).toHaveBeenCalledWith('event', 'add_to_wishlist', {
      currency: 'JPY', value: 3000, product_id: PID,
      items: [{ item_id: PID, item_name: '鉢A', price: 3000, quantity: 1, item_brand: 'ei8htplants' }],
    })
  })

  it('外したときは remove_from_wishlist を同じ形で送る', () => {
    trackFavoriteToggle(prod(), false, null)
    expect(gtag).toHaveBeenCalledTimes(1)
    expect(gtag.mock.calls[0][1]).toBe('remove_from_wishlist')
    expect(gtag.mock.calls[0][2].product_id).toBe(PID)
  })

  it('開いているブランド別ショップのブランドが商品に含まれれば、そのブランドを item_brand にする', () => {
    trackFavoriteToggle(prod(), true, 'hue')
    expect(gtag.mock.calls[0][2].items[0].item_brand).toBe('hue')
  })

  it('商品 ID が UUID の形でなければ、イベントごと送らない', () => {
    trackFavoriteToggle(prod({ id: 'p1' }), true, null)
    expect(gtag).not.toHaveBeenCalled()
  })

  it('個人の情報（説明など商品の別の項目）は送らない', () => {
    trackFavoriteToggle(prod({ description: '説明文' }), true, null)
    expect(JSON.stringify(gtag.mock.calls[0])).not.toContain('説明文')
  })
})
