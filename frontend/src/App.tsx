import { BrowserRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom'
import { useEffect, lazy, Suspense } from 'react'
import { CartProvider } from './lib/cart/cart'
import { LangProvider } from './lib/lang/lang'
import Layout from './components/layout/Layout'
import StoreLayout from './components/layout/StoreLayout'
import { ShopScopeRoute, EI8HTPLANTS_SHOP_SCOPE, HABITAT_OIDES_SHOP_SCOPE, HUE_SHOP_SCOPE } from './lib/shop/shopScope'
import PageLoading from './components/loadError/PageLoading'
import LoadErrorBoundary from './components/loadError/LoadErrorBoundary'
import Home from './pages/home/Home'
import { adminPageLoaders } from './pages/admin/pageEditor/adminPages'
import { siteForHost, BRAND_SITE_URLS } from './lib/brand/siteHost'
import { MEMBERS_ENABLED } from './lib/member/memberConfig'

/**
 * ページ遷移時にスクロール位置をトップに戻すユーティリティコンポーネント（画面には何も出さない）
 * @returns null
 */
function ScrollToTop() {
  // 今のページのパス（クエリだけが変わったときは戻さない）
  const { pathname } = useLocation()
  // パス変更のたびにスクロールをリセット
  useEffect(() => { window.scrollTo(0, 0) }, [pathname])
  return null
}

/*
 * 画面ごとの読み込み（コード分割）
 * トップ（Home）とレイアウト・計測など全ページで使う部品は通常の import で最初に読み、
 * それ以外のページは React.lazy で「そのページを開いたときに」別ファイルとして読み込む。
 * 管理画面（AdminLayout と /admin 以下の全ページ）も別ファイルになり、公開サイトの訪問者は管理画面のプログラムを読み込まない
 */

// 公開サイト（ブランドサイト・ショップ）のページ
const Events = lazy(() => import('./pages/events/Events'))
const Gallery = lazy(() => import('./pages/Gallery'))
const Concept = lazy(() => import('./pages/Concept'))
const Contact = lazy(() => import('./pages/Contact'))
const Stockists = lazy(() => import('./pages/Stockists'))
const Collaborations = lazy(() => import('./pages/Collaborations'))
const Ei8htPlants = lazy(() => import('./pages/brands/ei8htplants/Ei8htPlants'))
const Ei8htPlantsAbout = lazy(() => import('./pages/brands/ei8htplants/Ei8htPlantsAbout'))
const Ei8htPlantsPlants = lazy(() => import('./pages/brands/ei8htplants/Ei8htPlantsPlants'))
const OurBrands = lazy(() => import('./pages/OurBrands'))
const Reserve = lazy(() => import('./pages/reserve/Reserve'))
const CancelReservation = lazy(() => import('./pages/reserve/CancelReservation'))
const Shop = lazy(() => import('./pages/shop/Shop'))
const ShopProduct = lazy(() => import('./pages/shop/ShopProduct'))
const Cart = lazy(() => import('./pages/shop/Cart'))
const Checkout = lazy(() => import('./pages/shop/Checkout'))
const OrderComplete = lazy(() => import('./pages/shop/OrderComplete'))
const RestockConfirm = lazy(() => import('./pages/shop/RestockConfirm'))

// 会員（お客様）の画面（/member 以下）。公開フラグ VITE_MEMBERS_ENABLED が 'true' のときだけルートを作る
const MemberArea = lazy(() => import('./pages/member/MemberArea'))
const MemberHome = lazy(() => import('./pages/member/MemberHome'))
const MemberLogin = lazy(() => import('./pages/member/MemberLogin'))
const MemberRegister = lazy(() => import('./pages/member/MemberRegister'))
const MemberForgotPassword = lazy(() => import('./pages/member/MemberForgotPassword'))
const MemberAuthConfirm = lazy(() => import('./pages/member/MemberAuthConfirm'))
const MemberAuthResetPassword = lazy(() => import('./pages/member/MemberAuthResetPassword'))
const MemberProfileEdit = lazy(() => import('./pages/member/MemberProfileEdit'))
const MemberOrders = lazy(() => import('./pages/member/MemberOrders'))
const MemberOrderDetail = lazy(() => import('./pages/member/MemberOrderDetail'))
const MemberCard = lazy(() => import('./pages/member/MemberCard'))
const MemberWithdraw = lazy(() => import('./pages/member/MemberWithdraw'))
const MemberWithdrawn = lazy(() => import('./pages/member/MemberWithdrawn'))

// 管理画面（/admin 以下）のレイアウトとページ。ページを読み込む関数は先読みと共用するため adminPages.ts にまとめている
const AdminLayout = lazy(() => import('./pages/admin/layout/AdminLayout'))
const AdminDashboard = lazy(adminPageLoaders.Dashboard)
const AdminEvents = lazy(adminPageLoaders.Events)
const AdminEventForm = lazy(adminPageLoaders.EventForm)
const AdminEventApplications = lazy(adminPageLoaders.EventApplications)
const AdminGallery = lazy(adminPageLoaders.Gallery)
const AdminStockists = lazy(adminPageLoaders.Stockists)
const AdminReservations = lazy(adminPageLoaders.Reservations)
const AdminCollaborations = lazy(adminPageLoaders.Collaborations)
const AdminContacts = lazy(adminPageLoaders.Contacts)
const AdminEventFinance = lazy(adminPageLoaders.EventFinance)
const AdminEventReservations = lazy(adminPageLoaders.EventReservations)
const AdminEventSite = lazy(adminPageLoaders.AdminEventSite)
const AdminProducts = lazy(adminPageLoaders.Products)
const AdminOrders = lazy(adminPageLoaders.Orders)
const AdminMembers = lazy(adminPageLoaders.Members)
const AdminMemberDetail = lazy(adminPageLoaders.MemberDetail)
const AdminVenuePoints = lazy(adminPageLoaders.VenuePoints)
const AdminShippingRates = lazy(adminPageLoaders.ShippingRates)
const AdminArticles = lazy(adminPageLoaders.Articles)
const AdminPr = lazy(adminPageLoaders.Pr)
const AdminFinances = lazy(adminPageLoaders.Finances)
const PriceCalc = lazy(adminPageLoaders.PriceCalc)
const AdminPotArtists = lazy(adminPageLoaders.AdminPotArtists)
const AdminMedia = lazy(adminPageLoaders.AdminMedia)
const AdminPageEditor = lazy(adminPageLoaders.PageEditor)
const AdminPagePreview = lazy(adminPageLoaders.PagePreview)
const AdminDocs = lazy(adminPageLoaders.AdminDocs)
const AdminChatQA = lazy(adminPageLoaders.AdminChatQA)
const AdminChatLogs = lazy(adminPageLoaders.AdminChatLogs)
const AdminHelperPayment = lazy(adminPageLoaders.AdminHelperPayment)
const AdminWsSummary = lazy(adminPageLoaders.AdminWsSummary)
const AdminEventAdminInfo = lazy(adminPageLoaders.EventAdminInfo)
const AdminEventAdminInfoView = lazy(adminPageLoaders.EventAdminInfoView)
const AdminEventImages = lazy(adminPageLoaders.EventImages)
const AdminNotFound = lazy(adminPageLoaders.NotFound)

// 公開サイトのその他のページ（チャット・メディア・ジャーナル・イベントページ・規約）
const Chat = lazy(() => import('./pages/chat/Chat'))
const Media = lazy(() => import('./pages/Media'))
const Journal = lazy(() => import('./pages/journal/Journal'))
const JournalArticle = lazy(() => import('./pages/journal/JournalArticle'))
const EventSite = lazy(() => import('./pages/events/EventSite'))
const LegalPage = lazy(() => import('./pages/LegalPage'))
const ShippingTable = lazy(() => import('./pages/ShippingTable'))
const PrivacyPolicy = lazy(() => import('./pages/PrivacyPolicy'))
const MemberTerms = lazy(() => import('./pages/MemberTerms'))
// 存在しない URL 用のページ
const NotFound = lazy(() => import('./pages/NotFound'))
const HabitatOidesSite = lazy(() => import('./sites/habitat-oides/site'))
const HueSite = lazy(() => import('./sites/hue/site'))

/**
 * ブランド専用ドメインで管理画面を開いた場合、管理画面のある既存ドメインへ URL を転送する。
 * @returns 転送中の読み込み表示
 */
function AdminDomainRedirect() {
  /** 転送後も同じページ位置を保つための現在のパス・クエリ・ハッシュ */
  const { pathname, search, hash } = useLocation()
  useEffect(() => {
    window.location.replace(`https://ei8htplants.com${pathname}${search}${hash}`)
  }, [pathname, search, hash])
  return <PageLoading />
}

/**
 * ei8htplants.com 上で開かれた Habitat Oides・HUE のページを、それぞれの専用ドメイン（habitatoides.com・huebyei8htplants.com）へ転送する。
 * サーバー側の 301 を通らない場合（PWA のサービスワーカー・サイト内の遷移）でも公式ドメインに残さないための保険。
 * クエリとハッシュは引き継ぐ。
 * @param props.brand - 転送先のブランド（'habitat-oides' か 'hue'）。省略すると Habitat Oides
 * @param props.toPath - 専用ドメイン上の転送先パス（トップは '/'、Habitat Oides のワークショップは '/workshop'）
 * @returns 転送中の読み込み表示
 */
function MovedToBrandSiteRedirect({ toPath, brand = 'habitat-oides' }: { toPath: string; brand?: 'habitat-oides' | 'hue' }) {
  /** 転送時に引き継ぐクエリ・ハッシュ */
  const { search, hash } = useLocation()
  useEffect(() => {
    // 1. 専用ドメインの URL（末尾スラッシュ無しのオリジン + パス）を組み立てる
    // 2. 履歴を残さず置き換えて転送する
    const target = `${BRAND_SITE_URLS[brand].replace(/\/$/, '')}${toPath}${search}${hash}`
    window.location.replace(target)
  }, [brand, toPath, search, hash])
  return <PageLoading />
}

/**
 * 古い公開 URL を `/official` 配下へ移し、クエリ（イベント切替・予約 ID）とハッシュを保つ。
 * @returns 転送先への置換ナビゲーション
 */
function LegacyOfficialRedirect() {
  /** `/official` に引き継ぐ転送元のパス・クエリ・ハッシュ */
  const { pathname, search, hash } = useLocation()
  return <Navigate to={`/official${pathname}${search}${hash}`} replace />
}

/** PreservingRedirect の引数 */
interface PreservingRedirectProps {
  /** 転送先のパス（クエリ・ハッシュは含めない。例: `/ei8htplants/about`） */
  to: string
}

/**
 * 古い公開 URL を新しいパスへ転送する。クエリとハッシュは転送元のものをそのまま引き継ぐ。
 * 用途: `/official` → `/`、`/about` → `/ei8htplants/about`、`/plants` → `/ei8htplants/plants`
 * @param props.to - 転送先のパス（クエリ・ハッシュなし）
 * @returns 転送先への置換ナビゲーション
 */
function PreservingRedirect({ to }: PreservingRedirectProps) {
  // 1. 転送元のクエリとハッシュを取り出す（パスは転送先 to に置き換えるので使わない）
  /** 引き継ぐ転送元のクエリ・ハッシュ */
  const { search, hash } = useLocation()
  // 2. 履歴を置き換えて（戻るボタンで転送元に戻らないように）転送先へ移る
  return <Navigate to={`${to}${search}${hash}`} replace />
}

/**
 * アプリ全体のルーティング定義。言語・カートの Context を最上位で提供する
 * @returns アプリ全体
 */
export default function App() {
  /** ブランド専用ドメインか公式サイトかを分ける現在のホスト設定 */
  const site = siteForHost(window.location.hostname)
  return (
    <LangProvider>
    {/* 分けたファイルの読み込み失敗などで画面全体が真っ白にならないよう、案内と再読み込みボタンに切り替える境界。
        案内を日英で出すため LangProvider の内側に置く */}
    <LoadErrorBoundary>
    <CartProvider>
      <BrowserRouter>
        <ScrollToTop />
        {/* いちばん外側の読み込み中表示。各レイアウトの中にも Suspense があるので、ここが出るのは
            管理画面のレイアウト（AdminLayout）自体を最初に読み込むあいだだけ */}
        <Suspense fallback={<PageLoading />}>
        <Routes>
          {site.key === 'habitat-oides' ? <>
            <Route path="/admin" element={<AdminDomainRedirect />} />
            <Route path="/admin/*" element={<AdminDomainRedirect />} />
            <Route path="/*" element={<HabitatOidesSite />} />
          </> : site.key === 'hue' ? <>
            <Route path="/admin" element={<AdminDomainRedirect />} />
            <Route path="/admin/*" element={<AdminDomainRedirect />} />
            <Route path="/*" element={<HueSite />} />
          </> : <>
          {/* 公開ページ（大きいヘッダー・フッター・チャットボタン付き） */}
          <Route element={<Layout />}>
            {/* ei8ht plants のブランドページは /ei8htplants 配下に置く（/ は会社の公式ホーム） */}
            <Route path="/ei8htplants" element={<Ei8htPlants />} />
            <Route path="/ei8htplants/about" element={<Ei8htPlantsAbout />} />
            <Route path="/ei8htplants/plants" element={<Ei8htPlantsPlants />} />
            {/* ei8ht plants ブランドのショップ（ブランドの商品だけ。購入手続き・完了もブランドのパス配下。既存の /official/checkout 等は別に残す） */}
            <Route element={<ShopScopeRoute scope={EI8HTPLANTS_SHOP_SCOPE} />}>
              <Route path="/ei8htplants/shop" element={<Shop />} />
              <Route path="/ei8htplants/shop/cart" element={<Cart />} />
              <Route path="/ei8htplants/shop/checkout" element={<Checkout />} />
              <Route path="/ei8htplants/shop/order/complete" element={<OrderComplete />} />
              <Route path="/ei8htplants/shop/:id" element={<ShopProduct />} />
            </Route>
            <Route path="/habitatoides" element={<MovedToBrandSiteRedirect toPath="/" />} />
            <Route path="/habitatoides/workshop" element={<MovedToBrandSiteRedirect toPath="/workshop" />} />
            {/* Habitat Oides のショップ（カートを全ブランドで共有するため ei8htplants.com に置く。checkout・order/complete を :id より先に定義） */}
            <Route element={<ShopScopeRoute scope={HABITAT_OIDES_SHOP_SCOPE} />}>
              <Route path="/habitatoides/shop" element={<Shop />} />
              <Route path="/habitatoides/shop/cart" element={<Cart />} />
              <Route path="/habitatoides/shop/checkout" element={<Checkout />} />
              <Route path="/habitatoides/shop/order/complete" element={<OrderComplete />} />
              <Route path="/habitatoides/shop/:id" element={<ShopProduct />} />
            </Route>
            <Route path="/hue" element={<MovedToBrandSiteRedirect brand="hue" toPath="/" />} />
            {/* HUE のショップ（Habitat Oides と同じ作り） */}
            <Route element={<ShopScopeRoute scope={HUE_SHOP_SCOPE} />}>
              <Route path="/hue/shop" element={<Shop />} />
              <Route path="/hue/shop/cart" element={<Cart />} />
              <Route path="/hue/shop/checkout" element={<Checkout />} />
              <Route path="/hue/shop/order/complete" element={<OrderComplete />} />
              <Route path="/hue/shop/:id" element={<ShopProduct />} />
            </Route>

            {/* 公式サイトのホームは /。それ以外のページは /official 配下にまとめる（予約メールのリンクなどを守るため） */}
            <Route path="/" element={<Home />} />
            {/* 旧公式ホーム /official は / へ転送する（/official/xxx は下のとおり残す） */}
            <Route path="/official" element={<PreservingRedirect to="/" />} />
            <Route path="/official/brands" element={<OurBrands />} />
            <Route path="/official/events" element={<Events />} />
            <Route path="/official/events/:id" element={<EventSite />} />
            <Route path="/official/gallery" element={<Gallery />} />
            <Route path="/official/concept" element={<Concept />} />
            <Route path="/official/contact" element={<Contact />} />
            <Route path="/official/stockists" element={<Stockists />} />
            <Route path="/official/collaborations" element={<Collaborations />} />
            <Route path="/official/media" element={<Media />} />
            <Route path="/official/legal" element={<LegalPage />} />
            <Route path="/official/shipping" element={<ShippingTable />} />
            <Route path="/official/privacy" element={<PrivacyPolicy />} />
            {/* 会員規約（ページ自体は常に開ける。フッターのリンクは会員機能が有効なときだけ） */}
            <Route path="/official/member-terms" element={<MemberTerms />} />
            <Route path="/official/chat" element={<Chat />} />
            <Route path="/official/reserve" element={<Reserve />} />
            <Route path="/official/cancel" element={<CancelReservation />} />

            {/* 旧URLからの転送。既存リンク・予約メールを引き続き使えるようにする */}
            {['brands', 'events', 'gallery', 'concept', 'contact', 'stockists', 'collaborations', 'media', 'legal', 'privacy', 'chat', 'reserve', 'cancel'].map((path) => (
              <Route key={path} path={`/${path}/*`} element={<LegacyOfficialRedirect />} />
            ))}
            {/* 旧ブランドページ /about・/plants は /ei8htplants 配下へ転送する */}
            <Route path="/about" element={<PreservingRedirect to="/ei8htplants/about" />} />
            <Route path="/plants" element={<PreservingRedirect to="/ei8htplants/plants" />} />
            {/* どのページにも当たらない URL は「ページが見つかりません」（公開サイトのレイアウトの中に出す） */}
            <Route path="*" element={<NotFound />} />
          </Route>
          {/* ショップ・ジャーナル側のページ（コンパクトなヘッダー） */}
          <Route element={<StoreLayout />}>
            <Route path="/official/shop" element={<Shop />} />
            <Route path="/official/shop/:id" element={<ShopProduct />} />
            <Route path="/official/journal" element={<Journal />} />
            <Route path="/official/journal/:id" element={<JournalArticle />} />
            <Route path="/official/cart" element={<Cart />} />
            <Route path="/official/checkout" element={<Checkout />} />
            <Route path="/official/order/complete" element={<OrderComplete />} />
            <Route path="/official/restock-confirm" element={<RestockConfirm />} />
            {['shop', 'journal', 'checkout', 'order'].map((path) => (
              <Route key={path} path={`/${path}/*`} element={<LegacyOfficialRedirect />} />
            ))}
            {/* 会員（お客様）の画面。公開フラグが無いときはルートを作らず、/member/... は公開サイトの 404 になる */}
            {MEMBERS_ENABLED && <>
              {/* ログインが要らない画面（ログイン・登録・再設定・認証コールバック・退会の完了） */}
              <Route path="/member/login" element={<MemberLogin />} />
              <Route path="/member/register" element={<MemberRegister />} />
              <Route path="/member/forgot-password" element={<MemberForgotPassword />} />
              {/* 認証コールバック（URL にトークンが付いて戻る。GA を読み込まない） */}
              <Route path="/member/auth/confirm" element={<MemberAuthConfirm />} />
              <Route path="/member/auth/reset-password" element={<MemberAuthResetPassword />} />
              <Route path="/member/withdrawn" element={<MemberWithdrawn />} />
              {/* ログインが必要な画面（MemberArea がログインと会員情報を確かめてから出す） */}
              <Route element={<MemberArea />}>
                <Route path="/member" element={<MemberHome />} />
                <Route path="/member/profile" element={<MemberProfileEdit />} />
                <Route path="/member/orders" element={<MemberOrders />} />
                <Route path="/member/orders/:orderId" element={<MemberOrderDetail />} />
                <Route path="/member/card" element={<MemberCard />} />
                <Route path="/member/withdraw" element={<MemberWithdraw />} />
              </Route>
            </>}
          </Route>
          {/* 管理画面（ログインが必要。AdminLayout がログイン画面とサイドメニューを出す） */}
          <Route path="/admin" element={<AdminLayout />}>
            <Route index element={<AdminDashboard />} />
            <Route path="events" element={<AdminEvents />} />
            <Route path="events/new" element={<AdminEventForm />} />
            <Route path="events/:id/edit" element={<AdminEventForm />} />
            <Route path="event-applications" element={<AdminEventApplications />} />
            <Route path="events/:id/finances" element={<AdminEventFinance />} />
            <Route path="events/:id/reservations" element={<AdminEventReservations />} />
            <Route path="events/:id/site" element={<AdminEventSite />} />
            {/* 管理情報: 確認画面と、その「編集」ボタンから開く編集画面 */}
            <Route path="events/:id/admin-info" element={<AdminEventAdminInfoView />} />
            <Route path="events/:id/admin-info/edit" element={<AdminEventAdminInfo />} />
            <Route path="events/:id/images" element={<AdminEventImages />} />
            <Route path="gallery" element={<AdminGallery />} />
            <Route path="stockists" element={<AdminStockists />} />
            <Route path="reservations" element={<AdminReservations />} />
            <Route path="collaborations" element={<AdminCollaborations />} />
            <Route path="contacts" element={<AdminContacts />} />
            <Route path="products" element={<AdminProducts />} />
            <Route path="orders" element={<AdminOrders />} />
            {/* 会員の一覧と詳細（公開フラグに関係なく出す） */}
            <Route path="members" element={<AdminMembers />} />
            <Route path="members/:userId" element={<AdminMemberDetail />} />
            {/* 昔の「ポイント」ページのブックマーク用。ポイントの設定は会員ページの折りたたみの欄に移った（開いた状態で飛ばす） */}
            <Route path="points" element={<Navigate to="/admin/members?points=open" replace />} />
            {/* 会場ポイント（QR 会員証を読み取って付与・使用する・履歴の一覧と取り消し） */}
            <Route path="venue-points" element={<AdminVenuePoints />} />
            <Route path="shipping-rates" element={<AdminShippingRates />} />
            <Route path="articles" element={<AdminArticles />} />
            <Route path="pr" element={<AdminPr />} />
            <Route path="finances" element={<AdminFinances />} />
            <Route path="price-calc" element={<PriceCalc />} />
            <Route path="pot-artists" element={<AdminPotArtists />} />
            <Route path="media" element={<AdminMedia />} />
            <Route path="site-images" element={<Navigate to="/admin/page-editor/hue" replace />} />
            {/* 旧画像編集 URL は対応するブランドの統合編集画面へ転送する */}
            <Route path="habitat-images" element={<Navigate to="/admin/page-editor/habitat-oides" replace />} />
            {/* ページ画像の編集（3ブランドと公式サイトのページを見ながら画像を差し替える）。ブランドを指定しなければ ei8ht plants を開く */}
            <Route path="page-editor" element={<Navigate to="/admin/page-editor/ei8htplants" replace />} />
            <Route path="page-editor/:brand/:page?" element={<AdminPageEditor />} />
            {/* ページ画像の編集の iframe の中に出すプレビュー（AdminLayout はメニューを出さず、ページ本体だけを出す） */}
            <Route path="page-preview/:brand/:page?" element={<AdminPagePreview />} />
            <Route path="docs" element={<AdminDocs />} />
            <Route path="chat-qa" element={<AdminChatQA />} />
            <Route path="chat-logs" element={<AdminChatLogs />} />
            <Route path="helper-payment" element={<AdminHelperPayment />} />
            <Route path="ws-summary" element={<AdminWsSummary />} />
            {/* 管理画面の中で当たらない URL は、公開サイトの 404 ではなく管理画面のレイアウトの中で案内する */}
            <Route path="*" element={<AdminNotFound />} />
          </Route>
          </>}
        </Routes>
        </Suspense>
      </BrowserRouter>
    </CartProvider>
    </LoadErrorBoundary>
    </LangProvider>
  )
}
