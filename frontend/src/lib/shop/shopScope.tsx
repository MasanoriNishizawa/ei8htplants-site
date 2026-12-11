import { createContext, useContext, useMemo } from 'react'
import { Outlet } from 'react-router-dom'
import type { ProductBrand } from '../api/api'
import { BRAND_SITE_URLS } from '../brand/siteHost'

/**
 * ショップ画面（一覧・商品詳細・チェックアウト・注文完了）が「どのブランドの店として」
 * 動いているかと、画面内のリンク・遷移先のパスをまとめた値。
 * 同じ Shop / ShopProduct / Checkout / OrderComplete を、公式ショップとブランド別ショップで共有するために使う。
 */
export interface ShopScope {
  /** 商品をこのブランドに絞るか。null は絞らない（公式ショップ。全ブランドの商品を出す） */
  brand: ProductBrand | null
  /** ショップ一覧のパス */
  shopPath: string
  /** カート（内容の確認・削除。購入手続きの前に開く）のパス */
  cartPath: string
  /** チェックアウト（購入手続き）のパス */
  checkoutPath: string
  /** 注文完了のパス */
  completePath: string
  /** シェアボタンに添えるショップ名（共有文言に使う） */
  shareLabel: string
  /** お問い合わせが別ドメインにあるか。ショップを ei8htplants.com に一本化したため、現在は全スコープで false（<a href> で開く分岐は残してある） */
  contactExternal: boolean
  /** お問い合わせページの URL またはパス */
  contactUrl: string
  /** ショップ一覧にジャーナル記事（公式ショップ専用の読みもの）を出すか */
  showJournal: boolean
  /** 画面の見出しに使うショップ名（PageMeta・共有文言用） */
  shopName: string
  /** トップへ戻るリンクの行き先。homeExternal が true のときは絶対 URL（ブランドの専用ドメインの正規 URL） */
  homePath: string
  /** トップが別ドメイン（ブランドの専用ドメイン）にあるか。true なら <a href> で直接移動する（ei8htplants.com 上の /habitatoides・/hue 経由の 301 を避ける） */
  homeExternal: boolean
}

/** 公式ショップ（/official/shop。全ブランドの商品）の値。Provider が無い場所の既定値にもなる */
export const OFFICIAL_SHOP_SCOPE: ShopScope = {
  brand: null,
  shopPath: '/official/shop',
  cartPath: '/official/cart',
  checkoutPath: '/official/checkout',
  completePath: '/official/order/complete',
  shareLabel: 'ei8ht plants Shop',
  contactExternal: false,
  contactUrl: '/official/contact',
  showJournal: true,
  shopName: 'ei8ht plants',
  homePath: '/',
  homeExternal: false,
}

/** ei8ht plants ブランドのショップ（ei8htplants.com/ei8htplants/shop）の値。購入手続きもブランドのパス配下に置き、戻り先がブランドの中で閉じるようにする */
export const EI8HTPLANTS_SHOP_SCOPE: ShopScope = {
  ...OFFICIAL_SHOP_SCOPE,
  brand: 'ei8htplants',
  shopPath: '/ei8htplants/shop',
  cartPath: '/ei8htplants/shop/cart',
  checkoutPath: '/ei8htplants/shop/checkout',
  completePath: '/ei8htplants/shop/order/complete',
  showJournal: false,
  homePath: '/ei8htplants',
}

/** Habitat Oides のショップ（ei8htplants.com/habitatoides/shop）の値。カートを全ブランドで共有するため ei8htplants.com に一本化しており、お問い合わせも同じドメインの中で開く */
export const HABITAT_OIDES_SHOP_SCOPE: ShopScope = {
  ...OFFICIAL_SHOP_SCOPE,
  brand: 'habitat-oides',
  shopPath: '/habitatoides/shop',
  cartPath: '/habitatoides/shop/cart',
  checkoutPath: '/habitatoides/shop/checkout',
  completePath: '/habitatoides/shop/order/complete',
  shareLabel: 'Habitat Oides Shop',
  showJournal: false,
  shopName: 'Habitat Oides',
  homePath: BRAND_SITE_URLS['habitat-oides'],
  homeExternal: true,
}

/** HUE のショップ（ei8htplants.com/hue/shop）の値。Habitat Oides と同じ作りで、パスだけ /hue 配下 */
export const HUE_SHOP_SCOPE: ShopScope = {
  ...OFFICIAL_SHOP_SCOPE,
  brand: 'hue',
  shopPath: '/hue/shop',
  cartPath: '/hue/shop/cart',
  checkoutPath: '/hue/shop/checkout',
  completePath: '/hue/shop/order/complete',
  shareLabel: 'HUE by ei8ht plants Shop',
  showJournal: false,
  shopName: 'HUE by ei8ht plants',
  homePath: BRAND_SITE_URLS.hue,
  homeExternal: true,
}

/** ショップのスコープを子の画面へ渡す Context（既定は公式ショップ） */
const ShopScopeContext = createContext<ShopScope>(OFFICIAL_SHOP_SCOPE)

/**
 * 現在のショップのスコープ（ブランド・各遷移先のパス）を取り出す。
 * @returns ShopScope。Provider の外では公式ショップの値
 */
export function useShopScope(): ShopScope {
  return useContext(ShopScopeContext)
}

/**
 * 子ルートにショップのスコープを渡すレイアウトルート用の部品。
 * 1. 渡された scope を Context に入れる
 * 2. 子ルートの画面を Outlet で描画する
 * @param props.scope - 子の画面に渡すショップのスコープ
 * @returns スコープを持った子ルートの画面
 */
export function ShopScopeRoute({ scope }: { scope: ShopScope }) {
  // 同じ scope なら Context の値を作り直さない（無駄な再描画を避ける）
  const value = useMemo(() => scope, [scope])
  return (
    <ShopScopeContext.Provider value={value}>
      <Outlet />
    </ShopScopeContext.Provider>
  )
}
