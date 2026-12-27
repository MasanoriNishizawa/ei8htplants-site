import { PRODUCT_CATEGORIES, type Product } from '../../../lib/api/api'

/** 在庫の絞り込みの値（all: すべて / in: 在庫あり / out: 在庫なし） */
export type StockFilter = 'all' | 'in' | 'out'

/** カテゴリーの絞り込みの値（all: すべて / none: 未設定 / それ以外はカテゴリー名） */
export type CategoryFilter = 'all' | 'none' | typeof PRODUCT_CATEGORIES[number]

/** 在庫の絞り込みの選択肢（選択欄に並べる順） */
export const STOCK_FILTER_OPTIONS: { value: StockFilter; label: string }[] = [
  { value: 'all', label: 'すべて' },
  { value: 'in', label: '在庫あり' },
  { value: 'out', label: '在庫なし（売り切れ）' },
]

/** カテゴリーの絞り込みの選択肢（すべて → 各カテゴリー → 未設定の順） */
export const CATEGORY_FILTER_OPTIONS: { value: CategoryFilter; label: string }[] = [
  { value: 'all', label: 'すべて' },
  ...PRODUCT_CATEGORIES.map((c) => ({ value: c as CategoryFilter, label: c })),
  { value: 'none', label: '未設定' },
]

/**
 * 商品が在庫の絞り込みに合うか
 * 1. 'all' なら常に合う
 * 2. 'in' は在庫が 1 以上、'out' は在庫が 0 以下のときだけ合う
 * @param product - 判定する商品（stock だけを見る）
 * @param filter - 在庫の絞り込みの値
 * @returns 合えば true
 */
export function matchesStockFilter(product: Pick<Product, 'stock'>, filter: StockFilter): boolean {
  if (filter === 'all') return true
  return filter === 'in' ? product.stock > 0 : product.stock <= 0
}

/**
 * 商品がカテゴリーの絞り込みに合うか
 * 1. 'all' なら常に合う
 * 2. 'none' はカテゴリーが未設定（null・undefined）のときだけ合う
 * 3. それ以外は、カテゴリーが同じ名前のときだけ合う
 * @param product - 判定する商品（category だけを見る）
 * @param filter - カテゴリーの絞り込みの値
 * @returns 合えば true
 */
export function matchesCategoryFilter(product: Pick<Product, 'category'>, filter: CategoryFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'none') return product.category == null
  return product.category === filter
}

/**
 * 在庫・カテゴリーの両方に合う商品だけを返す（AND）。元の並びは保つ
 * @param products - 全商品
 * @param stock - 在庫の絞り込みの値
 * @param category - カテゴリーの絞り込みの値
 * @returns 絞り込み後の商品
 */
export function filterProducts(products: Product[], stock: StockFilter, category: CategoryFilter): Product[] {
  return products.filter((p) => matchesStockFilter(p, stock) && matchesCategoryFilter(p, category))
}
