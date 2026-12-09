import { Navigate, Route, Routes } from 'react-router-dom'
import { lazy, Suspense, useEffect } from 'react'
import BrandSiteLayout, { type BrandSiteConfig } from '../../components/layout/BrandSiteLayout'
import PageLoading from '../../components/loadError/PageLoading'
import { ShopScopeRoute, HABITAT_OIDES_SHOP_SCOPE } from '../../lib/shop/shopScope'
import { BRAND } from '../../lib/brand/brands'

// 各ページを必要になった時点で読み込み、ブランドサイトの初期表示を軽くする
const HabitatOides = lazy(() => import('../../pages/brands/habitat-oides/HabitatOides'))
const HabitatOidesWorkshop = lazy(() => import('../../pages/brands/habitat-oides/HabitatOidesWorkshop'))
const Collaborations = lazy(() => import('../../pages/Collaborations'))

// ブランド別ショップの画面（公式ショップと同じ部品を、ブランドのスコープで使う）
const Shop = lazy(() => import('../../pages/shop/Shop'))
const ShopProduct = lazy(() => import('../../pages/shop/ShopProduct'))
const Checkout = lazy(() => import('../../pages/shop/Checkout'))
const OrderComplete = lazy(() => import('../../pages/shop/OrderComplete'))

/**
 * Habitat Oides ドメイン上の旧 HUE パスを HUE の専用ドメインへ転送する。
 * @returns 転送中に表示する読み込み表示
 */
function HueDomainRedirect() {
  // 1. 専用ドメインのトップへブラウザー遷移する
  useEffect(() => {
    window.location.replace('https://huebyei8htplants.com/')
  }, [])
  return <PageLoading />
}

/**
 * Habitat Oides 専用ドメインのブランド表示設定。
 * BrandSiteLayout がヘッダー・フッター・メタ情報を組み立てる際に参照する。
 */
export const habitatOidesSite: BrandSiteConfig = {
  /** サイト分岐やブランド固有の CSS クラスに使う識別子 */
  key: 'habitat-oides',
  /** ヘッダーやメタ情報に表示するブランド名 */
  name: BRAND.habitatOides.name,
  /** 日本語サイトでブランド名の下に表示する説明 */
  descriptor: '植物の景色を仕立てる',
  /** 英語サイトでブランド名の下に表示する説明 */
  descriptorEn: 'Shape a living landscape',
  /** canonical URL と共有メタ情報に使う専用ドメイン */
  origin: 'https://habitatoides.com',
  /** ヘッダーに表示するブランドロゴ */
  logo: BRAND.habitatOides.logo,
  /** 共通ヘッダーとフッターに表示する SNS 情報 */
  instagramUrl: BRAND.habitatOides.instagramUrl,
  /** Instagram リンクの横に表示するアカウント名 */
  instagramHandle: BRAND.habitatOides.instagramHandle,
  /** Habitat Oides のリンクやアクセントに使うテーマ色 */
  accent: '#304c9b',
  /** 共通ヘッダーに表示するトップページ内外の案内リンク */
  sections: [
    // トップページ内の各セクションと、独立したワークショップ・事例ページへのナビゲーション
    { href: '/#world', label: 'Concept', labelJa: '世界観' },
    { href: '/#workshop', label: 'Workshop', labelJa: 'ワークショップ' },
    { href: '/collaborations', label: 'Collaboration', labelJa: 'コラボレーション' },
    // ブランドのショップ
    { href: '/shop', label: 'Shop', labelJa: 'ショップ' },
  ],
}

/**
 * Habitat Oides 専用ドメインのルートと共通レイアウトを描画し、既存 URL からの訪問者を案内する。
 * @returns ブランド共通レイアウト内のルート定義
 */
export default function HabitatOidesSite() {
  return <Routes>
    <Route element={<BrandSiteLayout site={habitatOidesSite} />}>
      <Route index element={<Suspense fallback={<PageLoading />}><HabitatOides /></Suspense>} />
      <Route path="workshop" element={<Suspense fallback={<PageLoading />}><HabitatOidesWorkshop /></Suspense>} />
      <Route path="collaborations" element={<Suspense fallback={<PageLoading />}><Collaborations /></Suspense>} />
      <Route path="hue/*" element={<HueDomainRedirect />} />
      <Route path="habitatoides" element={<Navigate to="/" replace />} />
      <Route path="habitatoides/workshop" element={<Navigate to="/workshop" replace />} />
      {/* ブランドのショップ。商品の取得・カート・購入手続き・完了までこのドメインの中で閉じる */}
      <Route element={<ShopScopeRoute scope={HABITAT_OIDES_SHOP_SCOPE} />}>
        <Route path="shop" element={<Suspense fallback={<PageLoading />}><Shop /></Suspense>} />
        <Route path="shop/checkout" element={<Suspense fallback={<PageLoading />}><Checkout /></Suspense>} />
        <Route path="shop/order/complete" element={<Suspense fallback={<PageLoading />}><OrderComplete /></Suspense>} />
        <Route path="shop/:id" element={<Suspense fallback={<PageLoading />}><ShopProduct /></Suspense>} />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Route>
  </Routes>
}
