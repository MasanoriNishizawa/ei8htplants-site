import { SKIP_ADMIN_AUTH, DEV_SKIP_AUTH_TOKEN } from '../devAuth'
import { createChatApi } from './apiDomains/chat'
import { createEventsApi } from './apiDomains/events'
import { createEventApplicationsApi } from './apiDomains/eventApplications'
import { createGalleryApi } from './apiDomains/gallery'
import { createStockistsApi } from './apiDomains/stockists'
import { createSiteAssetsApi } from './apiDomains/siteAssets'
import { createContactApi } from './apiDomains/contact'
import { createShippingApi } from './apiDomains/shipping'
import { createChatLogsApi } from './apiDomains/chatLogs'
import { createCollaborationsApi } from './apiDomains/collaborations'
import { createMediaAppearancesApi } from './apiDomains/mediaAppearances'
import { createDocsApi } from './apiDomains/docs'
import { createPotArtistsApi } from './apiDomains/potArtists'
import { createPriceCalcEntriesApi } from './apiDomains/priceCalcEntries'
import { createChatQaApi } from './apiDomains/chatQa'
import { createArticlesApi } from './apiDomains/articles'
import { createDashboardStatsApi } from './apiDomains/dashboardStats'
import { createProductsApi } from './apiDomains/products'
import { createOrdersApi } from './apiDomains/orders'
import { createReserveApi } from './apiDomains/reserve'
import { createUploadsApi } from './apiDomains/uploads'
import { createAdminApi } from './apiDomains/admin'
import { createPrApi } from './apiDomains/pr'
import { createVenuePointsApi } from './apiDomains/venuePoints'
import { createMembersApi, createAdminMembersApi, createAdminPointsApi, createPointsPublicApi } from './apiDomains/members'

/** API の URL の頭（同じオリジンの /api。開発中は Vite のプロキシでバックエンドへ送る） */
const BASE = '/api'

/**
 * 現在のパスが管理画面かどうかを判定する（管理画面ではキャッシュを無効化するために使用）
 * @returns 管理画面なら true
 */
function isAdminPage() {
  return typeof window !== 'undefined' && window.location.pathname.startsWith('/admin')
}

/**
 * API が失敗（2xx 以外）を返したときに投げるエラー
 * message はこれまでどおり「404 file not found」の形（ステータス + 詳細）。
 * 画面ではステータスで文言を出し分けられるよう、status と detail（FastAPI の detail をそのまま）も持つ
 */
export class ApiError extends Error {
  /** HTTP のステータスコード */
  status: number
  /** 応答の detail（文字列、または 422 の入力チェックでは項目ごとのエラーの配列。無ければ null） */
  detail: unknown
  /** 応答の本文全体（JSON で読めたときだけ。409 の conflicts など detail 以外の項目を読むのに使う。無ければ null） */
  body: unknown

  /**
   * @param status - HTTP のステータスコード
   * @param message - 表示用の文言（「ステータス 詳細」の形）
   * @param detail - 応答の detail
   * @param body - 応答の本文全体（省略時は null）
   */
  constructor(status: number, message: string, detail: unknown, body: unknown = null) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.detail = detail
    this.body = body
  }
}

/**
 * 共通の fetch。成功（2xx）の Response をそのまま返し、失敗時は「ステータス 詳細」の形の ApiError を投げる
 * 1. 管理画面では no-store を付け、ブラウザのキャッシュで古い内容を見せないようにする
 * 2. JSON を送るときだけ Content-Type: application/json を付ける。
 *    FormData（ファイルのアップロード）はブラウザが境界文字列つきの Content-Type を付けるので付けない
 * 3. 失敗したら、本文の detail（FastAPI のエラー）があれば「404 detail」、無ければ「404 Not Found」の形で投げる
 * @param path - API パス（例: '/events'）
 * @param options - fetch のオプション
 * @returns 成功した Response
 */
async function fetchOk(path: string, options?: RequestInit): Promise<Response> {
  // 呼び出し側の追加ヘッダーと、それ以外の fetch 設定を分ける
  const { headers: optHeaders, ...restOptions } = options ?? {}
  // 2. FormData を送るかどうか
  const isFormData = typeof FormData !== 'undefined' && restOptions.body instanceof FormData
  // 1. 2. キャッシュの指定とヘッダーを付けて送る
  // API サーバーから返る HTTP 応答
  const res = await fetch(`${BASE}${path}`, {
    ...(isAdminPage() ? { cache: 'no-store' } : {}),
    headers: { ...(isFormData ? {} : { 'Content-Type': 'application/json' }), ...optHeaders },
    ...restOptions,
  })
  // 3. 失敗の整形
  if (!res.ok) {
    // 例外の文（初めはステータスと既定の説明）
    let msg = `${res.status} ${res.statusText}`
    // サーバーが返した detail（無ければ null）
    let detail: unknown = null
    // 応答の本文全体（JSON で読めたときだけ）
    let errorBody: unknown = null
    try {
      // FastAPI が返した detail を持つ JSON 本文
      const body: { detail?: unknown } = await res.json()
      errorBody = body
      if (body.detail) {
        detail = body.detail
        msg = `${res.status} ${typeof body.detail === 'string' ? body.detail : JSON.stringify(body.detail)}`
      }
    } catch { /* 本文が JSON でなければステータスだけを使う */ }
    throw new ApiError(res.status, msg, detail, errorBody)
  }
  return res
}

/**
 * 認証不要の JSON リクエスト
 * @param path - API パス（例: '/events'）
 * @param options - fetch のオプション
 * @returns 応答の JSON
 */
async function request<T>(path: string, options?: RequestInit): Promise<T> {
  // 成功応答を取得して JSON に変換する
  const res = await fetchOk(path, options)
  return res.json()
}

/**
 * Authorization ヘッダーに付けるアクセストークンを取得する
 * 1. Supabase のログインセッションがあれば、その JWT を返す
 * 2. セッションが無く、開発用のログイン省略モード（SKIP_ADMIN_AUTH）なら、ダミーのトークンを返す
 *    （E2E では MSW がリクエストを受けるので、ここで 401 を投げると MSW まで届かないため）。
 *    SKIP_ADMIN_AUTH は本番ビルドでは常に false なので、本番でこの分岐に入ることはない
 * 3. どちらでもなければ「401 Unauthorized」を投げる（fetch はしない）
 * @returns アクセストークン
 */
async function getAccessToken(): Promise<string> {
  // Supabase のクライアント（約 200KB）はログインが必要な呼び出しでだけ使うので、ここで初めて読み込む。
  // 先頭で import すると、公開サイトだけを見る人も最初に読み込むことになり表示が遅くなるため
  const { supabase } = await import('../supabase')
  // Supabase が保持している現在のログインセッション
  const { data } = await (supabase?.auth.getSession() ?? Promise.resolve({ data: { session: null } }))
  // 1. ログイン中ならそのトークン
  const token = data.session?.access_token
  if (token) return token
  // 2. 開発用のログイン省略モード
  if (SKIP_ADMIN_AUTH) return DEV_SKIP_AUTH_TOKEN
  // 3. どちらでもない
  throw new Error('401 Unauthorized')
}

/**
 * ログインのトークンを Authorization ヘッダーに付けて送る（成功の Response を返す）
 * @param path - API パス
 * @param options - fetch のオプション
 * @returns 成功した Response
 */
async function authFetchOk(path: string, options?: RequestInit): Promise<Response> {
  // Authorization ヘッダーに使う現在のログイントークン
  const token = await getAccessToken()
  return fetchOk(path, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, ...options?.headers },
  })
}

/**
 * Supabase セッションから JWT を取得して Authorization ヘッダーに付与する認証済みリクエスト
 * @param path - API パス
 * @param options - fetch のオプション
 * @returns 応答の JSON
 */
async function authRequest<T>(path: string, options?: RequestInit): Promise<T> {
  // 認証済みの成功応答
  const res = await authFetchOk(path, options)
  return res.json()
}

/**
 * 管理画面では、ログイン中ならトークンを付けて送る JSON リクエスト（公開 API だが、管理者には非公開のイベントも返すもの用）
 * 1. 管理画面（/admin 以下）でなければ、認証なしの request と同じ
 * 2. 管理画面でトークンが取れれば Authorization を付ける。取れなければ（未ログインなど）認証なしで送る
 * @param path - API パス
 * @param options - fetch のオプション
 * @returns 応答の JSON
 */
async function optionalAuthRequest<T>(path: string, options?: RequestInit): Promise<T> {
  // 1. 公開サイトでは認証なし
  if (!isAdminPage()) return request<T>(path, options)
  // 2. 管理画面ではトークンを試す（失敗したら認証なしに戻す）
  try {
    return await authRequest<T>(path, options)
  } catch (e) {
    // 401 Unauthorized（トークンが無い）のときだけ認証なしに戻す。サーバーの失敗はそのまま投げる
    if (e instanceof ApiError || !(e instanceof Error) || e.message !== '401 Unauthorized') throw e
    return request<T>(path, options)
  }
}

/**
 * ページの場所に関わらず、ログイン中ならトークンを付けて送る JSON リクエスト（公開ページでの管理者プレビュー用）
 * 1. トークンを試して送る（管理者なら非公開の商品なども返る）
 * 2. ログインしていない（401 Unauthorized）ときだけ、認証なしの request に戻す。サーバーの失敗はそのまま投げる
 * @param path - API パス
 * @param options - fetch のオプション
 * @returns 応答の JSON
 */
async function tryAuthRequest<T>(path: string, options?: RequestInit): Promise<T> {
  // 1. トークンを付けて送る
  try {
    return await authRequest<T>(path, options)
  } catch (e) {
    // 2. トークンが取れなかった（ローカルの 401 Unauthorized）か、サーバーが 401 を返したときだけ、認証なしで 1 回だけ取り直す。
    //    403・500・通信の失敗などは元のエラーのまま投げる
    /** 認証なしで取り直してよい失敗か */
    const retryWithoutAuth = e instanceof ApiError ? e.status === 401 : e instanceof Error && e.message === '401 Unauthorized'
    if (!retryWithoutAuth) throw e
    return request<T>(path, options)
  }
}

/** 会員のログインが無い（会員用クライアントにセッションが無い）ときに memberRequest が投げるエラーの文 */
export const MEMBER_NOT_SIGNED_IN = '401 Member not signed in'

/**
 * 会員用クライアント（lib/memberSupabase.ts）の今のセッションのアクセストークンを取得する。
 * 管理用の getAccessToken とは別にし、管理用のセッション・開発用のログイン省略（SKIP_ADMIN_AUTH）は使わない
 * 1. 会員用クライアントを遅れて読み込む（会員の画面・購入画面でだけ読み込む）
 * 2. セッションがあればそのトークン、無ければ null
 * @returns アクセストークン（ログインしていなければ null）
 */
export async function getMemberAccessToken(): Promise<string | null> {
  // 1. 会員用クライアント
  const { memberSupabase } = await import('../memberSupabase')
  if (!memberSupabase) return null
  // 2. 今のセッション（期限が近ければ supabase-js が更新してから返す）
  const { data } = await memberSupabase.auth.getSession()
  return data.session?.access_token ?? null
}

/**
 * 会員用のトークンを Authorization ヘッダーに付けて送る JSON リクエスト（会員 API 専用）。
 * 管理用の authRequest と混ぜない（管理画面のトークンを会員 API に送らない・会員のトークンを管理 API に送らない）
 * 1. accessToken が渡されればそれを使う（退会の再認証のトークン・購入画面で確かめたトークンなど、同じセッションのトークンで送るため）
 * 2. 渡されなければ会員用クライアントの今のセッションのトークンを使う。無ければ Error(MEMBER_NOT_SIGNED_IN) を投げる（fetch はしない）
 * 3. 応答は no-store で受け取る（会員の個人情報をブラウザのキャッシュに残さない）
 * @param path - API パス
 * @param options - fetch のオプション
 * @param accessToken - 使うアクセストークン（省略時は今のセッションのもの）
 * @returns 応答の JSON
 */
async function memberRequest<T>(path: string, options?: RequestInit, accessToken?: string): Promise<T> {
  // 1. 2. 使うトークンを決める
  /** Authorization に付ける会員のトークン */
  const token = accessToken ?? await getMemberAccessToken()
  if (!token) throw new Error(MEMBER_NOT_SIGNED_IN)
  // 3. no-store で送る
  const res = await fetchOk(path, {
    cache: 'no-store',
    ...options,
    headers: { Authorization: `Bearer ${token}`, ...options?.headers },
  })
  return res.json()
}

/**
 * 認証済みで、応答をテキストのまま受け取るリクエスト（設計書の Markdown 本文など）
 * @param path - API パス
 * @returns 応答の本文（テキスト）
 */
async function authRequestText(path: string): Promise<string> {
  // 認証済みの成功応答
  const res = await authFetchOk(path)
  return res.text()
}

/** バックエンドへの API 呼び出しをまとめたオブジェクト */
export const api = {
  /** 管理者かどうかの確認（管理画面に入るときに使う） */
  admin: createAdminApi(authRequest),
  /** ダッシュボードの統計カード用データ */
  ...createDashboardStatsApi(request, authRequest),
  /** 画像・動画の Storage アップロード操作 */
  ...createUploadsApi(authFetchOk),
  /** 公開サイトの管理画像 */
  siteAssets: createSiteAssetsApi(request, authRequest),
  /** イベント（公開の一覧・1 件と、管理画面の作成・更新・削除・収支・時間枠・イベントページ・管理情報） */
  events: createEventsApi(request, authRequest, optionalAuthRequest),
  /** イベントの応募（管理画面「応募一覧」。管理者のみ） */
  eventApplications: createEventApplicationsApi(authRequest),
  /** ギャラリーの画像 */
  gallery: createGalleryApi(request, authRequest),
  /** 取扱店 */
  stockists: createStockistsApi(request, authRequest),
  /** お問い合わせ（公開フォームの送信と、管理画面の一覧・既読・返信） */
  contact: createContactApi(request, authRequest),
  /** ワークショップの予約（公開フォームの送信・キャンセルと、管理画面の一覧・状態の変更・当日参加の登録） */
  reserve: createReserveApi(request, authRequest, (...args) => fetch(...args), BASE),
  /** ショップの商品 */
  products: createProductsApi(request, authRequest, tryAuthRequest),
  /** 送料 */
  shipping: createShippingApi(request, authRequest),
  /** 注文（公開の注文確定と、管理画面の一覧・詳細・状態変更） */
  orders: createOrdersApi(request, authRequest),
  /** 会員（お客様）の API。会員用クライアントのトークンで送る（管理用の authRequest とは混ぜない） */
  members: createMembersApi(memberRequest),
  /** 管理画面の会員一覧・会員詳細・退会の削除の再試行（管理者のみ） */
  adminMembers: createAdminMembersApi(authRequest),
  /** ポイント機能の公開の状態（未ログインの購入画面の案内用。backend 側の追加待ち） */
  pointsPublic: createPointsPublicApi(request),
  /** 管理画面のポイント設定（付与率・スイッチ。管理者のみ） */
  adminPoints: createAdminPointsApi(authRequest),
  /** 会場でのポイント付与（QR の確認・付与・取り消し・一覧。管理者のみ） */
  venuePoints: createVenuePointsApi(authRequest),
  /** Journal の記事 */
  articles: createArticlesApi(request, authRequest),
  /** 広報部エージェントの発信案（管理画面「広報」。管理者のみ） */
  pr: createPrApi(authRequest),
  /** コラボレーション事例 */
  collaborations: createCollaborationsApi(request, authRequest),
  /** 鉢の作家（管理画面の価格計算） */
  potArtists: createPotArtistsApi(request, authRequest),
  /** 価格計算の記録（管理者のみ） */
  priceCalcEntries: createPriceCalcEntriesApi(authRequest),
  /** メディア掲載 */
  mediaAppearances: createMediaAppearancesApi(request, authRequest),
  /** AI チャット用の Q&A（管理画面の「チャットQ&A」） */
  chatQa: createChatQaApi(authRequest),
  /** AI チャットの会話ログ（管理者のみ。新しい順で最大 200 件） */
  chatLogs: createChatLogsApi(authRequest),
  /** 設計書（doc/ の Markdown）の閲覧（管理者のみ） */
  docs: createDocsApi(authRequest, authRequestText),
  /** 公開サイトの AI チャット（認証不要） */
  chat: createChatApi((input, init) => fetch(input, init)),
}

export type * from './apiTypes'
export { PRODUCT_CATEGORIES, PRODUCT_BRANDS } from './apiTypes'

// 収支の計算（fiscalYear・computeFinances）は lib/finance.ts に移した。
// 以前からの import（テストなど）を壊さないよう、ここからも書き出す
export { fiscalYear, computeFinances, type ComputedFinances } from '../finance'
