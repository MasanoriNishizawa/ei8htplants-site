/**
 * lib/shop/shippingSizes.ts（発送サイズの定数・商品のサイズの決め方・送料の計算）のテスト
 * - SHIPPING_SIZES が 60〜200 の 8 サイズで、既定サイズが 60
 * - sizeOfProduct: サイズが無い古い商品は 60
 * - calcShipping: 行ごとに「個数 × そのサイズの送料」、合計、fees に無いサイズは null
 */
import { describe, it, expect } from 'vitest'
import { calcShipping, DEFAULT_SHIPPING_SIZE, SHIPPING_SIZE_LIMITS, SHIPPING_SIZES, shippingSizeLabel, sizeOfProduct } from '../shippingSizes'

/** 東京都のサイズ別送料（文字列キー。API の応答と同じ形） */
const FEES: Record<string, number> = { '60': 940, '80': 1230, '100': 1530, '120': 2040, '140': 2630, '160': 3020, '180': 3680, '200': 4470 }

/**
 * カートの 1 行を作る
 * @param id - 商品 ID
 * @param quantity - 個数
 * @param size - 発送サイズ（省略すると shipping_size 無しの古い商品）
 * @returns カートの行
 */
const line = (id: string, quantity: number, size?: number) => ({
  product: { id, name: `商品${id}`, ...(size === undefined ? {} : { shipping_size: size }) },
  quantity,
})

describe('SHIPPING_SIZES・DEFAULT_SHIPPING_SIZE', () => {
  it('ヤマト運輸の 60〜200 の 8 サイズが小さい順に並び、既定は 60', () => {
    expect([...SHIPPING_SIZES]).toEqual([60, 80, 100, 120, 140, 160, 180, 200])
    expect(DEFAULT_SHIPPING_SIZE).toBe(60)
  })
})

describe('SHIPPING_SIZE_LIMITS・shippingSizeLabel', () => {
  it('8 サイズすべてに目安があり、60 は 60cm・2kg、200 は 200cm・30kg', () => {
    expect(Object.keys(SHIPPING_SIZE_LIMITS).map(Number)).toEqual([...SHIPPING_SIZES])
    expect(SHIPPING_SIZE_LIMITS[60]).toEqual({ maxEdgeCm: 60, maxKg: 2 })
    expect(SHIPPING_SIZE_LIMITS[80]).toEqual({ maxEdgeCm: 80, maxKg: 5 })
    expect(SHIPPING_SIZE_LIMITS[200]).toEqual({ maxEdgeCm: 200, maxKg: 30 })
  })

  it('目安は小さいサイズから大きいサイズへ、3 辺合計も重さも減らない', () => {
    const limits = SHIPPING_SIZES.map((s) => SHIPPING_SIZE_LIMITS[s])
    for (let i = 1; i < limits.length; i++) {
      expect(limits[i].maxEdgeCm).toBeGreaterThan(limits[i - 1].maxEdgeCm)
      expect(limits[i].maxKg).toBeGreaterThanOrEqual(limits[i - 1].maxKg)
    }
  })

  it('ラベルは「80 サイズ（3 辺合計 80cm 以内・5kg 以内）」の形になる', () => {
    expect(shippingSizeLabel(80)).toBe('80 サイズ（3 辺合計 80cm 以内・5kg 以内）')
    expect(shippingSizeLabel(200)).toBe('200 サイズ（3 辺合計 200cm 以内・30kg 以内）')
  })

  it('目安が無いサイズは「90 サイズ」だけになる', () => {
    expect(shippingSizeLabel(90)).toBe('90 サイズ')
  })
})

describe('sizeOfProduct', () => {
  it('商品に発送サイズがあればそれを返す', () => {
    expect(sizeOfProduct({ shipping_size: 100 })).toBe(100)
    expect(sizeOfProduct({ shipping_size: 200 })).toBe(200)
  })

  it('発送サイズが無い（古いカートの）商品は 60 を返す', () => {
    expect(sizeOfProduct({})).toBe(60)
    expect(sizeOfProduct({ shipping_size: undefined })).toBe(60)
  })
})

describe('calcShipping', () => {
  it('1 商品 1 個は、そのサイズの送料がそのまま行と合計になる', () => {
    const r = calcShipping([line('a', 1, 60)], FEES)
    expect(r).toEqual({ lines: [{ productId: 'a', name: '商品a', size: 60, quantity: 1, fee: 940 }], total: 940 })
  })

  it('個数をかける（60 サイズ 2 個と 100 サイズ 1 個なら 940×2 + 1530 = 3410）', () => {
    const r = calcShipping([line('a', 2, 60), line('b', 1, 100)], FEES)
    expect(r?.lines.map((l) => l.fee)).toEqual([1880, 1530])
    expect(r?.total).toBe(3410)
  })

  it('行はカートの順で、行ごとにサイズ・個数・商品名が入る', () => {
    const r = calcShipping([line('b', 3, 200), line('a', 1, 80)], FEES)
    expect(r?.lines).toEqual([
      { productId: 'b', name: '商品b', size: 200, quantity: 3, fee: 13410 },
      { productId: 'a', name: '商品a', size: 80, quantity: 1, fee: 1230 },
    ])
    expect(r?.total).toBe(14640)
  })

  it('同じサイズの別の商品も上乗せなしで単純に足す（同梱割引はしない）', () => {
    const r = calcShipping([line('a', 1, 80), line('b', 2, 80)], FEES)
    expect(r?.total).toBe(1230 * 3)
  })

  it('発送サイズが無い商品は 60 サイズとして計算する', () => {
    const r = calcShipping([line('old', 2)], FEES)
    expect(r?.lines[0]).toMatchObject({ size: 60, quantity: 2, fee: 1880 })
    expect(r?.total).toBe(1880)
  })

  it('送料が 0 円のサイズは 0 円の行になり、合計に足されない', () => {
    const r = calcShipping([line('a', 2, 60), line('b', 1, 80)], { ...FEES, '80': 0 })
    expect(r?.lines[1].fee).toBe(0)
    expect(r?.total).toBe(1880)
  })

  it('カートが空なら内訳なし・合計 0 円', () => {
    expect(calcShipping([], FEES)).toEqual({ lines: [], total: 0 })
  })

  it('fees に無いサイズが 1 つでもあれば（想定外）、計算せず null を返す', () => {
    expect(calcShipping([line('a', 1, 60), line('b', 1, 100)], { '60': 940 })).toBeNull()
    expect(calcShipping([line('a', 1, 90)], FEES)).toBeNull()
  })

  it('fees の値が数でない（壊れた応答）なら null を返す', () => {
    expect(calcShipping([line('a', 1, 60)], { '60': '940' as unknown as number })).toBeNull()
  })
})
