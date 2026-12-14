import { useEffect, useId, useRef, useState } from 'react'
import { useNavigate, Link } from 'react-router-dom'
import { api, ApiError, type Event } from '../../lib/api/api'
import { orderErrorMessage, shippingFeeChangedFee } from '../../lib/cart/checkout/orderErrorMessage'
import { reconcileCartProducts, type CartProductLookupResult, type CartNotice } from '../../lib/cart/checkout/reconcileCartProducts'
import { getCheckoutId, makeSignature, resetCheckoutId, shouldResetCheckoutId } from '../../lib/cart/checkout/checkoutId'
import { useCart } from '../../lib/cart/cart'
import { useT } from '../../lib/lang/lang'
import PageMeta from '../../components/PageMeta'
import CheckoutOrderSummary from '../../components/checkout/CheckoutOrderSummary'
import CheckoutCustomerFields, { type CheckoutCustomerFieldValues } from '../../components/checkout/CheckoutCustomerFields'
import CheckoutPaymentSection from '../../components/checkout/CheckoutPaymentSection'
import { formatYen } from '../../lib/format'
import { useShopScope } from '../../lib/shop/shopScope'
import { calcShipping } from '../../lib/shop/shippingSizes'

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
  /** お届け方法とイベント受け取りの選択 */
  const [deliveryMethod, setDeliveryMethod] = useState<'standard' | 'combined' | 'event'>('standard')
  const [eventId, setEventId] = useState('')
  const [events, setEvents] = useState<Event[]>([])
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
  // 最新のカートの行（効果の中から、開始時点ではなく今のカートを読むため）
  const itemsRef = useRef(items)
  itemsRef.current = items
  // 注文を送信した購入 ID と、そのときのカート・都道府県を表す署名（別タブが localStorage を消しても、409 後の再送で同じ ID を使うため）
  const sentCheckoutRef = useRef<{ signature: string; id: string } | null>(null)
  // 内容の変更の確認を求めている署名（カート・都道府県などが変わるたびに値が合わなくなり、確認の表示は自然に消える）
  const [changeConfirmSignature, setChangeConfirmSignature] = useState<string | null>(null)
  // 利用者が「内容を確認して注文する」を押して確認済みにした署名（ボタン押下と同じ送信の中で読むため ref に持つ。署名が変われば無効）
  const confirmedSignatureRef = useRef<string | null>(null)
  // 現在のカート・都道府県・お届け方法を表す署名（送信済みの署名と比べて、内容が変わったかを判定する）
  const currentSignature = makeSignature(items.map((i) => ({ product_id: i.product.id, quantity: i.quantity })), form.prefecture, deliveryMethod, eventId)
  // 注文の送信状態
  const [status, setStatus] = useState<'idle' | 'loading' | 'error'>('idle')
  // フォームの下に出すエラー文
  const [errorMsg, setErrorMsg] = useState('')
  // 最新の商品情報と比べて変わった点のお知らせ
  const [notices, setNotices] = useState<CartNotice[]>([])

  // ページを開いたときに 1 回だけ、カートの商品を最新の情報に取り直す。
  // 値段・名前・在庫をカートに反映し、画面の合計と実際の請求額がずれないようにする（取り直しは下の共通処理 refreshCartProducts）
  useEffect(() => {
    if (items.length === 0) return
    void refreshCartProducts(items, false)
    // 開いたときの 1 回だけ確認する（カートを更新するたびに取り直すと、更新→取得→更新と繰り返してしまう）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Square Web Payments SDK を読み込み、カード入力欄を作る
  useEffect(() => {
    // ID が無ければ読み込まない（カード入力欄は「読み込み中」のまま）
    if (!SQUARE_APP_ID) return

    // Square は localhost では動かないので、開発中は案内だけ出す
    const hostname = window.location.hostname
    if (hostname === 'localhost' || hostname === '127.0.0.1') {
      setErrorMsg(t('Square決済はlocalhostでは動作しません。本番サイト（ei8htplants.com）でご確認ください。', 'Square payments do not work on localhost. Please visit the live site (ei8htplants.com) to test.'))
      return
    }

    // 画面を離れたら、読み込みの途中でも以降の処理をやめる
    let cancelled = false
    // SDK を読み込む script 要素
    const script = document.createElement('script')
    script.src = SQUARE_SDK_URL
    script.onload = async () => {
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
    script.onerror = () => { if (!cancelled) setErrorMsg(t('決済システムの読み込みに失敗しました。', 'Failed to load the payment system.')) }
    document.head.appendChild(script)
    // 画面を離れたらカード入力欄と script 要素を片付ける
    return () => {
      cancelled = true
      cardRef.current?.destroy?.()
      cardRef.current = null
      if (document.head.contains(script)) document.head.removeChild(script)
    }
    // SDK の読み込みはページを開いたときの 1 回だけ（言語の切り替えで読み込み直さない）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 都道府県を変えたら（または「送料を再取得」・送料変更の 409 のあと）送料の表と商品の最新情報を取り直す。
  // 素早く選び直したときに、前の都道府県の応答が後から届いても捨てる
  useEffect(() => {
    if (deliveryMethod !== 'standard' || !form.prefecture) {
      setShippingFees(null)
      setFetchStatus('idle')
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
      return results.every((r) => r !== null)
    } finally {
      // 最新の取り直しだけが、取り直し中の印を下ろす
      if (seq === refreshSeqRef.current) setRefreshing(false)
    }
  }

  /**
   * 「送料を再取得」を押したときの処理。送料の表と商品の最新情報を取り直す
   * @returns 戻り値なし。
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
    <div role="status" style={{ background: '#fff8e1', border: '1px solid #f0c040', padding: '16px 20px', marginBottom: 28, fontFamily: "'Noto Sans JP', sans-serif" }}>
      {notices.map((n, i) => (
        <p key={i} style={{ fontSize: 13, color: '#856404', margin: i === 0 ? 0 : '8px 0 0' }}>{noticeText(n)}</p>
      ))}
    </div>
  )

  // カートが空なら注文フォームの代わりに案内を出す
  if (items.length === 0) {
    return (
      <div style={{ padding: '80px 24px', textAlign: 'center' }}>
        {/* 全部が売り切れでカートが空になったときも、理由が分かるようにお知らせを出す */}
        {noticeBox && <div style={{ maxWidth: 560, margin: '0 auto', textAlign: 'left' }}>{noticeBox}</div>}
        <p style={{ color: 'var(--c-muted)', marginBottom: 20 }}>{t('カートに商品がありません。', 'Your cart is empty.')}</p>
        <Link to={scope.shopPath} style={{ color: 'var(--c-ink)', fontSize: 13, letterSpacing: 1 }}>{t('ショップへ戻る', 'Go to Shop')}</Link>
      </div>
    )
  }

  /**
   * フォームの 1 項目を変える
   * @param k - 項目名
   * @param v - 新しい値
   * @returns 戻り値なし。
   */
  const set = <K extends keyof FormState>(k: K, v: string) =>
    setForm((f) => ({ ...f, [k]: v }))

  // 商品の小計（カートは最新の価格に更新済み）
  const subtotal = items.reduce((s, i) => s + i.product.price * i.quantity, 0)
  // 商品（行）ごとの送料の内訳と合計（数量 × そのサイズの送料。表が無い・サイズが表に無いときは null）
  const shippingCalc = shippingFees && !cartRefreshFailed ? calcShipping(items, shippingFees) : null
  // 送料の合計（未確定なら null）
  const shippingFee: number | null = deliveryMethod === 'standard' ? (shippingCalc ? shippingCalc.total : null) : 0
  // 送料の状態。取得できたのにカートのサイズが表に無い（想定外）ときは、取得失敗と同じ案内（再取得）を出す
  const shippingStatus: ShippingStatus = deliveryMethod !== 'standard' ? 'idle' : fetchStatus === 'idle' && (cartRefreshFailed || (shippingFees && !shippingCalc)) ? 'error' : fetchStatus
  // 送料込みの合計（送料が未確定なら送料 0 として計算し、表示は「—」にする）
  const total = subtotal + (shippingFee ?? 0)

  /**
   * 注文を確定する（手順は中の「1. 2. …」のコメント）
   * @param e - フォームの送信イベント
   * @returns 戻り値なし。
   */
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    // 1. 送る前の確認（カード入力欄・送料）
    if (!cardRef.current || !sdkReady) {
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
    // 決済結果が確定していない送信（sentCheckoutRef）のあとでカートの内容が変わっていたら、
    // そのまま新しい購入 ID で送らず、先に利用者へ確認する（先の注文が完了していて二重に請求されるのを防ぐ）。
    // 確認前に ID は作り直さない。確認済み（同じ署名で確認ボタンを押した）なら、そのまま進めて新しい ID で送る
    if (sentCheckoutRef.current && sentCheckoutRef.current.signature !== currentSignature && confirmedSignatureRef.current !== currentSignature) {
      setChangeConfirmSignature(currentSignature)
      setErrorMsg('')
      return
    }
    setStatus('loading')
    setErrorMsg('')
    /** 注文を送信した時点の都道府県（送信前に失敗したら空） */
    let submittedPrefecture = ''
    try {
      // 2. カード情報を Square でトークンにする
      const result = await cardRef.current.tokenize()
      // 失敗したら Square の説明（無ければ共通の文）を出して止める
      if (result.status !== 'OK' || !result.token) {
        /** Square の詳細か共通文言を使うカード入力エラー */
        const msg = result.errors?.map((er) => er.message).join(' ') || t('カード情報が正しくありません。', 'Your card details are invalid.')
        setErrorMsg(msg)
        setStatus('idle')
        return
      }
      // 3. 注文を送る（金額はサーバーが商品の最新の価格で計算する）
      //    checkout_id はカートの中身と都道府県が同じ間は同じ値（押し直しても同じ購入として扱われる）
      // 送信した時点の都道府県を控える（遅れて届いた 409 が別の都道府県の送料を上書きしないため）
      submittedPrefecture = form.prefecture
      const cartLines = items.map((i) => ({ product_id: i.product.id, quantity: i.quantity }))
      // 購入 ID を決める。同じカート・都道府県で送信済みの ID があればそれを使い続ける
      // （別タブの完了で localStorage の ID が消されても、409 のあとの再送で新しい ID にして二重決済にならないように）
      /** 今回の購入のカート・都道府県を表す署名 */
      const signature = makeSignature(cartLines, form.prefecture, deliveryMethod, eventId)
      /** 今回送る購入 ID */
      const checkoutId = sentCheckoutRef.current?.signature === signature ? sentCheckoutRef.current.id : getCheckoutId(cartLines, form.prefecture, deliveryMethod, eventId)
      sentCheckoutRef.current = { signature, id: checkoutId }
      const { order_id } = await api.orders.create({
        delivery_method: deliveryMethod,
        event_id: deliveryMethod === 'event' ? eventId : undefined,
        customer_name: form.name,
        customer_email: form.email,
        customer_phone: form.phone || undefined,
        postal_code: form.postalCode,
        prefecture: form.prefecture,
        city: form.city,
        address_line1: form.addressLine1,
        address_line2: form.addressLine2 || undefined,
        note: form.note || undefined,
        items: cartLines,
        source_id: result.token,
        checkout_id: checkoutId,
        // 画面に出している送料（サーバーの送料と違えば 409 で止まり、決済されない）
        expected_shipping_fee: shippingFee,
      })
      // 4. 成功したので識別子を捨て（次の購入は新しい値）、カートを空にして完了ページへ
      resetCheckoutId()
      sentCheckoutRef.current = null
      clear()
      navigate(scope.completePath, { state: { orderId: order_id, customerName: form.name, customerEmail: form.email } })
    } catch (err: unknown) {
      // 決済していないと確定できる応答（4xx。ただし 408・425・429 を除く）なら識別子を作り直す。502・5xx・429 や通信失敗は同じ値を保つ
      if (shouldResetCheckoutId(err)) { resetCheckoutId(); sentCheckoutRef.current = null }
      // 送料が変わった 409 なら、画面の送料をサーバーの値に更新して合計を直す（決済はされていない）
      /** サーバーの最新の送料（送料変更の 409 でなければ null） */
      const newFee = shippingFeeChangedFee(err)
      if (newFee !== null) {
        // 送信中に都道府県を切り替えていたら、過去の応答なので送料も文言も更新しない（送料は選び直しで取得済み）
        if (submittedPrefecture === prefectureRef.current) {
          // サーバーの値は合計だけなので、最新の送料の表と、商品の最新情報（発送サイズ・価格・在庫）を取り直して内訳と合計を直す（決済はされていない）。
          // 商品のサイズが管理画面で変わっていると、古いサイズで再計算しても 409 が続くため、商品も取り直す
          // （送料の表と商品の取り直しは、shippingRetry の変化で効果がキャッシュなしで行う）
          setShippingRetry((n) => n + 1)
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

  // 見出し用（明朝体）の書体
  const SERIF = "'Cormorant Garamond', 'Noto Serif JP', serif"
  // 本文用（ゴシック体）の書体
  const SANS = "'Noto Sans JP', sans-serif"
  // ページの背景色（生成り）
  const BG = '#faf9f7'
  return (
    <>
      <PageMeta title={t('ご注文手続き', 'Checkout')} description={t('ご注文手続き', 'Checkout')} />
      <div style={{ background: BG, minHeight: '100vh' }}>

        {/* ヘッダー */}
        <div style={{ borderBottom: '1px solid #e8e3da', background: '#fff' }}>
          <div style={{ maxWidth: 960, margin: '0 auto', padding: '32px 24px' }}>
            <p style={{ fontFamily: SANS, fontSize: 10, letterSpacing: '3px', color: '#aaa', margin: '0 0 8px', textTransform: 'uppercase' }}>ei8ht plants</p>
            <h1 style={{ fontFamily: SERIF, fontSize: 26, fontWeight: 300, margin: 0, color: '#1c1c1c', letterSpacing: '0.06em' }}>{t('ご注文手続き', 'Checkout')}</h1>
          </div>
        </div>

        <div style={{ maxWidth: 960, margin: '0 auto', padding: '48px 24px 80px' }}>

          {/* 売り切れ・在庫・価格の変更のお知らせ */}
          {noticeBox}

          {/* 左に入力フォーム、右に注文サマリーの 2 列。狭い画面では 1 列にしてサマリーをフォームの下に出す（index.css の .checkout-layout） */}
          <div className="checkout-layout">

            {/* フォーム（お客様情報・お届け先・お支払い） */}
            <form onSubmit={handleSubmit}>
              {/* お客様情報・お届け先の入力と表示を子コンポーネントへ委ね、値と送料連動は親で管理する */}
              <CheckoutCustomerFields
                values={form}
                uid={uid}
                t={t}
                onChange={(field, value) => set(field, value)}
              />

              {/* お届け方法と、イベント受け取りの候補 */}
              <fieldset style={{ border: '1px solid #e8e3da', padding: 20, margin: '0 0 24px' }}>
                <legend>{t('お届け方法', 'Delivery method')}</legend>
                {([['standard', t('通常発送', 'Standard shipping')], ['combined', t('まとめて発送（着払い）', 'Combined shipping (cash on delivery)')], ['event', t('イベント受け取り', 'Event pickup')]] as const).map(([value, label]) => (
                  <label key={value} style={{ display: 'block', margin: '10px 0' }}>
                    <input type="radio" name="delivery-method" value={value} checked={deliveryMethod === value} onChange={() => { setDeliveryMethod(value); setEventId('') }} /> {label}
                  </label>
                ))}
                {deliveryMethod === 'combined' && <p>{t('決済時の送料は 0 円です。準備ができ次第ヤマト運輸の着払いで発送し、発送後に送料をメールでお知らせします。', 'Shipping is ¥0 at checkout. We will ship by Yamato cash on delivery when ready and email the shipping fee after dispatch.')}</p>}
                {deliveryMethod === 'event' && <>
                  <p>{t('決済時の送料は 0 円です。注文完了メールに記載の引換番号を会場でお見せください。', 'Shipping is ¥0. Please show the pickup code in your order confirmation email at the event.')}</p>
                  <label htmlFor={`${uid}-event`}>{t('受け取りイベント', 'Pickup event')}</label>
                  <select id={`${uid}-event`} required value={eventId} onChange={(e) => setEventId(e.target.value)} disabled={eventsStatus !== 'idle'} style={{ display: 'block', width: '100%', marginTop: 8, padding: 10 }}>
                    <option value="">{t('イベントを選択してください', 'Select an event')}</option>
                    {events.map((event) => <option key={event.id} value={event.id}>{event.name}（{event.start_date} / {event.location}）</option>)}
                  </select>
                  {eventsStatus === 'loading' && <p>{t('イベントを読み込み中...', 'Loading events...')}</p>}
                  {eventsStatus === 'error' && <p role="alert">{t('イベントを取得できませんでした。ページを再読み込みしてください。', 'Could not load events. Please reload the page.')}</p>}
                  {eventsStatus === 'idle' && events.length === 0 && <p>{t('選択できるイベントはありません。', 'No pickup events are available.')}</p>}
                </>}
              </fieldset>
              {/* 送信済みの注文があり、カートの内容が変わっていたときの確認（確認するまで新しい注文としては送らない） */}
              {changeConfirmSignature === currentSignature && sentCheckoutRef.current && sentCheckoutRef.current.signature !== currentSignature && confirmedSignatureRef.current !== currentSignature && (
                <div role="alert" style={{ border: '1px solid #c0392b', padding: '16px 20px', margin: '0 0 24px', fontFamily: SANS }}>
                  {/* 赤字の注意文 */}
                  <p style={{ color: '#c0392b', fontSize: 13, margin: '0 0 12px' }}>
                    {t(
                      'カートの内容が変わりました（在庫の変動など）。先ほどの注文が完了していないか、確認メールを確認してください。完了していなければ、下の金額で改めて注文できます。',
                      'Your cart has changed (for example, due to a stock change). Please check your email to make sure your previous order did not go through. If it did not, you can place a new order with the amount below.',
                    )}
                  </p>
                  {/* 押すと確認済みにして、そのまま送信する（submit） */}
                  <button type="submit" disabled={status === 'loading'} onClick={() => { confirmedSignatureRef.current = currentSignature }} style={{ padding: '10px 20px', cursor: 'pointer' }}>
                    {t('内容を確認して注文する', 'Confirm and place order')}
                  </button>
                </div>
              )}
              {/* 決済表示は子へ委ねる。フォーム・Square SDK・注文送信の制御はこの親に残す */}
              <CheckoutPaymentSection
                sdkReady={sdkReady}
                errorMsg={errorMsg}
                status={status}
                submitDisabled={refreshing || (deliveryMethod === 'standard' && fetchStatus === 'loading') || (deliveryMethod === 'event' && eventsStatus !== 'idle')}
                total={total}
                t={t}
                serif={SERIF}
                sans={SANS}
              />
            </form>

            {/* 注文商品の表示専用サマリー。送料の取得・計算は親画面で行う */}
            <CheckoutOrderSummary
              items={items}
              subtotal={subtotal}
              total={total}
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
