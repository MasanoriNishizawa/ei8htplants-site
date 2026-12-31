import { useEffect, useId, useRef, useState } from 'react'
import { useNavigate, Link, useLocation } from 'react-router-dom'
import { api, ApiError, type Event, type MemberPoints } from '../../lib/api/api'
import { isPointsReconfirmError, isPriceChangedError, isTotalChangedError, orderErrorDetail, orderErrorMessage, recoverErrorMessage, shippingFeeChangedFee } from '../../lib/cart/checkout/orderErrorMessage'
import { reconcileCartProducts, type CartProductLookupResult, type CartNotice } from '../../lib/cart/checkout/reconcileCartProducts'
import {
  UNKNOWN_CHECKOUT_OWNER, cartLinesKey, checkoutOwnerMismatch, findCompletedCheckouts, makeSignature, peekCheckoutEntry, recordCompletedCheckout, reserveCheckoutId,
  resetCheckoutIdIf, shouldResetCheckoutId, signatureCartPart, type CheckoutEntry, type CompletedCheckout,
} from '../../lib/cart/checkout/checkoutId'
import { CheckoutLockAbortedError, CheckoutLockTimeoutError, getCheckoutLockManager, withCheckoutLock } from '../../lib/cart/checkout/checkoutLock'
import { CART_STORAGE_KEY, loadCart, useCart, type CartItem } from '../../lib/cart/cart'
import { useT } from '../../lib/lang/lang'
import PageMeta from '../../components/PageMeta'
import CheckoutOrderSummary from '../../components/checkout/CheckoutOrderSummary'
import CheckoutCustomerFields, { type CheckoutCustomerFieldValues } from '../../components/checkout/CheckoutCustomerFields'
import CheckoutPaymentSection from '../../components/checkout/CheckoutPaymentSection'
import CheckoutPointsBox from '../../components/checkout/CheckoutPointsBox'
import { floorToPointUnit, POINT_UNIT } from '../../lib/points/pointsLabels'
import { isFreeOrder, maxPointsFor } from '../../lib/points/pointsLimit'
import { formatYen, orderNumberOf } from '../../lib/format'
import { useShopScope } from '../../lib/shop/shopScope'
import { shopListPath } from '../../lib/shop/shopListQuery'
import { calcShipping } from '../../lib/shop/shippingSizes'
import { createPurchaseMark, trackEcommerce, trackPurchaseOnce } from '../../lib/analytics'
import { cartToEcommerceItems } from '../../lib/shop/ecommerceItems'
import { MEMBERS_ENABLED, MEMBER_PATHS } from '../../lib/member/memberConfig'
import { getMemberSession, loadMemberProfile, useMemberSession } from '../../lib/member/memberAuth'
import { memberErrorMessage } from '../../lib/member/memberErrors'
import PointsPromo from '../../components/member/PointsPromo'
import type { DeliveryMethod, MemberProfile, OrderPayload } from '../../lib/api/api'

/** Square のアプリケーション ID（.env の VITE_SQUARE_APP_ID。公開してよい値）。空なら決済フォームを読み込まない */
const SQUARE_APP_ID = import.meta.env.VITE_SQUARE_APP_ID ?? ''
/** Square のロケーション ID（.env の VITE_SQUARE_LOCATION_ID） */
const SQUARE_LOCATION_ID = import.meta.env.VITE_SQUARE_LOCATION_ID ?? ''
/** Square の環境（'production' なら本番、それ以外はテスト用の sandbox） */
const SQUARE_ENV = import.meta.env.VITE_SQUARE_ENVIRONMENT ?? 'sandbox'
/** Square Web Payments SDK の読み込み先 */
const SQUARE_SDK_URL = SQUARE_ENV === 'production'
  ? 'https://web.squarecdn.com/v1/square.js'
  : 'https://sandbox.web.squarecdn.com/v1/square.js'

/** Square のカード情報をトークンにした結果（使う項目だけ） */
interface SquareTokenResult {
  /** 結果（'OK' なら成功） */
  status: string
  /** 決済に使うトークン（成功時だけ） */
  token?: string
  /** 入力の誤りなど、失敗の理由 */
  errors?: { message: string }[]
}

/** Square のカード入力欄（使うメソッドだけ） */
interface SquareCard {
  /** 指定した要素の中にカード入力欄を作る */
  attach: (selector: string) => Promise<void>
  /** 入力されたカード情報をトークンにする */
  tokenize: () => Promise<SquareTokenResult>
  /** カード入力欄を片付ける */
  destroy?: () => void
}

/** Square の決済オブジェクト（使うメソッドだけ） */
interface SquarePayments {
  /** カード入力欄を作る（Square の仕様上 postalCode に真偽値は渡せない。オプションなしで呼ぶ） */
  card: () => Promise<SquareCard>
}

declare global {
  interface Window {
    /** Square Web Payments SDK（square.js を読み込むと入る） */
    Square?: { payments: (appId: string, locationId: string) => SquarePayments }
  }
}

/**
 * 入力フォームの値（name: お名前、email: メール、phone: 電話（任意）、postalCode: 郵便番号、prefecture: 都道府県、
 * city: 市区町村、addressLine1: 番地・建物名、addressLine2: 建物名・部屋番号（任意）、note: 備考（任意））
 */
type FormState = CheckoutCustomerFieldValues

/** 入力フォームの初期値 */
const BLANK: FormState = {
  name: '', email: '', phone: '',
  postalCode: '', prefecture: '', city: '',
  addressLine1: '', addressLine2: '', note: '',
}

/**
 * 会員情報を購入画面のフォームに入れる（会員情報に値がある項目だけ入れ、備考は変えない）。
 * 利用者がすでに手で入力した項目（edited に入っている項目）は、遅れて届いた会員情報で上書きしない。
 * name → お名前（customer_name）、phone → 電話（customer_phone）、メールはログインのメールアドレス
 * @param form - 今のフォームの値
 * @param p - 会員情報
 * @param edited - 利用者が手で入力した項目の名前の集まり
 * @returns 会員情報を入れたフォームの値
 */
function fillFormFromProfile(form: FormState, p: MemberProfile, edited: ReadonlySet<keyof FormState>): FormState {
  /**
   * 1 項目分の値を決める（手で入力済みなら今の値、そうでなければ会員情報の値。会員情報が空なら今の値）
   * @param key - 項目名
   * @param value - 会員情報の値（未登録なら null か空文字）
   * @returns その項目に入れる値
   */
  const pick = (key: keyof FormState, value: string | null | undefined): string =>
    edited.has(key) ? form[key] : (value || form[key])
  return {
    ...form,
    name: pick('name', p.name),
    email: pick('email', p.email),
    phone: pick('phone', p.phone),
    postalCode: pick('postalCode', p.postal_code),
    prefecture: pick('prefecture', p.prefecture),
    city: pick('city', p.city),
    addressLine1: pick('addressLine1', p.address_line1),
    addressLine2: pick('addressLine2', p.address_line2),
  }
}

/** 確定したログイン状態のうち、ログインしていない（ゲスト）を表す値（会員ならその会員のユーザー ID を使う） */
const GUEST_IDENTITY = 'guest'

/** 送料の取得の状態（idle: 未選択か取得済み / loading: 取得中 / error: 取得に失敗） */
type ShippingStatus = 'idle' | 'loading' | 'error'

/**
 * 経過時間で失敗にする Promise を作る（Square の読み込みが固まったとき用）
 * @param p - 待つ Promise
 * @param ms - 待つ最大の時間（ミリ秒）
 * @returns p の結果。時間切れなら Error('timeout') で失敗する
 */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))])
}

/**
 * カートの行から、中身（商品 ID と数量）だけを表す文字列を作る（並び順・価格に左右されない）。
 * 購入 ID の署名のカート部分（signatureCartPart）とそのまま比べられる形
 * @param lines - カートの行
 * @returns 比較用の文字列
 */
function cartKeyOf(lines: CartItem[]): string {
  return cartLinesKey(lines.map((i) => ({ product_id: i.product.id, quantity: i.quantity })))
}

/**
 * localStorage に保存されているカート（別タブが更新した内容を含む）の中身を表す文字列を読む。
 * 1. 保存先を読めるか確かめる（プライベートモードなどで読めないときは undefined。別タブと共有できていないので比べない）
 * 2. 読めたら loadCart と同じ規則で行を整え、cartKeyOf と同じ形の文字列にする
 * @returns 保存中のカートの文字列。保存先を読めなければ undefined
 */
function readStoredCartKey(): string | undefined {
  // 1. 読めるか
  try {
    localStorage.getItem(CART_STORAGE_KEY)
  } catch {
    return undefined
  }
  // 2. 整えて文字列にする
  return cartKeyOf(loadCart())
}

/**
 * 購入手続きのロックの中で行う、注文の送信の結果（ロックの外で画面を動かすために返す）
 * - done: 注文が完了した（完了の記録・購入 ID の消去・カートを空にする・完了ページへの移動まで済んでいる）
 * - confirmRepeat: 同じ内容で、まだ「もう一度注文する」で承認していない完了の記録があった（record がその記録。注文は送っていない）
 * - confirmChange: 内容変更の確認が要る（前回の送信と内容が違う・別のタブが別の購入 ID を保存した。注文は送っていない）
 * - formChanged: 「注文を確定する」を押したあと、ロックを取るまでの間にフォームかカートの内容が変わった（古い内容で送らないよう、注文は送っていない）
 * - failed: 注文 API が失敗した（err がそのエラー。購入 ID を捨てるかどうかの処理はロックの中で済んでいる）
 * - memberChanged: 会員として注文しようとしたが、押した時点の会員と、送る直前の会員が違った・ログアウトしていた
 *   （別のタブでのログインの切り替えなど。注文は送っていない。購入 ID にも触っていない）
 * - ownerMismatch: 未解決の購入 ID（checkoutId）が、今と違うログイン状態で作られたもの（持ち主が不明で今が会員のときも含む）。
 *   通常の注文は送らず、先に前回の注文の状況を確かめる（購入 ID は捨てない）
 */
type SubmitOutcome =
  | { kind: 'done' }
  | { kind: 'confirmRepeat'; record: CompletedCheckout }
  | { kind: 'confirmChange' }
  | { kind: 'formChanged' }
  | { kind: 'storageBlocked' }
  | { kind: 'failed'; err: unknown }
  | { kind: 'memberChanged' }
  | { kind: 'ownerMismatch'; checkoutId: string }

/**
 * Square 決済を使った注文手続きページ
 * @returns 注文手続きの画面（カートが空なら案内とショップへのリンク）
 */
export default function Checkout() {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // カートの中身と、注文後に空にする・最新の商品情報で更新する関数
  const { items, clear, syncProducts, remove } = useCart()
  // 注文が済んだら完了ページへ移るため
  const navigate = useNavigate()
  // どのブランドのショップとして動いているか（戻り先・完了ページのパス）
  const scope = useShopScope()
  // label と入力欄を結び付ける id の先頭部分（ページ内で重ならないようにする）
  const uid = useId()
  // Square のカード入力欄（読み込めたら入る）
  const cardRef = useRef<SquareCard | null>(null)
  // カード入力欄の準備ができたら true
  const [sdkReady, setSdkReady] = useState(false)
  // 入力フォームの値
  const [form, setForm] = useState<FormState>(BLANK)
  // 入力フォームの最新値（ロックを取ったあとに、押した時点から変わっていないかを確かめるため）
  const formValuesRef = useRef(form)
  formValuesRef.current = form
  /** お届け方法とイベント受け取りの選択 */
  const [deliveryMethod, setDeliveryMethod] = useState<DeliveryMethod>('standard')
  // 今選んでいるお届け方法の最新値（送信後に遅れて届いた 409 の処理で、送信時ではなく今の方法を読むため）
  const deliveryMethodRef = useRef(deliveryMethod)
  deliveryMethodRef.current = deliveryMethod
  // 受け取りに選んだイベントの ID（未選択は空文字）
  const [eventId, setEventId] = useState('')
  // 今選んでいる受け取りイベントの最新値（ロックを取ったあとに、押した時点から変わっていないかを確かめるため）
  const eventIdRef = useRef(eventId)
  eventIdRef.current = eventId
  // 受け取りに選べる公開中のイベントの一覧
  const [events, setEvents] = useState<Event[]>([])
  // イベント一覧の取得状況
  const [eventsStatus, setEventsStatus] = useState<'idle' | 'loading' | 'error'>('idle')

  // イベント選択時に公開中の開催予定を取得する。画面を離れた後の応答は無視する。
  useEffect(() => {
    if (deliveryMethod !== 'event') return
    let cancelled = false
    setEventsStatus('loading')
    api.events.list().then((list) => { if (!cancelled) { setEvents(list.filter((event) => event.is_published !== false && !event.is_past)); setEventsStatus('idle') } })
      .catch(() => { if (!cancelled) setEventsStatus('error') })
    return () => { cancelled = true }
  }, [deliveryMethod])
  // 選んだ都道府県の、サイズ（文字列）別の送料の表（未選択・取得中・失敗のときは null）
  const [shippingFees, setShippingFees] = useState<Record<string, number> | null>(null)
  // 送料の取得の状態（通信の状態。サイズが表に無いときの扱いは下の shippingStatus で重ねる）
  const [fetchStatus, setFetchStatus] = useState<ShippingStatus>('idle')
  // 送料の「再取得」を押した回数（取り直しのきっかけ）
  const [shippingRetry, setShippingRetry] = useState(0)
  // 送料変更の 409 のあとの商品の取り直しに失敗したか（true の間は送料を確定させず、「送料を再取得」の案内を出す）
  const [cartRefreshFailed, setCartRefreshFailed] = useState(false)
  // 今選んでいる都道府県の最新値（送信後に届く応答が、今の選択と一致するかの判定に使う）
  const prefectureRef = useRef('')
  prefectureRef.current = form.prefecture
  // 商品の再取得（最新の価格・発送サイズ・在庫）が進行中か（true の間は注文ボタンを押せない）
  const [refreshing, setRefreshing] = useState(false)
  // 商品の再取得に付けるリクエスト番号（開始のたびに増やす。古い番号の応答は捨てる）
  const refreshSeqRef = useRef(0)
  // 最新の商品の再取得が成功したか（すべての商品を取り直せたら true）。計測だけに使い、注文の処理には使わない。
  // 用途は 2 つ: begin_checkout を送るかの判定と、purchase で商品名（item_name）を付けるかの判定（失敗なら名前を外す）
  const lastRefreshOkRef = useRef(false)
  // 最新のカートの行（効果の中から、開始時点ではなく今のカートを読むため）
  const itemsRef = useRef(items)
  itemsRef.current = items
  // 注文を送信した購入 ID と、そのときのカート・都道府県を表す署名（別タブが localStorage を消しても、409 後の再送で同じ ID を使うため）。
  // owner は、その購入 ID を作ったときのログイン状態（'guest' か会員のユーザー ID。会員機能が無ければ無い =「不明」）
  const sentCheckoutRef = useRef<{ signature: string; id: string; owner?: string } | null>(null)
  // 内容の変更の確認を求めている署名（カート・都道府県などが変わるたびに値が合わなくなり、確認の表示は自然に消える）
  const [changeConfirmSignature, setChangeConfirmSignature] = useState<string | null>(null)
  // 同じ内容の注文が直近に完了しているため確認を求めている署名・その注文番号・確認の枠に出した完了の記録の購入 ID
  // （署名が変われば確認の表示は自然に消える。無ければ null）
  const [completedConfirm, setCompletedConfirm] = useState<{ signature: string; orderNo: string; recordId: string } | null>(null)
  // 利用者が「もう一度注文する」を押して承認した完了の記録の購入 ID の集まり（ボタン押下と同じ送信の中で読むため ref）。
  // 承認は署名ではなく確認の枠に出した記録 1 件ごとに結び付ける（承認のあとに別タブで同じ内容の別の注文が完了したら、確認し直す）
  const confirmedRepeatIdsRef = useRef<Set<string>>(new Set())
  // 別のタブが購入手続きのロックを持っていて、空くのを待っているか（true の間は案内を出し、注文・確認のボタンを押せない）
  const [lockWaiting, setLockWaiting] = useState(false)
  // 前回の注文の確認で、内容変更の確認の枠から指定された対象の購入 ID（失敗のあと、下の確認の枠のボタンで再試行するときも同じ ID を確かめるため。
  // 指定が無い・確認が済んだ・対象が見つからなかったときは null）
  const recoverTargetRef = useRef<string | null>(null)
  // 画面を離れたら、購入手続きのロックを待つのをやめるための中止の合図（表示中に 1 つ作る）
  const unmountAbortRef = useRef<AbortController | null>(null)
  // 注文の送信状態
  const [status, setStatus] = useState<'idle' | 'loading' | 'error'>('idle')
  // フォームの下に出すエラー文
  const [errorMsg, setErrorMsg] = useState('')
  // 最新の商品情報と比べて変わった点のお知らせ
  const [notices, setNotices] = useState<CartNotice[]>([])
  // 「前回の注文の状況を確認する」の状態（loading の間はボタンを押せない）
  const [recoverStatus, setRecoverStatus] = useState<'idle' | 'loading'>('idle')
  // 前回の注文の確認に失敗したときに、確認ボタンの下に出す文言（空なら出さない）
  const [recoverMsg, setRecoverMsg] = useState('')
  // 前回の注文の確認が進行中か（同じ送信の中で読むため ref にも持つ。進行中は注文の送信と二重に走らせない）
  const recoveringRef = useRef(false)
  // 前回の注文は完了していたが、カートが変わった・画面の状態が変わったなどで完了ページへ進まなかったときの案内（空なら出さない）
  const [recoverNotice, setRecoverNotice] = useState('')
  // 購入画面がまだ表示中か（アンマウントで false。遅れて届いた確認の応答で、離れたあとのカートを空にしたり遷移したりしないため）
  const mountedRef = useRef(true)
  // 注文フォームの要素（確認の枠のボタン（type="button"）から、フォームの検証と送信を requestSubmit で始めるため）
  const formRef = useRef<HTMLFormElement>(null)
  // 今のページのパス（「ログインして購入」でログイン画面に戻り先として渡す）
  const location = useLocation()
  // 会員のログイン状態（会員機能の公開フラグが無ければ見ない。未ログインのまま）
  const memberState = useMemberSession(MEMBERS_ENABLED)
  // 会員のログイン状態を確認している最中か（会員機能があるときだけ。true の間は入力欄とカード入力欄を操作できない。ふつうは一瞬）。
  // 確認に失敗した（error）ときは確認中とせず、ゲストとして入力・購入できるようにする（ログイン状態はゲストとして扱う）
  const memberSessionPending = MEMBERS_ENABLED && memberState.status === 'loading'
  // 「ログインせずに購入」を選んだか（true の間は、ログイン中でも会員のトークンを付けずにゲストとして注文する）
  const [guestChosen, setGuestChosen] = useState(false)
  // 会員情報を自動入力した会員のユーザー ID（自動入力していなければ null。決定 7: 送る直前に、この会員のままかを確かめる）
  const [autofilledUserId, setAutofilledUserId] = useState<string | null>(null)
  // autofilledUserId の最新値（送信の処理の中で、押した時点ではなく今の値を読むため）
  const autofilledUserIdRef = useRef<string | null>(null)
  autofilledUserIdRef.current = autofilledUserId
  // 会員情報の読み込みの番号（新しい読み込み・会員の切り替わりのあとに届いた古い応答は捨てる）
  const memberLoadSeqRef = useRef(0)
  // 会員まわりのお知らせ（会員情報を読めなかった・ログインの状態が変わったなど。空なら出さない）
  const [memberNotice, setMemberNotice] = useState('')
  // 購入画面で最後に確定したログイン状態（会員のユーザー ID か GUEST_IDENTITY。まだ確定していなければ null）。
  // ログイン状態の確認が終わるまでは入力欄・カード入力欄を操作できないので、入力はいつもこの状態の人のもの。
  // 確定した状態が別のもの（ゲスト→会員・会員→ゲスト・会員 A→会員 B）に変わったら、入力の有無に関係なく入力をまとめて消す
  const confirmedIdentityRef = useRef<string | null>(null)
  // 開いてから一度でも、ログイン状態が変わって入力を消したか（消したあとも「前回の注文の状況を確認する」を残すかの判定に使う）
  const [identityChangedSinceOpen, setIdentityChangedSinceOpen] = useState(false)
  // 利用者が手で入力した項目の名前の集まり（同じログイン状態の中で、遅れて届いた会員情報で手で入れた項目を上書きしないため。
  // ログイン状態が変わったら消す）
  const editedFieldsRef = useRef<Set<keyof FormState>>(new Set())
  // 会員情報の読み込みをやり直すきっかけ（送信の直前に会員の変わりを見つけたときに増やす）
  const [memberReloadKey, setMemberReloadKey] = useState(0)
  // カード入力欄を作り直した回数（増やすと Square の効果が前の入力欄を片付けて、空の入力欄を作り直す）
  const [cardEpoch, setCardEpoch] = useState(0)
  // カード入力欄の作り直しを待っているか（注文の送信中は作り直さず、送信が終わってから作り直す）
  const [cardResetRequested, setCardResetRequested] = useState(false)
  // ログイン中の会員のポイント（残高・有効期限・スイッチ）。どの会員のものかを userId で持ち、別の会員の応答は使わない。
  // 読み込めていない・未ログインなら null（ポイントの欄は出さない）
  const [pointsInfo, setPointsInfo] = useState<{ userId: string; value: MemberPoints } | null>(null)
  // 「使うポイント」の入力中の文字列（空なら使わない）
  const [pointsInput, setPointsInput] = useState('')
  // ポイントの読み込みをやり直すきっかけ（409 のあとに残高・スイッチを読み直すときに増やす）
  const [pointsReloadKey, setPointsReloadKey] = useState(0)
  // 送信の処理の中で「今」使うポイントを読むための最新値（ロックを待つ間に入力が変わっていないかの確認に使う）
  const pointsToUseRef = useRef(0)
  // 画面を開いた時点で、結果を確認できていない前回の注文の手続き（購入 ID）が端末に残っていたか。
  // 残っていたなら、会員情報の自動入力のあとも「前回の注文の状況を確認する」を出し続ける（会員機能の公開フラグがあるときだけ）
  const [hadPendingAtOpen] = useState(() => MEMBERS_ENABLED && peekCheckoutEntry() !== null)

  /** ログイン中の会員のユーザー ID（未ログイン・確認中なら null。ポイントの読み込みの対象） */
  const pointsUserId = MEMBERS_ENABLED && memberState.status === 'signedIn' ? memberState.session?.userId ?? null : null
  /** ログイン中の会員のアクセストークン（ポイントの読み込みに使う） */
  const pointsToken = MEMBERS_ENABLED && memberState.status === 'signedIn' ? memberState.session?.accessToken ?? null : null
  /** pointsToken の最新値（トークンの更新のたびに読み込み直さないよう、効果の中ではこの ref から読む） */
  const pointsTokenRef = useRef<string | null>(null)
  pointsTokenRef.current = pointsToken

  // 1. ログイン中の会員のポイント（残高・有効期限・スイッチ）を読み込む。会員が変わる・読み込み直しのきっかけが増えたときだけ。
  //    読み込めなかったときはポイントの欄を出さない（ポイントを使わない購入はそのまま進められる）。古い応答は捨てる
  useEffect(() => {
    // 1-1. 未ログインなら空にして終わる
    if (!pointsUserId) {
      setPointsInfo(null)
      setPointsInput('')
      return
    }
    // 1-2. 読み込む
    let cancelled = false
    const token = pointsTokenRef.current
    if (!token) return
    api.members.points(token)
      .then((value) => {
        if (cancelled) return
        setPointsInfo({ userId: pointsUserId, value })
        // スイッチが OFF になっていたら入力を消す
        if (!value.enabled) setPointsInput('')
      })
      .catch(() => { if (!cancelled) setPointsInfo(null) })
    return () => { cancelled = true }
  }, [pointsUserId, pointsReloadKey])

  /**
   * ログイン中の会員が変わった・ログアウトしたときに、前の人の入力をまとめて消す。
   * 消すもの: お客様情報・お届け先・備考、自動入力の記録、手で入れた項目の記録、カード入力欄（作り直す）、
   * 「もう一度注文する」の承認とその確認の表示、内容の変更の確認の表示。
   * 残すもの: 結果を確認できていない購入 ID（checkout_id）と、完了した注文の記録（二重の決済を防ぐため）
   * @param message - 会員まわりのお知らせに出す文（空なら出さない）
   * @returns なし
   */
  const resetForMemberChange = (message: string) => {
    // 1. 読み込み中の会員情報の応答を古いものにする（新しい読み込みの番号は、このあとに発行する）
    memberLoadSeqRef.current += 1
    // 2. 手で入れた項目・自動入力の記録を消す
    editedFieldsRef.current.clear()
    autofilledUserIdRef.current = null
    setAutofilledUserId(null)
    // 3. フォームを空に戻す（備考も消す）
    setForm(BLANK)
    // 4. 再注文の承認と確認の表示、内容の変更の確認の表示を消す
    confirmedRepeatIdsRef.current.clear()
    setCompletedConfirm(null)
    setChangeConfirmSignature(null)
    // 5. カード入力欄の作り直しを頼む（注文の送信中なら、送信が終わってから作り直す）
    setCardResetRequested(true)
    // 6. 知らせ、入力を消したことを覚える
    setMemberNotice(message)
    setIdentityChangedSinceOpen(true)
  }

  // ログインの状態が決まった・変わったときの処理を、一つの効果の中で順番に行う。
  // 1. 会員機能が無い・ログインの状態の確認中なら何もしない（確認中は入力欄・カード入力欄を操作できない）
  // 2. 今のログイン状態を決める（ログイン中なら会員のユーザー ID、そうでなければ GUEST_IDENTITY）
  // 3. 前に確定した状態と違えば（ゲスト→会員・会員→ゲスト・会員 A→会員 B）、入力の有無に関係なく前の入力をまとめて消して知らせ、
  //    今の状態を確定した状態として覚える（初めて確定したときは消さない。まだ何も入力できていないため）
  // 4. ログイン中で「ログインせずに購入」を選んでおらず、まだこの会員の情報を入れていなければ、会員情報を読む
  //    （読み込みの番号は 3 で古い要求を無効にしたあとに発行するので、切り替わった直後の新しい会員の読み込みは捨てられない）
  // 5. 応答が届いた時点で、まだ同じ会員でログイン中か・確定した状態がこの会員のままかを確かめてから、手で入れていない項目だけに入れる
  // 6. 読めなければ（管理者のアカウント・メール未確認など）理由を出し、ゲストとして購入できるようにする
  useEffect(() => {
    // 1. 何もしない場合
    if (!MEMBERS_ENABLED || memberState.status === 'loading') return
    // 2. 今のログイン状態
    /** ログイン中の会員のユーザー ID（未ログイン・設定が無い・確認に失敗した（error。ゲストとして扱う）なら null） */
    const userId = memberState.status === 'signedIn' && memberState.session ? memberState.session.userId : null
    /** 今のログイン状態 */
    const identity = userId ?? GUEST_IDENTITY
    // 3. 前に確定した状態との突き合わせ
    if (confirmedIdentityRef.current !== null && confirmedIdentityRef.current !== identity) {
      resetForMemberChange(t(
        'ログインの状態が変わったため、入力されていたお客様情報・お届け先・備考とカード情報を消しました。お手数ですが、もう一度入力してください。',
        'Your login status changed, so the customer details, shipping address, note and card information you entered were cleared. Please enter them again.',
      ))
    }
    confirmedIdentityRef.current = identity
    // 4. 会員情報を読むか
    if (userId === null || guestChosen || autofilledUserIdRef.current === userId) return
    memberLoadSeqRef.current += 1
    /** この読み込みの番号 */
    const seq = memberLoadSeqRef.current
    loadMemberProfile()
      .then(async (p) => {
        // 5. まだ同じ会員か（番号と、今のセッションの両方で確かめる）
        if (seq !== memberLoadSeqRef.current || !mountedRef.current) return
        const now = await getMemberSession()
        if (seq !== memberLoadSeqRef.current || !mountedRef.current || now?.userId !== userId) return
        // 確定したログイン状態が、もうこの会員でなければ入れない
        if (confirmedIdentityRef.current !== userId) return
        /** 手で入れた項目の名前の写し（setForm の関数が後で呼ばれても、この時点の記録で決めるため） */
        const edited = new Set(editedFieldsRef.current)
        setForm((f) => fillFormFromProfile(f, p, edited))
        autofilledUserIdRef.current = userId
        setAutofilledUserId(userId)
        setMemberNotice('')
      })
      .catch((err: unknown) => {
        // 6. 読めなかった
        if (seq !== memberLoadSeqRef.current || !mountedRef.current) return
        setMemberNotice(t(
          `会員情報を読み込めませんでした。ログインせずに購入できます。（${memberErrorMessage(err, t)}）`,
          `We could not load your member information. You can still check out without logging in. (${memberErrorMessage(err, t)})`,
        ))
      })
    // 言語の切り替えでは読み込み直さない（resetForMemberChange は毎回作り直されるが、中で使う値は ref と state の更新関数だけ）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [memberState.status, memberState.session?.userId, guestChosen, memberReloadKey])

  // カード入力欄の作り直しを頼まれていて、注文の送信中でなければ作り直す
  // （送信中に作り直すと、カードのトークン化の途中で入力欄が消えるため、送信が終わるのを待つ）
  useEffect(() => {
    if (!cardResetRequested || status === 'loading') return
    setCardResetRequested(false)
    setSdkReady(false)
    setCardEpoch((n) => n + 1)
  }, [cardResetRequested, status])

  // 表示中かどうかを mountedRef に記録する（開発時の StrictMode の付け外しでも正しくなるよう、付いたときに true へ戻す）。
  // あわせて、画面を離れたら購入手続きのロックを待つのをやめる（離れたあとにロックが空いて、注文や確認が走らないように）
  useEffect(() => {
    // 1. 表示中にし、ロック待ちの中止の合図を作る
    mountedRef.current = true
    /** この表示の間のロック待ちの中止の合図 */
    const controller = new AbortController()
    unmountAbortRef.current = controller
    // 2. 離れたら表示中でなくし、ロック待ちを中止する（ロックを取ったあとの処理は止めない）
    return () => {
      mountedRef.current = false
      controller.abort()
    }
  }, [])

  // ページを開いたときに 1 回だけ、カートの商品を最新の情報に取り直す。
  // 値段・名前・在庫をカートに反映し、画面の合計と実際の請求額がずれないようにする（取り直しは下の共通処理 refreshCartProducts）
  useEffect(() => {
    if (items.length === 0) return
    void refreshCartProducts(items, false)
    // 開いたときの 1 回だけ確認する（カートを更新するたびに取り直すと、更新→取得→更新と繰り返してしまう）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Square Web Payments SDK を読み込み、カード入力欄を作る（cardEpoch が増えたら、前の入力欄を片付けて空の入力欄を作り直す）。
  // 会員のログイン状態の確認中（memberSessionPending）は作らない（確定する前の人がカードを入れられないようにするため）
  useEffect(() => {
    // ID が無い・ログイン状態の確認中なら読み込まない（カード入力欄は「読み込み中」のまま）
    if (!SQUARE_APP_ID || memberSessionPending) return

    // Square は localhost では動かないので、開発中は案内だけ出す
    const hostname = window.location.hostname
    if (hostname === 'localhost' || hostname === '127.0.0.1') {
      setErrorMsg(t('Square決済はlocalhostでは動作しません。本番サイト（ei8htplants.com）でご確認ください。', 'Square payments do not work on localhost. Please visit the live site (ei8htplants.com) to test.'))
      return
    }

    // 画面を離れたら、読み込みの途中でも以降の処理をやめる
    let cancelled = false
    /**
     * 読み込んだ SDK でカード入力欄を作り、画面に取り付ける
     * @returns なし（失敗したらエラー文を出す）。
     */
    const setupCard = async () => {
      if (cancelled) return
      try {
        // 1. Square の決済オブジェクトを作る
        if (!window.Square) throw new Error('Square SDK not loaded')
        /** この注文のカード入力欄を作る Square Payments インスタンス */
        const payments = window.Square.payments(SQUARE_APP_ID, SQUARE_LOCATION_ID)
        // 2. カード入力欄を作る（画面を離れていたら片付ける）
        const card = await withTimeout(payments.card(), 10000)
        if (cancelled) { card.destroy?.(); return }
        // 3. 画面の入れ物に取り付ける
        await withTimeout(card.attach('#square-card-container'), 10000)
        if (cancelled) { card.destroy?.(); return }
        cardRef.current = card
        setSdkReady(true)
      } catch (e: unknown) {
        if (!cancelled) {
          // 時間切れとそれ以外で案内を分ける
          const msg = e instanceof Error && e.message === 'timeout'
            ? t('カード入力フォームの読み込みがタイムアウトしました。ページを再読み込みしてください。', 'Card form timed out. Please reload the page.')
            : t('カード入力フォームの読み込みに失敗しました。', 'Failed to load the card form.')
          setErrorMsg(msg)
        }
      }
    }
    // 作り直し（会員の切り替わりのあと。cardEpoch > 0）で SDK がすでに読み込まれていれば、script を足さずにカード入力欄だけ作る
    // （開いたときは、これまでどおり必ず script を足して読み込む）
    if (cardEpoch > 0 && window.Square) {
      void setupCard()
      return () => {
        cancelled = true
        cardRef.current?.destroy?.()
        cardRef.current = null
      }
    }
    // SDK を読み込む script 要素
    const script = document.createElement('script')
    script.src = SQUARE_SDK_URL
    script.onload = () => { void setupCard() }
    script.onerror = () => { if (!cancelled) setErrorMsg(t('決済システムの読み込みに失敗しました。', 'Failed to load the payment system.')) }
    document.head.appendChild(script)
    // 画面を離れた（または作り直す）ときはカード入力欄と script 要素を片付ける
    return () => {
      cancelled = true
      cardRef.current?.destroy?.()
      cardRef.current = null
      if (document.head.contains(script)) document.head.removeChild(script)
    }
    // SDK の読み込みはページを開いたとき（ログイン状態の確認が終わったとき）と、カード入力欄の作り直しを頼まれたときだけ
    // （言語の切り替えで読み込み直さない）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cardEpoch, memberSessionPending])

  // 都道府県を変えたら（または「送料を再取得」・送料変更の 409 のあと）送料の表と商品の最新情報を取り直す。
  // 素早く選び直したときに、前の都道府県の応答が後から届いても捨てる
  useEffect(() => {
    if (deliveryMethod !== 'standard' || !form.prefecture) {
      setShippingFees(null)
      setFetchStatus('idle')
      // 送料を使わない・都道府県が未選択の間は、前の取り直しの失敗を「送料を確定できない」理由に残さない
      setCartRefreshFailed(false)
      return
    }
    // 商品の最新情報も取り直す（発送サイズの変更を反映するため）。再取得のきっかけが 409 などのとき（shippingRetry > 0）はキャッシュを使わない。
    // 古い応答は番号で捨て、最新の取り直しが失敗したときだけ「再取得」の案内を出す
    setCartRefreshFailed(false)
    void refreshCartProducts(itemsRef.current, shippingRetry > 0).then((ok) => { if (ok === false) setCartRefreshFailed(true) })
    // 都道府県を選び直したあとに届いた前の応答は使わない
    let cancelled = false
    setShippingFees(null)
    setFetchStatus('loading')
    // 送料を取り直すので、前回の注文の確認の結果の文言は消す（再び失敗して確認の枠が出たときに古い文言を残さない）
    setRecoverMsg('')
    api.shipping.getFees(form.prefecture)
      .then((r) => {
        if (cancelled) return
        setShippingFees(r.fees)
        setFetchStatus('idle')
      })
      .catch(() => {
        if (cancelled) return
        setShippingFees(null)
        setFetchStatus('error')
      })
    return () => { cancelled = true }
    // refreshCartProducts は描画のたびに作り直される関数。依存に入れると毎回やり直しになるため、都道府県・再試行・お届け方法の変化だけで動かす
    // （決済の画面なので useCallback にせず、動きを変えない）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.prefecture, shippingRetry, deliveryMethod])

  /**
   * カートの商品を最新の情報（発送サイズ・価格・在庫）に取り直して反映する。
   * 送料変更の 409 のあと、管理画面で商品の発送サイズが変わっていても、新しいサイズで内訳と合計を直すために使う
   * 1. リクエスト番号を進め、取り直し中の印（refreshing）を立てる（完了するまで注文ボタンを押せない）
   * 2. 各商品の最新情報を取る（削除済みは 'gone'、通信の失敗などは null。fresh ならキャッシュを使わない）
   * 3. 自分より新しい取り直しが始まっていたら、この応答は捨てる
   * 4. 照合して、削除対象を外し、最新情報をカートに反映し、お知らせを出す
   * 5. 1 つでも取れなかった（null）商品があれば失敗とする
   * @param snapshot - 取り直しを始めた時点のカートの行
   * @param fresh - true ならブラウザ・CDN のキャッシュを避けて取る
   * @returns すべて取れたら true、取れない商品があれば false、古い応答として捨てたら null
   */
  const refreshCartProducts = async (snapshot: typeof items, fresh: boolean): Promise<boolean | null> => {
    // 1. 番号を進めて、取り直し中にする
    refreshSeqRef.current += 1
    /** この取り直しの番号 */
    const seq = refreshSeqRef.current
    // 計測用: 最新の取り直しが成功したかの印を、成功が分かるまで false にしておく
    lastRefreshOkRef.current = false
    setRefreshing(true)
    try {
      // 2. 最新の情報を取る
      /** 商品ごとの取得結果 */
      const results: CartProductLookupResult[] = await Promise.all(snapshot.map((i) => api.products.get(i.product.id, false, fresh).catch((e: unknown): 'gone' | null =>
        e instanceof ApiError && e.status === 404 ? 'gone' : null,
      )))
      // 3. 古い応答は捨てる（新しい取り直しの結果を上書きしない）
      if (seq !== refreshSeqRef.current) return null
      // 4. 照合して反映する
      const { latest, removedIds, notices: found } = reconcileCartProducts(snapshot, results)
      removedIds.forEach((productId) => remove(productId))
      syncProducts(latest)
      setNotices(found)
      // 5. 取れなかった商品の有無
      /** すべての商品を取り直せたか */
      const ok = results.every((r) => r !== null)
      // 計測用: 最新の取り直しの成否を残す（購入手続きの開始は、成功したときだけ送る）
      lastRefreshOkRef.current = ok
      return ok
    } finally {
      // 最新の取り直しだけが、取り直し中の印を下ろす
      if (seq === refreshSeqRef.current) setRefreshing(false)
    }
  }

  /**
   * 「送料を再取得」を押したときの処理。送料の表と商品の最新情報を取り直す
   * @returns なし
   */
  const retryShipping = () => {
    // 送料の表と商品の最新情報は、shippingRetry の変化で上の効果がまとめて取り直す
    setShippingRetry((n) => n + 1)
  }

  /**
   * お知らせ 1 件を今の言語の文章にする
   * @param n - お知らせ
   * @returns 表示する文章
   */
  const noticeText = (n: CartNotice): string => {
    if (n.kind === 'soldout') {
      return t(`「${n.name}」は売り切れのためカートから削除しました`, `"${n.name}" has been removed from your cart as it is sold out`)
    }
    if (n.kind === 'removed') {
      return t(`「${n.name}」は販売を終了したためカートから削除しました`, `"${n.name}" has been removed from your cart as it is no longer available`)
    }
    if (n.kind === 'unchecked') {
      return t(
        `「${n.name}」の最新の在庫・価格を確認できませんでした。通信状況をご確認のうえ、ページを再読み込みしてください`,
        `Could not check the latest stock and price of "${n.name}". Please check your connection and reload the page.`,
      )
    }
    if (n.kind === 'stock') {
      return t(`「${n.name}」の在庫が${n.stock}点になりました（数量を変更しました）`, `"${n.name}" now has only ${n.stock} in stock (quantity updated)`)
    }
    return t(
      `「${n.name}」の価格が ${formatYen(n.oldPrice)} から ${formatYen(n.newPrice)} に変わりました。合計は新しい価格で計算しています`,
      `The price of "${n.name}" has changed from ${formatYen(n.oldPrice)} to ${formatYen(n.newPrice)}. The total reflects the new price.`,
    )
  }

  // お知らせの枠。黄色の背景で、カートの変更を目立たせる
  const noticeBox = notices.length > 0 && (
    <div role="status" style={{ background: '#fff8e1', border: '1px solid #f0c040', padding: '16px 24px', marginBottom: 32, fontFamily: "var(--font-body)" }}>
      {notices.map((n, i) => (
        <p key={i} style={{ fontSize: 13, color: '#856404', margin: i === 0 ? 0 : '8px 0 0' }}>{noticeText(n)}</p>
      ))}
    </div>
  )

  // 見出し用（明朝体）の書体
  const SERIF = "var(--font-heading)"
  // 本文用（ゴシック体）の書体
  const SANS = "var(--font-body)"
  // ページの背景色（生成り）
  const BG = 'var(--c-bg, #faf9f7)'

  /**
   * 購入手続きのロックを待つ時間の上限を超えたときの文言を返す（購入 ID には触らずに止めたことを伝える）
   * @returns 今の言語の文言
   */
  const lockTimeoutMessage = (): string => t(
    '別のタブでの注文の手続きが終わりませんでした。時間をおいてもう一度お試しください。',
    'The checkout in another tab did not finish. Please try again later.',
  )

  /**
   * withCheckoutLock に渡す、この画面の共通の設定を作る。
   * 別のタブがロックを持っていてすぐに取れないときは「別のタブで手続き中」の案内を出し（lockWaiting）、
   * 画面を離れたらロックを待つのをやめる
   * @returns ロックの設定
   */
  const checkoutLockOptions = () => ({
    onWaiting: () => { if (mountedRef.current) setLockWaiting(true) },
    signal: unmountAbortRef.current?.signal,
  })

  /**
   * 「前回の注文の状況を確認する」を押したときの処理。この端末に保存済みの購入 ID で
   * 前回の注文が完了しているかをサーバーに確かめる（新しい決済は始めない）。
   * 応答は遅れて届くことがあるため、届いた時点の状態を確かめてから ID・カート・画面を動かす。
   * 確かめる ID の読み取りから、確認の呼び出し・ID の消去・完了の記録・カートの処理までは、購入手続きのロックの中で行う
   * （その間に別のタブが購入 ID を保存・削除しないので、読んでから消すまでの間に別の購入の ID を消すことがない）
   * 1. 確認中・確かめる ID が無いときは何もしない。確認中にする（ボタンを無効にし、注文の送信とも同時に走らせない）
   * 2. 購入手続きのロックを取る（別のタブが持っていれば空くまで待ち、その間は案内を出す。上限を超えたら文言を出して止める）
   * 3. ロックの中で、確かめる購入 ID と、その ID の署名を決め直す。
   *    - targetId（内容変更の確認の枠が対象にしている ID）が渡されたとき: この画面で送信済みの ID か端末に保存中の ID の
   *      どちらかと一致すれば、そちらを使う（別のタブが保存した ID が対象なら、その ID と一緒に保存されている署名）。
   *      ロックを待つ間に対象の ID が無くなっていたら（別のタブで確認が済んだなど）、別の ID の状況を確かめてしまわないよう、
   *      確認は送らずに止め、状況が変わったことを案内する（targetId の引き継ぎもやめる）
   *    - 渡されていないとき: これまでどおり、この画面で送信済みのものを優先し、無ければ localStorage に ID と一緒に保存している
   *      署名を使う。どちらも無ければ（別のタブが確認を済ませたなど）何もしない
   *    targetId は recoverTargetRef に控え、失敗（503 など）のあとに下の確認の枠のボタンで再試行するときも同じ ID を確かめる
   * 4. POST /orders/recover を呼ぶ
   * 5. 成功したら（5-6 までロックの中で行う）:
   *    5-0. 確かめた購入 ID の持ち主が今のログイン状態と合わない（会員の切り替えの前の人の注文）なら、完了ページへは移らず、
   *         カートも消さず、前の人の注文の内容（注文番号など）も出さずに「前の注文が完了していた」とだけ案内し、
   *         同じ ID のときだけ購入 ID を捨てる（次は今の人の新しい購入 ID で注文できる。完了の記録には残さない）
   *    5-1. 署名がわかれば「完了した購入の記録」に残す（別タブに同じカート・配送条件が残っていても、注文前に確認を出すため）
   *    5-2. 保存中の ID が確かめた ID と同じときだけ捨てる（確認中に別タブ・新しい購入が保存した ID は消さない）。
   *         この画面の送信済みの ID も、確かめた ID のときだけ忘れる
   *    5-3. 表示中でなければ、カートにも画面にも触らない
   *    5-4. 画面のカートが空なら（空にするものが無いので）そのまま完了ページへ
   *    5-5. 確かめた ID の署名のカート部分・応答時点の画面のカート・localStorage に保存されているカート（別タブの変更を含む）が
   *         すべて一致し、確認中に別の購入 ID が保存されていないときだけ、カートを空にして完了ページへ（完了ページには注文 ID だけを渡す。
   *         今のフォームの名前・メールは前回の注文のものと限らないため渡さない）
   *    5-6. 一致しない・別の購入 ID が保存されている・保存中のカートを読めないときはカートには触らず、
   *         「前回の注文は完了していました（注文番号 …）」の案内だけ出す
   * 6. 失敗したら購入 ID は保持したまま、表示中なら文言を出す（確認できる注文が無い 404・いまは確認できない 503・429・502・通信失敗など）。
   *    ロック待ちの時間切れなら「時間をおいてもう一度お試しください」、画面を離れての中止なら何も出さない
   * @param targetId - 確かめたい購入 ID（内容変更の確認の枠から押したとき、またはその再試行のときに、対象の ID を渡す。省略時は従来の順で選ぶ）
   * @returns なし
   */
  const handleRecover = async (targetId?: string) => {
    // 1. 確認中・確かめる ID が無いときは何もしない（ID はロックの中で決め直す。ここではボタンの押し間違いを防ぐだけ）
    if (recoveringRef.current || !(sentCheckoutRef.current ?? peekCheckoutEntry())) return
    // 会員機能があり、ログイン状態がまだ確定していなければ何もしない（ボタンも押せないようにしている。
    // 確定する前に確かめると、だれの注文として扱うかを決められないため）
    if (MEMBERS_ENABLED && confirmedIdentityRef.current === null) return
    /** 確認を始めたときの確定したログイン状態（会員機能が無ければ null。応答のときに今の状態と比べる） */
    const recoverStartIdentity = MEMBERS_ENABLED ? confirmedIdentityRef.current : null
    // 排他できない環境では保存中の別の購入 ID を誤って消す恐れがあるため、確認も行わない。
    if (!getCheckoutLockManager()) {
      setRecoverMsg(t('このブラウザでは安全に注文状況を確認できません。同じブラウザを最新版に更新してお試しいただくか、お問い合わせください。', 'This browser cannot safely check your order. Update this browser and try again, or contact us.'))
      return
    }
    // 1. 確かめる対象の ID を控える（失敗のあとの再試行で同じ ID を引き継ぐため。指定が無ければ控えも無し）
    recoverTargetRef.current = targetId ?? null
    // 1. 確認中にする
    recoveringRef.current = true
    setRecoverStatus('loading')
    setRecoverMsg('')
    setRecoverNotice('')
    try {
      // 2. 購入手続きのロックを取り、ID の読み取りからカートの処理までをその中で行う
      await withCheckoutLock(async () => {
        // ロックを取れたので「別のタブで手続き中」の案内を消す
        if (mountedRef.current) setLockWaiting(false)
        // 3. 確かめる購入 ID と署名を、ロックの中で決め直す
        /** この画面で送った購入（無ければ null） */
        const sentNow: CheckoutEntry | null = sentCheckoutRef.current
        /** 端末に保存中の購入（無ければ null） */
        const storedNow: CheckoutEntry | null = peekCheckoutEntry()
        /** 確かめたい ID と一致する購入（指定が無い・どちらとも一致しなければ null） */
        const targeted: CheckoutEntry | null = targetId === undefined ? null
          : sentNow?.id === targetId ? sentNow
            : storedNow?.id === targetId ? storedNow
              : null
        // 3-1. 対象の ID が指定されていたのに見つからなければ、別の ID は確かめずに止めて案内する（引き継ぎもやめる）
        if (targetId !== undefined && targeted === null) {
          recoverTargetRef.current = null
          if (mountedRef.current) {
            setRecoverMsg(t(
              '確認しようとしたご注文の手続きの状況が変わりました（別のタブで確認が済んだなど）。画面の内容をご確認のうえ、必要ならもう一度お試しください。',
              'The status of the checkout you tried to check has changed (for example, it was checked in another tab). Please review the page and try again if needed.',
            ))
          }
          return
        }
        /** 確認に使う購入 ID と署名（指定と一致したもの、指定が無ければこの画面で送ったもの、それも無ければ端末に保存済みのもの） */
        const entry: CheckoutEntry | null = targeted ?? sentNow ?? storedNow
        if (!entry) return
        /** 確認に使う購入 ID */
        const checkoutId = entry.id
        // 4. 前回の注文の状況を確かめる
        let order_id: string
        try {
          ;({ order_id } = await api.orders.recover(checkoutId))
        } catch (error) {
          // 封鎖済みが確定した場合だけ、対象 ID を条件付きで消して再注文できるようにする。
          const detail = error instanceof ApiError ? error.detail : null
          if (error instanceof ApiError && error.status === 404 && detail !== null && typeof detail === 'object' && 'code' in detail && detail.code === 'checkout_sealed') {
            resetCheckoutIdIf(checkoutId)
            if (sentCheckoutRef.current?.id === checkoutId) sentCheckoutRef.current = null
            recoverTargetRef.current = null
            if (mountedRef.current) {
              setChangeConfirmSignature(null)
              setRecoverNotice(t('前回の注文は成立していません。内容をご確認のうえ、改めて注文できます。', 'Your previous order was not completed. You can review the details and place a new order.'))
            }
            return
          }
          throw error
        }
        // 確認が済んだので、再試行のための対象の ID の控えは要らない
        recoverTargetRef.current = null
        // 5-0. 次のどれかなら、前の人（別の人）の注文として扱う（会員機能があるときだけ）:
        //      - 確かめた購入 ID の持ち主が今のログイン状態と合わない
        //      - 応答が届いた時点で、ログイン状態が確認を始めたときから変わっていた
        //      - ログイン状態が確定しておらず、持ち主を判定できない
        //      完了ページへは移らず、カートも消さず、注文番号などの前の人の注文の内容は出さずに案内だけ出す。
        //      完了の記録には、元の持ち主を付けて残す（元の持ち主が同じ内容で注文しようとしたときだけ再注文の確認が出る。
        //      別の人には出さない。持ち主が保存されていない古い購入 ID なら、だれにも出さない UNKNOWN_CHECKOUT_OWNER を付ける）。
        //      購入 ID は同じ ID のときだけ捨てる（次の注文は今の人の新しい購入 ID になる）
        if (MEMBERS_ENABLED && (confirmedIdentityRef.current === null
          || confirmedIdentityRef.current !== recoverStartIdentity
          || checkoutOwnerMismatch(entry.owner, confirmedIdentityRef.current, GUEST_IDENTITY))) {
          if (entry.signature) recordCompletedCheckout(checkoutId, entry.signature, order_id, undefined, entry.owner ?? UNKNOWN_CHECKOUT_OWNER)
          resetCheckoutIdIf(checkoutId)
          if (sentCheckoutRef.current?.id === checkoutId) sentCheckoutRef.current = null
          if (mountedRef.current) {
            setChangeConfirmSignature(null)
            setRecoverNotice(t(
              '前の注文が完了していたことを確かめました。あらためてご注文ください。',
              'We confirmed that the previous order was completed. Please place your order again.',
            ))
          }
          return
        }
        // 5-1. 完了した購入として記録する（署名がわからなければ照らし合わせられないので残さない）
        //      持ち主が分かっていれば一緒に残す（持ち主の無い古い購入 ID・会員機能が無いときは付けない）
        if (entry.signature) recordCompletedCheckout(checkoutId, entry.signature, order_id, undefined, entry.owner)
        // 5-2. 同じ ID のときだけ捨てる（別の購入の ID は残す。残さないと、その購入を開き直したときに新しい ID で二重決済になりうる）。
        //      捨てる前に、別の購入 ID が保存されていないかを控える（5-5 でカートを空にしない理由になる。
        //      ロックの中なので別タブは書き換えないが、ロックの無いブラウザや、ロックを使わない古い版のタブのために確かめ続ける）
        /** 応答時点で端末に保存されている購入 ID（無ければ null） */
        const storedEntryNow = peekCheckoutEntry()
        /** 確かめた ID とは別の購入 ID が保存されているか（別の購入が進んでいるので、カートを空にしてはいけない） */
        const otherIdSaved = storedEntryNow !== null && storedEntryNow.id !== checkoutId
        resetCheckoutIdIf(checkoutId)
        if (sentCheckoutRef.current?.id === checkoutId) sentCheckoutRef.current = null
        // 5-3. 画面を離れていたら何もしない
        if (!mountedRef.current) return
        /** 応答時点の画面のカート */
        const screenCart = itemsRef.current
        // 5-4. 画面のカートが空なら、カートに触らずに完了ページへ
        if (screenCart.length === 0) {
          navigate(scope.completePath, { state: { orderId: order_id } })
          return
        }
        // 5-5. 3 つのカートが一致し、別の購入 ID も保存されていないときだけ空にして完了ページへ
        //      （比較は商品 ID と数量だけなので、別タブが同じ商品・数量で別の都道府県などの購入 ID を保存していると、
        //       その購入のカートまで空にしてしまう。保存中のカートを読めないときも別タブの状態を確かめられないので空にしない）
        /** 応答時点の画面のカートの中身 */
        const screenKey = cartKeyOf(screenCart)
        /** 確かめた購入 ID の署名のカート部分（署名が無い・読めなければ null） */
        const signedKey = entry.signature ? signatureCartPart(entry.signature) : null
        /** localStorage に保存されているカートの中身（保存先を読めなければ undefined。そのときは空にしない） */
        const storedKey = readStoredCartKey()
        if (!otherIdSaved && signedKey !== null && signedKey === screenKey && storedKey !== undefined && storedKey === screenKey) {
          clear()
          navigate(scope.completePath, { state: { orderId: order_id } })
          return
        }
        // 5-6. カートは触らず、案内だけ出す
        /** 表示用の注文番号 */
        const orderNo = orderNumberOf(order_id)
        setRecoverNotice(t(`前回の注文は完了していました（注文番号 ${orderNo}）。`, `Your previous order was completed (order number ${orderNo}).`))
      }, checkoutLockOptions())
    } catch (err: unknown) {
      // 6. 購入 ID は保持する（決済の状況が分からない・注文が無いだけなので、消すと二重決済の恐れがある）
      //    画面を離れてロック待ちをやめたときは何も出さない
      if (err instanceof CheckoutLockAbortedError || !mountedRef.current) return
      // ロック待ちの時間切れ（ID には触っていない）とそれ以外で文言を分ける
      setRecoverMsg(err instanceof CheckoutLockTimeoutError ? lockTimeoutMessage() : recoverErrorMessage(err, t))
    } finally {
      recoveringRef.current = false
      if (mountedRef.current) {
        setRecoverStatus('idle')
        setLockWaiting(false)
      }
    }
  }

  // 商品の小計（カートは最新の価格に更新済み）
  const subtotal = items.reduce((s, i) => s + i.product.price * i.quantity, 0)
  // 商品（行）ごとの送料の内訳と合計（数量 × そのサイズの送料。表が無い・サイズが表に無いときは null）
  const shippingCalc = shippingFees && !cartRefreshFailed ? calcShipping(items, shippingFees) : null
  // 送料の合計（未確定なら null）
  const shippingFee: number | null = deliveryMethod === 'standard' ? (shippingCalc ? shippingCalc.total : null) : 0
  // 送料の状態。取得できたのにカートのサイズが表に無い（想定外）・商品の再取得に失敗したときは、取得失敗と同じ案内（再取得）を出す。
  // 'error' は「送料を確定できず、再取得が必要」の意味で、注文の可否（handleSubmit）と確認の枠の表示（recoverReason）の両方がこの値を使う
  const shippingStatus: ShippingStatus = deliveryMethod !== 'standard' ? 'idle' : fetchStatus === 'idle' && (cartRefreshFailed || (shippingFees && !shippingCalc)) ? 'error' : fetchStatus
  // 送料込みの合計（送料が未確定なら送料 0 として計算し、表示は「—」にする）
  const total = subtotal + (shippingFee ?? 0)

  // ---- ポイントの利用 ----
  // ポイントを使えるのは、会員として購入するとき（ログイン中・「ログインせずに購入」を選んでいない・会員情報を自動入力済み）だけ
  const pointsAsMember = MEMBERS_ENABLED && memberState.status === 'signedIn' && !guestChosen && autofilledUserId !== null
  // 読み込んだポイントが今の会員のもので、機能のスイッチが ON のときだけポイントの欄を出す
  const pointsOn = pointsAsMember && pointsInfo !== null && pointsInfo.userId === memberState.session?.userId && pointsInfo.value.enabled === true
  // 残高（負の残高は 0 として扱い、使えない）
  const pointsBalance = pointsInfo?.value.balance ?? 0
  // 使える上限 = min(残高, 注文ごとの上限) を 100 単位に切り下げ（送料が未確定なら 0。送料にはポイントを使えない）。
  // 注文ごとの上限は maxPointsFor（バックエンドの _max_points_for と同じ式。044）:
  // - イベント受け取り・まとめて発送で送料 0 円: 小計が 100 の倍数なら小計（全額ポイント払い）、そうでなければ floor100(小計 - 100)
  // - 通常発送: 今までどおり floor100(min(小計, 小計 + 送料 - 100))
  // カードの請求は「0 円か 100 円以上」になる。上限はサーバーも確かめる
  const pointsMax = pointsOn && shippingFee !== null ? floorToPointUnit(Math.min(pointsBalance, maxPointsFor(subtotal, shippingFee, deliveryMethod))) : 0
  // 入力した文字列の数値（半角の数字だけ。空は 0。それ以外は null）
  const pointsParsed: number | null = pointsInput === '' ? 0 : /^\d{1,9}$/.test(pointsInput) ? Number(pointsInput) : null
  // 入力が規則（数字・100 単位・上限以下）に合っていないか
  const pointsInvalid = pointsOn && pointsInput !== '' && (pointsParsed === null || pointsParsed % POINT_UNIT !== 0 || pointsParsed > pointsMax)
  // 実際に使うポイント（欄が出ていて入力が正しいときだけ。それ以外は 0）
  const pointsToUse = pointsOn && !pointsInvalid && pointsParsed !== null ? pointsParsed : 0
  pointsToUseRef.current = pointsToUse
  // 入力したポイントが商品代金（小計）より大きいか（「商品代金以上のポイントは使用できません」を出す。数字でない入力は false）
  const pointsOverSubtotal = pointsOn && pointsParsed !== null && pointsParsed > subtotal
  // ポイントを引いたあとのお支払い金額（送料込み）
  const payTotal = total - pointsToUse
  // 今の内容が全額ポイント払い（支払い合計 0 円・カードの決済なし）か。true の間はカード入力を求めない（044）
  const freeOrderNow = pointsToUse > 0 && isFreeOrder(subtotal, shippingFee, deliveryMethod, pointsToUse)
  // 現在のカート・都道府県・お届け方法・使うポイントを表す署名（送信済みの署名と比べて、内容が変わったかを判定する）
  const currentSignature = makeSignature(items.map((i) => ({ product_id: i.product.id, quantity: i.quantity })), form.prefecture, deliveryMethod, eventId, pointsToUse)

  // 購入手続きの開始（begin_checkout）を送ったか（送料の再計算・入力・取り直しのたびに送り直さないため）
  const beginCheckoutSentRef = useRef(false)
  // 商品の最新情報の取り直しが一度でも始まったか（取り直しを終えてから送るための目印）
  const refreshStartedRef = useRef(false)
  // 購入画面を開いて、商品の取り直しに成功したら、購入手続きの開始を GA4 に 1 回だけ送る。
  // 取り直しに失敗して取り直し中の印が下りただけのときは送らず、送った印も付けない（次に成功したときに送る）。
  // 合計は取り直した最新の価格の小計。カートが空なら送らない。計測の失敗は trackEcommerce の中で握りつぶす（画面を止めない）
  useEffect(() => {
    // 1. 取り直し中なら、始まったことだけを記録して待つ
    if (refreshing) { refreshStartedRef.current = true; return }
    // 2. まだ取り直しが始まっていない・送信済み・カートが空なら何もしない
    if (!refreshStartedRef.current || beginCheckoutSentRef.current || items.length === 0) return
    // 3. 最新の取り直しが失敗していたら送らない（印も付けない）
    if (!lastRefreshOkRef.current) return
    // 4. 送った印を先に付けてから送る
    beginCheckoutSentRef.current = true
    trackEcommerce('begin_checkout', { items: cartToEcommerceItems(items, scope.brand), value: subtotal })
    // 取り直しを終えたときだけ確かめる（カートや送料が変わるたびには送らない）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshing])
  // 購入完了（purchase）の二重送信を防ぐ、この購入画面ごとの印（乱数。注文番号・購入 ID とは無関係）
  const purchaseMarkRef = useRef<string | null>(null)
  if (purchaseMarkRef.current === null) purchaseMarkRef.current = createPurchaseMark()

  /** 前回の注文の確認に使える購入 ID（この画面で送信済みの ID、無ければ端末に保存済みの ID。無ければ null） */
  const recoverableCheckoutId = sentCheckoutRef.current?.id ?? peekCheckoutEntry()?.id ?? null
  /**
   * 確認の枠を出す理由（null なら理由なし）。
   * - 'empty': カートが空（最後の在庫を買ったあとの再取得で商品が外れた場合など。通常の注文の操作は出さない）
   * - 'shipping': 通常発送で送料を確定できない（送料の読み込みの失敗・商品の再取得の失敗・必要なサイズが送料表に無い。注文できない）
   * - 'prefecture': 通常発送で都道府県が未選択（送料が決まらず注文できない）
   */
  const recoverReason: 'empty' | 'shipping' | 'prefecture' | null =
    items.length === 0 ? 'empty'
      : deliveryMethod === 'standard' && shippingStatus === 'error' ? 'shipping'
        : deliveryMethod === 'standard' && !form.prefecture ? 'prefecture'
          : null
  // 「前回の注文の状況を確認する」の枠を出すか。確かめられる購入 ID があり理由があるとき。
  // 確認中は途中で状態が変わっても枠を消さない。完了していた案内・確認の失敗の文言が出ている間も枠を残す
  // （送料が読めるようになり、文言も無ければ枠ごと消し、通常の注文に戻す）
  // この画面で送って結果が分からなくなった未解決の購入 ID があるか（送信済みの情報が残っていて、今は送信中でない。
  // 成功・決済していないと確定した失敗のときは sentCheckoutRef が消えるので、残っていれば結果が分からないまま）
  const hasUnresolvedSentCheckout = sentCheckoutRef.current !== null && status !== 'loading'
  // 会員機能があり、未解決の購入 ID（開いた時点で残っていたもの、またはこの画面で送って結果が分からなくなったもの）があるなら、
  // 会員情報の自動入力・ログイン状態の切り替えのあとも枠を残す（自動入力で都道府県が入って送料が読めるようになると枠が消え、
  // カードを入れずに前回の注文を確かめる操作が分かりにくくなるため）
  const showRecover = (recoverableCheckoutId !== null && recoverReason !== null)
    || (MEMBERS_ENABLED && recoverableCheckoutId !== null && (hadPendingAtOpen || hasUnresolvedSentCheckout)
      && (autofilledUserId !== null || identityChangedSinceOpen))
    || recoverStatus === 'loading' || recoverNotice !== '' || recoverMsg !== ''

  // 前回の注文の状況の確認の枠（白地に薄い枠線。カード入力・お客様情報の入力は不要で、新しい決済は始めない）
  const recoverBox = showRecover && (
    <div style={{ border: '1px solid #e8e3da', background: '#fff', padding: '16px 24px', margin: '0 0 24px', fontFamily: SANS, textAlign: 'left' }}>
      {/* 説明文（灰色の小さめの文字）。送料が読めないときはその理由も添える。確かめる ID が無くなったら（確認済み）出さない */}
      {recoverableCheckoutId !== null && (
        <p style={{ fontSize: 13, color: '#717171', lineHeight: 1.8, margin: '0 0 16px' }}>
          {recoverReason === 'shipping'
            ? t(
              '送料を読み込めないため、いまは注文できません。先ほどの注文が完了しているかは、下のボタンで確認できます（新しく決済はされません）。',
              'You cannot place an order right now because the shipping fee could not be loaded. You can check whether your previous order went through with the button below (you will not be charged again).',
            )
            : t(
              'この端末に、結果を確認できていない前回のご注文の手続きがあります。完了しているかは、下のボタンで確認できます（新しく決済はされません）。',
              'There is a previous order on this device whose result has not been confirmed. You can check whether it went through with the button below (you will not be charged again).',
            )}
        </p>
      )}
      {/* 押すと前回の注文の状況を確かめる（内容変更の確認の枠で対象の ID を指定して失敗したあとの再試行なら、同じ ID を確かめる。
          フォームを送信しないよう type="button"。確認中・注文の送信中・別のタブの手続き待ち・会員のログイン状態の確認中は押せない。
          確かめる ID が無ければ出さない） */}
      {recoverableCheckoutId !== null && (
        <button
          type="button"
          onClick={() => { void handleRecover(recoverTargetRef.current ?? undefined) }}
          disabled={recoverStatus === 'loading' || status === 'loading' || lockWaiting || memberSessionPending}
          style={{ padding: '8px 24px', cursor: recoverStatus === 'loading' ? 'default' : 'pointer' }}
        >
          {recoverStatus === 'loading'
            ? t('確認しています...', 'Checking...')
            : t('前回の注文の状況を確認する', 'Check the status of your previous order')}
        </button>
      )}
      {/* 前回の注文は完了していたが、完了ページへは進まなかったときの案内（通常の文字色） */}
      {recoverNotice && (
        <p role="status" style={{ color: 'var(--c-ink)', fontSize: 13, margin: recoverableCheckoutId !== null ? '12px 0 0' : 0 }}>{recoverNotice}</p>
      )}
      {/* 確認できなかったときの文言（赤字） */}
      {recoverMsg && (
        <p role="alert" style={{ color: '#c0392b', fontSize: 13, margin: '16px 0 0' }}>{recoverMsg}</p>
      )}
    </div>
  )

  // 別のタブが購入手続きのロックを持っていて、空くのを待っている間の案内（灰色の小さめの文字。待っている間は注文・確認のボタンを押せない）
  const lockNotice = lockWaiting && (
    <p role="status" style={{ fontFamily: SANS, fontSize: 13, color: '#717171', lineHeight: 1.8, margin: '0 0 16px' }}>
      {t('別のタブで注文の手続き中です。終わるまでお待ちください。', 'An order is being processed in another tab. Please wait until it finishes.')}
    </p>
  )

  // カートが空なら注文フォームの代わりに案内を出す
  if (items.length === 0) {
    return (
      <div style={{ padding: '80px 24px', textAlign: 'center' }}>
        {/* 全部が売り切れでカートが空になったときも、理由が分かるようにお知らせを出す */}
        {noticeBox && <div style={{ maxWidth: 560, margin: '0 auto', textAlign: 'left' }}>{noticeBox}</div>}
        {/* 保存済みの購入 ID があれば、前回の注文の状況の確認だけを出す（最後の在庫を買って決済後の保存に失敗した場合など。通常の注文の操作は出さない） */}
        {recoverBox && <div style={{ maxWidth: 560, margin: '0 auto' }}>{recoverBox}</div>}
        {/* 別のタブの手続きを待っている間の案内（前回の注文の確認を押したとき） */}
        {lockNotice && <div style={{ maxWidth: 560, margin: '0 auto' }}>{lockNotice}</div>}
        <p style={{ color: 'var(--c-muted)', marginBottom: 24 }}>{t('カートに商品がありません。', 'Your cart is empty.')}</p>
        <Link to={shopListPath(scope)} style={{ color: 'var(--c-ink)', fontSize: 13, letterSpacing: 1 }}>{t('ショップへ戻る', 'Go to Shop')}</Link>
      </div>
    )
  }

  /**
   * フォームの 1 項目を変える（利用者が手で入力したとき）。
   * 手で入れた項目として記録する（同じログイン状態の中で、遅れて届いた会員情報で上書きしないため）
   * @param k - 項目名
   * @param v - 新しい値
   * @returns なし
   */
  const set = <K extends keyof FormState>(k: K, v: string) => {
    // 1. 手で入れた項目として記録する
    editedFieldsRef.current.add(k)
    // 2. 値を変える
    setForm((f) => ({ ...f, [k]: v }))
  }

  /**
   * 今の内容（署名）で送る前に、内容の変更の確認が必要な前回の送信情報を返す。
   * 決済結果が確定していない前回の送信（この画面で送った sentCheckoutRef、無ければ端末に保存済みの購入 ID と署名）が
   * 今の内容と違うのに、そのまま新しい購入 ID で送ると、前回の注文が完了していた場合に二重に請求される。
   * 開き直した画面では sentCheckoutRef が無いため、保存済みの ID と署名（peekCheckoutEntry）も見る
   * （まだ送っていない購入の ID でも確認が出ることはあるが、二重決済を防ぐ側に倒す）。
   * この画面で送った購入があっても、端末に保存中の購入 ID がそれと違う（別のタブが別の購入を保存した）ときは確認の対象にする
   * （そのまま進むと、別のタブの購入の決済結果を確かめないまま、こちらも決済することになる）
   * 1. この画面で送った情報と、端末に保存中の情報を読む（新しい ID は作らない）
   * 2. この画面と別の購入が保存されていれば、その保存済みの購入を返す
   * 3. 内容が異なる未解決の購入を返し、該当しなければ null を返す
   * @param signature - 今のカート・都道府県・お届け方法・イベントの署名
   * @returns 確認が必要な前回の送信情報（購入 ID と署名）。不要なら null
   */
  const pendingChangedCheckout = (signature: string): CheckoutEntry | null => {
    // 1. この画面で送った購入と、端末に保存中の購入
    /** この画面で送った購入（無ければ null） */
    const sent: CheckoutEntry | null = sentCheckoutRef.current
    /** 端末に保存中の購入（無ければ null） */
    const stored: CheckoutEntry | null = peekCheckoutEntry()
    // 別の保存済み購入を先に確認し、その後この画面の未解決購入も確認する。
    if (sent && stored && stored.id !== sent.id) return stored
    if (sent && sent.signature !== signature) return sent
    if (!sent && stored && stored.signature !== signature) return stored
    // 6. 確認は不要
    return null
  }

  /**
   * 今の内容（署名）と同じで直近に完了した購入の記録のうち、まだ「もう一度注文する」で承認していないものを返す。
   * 承認は確認の枠に出した記録 1 件ごとに結び付けているので、承認のあとに別のタブで同じ内容の別の注文が完了していれば、
   * その記録が返り、確認をやり直すことになる
   * 1. 同じ署名の完了の記録を新しい順に読む（記録は localStorage にあり、別タブの完了も含む）
   * 2. 承認済みの記録を除き、最新の 1 件を返す
   * @param signature - 今のカート・都道府県・お届け方法・イベントの署名
   * @returns 承認していない完了の記録（最新の 1 件）。無ければ null
   */
  const unapprovedCompletedCheckout = (signature: string): CompletedCheckout | null => {
    // 1〜2. 承認していない最新の記録。持ち主が付いた記録は、今のログイン状態がその持ち主のときだけ対象にする
    //       （別の人の注文の注文番号や再注文の確認は出さない。持ち主の無い古い記録・会員機能が無いときは今までどおりだれでも対象）
    return findCompletedCheckouts(signature).find((r) => !confirmedRepeatIdsRef.current.has(r.id)
      && (!MEMBERS_ENABLED || r.owner === undefined || r.owner === confirmedIdentityRef.current)) ?? null
  }

  /**
   * 確認の枠のボタン（「内容を確認して注文する」「もう一度注文する」）を押したときの処理。
   * 確認済みにしたうえで、通常の注文ボタンと同じくフォームの検証（必須項目など）と送信へ進む。
   * ボタンは type="button" にしてあるので、入力欄での Enter（暗黙の送信）でこのボタンが押されることはなく、
   * Enter では確認済みにならない（確認の枠を出したまま止まる）
   * 1. 渡された処理で、今の署名を確認済みとして控える
   * 2. フォームがあれば requestSubmit で検証と送信を始める（submit イベントで handleSubmit が動く）
   * 3. requestSubmit の無い古い環境では、検証を通ったときだけ submit イベントを送る
   * @param markConfirmed - 確認済みの署名を控える処理
   * @returns なし
   */
  const confirmAndSubmit = (markConfirmed: () => void) => {
    // 1. 確認済みにする
    markConfirmed()
    /** 注文フォームの要素（表示されていなければ null） */
    const formEl = formRef.current
    if (!formEl) return
    // 2. 検証と送信
    if (typeof formEl.requestSubmit === 'function') {
      formEl.requestSubmit()
      return
    }
    // 3. 古い環境向けの代わり
    if (formEl.reportValidity()) formEl.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  }

  /**
   * 会員として注文しようとしたときに、ログイン中の会員が変わっていた（決定 7）ときの処理。
   * 別の会員の情報・購入履歴・カードで注文しないよう、前の人の入力をまとめて消して（resetForMemberChange）知らせ、送信中の状態を戻す。
   * 会員情報の読み込みもやり直す（今ログイン中の会員がいれば、ログインの状態の知らせが届いたあと、その会員の情報が入る。
   * 押した時点の画面の表示が古いままでも、読み込みの応答は今のセッションと突き合わせるので、前の会員の情報は入らない）
   * @returns なし
   */
  const handleMemberChanged = () => {
    // 1. 前の人の入力を消す（お知らせはエラー文で出すので、会員まわりのお知らせは空にする）
    resetForMemberChange('')
    // 2. 会員情報の読み込みをやり直す
    setMemberReloadKey((n) => n + 1)
    // 3. 送らなかったことを知らせ、送信中の状態を戻す
    setErrorMsg(t(
      'ログイン中の会員が変わったため、注文を送りませんでした。入力されていたお客様情報・お届け先・備考とカード情報を消しました。お手数ですが、もう一度入力して「注文を確定する」を押してください。',
      'The logged-in member changed, so your order was not sent. The customer details, shipping address, note and card information you entered were cleared. Please enter them again and press "Place Order".',
    ))
    setStatus('idle')
  }

  /**
   * 注文を確定する（手順は中の「1. 2. …」のコメント）
   * @param e - フォームの送信イベント
   * @returns なし
   */
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    // タブ間で購入情報を保護できない環境では、決済を始めない。
    if (!getCheckoutLockManager()) {
      setErrorMsg(t('このブラウザでは安全に注文できません。ブラウザを最新版に更新してお試しいただくか、お問い合わせください。', 'This browser cannot safely place an order. Update your browser and try again, or contact us.'))
      return
    }
    // 1. 送る前の確認（カード入力欄・送料・前回の注文の確認中でないこと）
    // 前回の注文の確認と同じ購入 ID で同時に送らない（どちらの結果を信じるか分からなくなるため）
    if (recoveringRef.current) {
      setErrorMsg(t('前回の注文の状況を確認しています。少しお待ちください。', 'Checking the status of your previous order. Please wait a moment.'))
      return
    }
    // 使うポイントの入力が規則に合っていないときは送らない（黙ってポイントなしで決済しない）
    if (pointsInvalid) {
      setErrorMsg(t(`使うポイントは、半角の数字で ${POINT_UNIT} ポイント単位（${pointsMax.toLocaleString()} ポイントまで）で入力してください。`, `Enter the points to use as digits only, in units of ${POINT_UNIT} (up to ${pointsMax.toLocaleString()} points).`))
      return
    }
    /**
     * 押した時点の内容が全額ポイント払い（支払い合計 0 円・event か combined・送料 0・使うポイント = 小計）か（044）。
     * true ならカード入力欄の準備の確認とカードのトークン化を飛ばし、source_id なしで送る。
     * 使うポイント・お届け方法は署名に入っていて、ロックの中で押した時点の署名と同じかを確かめてから送るので、
     * 送る内容もこの判定と同じものになる（変わっていれば formChanged で送らない）
     */
    const submittedFree = freeOrderNow
    if (!submittedFree && (!cardRef.current || !sdkReady)) {
      setErrorMsg(t('カード入力フォームが準備できていません。', 'The card form is not ready yet.'))
      return
    }
    // 送料の表・商品の最新情報の取り直し中は送らない（古い送料・サイズのまま送って 409 を繰り返さないため）
    if (refreshing || (deliveryMethod === 'standard' && fetchStatus === 'loading')) {
      setErrorMsg(t('送料を確認しています。少しお待ちください。', 'Calculating shipping. Please wait a moment.'))
      return
    }
    // 送料が決まっていなければ、状態に合わせた案内を出して止める
    if (shippingFee === null) {
      setErrorMsg(
        shippingStatus === 'loading'
          ? t('送料を確認しています。少しお待ちください。', 'Calculating shipping. Please wait a moment.')
          : shippingStatus === 'error'
            ? t('送料を取得できませんでした。「送料を再取得」を押してください。', 'Could not get the shipping fee. Please press "Retry shipping".')
            : t('都道府県を選択してください。', 'Please select a prefecture.')
      )
      return
    }
    if (deliveryMethod === 'event' && (eventsStatus !== 'idle' || !events.some((event) => event.id === eventId))) {
      setErrorMsg(t('受け取りイベントを選択してください。', 'Please select a pickup event.'))
      return
    }
    // 決済結果が確定していない送信（この画面の sentCheckoutRef、無ければ端末に保存済みの購入 ID と署名）のあとで
    // カートなどの内容が変わっていたら、そのまま新しい購入 ID で送らず、先に利用者へ確認する（先の注文が完了していて
    // 二重に請求されるのを防ぐ）。確認前に ID は作り直さない（保存済みの ID を上書きすると、前回の注文を確認する ID も失うため）。
    // 前回の購入の結果を確認し、解決するまで新しい ID で送らない。
    // ここはトークン化の前の早めの確認で、送る直前にロックの中でもう一度確かめる
    if (pendingChangedCheckout(currentSignature)) {
      setChangeConfirmSignature(currentSignature)
      setErrorMsg('')
      return
    }
    // 同じ内容（カート・都道府県・お届け方法・イベント）の注文が直近に完了していれば（別タブでの完了・前回の注文の確認での完了を含む。
    // 記録は localStorage にあるので別タブでも読める）、すぐには送らず利用者に確認する。応答を受け取れなかった購入を別タブから
    // 新しい購入 ID で送り直して二重に決済するのを防ぐ。その記録を「もう一度注文する」で承認済みなら新しい購入 ID で送る
    /** 今の内容と同じで直近に完了し、まだ承認していない購入の記録（無ければ null） */
    const completed = unapprovedCompletedCheckout(currentSignature)
    if (completed) {
      setCompletedConfirm({ signature: currentSignature, orderNo: orderNumberOf(completed.orderId), recordId: completed.id })
      setErrorMsg('')
      return
    }
    setStatus('loading')
    setErrorMsg('')
    /** 注文を送信した時点の都道府県（送信前に失敗したら空） */
    let submittedPrefecture = ''
    /** 押した時点の使うポイント（0 ならポイントなしの従来の注文。送信中は入力を無効にしているが、念のため押した時点の値で送る） */
    const submittedPoints = pointsToUse
    /** 送信を始めたときの確定したログイン状態（会員機能が無ければ null。成功の応答のときに今の状態と比べる） */
    const startIdentity = MEMBERS_ENABLED ? confirmedIdentityRef.current : null
    try {
      // 1-1. 会員として注文するか決め、押した時点の会員 ID を控える（決定 7）。
      //      会員機能が有効で、「ログインせずに購入」を選んでおらず、会員情報を自動入力しているときだけ会員として注文する。
      //      押した時点のログイン中の会員が、自動入力した会員と違う（別のタブで切り替わった・ログアウトした）なら、
      //      送らずに自動入力を消して知らせる（購入 ID には触らない）
      /** 押した時点の会員のユーザー ID（ゲストとして注文するなら null） */
      let clickedMemberId: string | null = null
      if (MEMBERS_ENABLED && !guestChosen && autofilledUserIdRef.current !== null) {
        /** 押した時点の会員のセッション */
        const clicked = await getMemberSession()
        if (!clicked || clicked.userId !== autofilledUserIdRef.current) {
          handleMemberChanged()
          return
        }
        clickedMemberId = clicked.userId
      }
      // 2. カード情報を Square でトークンにする（時間がかかることがあるので、購入手続きのロックの外で先に行う）。
      //    全額ポイント払いならカードの決済が無いので、トークンは取らない（source_id を送らない）
      /** Square が発行した決済用のトークン（全額ポイント払いなら undefined） */
      let token: string | undefined
      if (!submittedFree) {
        // 2-1. 1. の確認のあとにカード入力欄が作り直された（会員の切り替わりなど）ときは、準備できていない案内を出して止める
        if (!cardRef.current) {
          setErrorMsg(t('カード入力フォームが準備できていません。', 'The card form is not ready yet.'))
          setStatus('idle')
          return
        }
        const result = await cardRef.current.tokenize()
        // 2-2. 失敗したら Square の説明（無ければ共通の文）を出して止める
        if (result.status !== 'OK' || !result.token) {
          /** Square の詳細か共通文言を使うカード入力エラー */
          const msg = result.errors?.map((er) => er.message).join(' ') || t('カード情報が正しくありません。', 'Your card details are invalid.')
          setErrorMsg(msg)
          setStatus('idle')
          return
        }
        token = result.token
      }
      // 3. 注文を送る（金額はサーバーが商品の最新の価格で計算する）
      //    checkout_id はカートの中身と都道府県が同じ間は同じ値（押し直しても同じ購入として扱われる）
      // 送信した時点の都道府県を控える（遅れて届いた 409 が別の都道府県の送料を上書きしないため）
      submittedPrefecture = form.prefecture
      /** 押した時点の入力フォームの値（ロックを取ったあとに、変わっていないかを比べる） */
      const submittedForm = form
      const cartLines = items.map((i) => ({ product_id: i.product.id, quantity: i.quantity }))
      /** 今回の購入のカート・都道府県を表す署名 */
      const signature = makeSignature(cartLines, form.prefecture, deliveryMethod, eventId, submittedPoints)
      // 3-0. 購入手続きのロックを取る。「送る直前の再確認 → 購入 ID の決定 → 注文 API の応答 → 応答の処理」を、
      //      別のタブの同じ区間と重ならないように 1 つずつ動かす（別のタブが持っていれば空くまで待ち、その間は案内を出す。
      //      上限を超えたら購入 ID には触らずに止める）。ロックの中で、購入 ID の読み書き（getCheckoutId・resetCheckoutIdIf）を行う
      /** ロックの中の処理の結果（完了・確認の枠を出す・注文 API の失敗） */
      const outcome = await withCheckoutLock(async (): Promise<SubmitOutcome> => {
        // ロックを取れたので「別のタブで手続き中」の案内を消す
        if (mountedRef.current) setLockWaiting(false)
        // 3-0-0. 会員として注文するなら、ロックを取ったあと・送る直前に、押した時点と同じ会員でログイン中かを確かめる（決定 7）。
        //        違えば送らない（購入 ID には触らない）。送信には、この確認に使ったセッションのアクセストークンを使う。
        //        この確認には待ち時間があるので、下のフォーム・カートの確認より前に行う（下の確認から送信までは待たない）
        /** 注文に付ける会員のアクセストークン（ゲストなら undefined） */
        let memberAccessToken: string | undefined
        if (clickedMemberId !== null) {
          /** 送る直前の会員のセッション */
          const current = await getMemberSession()
          if (!current || current.userId !== clickedMemberId || autofilledUserIdRef.current !== clickedMemberId) return { kind: 'memberChanged' }
          memberAccessToken = current.accessToken
        }
        // 3-0-0-1. ポイントを使う注文なのに会員として送れない（会員のトークンが無い）ときは、ゲストに黙って切り替えず送らない
        if (submittedPoints > 0 && memberAccessToken === undefined) return { kind: 'memberChanged' }
        // 3-0-1. 押した時点から、フォーム（お名前・お届け先など）・カート・お届け方法・受け取りイベントが変わっていないかを確かめる。
        //        送信中は入力欄を無効にしているが、無効にする前の入力の反映や、カートの更新（商品の取り直しなど）で変わることがある。
        //        変わっていたら、画面と違う古い内容で送らないよう、送らずに止めて確かめてもらう（購入 ID には触らない）
        /** ロックを取った時点の画面のカート・都道府県・お届け方法・受け取りイベントの署名 */
        const latestSignature = makeSignature(
          itemsRef.current.map((i) => ({ product_id: i.product.id, quantity: i.quantity })),
          prefectureRef.current, deliveryMethodRef.current, eventIdRef.current, pointsToUseRef.current,
        )
        if (latestSignature !== signature || JSON.stringify(formValuesRef.current) !== JSON.stringify(submittedForm)) return { kind: 'formChanged' }
        // 3-0-2. 未解決の購入 ID（端末に保存中のもの、またはこの画面で送ったもの）が、今と違うログイン状態で作られていたら
        //        （持ち主が不明で今が会員のときも含む。会員機能があるときだけ）、通常の注文は送らずに先に前回の注文を確かめる。
        //        署名が同じでも止める（前の人の購入 ID のまま送ると、前の人の完了済みの注文が今の人の注文として返ってくるため）。
        //        購入 ID は捨てない（確かめずに捨てると、前の注文が決済済みのときに二重決済になりうる）
        if (startIdentity !== null) {
          /** 端末に保存中の購入 */
          const storedEntry = peekCheckoutEntry()
          /** 持ち主が今と合わない未解決の購入（無ければ null） */
          const mismatched = storedEntry && checkoutOwnerMismatch(storedEntry.owner, startIdentity, GUEST_IDENTITY) ? storedEntry
            : sentCheckoutRef.current && checkoutOwnerMismatch(sentCheckoutRef.current.owner, startIdentity, GUEST_IDENTITY) ? sentCheckoutRef.current
              : null
          if (mismatched) return { kind: 'ownerMismatch', checkoutId: mismatched.id }
        }
        // カードのトークン化やロックを待つ間に、別タブで同じ内容の注文が完了したり、別の購入 ID が保存されたりしていることがある。
        // create を呼ぶ直前に、ロックの中で完了の記録と保存中の購入 ID をもう一度確かめる（確かめずに進むと、確認なしで二重に決済しうる）
        // 3-1. 同じ内容の完了の記録を読み直す。承認していない記録があれば送らずに確認の枠を出す（取ったトークンは使わずに捨てる）
        /** create の直前に読み直した、今の内容と同じで直近に完了し、まだ承認していない購入の記録（無ければ null） */
        const unapprovedNow = unapprovedCompletedCheckout(signature)
        if (unapprovedNow) return { kind: 'confirmRepeat', record: unapprovedNow }
        // 3-2. 保存中の購入 ID（と署名）を読み直す。今の内容と違う前回の送信がある・この画面で送った購入とは別の購入 ID が
        //      保存されている、のどちらかで、確認したときから状況が変わっていれば、送らずに内容変更の確認を出す
        if (pendingChangedCheckout(signature)) return { kind: 'confirmChange' }
        // 3-3. 完了済みの購入 ID だけを消し、未解決の別の ID は上書きしない。
        const completedIds = new Set(findCompletedCheckouts(signature).map((r) => r.id))
        const stored = peekCheckoutEntry()
        if (stored && completedIds.has(stored.id) && stored.signature === signature) resetCheckoutIdIf(stored.id)
        const previous = sentCheckoutRef.current
        const preferredId = previous?.signature === signature && !completedIds.has(previous.id) ? previous.id : undefined
        // 端末に今回の ID を保存できなければ、決済の前に止める。
        //      新しく保存するときは、作った人のログイン状態（会員機能が無ければ無し）も一緒に保存する
        const checkoutId = reserveCheckoutId(signature, preferredId, startIdentity ?? undefined)
        if (!checkoutId) return { kind: 'storageBlocked' }
        sentCheckoutRef.current = startIdentity !== null ? { signature, id: checkoutId, owner: startIdentity } : { signature, id: checkoutId }
        try {
          /** 注文 API に送る内容 */
          const payload: OrderPayload = {
            delivery_method: deliveryMethod,
            event_id: deliveryMethod === 'event' ? eventId : undefined,
            customer_name: form.name,
            customer_email: form.email,
            customer_phone: form.phone || undefined,
            // 住所は、イベント受け取りでは任意。入力があれば送り、空ならキーを省く（通常発送・まとめて発送は必須なので常に入っている）
            ...(deliveryMethod === 'event' ? {
              ...(form.postalCode ? { postal_code: form.postalCode } : {}),
              ...(form.prefecture ? { prefecture: form.prefecture } : {}),
              ...(form.city ? { city: form.city } : {}),
              ...(form.addressLine1 ? { address_line1: form.addressLine1 } : {}),
            } : {
              postal_code: form.postalCode,
              prefecture: form.prefecture,
              city: form.city,
              address_line1: form.addressLine1,
            }),
            address_line2: form.addressLine2 || undefined,
            note: form.note || undefined,
            items: cartLines,
            // カードのトークン（全額ポイント払いでは付けない。サーバーが DB の価格で合計 0 円かを決め直す）
            ...(token !== undefined ? { source_id: token } : {}),
            checkout_id: checkoutId,
            // 画面に出している送料（サーバーの送料と違えば 409 で止まり、決済されない）
            expected_shipping_fee: shippingFee,
            // 画面に出している商品の小計（サーバーの最新の価格の小計と違えば 409 price_changed で止まり、決済されない）
            expected_subtotal: subtotal,
            // ポイントを使うときだけ付ける（0 のときは従来どおりのリクエスト）。expected_total は小計 - 使用ポイント + 送料。
            // 全額ポイント払いでは、使うポイント = 小計・送料 0 なので expected_total は 0 になる（サーバーは 0 で送られたときだけ通す）
            ...(submittedPoints > 0 ? {
              points_to_use: submittedPoints,
              expected_points_used: submittedPoints,
              expected_total: subtotal - submittedPoints + shippingFee,
            } : {}),
          }
          // 会員として注文するときだけ、確認に使った会員のアクセストークンを付ける（ゲストは付けない）
          const { order_id, points_awarded } = memberAccessToken
            ? await api.orders.create(payload, memberAccessToken)
            : await api.orders.create(payload)
          // 4. 成功したので完了した購入として記録し（別タブに同じ内容が残っていても、注文前に確認を出すため）、
          //    識別子を捨て（次の購入は新しい値）、カートを空にして完了ページへ。ここまでロックの中で行う。
          //    保存中の ID が送った ID と同じときだけ捨てる（ロックを使わない環境で別タブ・新しい購入が保存した別の ID を消すと、
          //    その購入を開き直したときに新しい ID で送られて二重決済になりうる）。
          //    この画面の送信済みの情報も、送った ID のときだけ忘れる
          recordCompletedCheckout(checkoutId, signature, order_id, undefined, startIdentity ?? undefined)
          resetCheckoutIdIf(checkoutId)
          if (sentCheckoutRef.current?.id === checkoutId) sentCheckoutRef.current = null
          clear()
          // 4-1. 応答を待っている間にログイン状態が変わっていないか確かめる（会員機能があるときだけ）。
          //      確定したログイン状態と、会員用クライアントの今のセッションの両方を、送信を始めたときの状態と比べる。
          //      変わっていれば、今画面を見ているのは別の人かもしれないので、完了ページに氏名・メールを渡さない
          //      （前回の注文の確認で完了していたときと同じ、個人情報を含まない完了の案内にする）。
          //      注文の記録・購入 ID の後処理・カートを空にするのは、上で済ませている
          /** ログイン状態が変わっていたか */
          let identityChanged = false
          if (MEMBERS_ENABLED) {
            /** 今の会員用クライアントのセッション（読めなければ変わったものとして扱う） */
            const nowSession = await getMemberSession().catch(() => undefined)
            /** 今のセッションから決めたログイン状態（読めなければ undefined） */
            const nowIdentity = nowSession === undefined ? undefined : nowSession?.userId ?? GUEST_IDENTITY
            identityChanged = startIdentity === null || confirmedIdentityRef.current !== startIdentity || nowIdentity !== startIdentity
          }
          navigate(scope.completePath, {
            // 会員機能があるときは、完了画面でもログイン状態を見比べられるよう、注文のときのログイン状態も渡す
            // （完了画面は表示したらすぐ履歴の state から氏名・メール・ログイン状態を消す）
            state: identityChanged
              ? { orderId: order_id, ...(points_awarded ? { pointsAwarded: points_awarded } : {}) }
              : { orderId: order_id, customerName: form.name, customerEmail: form.email, ...(startIdentity !== null ? { orderIdentity: startIdentity } : {}), ...(points_awarded ? { pointsAwarded: points_awarded } : {}) },
          })
          return { kind: 'done' }
        } catch (err: unknown) {
          // 5. 決済していないと確定できる応答（4xx。ただし 401・403・408・425・429 を除く）なら識別子を作り直す。502・5xx・429 や通信失敗は同じ値を保つ。
          //    応答の処理はロックの中で行うので、別タブが同じ購入 ID で次の試行に進んでいる最中に、遅れて届いた失敗の応答で
          //    その ID を消すことはない。成功時と同じく、保存中の ID が送った ID と同じときだけ捨て、
          //    この画面の送信済みの情報も、送った ID のときだけ忘れる
          if (shouldResetCheckoutId(err)) {
            resetCheckoutIdIf(checkoutId)
            if (sentCheckoutRef.current?.id === checkoutId) sentCheckoutRef.current = null
          }
          return { kind: 'failed', err }
        }
      }, checkoutLockOptions())
      // 6. ロックの外で、結果に合わせて画面を動かす
      // 6-1. 完了（完了ページへ移動済み）
      if (outcome.kind === 'done') {
        // 購入完了を GA4 に送る。ロックを手放した後・注文の記録（recordCompletedCheckout）・購入 ID の消去（resetCheckoutIdIf）・
        // カートを空にする（clear）・完了ページへの移動をすべて終えた後に、同期で 1 回だけ送る（await しない）。
        // 内訳は注文 API に送ったのと同じ、送信を始めた時点の値（items・subtotal・shippingFee。clear() の前の値）を使う。
        // value は商品の小計だけ（送料を含めない）、shipping は送料（通常発送以外は 0）。
        // 商品の最新情報の取り直しが成功していない（lastRefreshOkRef が false）ときは、localStorage のカートに残っていた
        // 商品名を信用せず、item_name を付けずに送る（item_id・price・quantity・item_brand はそのまま。purchase 自体は止めない）。
        // 注文番号・購入 ID・氏名・メール・お届け先・メモは渡さない。計測の失敗は注文の結果に混ぜない
        try {
          if (purchaseMarkRef.current) {
            trackPurchaseOnce(purchaseMarkRef.current, {
              items: cartToEcommerceItems(items, scope.brand, lastRefreshOkRef.current),
              value: subtotal,
              shipping: shippingFee ?? 0,
            })
          }
        } catch {
          // 計測の失敗は無視する（ログにも出さない）
        }
        return
      }
      // 6-2. 同じ内容の、承認していない完了の記録があった（確認の枠を出す）
      if (outcome.kind === 'confirmRepeat') {
        setCompletedConfirm({ signature, orderNo: orderNumberOf(outcome.record.orderId), recordId: outcome.record.id })
        setStatus('idle')
        return
      }
      // 6-3. 内容変更の確認が要る（確認の枠を出す。承認済みでも状況が変わったので、もう一度確認してもらう）
      if (outcome.kind === 'confirmChange') {
        setChangeConfirmSignature(signature)
        setStatus('idle')
        return
      }
      if (outcome.kind === 'storageBlocked') {
        setErrorMsg(t('購入情報を安全に保存できないため注文を送信しませんでした。前回の注文がある場合は状況をご確認ください。保存先を利用できるブラウザでお試しください。', 'Your order was not sent because the checkout information could not be saved safely. Check any previous order and use a browser with storage enabled.'))
        setChangeConfirmSignature(signature)
        setStatus('idle')
        return
      }
      // 6-3-1. 押した時点の会員と、送る直前の会員が違った（注文は送っていない。購入 ID にも触っていない）
      if (outcome.kind === 'memberChanged') {
        handleMemberChanged()
        return
      }
      // 6-3-2. 未解決の購入 ID の持ち主が今のログイン状態と合わない（注文は送っていない。購入 ID にも触っていない）。
      //        送信中の状態を戻し、その購入 ID で前回の注文の状況を確かめる（結果の扱いは handleRecover。完了していれば
      //        前の人の注文として、個人情報を出さず・カートを消さずに案内し、そのあとは新しい購入 ID で注文できる）
      if (outcome.kind === 'ownerMismatch') {
        setStatus('idle')
        setErrorMsg('')
        void handleRecover(outcome.checkoutId)
        return
      }
      // 6-4. ロックを待つ間にフォームかカートの内容が変わった（注文は送っていない。購入 ID にも触っていない）
      if (outcome.kind === 'formChanged') {
        setErrorMsg(t(
          '注文の手続き中にご注文の内容が変わったため、注文を送りませんでした。内容をご確認のうえ、もう一度「注文を確定する」を押してください。',
          'Your order details changed while the order was being processed, so the order was not sent. Please review the details and press "Place Order" again.',
        ))
        setStatus('idle')
        return
      }
      // 6-5. 注文 API の失敗は、下の catch でまとめて扱う（購入 ID の処理はロックの中で済んでいる）
      throw outcome.err
    } catch (err: unknown) {
      // 7. 失敗の処理
      // 7-1. ロック待ちが終わったので「別のタブで手続き中」の案内を消す（成功時はロックの中で消している）
      if (mountedRef.current) setLockWaiting(false)
      // 7-2. ロック待ちをやめた・時間切れのとき（購入 ID には触っていない）
      // 画面を離れてロック待ちをやめたなら何も出さない
      if (err instanceof CheckoutLockAbortedError) return
      // 待つ時間の上限を超えたら、時間をおいて試してもらう
      if (err instanceof CheckoutLockTimeoutError) {
        setErrorMsg(lockTimeoutMessage())
        setStatus('idle')
        return
      }
      // 7-3. 送料が変わった 409・商品の価格が変わった 409 なら、最新の送料の表と商品を取り直して合計を直す（どちらも決済はされていない）
      /** サーバーの最新の送料（送料変更の 409 でなければ null） */
      const newFee = shippingFeeChangedFee(err)
      /** 商品の価格が変わった 409 か（送料も変わっていても、サーバーはこちらを優先して返す） */
      const priceChanged = isPriceChangedError(err) || isTotalChangedError(err)
      // 7-3-0. ポイント関係の 409（使うポイント・残高・スイッチ・合計が変わった。決済はされていない）なら、残高とスイッチを読み直す。
      //        購入 ID の作り直しはロックの中で済んでいる（結果が分からない失敗では作り直さない）。points_disabled はスイッチが OFF になるのでポイントの欄が消える
      if (isPointsReconfirmError(err) || orderErrorDetail(err)?.code === 'points_member_required') setPointsReloadKey((n) => n + 1)
      if (newFee !== null || priceChanged) {
        // 送信中に都道府県を切り替えていた場合、送料変更の 409 は過去の都道府県に対する応答なので、送料も文言も更新しない
        // （送料は選び直しで取得済み）。ただし価格変更の 409 は都道府県に関係なく商品の価格が変わったことを表すので、
        // 都道府県が変わっていても今のカートの商品をキャッシュなしで取り直し、案内も出す
        // （選び直しの効果はキャッシュを使って取ることがあり、古い小計のまま残るため）。
        // 下の 1. の送料の取り直しは「今の」都道府県に対して行うので、過去の都道府県の送料を使うことにはならない
        if (submittedPrefecture === prefectureRef.current || priceChanged) {
          // サーバーの値は合計だけなので、商品の最新情報（発送サイズ・価格・在庫）と、通常発送なら送料の表を取り直して内訳と合計を直す（決済はされていない）。
          // 商品のサイズ・価格が管理画面で変わっていると、古い値で再計算しても 409 が続くため、商品は必ず取り直す。
          // 応答待ちの間にお届け方法を切り替えていることがあるので、送信時ではなく「今の」お届け方法・カートで判断する
          // 1. 今が通常発送で都道府県が選ばれていれば、送料の表と商品を shippingRetry の変化で効果がまとめてキャッシュなしで取り直す
          //    （効果の中でも商品をキャッシュなしで取り直すので、ここで別に取ると二重になる）
          // 2. それ以外（まとめて発送・イベント受け取り・都道府県未選択）は送料の効果が早期に終わり商品を取り直さないため、
          //    今のカートの商品だけをここでキャッシュなしで取り直す（送料の取り直しはしない）
          if (deliveryMethodRef.current === 'standard' && prefectureRef.current) {
            setShippingRetry((n) => n + 1)
          } else {
            void refreshCartProducts(itemsRef.current, true)
          }
          setErrorMsg(orderErrorMessage(err, t))
        } else {
          setErrorMsg('')
        }
        setStatus('idle')
        return
      }
      setErrorMsg(orderErrorMessage(err, t))
      setStatus('idle')
    }
  }

  /** 内容の変更の確認の枠に出す前回の送信情報（確認を求めている署名が今の署名で、まだ確認が必要なときだけ。それ以外は null） */
  const changePending = changeConfirmSignature === currentSignature ? pendingChangedCheckout(currentSignature) : null
  /**
   * 内容の変更の確認が、この画面で送った注文によるものか（false なら、開き直す前や別のタブで端末に保存された購入 ID によるもの。
   * この画面で送った注文があっても、別のタブが別の購入 ID を保存したための確認なら false）
   */
  const changeFromThisScreen = changePending !== null && sentCheckoutRef.current?.id === changePending.id
  /**
   * 内容の変更の確認が、内容は今と同じで、別の購入 ID が保存されているだけ（別のタブなどで別の注文の手続きが進んでいる）ためか。
   * true のときは「内容の異なる」とは書かず、別の手続きが進んでいることを伝える
   */
  const changeOtherCheckoutSameContent = changePending !== null && !changeFromThisScreen && changePending.signature === currentSignature
  /** 同じ内容の完了の確認の枠に出している完了の記録の購入 ID（枠を出していなければ null。承認はこの記録に結び付ける） */
  const completedConfirmRecordId = completedConfirm && completedConfirm.signature === currentSignature ? completedConfirm.recordId : null

  /** 会員の案内の文字の見た目（灰色の小さめの文字） */
  const memberTextStyle: React.CSSProperties = { fontSize: 13, color: '#717171', lineHeight: 1.8, margin: 0 }
  /** 会員の案内のボタン・リンクの見た目（白地に枠線の小さなボタン） */
  const memberButtonStyle: React.CSSProperties = {
    display: 'inline-block', padding: '8px 16px', border: '1px solid #e8e3da', background: '#fff', color: 'var(--c-ink)',
    fontSize: 13, fontFamily: SANS, textDecoration: 'none', cursor: 'pointer',
  }
  /** 会員としてログイン中か（会員機能が有効で、ログイン中のセッションがある） */
  const memberSignedIn = MEMBERS_ENABLED && memberState.status === 'signedIn' && memberState.session !== null
  /**
   * 会員の案内の枠（会員機能の公開フラグがあるときだけ。白地に薄い枠線）。
   * - ログイン中で自動入力済み: 会員として購入する旨と、「ログインせずに購入する」
   * - ログイン中で「ログインせずに購入」を選んだ: ゲストで購入する旨と、「会員として購入する」
   * - 未ログイン: 「ログインして購入」「ログインせずに購入」（ゲストを選んだら枠を閉じる）
   * ポイントが有効なときは、ログインするとポイントが貯まる旨を添える（ポイントの入力欄は下の CheckoutPointsBox）
   */
  const memberBox = MEMBERS_ENABLED && memberState.status !== 'loading' && memberState.status !== 'unavailable' && !(memberState.status === 'signedOut' && guestChosen) && (
    <div style={{ border: '1px solid #e8e3da', background: '#fff', padding: '16px 24px', margin: '0 0 24px', fontFamily: SANS }}>
      {memberSignedIn && !guestChosen && autofilledUserId !== null && (
        <>
          <p style={memberTextStyle}>
            {t(
              `会員（${memberState.session?.email ?? ''}）としてご購入します。会員情報を入れました。ご購入の内容はマイページの購入履歴で見られます。`,
              `You are checking out as a member (${memberState.session?.email ?? ''}). Your member information has been filled in. You can view this order in your order history.`,
            )}
          </p>
          {/* ゲストとして購入する（会員のトークンを付けない） */}
          <button type="button" disabled={status === 'loading'} onClick={() => setGuestChosen(true)} style={{ ...memberButtonStyle, marginTop: 16 }}>
            {t('ログインせずに購入する', 'Check out without logging in')}
          </button>
        </>
      )}
      {memberSignedIn && !guestChosen && autofilledUserId === null && !memberNotice && (
        // 会員情報の読み込み中
        <p role="status" style={memberTextStyle}>{t('会員情報を読み込んでいます...', 'Loading your member information...')}</p>
      )}
      {memberSignedIn && guestChosen && (
        <>
          <p style={memberTextStyle}>{t('ログインせずに購入します（この注文はマイページの購入履歴に表示されません）。', 'You are checking out without logging in (this order will not appear in your order history).')}</p>
          {/* 会員として購入するに戻す */}
          <button type="button" disabled={status === 'loading'} onClick={() => setGuestChosen(false)} style={{ ...memberButtonStyle, marginTop: 16 }}>
            {t('会員として購入する', 'Check out as a member')}
          </button>
          {/* ポイントが使える状態のとき、会員として購入するとポイントが貯まる・使えることを添える */}
          {pointsInfo?.value.enabled === true && (
            <p style={{ ...memberTextStyle, marginTop: 8 }}>{t('会員として購入すると、ポイントが貯まり、使うこともできます。', 'Members earn points on purchases and can use them.')}</p>
          )}
        </>
      )}
      {/* 会員のログイン状態を確認できなかったとき（会員用クライアントの読み込みの通信障害など）。
          ゲストとして入力・購入できる（会員のトークンは付けない）ことと、確認をやり直すボタンを出す */}
      {memberState.status === 'error' && (
        <>
          <p role="status" style={memberTextStyle}>{t('会員の情報を読み込めませんでした。ゲストとして購入できます。', 'We could not load your member information. You can check out as a guest.')}</p>
          <button type="button" disabled={status === 'loading'} onClick={() => memberState.retry?.()} style={{ ...memberButtonStyle, marginTop: 16 }}>
            {t('もう一度読み込む', 'Try again')}
          </button>
        </>
      )}
      {memberState.status === 'signedOut' && !guestChosen && (
        <>
          <p style={memberTextStyle}>{t('会員の方は、ログインするとお客様情報が自動で入り、購入履歴をマイページで見られます。', 'Members can log in to fill in their details automatically and view their order history.')}</p>
          <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', marginTop: 16 }}>
            {/* ログイン画面へ（ログインのあと、この購入画面に戻る） */}
            <Link to={MEMBER_PATHS.login} state={{ from: location.pathname }} style={memberButtonStyle}>{t('ログインして購入', 'Log in and check out')}</Link>
            {/* ゲストとして購入する（枠を閉じる） */}
            <button type="button" disabled={status === 'loading'} onClick={() => setGuestChosen(true)} style={memberButtonStyle}>{t('ログインせずに購入', 'Check out as a guest')}</button>
          </div>
          {/* ポイント機能が有効なときだけ、会員登録・ログインするとポイントが貯まることを添える（付与率は公開 API の値） */}
          <PointsPromo variant="checkout" skipSessionCheck style={{ marginTop: 8 }} />
        </>
      )}
      {/* 会員まわりのお知らせ（会員情報を読めなかった・ログインの状態が変わった） */}
      {memberNotice && <p role="status" style={{ ...memberTextStyle, color: 'var(--c-ink)', marginTop: 16 }}>{memberNotice}</p>}
    </div>
  )

  return (
    <>
      <PageMeta title={t('ご注文手続き', 'Checkout')} description={t('ご注文手続き', 'Checkout')} />
      <div style={{ background: BG, minHeight: '100vh' }}>

        {/* ヘッダー */}
        <div style={{ borderBottom: '1px solid #e8e3da', background: '#fff' }}>
          <div style={{ maxWidth: 960, margin: '0 auto', padding: '32px 24px' }}>
            <h1 style={{ fontFamily: SERIF, fontSize: 26, fontWeight: 'var(--font-heading-weight)', margin: 0, color: '#1c1c1c', letterSpacing: 'var(--font-heading-tracking)' }}>{t('ご注文手続き', 'Checkout')}</h1>
          </div>
        </div>

        <div style={{ maxWidth: 960, margin: '0 auto', padding: '48px 24px 80px' }}>

          {/* 売り切れ・在庫・価格の変更のお知らせ */}
          {noticeBox}

          {/* 左に入力フォーム、右に注文サマリーの 2 列。狭い画面では 1 列にしてサマリーをフォームの下に出す（index.css の .checkout-layout） */}
          <div className="checkout-layout">

            {/* フォーム（お客様情報・お届け先・お支払い） */}
            <form ref={formRef} onSubmit={handleSubmit}>
              {/* 会員のログイン状態の確認中の案内（灰色の小さめの文字。確認が終わるまで入力欄・カード入力欄は操作できない。ふつうは一瞬） */}
              {memberSessionPending && (
                <p role="status" style={{ ...memberTextStyle, margin: '0 0 24px', fontFamily: SANS }}>{t('ログインの状態を確認しています...', 'Checking your login status...')}</p>
              )}
              {/* 会員の案内（会員機能の公開フラグがあるときだけ。中身は上の memberBox） */}
              {memberBox}
              {/* ポイントを使う枠（会員として購入していて、ポイント機能が有効なときだけ） */}
              {pointsOn && pointsInfo && (
                <CheckoutPointsBox
                  inputId={`${uid}-points`}
                  balance={pointsBalance}
                  expiresAt={pointsInfo.value.expires_at}
                  max={pointsMax}
                  value={pointsInput}
                  invalid={pointsInvalid}
                  overSubtotal={pointsOverSubtotal}
                  disabled={status === 'loading' || memberSessionPending || shippingFee === null}
                  payTotal={shippingFee === null ? null : payTotal}
                  onChange={setPointsInput}
                  t={t}
                  sans={SANS}
                />
              )}
              {/* 会員の案内の枠を出さないとき（「ログインせずに購入」を選んだ未ログイン・設定が無い）でも、
                  ログインの状態が変わって入力を消したお知らせは出す（通常の文字色） */}
              {!memberBox && memberNotice && (
                <p role="status" style={{ ...memberTextStyle, color: 'var(--c-ink)', margin: '0 0 24px', fontFamily: SANS }}>{memberNotice}</p>
              )}
              {/* お客様情報・お届け先の入力と表示を子コンポーネントへ委ね、値と送料連動は親で管理する。
                  注文の送信中（カードのトークン化・別のタブの手続き待ち・注文 API の応答待ち）は、送る内容と画面がずれないよう、
                  枠ごと無効にして入力できなくする（枠は見た目を変えないよう、枠線・余白・最小幅をなくしている）。
                  会員のログイン状態の確認中も、確定する前の人が入力しないよう無効にする */}
              <fieldset disabled={status === 'loading' || memberSessionPending} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
                <CheckoutCustomerFields
                  values={form}
                  uid={uid}
                  t={t}
                  onChange={(field, value) => set(field, value)}
                  addressOptional={deliveryMethod === 'event'}
                />
              </fieldset>

              {/* お届け方法と、イベント受け取りの候補（注文の送信中・会員のログイン状態の確認中は無効にする） */}
              <fieldset disabled={status === 'loading' || memberSessionPending} style={{ border: '1px solid #e8e3da', padding: 24, margin: '0 0 24px' }}>
                <legend>{t('お届け方法', 'Delivery method')}</legend>
                {([['standard', t('通常発送', 'Standard shipping')], ['combined', t('まとめて発送（着払い）', 'Combined shipping (cash on delivery)')], ['event', t('イベント受け取り', 'Event pickup')]] as const).map(([value, label]) => (
                  <label key={value} style={{ display: 'block', margin: '8px 0' }}>
                    <input type="radio" name="delivery-method" value={value} checked={deliveryMethod === value} onChange={() => { setDeliveryMethod(value); setEventId('') }} /> {label}
                  </label>
                ))}
                {deliveryMethod === 'combined' && <p>{t('決済時の送料は 0 円です。準備ができ次第ヤマト運輸の着払いで発送し、発送後に送料をメールでお知らせします。', 'Shipping is ¥0 at checkout. We will ship by Yamato cash on delivery when ready and email the shipping fee after dispatch.')}</p>}
                {deliveryMethod === 'event' && <>
                  <p>{t('決済時の送料は 0 円です。注文完了メールに記載の引換番号を会場でお見せください。', 'Shipping is ¥0. Please show the pickup code in your order confirmation email at the event.')}</p>
                  <label htmlFor={`${uid}-event`}>{t('受け取りイベント', 'Pickup event')}</label>
                  <select id={`${uid}-event`} required value={eventId} onChange={(e) => setEventId(e.target.value)} disabled={eventsStatus !== 'idle'} style={{ display: 'block', width: '100%', marginTop: 8, padding: 8 }}>
                    <option value="">{t('イベントを選択してください', 'Select an event')}</option>
                    {events.map((event) => (
                      <option key={event.id} value={event.id}>
                        {event.name}（{event.start_date}{event.end_date && event.end_date !== event.start_date ? `〜${event.end_date}` : ''} / {event.location}）
                      </option>
                    ))}
                  </select>
                  {eventsStatus === 'loading' && <p>{t('イベントを読み込み中...', 'Loading events...')}</p>}
                  {eventsStatus === 'error' && <p role="alert">{t('イベントを取得できませんでした。ページを再読み込みしてください。', 'Could not load events. Please reload the page.')}</p>}
                  {eventsStatus === 'idle' && events.length === 0 && <p>{t('選択できるイベントはありません。', 'No pickup events are available.')}</p>}
                </>}
              </fieldset>
              {/* 送信済み（または端末に保存済み）の注文があり、カートなどの内容が変わっていたときの確認（確認するまで新しい注文としては送らない） */}
              {changePending && (
                <div role="alert" style={{ border: '1px solid #c0392b', padding: '16px 24px', margin: '0 0 24px', fontFamily: SANS }}>
                  {/* 赤字の注意文。内容は同じで別のタブなどの別の購入 ID が保存されているなら別の手続きが進んでいることを、
                      この画面で送った注文なら内容の変化を、開き直したあとなら前回の手続きが残っていることを（断定せずに）伝える */}
                  <p style={{ color: '#c0392b', fontSize: 13, margin: '0 0 16px' }}>
                    {changeOtherCheckoutSameContent
                      ? t(
                        'この端末で、別のご注文の手続きが進んでいます（別のタブなど）。完了している場合もあるため、下のボタンで状況を確認してから注文してください。前回の注文の状況を確認してください。',
                        'Another checkout is in progress on this device (for example, in another tab). It may already have been completed, so please check its status with the button below before placing your order. Please check the previous order before placing a new order.',
                      )
                      : changeFromThisScreen
                      ? t(
                        'カートの内容が変わりました（在庫の変動など）。先ほどの注文が完了していないか、確認メールを確認してください。下のボタンで前回の注文の状況を確認してください。',
                        'Your cart has changed (for example, due to a stock change). Please check your email to make sure your previous order did not go through. Please check the previous order using the button below.',
                      )
                      : t(
                        'この端末に、今と内容の異なる前回のご注文の手続きが残っています。前回の手続きが完了していない可能性がありますが、完了している場合もあります。下のボタンで前回の注文の状況を確認するか、確認メールをご確認ください。前回の注文の状況を確認してください。',
                        'This device has a previous checkout with different contents. It may not have been completed, but it may also have gone through. Please check the status of your previous order with the button below or check your email. Please check the previous order before placing a new order.',
                      )}
                  </p>
                  {/* 前回の注文の状況を確かめる（この枠が対象にしている購入 ID（別のタブが保存した ID ならその ID）を渡し、ロックの中で読み直して確認する。
                      新しい決済はしない。フォームを送信しないよう type="button"）。
                      下の確認の枠（recoverBox）が出ているときは同じボタンが重ならないよう出さない。
                      確認中・確認の結果の文言があるときは recoverBox が出るので、ここに出るのは確認していない間だけ
                      （注文の送信中・会員のログイン状態の確認中は押せない） */}
                  {!showRecover && (
                    <button
                      type="button"
                      onClick={() => { void handleRecover(changePending.id) }}
                      disabled={status === 'loading' || lockWaiting || memberSessionPending}
                      style={{ padding: '8px 24px', margin: '0 16px 0 0', cursor: 'pointer' }}
                    >
                      {t('前回の注文の状況を確認する', 'Check the status of your previous order')}
                    </button>
                  )}
                </div>
              )}
              {/* 同じ内容の注文が直近（24 時間以内）に完了しているときの確認（確認するまで送らない。カート・都道府県などが変われば消える） */}
              {completedConfirmRecordId !== null && completedConfirm && !confirmedRepeatIdsRef.current.has(completedConfirmRecordId) && (
                <div role="alert" style={{ border: '1px solid #c0392b', padding: '16px 24px', margin: '0 0 24px', fontFamily: SANS }}>
                  {/* 赤字の注意文（完了している注文の番号を添える） */}
                  <p style={{ color: '#c0392b', fontSize: 13, margin: '0 0 16px' }}>
                    {t(
                      `同じ内容のご注文が完了しています（注文番号 ${completedConfirm.orderNo}）。もう一度注文する場合は下のボタンを押してください。`,
                      `An order with the same contents has already been completed (order number ${completedConfirm.orderNo}). If you want to order again, please press the button below.`,
                    )}
                  </p>
                  {/* 押すと、この枠に出した完了の記録（購入 ID）を承認済みにしてから、フォームの検証と送信へ進む（新しい購入 ID で送られる）。
                      承認は記録 1 件ごとなので、送る直前に同じ内容の別の完了の記録が見つかれば、もう一度この枠が出る。
                      type="button" なので入力欄の Enter（暗黙の送信）では押されず、Enter は再注文を承認しない */}
                  <button type="button" disabled={status === 'loading' || lockWaiting} onClick={() => confirmAndSubmit(() => { confirmedRepeatIdsRef.current.add(completedConfirmRecordId) })} style={{ padding: '8px 24px', cursor: 'pointer' }}>
                    {t('もう一度注文する', 'Place the order again')}
                  </button>
                </div>
              )}
              {/* 前回の注文の状況の確認（送料が読めない・都道府県が未選択で、確かめられる購入 ID があるときなど。中身は上の recoverBox） */}
              {recoverBox}
              {/* 別のタブの手続きを待っている間の案内（注文・前回の注文の確認のどちらでも出す） */}
              {lockNotice}
              {/* 決済表示は子へ委ねる。フォーム・Square SDK・注文送信の制御はこの親に残す。
                  全額ポイント払い（cardNotRequired）の間は、カード入力欄を畳んでカードの決済が無いことを案内する */}
              <CheckoutPaymentSection
                sdkReady={sdkReady}
                cardNotRequired={freeOrderNow}
                errorMsg={errorMsg}
                status={status}
                submitDisabled={refreshing || lockWaiting || (deliveryMethod === 'standard' && fetchStatus === 'loading') || (deliveryMethod === 'event' && eventsStatus !== 'idle')}
                total={payTotal}
                t={t}
                serif={SERIF}
                sans={SANS}
              />
            </form>

            {/* 注文商品の表示専用サマリー。送料の取得・計算は親画面で行う */}
            <CheckoutOrderSummary
              items={items}
              subtotal={subtotal}
              total={payTotal}
              pointsUsed={pointsToUse}
              prefecture={form.prefecture}
              shippingLines={deliveryMethod === 'standard' && shippingCalc ? shippingCalc.lines : null}
              shippingFee={shippingFee}
              shippingStatus={shippingStatus}
              onRetryShipping={retryShipping}
              t={t}
              serif={SERIF}
              sans={SANS}
            />
          </div>
        </div>
      </div>
    </>
  )
}
