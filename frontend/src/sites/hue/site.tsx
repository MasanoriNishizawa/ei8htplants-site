import { Navigate, Route, Routes } from 'react-router-dom'
import { lazy, Suspense } from 'react'
import BrandSiteLayout, { type BrandSiteConfig } from '../../components/layout/BrandSiteLayout'
import PageLoading from '../../components/loadError/PageLoading'
import { ShopScopeRoute, HUE_SHOP_SCOPE } from '../../lib/shop/shopScope'
import { BRAND } from '../../lib/brand/brands'

// HUE のトップと読みものページは、必要になった時点で個別に読み込む
const Hue = lazy(() => import('../../pages/brands/hue/Hue'))
const HueEditorialPage = lazy(() => import('../../pages/brands/hue/HueEditorialPage'))

// ブランド別ショップの画面（公式ショップと同じ部品を、ブランドのスコープで使う）
const Shop = lazy(() => import('../../pages/shop/Shop'))
const ShopProduct = lazy(() => import('../../pages/shop/ShopProduct'))
const Checkout = lazy(() => import('../../pages/shop/Checkout'))
const OrderComplete = lazy(() => import('../../pages/shop/OrderComplete'))

/** HUE 専用ドメインで使うブランド名・ロゴ・ナビゲーションなどの表示設定 */
export const hueSite: BrandSiteConfig = {
  key: 'hue', name: BRAND.hue.name, descriptor: '植物と暮らす', descriptorEn: 'Live with plants',
  origin: 'https://huebyei8htplants.com', logo: BRAND.hue.logo,
  instagramUrl: BRAND.hue.instagramUrl, instagramHandle: BRAND.hue.instagramHandle,
  accent: '#947454', sections: [
    { href: '/about', label: 'About HUE', labelJa: 'HUEについて' },
    { href: '/choose', label: 'Choosing', labelJa: '一鉢の選び方' },
    { href: '/living', label: 'At home', labelJa: '植物のある部屋' },
    { href: '/shop', label: 'Shop', labelJa: 'ショップ' },
  ],
}

/**
 * HUE 専用ドメインのルートと共通レイアウトを描画し、ブランドページを独立したトップとして提供する。
 * @returns ブランド共通レイアウト内のルート定義
 */
export default function HueSite() {
  return <Routes>
    <Route element={<BrandSiteLayout site={hueSite} />}>
      <Route index element={<Suspense fallback={<PageLoading />}><Hue /></Suspense>} />
      <Route path="about" element={<Suspense fallback={<PageLoading />}><HueEditorialPage page="about" /></Suspense>} />
      <Route path="choose" element={<Suspense fallback={<PageLoading />}><HueEditorialPage page="choose" /></Suspense>} />
      <Route path="living" element={<Suspense fallback={<PageLoading />}><HueEditorialPage page="living" /></Suspense>} />
      <Route path="hue" element={<Navigate to="/" replace />} />
      {/* ブランドのショップ。商品の取得・カート・購入手続き・完了までこのドメインの中で閉じる */}
      <Route element={<ShopScopeRoute scope={HUE_SHOP_SCOPE} />}>
        <Route path="shop" element={<Suspense fallback={<PageLoading />}><Shop /></Suspense>} />
        <Route path="shop/checkout" element={<Suspense fallback={<PageLoading />}><Checkout /></Suspense>} />
        <Route path="shop/order/complete" element={<Suspense fallback={<PageLoading />}><OrderComplete /></Suspense>} />
        <Route path="shop/:id" element={<Suspense fallback={<PageLoading />}><ShopProduct /></Suspense>} />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Route>
  </Routes>
}
