/*
 * 公式ショップのブランドの絞り込み（一覧のチェックボックスと URL の ?brand=）と、商品ページのブランド名の表示で使う共通の値と関数
 */
import { PRODUCT_BRANDS, type ProductBrand } from '../api/api'
import { BRAND } from '../brand/brands'
import { OFFICIAL_SHOP_SCOPE } from './shopScope'

/** 絞り込みに使う URL クエリの名前（複数選ぶと ?brand=habitat-oides&brand=hue のように繰り返す） */
export const BRAND_QUERY_KEY = 'brand'

/**
 * 1 つのブランドにチェックが入った状態の公式ショップのパスを作る（各ブランドのサイトから公式ショップへのリンク・旧 URL の転送で使う）
 * @param brand - チェックを入れるブランド
 * @returns 公式ショップのパス（例: '/official/shop?brand=hue'）
 */
export function officialShopBrandPath(brand: ProductBrand): string {
  return `${OFFICIAL_SHOP_SCOPE.shopPath}?${BRAND_QUERY_KEY}=${brand}`
}

/** 商品のブランドの値 → 公開のショップに出す名前（HUE は短い表記。名前の元は lib/brand/brands.ts） */
export const SHOP_BRAND_LABELS: Readonly<Record<ProductBrand, string>> = {
  ei8htplants: BRAND.ei8htPlants.shortName,
  'habitat-oides': BRAND.habitatOides.shortName,
  hue: BRAND.hue.shortName,
}

/**
 * URL のクエリから、選ばれているブランドを読む。
 * PRODUCT_BRANDS のほうを順に調べるので、知らない値は無視され、同じ値の繰り返しは 1 つになり、並びはいつも同じになる
 * @param params - URL のクエリ
 * @returns 選ばれているブランド（PRODUCT_BRANDS の順）。無ければ空の配列
 */
export function brandsFromQuery(params: URLSearchParams): ProductBrand[] {
  // 1. クエリに書かれている値を全部取り出す（検査前）
  const values = params.getAll(BRAND_QUERY_KEY)
  // 2. 決まったブランドの順に、書かれているものだけを残す（知らない値・重複はここで落ちる）
  return PRODUCT_BRANDS.filter((b) => values.includes(b))
}

/**
 * 商品に設定されたブランドの名前を「・」でつなぐ（例: 「ei8ht plants・HUE」）
 * @param brands - 商品のブランド（古いデータでは無いことがある）
 * @returns つないだ名前（PRODUCT_BRANDS の順）。ブランドが無ければ空文字
 */
export function productBrandText(brands: readonly ProductBrand[] | null | undefined): string {
  // 1. ブランドが無い（null・undefined）ときは空の配列として扱う
  const own = brands ?? []
  // 2. 決まったブランドの順に、商品が持つものだけを残して表示名にし、「・」でつなぐ
  return PRODUCT_BRANDS.filter((b) => own.includes(b)).map((b) => SHOP_BRAND_LABELS[b]).join('・')
}
