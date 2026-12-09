import type { ProductBrand } from '../../../lib/api/api'

/** 管理画面に出すブランド名（ブランドの値から表示名を引く。商品の登録フォームと一覧で共有する） */
export const PRODUCT_BRAND_LABELS: Record<ProductBrand, string> = {
  ei8htplants: 'ei8ht plants',
  'habitat-oides': 'Habitat Oides',
  hue: 'HUE',
}
