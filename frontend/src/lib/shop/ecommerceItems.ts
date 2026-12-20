/*
 * ショップの GA4 計測（lib/analytics.ts の trackEcommerce）に渡す商品の行を組み立てる共通の関数。
 * 商品ページ・ジャーナル記事・購入画面で同じ規則（商品 ID・名前・単価・数量・ブランドだけを渡す）を使うためにまとめている。
 * ここでは gtag を呼ばない。送信は必ず trackEcommerce を通す
 */
import type { Product, ProductBrand } from '../api/api'
import type { CartItem } from '../cart/cart'
import { trackEcommerce, type EcommerceItemInput } from '../analytics'

/**
 * 計測に付けるブランドを決める
 * 1. いま開いているブランド別ショップのブランドが、その商品の brands に含まれていればそれを使う
 * 2. 含まれない（公式ショップで開いた・ブランド外の商品）ときは、商品の 1 つ目のブランドを使う
 * @param product - 商品
 * @param scopeBrand - いま開いているブランド別ショップのブランド（公式ショップ・ジャーナルでは null）
 * @returns 付けるブランド。商品にブランドが無ければ undefined
 */
export function ecommerceBrandOf(product: Product, scopeBrand: ProductBrand | null): string | undefined {
  // 商品が属するブランドの一覧。古いデータで無い場合や、localStorage のカートに配列以外の壊れた値が
  // 残っている場合は空として扱う（includes が例外になり、購入の計測が丸ごと送られなくなるのを防ぐ）
  const brands: unknown[] = Array.isArray(product.brands) ? product.brands : []
  // 1. 開いているショップのブランドが商品に含まれるか
  if (scopeBrand && brands.includes(scopeBrand)) return scopeBrand
  // 2. 商品の 1 つ目のブランド
  return typeof brands[0] === 'string' ? brands[0] : undefined
}

/**
 * 商品 1 件を、GA4 の計測に渡す商品の行にする（商品の ID・名前・単価・数量・ブランドだけ）
 * @param product - 商品
 * @param quantity - 数量
 * @param scopeBrand - いま開いているブランド別ショップのブランド（公式ショップ・ジャーナルでは null）
 * @returns 計測に渡す商品の行
 */
export function toEcommerceItem(product: Product, quantity: number, scopeBrand: ProductBrand | null): EcommerceItemInput {
  return { id: product.id, name: product.name, price: product.price, quantity, brand: ecommerceBrandOf(product, scopeBrand) }
}

/**
 * カートの行を、GA4 の計測に渡す商品の行にする（お届け先・メモなどは入れない）
 * 1. 各行を toEcommerceItem で商品の行にする
 * 2. withName が false なら商品名を外す（localStorage に残っていた名前を、最新の情報で確かめられていないとき）
 * @param lines - カートの行
 * @param scopeBrand - いま開いているブランド別ショップのブランド（公式ショップでは null）
 * @param withName - 商品名を付けるか（既定は true）
 * @returns 計測に渡す商品の行
 */
export function cartToEcommerceItems(lines: CartItem[], scopeBrand: ProductBrand | null, withName = true): EcommerceItemInput[] {
  return lines.map((i) => {
    // 1. 商品の行
    const item = toEcommerceItem(i.product, i.quantity, scopeBrand)
    // 2. 名前を外す指定なら、名前の項目を除いた写しを返す
    if (withName) return item
    // 名前を除いた商品の行（ID・単価・数量・ブランドだけ）
    return { id: item.id, price: item.price, quantity: item.quantity, brand: item.brand }
  })
}

/**
 * カートに入れたときに、実際に増える数を計算する（カートの追加は在庫数が上限なので、すでにカートにある分を引く）
 * @param product - 追加する商品
 * @param requested - 追加しようとした数
 * @param inCart - 追加する前に、カートに入っていたその商品の数
 * @returns 実際に増える数（0 以下なら 0）
 */
export function addedQuantityOf(product: Product, requested: number, inCart: number): number {
  return Math.max(0, Math.min(requested, product.stock - inCart))
}

/**
 * カートへの追加（add_to_cart）を GA4 に送る。実際に増えた数が 1 以上のときだけ送る。
 * カートの state を更新する関数（setItems など）の中では呼ばない（React が更新関数を二度実行することがあり、二重に送られるため）。
 * カートの add を呼んだ後に、クリックの処理の中から呼ぶ
 * 1. 実際に増えた数を計算する
 * 2. 1 以上なら、value=単価×増えた数で送る（失敗は trackEcommerce の中で握りつぶされる）
 * @param product - 追加した商品
 * @param requested - 追加しようとした数
 * @param inCart - 追加する前に、カートに入っていたその商品の数
 * @param scopeBrand - いま開いているブランド別ショップのブランド（公式ショップ・ジャーナルでは null）
 * @returns なし
 */
export function trackAddToCart(product: Product, requested: number, inCart: number, scopeBrand: ProductBrand | null): void {
  // 1. 実際に増えた数
  const added = addedQuantityOf(product, requested, inCart)
  // 2. 増えたときだけ送る
  if (added > 0) trackEcommerce('add_to_cart', { items: [toEcommerceItem(product, added, scopeBrand)], value: product.price * added })
}

/**
 * お気に入り（ハート）の付け外しを GA4 に送る。ユーザーがハートを押したときの処理の中から呼ぶ（ページ表示・別タブの storage イベントからは呼ばない）。
 * 付けたときは推奨イベント add_to_wishlist、外したときは独自イベント remove_from_wishlist を、同じ形で送る。
 * 商品 ID はイベントのパラメータ product_id にも付ける（GA のカスタム ディメンションで商品ごとに数えるため）。名前・メールなど個人の情報は送らない。
 * 失敗は trackEcommerce の中で握りつぶされるので、画面は止まらない
 * 1. 付けた（added が true）か外したかでイベント名を決める
 * 2. 商品の行（数量 1）・価格・product_id を付けて送る
 * @param product - 付け外しした商品
 * @param added - 付けたなら true、外したなら false（useFavorites の toggle の戻り値をそのまま渡す）
 * @param scopeBrand - いま開いているブランド別ショップのブランド（公式ショップでは null）
 * @returns なし
 */
export function trackFavoriteToggle(product: Product, added: boolean, scopeBrand: ProductBrand | null): void {
  // 1. イベント名
  const name = added ? 'add_to_wishlist' : 'remove_from_wishlist'
  // 2. 送る
  trackEcommerce(name, { items: [toEcommerceItem(product, 1, scopeBrand)], value: product.price, productId: product.id })
}
