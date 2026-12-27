/**
 * 商品管理の絞り込み関数（productFilters.ts）のテスト（FE-GJ-01〜）
 * 在庫・カテゴリーの判定と、2 つを組み合わせた絞り込み（AND）を確かめる。
 */
import { describe, it, expect } from 'vitest'
import { PRODUCT_CATEGORIES, type Product } from '../../../../lib/api/api'
import {
  CATEGORY_FILTER_OPTIONS, STOCK_FILTER_OPTIONS, filterProducts, matchesCategoryFilter, matchesStockFilter,
} from '../productFilters'

/**
 * テスト用の商品を作る
 * @param id - 商品 ID
 * @param stock - 在庫数
 * @param category - カテゴリー
 * @returns 商品
 */
function product(id: string, stock: number, category: Product['category']): Product {
  return {
    id, name: `商品${id}`, description: null, price: 1000, stock, image_urls: [], tags: [], is_published: true,
    display_order: 1, category, brands: ['ei8htplants'], created_at: '2026-01-01T00:00:00Z', shipping_size: 60,
  }
}

describe('matchesStockFilter', () => {
  it('すべてなら在庫 0 でも在庫ありでも合う', () => {
    expect(matchesStockFilter({ stock: 0 }, 'all')).toBe(true)
    expect(matchesStockFilter({ stock: 5 }, 'all')).toBe(true)
  })
  it('在庫あり: 在庫 1 は合い、在庫 0 は合わない（境界）', () => {
    expect(matchesStockFilter({ stock: 1 }, 'in')).toBe(true)
    expect(matchesStockFilter({ stock: 0 }, 'in')).toBe(false)
  })
  it('在庫なし: 在庫 0 は合い、在庫 1 は合わない（境界）', () => {
    expect(matchesStockFilter({ stock: 0 }, 'out')).toBe(true)
    expect(matchesStockFilter({ stock: 1 }, 'out')).toBe(false)
  })
  it('在庫なしは、負の在庫（異常値）も在庫なしとして扱う', () => {
    expect(matchesStockFilter({ stock: -1 }, 'out')).toBe(true)
    expect(matchesStockFilter({ stock: -1 }, 'in')).toBe(false)
  })
})

describe('matchesCategoryFilter', () => {
  it('すべてならカテゴリーが未設定でも設定済みでも合う', () => {
    expect(matchesCategoryFilter({ category: null }, 'all')).toBe(true)
    expect(matchesCategoryFilter({ category: PRODUCT_CATEGORIES[0] }, 'all')).toBe(true)
  })
  it('未設定は、カテゴリーが null（と undefined）のときだけ合う', () => {
    expect(matchesCategoryFilter({ category: null }, 'none')).toBe(true)
    expect(matchesCategoryFilter({} as Pick<Product, 'category'>, 'none')).toBe(true)
    expect(matchesCategoryFilter({ category: PRODUCT_CATEGORIES[0] }, 'none')).toBe(false)
  })
  it('カテゴリーを選ぶと、全カテゴリーそれぞれで同じ名前の商品だけが合う', () => {
    for (const c of PRODUCT_CATEGORIES) {
      expect(matchesCategoryFilter({ category: c }, c)).toBe(true)
      expect(matchesCategoryFilter({ category: null }, c)).toBe(false)
      for (const other of PRODUCT_CATEGORIES.filter((x) => x !== c)) {
        expect(matchesCategoryFilter({ category: other }, c)).toBe(false)
      }
    }
  })
})

describe('filterProducts', () => {
  const cat0 = PRODUCT_CATEGORIES[0]
  const cat1 = PRODUCT_CATEGORIES[1]
  const list = [
    product('a', 3, cat0), product('b', 0, cat0), product('c', 2, cat1), product('d', 0, null), product('e', 1, null),
  ]

  it('両方すべてなら全件を元の並びで返す', () => {
    expect(filterProducts(list, 'all', 'all').map((p) => p.id)).toEqual(['a', 'b', 'c', 'd', 'e'])
  })
  it('在庫だけで絞ると、カテゴリーは問わない', () => {
    expect(filterProducts(list, 'in', 'all').map((p) => p.id)).toEqual(['a', 'c', 'e'])
    expect(filterProducts(list, 'out', 'all').map((p) => p.id)).toEqual(['b', 'd'])
  })
  it('カテゴリーだけで絞ると、在庫は問わない', () => {
    expect(filterProducts(list, 'all', cat0).map((p) => p.id)).toEqual(['a', 'b'])
    expect(filterProducts(list, 'all', 'none').map((p) => p.id)).toEqual(['d', 'e'])
  })
  it('両方を指定すると、両方に合う商品だけが残る（AND）', () => {
    expect(filterProducts(list, 'in', cat0).map((p) => p.id)).toEqual(['a'])
    expect(filterProducts(list, 'out', 'none').map((p) => p.id)).toEqual(['d'])
    expect(filterProducts(list, 'out', cat1)).toEqual([])
  })
  it('空の一覧は空を返し、元の配列は書き換えない', () => {
    expect(filterProducts([], 'in', 'none')).toEqual([])
    filterProducts(list, 'in', cat0)
    expect(list).toHaveLength(5)
  })
})

describe('絞り込みの選択肢', () => {
  it('在庫の選択肢は すべて・在庫あり・在庫なし の順', () => {
    expect(STOCK_FILTER_OPTIONS.map((o) => o.value)).toEqual(['all', 'in', 'out'])
  })
  it('カテゴリーの選択肢は すべて → 全カテゴリー → 未設定 の順', () => {
    expect(CATEGORY_FILTER_OPTIONS.map((o) => o.value)).toEqual(['all', ...PRODUCT_CATEGORIES, 'none'])
    expect(CATEGORY_FILTER_OPTIONS[CATEGORY_FILTER_OPTIONS.length - 1].label).toBe('未設定')
  })
})
