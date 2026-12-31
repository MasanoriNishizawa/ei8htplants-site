/*
 * ブランド別ショップの旧 URL（/ei8htplants/shop・/habitatoides/shop・/hue/shop と配下、独立ドメインの /shop と配下）から、
 * 公式ショップの URL を組み立てる関数。転送そのもの（画面の移動）は components/shop/LegacyShopRedirect.tsx が行う。
 *
 * 入出力の表（公式ドメインの旧 URL。独立ドメインでは「/hue/shop」の部分が「/shop」になり、行き先の頭に https://ei8htplants.com が付く）:
 *   /hue/shop                                      → /official/shop?brand=hue
 *   /habitatoides/shop                             → /official/shop?brand=habitat-oides
 *   /ei8htplants/shop                              → /official/shop?brand=ei8htplants
 *   /hue/shop?brand=ei8htplants&utm_source=x#top   → /official/shop?brand=hue&utm_source=x#top（元の brand はすべて外す）
 *   /hue/shop?sort=newest&fav=&_gl=1*a             → /official/shop?brand=hue&sort=newest&fav=&_gl=1*a（残りは順番も文字もそのまま）
 *   /hue/shop/cart?utm_source=x                    → /official/cart?utm_source=x（brand は足さない）
 *   /hue/shop/checkout                             → /official/checkout
 *   /hue/shop/order/complete                       → /official/order/complete（この画面だけ、履歴の state も引き継ぐ）
 *   /hue/shop/p-1?a=b#top                          → /official/shop/p-1?a=b#top
 *   /hue/shop/a%2Fb                                → /official/shop/a%2Fb
 */
import type { ProductBrand } from '../api/api'
import { BRAND_QUERY_KEY, officialShopBrandPath } from './shopBrands'
import { OFFICIAL_SHOP_SCOPE } from './shopScope'

/** 旧ショップのパスの先頭（/hue/shop の「hue」）→ 商品のブランドの値。Habitat Oides だけ書き方が違う */
export const LEGACY_SHOP_BRANDS = {
  ei8htplants: 'ei8htplants',
  habitatoides: 'habitat-oides',
  hue: 'hue',
} as const satisfies Record<string, ProductBrand>

/** 旧ショップのパスの先頭に使っていたブランドのパス名 */
export type LegacyShopSlug = keyof typeof LEGACY_SHOP_BRANDS

/** ブランドのパス名の一覧（App.tsx で転送のルートを作るときに使う） */
export const LEGACY_SHOP_SLUGS = Object.keys(LEGACY_SHOP_BRANDS) as LegacyShopSlug[]

/** 旧ショップの URL のうち、ショップの根元（/hue/shop や /shop）より後ろの部分と、クエリ・ハッシュ */
export interface LegacyShopLocation {
  /** ショップの根元より後ろのパス。URL に書かれたままの形（例: ''・'/cart'・'/p-1'） */
  pathInShop: string
  /** クエリ（先頭の ? を含む。無ければ空文字） */
  search: string
  /** ハッシュ（先頭の # を含む。無ければ空文字） */
  hash: string
}

/** 転送先 */
export interface LegacyShopTarget {
  /** 公式ショップの URL（オリジンは含まない。例: '/official/shop?brand=hue'） */
  to: string
  /** 注文完了の画面か（履歴の state を引き継いでよいのは、この画面の転送だけ） */
  isOrderComplete: boolean
}

/**
 * クエリから brand の項目をすべて取り除く。残りは解析し直さず、元の文字列のまま元の順で残す
 * （_gl のように、書き直すと値が変わるおそれのあるものを守るため）
 * @param search - クエリ（例: '?brand=hue&utm_source=x'）
 * @returns 残った項目を & でつないだ文字列（先頭の ? は付けない。例: 'utm_source=x'）。無ければ空文字
 */
function withoutBrand(search: string): string {
  return search
    .replace(/^\?/, '')
    .split('&')
    // 名前の判定だけは URL の決まりどおりに読む（br%61nd のように符号化した書き方の brand も外す）
    .filter((part) => part !== '' && !new URLSearchParams(`?${part}`).has(BRAND_QUERY_KEY))
    .join('&')
}

/**
 * URL のパスの 1 区切りを、例外を出さずに元の文字へ戻す（%zz など戻せない区切りは書かれたままの文字を返す）
 * @param segment - URL に書かれたままの 1 区切り
 * @returns 戻した文字。戻せなければ元の文字列
 */
function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

/**
 * 今のパスから、ショップの根元（/hue/shop なら 2 区切り、/shop なら 1 区切り）を除いた残りを取り出す。
 * ルーターは符号化された書き方（/h%75e/shop）でも照合するので、文字数ではなく区切りの数で切る
 * @param pathname - URL に書かれたままのパス（例: '/h%75e/shop/ord%65r/complete'）
 * @param rootDepth - ショップの根元の区切りの数（/hue/shop は 2、/shop は 1）
 * @returns 根元より後ろのパス（書かれたままの形。例: '/ord%65r/complete'。無ければ空文字）
 */
export function pathInShopOf(pathname: string, rootDepth: number): string {
  /** 空の区切りを除いた区切りの一覧 */
  const rest = pathname.split('/').filter(Boolean).slice(rootDepth)
  return rest.length > 0 ? `/${rest.join('/')}` : ''
}

/**
 * URL のパスの 1 区切りを、公式ショップのパスに入れられる形にそろえる
 * @param segment - URL に書かれたままの 1 区切り（例: 'p-1'・'a%2Fb'）
 * @returns 一度元の文字に戻してから符号化し直した区切り（二重に符号化しない）
 */
function encodeSegment(segment: string): string {
  try {
    return encodeURIComponent(decodeURIComponent(segment))
  } catch {
    // 形の崩れた符号（%zz など）は元に戻せないので、書かれた文字をそのまま符号化する
    return encodeURIComponent(segment)
  }
}

/**
 * ブランド別ショップの旧 URL に対応する、公式ショップの URL を作る（入出力の例はファイルの先頭の表）
 * @param brand - 旧ショップのブランド
 * @param location - ショップの根元より後ろのパス・クエリ・ハッシュ
 * @returns 転送先の URL と、注文完了の画面かどうか
 */
export function legacyShopTarget(brand: ProductBrand, { pathInShop, search, hash }: LegacyShopLocation): LegacyShopTarget {
  // 1. パスを区切りごとに分ける（末尾のスラッシュなどでできる空の区切りは捨てる）
  const segments = pathInShop.split('/').filter(Boolean)
  // 2. 決まった画面かを調べるための区切りの並び（符号化を戻し、ルーターの照合と同じく大文字小文字を区別しない。
  //    %2F を含む 1 区切りが「order/complete」と一致しないよう、文字列に結合せず区切りのまま比べる）
  //    小文字にするのは ASCII の英大文字だけ（toLowerCase() だと、ケルビン記号 K（%E2%84%AA）が k になり、ルーターは商品 ID と見るのに
  //    checkout の転送になる誤りが起きるため）
  const decoded = segments.map((s) => safeDecode(s).replace(/[A-Z]/g, (c) => c.toLowerCase()))
  /** 区切りの並びが、指定した固定ページと一致するか */
  const is = (...names: string[]) => decoded.length === names.length && names.every((n, i) => decoded[i] === n)
  /** 一覧以外の画面で、元のまま付けるクエリとハッシュ */
  const suffix = `${search}${hash}`

  // 3. 一覧: そのブランドのチェックが入った状態で開く（元の brand は外し、残りのクエリを後ろに付ける）
  if (decoded.length === 0) {
    const rest = withoutBrand(search)
    return { to: `${officialShopBrandPath(brand)}${rest ? `&${rest}` : ''}${hash}`, isOrderComplete: false }
  }
  // 4. カート・購入手続き・注文完了: 公式の同じ画面へ
  if (is('cart')) return { to: `${OFFICIAL_SHOP_SCOPE.cartPath}${suffix}`, isOrderComplete: false }
  if (is('checkout')) return { to: `${OFFICIAL_SHOP_SCOPE.checkoutPath}${suffix}`, isOrderComplete: false }
  if (is('order', 'complete')) return { to: `${OFFICIAL_SHOP_SCOPE.completePath}${suffix}`, isOrderComplete: true }
  // 5. 残りは商品の ID として扱う（区切りが 2 つ以上ある知らない URL は、公式サイトの「ページが見つかりません」になる）
  return { to: `${OFFICIAL_SHOP_SCOPE.shopPath}/${segments.map(encodeSegment).join('/')}${suffix}`, isOrderComplete: false }
}
