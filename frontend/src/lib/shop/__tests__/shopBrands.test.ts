/**
 * lib/shop/shopBrands.ts（?brand= の読み取り・ブランド名の表示）のテスト
 */
import { describe, it, expect } from 'vitest'
import { brandsFromQuery, productBrandText, SHOP_BRAND_LABELS } from '../shopBrands'

describe('brandsFromQuery', () => {
  it('?brand= を繰り返すと、複数のブランドが PRODUCT_BRANDS の順で返る', () => {
    expect(brandsFromQuery(new URLSearchParams('brand=hue&brand=ei8htplants'))).toEqual(['ei8htplants', 'hue'])
  })

  it('知らない値は無視し、同じ値の繰り返しは 1 つにする', () => {
    expect(brandsFromQuery(new URLSearchParams('brand=foo&brand=hue&brand=hue&brand='))).toEqual(['hue'])
  })

  it('brand が無い・知らない値だけのときは空の配列（全商品）', () => {
    expect(brandsFromQuery(new URLSearchParams(''))).toEqual([])
    expect(brandsFromQuery(new URLSearchParams('brand=zzz&sort=newest'))).toEqual([])
  })
})

describe('productBrandText', () => {
  it('複数のブランドは「・」でつなぎ、並びはいつも PRODUCT_BRANDS の順', () => {
    expect(productBrandText(['hue', 'ei8htplants'])).toBe('ei8ht plants・HUE')
  })

  it('ブランドが空・null・undefined のときは空文字', () => {
    expect(productBrandText([])).toBe('')
    expect(productBrandText(null)).toBe('')
    expect(productBrandText(undefined)).toBe('')
  })

  it('表示名は 3 ブランドぶんそろっている', () => {
    expect(SHOP_BRAND_LABELS).toEqual({ ei8htplants: 'ei8ht plants', 'habitat-oides': 'Habitat Oides', hue: 'HUE' })
  })
})
