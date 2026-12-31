import { Navigate, Route, Routes } from 'react-router-dom'
import { lazy, Suspense } from 'react'
import BrandSiteLayout, { type BrandSiteConfig } from '../../components/layout/BrandSiteLayout'
import PageLoading from '../../components/loadError/PageLoading'
import { ShopDomainRedirect } from '../../components/shop/LegacyShopRedirect'
import { BRAND } from '../../lib/brand/brands'
import { officialShopBrandPath } from '../../lib/shop/shopBrands'
import { ei8htPlantsSite } from '../ei8htplants/site'

// HUE のトップと読みものページは、必要になった時点で個別に読み込む
const Hue = lazy(() => import('../../pages/brands/hue/Hue'))
const HueEditorialPage = lazy(() => import('../../pages/brands/hue/HueEditorialPage'))


/** HUE 専用ドメインで使うブランド名・ロゴ・ナビゲーションなどの表示設定 */
export const hueSite: BrandSiteConfig = {
  key: 'hue', name: BRAND.hue.name, descriptor: '植物と暮らす', descriptorEn: 'Live with plants',
  origin: 'https://huebyei8htplants.com', logo: BRAND.hue.logo,
  instagramUrl: BRAND.hue.instagramUrl, instagramHandle: BRAND.hue.instagramHandle,
  accent: '#947454', sections: [
    { href: '/about', label: 'About HUE', labelJa: 'HUEについて' },
    { href: '/choose', label: 'Choosing', labelJa: '一鉢の選び方' },
    { href: '/living', label: 'At home', labelJa: '植物のある部屋' },
    // 公式ショップ（HUE のチェックが入った状態で開く。別のドメインなので絶対 URL）
    { href: `${ei8htPlantsSite.origin}${officialShopBrandPath('hue')}`, label: 'Shop', labelJa: 'ショップ' },
  ],
}

/**
 * HUE 専用ドメインのルートと共通レイアウトを描画し、ブランドページを独立したトップとして提供する。
 * @returns ブランド共通レイアウト内のページと、ショップの転送のルート定義
 */
export default function HueSite() {
  return <Routes>
    {/* ショップは ei8htplants.com の公式ショップに一本化した。/shop と配下は公式ショップへ転送する。
        計測が旧 URL の page_view を送らないよう、BrandSiteLayout の外に置く */}
    <Route path="shop/*" element={<ShopDomainRedirect brand="hue" />} />
    <Route element={<BrandSiteLayout site={hueSite} />}>
      <Route index element={<Suspense fallback={<PageLoading />}><Hue /></Suspense>} />
      <Route path="about" element={<Suspense fallback={<PageLoading />}><HueEditorialPage page="about" /></Suspense>} />
      <Route path="choose" element={<Suspense fallback={<PageLoading />}><HueEditorialPage page="choose" /></Suspense>} />
      <Route path="living" element={<Suspense fallback={<PageLoading />}><HueEditorialPage page="living" /></Suspense>} />
      <Route path="hue" element={<Navigate to="/" replace />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Route>
  </Routes>
}
