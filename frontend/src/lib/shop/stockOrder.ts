import type { Product } from '../api/api'

/**
 * 売り切れの商品を後ろへ回す（在庫あり同士・売り切れ同士の並びは変えない。元の配列も変えない）。
 * @param products - 商品の一覧（並び替えを済ませたもの）
 * @returns 在庫のある商品 → 売り切れの商品の順にした新しい配列
 */
export function soldOutLast<T extends Pick<Product, 'stock'>>(products: readonly T[]): T[] {
  return [...products.filter((p) => p.stock > 0), ...products.filter((p) => p.stock <= 0)]
}
