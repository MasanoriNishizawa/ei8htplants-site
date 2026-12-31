/**
 * Google アナリティクス 4（GA4）のタグの読み込みと、ページビューの送信。
 *
 * - 本番のドメイン（ei8htplants.com）で本番ビルドを開いたときだけ動く。
 *   開発サーバー・自動テスト・プレビューではタグを読み込まず、外部への送信もしない
 * - SPA なので、自動のページビューは止め（send_page_view: false）、画面が切り替わるたびに自分で送る
 * - 管理画面（/admin）は送信しない（公開ページのレイアウトからだけ呼ぶうえ、念のためここでも除外する）
 * - 管理画面にログインしているブラウザでは、公開ページを見ても送信しない（管理者自身の閲覧を数えないため）
 * - 会員の画面（/member 以下）は、注文 ID・トークンなど個人に結び付く値がパスに出るため送信しない。会員のログイン自体は計測を止めない
 */

import { ADMIN_SESSION_STORAGE_KEY, isMemberPath } from './member/memberConfig'

/** GA4 の測定 ID（公開して問題ない値。秘密情報ではない） */
export const GA_MEASUREMENT_ID = 'G-HCVVDNYL94'

/**
 * GA に送ってよい URL のクエリの名前。これ以外のクエリは外して送る。
 * 予約キャンセルの URL（/cancel?id=トークン）のように、URL に秘密の値が入るページがあるため、
 * 「送ってよいものだけ残す」方式にしている。ページで新しいクエリを使うときは、秘密でなければここに足す
 */
const ALLOWED_QUERY_KEYS = [
  'page', // イベント一覧の「過去のイベント」切り替え（/events?page=past）
  'event_id', // WS 予約ページのイベント（/reserve?event_id=…）
  'brand', // 公式ショップの一覧で選んだブランド（/official/shop?brand=hue）。値は ALLOWED_ITEM_BRANDS にあるものだけ送る
]

/** 計測を有効にするホスト名（本番サイトのドメイン） */
const PRODUCTION_HOSTS = [
  'ei8htplants.com', 'www.ei8htplants.com',
  'habitatoides.com', 'www.habitatoides.com',
  'huebyei8htplants.com', 'www.huebyei8htplants.com',
]

/**
 * クロスドメイン計測の対象ドメイン（本番の 3 つのサイト）。
 * 公式サイトとブランド専用ドメインの間をリンクで移動した訪問者を、別の訪問者・別の参照元として数えず、同じ訪問として続けて数えるために、
 * これらのドメインへのリンクに GA が _gl という印を付ける（受け取る側は印を読んで同じ訪問者として扱う）。www 付きも含めるため、先頭の www は付けない
 */
const LINKER_DOMAINS = ['ei8htplants.com', 'habitatoides.com', 'huebyei8htplants.com']

/** GA の dataLayer と gtag 関数の型（window に生やす） */
declare global {
  interface Window {
    /** gtag.js に渡す命令を積んでおく配列（タグの読み込み前に積んだ分も、読み込み後に処理される） */
    dataLayer?: unknown[]
    /** GA への命令を dataLayer に積む関数（loadGtag で用意する。用意前は undefined） */
    gtag?: (...args: unknown[]) => void
  }
}

/** タグをすでに読み込んだか（2回読み込まないための印） */
let loaded = false

/**
 * 最後にページビューを送った URL（送ってよいクエリだけを残したもの）。まだ送っていなければ null。
 * ショップの並び替え・在庫ありのチェックなど、GA に送らないクエリだけが変わったときに、同じ URL を二重に数えないために使う
 */
let lastPageLocation: string | null = null

/**
 * 計測を有効にしてよい環境かを判定する
 * @param hostname - 開いているページのホスト名
 * @param isProdBuild - 本番ビルドか（import.meta.env.PROD）
 * @returns 本番ビルドかつ本番ドメインなら true
 */
export function isAnalyticsEnabled(hostname: string, isProdBuild: boolean): boolean {
  return isProdBuild && PRODUCTION_HOSTS.includes(hostname)
}

/**
 * 計測しないパスかを判定する（管理画面と、会員の画面）。
 * 会員の画面（/member と /member/ 以下）は、購入履歴の URL に注文 ID が入る・認証コールバックの URL にトークンが付くなど、
 * 個人に結び付く値がパスに出るため、まとめて送らない
 * @param pathname - URL のパス
 * @returns 計測しないパスなら true
 */
export function isExcludedPath(pathname: string): boolean {
  return pathname === '/admin' || pathname.startsWith('/admin/') || isMemberPath(pathname)
}

/**
 * Supabase がログイン情報をブラウザに保存するときの既定のキー名の形（例: sb-<プロジェクト>-auth-token）。
 * 管理用のキーが分からない環境（VITE_SUPABASE_URL が無い開発・テスト）でだけ、この形で探す
 */
const SUPABASE_SESSION_KEY = /^sb-.+-auth-token$/

/**
 * このブラウザが管理画面にログインしているかを判定する（管理者自身の閲覧を計測から外すため）。
 * 管理用の Supabase クライアントのキー（sb-<プロジェクト>-auth-token）に完全一致するキーだけを見る。
 * 会員用のキー（ei8ht-member-auth）は見ないので、会員がログインしていても計測は止めない。
 * Supabase はログイン中の情報を localStorage に保存し、ログアウトすると消すので、そのキーがあるかと値が空でないかだけを見る（ログイン情報の中身は解析も利用もしない）
 * 1. 管理用のキーが分かっていれば、そのキーの値が空でないかだけを見る
 * 2. 分からない（VITE_SUPABASE_URL が無い）ときは、既定のキーの形（sb-…-auth-token）に合うキーを探す
 * 3. 保存領域が使えなければ false
 * @param storage - 調べる保存領域（通常は window.localStorage）
 * @param adminKey - 管理用のログイン情報のキー（省略時はこのビルドの VITE_SUPABASE_URL から作ったキー。無ければ null）
 * @returns 管理画面のログイン情報があれば true。保存領域が使えないとき（プライベートモードなど）は false
 */
export function hasAdminSession(storage: Storage, adminKey: string | null = ADMIN_SESSION_STORAGE_KEY): boolean {
  try {
    // 1. 管理用のキーが分かっていれば、完全一致のキーだけを見る
    if (adminKey) return Boolean(storage.getItem(adminKey))
    // 2. 分からなければ、既定のキーの形に合うキーで値が空でないものがあるか調べる
    for (let i = 0; i < storage.length; i++) {
      // 現在確認している保存領域のキー
      const key = storage.key(i)
      if (key && SUPABASE_SESSION_KEY.test(key) && storage.getItem(key)) return true
    }
    return false
  } catch {
    // 3. 保存領域にアクセスできない環境では、管理者ではないものとして扱う
    return false
  }
}

/**
 * このブラウザでの GA4 への送信をまとめて止める・再開する（Google 公式のオプトアウトの仕組み）。
 * ページビューだけでなく、タグを読み込んだ後に GA が自動で送るスクロール・クリックなどの計測も止まる
 * 止めたときは、最後に送った URL の記録も消す（会員の画面などをはさんで同じページに戻ったときは、新しい閲覧として数えるため）
 * @param disabled - true で送信を止める、false で再開する
 * @returns なし
 */
export function setAnalyticsDisabled(disabled: boolean): void {
  if (disabled) lastPageLocation = null
  // gtag.js は window['ga-disable-測定ID'] が true のあいだ送信しない
  ;(window as unknown as Record<string, boolean>)[`ga-disable-${GA_MEASUREMENT_ID}`] = disabled
}

/**
 * URL のクエリから、送ってよいものだけを残す
 * （ALLOWED_QUERY_KEYS と、広告・SNS からの流入を見分ける utm_〜）。brand は決まったブランドの値だけを残す
 * @param search - URL のクエリ文字列（例: "?id=abc&event_id=1"）
 * @returns 残したクエリ（例: "?event_id=1"）。何も残らなければ空文字
 */
export function sanitizeSearch(search: string): string {
  // 元のクエリ
  const params = new URLSearchParams(search)
  // 送ってよいものだけを入れ直すクエリ
  const kept = new URLSearchParams()
  params.forEach((value, key) => {
    // URL に手で書かれた知らないブランドの値は送らない
    if (key === 'brand' && !ALLOWED_ITEM_BRANDS.includes(value)) return
    if (ALLOWED_QUERY_KEYS.includes(key) || key.startsWith('utm_')) kept.append(key, value)
  })
  // フィルター後のクエリ文字列
  const q = kept.toString()
  return q ? `?${q}` : ''
}

/**
 * GA4 のタグ（gtag.js）を読み込み、初期設定をする。2回目以降の呼び出しは何もしない
 * （ページの <head> に script 要素を 1 つ足す）
 * @returns なし
 */
export function loadGtag(): void {
  if (loaded) return
  loaded = true
  // 1. Google が案内している標準のタグと同じく、dataLayer と gtag 関数を用意する
  window.dataLayer = window.dataLayer || []
  window.gtag = function gtag() {
    // gtag.js は arguments オブジェクトのまま積まれることを前提にしているので、配列にせずそのまま渡す
    // eslint-disable-next-line prefer-rest-params
    window.dataLayer!.push(arguments)
  }
  // 1-1. クロスドメイン計測: 3 つのサイトの間を移動しても同じ訪問として数える（js・config より前に設定する決まり）
  window.gtag('set', 'linker', { domains: LINKER_DOMAINS })
  window.gtag('js', new Date())
  // 2. 自動のページビューは止める（SPA の画面遷移は trackPageView で送る）。
  //    GA が自動で送るスクロール・クリックなどにも、秘密のクエリを外した URL を使わせる
  window.gtag('config', GA_MEASUREMENT_ID, {
    send_page_view: false,
    page_location: window.location.origin + window.location.pathname + sanitizeSearch(window.location.search),
  })
  // 3. gtag.js 本体を非同期で読み込む（ページの表示を待たせない）
  const script = document.createElement('script')
  script.async = true
  script.src = `https://www.googletagmanager.com/gtag/js?id=${GA_MEASUREMENT_ID}`
  document.head.appendChild(script)
}

/**
 * 1画面分のページビューを GA4 に送る。タグを読み込んでいないとき・管理画面では何もしない。
 * 送る URL が前回と同じとき（並び替えなど、GA に送らないクエリだけが変わったとき）も送らない
 * @param pathname - URL のパス
 * @param search - URL のクエリ文字列（例: "?id=123"）。送ってよいものだけ残して送る
 * @param title - ページタイトル
 * @returns なし
 */
export function trackPageView(pathname: string, search: string, title: string): void {
  if (!window.gtag || isExcludedPath(pathname)) return
  // 1. 秘密の値が入りうるクエリを外す
  const query = sanitizeSearch(search)
  // GA に送るページの URL（オリジン + パス + 残したクエリ）
  const pageLocation = window.location.origin + pathname + query
  // 1-1. 前回送った URL と同じなら送らない
  if (pageLocation === lastPageLocation) return
  lastPageLocation = pageLocation
  // 2. この後に GA が自動で送るイベント（スクロール・クリックなど）も、この URL で送られるようにする
  window.gtag('set', { page_location: pageLocation })
  // 3. ページビューを送る
  window.gtag('event', 'page_view', {
    page_location: pageLocation,
    page_path: pathname + query,
    page_title: title,
  })
}

// ────────────────────────────────────────────────────────────
// ショップの購入の流れの計測（GA4 の推奨イベント）
// ────────────────────────────────────────────────────────────

/**
 * ショップで送る GA4 の推奨イベントの名前。
 * - view_item_list: ショップの一覧を開いて商品を取り終えたとき
 * - view_item: 商品ページで商品を取り終えたとき
 * - add_to_cart: カートに実際に追加できたとき
 * - begin_checkout: 購入画面を開いて商品の最新情報を取り終えたとき
 * - purchase: 注文が完了したとき（購入画面の側で 1 回だけ）
 * - add_to_wishlist: お気に入り（ハート）を付けたとき（GA4 の推奨イベント）
 * - remove_from_wishlist: お気に入りを外したとき（独自イベント）
 */
export type EcommerceEventName =
  | 'view_item_list' | 'view_item' | 'add_to_cart' | 'begin_checkout' | 'purchase'
  | 'add_to_wishlist' | 'remove_from_wishlist'

/** 計測に渡す商品 1 行（画面の値から作る。氏名・住所・メモなどの個人の情報は入れない） */
export interface EcommerceItemInput {
  /** 商品の ID（UUID） */
  id: string
  /** 商品名。省くと item_name を付けずに送る（取り直しに失敗し、名前を信用できないときなど） */
  name?: string
  /** 単価（税込・円） */
  price: number
  /** 数量 */
  quantity: number
  /** 商品のブランド（'ei8htplants' など。分からなければ省く） */
  brand?: string
}

/** 計測に渡す内容（送るのは currency・value・shipping・items だけ） */
export interface EcommerceInput {
  /** 商品の行 */
  items: EcommerceItemInput[]
  /** 金額の合計（円。purchase では商品の小計で、送料は含めない）。省くと value を送らない */
  value?: number
  /** 送料（円）。purchase のときだけ送る */
  shipping?: number
  /**
   * 商品 ID（UUID）。お気に入りのイベントのとき、商品ごとに数えるためのイベントのパラメータ product_id として送る。
   * 渡されたのに UUID の形でない（検査に通らない）ときは、イベントごと送らない
   */
  productId?: string
}

/** 1 回に送る商品の行の上限（多すぎる一覧は先頭からこの件数まで） */
const MAX_ECOMMERCE_ITEMS = 200
/** 送ってよい金額の上限（円）。これより大きい値は壊れた値とみなして送らない */
const MAX_YEN = 100_000_000
/** 送ってよい 1 行の数量の上限。これより大きい値は壊れた値とみなして送らない */
const MAX_QUANTITY = 9_999
/** 商品の ID・商品名・ブランドの文字数の上限（GA4 の項目の上限に合わせる） */
const MAX_TEXT_LENGTH = 100
/** 商品の ID として送ってよい形（UUID。8-4-4-4-12 桁の 16 進数）。これ以外の ID の行は送らない */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** item_brand として送ってよいブランドの値（商品のブランドの値と同じ）。これ以外の値は付けない */
const ALLOWED_ITEM_BRANDS: readonly string[] = ['ei8htplants', 'habitat-oides', 'hue']

/**
 * 金額として送ってよい値かを確かめ、整数の円に丸める
 * @param v - 確かめる値
 * @returns 0 以上・上限以下の有限の数なら整数に丸めた円。それ以外は null
 */
function toSafeYen(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > MAX_YEN) return null
  return Math.round(v)
}

/**
 * 文字列として送ってよい値かを確かめ、上限の文字数までに切る
 * @param v - 確かめる値
 * @returns 空でない文字列なら切りそろえた文字列。それ以外は null
 */
function toSafeText(v: unknown): string | null {
  if (typeof v !== 'string' || v === '') return null
  return v.slice(0, MAX_TEXT_LENGTH)
}

/**
 * このブラウザで、いま計測を送ってよいかを判定する（ページビューの送信と同じ条件）
 * 1. タグ（window.gtag）を用意していない（本番サイト以外・管理者として最初から止めた）なら送らない
 * 2. 管理画面のパスでは送らない
 * 3. 管理者のログイン中として送信を止めている（ga-disable の印が立っている）なら送らない
 * 4. 念のため、本番ビルドかつ本番ドメインか・管理画面のログイン情報が無いかもここで確かめる
 * @returns 送ってよければ true
 */
function canSendEcommerce(): boolean {
  // 1. タグの有無
  if (!window.gtag) return false
  // 2. 管理画面
  if (isExcludedPath(window.location.pathname)) return false
  // 3. 送信を止める印（setAnalyticsDisabled が立てる）
  if ((window as unknown as Record<string, unknown>)[`ga-disable-${GA_MEASUREMENT_ID}`] === true) return false
  // 4. 本番の環境か・管理者のログイン中でないか（localStorage を読めない環境は hasAdminSession が false を返す）
  if (!isAnalyticsEnabled(window.location.hostname, import.meta.env.PROD)) return false
  if (hasAdminSession(window.localStorage)) return false
  return true
}

/**
 * ショップの購入の流れのイベントを GA4 に送る（ショップの計測の唯一の入口。gtag はここからしか呼ばない）。
 * 同期で呼び、戻り値を待たない。中身はすべて try/catch で囲み、例外を呼び出し元に出さない（ログにも出さない）。
 * 決済・注文の処理の成否に、計測の成否が影響しないようにするため。
 * 1. 送ってよい環境か確かめる（タグが無い・管理画面・送信を止めている・管理者のログイン中なら何もしない）
 * 2. 商品の行を、送ってよい値だけに整える（ID が UUID でない行・単価・数量が壊れている行は外す。ブランドは許可した値だけ。200 行まで）
 * 3. value・shipping を確かめる（壊れた値なら、そのイベントは送らない）
 * 4. productId があれば UUID の形を確かめ、通らなければ送らない（通れば product_id として付ける）
 * 5. currency・value・shipping（purchase のみ）・items・product_id だけを送る
 * @param name - GA4 の推奨イベントの名前
 * @param input - 商品の行・合計・送料
 * @returns なし
 */
export function trackEcommerce(name: EcommerceEventName, input: EcommerceInput): void {
  try {
    // 1. 送ってよい環境か
    if (!canSendEcommerce()) return
    // 2. 商品の行を整える
    /** 送る商品の行（GA4 の items の形） */
    const items: Record<string, string | number>[] = []
    for (const line of input.items.slice(0, MAX_ECOMMERCE_ITEMS)) {
      // この行の商品 ID・商品名・単価・数量
      const id = toSafeText(line.id)
      // 商品名は省略できる（省略なら付けない。渡されたのに壊れている行は外す）
      const itemName = line.name === undefined ? undefined : toSafeText(line.name)
      const price = toSafeYen(line.price)
      const quantity = line.quantity
      if (id === null || itemName === null || price === null) continue
      // 商品の ID が UUID の形でない行は外す（ID の欄に別の値が紛れ込んでも送らないため）
      if (!UUID_PATTERN.test(id)) continue
      if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity <= 0 || quantity > MAX_QUANTITY) continue
      /** GA4 に渡す 1 行 */
      const item: Record<string, string | number> = { item_id: id, price, quantity }
      if (itemName !== undefined) item.item_name = itemName
      // ブランドは許可した値（ALLOWED_ITEM_BRANDS）のときだけ付ける
      const brand = toSafeText(line.brand)
      if (brand !== null && ALLOWED_ITEM_BRANDS.includes(brand)) item.item_brand = brand
      items.push(item)
    }
    if (items.length === 0) return
    // 3. 金額を確かめる
    /** GA4 に渡すイベントの内容 */
    const params: Record<string, unknown> = { currency: 'JPY', items }
    if (input.value !== undefined) {
      // 確かめた合計
      const value = toSafeYen(input.value)
      if (value === null) return
      params.value = value
    }
    if (input.productId !== undefined) {
      // お気に入りの集計用の商品 ID。items の item_id と同じ基準（空でない・100 文字まで・UUID の形）で確かめ、通らなければ送らない
      const productId = toSafeText(input.productId)
      if (productId === null || !UUID_PATTERN.test(productId)) return
      params.product_id = productId
    }
    if (name === 'purchase') {
      // 購入完了では送料も送る（壊れた値ならイベントごと送らない）
      const shipping = toSafeYen(input.shipping ?? 0)
      if (shipping === null) return
      params.shipping = shipping
    }
    // 5. 送る
    window.gtag?.('event', name, params)
  } catch {
    // 計測の失敗は無視する（画面や決済の処理を止めない・ログにも出さない）
  }
}

/** 購入完了の計測を送ったことを残す sessionStorage のキー（値は購入画面ごとの乱数。注文番号・購入 ID・氏名・メールは入れない） */
const PURCHASE_MARK_KEY = 'ei8ht_ga_purchase_sent'

/**
 * 購入画面 1 回分の印（乱数）を作る。注文番号・購入 ID とは無関係の値
 * @returns 印にする文字列
 */
export function createPurchaseMark(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  } catch {
    // 乱数を作れない環境では下の方法で作る
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

/**
 * 購入完了（purchase）を、同じ購入画面につき 1 回だけ送る。
 * 送る前に sessionStorage へ印を同期で書き、すでに同じ印があれば送らない。
 * sessionStorage を使えない（読み書きで例外が出る）ときは送らない。例外は外に出さない
 * 0. 送ってよい環境でなければ、印も書かずに何もしない
 * 1. 保存してある印を読み、同じ印なら送らない
 * 2. 印を書く（書けなければ送らない）
 * 3. trackEcommerce で purchase を送る
 * @param mark - 購入画面ごとの印（createPurchaseMark で作ったもの）
 * @param input - 商品の行・合計（商品の小計。送料は含めない）・送料
 * @returns なし
 */
export function trackPurchaseOnce(mark: string, input: EcommerceInput): void {
  try {
    // 0. 送ってよい環境か（本番サイト以外・管理画面・管理者のログイン中は印も書かない）
    if (!canSendEcommerce()) return
    // 1. 送った印があるか
    if (window.sessionStorage.getItem(PURCHASE_MARK_KEY) === mark) return
    // 2. 送る前に印を書く
    window.sessionStorage.setItem(PURCHASE_MARK_KEY, mark)
    // 3. 送る
    trackEcommerce('purchase', input)
  } catch {
    // sessionStorage を使えないときは送らない（ログにも出さない）
  }
}
