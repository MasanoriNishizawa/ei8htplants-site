import { Navigate, Route, Routes, useLocation } from 'react-router-dom'
import { lazy, Suspense, useEffect } from 'react'
import BrandSiteLayout, { type BrandSiteConfig } from '../../components/layout/BrandSiteLayout'
import PageLoading from '../../components/loadError/PageLoading'
import { BRAND } from '../../lib/brand/brands'

// HUE のトップと読みものページは、必要になった時点で個別に読み込む
const Hue = lazy(() => import('../../pages/brands/hue/Hue'))
const HueEditorialPage = lazy(() => import('../../pages/brands/hue/HueEditorialPage'))


/**
 * 旧ショップ URL（/shop 系）を ei8htplants.com 上のこのブランドのショップへ転送する。
 * 1. 先頭の /shop を /hue/shop に置き換える
 * 2. クエリ・ハッシュを引き継いで window.location.replace で遷移する
 * 例: /shop/p-1?x=1 -> https://ei8htplants.com/hue/shop/p-1?x=1
 * @returns 転送中に表示する読み込み表示
 */
function ShopDomainRedirect() {
  /** 転送後も同じ商品・画面を開くための現在のパス・クエリ・ハッシュ */
  const { pathname, search, hash } = useLocation()
  useEffect(() => {
    // 1. 現在のパス（/shop...）の前にブランドのセグメントを付け、クエリ・ハッシュを引き継いだ転送先 URL を作る
    // 2. ブラウザー遷移（履歴を残さない replace）で ei8htplants.com へ移る
    window.location.replace(`https://ei8htplants.com/hue${pathname}${search}${hash}`)
  }, [pathname, search, hash])
  return <PageLoading />
}

/** HUE 専用ドメインで使うブランド名・ロゴ・ナビゲーションなどの表示設定 */
export const hueSite: BrandSiteConfig = {
  key: 'hue', name: BRAND.hue.name, descriptor: '植物と暮らす', descriptorEn: 'Live with plants',
  origin: 'https://huebyei8htplants.com', logo: BRAND.hue.logo,
  instagramUrl: BRAND.hue.instagramUrl, instagramHandle: BRAND.hue.instagramHandle,
  accent: '#947454', sections: [
    { href: '/about', label: 'About HUE', labelJa: 'HUEについて' },
    { href: '/choose', label: 'Choosing', labelJa: '一鉢の選び方' },
    { href: '/living', label: 'At home', labelJa: '植物のある部屋' },
    { href: 'https://ei8htplants.com/hue/shop', label: 'Shop', labelJa: 'ショップ' },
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
      {/* ショップは ei8htplants.com（/hue/shop 配下）に一本化した。旧 /shop 系 URL はパス・クエリを引き継いで転送する */}
      <Route path="shop/*" element={<ShopDomainRedirect />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Route>
  </Routes>
}
