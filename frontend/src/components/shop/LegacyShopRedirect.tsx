import { useEffect } from 'react'
import { Navigate, useLocation } from 'react-router-dom'
import type { ProductBrand } from '../../lib/api/api'
import PageLoading from '../loadError/PageLoading'
import { legacyShopTarget, pathInShopOf, LEGACY_SHOP_BRANDS, type LegacyShopSlug } from '../../lib/shop/legacyShopRedirect'
import { ei8htPlantsSite } from '../../sites/ei8htplants/site'

/*
 * ブランド別ショップの旧 URL を公式ショップへ転送する部品。
 * どちらも、計測（Analytics）を持つレイアウトの外のルートに置く。中に置くと、旧 URL と公式 URL の両方で page_view が送られてしまう
 */

/**
 * 公式ドメインの旧ショップ URL（/hue/shop など）を、同じドメインの公式ショップへ転送する。画面には何も出さない
 * @param props.slug - 旧 URL の先頭のブランドのパス名（/hue/shop の「hue」）
 * @returns 転送先への置換ナビゲーション
 */
export function LegacyShopRedirect({ slug }: { slug: LegacyShopSlug }) {
  // 1. 今の URL から、ショップの根元（/hue/shop の 2 区切り）より後ろを取り出す（/h%75e のような符号化された書き方でも、文字数ではなく区切りの数で切る）
  /** 転送元のパス・クエリ・ハッシュと、履歴の state */
  const { pathname, search, hash, state } = useLocation()
  /** ショップの根元より後ろのパス */
  const pathInShop = pathInShopOf(pathname, 2)
  // 2. 公式ショップの URL を作る
  const { to, isOrderComplete } = legacyShopTarget(LEGACY_SHOP_BRANDS[slug], { pathInShop, search, hash })
  // 3. 履歴を置き換えて移る（replace が無いと、氏名・メールの入った注文完了の古い履歴が残る）。
  //    注文番号などの state を渡すのは、注文完了の画面だけ
  return <Navigate to={to} replace state={isOrderComplete ? state : undefined} />
}

/**
 * 独立ドメイン（habitatoides.com・huebyei8htplants.com）の /shop と配下を、ei8htplants.com の公式ショップへ転送する。
 * 別のドメインへ移るので、履歴の state は渡せない（注文完了は個人情報なしの表示になる）
 * 例: huebyei8htplants.com/shop/p-1?x=1 → https://ei8htplants.com/official/shop/p-1?x=1
 * @param props.brand - このドメインのブランド
 * @returns 転送中に表示する読み込み表示
 */
export function ShopDomainRedirect({ brand }: { brand: ProductBrand }) {
  /** 転送元のパス・クエリ・ハッシュ */
  const { pathname, search, hash } = useLocation()
  useEffect(() => {
    // 1. /shop より後ろのパスから、公式ショップの URL を作る
    const { to } = legacyShopTarget(brand, { pathInShop: pathInShopOf(pathname, 1), search, hash })
    // 2. 履歴を残さずに ei8htplants.com へ移る
    window.location.replace(`${ei8htPlantsSite.origin}${to}`)
  }, [brand, pathname, search, hash])
  return <PageLoading />
}
