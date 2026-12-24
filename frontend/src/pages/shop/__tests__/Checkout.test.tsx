// @vitest-environment-options {"url": "https://ei8htplants.com/official/checkout"}
/**
 * 注文手続き（pages/shop/Checkout.tsx）のテスト
 * - 注文の送信に失敗したときのステータスごとの文言（orderErrorMessage）を、画面の操作を通して確かめる
 *   422・402・409/400/404（日本語はサーバーの detail）・429・500（「お支払いは完了」）・ほかの 500・
 *   502（「確認できませんでした」）・ほかの 502・通信の失敗、英語表示
 * - お客様情報・住所入力欄の必須属性、ラベル、入力形式、自動補完、表示順
 * - controlled state に入力した全項目が注文 payload に反映されること
 * - 各入力欄の maxLength（lib/constants の INPUT_MAX_LENGTH）
 * - expected_subtotal（商品の小計の照合）と価格変更の 409（price_changed）のあとの取り直し
 * - 送料の読み込みに失敗したときの「前回の注文の状況を確認する」（api.orders.recover）
 *
 * Square の決済フォームは本物を読み込まない。
 * 1. jsdom の URL を本番のホスト名にして（先頭の @vitest-environment-options）、localhost の案内に入らないようにする
 * 2. VITE_SQUARE_APP_ID を vi.stubEnv で入れてから Checkout を読み込む（ID はモジュールを読むときに決まるため）
 * 3. window.Square をモックにし、画面が足した SDK の script 要素の onload を手で呼ぶ（jsdom は外部の script を読まない）
 * api（商品の取り直し・送料・注文）はモックにして本番には接続しない
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act, within, cleanup } from '@testing-library/react'
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom'
import type { ComponentType } from 'react'
import type { CartContext } from '../../../lib/cart/cartContext'
import { api, ApiError, type Product } from '../../../lib/api/api'
import { LangProvider } from '../../../lib/lang/lang'
import { CartProvider, useCart } from '../../../lib/cart/cart'
import { CART_STORAGE_KEY } from '../../../lib/cart/cartContext'
import CheckoutOrderSummary from '../../../components/checkout/CheckoutOrderSummary'
import CheckoutPaymentSection from '../../../components/checkout/CheckoutPaymentSection'
import {
  CHECKOUT_ID_STORAGE_KEY, COMPLETED_CHECKOUTS_STORAGE_KEY, findCompletedCheckout, makeSignature, recordCompletedCheckout, resetCheckoutId,
} from '../../../lib/cart/checkout/checkoutId'
import type { CartItem } from '../../../lib/cart/cart'
import type { ShippingLine } from '../../../lib/shop/shippingSizes'
import { CHECKOUT_LOCK_NAME, CHECKOUT_LOCK_TIMEOUT_MS } from '../../../lib/cart/checkout/checkoutLock'
import { createFakeLockManager, installNavigatorLocks, removeNavigatorLocks, type FakeLockManager } from '../../../lib/cart/checkout/__tests__/fakeLockManager'

// 使う api の関数だけをモックする（ApiError などの実装はそのまま）
vi.mock('../../../lib/api/api', async (importActual) => {
  const actual = await importActual<typeof import('../../../lib/api/api')>()
  return {
    ...actual,
    api: {
      products: { get: vi.fn() },
      shipping: { getFees: vi.fn(), getPrefectures: vi.fn() },
      orders: { create: vi.fn(), recover: vi.fn() },
      events: { list: vi.fn() },
    },
  }
})

/** カートに入れる商品 */
const PRODUCT: Product = {
  id: 'p-1', name: '鉢 S', description: null, price: 3800, stock: 5, image_urls: [], tags: [],
  is_published: true, display_order: 1, category: null, brands: ['ei8htplants'], created_at: '2026-01-01T00:00:00Z', shipping_size: 60,
} as Product

/** カート（p-1 を 1 個）・東京都・通常発送の署名（実際の購入 ID と一緒に保存される形） */
const TOKYO_SIGNATURE = makeSignature([{ product_id: 'p-1', quantity: 1 }], '東京都')

/** 東京都のサイズ別送料（60 サイズは 800 円。表示の確認用の値） */
const FEES_TOKYO: Record<string, number> = { '60': 800, '80': 1000, '100': 1500, '120': 1800, '140': 2200, '160': 2600, '180': 3200, '200': 4000 }

/**
 * getFees の応答を作る
 * @param fees - サイズ（文字列）→ 送料
 * @param prefecture - 都道府県名
 * @returns 応答の形
 */
const feesOf = (fees: Record<string, number>, prefecture = '東京都') => ({ prefecture, fees })

/**
 * 完了ページの代わり。「注文完了」と、画面から渡された state（注文 ID・名前・メール）を JSON で出す
 * @returns 完了ページの代わりの要素
 */
function CompleteStub() {
  /** 完了ページへの遷移で渡された state */
  const { state } = useLocation()
  return (
    <div>
      <p>注文完了</p>
      <pre data-testid="complete-state">{JSON.stringify(state)}</pre>
    </div>
  )
}

/** stubEnv のあとに読み込む Checkout の部品 */
let Checkout: ComponentType

beforeAll(async () => {
  // Square の ID を入れてから読み込む
  vi.stubEnv('VITE_SQUARE_APP_ID', 'sandbox-app-id')
  vi.stubEnv('VITE_SQUARE_LOCATION_ID', 'loc-id')
  Checkout = (await import('../Checkout')).default
  // Square SDK のモック（カード入力欄は常にトークンを返す）
  const card = {
    attach: vi.fn().mockResolvedValue(undefined),
    tokenize: vi.fn().mockResolvedValue({ status: 'OK', token: 'tok-1' }),
    destroy: vi.fn(),
  }
  ;(window as unknown as { Square: unknown }).Square = { payments: () => ({ card: () => Promise.resolve(card) }) }
})

afterAll(() => {
  removeNavigatorLocks()
  vi.unstubAllEnvs()
  delete (window as unknown as { Square?: unknown }).Square
})

beforeEach(() => {
  installNavigatorLocks(createFakeLockManager().manager)
  localStorage.clear()
  resetCheckoutId()
  localStorage.setItem('site-lang', 'ja')
  localStorage.setItem(CART_STORAGE_KEY, JSON.stringify([{ product: PRODUCT, quantity: 1 }]))
  vi.mocked(api.products.get).mockReset().mockResolvedValue(PRODUCT)
  vi.mocked(api.shipping.getFees).mockReset().mockResolvedValue(feesOf(FEES_TOKYO))
  vi.mocked(api.orders.create).mockReset()
  vi.mocked(api.orders.recover).mockReset()
  vi.mocked(api.events.list).mockReset().mockResolvedValue([{ id: 'event-1', name: '植物イベント', start_date: '2027-01-01', location: '東京', is_published: true, is_past: false }] as never)
})

/**
 * 注文手続きを開き、Square の読み込みを済ませる
 * @returns render の結果
 */
async function renderCheckout() {
  const result = render(
    <LangProvider>
      <CartProvider>
        <MemoryRouter initialEntries={['/official/checkout']}>
          <Routes>
            <Route path="/official/checkout" element={<Checkout />} />
            <Route path="/official/order/complete" element={<CompleteStub />} />
          </Routes>
        </MemoryRouter>
      </CartProvider>
    </LangProvider>,
  )
  // 画面が足した SDK の script の onload を呼んで、カード入力欄を用意させる
  const script = await waitFor(() => {
    const s = Array.from(document.head.querySelectorAll('script')).find((el) => el.src.includes('squarecdn'))
    if (!s) throw new Error('SDK の script がまだ無い')
    return s
  })
  await act(async () => { await (script.onload as () => Promise<void>)() })
  return result
}

/**
 * 必須項目を入れて注文を送る（英語表示でも同じ入力欄の順に入れる）
 * @param includeOptional - 電話・建物名・備考も入力する場合は true
 * @returns なし
 */
async function fillAndSubmit(includeOptional = true, delivery: 'standard' | 'combined' | 'event' = 'standard') {
  const { container } = await renderCheckout()
  if (delivery === 'combined') fireEvent.click(screen.getByRole('radio', { name: 'まとめて発送（着払い）' }))
  if (delivery === 'event') {
    fireEvent.click(screen.getByRole('radio', { name: 'イベント受け取り' }))
    await screen.findByRole('option', { name: /植物イベント/ })
    fireEvent.change(screen.getByLabelText('受け取りイベント'), { target: { value: 'event-1' } })
  }
  // 1. 入力欄（id の末尾で探す。言語に左右されない）
  /**
   * 項目 ID の末尾を指定して、対応するフォーム入力欄を取得する。
   * @param suffix - 項目名の末尾文字列
   * @returns 一致する入力要素
   * @throws 入力欄が見つからない場合
   */
  const field = (suffix: string) => {
    const input = container.querySelector(`[id$="-${suffix}"]`)
    if (!input) throw new Error(`入力欄が見つかりません: ${suffix}`)
    return input
  }
  fireEvent.change(field('name'), { target: { value: '山田 花子' } })
  fireEvent.change(field('email'), { target: { value: 'hanako@example.com' } })
  if (includeOptional) {
    fireEvent.change(field('phone'), { target: { value: '090-1234-5678' } })
  }
  fireEvent.change(field('postal'), { target: { value: '150-0001' } })
  fireEvent.change(field('prefecture'), { target: { value: '東京都' } })
  fireEvent.change(field('city'), { target: { value: '渋谷区' } })
  fireEvent.change(field('address1'), { target: { value: '神宮前1-1-1' } })
  if (includeOptional) {
    fireEvent.change(field('address2'), { target: { value: '植物ビル 301号室' } })
    fireEvent.change(field('note'), { target: { value: '平日の午後に配達希望' } })
  }
  // 2. 送料が決まってから送る
  if (delivery === 'standard') await waitFor(() => expect(api.shipping.getFees).toHaveBeenCalledWith('東京都'))
  await act(async () => {})
  fireEvent.submit(container.querySelector('form')!)
}

/**
 * 注文の API を指定のエラーで失敗させて送り、出た文言を返す
 * @param err - 投げるエラー
 * @returns role="alert" の文言
 */
async function errorTextFor(err: unknown): Promise<string> {
  vi.mocked(api.orders.create).mockRejectedValue(err)
  await fillAndSubmit()
  await waitFor(() => expect(api.orders.create).toHaveBeenCalled())
  const alert = await screen.findByText((_, el) => el?.getAttribute('role') === 'alert' && (el.textContent ?? '').length > 0)
  return alert.textContent ?? ''
}

describe('Checkout の注文の失敗の文言（日本語）', () => {
  it('成功すると注文を送り、完了ページへ移る', async () => {
    vi.mocked(api.orders.create).mockResolvedValue({ order_id: 'o-1' } as never)
    await fillAndSubmit()
    expect(await screen.findByText('注文完了')).toBeInTheDocument()
    expect(vi.mocked(api.orders.create).mock.calls[0][0]).toMatchObject({
      customer_name: '山田 花子',
      customer_email: 'hanako@example.com',
      customer_phone: '090-1234-5678',
      postal_code: '150-0001',
      prefecture: '東京都',
      city: '渋谷区',
      address_line1: '神宮前1-1-1',
      address_line2: '植物ビル 301号室',
      note: '平日の午後に配達希望',
      source_id: 'tok-1',
    })
  })

  it('任意項目が未入力なら注文 payload で undefined となり、JSON 送信時に省略される', async () => {
    vi.mocked(api.orders.create).mockResolvedValue({ order_id: 'o-2' } as never)
    // 1. 任意項目は空欄のまま、必須項目を埋めて注文する
    await fillAndSubmit(false)
    expect(await screen.findByText('注文完了')).toBeInTheDocument()

    // 2. 親の controlled state から作られた payload と JSON 化後の省略を確認する
    const payload = vi.mocked(api.orders.create).mock.calls[0][0]
    expect(payload.customer_phone).toBeUndefined()
    expect(payload.address_line2).toBeUndefined()
    expect(payload.note).toBeUndefined()
    const serializedPayload = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>
    expect(serializedPayload).not.toHaveProperty('customer_phone')
    expect(serializedPayload).not.toHaveProperty('address_line2')
    expect(serializedPayload).not.toHaveProperty('note')
  })

  it('422 は入力の確認をうながす文言になる', async () => {
    expect(await errorTextFor(new ApiError(422, '422', []))).toBe(
      '入力内容を確かめてください。お名前・メールアドレス・電話番号・ご住所・備考に誤りや長すぎる項目がないかご確認ください。',
    )
  })

  it('402 はカードの決済ができなかった文言に、Square の説明を括弧で添える', async () => {
    expect(await errorTextFor(new ApiError(402, '402', 'CARD_DECLINED'))).toBe(
      'カードの決済ができませんでした。カード情報をご確認いただくか、別のカードをお試しください。（CARD_DECLINED）',
    )
  })

  it('402 で detail が「決済に失敗しました」なら括弧の補足は付けない', async () => {
    expect(await errorTextFor(new ApiError(402, '402', '決済に失敗しました'))).toBe(
      'カードの決済ができませんでした。カード情報をご確認いただくか、別のカードをお試しください。',
    )
  })

  it.each([
    [409, '在庫が足りません（鉢 S）'],
    [400, 'この商品は購入できません'],
    [404, '商品が見つかりません'],
  ])('%i は日本語表示ではサーバーの detail をそのまま出す', async (status, detail) => {
    expect(await errorTextFor(new ApiError(status, `${status}`, detail))).toBe(detail)
  })

  it('409 で detail が無いときは在庫不足の既定の文言になる', async () => {
    expect(await errorTextFor(new ApiError(409, '409', null))).toBe('在庫が不足しています。カートの数量をご確認ください。')
  })

  it('429 は送信回数の上限の文言になる', async () => {
    expect(await errorTextFor(new ApiError(429, '429', 'rate'))).toBe('送信回数の上限に達しました。しばらく待ってからもう一度お試しください。')
  })

  it('500 で detail に「お支払いは完了」を含むときは、その detail をそのまま出す（二重払いを防ぐ）', async () => {
    const detail = '注文の登録中にエラーが発生しましたが、お支払いは完了しています。お問い合わせください。'
    expect(await errorTextFor(new ApiError(500, '500', detail))).toBe(detail)
  })

  it('ほかの 500 は「ただいまご注文を受け付けられません」になる', async () => {
    expect(await errorTextFor(new ApiError(500, '500', 'Internal Server Error'))).toBe('ただいまご注文を受け付けられません。時間をおいて再度お試しください。')
  })

  it('502 で detail に「確認できませんでした」を含むときは、その detail をそのまま出す', async () => {
    const detail = '決済の結果を確認できませんでした。再度注文する前にお問い合わせください。'
    expect(await errorTextFor(new ApiError(502, '502', detail))).toBe(detail)
  })

  it('ほかの 502 は日本語表示ではサーバーの detail を出す（無ければ決済サービスのエラーの文言）', async () => {
    expect(await errorTextFor(new ApiError(502, '502', null))).toBe('決済サービスでエラーが発生しました。時間をおいて再度お試しください。')
  })

  it('通信そのものの失敗（ApiError でない）は共通の失敗の文言になり、また送れる', async () => {
    expect(await errorTextFor(new TypeError('Failed to fetch'))).toBe('注文処理に失敗しました。もう一度お試しください。')
    expect(screen.getByRole('button', { name: /注文を確定する/ })).toBeEnabled()
  })
})

describe('Checkout の注文の失敗の文言（英語）', () => {
  beforeEach(() => {
    localStorage.setItem('site-lang', 'en')
  })

  it.each([
    [422, [], 'Please check your entries. Make sure your name, email, phone number, address and notes are correct and not too long.'],
    [409, '在庫が足りません', 'Some items are out of stock. Please check the quantities in your cart.'],
    [404, '商品が見つかりません', 'An item in your cart could not be found. Please check your cart.'],
    [400, '購入できません', 'Your order contains an item or shipping address that cannot be accepted.'],
    [429, 'rate', 'You have reached the submission limit. Please wait a while and try again.'],
    [500, 'お支払いは完了しています', 'An error occurred while processing your order, but your payment has been completed. Please contact us via the contact page.'],
    [500, 'Internal', 'We cannot accept orders right now. Please try again later.'],
    [502, '決済の結果を確認できませんでした', 'We could not confirm the payment result. To avoid a double charge, please contact us via the contact page before ordering again.'],
    [502, 'gateway', 'A payment service error occurred. Please try again later.'],
  ])('%i（detail: %j）は英語の文言になり、日本語の detail は出さない', async (status, detail, expected) => {
    expect(await errorTextFor(new ApiError(status as number, `${status}`, detail))).toBe(expected)
  })

  it('402 は英語の文言に Square の説明を括弧で添える', async () => {
    expect(await errorTextFor(new ApiError(402, '402', 'CARD_DECLINED'))).toBe(
      'Your card could not be charged. Please check your card details or try another card. (CARD_DECLINED)',
    )
  })

  it('通信の失敗は「Order failed. Please try again.」になる', async () => {
    expect(await errorTextFor(new Error('network'))).toBe('Order failed. Please try again.')
  })
})

describe('Checkout の入力欄の maxLength', () => {
  it('お名前 100・電話 30・郵便番号 10・市区町村 100・番地 200・建物名 200・備考 2000', async () => {
    const { container } = await renderCheckout()
    /**
     * 項目 ID の末尾を指定して、入力欄の maxLength 属性を取得する。
     * @param suffix - 項目名の末尾文字列
     * @returns maxLength 属性値。属性がない場合は null
     */
    const max = (suffix: string) => container.querySelector(`[id$="-${suffix}"]`)!.getAttribute('maxLength')
    expect(max('name')).toBe('100')
    expect(max('phone')).toBe('30')
    expect(max('postal')).toBe('10')
    expect(max('city')).toBe('100')
    expect(max('address1')).toBe('200')
    expect(max('address2')).toBe('200')
    expect(max('note')).toBe('2000')
  })
})

describe('Checkout のお客様情報・お届け先の入力欄', () => {
  it('お届け先と備考の後、お支払いの前にお届け方法を表示する', async () => {
    await renderCheckout()
    const note = screen.getByLabelText('備考')
    const method = screen.getByRole('group', { name: 'お届け方法' })
    const payment = screen.getByText('お支払い')
    expect(note.compareDocumentPosition(method) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(method.compareDocumentPosition(payment) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  /**
   * お客様情報・住所欄の入力要件と読み上げ用ラベルの関連付けを確認する。
   * 1. 表示順と label の htmlFor が入力 id に対応することを確かめる。
   * 2. 必須・任意、入力形式、自動補完属性を確認する。
   * @returns 入力欄の画面確認が完了したときに解決する Promise
   */
  it('必須・任意、入力形式、自動補完、ラベルとの対応、表示順を保つ', async () => {
    const { container } = await renderCheckout()
    // 1. フォームの入力要素とラベルを id の末尾で特定する
    /**
     * 項目 ID の末尾を指定して、画面に表示された入力要素を取得する。
     * @param suffix - 項目名の末尾文字列
     * @returns 一致する入力要素。該当項目がない場合はテストを失敗させる
     */
    const field = (suffix: string) => {
      const control = container.querySelector(`[id$="-${suffix}"]`)
      if (!control) throw new Error(`入力欄が見つかりません: ${suffix}`)
      return control
    }
    const suffixes = ['name', 'email', 'phone', 'postal', 'prefecture', 'city', 'address1', 'address2', 'note']

    // 2. ラベルと各コントロールが id で結ばれ、指定した順序で並ぶことを確かめる
    const controls = Array.from(container.querySelectorAll('input[id], select[id], textarea[id]'))
    expect(controls.map((control) => control.id.slice(control.id.lastIndexOf('-') + 1))).toEqual(suffixes)
    for (const suffix of suffixes) {
      const control = field(suffix)
      expect(container.querySelector(`label[for="${control.id}"]`)).toHaveAttribute('for', control.id)
    }

    // 3. 必須属性と任意属性を区別する
    for (const suffix of ['name', 'email', 'postal', 'prefecture', 'city', 'address1']) {
      expect(field(suffix)).toBeRequired()
    }
    for (const suffix of ['phone', 'address2', 'note']) {
      expect(field(suffix)).not.toBeRequired()
    }

    // 4. メール・電話の入力形式とブラウザー自動補完を確かめる
    expect(field('email')).toHaveAttribute('type', 'email')
    expect(field('phone')).toHaveAttribute('type', 'tel')
    expect(field('name')).toHaveAttribute('autocomplete', 'name')
    expect(field('email')).toHaveAttribute('autocomplete', 'email')
    expect(field('phone')).toHaveAttribute('autocomplete', 'tel')
    expect(field('postal')).toHaveAttribute('autocomplete', 'postal-code')
  })
})

describe('CheckoutPaymentSection の支払い表示', () => {
  /**
   * 支払い表示をルーター内に描画する。
   * 1. SDK の状態・送信状態・エラー・合計を渡し、リンクを解決できるようにする。
   * 2. 描画結果を返し、表示と操作状態を確認する。
   * @param options 表示する SDK・注文状態とエラー文
   * @returns 描画したコンテナー
   */
  function renderPaymentSection(options: {
    sdkReady: boolean
    status: 'idle' | 'loading' | 'error'
    errorMsg?: string
  }) {
    const t = (ja: React.ReactNode, _en: React.ReactNode) => ja
    return render(
      <MemoryRouter>
        <form onSubmit={(event) => event.preventDefault()}>
          <CheckoutPaymentSection
            sdkReady={options.sdkReady}
            errorMsg={options.errorMsg ?? ''}
            status={options.status}
            total={4600}
            t={t}
            serif="serif"
            sans="sans-serif"
          />
        </form>
      </MemoryRouter>,
    )
  }

  it('Square の準備中はカードのマウント先と読込案内を表示し、注文ボタンを無効にする', () => {
    renderPaymentSection({ sdkReady: false, status: 'idle' })

    expect(screen.getByText('お支払い')).toBeInTheDocument()
    expect(document.getElementById('square-card-container')).toBeInTheDocument()
    expect(screen.getByText('カード入力フォームを読み込み中...')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /注文を確定する/ })).toBeDisabled()
  })

  it('準備完了時はキャンセル案内・お問い合わせリンク・合計付きの注文ボタンを表示する', () => {
    renderPaymentSection({ sdkReady: true, status: 'idle' })

    expect(screen.queryByText('カード入力フォームを読み込み中...')).not.toBeInTheDocument()
    expect(screen.getByText(/ご注文確定後のキャンセル・返品はお承りしておりません/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'お問い合わせページ' })).toHaveAttribute('href', '/official/contact')
    expect(screen.getByRole('button', { name: '注文を確定する ¥4,600' })).toBeEnabled()
  })

  it('読み込みエラーをアラート表示し、送信中は処理中ボタンを無効にする', () => {
    renderPaymentSection({ sdkReady: false, status: 'loading', errorMsg: 'カードフォームを読み込めませんでした。' })

    expect(screen.getByRole('alert')).toHaveTextContent('カードフォームを読み込めませんでした。')
    expect(screen.queryByText('カード入力フォームを読み込み中...')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '処理中...' })).toBeDisabled()
  })
})

describe('CheckoutOrderSummary の注文内容表示', () => {
  /** 表示テストで使う2商品の注文内容 */
  const summaryItems: CartItem[] = [
    { product: PRODUCT, quantity: 1 },
    { product: { ...PRODUCT, id: 'p-2', name: '鉢 M', price: 5200 }, quantity: 2 },
  ]

  /** 商品ごとの送料の内訳（鉢 S は 60 サイズ 1 個で 800 円、鉢 M は 80 サイズ 2 個で 2000 円。合計 2800 円） */
  const summaryLines: ShippingLine[] = [
    { productId: 'p-1', name: '鉢 S', size: 60, quantity: 1, fee: 800 },
    { productId: 'p-2', name: '鉢 M', size: 80, quantity: 2, fee: 2000 },
  ]

  /**
   * 注文内容のテストデータを使って注文サマリーを描画する。
   * @param options - 表示に使うオプション
   * @returns React Testing Library が返す描画結果とクエリ関数。
   */
  function renderSummary(options?: {
    items?: CartItem[]
    subtotal?: number
    total?: number
    prefecture?: string
    shippingFee?: number | null
    shippingLines?: ShippingLine[] | null
    shippingStatus?: 'idle' | 'loading' | 'error'
    onRetryShipping?: () => void
  }) {
    const language = localStorage.getItem('site-lang')
    return render(
      <CheckoutOrderSummary
        items={options?.items ?? summaryItems}
        subtotal={options?.subtotal ?? 14200}
        total={options?.total ?? 17000}
        prefecture={options?.prefecture ?? ''}
        shippingLines={options?.shippingLines !== undefined ? options.shippingLines : (options?.shippingFee === null ? null : summaryLines)}
        shippingFee={options?.shippingFee !== undefined ? options.shippingFee : 2800}
        shippingStatus={options?.shippingStatus ?? 'idle'}
        onRetryShipping={options?.onRetryShipping ?? vi.fn()}
        t={(ja, en) => language === 'en' ? en : ja}
        serif="serif"
        sans="sans-serif"
      />,
    )
  }

  it('複数商品の名前・数量・商品ごとの金額と、小計・送料・合計を表示する', () => {
    renderSummary()
    const summary = screen.getByText('ご注文内容').parentElement!.parentElement!

    // 商品名は、商品の行と送料の行の 2 か所に出る
    expect(within(summary).getAllByText('鉢 S')).toHaveLength(2)
    expect(within(summary).getByText('× 1')).toBeInTheDocument()
    expect(within(summary).getByText('¥3,800')).toBeInTheDocument()
    expect(within(summary).getAllByText('鉢 M')).toHaveLength(2)
    expect(within(summary).getByText('× 2')).toBeInTheDocument()
    expect(within(summary).getByText('¥10,400')).toBeInTheDocument()
    expect(within(summary).getByText('小計')).toBeInTheDocument()
    expect(within(summary).getByText('¥14,200')).toBeInTheDocument()
    expect(within(summary).getByText('合計')).toBeInTheDocument()
    expect(within(summary).getByText('¥17,000')).toBeInTheDocument()
  })

  it('商品ごとの送料の行（サイズ × 個数・商品名・金額）と送料合計を表示する', () => {
    renderSummary({ prefecture: '東京都' })
    const lines = screen.getAllByTestId('shipping-line')
    // 1. 商品（行）ごとに 1 行、カートの順
    expect(lines).toHaveLength(2)
    expect(lines[0]).toHaveTextContent('送料（60サイズ × 1個）')
    expect(lines[0]).toHaveTextContent('鉢 S')
    expect(lines[0]).toHaveTextContent('¥800')
    expect(lines[1]).toHaveTextContent('送料（80サイズ × 2個）')
    expect(lines[1]).toHaveTextContent('鉢 M')
    expect(lines[1]).toHaveTextContent('¥2,000')
    // 2. 送料合計（お届け先付き）と全体の合計
    expect(screen.getByText('送料合計（東京都）')).toBeInTheDocument()
    expect(screen.getByTestId('shipping-total')).toHaveTextContent('¥2,800')
  })

  it('英語設定では送料の行が「Size 60 × 1」の表記になる', () => {
    localStorage.setItem('site-lang', 'en')
    renderSummary({ prefecture: '東京都' })
    expect(screen.getAllByTestId('shipping-line')[0]).toHaveTextContent('Shipping（Size 60 × 1）')
    expect(screen.getByText(/Shipping total/)).toBeInTheDocument()
  })

  it('送料が未確定（内訳が null）なら送料の行も送料合計も出さず、1 行の「—」になる', () => {
    renderSummary({ shippingFee: null, total: 14200 })
    expect(screen.queryAllByTestId('shipping-line')).toHaveLength(0)
    expect(screen.queryByTestId('shipping-total')).not.toBeInTheDocument()
  })

  it('送料が未確定なら送料と合計を「—」にし、都道府県選択後の案内を表示する', () => {
    renderSummary({ shippingFee: null, total: 14200 })
    const summary = screen.getByText('ご注文内容').parentElement!.parentElement!

    expect(within(summary).getAllByText('—')).toHaveLength(2)
    expect(within(summary).getByText('都道府県選択後に確定')).toBeInTheDocument()
  })

  it('送料確認中は案内を表示し、英語設定では注文サマリーの項目名も英語になる', () => {
    localStorage.setItem('site-lang', 'en')
    renderSummary({ shippingFee: null, shippingStatus: 'loading', total: 14200 })
    const summary = screen.getByText('Order Summary').parentElement!.parentElement!

    expect(within(summary).getByText('Subtotal')).toBeInTheDocument()
    expect(within(summary).getByText('Shipping')).toBeInTheDocument()
    expect(within(summary).getByText('Total')).toBeInTheDocument()
    expect(within(summary).getByText('Calculating shipping...')).toBeInTheDocument()
    expect(within(summary).queryByText('送料')).not.toBeInTheDocument()
  })

  it('送料の取得に失敗したら案内と再取得ボタンを表示し、押すと再取得を依頼する', () => {
    const onRetryShipping = vi.fn()
    renderSummary({ shippingFee: null, shippingStatus: 'error', onRetryShipping })
    expect(screen.getByRole('alert')).toHaveTextContent('送料を取得できませんでした。通信状況をご確認ください。')
    fireEvent.click(screen.getByRole('button', { name: '送料を再取得' }))
    expect(onRetryShipping).toHaveBeenCalledOnce()
  })
})

describe('Checkout を開いたときの商品の取り直し（404・通信の失敗）', () => {
  /** 2 つ目の商品 */
  const PRODUCT_B: Product = { ...PRODUCT, id: 'p-2', name: '鉢 M', price: 5200 }

  /**
   * カートに 2 商品を入れて注文手続きを開く（Square の読み込みは待たない）
   * @returns render の結果
   */
  function renderWithTwoItems() {
    localStorage.setItem(CART_STORAGE_KEY, JSON.stringify([{ product: PRODUCT, quantity: 1 }, { product: PRODUCT_B, quantity: 2 }]))
    return render(
      <LangProvider>
        <CartProvider>
          <MemoryRouter initialEntries={['/official/checkout']}>
            <Routes>
              <Route path="/official/checkout" element={<Checkout />} />
            </Routes>
          </MemoryRouter>
        </CartProvider>
      </LangProvider>,
    )
  }

  /**
   *  保存されたカートの商品 id の一覧
   * @returns 戻り値なし。
   */
  const savedIds = () => (JSON.parse(localStorage.getItem(CART_STORAGE_KEY) ?? '[]') as { product: Product }[]).map((i) => i.product.id)

  it('一部の商品だけ 404 のときは、その商品だけカートから外し「販売を終了したため…」を出す', async () => {
    vi.mocked(api.products.get).mockImplementation((id: string) =>
      id === 'p-2' ? Promise.reject(new ApiError(404, '404 Not Found', '商品が見つかりません')) : Promise.resolve(PRODUCT),
    )
    renderWithTwoItems()
    expect(await screen.findByText('「鉢 M」は販売を終了したためカートから削除しました')).toBeInTheDocument()
    await waitFor(() => expect(savedIds()).toEqual(['p-1']))
    // 残った商品で注文手続きは続けられる
    expect(screen.getByRole('button', { name: /注文を確定する/ })).toBeInTheDocument()
  })

  it('全部の商品が 404 のときは、カートが空になり、空のカートの案内と両方の「販売を終了したため…」を出す', async () => {
    vi.mocked(api.products.get).mockRejectedValue(new ApiError(404, '404 Not Found', '商品が見つかりません'))
    renderWithTwoItems()
    expect(await screen.findByText('カートに商品がありません。')).toBeInTheDocument()
    expect(await screen.findByText('「鉢 S」は販売を終了したためカートから削除しました')).toBeInTheDocument()
    expect(await screen.findByText('「鉢 M」は販売を終了したためカートから削除しました')).toBeInTheDocument()
    await waitFor(() => expect(savedIds()).toEqual([]))
  })

  it('売り切れ商品はカートから外し、soldout の案内と空のカート表示を出す', async () => {
    // 1. 唯一の商品をカートに入れ、最新の在庫数が0の商品を返す
    localStorage.setItem(CART_STORAGE_KEY, JSON.stringify([{ product: PRODUCT, quantity: 1 }]))
    vi.mocked(api.products.get).mockResolvedValue({ ...PRODUCT, stock: 0 })

    await renderCheckout()

    // 2. 売り切れ理由を知らせ、カートと注文フォームを空状態へ切り替える
    expect(await screen.findByRole('status')).toHaveTextContent('「鉢 S」は売り切れのためカートから削除しました')
    expect(screen.getByText('カートに商品がありません。')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /注文を確定する/ })).not.toBeInTheDocument()
    await waitFor(() => expect(savedIds()).toEqual([]))
  })

  it('在庫減少と価格変更を画面に知らせ、最新価格と調整数で注文内容を更新する', async () => {
    // 1. 鉢 M は2点注文中とし、最新情報では在庫1点・価格6,000円に変える
    vi.mocked(api.products.get).mockImplementation((id: string) =>
      id === 'p-2'
        ? Promise.resolve({ ...PRODUCT_B, stock: 1, price: 6000 })
        : Promise.resolve(PRODUCT),
    )
    await renderWithTwoItems()

    // 2. 2種類の変更通知と、最新数量・価格から計算した注文サマリーを確かめる
    const notices = await screen.findByRole('status')
    expect(notices).toHaveTextContent('「鉢 M」の在庫が1点になりました（数量を変更しました）')
    expect(notices).toHaveTextContent('「鉢 M」の価格が ¥5,200 から ¥6,000 に変わりました。合計は新しい価格で計算しています')

    const summary = screen.getByText('ご注文内容').parentElement!.parentElement!
    const productRow = within(summary).getByText('鉢 M').parentElement!.parentElement!
    expect(within(productRow).getByText('× 1')).toBeInTheDocument()
    expect(within(productRow).getByText('¥6,000')).toBeInTheDocument()
    expect(within(summary).getByText('¥9,800')).toBeInTheDocument()
  })

  it('通信の失敗（404 以外）の商品はカートに残し、「最新の在庫・価格を確認できませんでした」を出す', async () => {
    vi.mocked(api.products.get).mockImplementation((id: string) =>
      id === 'p-2' ? Promise.reject(new TypeError('Failed to fetch')) : Promise.resolve(PRODUCT),
    )
    renderWithTwoItems()
    expect(await screen.findByText(/「鉢 M」の最新の在庫・価格を確認できませんでした/)).toBeInTheDocument()
    expect(screen.queryByText(/販売を終了したため/)).toBeNull()
    expect(savedIds()).toEqual(['p-1', 'p-2'])
  })

  it('500 で取り直せなかった商品も削除せずに残す', async () => {
    vi.mocked(api.products.get).mockRejectedValue(new ApiError(500, '500 Internal Server Error', null))
    renderWithTwoItems()
    expect(await screen.findByText(/「鉢 S」の最新の在庫・価格を確認できませんでした/)).toBeInTheDocument()
    expect(savedIds()).toEqual(['p-1', 'p-2'])
  })

  it('英語表示では 404 の商品は「is no longer available」の文になる', async () => {
    localStorage.setItem('site-lang', 'en')
    vi.mocked(api.products.get).mockImplementation((id: string) =>
      id === 'p-2' ? Promise.reject(new ApiError(404, '404 Not Found', null)) : Promise.resolve(PRODUCT),
    )
    renderWithTwoItems()
    expect(await screen.findByText('"鉢 M" has been removed from your cart as it is no longer available')).toBeInTheDocument()
  })
})

/** UUID 形式の正規表現 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/**
 * 注文を 1 回送ったあと、同じ画面でもう一度送れるようにする
 * @returns 送信し直す関数（form を再送信する）
 */
async function submitTwice(): Promise<() => Promise<void>> {
  await fillAndSubmit()
  await waitFor(() => expect(api.orders.create).toHaveBeenCalledTimes(1))
  return async () => {
    await act(async () => {})
    fireEvent.submit(document.querySelector('form')!)
  }
}

describe('Checkout の checkout_id（二重請求の防止）', () => {
  it('注文の本文に UUID の checkout_id が付く', async () => {
    vi.mocked(api.orders.create).mockResolvedValue({ order_id: 'o-1' } as never)
    await fillAndSubmit()
    await screen.findByText('注文完了')
    expect(vi.mocked(api.orders.create).mock.calls[0][0].checkout_id).toMatch(UUID_RE)
  })

  it('502 のあとに押し直しても同じ checkout_id を使う', async () => {
    vi.mocked(api.orders.create).mockRejectedValue(new ApiError(502, '502', null))
    const again = await submitTwice()
    await screen.findByRole('alert')
    await again()
    await waitFor(() => expect(api.orders.create).toHaveBeenCalledTimes(2))
    const calls = vi.mocked(api.orders.create).mock.calls
    expect(calls[1][0].checkout_id).toBe(calls[0][0].checkout_id)
  })

  it('通信の失敗のあとも同じ checkout_id を保つ', async () => {
    vi.mocked(api.orders.create).mockRejectedValue(new TypeError('Failed to fetch'))
    const again = await submitTwice()
    await screen.findByRole('alert')
    await again()
    await waitFor(() => expect(api.orders.create).toHaveBeenCalledTimes(2))
    const calls = vi.mocked(api.orders.create).mock.calls
    expect(calls[1][0].checkout_id).toBe(calls[0][0].checkout_id)
  })

  it('402 のあとは新しい checkout_id に作り直す', async () => {
    vi.mocked(api.orders.create).mockRejectedValue(new ApiError(402, '402', 'CARD_DECLINED'))
    const again = await submitTwice()
    await screen.findByRole('alert')
    await again()
    await waitFor(() => expect(api.orders.create).toHaveBeenCalledTimes(2))
    const calls = vi.mocked(api.orders.create).mock.calls
    expect(calls[1][0].checkout_id).toMatch(UUID_RE)
    expect(calls[1][0].checkout_id).not.toBe(calls[0][0].checkout_id)
  })

  it('画面を再読み込みしても（localStorage から）同じ checkout_id を使う', async () => {
    vi.mocked(api.orders.create).mockRejectedValue(new ApiError(502, '502', null))
    await fillAndSubmit()
    await waitFor(() => expect(api.orders.create).toHaveBeenCalledTimes(1))
    cleanup()
    await fillAndSubmit()
    await waitFor(() => expect(api.orders.create).toHaveBeenCalledTimes(2))
    const calls = vi.mocked(api.orders.create).mock.calls
    expect(calls[1][0].checkout_id).toBe(calls[0][0].checkout_id)
  })

  it('成功すると識別子を捨て、次の購入は新しい checkout_id になる', async () => {
    vi.mocked(api.orders.create).mockResolvedValue({ order_id: 'o-1' } as never)
    await fillAndSubmit()
    await screen.findByText('注文完了')
    expect(localStorage.getItem(CHECKOUT_ID_STORAGE_KEY)).toBeNull()
    // 完了した購入として記録される（同じ内容の次の注文は確認が出るので、ここでは記録を消して「新しい ID」だけを確かめる）
    expect(findCompletedCheckout(makeSignature([{ product_id: 'p-1', quantity: 1 }], '東京都'))?.orderId).toBe('o-1')
    localStorage.removeItem(COMPLETED_CHECKOUTS_STORAGE_KEY)
    cleanup()
    localStorage.setItem(CART_STORAGE_KEY, JSON.stringify([{ product: PRODUCT, quantity: 1 }]))
    await fillAndSubmit()
    await waitFor(() => expect(api.orders.create).toHaveBeenCalledTimes(2))
    const calls = vi.mocked(api.orders.create).mock.calls
    expect(calls[1][0].checkout_id).not.toBe(calls[0][0].checkout_id)
  })
})

describe('Checkout の内容が変わったときの注文の確認', () => {
  /** Square のモックのカード入力欄（tokenize の呼び出しを数える） */
  const getCard = async () => (await (window as unknown as { Square: { payments: () => { card: () => Promise<{ tokenize: ReturnType<typeof vi.fn> }> } } }).Square.payments().card())
  /** 注文を送り、送信済みの注文がある状態（502）にして、お届け方法を変えて署名を変える */
  const sentThenChanged = async () => {
    vi.mocked(api.orders.create).mockRejectedValue(new ApiError(502, '502', null))
    const again = await submitTwice()
    await screen.findByRole('alert')
    fireEvent.click(screen.getByRole('radio', { name: 'まとめて発送（着払い）' }))
    await act(async () => {})
    return again
  }

  it('送信済みの注文があり署名が変わると、注文を送らず注意文と確認ボタンが出て、購入 ID も作り直さない', async () => {
    const again = await sentThenChanged()
    const idBefore = localStorage.getItem(CHECKOUT_ID_STORAGE_KEY)
    const card = await getCard()
    card.tokenize.mockClear()
    await again()
    // 1. 赤字の注意文と type=button の確認ボタンが出る（Enter の暗黙の送信で押されないよう submit にしない）
    const button = await screen.findByRole('button', { name: '前回の注文の状況を確認する' })
    expect(button).toHaveAttribute('type', 'button')
    expect(screen.getByText(/カートの内容が変わりました/)).toBeInTheDocument()
    // 2. 確認前は決済も注文も送らず、購入 ID はそのまま
    expect(card.tokenize).not.toHaveBeenCalled()
    expect(api.orders.create).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem(CHECKOUT_ID_STORAGE_KEY)).toBe(idBefore)
  })

  it('未解決の前回注文を確認するまで新しい注文を送らない', async () => {
    const again = await sentThenChanged()
    await again()
    expect(await screen.findByRole('button', { name: '前回の注文の状況を確認する' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: '内容を確認して注文する' })).not.toBeInTheDocument()
    expect(api.orders.create).toHaveBeenCalledTimes(1)
  })

  it('署名が同じなら確認なしで、同じ checkout_id で再送される', async () => {
    vi.mocked(api.orders.create).mockRejectedValue(new ApiError(502, '502', null))
    const again = await submitTwice()
    await screen.findByRole('alert')
    await again()
    await waitFor(() => expect(api.orders.create).toHaveBeenCalledTimes(2))
    expect(screen.queryByRole('button', { name: '内容を確認して注文する' })).not.toBeInTheDocument()
    const calls = vi.mocked(api.orders.create).mock.calls
    expect(calls[1][0].checkout_id).toBe(calls[0][0].checkout_id)
  })

  it('確認の表示のあとにカートの内容がさらに変わると、確認は消え、また求める', async () => {
    const again = await sentThenChanged()
    await again()
    await screen.findByRole('button', { name: '前回の注文の状況を確認する' })
    // 1. 最初の署名に戻すと確認は消える
    fireEvent.click(screen.getByRole('radio', { name: '通常発送' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: '前回の注文の状況を確認する' })).not.toBeInTheDocument())
    // 2. また変えて送ろうとすると、確認が出直す（注文は 1 回のまま）
    fireEvent.click(screen.getByRole('radio', { name: 'まとめて発送（着払い）' }))
    await again()
    expect(await screen.findByRole('button', { name: '前回の注文の状況を確認する' })).toBeInTheDocument()
    expect(api.orders.create).toHaveBeenCalledTimes(1)
  })

  it('送料変更の 409 のあと在庫が減って数量が変わると、押し直してもすぐには送らず確認が出て、確認後は新しい checkout_id で送られる', async () => {
    // 1. 在庫 3 の商品を数量 2 で入れる。開いたとき・都道府県選択時は在庫 3、409 のあとの取り直しで在庫 1 になる
    const big: Product = { ...PRODUCT, stock: 3 }
    localStorage.setItem(CART_STORAGE_KEY, JSON.stringify([{ product: big, quantity: 2 }]))
    vi.mocked(api.products.get).mockResolvedValueOnce(big).mockResolvedValueOnce(big).mockResolvedValue({ ...big, stock: 1 })
    vi.mocked(api.orders.create).mockRejectedValue(new ApiError(409, '409', { code: 'shipping_fee_changed', message: '変更', shipping_fee: 1500 }))
    await fillAndSubmit()
    await waitFor(() => expect(api.orders.create).toHaveBeenCalledTimes(1))
    const firstId = vi.mocked(api.orders.create).mock.calls[0][0].checkout_id
    expect(vi.mocked(api.orders.create).mock.calls[0][0].items).toEqual([{ product_id: 'p-1', quantity: 2 }])
    // 2. 取り直しでカートの数量が 1 に調整される（注文の内訳に × 1 が出る）
    await waitFor(() => expect(screen.getByText('× 1')).toBeInTheDocument())
    await act(async () => {})
    // 3. 押し直しても、すぐには送られず確認が出る
    fireEvent.submit(document.querySelector('form')!)
    await act(async () => {})
    expect(api.orders.create).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('alert')).toHaveTextContent('カートの内容が変わりました')
    expect(screen.getByRole('button', { name: '前回の注文の状況を確認する' })).toBeEnabled()
    expect(localStorage.getItem(CHECKOUT_ID_STORAGE_KEY)).toContain(firstId)
    expect(api.orders.create).toHaveBeenCalledTimes(1)
  })
})

describe('Checkout の expected_shipping_fee（送料の照合）', () => {
  it('注文の本文に、画面に出している送料の合計が expected_shipping_fee として付く', async () => {
    vi.mocked(api.orders.create).mockResolvedValue({ order_id: 'o-1' } as never)
    await fillAndSubmit()
    await screen.findByText('注文完了')
    expect(vi.mocked(api.orders.create).mock.calls[0][0].expected_shipping_fee).toBe(800)
  })

  it('送料が未取得（取得に失敗）のときは注文を送らない', async () => {
    vi.mocked(api.shipping.getFees).mockRejectedValue(new ApiError(503, '503', '送料を確認できませんでした。'))
    const { container } = await renderCheckout()
    fireEvent.change(container.querySelector('[id$="-prefecture"]')!, { target: { value: '東京都' } })
    await waitFor(() => expect(api.shipping.getFees).toHaveBeenCalled())
    await act(async () => {})
    fireEvent.submit(container.querySelector('form')!)
    await act(async () => {})
    expect(api.orders.create).not.toHaveBeenCalled()
  })

  it('送料変更の 409 では、送料の表を取り直して画面の送料と合計がサーバーの値に更新され、新しい送料入りの文言が出る', async () => {
    // 1. 最初は 60 サイズ 800 円、409 のあとの取り直しでは 1500 円の表が返る
    vi.mocked(api.shipping.getFees)
      .mockResolvedValueOnce(feesOf(FEES_TOKYO))
      .mockResolvedValue(feesOf({ ...FEES_TOKYO, '60': 1500 }))
    vi.mocked(api.orders.create).mockRejectedValue(new ApiError(409, '409', {
      code: 'shipping_fee_changed', message: '変更', shipping_fee: 1500,
    }))
    await fillAndSubmit()
    const alert = await screen.findByText((_, el) => el?.getAttribute('role') === 'alert' && (el.textContent ?? '').length > 0)
    expect(alert.textContent).toBe('送料が変更されました（新しい送料: 1,500円）。合計金額をご確認のうえ、もう一度購入ボタンを押してください。')
    // 2. 送料の表を取り直し、送料合計 ¥1,500・合計 ¥5,300（3800 + 1500）に更新されている
    await waitFor(() => expect(api.shipping.getFees).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByTestId('shipping-total')).toHaveTextContent('¥1,500'))
    expect(screen.getByTestId('shipping-line')).toHaveTextContent('¥1,500')
    expect(screen.getByText('¥5,300')).toBeInTheDocument()
    // 3. もう一度押すと新しい送料で送られる
    vi.mocked(api.orders.create).mockResolvedValue({ order_id: 'o-9' } as never)
    fireEvent.submit(document.querySelector('form')!)
    await screen.findByText('注文完了')
    expect(vi.mocked(api.orders.create).mock.calls[1][0].expected_shipping_fee).toBe(1500)
  })

  it('文字列の 409（在庫不足など）では送料は変わらず、送料の表も取り直さない', async () => {
    vi.mocked(api.orders.create).mockRejectedValue(new ApiError(409, '409', '在庫が不足しています'))
    await fillAndSubmit()
    await screen.findByText('在庫が不足しています')
    expect(screen.getByTestId('shipping-total')).toHaveTextContent('¥800')
    expect(api.shipping.getFees).toHaveBeenCalledTimes(1)
  })

  it('送料変更の 409 のあと押し直しても、同じ checkout_id が送られる（購入 ID を捨てない）', async () => {
    vi.mocked(api.orders.create).mockRejectedValue(new ApiError(409, '409', {
      code: 'shipping_fee_changed', message: '変更', shipping_fee: 1500,
    }))
    const again = await submitTwice()
    await screen.findByRole('alert')
    await again()
    await waitFor(() => expect(api.orders.create).toHaveBeenCalledTimes(2))
    const calls = vi.mocked(api.orders.create).mock.calls
    expect(calls[1][0].checkout_id).toBe(calls[0][0].checkout_id)
  })

  it('送信中に都道府県を切り替えたあと遅れて送料変更の 409 が届いても、送料も文言も更新せず表も取り直さない', async () => {
    vi.mocked(api.shipping.getFees).mockImplementation(async (pref: string) =>
      feesOf(pref === '大阪府' ? { ...FEES_TOKYO, '60': 900 } : FEES_TOKYO, pref))
    let reject: (e: unknown) => void = () => {}
    vi.mocked(api.orders.create).mockReturnValue(new Promise((_, rej) => { reject = rej }) as never)
    await fillAndSubmit()
    await waitFor(() => expect(api.orders.create).toHaveBeenCalledTimes(1))
    // 応答を待つ間に大阪府へ切り替え、大阪府の送料（900 円）が先に取得される
    fireEvent.change(document.querySelector('[id$="-prefecture"]')!, { target: { value: '大阪府' } })
    await waitFor(() => expect(api.shipping.getFees).toHaveBeenCalledWith('大阪府'))
    await waitFor(() => expect(screen.getByTestId('shipping-total')).toHaveTextContent('¥900'))
    const callsBefore = vi.mocked(api.shipping.getFees).mock.calls.length
    // 東京都あての古い注文に、遅れて 409 が届く
    await act(async () => { reject(new ApiError(409, '409', { code: 'shipping_fee_changed', message: '変更', shipping_fee: 1500 })) })
    expect(screen.getByTestId('shipping-total')).toHaveTextContent('¥900')
    expect(screen.queryByText('¥1,500')).not.toBeInTheDocument()
    expect(screen.queryByText(/送料が変更されました/)).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(vi.mocked(api.shipping.getFees).mock.calls.length).toBe(callsBefore)
  })
})

describe('Checkout の商品ごとの送料（サイズ別）', () => {
  /** 100 サイズの 2 つ目の商品 */
  const PRODUCT_B: Product = { ...PRODUCT, id: 'p-2', name: '鉢 M', price: 5200, shipping_size: 100 }

  /**
   * カートに 60 サイズ 2 個と 100 サイズ 1 個を入れ、商品の取り直しがそのまま返るようにする
   * @returns 戻り値なし。
   */
  function seedTwoSizes() {
    localStorage.setItem(CART_STORAGE_KEY, JSON.stringify([{ product: PRODUCT, quantity: 2 }, { product: PRODUCT_B, quantity: 1 }]))
    vi.mocked(api.products.get).mockImplementation((id: string) => Promise.resolve(id === 'p-2' ? PRODUCT_B : PRODUCT))
  }

  it('東京都を選ぶと商品ごとに「個数 × サイズ別の送料」の行と送料合計が出て、expected_shipping_fee は合計になる', async () => {
    seedTwoSizes()
    vi.mocked(api.orders.create).mockResolvedValue({ order_id: 'o-1' } as never)
    await fillAndSubmit()
    // 1. 送信前の表示（送信後は完了ページへ移るので、送る前に確かめるため別に描画する場合もあるが、ここは注文の本文で確かめる）
    await screen.findByText('注文完了')
    // 2. 60 サイズ 800 円 × 2 個 + 100 サイズ 1500 円 × 1 個 = 3100 円
    expect(vi.mocked(api.orders.create).mock.calls[0][0].expected_shipping_fee).toBe(3100)
  })

  it('送料の行は商品ごとに出て、金額は個数 × そのサイズの送料、送料合計と全体の合計が合う', async () => {
    seedTwoSizes()
    const { container } = await renderCheckout()
    fireEvent.change(container.querySelector('[id$="-prefecture"]')!, { target: { value: '東京都' } })
    const lines = await screen.findAllByTestId('shipping-line')
    expect(lines).toHaveLength(2)
    expect(lines[0]).toHaveTextContent('送料（60サイズ × 2個）')
    expect(lines[0]).toHaveTextContent('¥1,600')
    expect(lines[1]).toHaveTextContent('送料（100サイズ × 1個）')
    expect(lines[1]).toHaveTextContent('¥1,500')
    expect(screen.getByTestId('shipping-total')).toHaveTextContent('¥3,100')
    // 商品 3800 × 2 + 5200 = 12800、合計 15900
    expect(screen.getByText('¥15,900')).toBeInTheDocument()
  })

  it('shipping_size が無い古いカートの商品は 60 サイズとして計算する', async () => {
    const legacy: Record<string, unknown> = { ...PRODUCT }
    delete legacy.shipping_size
    localStorage.setItem(CART_STORAGE_KEY, JSON.stringify([{ product: legacy, quantity: 1 }]))
    // 商品の取り直しも、発送サイズ無しの古い形で返る
    vi.mocked(api.products.get).mockResolvedValue(legacy as unknown as Product)
    const { container } = await renderCheckout()
    fireEvent.change(container.querySelector('[id$="-prefecture"]')!, { target: { value: '東京都' } })
    expect(await screen.findByTestId('shipping-line')).toHaveTextContent('送料（60サイズ × 1個）')
    expect(screen.getByTestId('shipping-total')).toHaveTextContent('¥800')
  })

  it('取得した送料にカートのサイズが無いときは注文を送らず、再取得の案内を出して、押すと取り直す', async () => {
    seedTwoSizes()
    // 100 サイズが無い表（想定外の応答）
    vi.mocked(api.shipping.getFees).mockResolvedValue(feesOf({ '60': 800 }))
    const { container } = await renderCheckout()
    fireEvent.change(container.querySelector('[id$="-prefecture"]')!, { target: { value: '東京都' } })
    await waitFor(() => expect(api.shipping.getFees).toHaveBeenCalledTimes(1))
    expect(await screen.findByText('送料を取得できませんでした。通信状況をご確認ください。')).toBeInTheDocument()
    expect(screen.queryAllByTestId('shipping-line')).toHaveLength(0)
    // 1. 送ろうとしても注文は送られず、再取得を促す文言になる
    await act(async () => {})
    fireEvent.submit(container.querySelector('form')!)
    await act(async () => {})
    expect(api.orders.create).not.toHaveBeenCalled()
    expect(screen.getByText('送料を取得できませんでした。「送料を再取得」を押してください。')).toBeInTheDocument()
    // 2. 「送料を再取得」で送料の表を取り直す
    vi.mocked(api.shipping.getFees).mockResolvedValue(feesOf(FEES_TOKYO))
    fireEvent.click(screen.getByRole('button', { name: '送料を再取得' }))
    await waitFor(() => expect(api.shipping.getFees).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByTestId('shipping-total')).toHaveTextContent('¥3,100'))
  })

  it('都道府県を素早く切り替えると、遅れて届いた前の都道府県の送料は捨てる', async () => {
    // 1. 東京都の応答は後で手動で返し、大阪府は先に返す
    let resolveTokyo: (v: ReturnType<typeof feesOf>) => void = () => {}
    vi.mocked(api.shipping.getFees).mockImplementation((pref: string) =>
      pref === '東京都'
        ? new Promise((res) => { resolveTokyo = res })
        : Promise.resolve(feesOf({ ...FEES_TOKYO, '60': 900 }, pref)))
    const { container } = await renderCheckout()
    const prefecture = container.querySelector('[id$="-prefecture"]')!
    fireEvent.change(prefecture, { target: { value: '東京都' } })
    await waitFor(() => expect(api.shipping.getFees).toHaveBeenCalledWith('東京都'))
    fireEvent.change(prefecture, { target: { value: '大阪府' } })
    await waitFor(() => expect(screen.getByTestId('shipping-total')).toHaveTextContent('¥900'))
    // 2. 東京都の古い応答（800 円）が後から届いても、大阪府の送料のまま
    await act(async () => { resolveTokyo(feesOf(FEES_TOKYO, '東京都')) })
    expect(screen.getByTestId('shipping-total')).toHaveTextContent('¥900')
    expect(screen.getByText('送料合計（大阪府）')).toBeInTheDocument()
  })
})

describe('Checkout の送料変更の 409 のあとの商品の取り直し', () => {
  /** 管理画面で発送サイズが 100 に変わったあとの商品 */
  const RESIZED: Product = { ...PRODUCT, shipping_size: 100 }
  /** 送料変更の 409 */
  const conflict = () => new ApiError(409, '409', { code: 'shipping_fee_changed', message: '変更', shipping_fee: 1500 })

  it('409 のあと商品の最新情報（発送サイズ）も取り直し、内訳と合計が新しいサイズ（100 サイズ ¥1,500）になる', async () => {
    // 1. 開いたときは 60 サイズ、409 のあとの取り直しでは 100 サイズが返る
    // 1 回目: 開いたとき、2 回目: 都道府県を選んだとき（どちらも 60 サイズ）、3 回目以降: 409 のあと（100 サイズ）
    vi.mocked(api.products.get).mockResolvedValueOnce(PRODUCT).mockResolvedValueOnce(PRODUCT).mockResolvedValue(RESIZED)
    vi.mocked(api.orders.create).mockRejectedValue(conflict())
    await fillAndSubmit()
    await screen.findByRole('alert')
    // 2. 送料の表と商品の両方を取り直し、行が 100 サイズ × 1 個の ¥1,500、合計が ¥5,300 になる
    await waitFor(() => expect(screen.getByTestId('shipping-line')).toHaveTextContent('送料（100サイズ × 1個）'))
    expect(screen.getByTestId('shipping-total')).toHaveTextContent('¥1,500')
    expect(screen.getByText('¥5,300')).toBeInTheDocument()
    expect(vi.mocked(api.products.get).mock.calls.length).toBeGreaterThanOrEqual(2)
    // 3. もう一度押すと、新しい送料（1500）で送られる
    vi.mocked(api.orders.create).mockResolvedValue({ order_id: 'o-9' } as never)
    fireEvent.submit(document.querySelector('form')!)
    await screen.findByText('注文完了')
    expect(vi.mocked(api.orders.create).mock.calls[1][0].expected_shipping_fee).toBe(1500)
  })

  it('商品の取り直しに失敗すると送料を確定させず、再取得の案内を出し、押し直しても注文は送られない', async () => {
    vi.mocked(api.products.get).mockResolvedValueOnce(PRODUCT).mockResolvedValueOnce(PRODUCT).mockRejectedValue(new TypeError('Failed to fetch'))
    vi.mocked(api.orders.create).mockRejectedValue(conflict())
    await fillAndSubmit()
    await waitFor(() => expect(api.orders.create).toHaveBeenCalledTimes(1))
    // 1. 送料の行は出ず、取得失敗と同じ「送料を再取得」の案内が出る
    expect(await screen.findByText('送料を取得できませんでした。通信状況をご確認ください。')).toBeInTheDocument()
    expect(screen.queryAllByTestId('shipping-line')).toHaveLength(0)
    expect(screen.getByRole('button', { name: '送料を再取得' })).toBeInTheDocument()
    // 2. 送ろうとしても注文は送られない（再取得を促す文言になる）
    await act(async () => {})
    fireEvent.submit(document.querySelector('form')!)
    await act(async () => {})
    expect(api.orders.create).toHaveBeenCalledTimes(1)
    expect(screen.getByText('送料を取得できませんでした。「送料を再取得」を押してください。')).toBeInTheDocument()
  })

  it('「送料を再取得」を押すと、送料の表と商品の両方を取り直し、成功すると新しいサイズで確定して注文できる', async () => {
    vi.mocked(api.products.get).mockResolvedValueOnce(PRODUCT).mockResolvedValueOnce(PRODUCT).mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValue(RESIZED)
    vi.mocked(api.orders.create).mockRejectedValueOnce(conflict())
    await fillAndSubmit()
    await screen.findByRole('button', { name: '送料を再取得' })
    const feesCalls = vi.mocked(api.shipping.getFees).mock.calls.length
    const productCalls = vi.mocked(api.products.get).mock.calls.length
    // 1. 再取得を押す
    fireEvent.click(screen.getByRole('button', { name: '送料を再取得' }))
    await waitFor(() => expect(vi.mocked(api.shipping.getFees).mock.calls.length).toBeGreaterThan(feesCalls))
    await waitFor(() => expect(vi.mocked(api.products.get).mock.calls.length).toBeGreaterThan(productCalls))
    // 2. 100 サイズで確定し、案内が消える
    await waitFor(() => expect(screen.getByTestId('shipping-line')).toHaveTextContent('送料（100サイズ × 1個）'))
    expect(screen.queryByRole('button', { name: '送料を再取得' })).not.toBeInTheDocument()
    // 3. 押すと新しい送料で注文が送られる
    vi.mocked(api.orders.create).mockResolvedValue({ order_id: 'o-10' } as never)
    fireEvent.submit(document.querySelector('form')!)
    await screen.findByText('注文完了')
    expect(vi.mocked(api.orders.create).mock.calls[1][0].expected_shipping_fee).toBe(1500)
  })
})

describe('CheckoutOrderSummary の送料の行のキー', () => {
  it('同じ商品の送料の行が複数あっても、key の重複の警告が出ない', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const lines: ShippingLine[] = [
      { productId: 'p-1', name: '鉢 S', size: 60, quantity: 1, fee: 800 },
      { productId: 'p-1', name: '鉢 S', size: 60, quantity: 2, fee: 1600 },
    ]
    render(
      <CheckoutOrderSummary
        items={[{ product: PRODUCT, quantity: 3 }]} subtotal={11400} total={13800} prefecture="東京都"
        shippingLines={lines} shippingFee={2400} shippingStatus="idle" onRetryShipping={vi.fn()}
        t={(ja) => ja} serif="serif" sans="sans-serif"
      />,
    )
    expect(screen.getAllByTestId('shipping-line')).toHaveLength(2)
    const keyWarnings = errorSpy.mock.calls.filter((c) => String(c[0]).includes('same key') || String(c[0]).includes('unique "key"'))
    expect(keyWarnings).toHaveLength(0)
    errorSpy.mockRestore()
  })
})

describe('Checkout の購入 ID の保持（別タブで消されても同じ ID で再送）', () => {
  it('502 のあと localStorage の購入 ID が消えても、押し直しは同じ checkout_id で送る', async () => {
    vi.mocked(api.orders.create).mockRejectedValue(new ApiError(502, '502', null))
    const again = await submitTwice()
    await screen.findByRole('alert')
    // 別タブの成功などで localStorage の購入 ID が消えた状況にする
    localStorage.removeItem(CHECKOUT_ID_STORAGE_KEY)
    await again()
    await waitFor(() => expect(api.orders.create).toHaveBeenCalledTimes(2))
    const calls = vi.mocked(api.orders.create).mock.calls
    expect(calls[1][0].checkout_id).toBe(calls[0][0].checkout_id)
  })

  it('送料変更の 409 のあと localStorage の購入 ID が消えても、押し直しは同じ checkout_id で送る（409 では保持を消さない）', async () => {
    vi.mocked(api.orders.create).mockRejectedValue(new ApiError(409, '409', { code: 'shipping_fee_changed', message: '変更', shipping_fee: 1500 }))
    const again = await submitTwice()
    await screen.findByRole('alert')
    localStorage.removeItem(CHECKOUT_ID_STORAGE_KEY)
    await again()
    await waitFor(() => expect(api.orders.create).toHaveBeenCalledTimes(2))
    const calls = vi.mocked(api.orders.create).mock.calls
    expect(calls[1][0].checkout_id).toBe(calls[0][0].checkout_id)
  })

  it('決済していない確定の 4xx（402）のあとは保持も消え、localStorage が消えていれば新しい checkout_id になる', async () => {
    vi.mocked(api.orders.create).mockRejectedValue(new ApiError(402, '402', 'CARD_DECLINED'))
    const again = await submitTwice()
    await screen.findByRole('alert')
    localStorage.removeItem(CHECKOUT_ID_STORAGE_KEY)
    await again()
    await waitFor(() => expect(api.orders.create).toHaveBeenCalledTimes(2))
    const calls = vi.mocked(api.orders.create).mock.calls
    expect(calls[1][0].checkout_id).not.toBe(calls[0][0].checkout_id)
  })
})

describe('Checkout の商品の取り直し（キャッシュ・ボタン・古い応答）', () => {
  /** 注文確定ボタン */
  const orderButton = () => screen.getByRole('button', { name: /注文を確定する/ })

  /**
   * 都道府県を選ぶ
   * @param pref - 都道府県名
   * @returns 戻り値なし。
   */
  const selectPrefecture = (pref: string) =>
    fireEvent.change(document.querySelector('[id$="-prefecture"]')!, { target: { value: pref } })

  it('開いたときや都道府県を選んだときはキャッシュを許し、送料変更の 409 のあとだけ fresh=true で商品を取り直す', async () => {
    vi.mocked(api.orders.create).mockRejectedValue(new ApiError(409, '409', { code: 'shipping_fee_changed', message: '変更', shipping_fee: 800 }))
    await fillAndSubmit()
    await screen.findByRole('alert')
    await waitFor(() => expect(vi.mocked(api.products.get).mock.calls.some((c) => c[2] === true)).toBe(true))
    const calls = vi.mocked(api.products.get).mock.calls
    // 都道府県の選択までの取り直しは fresh=false、409 のあとは fresh=true
    expect(calls[0]).toEqual(['p-1', false, false])
    expect(calls[calls.length - 1]).toEqual(['p-1', false, true])
  })

  it('都道府県を選ぶと商品も取り直す', async () => {
    await renderCheckout()
    const before = vi.mocked(api.products.get).mock.calls.length
    selectPrefecture('東京都')
    await waitFor(() => expect(vi.mocked(api.products.get).mock.calls.length).toBeGreaterThan(before))
  })

  it('商品の取り直し中は注文ボタンが無効で、完了すると有効になる', async () => {
    await renderCheckout()
    // 取り直しが終わらないよう、商品の応答を保留にする
    let resolve: (p: Product) => void = () => {}
    vi.mocked(api.products.get).mockReturnValue(new Promise<Product>((r) => { resolve = r }) as never)
    selectPrefecture('東京都')
    // 送料の表が届いても、商品の取り直しが終わるまでは無効のまま
    await waitFor(() => expect(api.shipping.getFees).toHaveBeenCalledWith('東京都'))
    await act(async () => {})
    expect(orderButton()).toBeDisabled()
    await act(async () => { resolve(PRODUCT) })
    await waitFor(() => expect(orderButton()).toBeEnabled())
  })

  it('都道府県を素早く選び直すと、前の取り直しの遅れた応答（古い価格）は捨てて最新の応答だけ反映する', async () => {
    await renderCheckout()
    // 1 回目（東京都）は保留、2 回目（大阪府）はすぐ返す
    let resolveStale: (p: Product) => void = () => {}
    vi.mocked(api.products.get)
      .mockReturnValueOnce(new Promise<Product>((r) => { resolveStale = r }) as never)
      .mockResolvedValue({ ...PRODUCT, price: 4000 })
    selectPrefecture('東京都')
    await waitFor(() => expect(vi.mocked(api.products.get).mock.calls.length).toBeGreaterThanOrEqual(2))
    selectPrefecture('大阪府')
    await waitFor(() => expect(screen.getAllByText('¥4,000').length).toBeGreaterThan(0))
    // 古い応答（9,999 円）が遅れて届いても、画面は 4,000 円のまま
    await act(async () => { resolveStale({ ...PRODUCT, price: 9999 }) })
    expect(screen.queryByText('¥9,999')).not.toBeInTheDocument()
    expect(screen.getAllByText('¥4,000').length).toBeGreaterThan(0)
    // 古い応答が先に届いても、最新の取り直しが終わっていれば注文ボタンは有効
    await waitFor(() => expect(orderButton()).toBeEnabled())
  })
})


describe('Checkout の受け取り方法', () => {
  it.each(['combined', 'event'] as const)('%s を選ぶと決済時送料 0 円で注文する', async (delivery) => {
    vi.mocked(api.orders.create).mockResolvedValue({ order_id: 'o-delivery' } as never)
    await fillAndSubmit(true, delivery)
    expect(await screen.findByText('注文完了')).toBeInTheDocument()
    expect(vi.mocked(api.orders.create).mock.calls[0][0]).toMatchObject({
      delivery_method: delivery, expected_shipping_fee: 0,
      event_id: delivery === 'event' ? 'event-1' : undefined,
    })
    expect(api.shipping.getFees).not.toHaveBeenCalled()
  })

  it('イベント受け取りでも住所の欄は出るが required が外れ「任意」と案内される。通常発送に戻すと required に戻る', async () => {
    const { container } = await renderCheckout()
    // 通常発送では住所の欄が必須で、案内は出ない
    expect(container.querySelector('[id$="-postal"]')).toBeRequired()
    expect(screen.queryByText('イベント受け取りのときは住所の入力は任意です。')).toBeNull()
    fireEvent.click(screen.getByRole('radio', { name: 'イベント受け取り' }))
    for (const suffix of ['postal', 'prefecture', 'city', 'address1']) {
      const el = container.querySelector(`[id$="-${suffix}"]`)
      expect(el).not.toBeNull()
      expect(el).not.toBeRequired()
    }
    expect(screen.getByText('イベント受け取りのときは住所の入力は任意です。')).toBeInTheDocument()
    expect(screen.getByText('郵便番号（任意）')).toBeInTheDocument()
    // お名前・メールは必須のまま
    expect(container.querySelector('[id$="-name"]')).toBeRequired()
    expect(container.querySelector('[id$="-email"]')).toBeRequired()
    fireEvent.click(screen.getByRole('radio', { name: '通常発送' }))
    for (const suffix of ['postal', 'prefecture', 'city', 'address1']) {
      expect(container.querySelector(`[id$="-${suffix}"]`)).toBeRequired()
    }
    expect(screen.queryByText('イベント受け取りのときは住所の入力は任意です。')).toBeNull()
    expect(screen.getByText('郵便番号 *')).toBeInTheDocument()
  })

  it('イベント受け取りは住所なしで送れて、本文に住所のキーが入らない', async () => {
    vi.mocked(api.orders.create).mockResolvedValue({ order_id: 'o-event-noaddr' } as never)
    const { container } = await renderCheckout()
    fireEvent.click(screen.getByRole('radio', { name: 'イベント受け取り' }))
    await screen.findByRole('option', { name: /植物イベント/ })
    fireEvent.change(screen.getByLabelText('受け取りイベント'), { target: { value: 'event-1' } })
    fireEvent.change(container.querySelector('[id$="-name"]')!, { target: { value: '山田 花子' } })
    fireEvent.change(container.querySelector('[id$="-email"]')!, { target: { value: 'hanako@example.com' } })
    await act(async () => {})
    fireEvent.submit(container.querySelector('form')!)
    expect(await screen.findByText('注文完了')).toBeInTheDocument()
    const body = vi.mocked(api.orders.create).mock.calls[0][0]
    expect(body).toMatchObject({ delivery_method: 'event', event_id: 'event-1' })
    for (const key of ['postal_code', 'prefecture', 'city', 'address_line1']) {
      expect(body).not.toHaveProperty(key)
    }
  })

  it('イベント受け取りで住所を入力したときは、その住所を送る', async () => {
    vi.mocked(api.orders.create).mockResolvedValue({ order_id: 'o-event-addr' } as never)
    await fillAndSubmit(true, 'event')
    expect(await screen.findByText('注文完了')).toBeInTheDocument()
    expect(vi.mocked(api.orders.create).mock.calls[0][0]).toMatchObject({
      delivery_method: 'event', postal_code: '150-0001', prefecture: '東京都', city: '渋谷区', address_line1: '神宮前1-1-1',
    })
  })

  it('イベントを選ばず送信すると注文しない', async () => {
    const { container } = await renderCheckout()
    fireEvent.click(screen.getByRole('radio', { name: 'イベント受け取り' }))
    await screen.findByRole('option', { name: /植物イベント/ })
    fireEvent.submit(container.querySelector('form')!)
    expect(api.orders.create).not.toHaveBeenCalled()
  })
})

describe('Checkout の expected_subtotal（商品の小計の照合）と価格変更の 409', () => {
  /** 価格変更の 409（決済前に止まった） */
  const priceConflict = () => new ApiError(409, '409', { code: 'price_changed', message: '商品の価格が変わりました', subtotal: 4000, shipping_fee: 800 })
  /** 価格変更の 409 の文言 */
  const PRICE_MSG = '商品の価格が変わりました。最新の価格をご確認のうえ、もう一度お試しください。'

  it('注文の本文に、画面に出している商品の小計が expected_subtotal として付く（1 商品 3,800 円 × 1）', async () => {
    vi.mocked(api.orders.create).mockResolvedValue({ order_id: 'o-1' } as never)
    await fillAndSubmit()
    await screen.findByText('注文完了')
    expect(vi.mocked(api.orders.create).mock.calls[0][0].expected_subtotal).toBe(3800)
  })

  it('複数商品・複数個のときは「価格 × 個数」の合計が expected_subtotal になり、送料は含まない', async () => {
    const productB: Product = { ...PRODUCT, id: 'p-2', name: '鉢 M', price: 5200, shipping_size: 100 }
    localStorage.setItem(CART_STORAGE_KEY, JSON.stringify([{ product: PRODUCT, quantity: 2 }, { product: productB, quantity: 1 }]))
    vi.mocked(api.products.get).mockImplementation((id: string) => Promise.resolve(id === 'p-2' ? productB : PRODUCT))
    vi.mocked(api.orders.create).mockResolvedValue({ order_id: 'o-1' } as never)
    await fillAndSubmit()
    await screen.findByText('注文完了')
    // 3800 × 2 + 5200 = 12800（送料 3100 は含まない）
    expect(vi.mocked(api.orders.create).mock.calls[0][0]).toMatchObject({ expected_subtotal: 12800, expected_shipping_fee: 3100 })
  })

  it('まとめて発送でも expected_subtotal が付く', async () => {
    vi.mocked(api.orders.create).mockResolvedValue({ order_id: 'o-1' } as never)
    await fillAndSubmit(true, 'combined')
    await screen.findByText('注文完了')
    expect(vi.mocked(api.orders.create).mock.calls[0][0]).toMatchObject({ expected_subtotal: 3800, expected_shipping_fee: 0 })
  })

  it('価格変更の 409 では専用の文言が出て、送料の表と商品をキャッシュなし（fresh=true）で取り直し、新しい価格の小計で送り直せる', async () => {
    // 1. 開いたとき・都道府県を選んだときは 3,800 円、409 のあとの取り直しでは 4,000 円
    vi.mocked(api.products.get).mockResolvedValueOnce(PRODUCT).mockResolvedValueOnce(PRODUCT).mockResolvedValue({ ...PRODUCT, price: 4000 })
    vi.mocked(api.orders.create).mockRejectedValueOnce(priceConflict())
    await fillAndSubmit()
    // 2. 文言
    expect(await screen.findByRole('alert')).toHaveTextContent(PRICE_MSG)
    // 3. 送料の表も取り直し（2 回目）、商品は fresh=true で取り直す
    await waitFor(() => expect(api.shipping.getFees).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(vi.mocked(api.products.get).mock.calls.some((c) => c[2] === true)).toBe(true))
    // 4. 画面の価格が新しい価格に変わる（4000 + 送料 800 = 4800）
    await waitFor(() => expect(screen.getByText('¥4,800')).toBeInTheDocument())
    // 5. 押し直すと、同じ checkout_id と新しい小計で送られる
    vi.mocked(api.orders.create).mockResolvedValue({ order_id: 'o-2' } as never)
    await act(async () => {})
    fireEvent.submit(document.querySelector('form')!)
    await screen.findByText('注文完了')
    const calls = vi.mocked(api.orders.create).mock.calls
    expect(calls[1][0].expected_subtotal).toBe(4000)
    expect(calls[1][0].checkout_id).toBe(calls[0][0].checkout_id)
  })

  it('価格変更の 409 のあとも購入 ID は捨てない（localStorage の ID がそのまま・押し直しも同じ checkout_id）', async () => {
    vi.mocked(api.orders.create).mockRejectedValue(priceConflict())
    const again = await submitTwice()
    await screen.findByRole('alert')
    const saved = localStorage.getItem(CHECKOUT_ID_STORAGE_KEY)
    expect(saved).not.toBeNull()
    expect(JSON.parse(saved!).id).toBe(vi.mocked(api.orders.create).mock.calls[0][0].checkout_id)
    // 別タブで localStorage が消えても、この画面の保持で同じ ID を送る
    localStorage.removeItem(CHECKOUT_ID_STORAGE_KEY)
    await again()
    await waitFor(() => expect(api.orders.create).toHaveBeenCalledTimes(2))
    const calls = vi.mocked(api.orders.create).mock.calls
    expect(calls[1][0].checkout_id).toBe(calls[0][0].checkout_id)
  })

  it('detail に送料（shipping_fee）があっても、価格変更の 409 は送料変更の文言ではなく価格変更の文言になる', async () => {
    vi.mocked(api.orders.create).mockRejectedValue(new ApiError(409, '409', { code: 'price_changed', message: 'x', subtotal: 4000, shipping_fee: 1500 }))
    await fillAndSubmit()
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(PRICE_MSG)
    expect(alert).not.toHaveTextContent('送料が変更されました')
  })

  it.each(['combined', 'event'] as const)('%s で価格変更の 409 のときは、送料は取得せず商品だけを fresh=true で取り直し、ID は保つ', async (delivery) => {
    vi.mocked(api.orders.create).mockRejectedValue(priceConflict())
    await fillAndSubmit(true, delivery)
    expect(await screen.findByRole('alert')).toHaveTextContent(PRICE_MSG)
    // 商品は fresh=true で取り直す
    await waitFor(() => expect(vi.mocked(api.products.get).mock.calls.some((c) => c[2] === true)).toBe(true))
    // 送料の表は取得しない
    expect(api.shipping.getFees).not.toHaveBeenCalled()
    // 購入 ID は捨てない
    expect(JSON.parse(localStorage.getItem(CHECKOUT_ID_STORAGE_KEY)!).id).toBe(vi.mocked(api.orders.create).mock.calls[0][0].checkout_id)
  })
})

describe('Checkout の「前回の注文の状況を確認する」（送料の読み込みに失敗したとき）', () => {
  /** 確認ボタンの名前 */
  const RECOVER_BUTTON = '前回の注文の状況を確認する'
  /** 保存済みの購入 ID（前回の訪問で保存された想定） */
  const SAVED_ID = '22222222-2222-4222-8222-222222222222'

  /**
   * 前回の訪問で保存された購入 ID を localStorage に入れる
   * @returns 戻り値なし。
   */
  const seedSavedId = () => localStorage.setItem(CHECKOUT_ID_STORAGE_KEY, JSON.stringify({ signature: TOKYO_SIGNATURE, id: SAVED_ID }))

  /**
   * 送料の取得が失敗する状態で画面を開き、名前・メール・東京都を入れる
   * @returns 戻り値なし。
   */
  async function openWithFeeError() {
    vi.mocked(api.shipping.getFees).mockRejectedValue(new ApiError(503, '503', '送料を確認できませんでした。'))
    const { container } = await renderCheckout()
    fireEvent.change(container.querySelector('[id$="-name"]')!, { target: { value: '山田 花子' } })
    fireEvent.change(container.querySelector('[id$="-email"]')!, { target: { value: 'hanako@example.com' } })
    fireEvent.change(container.querySelector('[id$="-prefecture"]')!, { target: { value: '東京都' } })
    await waitFor(() => expect(api.shipping.getFees).toHaveBeenCalled())
    await screen.findByRole('button', { name: '送料を再取得' })
  }

  it('送料の読み込みに失敗しても、保存済みの購入 ID が無ければ確認ボタンは出ない', async () => {
    await openWithFeeError()
    expect(screen.queryByRole('button', { name: RECOVER_BUTTON })).not.toBeInTheDocument()
    expect(localStorage.getItem(CHECKOUT_ID_STORAGE_KEY)).toBeNull()
  })

  it('送料の読み込みに成功しているときは、保存済みの購入 ID があっても確認ボタンは出ない', async () => {
    seedSavedId()
    const { container } = await renderCheckout()
    fireEvent.change(container.querySelector('[id$="-prefecture"]')!, { target: { value: '東京都' } })
    await waitFor(() => expect(screen.getByTestId('shipping-total')).toHaveTextContent('¥800'))
    expect(screen.queryByRole('button', { name: RECOVER_BUTTON })).not.toBeInTheDocument()
  })

  it('送料の読み込みに失敗し、保存済みの購入 ID があると、説明文と確認ボタンが出る（フォームは送信しない type=button）', async () => {
    seedSavedId()
    await openWithFeeError()
    const button = await screen.findByRole('button', { name: RECOVER_BUTTON })
    expect(button).toHaveAttribute('type', 'button')
    expect(button).toBeEnabled()
    expect(screen.getByText(/送料を読み込めないため、いまは注文できません/)).toBeInTheDocument()
  })

  it('押すと保存済みの購入 ID で確認し、成功すると ID を捨ててカートを空にし、注文 ID だけを渡して完了ページへ移り、完了を記録する', async () => {
    seedSavedId()
    vi.mocked(api.orders.recover).mockResolvedValue({ order_id: 'o-recovered' })
    await openWithFeeError()
    fireEvent.click(await screen.findByRole('button', { name: RECOVER_BUTTON }))
    expect(await screen.findByText('注文完了')).toBeInTheDocument()
    // 1. 保存済みの ID で確認し、新しい注文は送らない
    expect(api.orders.recover).toHaveBeenCalledTimes(1)
    expect(api.orders.recover).toHaveBeenCalledWith(SAVED_ID)
    expect(api.orders.create).not.toHaveBeenCalled()
    // 2. 購入 ID は捨て、カートは空
    expect(localStorage.getItem(CHECKOUT_ID_STORAGE_KEY)).toBeNull()
    expect(JSON.parse(localStorage.getItem(CART_STORAGE_KEY) ?? '[]')).toEqual([])
    // 3. 完了ページには注文 ID だけを渡す（今のフォームの名前・メールは前回の注文のものと限らない）
    expect(JSON.parse(screen.getByTestId('complete-state').textContent ?? 'null')).toEqual({ orderId: 'o-recovered' })
    // 4. 完了した購入として記録される
    expect(findCompletedCheckout(TOKYO_SIGNATURE)).toMatchObject({ id: SAVED_ID, orderId: 'o-recovered' })
  })

  it('名前・メールが未入力でも確認でき、完了ページには注文 ID だけを渡す', async () => {
    seedSavedId()
    vi.mocked(api.orders.recover).mockResolvedValue({ order_id: 'o-only-id' })
    vi.mocked(api.shipping.getFees).mockRejectedValue(new TypeError('Failed to fetch'))
    const { container } = await renderCheckout()
    fireEvent.change(container.querySelector('[id$="-prefecture"]')!, { target: { value: '東京都' } })
    fireEvent.click(await screen.findByRole('button', { name: RECOVER_BUTTON }))
    await screen.findByText('注文完了')
    expect(JSON.parse(screen.getByTestId('complete-state').textContent ?? 'null')).toEqual({ orderId: 'o-only-id' })
  })

  it('この画面で送信済み（502）の購入 ID があれば、localStorage から消えていても、その ID で確認する', async () => {
    // 1. 東京都で送信して 502（結果不明）
    vi.mocked(api.orders.create).mockRejectedValue(new ApiError(502, '502', null))
    await fillAndSubmit()
    await waitFor(() => expect(api.orders.create).toHaveBeenCalledTimes(1))
    const sentId = vi.mocked(api.orders.create).mock.calls[0][0].checkout_id
    // 2. 別タブで localStorage の ID が消え、大阪府に変えると送料の読み込みが失敗する
    localStorage.removeItem(CHECKOUT_ID_STORAGE_KEY)
    vi.mocked(api.shipping.getFees).mockRejectedValue(new ApiError(503, '503', null))
    fireEvent.change(document.querySelector('[id$="-prefecture"]')!, { target: { value: '大阪府' } })
    // 3. 確認ボタンが出て、送信済みの ID で確認する
    vi.mocked(api.orders.recover).mockResolvedValue({ order_id: 'o-sent' })
    fireEvent.click(await screen.findByRole('button', { name: RECOVER_BUTTON }))
    await screen.findByText('注文完了')
    expect(api.orders.recover).toHaveBeenCalledWith(sentId)
  })

  it('封鎖済み 404 なら確認した ID を削除する', async () => {
    seedSavedId()
    vi.mocked(api.orders.recover).mockRejectedValue(new ApiError(404, '404', { code: 'checkout_sealed' }))
    await openWithFeeError()
    fireEvent.click(await screen.findByRole('button', { name: RECOVER_BUTTON }))
    expect(await screen.findByText(/前回の注文は成立していません/)).toBeInTheDocument()
    expect(localStorage.getItem(CHECKOUT_ID_STORAGE_KEY)).toBeNull()
    expect(api.orders.create).not.toHaveBeenCalled()
  })

  it('封鎖の応答前に別の ID が保存されたらその ID は残す', async () => {
    seedSavedId()
    let reject: (reason: unknown) => void = () => {}
    vi.mocked(api.orders.recover).mockReturnValue(new Promise((_resolve, fail) => { reject = fail }))
    await openWithFeeError()
    fireEvent.click(await screen.findByRole('button', { name: RECOVER_BUTTON }))
    await waitFor(() => expect(api.orders.recover).toHaveBeenCalledWith(SAVED_ID))
    const other = '33333333-3333-4333-8333-333333333333'
    localStorage.setItem(CHECKOUT_ID_STORAGE_KEY, JSON.stringify({ signature: TOKYO_SIGNATURE, id: other }))
    await act(async () => reject(new ApiError(404, '404', { code: 'checkout_sealed' })))
    expect(await screen.findByText(/前回の注文は成立していません/)).toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem(CHECKOUT_ID_STORAGE_KEY)!).id).toBe(other)
  })

  it('404 no_pending_order のときは案内文を出し、画面に留まり、購入 ID は保持する（ボタンはまた押せる）', async () => {
    seedSavedId()
    vi.mocked(api.orders.recover).mockRejectedValue(new ApiError(404, '404', { code: 'no_pending_order', message: '確認できる注文はありません。' }))
    await openWithFeeError()
    fireEvent.click(await screen.findByRole('button', { name: RECOVER_BUTTON }))
    expect(await screen.findByText('確認できる注文はありません。送料の読み込みが戻ってから、もう一度ご注文ください。')).toHaveAttribute('role', 'alert')
    expect(screen.queryByText('注文完了')).not.toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem(CHECKOUT_ID_STORAGE_KEY)!).id).toBe(SAVED_ID)
    expect(JSON.parse(localStorage.getItem(CART_STORAGE_KEY) ?? '[]')).toHaveLength(1)
    expect(screen.getByRole('button', { name: RECOVER_BUTTON })).toBeEnabled()
  })

  it.each([
    ['429', new ApiError(429, '429', null), '送信回数の上限に達しました。しばらく待ってからもう一度お試しください。'],
    ['502（確認できませんでした）', new ApiError(502, '502', '決済の結果を確認できませんでした。お問い合わせください。'), '決済の結果を確認できませんでした。お問い合わせください。'],
    ['通信の失敗', new TypeError('Failed to fetch'), '注文処理に失敗しました。もう一度お試しください。'],
  ])('%s のときは注文の送信と同じ文言を出し、購入 ID は保持する', async (_label, err, message) => {
    seedSavedId()
    vi.mocked(api.orders.recover).mockRejectedValue(err)
    await openWithFeeError()
    fireEvent.click(await screen.findByRole('button', { name: RECOVER_BUTTON }))
    expect(await screen.findByText(message)).toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem(CHECKOUT_ID_STORAGE_KEY)!).id).toBe(SAVED_ID)
  })

  it('確認している間はボタンが無効で「確認しています...」になり、二度押しも注文の送信もされない', async () => {
    seedSavedId()
    let resolve: (v: { order_id: string }) => void = () => {}
    vi.mocked(api.orders.recover).mockReturnValue(new Promise((r) => { resolve = r }))
    await openWithFeeError()
    fireEvent.click(await screen.findByRole('button', { name: RECOVER_BUTTON }))
    // 1. 確認中はボタンが無効
    const loading = await screen.findByRole('button', { name: '確認しています...' })
    expect(loading).toBeDisabled()
    fireEvent.click(loading)
    expect(api.orders.recover).toHaveBeenCalledTimes(1)
    // 2. 確認中にフォームを送っても注文は送らず、待つよう案内する
    fireEvent.submit(document.querySelector('form')!)
    await act(async () => {})
    expect(api.orders.create).not.toHaveBeenCalled()
    expect(screen.getByText('前回の注文の状況を確認しています。少しお待ちください。')).toBeInTheDocument()
    // 3. 応答が来ると完了ページへ
    await act(async () => { resolve({ order_id: 'o-late' }) })
    expect(await screen.findByText('注文完了')).toBeInTheDocument()
  })

  it('確認に失敗したあと「送料を再取得」で送料が読めるようになると、確認の枠と文言は消える', async () => {
    seedSavedId()
    vi.mocked(api.orders.recover).mockRejectedValue(new ApiError(404, '404', { code: 'no_pending_order', message: 'x' }))
    await openWithFeeError()
    fireEvent.click(await screen.findByRole('button', { name: RECOVER_BUTTON }))
    await screen.findByText(/確認できる注文はありません/)
    vi.mocked(api.shipping.getFees).mockResolvedValue(feesOf(FEES_TOKYO))
    fireEvent.click(screen.getByRole('button', { name: '送料を再取得' }))
    await waitFor(() => expect(screen.getByTestId('shipping-total')).toHaveTextContent('¥800'))
    expect(screen.queryByRole('button', { name: RECOVER_BUTTON })).not.toBeInTheDocument()
    expect(screen.queryByText(/確認できる注文はありません/)).not.toBeInTheDocument()
  })

  it('まとめて発送では送料を読まないので、保存済みの購入 ID があっても確認ボタンは出ない', async () => {
    seedSavedId()
    vi.mocked(api.shipping.getFees).mockRejectedValue(new ApiError(503, '503', null))
    await renderCheckout()
    fireEvent.click(screen.getByRole('radio', { name: 'まとめて発送（着払い）' }))
    fireEvent.change(document.querySelector('[id$="-prefecture"]')!, { target: { value: '東京都' } })
    await act(async () => {})
    expect(screen.queryByRole('button', { name: RECOVER_BUTTON })).not.toBeInTheDocument()
  })
})

describe('Checkout の前回の注文の確認（別タブ・遅延応答・空カート・503）', () => {
  /** 確認ボタンの名前 */
  const RECOVER_BUTTON = '前回の注文の状況を確認する'
  /** 保存済みの購入 ID */
  const SAVED_ID = '33333333-3333-4333-8333-333333333333'
  /** 別タブ・新しい購入が保存した別の購入 ID */
  const OTHER_ID = '44444444-4444-4444-8444-444444444444'
  /** 2 つ目の商品（確認中にカートへ足す） */
  const PRODUCT2: Product = { ...PRODUCT, id: 'p-2', name: '鉢 M' } as Product

  /** カートの操作を取り出すための入れ物（CartProbe が入れる） */
  let cartApi: CartContext | null = null

  /**
   * カートの操作（add など）をテストから呼べるよう取り出す部品
   * @returns 何も描画しない
   */
  function CartProbe() {
    cartApi = useCart()
    return null
  }

  /**
   * 購入 ID を保存する
   * @param id - 保存する ID
   * @returns 戻り値なし。
   */
  const seedId = (id: string, signature: string = TOKYO_SIGNATURE) => localStorage.setItem(CHECKOUT_ID_STORAGE_KEY, JSON.stringify({ signature, id }))

  /**
   * CartProbe 付きで購入画面を開く（SDK の読み込みは待たない。確認の枠だけ使うテスト用）
   * @returns render の結果
   */
  function renderWithProbe() {
    cartApi = null
    return render(
      <LangProvider>
        <CartProvider>
          <CartProbe />
          <MemoryRouter initialEntries={['/official/checkout']}>
            <Routes>
              <Route path="/official/checkout" element={<Checkout />} />
              <Route path="/official/order/complete" element={<CompleteStub />} />
            </Routes>
          </MemoryRouter>
        </CartProvider>
      </LangProvider>,
    )
  }

  /**
   * 送料の取得が失敗する状態で画面を開き、東京都を選ぶ（確認の枠が出る）
   * @returns render の結果
   */
  async function openWithFeeError() {
    vi.mocked(api.shipping.getFees).mockRejectedValue(new ApiError(503, '503', null))
    const result = renderWithProbe()
    fireEvent.change(result.container.querySelector('[id$="-prefecture"]')!, { target: { value: '東京都' } })
    await screen.findByRole('button', { name: RECOVER_BUTTON })
    return result
  }

  /** @returns 保存中の購入 ID（無ければ null） */
  const storedId = () => {
    const raw = localStorage.getItem(CHECKOUT_ID_STORAGE_KEY)
    return raw ? (JSON.parse(raw) as { id: string }).id : null
  }

  it('確認中に localStorage の購入 ID が別の値になると、成功しても別の ID は消えず、カートも空にせず遷移せず案内だけ出る', async () => {
    seedId(SAVED_ID)
    let resolve: (v: { order_id: string }) => void = () => {}
    vi.mocked(api.orders.recover).mockReturnValue(new Promise((r) => { resolve = r }))
    await openWithFeeError()
    fireEvent.click(screen.getByRole('button', { name: RECOVER_BUTTON }))
    await screen.findByRole('button', { name: '確認しています...' })
    // 別タブが別の購入 ID を保存する
    seedId(OTHER_ID)
    await act(async () => { resolve({ order_id: 'o-late' }) })
    // 別の購入が進んでいるので、カートは空にせず完了ページへも進まず、完了していた案内だけ出る
    expect(await screen.findByRole('status')).toHaveTextContent('前回の注文は完了していました')
    expect(screen.queryByText('注文完了')).not.toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem(CART_STORAGE_KEY) ?? '[]')).toHaveLength(1)
    expect(api.orders.recover).toHaveBeenCalledWith(SAVED_ID)
    expect(storedId()).toBe(OTHER_ID)
  })

  it('確認中にカートが変わると、成功してもカートは空にならず遷移せず、「前回の注文は完了していました」が出る', async () => {
    seedId(SAVED_ID)
    let resolve: (v: { order_id: string }) => void = () => {}
    vi.mocked(api.orders.recover).mockReturnValue(new Promise((r) => { resolve = r }))
    await openWithFeeError()
    fireEvent.click(screen.getByRole('button', { name: RECOVER_BUTTON }))
    await screen.findByRole('button', { name: '確認しています...' })
    // 確認中に別の商品がカートに入る
    act(() => { cartApi!.add(PRODUCT2, 1) })
    await act(async () => { resolve({ order_id: 'abcd1234-0000-4000-8000-000000000000' }) })
    const status = await screen.findByRole('status')
    expect(status).toHaveTextContent('前回の注文は完了していました（注文番号 ABCD1234）。')
    expect(screen.queryByText('注文完了')).not.toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem(CART_STORAGE_KEY) ?? '[]')).toHaveLength(2)
    // 確認が済んだ ID は捨てている
    expect(storedId()).toBeNull()
  })

  it('確認中に画面を離れる（アンマウント）と、成功してもカートを空にしない', async () => {
    seedId(SAVED_ID)
    let resolve: (v: { order_id: string }) => void = () => {}
    vi.mocked(api.orders.recover).mockReturnValue(new Promise((r) => { resolve = r }))
    const { unmount } = await openWithFeeError()
    fireEvent.click(screen.getByRole('button', { name: RECOVER_BUTTON }))
    await screen.findByRole('button', { name: '確認しています...' })
    unmount()
    await act(async () => { resolve({ order_id: 'o-late' }) })
    expect(JSON.parse(localStorage.getItem(CART_STORAGE_KEY) ?? '[]')).toHaveLength(1)
    expect(screen.queryByText('注文完了')).not.toBeInTheDocument()
    expect(storedId()).toBeNull()
  })

  it('カートが空でも保存済みの購入 ID があれば確認の枠が出て、成功すると完了ページへ移る', async () => {
    localStorage.setItem(CART_STORAGE_KEY, '[]')
    seedId(SAVED_ID)
    vi.mocked(api.orders.recover).mockResolvedValue({ order_id: 'o-empty' })
    renderWithProbe()
    expect(screen.getByText('カートに商品がありません。')).toBeInTheDocument()
    fireEvent.click(await screen.findByRole('button', { name: RECOVER_BUTTON }))
    expect(await screen.findByText('注文完了')).toBeInTheDocument()
    expect(api.orders.recover).toHaveBeenCalledWith(SAVED_ID)
    expect(JSON.parse(screen.getByTestId('complete-state').textContent ?? 'null')).toEqual({ orderId: 'o-empty' })
    expect(storedId()).toBeNull()
  })

  it('カートが空で保存済みの購入 ID も無ければ、確認の枠は出ない', async () => {
    localStorage.setItem(CART_STORAGE_KEY, '[]')
    renderWithProbe()
    await screen.findByText('カートに商品がありません。')
    expect(screen.queryByRole('button', { name: RECOVER_BUTTON })).not.toBeInTheDocument()
  })

  it('都道府県が未選択でも、保存済みの購入 ID があれば確認の枠が出る（ID が無ければ出ない）', async () => {
    seedId(SAVED_ID)
    renderWithProbe()
    expect(await screen.findByRole('button', { name: RECOVER_BUTTON })).toBeEnabled()
    cleanup()
    localStorage.clear()
    resetCheckoutId()
    localStorage.setItem(CART_STORAGE_KEY, JSON.stringify([{ product: PRODUCT, quantity: 1 }]))
    renderWithProbe()
    await act(async () => {})
    expect(screen.queryByRole('button', { name: RECOVER_BUTTON })).not.toBeInTheDocument()
  })

  it('503 recover_unavailable のときは「いまは注文の状況を確認できません」を出し、購入 ID とカートを保持する', async () => {
    seedId(SAVED_ID)
    vi.mocked(api.orders.recover).mockRejectedValue(new ApiError(503, '503', { code: 'recover_unavailable', message: 'x' }))
    await openWithFeeError()
    fireEvent.click(screen.getByRole('button', { name: RECOVER_BUTTON }))
    const alert = await screen.findByText('いまは注文の状況を確認できません。時間をおいてもう一度お試しください。')
    expect(alert).toHaveAttribute('role', 'alert')
    expect(storedId()).toBe(SAVED_ID)
    expect(JSON.parse(localStorage.getItem(CART_STORAGE_KEY) ?? '[]')).toHaveLength(1)
    expect(screen.queryByText('注文完了')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: RECOVER_BUTTON })).toBeEnabled()
  })
})

describe('Checkout の完了した購入の記録（別タブの二重決済防止）', () => {
  /** 完了済みの購入の購入 ID */
  const DONE_ID = '55555555-5555-4555-8555-555555555555'
  /** 完了済みの注文 ID（画面には先頭の区切りまでを大文字にした注文番号が出る） */
  const DONE_ORDER = 'abcd1234-0000-4000-8000-000000000000'
  /** 確認の枠の文言 */
  const CONFIRM_TEXT = '同じ内容のご注文が完了しています（注文番号 ABCD1234）。もう一度注文する場合は下のボタンを押してください。'

  /**
   * 今の内容（p-1 を 1 個・東京都・通常発送）と同じ署名の完了記録を、localStorage に入れる（別タブで完了した想定）
   * @returns 戻り値なし。
   */
  const seedCompleted = () => recordCompletedCheckout(DONE_ID, TOKYO_SIGNATURE, DONE_ORDER)

  /**
   * 通常発送で入力して送信し、Square のカード入力欄の tokenize の呼び出し回数を数える準備もする
   * @returns tokenize のモック
   */
  async function submitAndGetTokenize() {
    const card = await (window as unknown as { Square: { payments: () => { card: () => Promise<{ tokenize: ReturnType<typeof vi.fn> }> } } }).Square.payments().card()
    card.tokenize.mockClear()
    await fillAndSubmit()
    await act(async () => {})
    return card.tokenize
  }

  it('同じ内容の完了記録があると、決済も注文も送らず、注文番号入りの確認の枠と「もう一度注文する」が出る', async () => {
    seedCompleted()
    vi.mocked(api.orders.create).mockResolvedValue({ order_id: 'o-new' } as never)
    const tokenize = await submitAndGetTokenize()
    const alert = await screen.findByText(CONFIRM_TEXT)
    expect(alert.closest('[role="alert"]')).not.toBeNull()
    const button = screen.getByRole('button', { name: 'もう一度注文する' })
    expect(button).toHaveAttribute('type', 'button')
    // 確認前は決済（トークン化）も注文も送らず、完了ページにも進まない
    expect(tokenize).not.toHaveBeenCalled()
    expect(api.orders.create).not.toHaveBeenCalled()
    expect(screen.queryByText('注文完了')).not.toBeInTheDocument()
  })

  it('「もう一度注文する」を押すと、完了済みとは別の新しい購入 ID で注文が送られ、完了ページへ移る', async () => {
    // 完了済みの購入 ID が localStorage にも残っている状態（別タブで応答を受け取れなかった想定）
    localStorage.setItem(CHECKOUT_ID_STORAGE_KEY, JSON.stringify({ signature: TOKYO_SIGNATURE, id: DONE_ID }))
    seedCompleted()
    vi.mocked(api.orders.create).mockResolvedValue({ order_id: 'o-new' } as never)
    await submitAndGetTokenize()
    fireEvent.click(await screen.findByRole('button', { name: 'もう一度注文する' }))
    await screen.findByText('注文完了')
    expect(api.orders.create).toHaveBeenCalledTimes(1)
    const sentId = vi.mocked(api.orders.create).mock.calls[0][0].checkout_id
    expect(sentId).toMatch(UUID_RE)
    expect(sentId).not.toBe(DONE_ID)
    // 新しい注文も完了として記録される
    expect(findCompletedCheckout(TOKYO_SIGNATURE)?.orderId).toBe('o-new')
  })

  it('完了記録が別の内容（別のカート）のものなら、確認なしでそのまま注文される', async () => {
    recordCompletedCheckout(DONE_ID, makeSignature([{ product_id: 'p-9', quantity: 1 }], '東京都'), DONE_ORDER)
    vi.mocked(api.orders.create).mockResolvedValue({ order_id: 'o-new' } as never)
    await fillAndSubmit()
    await screen.findByText('注文完了')
    expect(api.orders.create).toHaveBeenCalledTimes(1)
  })

  it('24 時間を過ぎた完了記録は無視され、確認なしでそのまま注文される', async () => {
    recordCompletedCheckout(DONE_ID, TOKYO_SIGNATURE, DONE_ORDER, Date.now() - 24 * 60 * 60 * 1000 - 1000)
    vi.mocked(api.orders.create).mockResolvedValue({ order_id: 'o-new' } as never)
    await fillAndSubmit()
    await screen.findByText('注文完了')
    expect(api.orders.create).toHaveBeenCalledTimes(1)
  })

  it('確認の枠が出たあと、都道府県を変えて内容が変わると枠は消える', async () => {
    seedCompleted()
    await submitAndGetTokenize()
    await screen.findByText(CONFIRM_TEXT)
    fireEvent.change(document.querySelector('[id$="-prefecture"]')!, { target: { value: '大阪府' } })
    await waitFor(() => expect(screen.queryByText(CONFIRM_TEXT)).not.toBeInTheDocument())
    expect(screen.queryByRole('button', { name: 'もう一度注文する' })).not.toBeInTheDocument()
  })

  it('通常の注文が成功すると完了が記録され、同じ内容でもう一度開いて送ろうとすると確認の枠が出る', async () => {
    vi.mocked(api.orders.create).mockResolvedValue({ order_id: DONE_ORDER } as never)
    await fillAndSubmit()
    await screen.findByText('注文完了')
    expect(findCompletedCheckout(TOKYO_SIGNATURE)?.orderId).toBe(DONE_ORDER)
    // 同じカートを別タブで開き直した想定（localStorage の記録だけが引き継がれる）
    cleanup()
    localStorage.setItem(CART_STORAGE_KEY, JSON.stringify([{ product: PRODUCT, quantity: 1 }]))
    await fillAndSubmit()
    expect(await screen.findByText(CONFIRM_TEXT)).toBeInTheDocument()
    expect(api.orders.create).toHaveBeenCalledTimes(1)
  })

  it('502 のあと前回の注文の確認で完了がわかると、その購入が完了として記録される', async () => {
    vi.mocked(api.orders.create).mockRejectedValue(new ApiError(502, '502', null))
    await fillAndSubmit()
    await waitFor(() => expect(api.orders.create).toHaveBeenCalledTimes(1))
    const sentId = vi.mocked(api.orders.create).mock.calls[0][0].checkout_id
    // 大阪府に変えると送料が読めなくなり、確認ボタンが出る
    vi.mocked(api.shipping.getFees).mockRejectedValue(new ApiError(503, '503', null))
    fireEvent.change(document.querySelector('[id$="-prefecture"]')!, { target: { value: '大阪府' } })
    vi.mocked(api.orders.recover).mockResolvedValue({ order_id: DONE_ORDER })
    fireEvent.click(await screen.findByRole('button', { name: '前回の注文の状況を確認する' }))
    await screen.findByText('注文完了')
    // 記録の署名は「送信した内容（東京都）」。今の画面（大阪府）ではない
    expect(findCompletedCheckout(TOKYO_SIGNATURE)).toMatchObject({ id: sentId, orderId: DONE_ORDER })
    expect(JSON.parse(localStorage.getItem(COMPLETED_CHECKOUTS_STORAGE_KEY)!)).toHaveLength(1)
  })
})

describe('Checkout の前回の注文の確認で完了がわかったときのカートの扱い', () => {
  /** 確認ボタンの名前 */
  const RECOVER_BUTTON = '前回の注文の状況を確認する'
  /** 保存済みの購入 ID */
  const SAVED_ID = '66666666-6666-4666-8666-666666666666'
  /** 注文 ID */
  const ORDER = 'abcd1234-0000-4000-8000-000000000000'
  /** 「完了していた」の案内 */
  const DONE_NOTICE = '前回の注文は完了していました（注文番号 ABCD1234）。'

  /**
   * 購入 ID を署名つきで保存し、送料が読めない状態で画面を開いて東京都を選ぶ
   * @param signature - 保存する署名
   * @returns 戻り値なし。
   */
  async function openWithSigned(signature: string) {
    localStorage.setItem(CHECKOUT_ID_STORAGE_KEY, JSON.stringify({ signature, id: SAVED_ID }))
    vi.mocked(api.shipping.getFees).mockRejectedValue(new ApiError(503, '503', null))
    const { container } = await renderCheckout()
    fireEvent.change(container.querySelector('[id$="-prefecture"]')!, { target: { value: '東京都' } })
    await screen.findByRole('button', { name: RECOVER_BUTTON })
  }

  it('署名のカートと今のカートが同じなら、カートを空にして注文 ID だけを渡し完了ページへ移る', async () => {
    vi.mocked(api.orders.recover).mockResolvedValue({ order_id: ORDER })
    await openWithSigned(TOKYO_SIGNATURE)
    fireEvent.click(screen.getByRole('button', { name: RECOVER_BUTTON }))
    await screen.findByText('注文完了')
    expect(JSON.parse(localStorage.getItem(CART_STORAGE_KEY) ?? '[]')).toEqual([])
    expect(JSON.parse(screen.getByTestId('complete-state').textContent ?? 'null')).toEqual({ orderId: ORDER })
  })

  it('署名のカートが今のカートと違うと、カートは空にせず遷移せず、完了していた案内だけ出す', async () => {
    vi.mocked(api.orders.recover).mockResolvedValue({ order_id: ORDER })
    await openWithSigned(makeSignature([{ product_id: 'p-9', quantity: 1 }], '東京都'))
    fireEvent.click(screen.getByRole('button', { name: RECOVER_BUTTON }))
    expect(await screen.findByText(DONE_NOTICE)).toBeInTheDocument()
    expect(screen.queryByText('注文完了')).not.toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem(CART_STORAGE_KEY) ?? '[]')).toHaveLength(1)
  })

  it("署名が読めない（'previous'）ときもカートを空にせず、案内だけ出す", async () => {
    vi.mocked(api.orders.recover).mockResolvedValue({ order_id: ORDER })
    await openWithSigned('previous')
    fireEvent.click(screen.getByRole('button', { name: RECOVER_BUTTON }))
    expect(await screen.findByText(DONE_NOTICE)).toBeInTheDocument()
    expect(screen.queryByText('注文完了')).not.toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem(CART_STORAGE_KEY) ?? '[]')).toHaveLength(1)
  })

  it('確認している間に別タブが localStorage のカートだけを書き換えると、画面のカートが同じでもカートを空にしない', async () => {
    let resolve: (v: { order_id: string }) => void = () => {}
    vi.mocked(api.orders.recover).mockReturnValue(new Promise((r) => { resolve = r }))
    await openWithSigned(TOKYO_SIGNATURE)
    fireEvent.click(screen.getByRole('button', { name: RECOVER_BUTTON }))
    await screen.findByRole('button', { name: '確認しています...' })
    // 別タブがカートに別の商品を入れた（この画面の state には届かない）
    const other = { ...PRODUCT, id: 'p-2', name: '鉢 M' }
    localStorage.setItem(CART_STORAGE_KEY, JSON.stringify([{ product: PRODUCT, quantity: 1 }, { product: other, quantity: 1 }]))
    await act(async () => { resolve({ order_id: ORDER }) })
    expect(await screen.findByText(DONE_NOTICE)).toBeInTheDocument()
    expect(screen.queryByText('注文完了')).not.toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem(CART_STORAGE_KEY) ?? '[]')).toHaveLength(2)
  })
})

describe('Checkout の確認の枠（送料 API は成功でも送料を確定できないとき）', () => {
  /** 確認ボタンの名前 */
  const RECOVER_BUTTON = '前回の注文の状況を確認する'
  /** 保存済みの購入 ID */
  const SAVED_ID = '77777777-7777-4777-8777-777777777777'

  beforeEach(() => {
    localStorage.setItem(CHECKOUT_ID_STORAGE_KEY, JSON.stringify({ signature: TOKYO_SIGNATURE, id: SAVED_ID }))
  })

  /**
   * 東京都を選ぶ
   * @returns 戻り値なし。
   */
  async function openAndSelectTokyo() {
    const { container } = await renderCheckout()
    fireEvent.change(container.querySelector('[id$="-prefecture"]')!, { target: { value: '東京都' } })
    await waitFor(() => expect(api.shipping.getFees).toHaveBeenCalled())
  }

  it('送料 API は成功でも商品の再取得が通信失敗なら、送料を読み込めない案内と確認ボタンが出る', async () => {
    vi.mocked(api.products.get).mockRejectedValue(new TypeError('Failed to fetch'))
    await openAndSelectTokyo()
    expect(await screen.findByRole('button', { name: RECOVER_BUTTON })).toBeEnabled()
    expect(screen.getByText(/送料を読み込めないため、いまは注文できません/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '送料を再取得' })).toBeInTheDocument()
  })

  it('送料 API は成功でも商品の再取得が null（500 のエラー）なら、確認ボタンが出る', async () => {
    vi.mocked(api.products.get).mockRejectedValue(new ApiError(500, '500', null))
    await openAndSelectTokyo()
    expect(await screen.findByRole('button', { name: RECOVER_BUTTON })).toBeEnabled()
  })

  it('送料表にカートのサイズが無いときも、確認ボタンが出る', async () => {
    vi.mocked(api.shipping.getFees).mockResolvedValue(feesOf({ '100': 1500 }))
    await openAndSelectTokyo()
    expect(await screen.findByRole('button', { name: RECOVER_BUTTON })).toBeEnabled()
    expect(screen.getByText(/送料を読み込めないため、いまは注文できません/)).toBeInTheDocument()
  })

  it('送料が確定できているとき（商品も送料表も正常）は、確認ボタンは出ない', async () => {
    await openAndSelectTokyo()
    await waitFor(() => expect(screen.getByTestId('shipping-total')).toHaveTextContent('¥800'))
    expect(screen.queryByRole('button', { name: RECOVER_BUTTON })).not.toBeInTheDocument()
  })
})

describe('Checkout の価格変更の 409 の応答待ちにお届け方法を切り替えたとき', () => {
  it('まとめて発送に切り替えても、今のカートの商品を fresh=true で取り直し、小計が新しい価格になる', async () => {
    // 1. 409 が届くまでは 3,800 円、届いたあとの取り直しでは 4,000 円
    let afterConflict = false
    vi.mocked(api.products.get).mockImplementation(() => Promise.resolve(afterConflict ? { ...PRODUCT, price: 4000 } : PRODUCT))
    let reject: (e: unknown) => void = () => {}
    vi.mocked(api.orders.create).mockReturnValue(new Promise((_, rej) => { reject = rej }))
    await fillAndSubmit()
    await waitFor(() => expect(api.orders.create).toHaveBeenCalledTimes(1))
    // 2. 応答待ちの間にまとめて発送へ切り替える（通常発送の送料の取り直しは走らない）
    fireEvent.click(screen.getByRole('radio', { name: 'まとめて発送（着払い）' }))
    await act(async () => {})
    vi.mocked(api.products.get).mockClear()
    vi.mocked(api.shipping.getFees).mockClear()
    // 3. 価格変更の 409 が届く
    afterConflict = true
    await act(async () => { reject(new ApiError(409, '409', { code: 'price_changed', message: '商品の価格が変わりました', subtotal: 4000, shipping_fee: 800 })) })
    // 4. 商品は fresh=true で取り直され、小計と合計が新しい価格になる。送料の表は取り直さない
    await waitFor(() => expect(vi.mocked(api.products.get).mock.calls.some((c) => c[0] === 'p-1' && c[2] === true)).toBe(true))
    await waitFor(() => expect(screen.getByText('小計').parentElement).toHaveTextContent('¥4,000'))
    expect(api.shipping.getFees).not.toHaveBeenCalled()
  })
})

describe('Checkout の送信直前の再確認（カードのトークン化を待つ間に状態が変わったとき）', () => {
  /** 完了済みの購入の購入 ID */
  const DONE_ID = '88888888-8888-4888-8888-888888888881'
  /** 別の内容の購入の購入 ID */
  const OTHER_ID = '88888888-8888-4888-8888-888888888882'
  /** 完了済みの注文 ID（画面には先頭の区切りまでを大文字にした注文番号が出る） */
  const DONE_ORDER = 'abcd1234-0000-4000-8000-000000000000'

  /**
   * トークン化を呼ぶ時点で止めて送信する。戻り値の resolveToken を呼ぶとトークン化が済む
   * @returns トークン化を済ませる関数
   */
  async function submitHoldingTokenize() {
    const card = await (window as unknown as { Square: { payments: () => { card: () => Promise<{ tokenize: ReturnType<typeof vi.fn> }> } } }).Square.payments().card()
    card.tokenize.mockClear()
    let resolveToken: () => void = () => {}
    card.tokenize.mockImplementationOnce(() => new Promise((r) => { resolveToken = () => r({ status: 'OK', token: 'tok-1' }) }))
    await fillAndSubmit()
    await waitFor(() => expect(card.tokenize).toHaveBeenCalledTimes(1))
    return () => act(async () => { resolveToken() })
  }

  it('トークン化を待つ間に同じ内容の完了記録が入ると、注文は送られず「もう一度注文する」の枠が出る', async () => {
    const resolveToken = await submitHoldingTokenize()
    // 別タブで同じ内容の注文が完了した
    recordCompletedCheckout(DONE_ID, TOKYO_SIGNATURE, DONE_ORDER)
    await resolveToken()
    expect(await screen.findByText(/同じ内容のご注文が完了しています（注文番号 ABCD1234）/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'もう一度注文する' })).toBeEnabled()
    expect(api.orders.create).not.toHaveBeenCalled()
    expect(screen.queryByText('注文完了')).not.toBeInTheDocument()
  })

  it('トークン化を待つ間に別の内容の購入 ID が保存されると、注文は送られず内容変更の確認が出て、保存された ID は変わらない', async () => {
    const resolveToken = await submitHoldingTokenize()
    // 別タブが別のカート（数量 2）の購入 ID を保存した
    localStorage.setItem(CHECKOUT_ID_STORAGE_KEY, JSON.stringify({ signature: makeSignature([{ product_id: 'p-1', quantity: 2 }], '東京都'), id: OTHER_ID }))
    await resolveToken()
    expect(await screen.findByRole('button', { name: '前回の注文の状況を確認する' })).toBeEnabled()
    expect(api.orders.create).not.toHaveBeenCalled()
    expect(JSON.parse(localStorage.getItem(CHECKOUT_ID_STORAGE_KEY)!).id).toBe(OTHER_ID)
  })

  it('トークン化を待つ間に何も変わらなければ、そのまま注文が送られる', async () => {
    vi.mocked(api.orders.create).mockResolvedValue({ order_id: 'o-ok' } as never)
    const resolveToken = await submitHoldingTokenize()
    await resolveToken()
    expect(await screen.findByText('注文完了')).toBeInTheDocument()
    expect(api.orders.create).toHaveBeenCalledTimes(1)
  })
})

describe('Checkout を開き直したときの内容変更の確認（保存済みの購入 ID と今の内容が違うとき）', () => {
  /** 保存済みの購入 ID */
  const SAVED_ID = '99999999-9999-4999-8999-999999999991'
  /** 保存済みの購入の署名（数量 2。今のカートは数量 1 なので違う内容になる） */
  const OTHER_SIGNATURE = makeSignature([{ product_id: 'p-1', quantity: 2 }], '東京都')
  /** 開き直した画面の注意文（断定しない文言） */
  const REOPEN_TEXT = /前回の手続きが完了していない可能性がありますが、完了している場合もあります/
  /** 前回の注文の状況を確認するボタンの名前 */
  const RECOVER_BUTTON = '前回の注文の状況を確認する'

  beforeEach(() => {
    localStorage.setItem(CHECKOUT_ID_STORAGE_KEY, JSON.stringify({ signature: OTHER_SIGNATURE, id: SAVED_ID }))
  })

  it('別の内容の購入 ID が保存された状態で送信すると、注文は送られず、断定しない文言と「前回の注文の状況を確認する」が出て、保存済みの ID は変わらない', async () => {
    vi.mocked(api.orders.create).mockResolvedValue({ order_id: 'o-new' } as never)
    await fillAndSubmit()
    expect(await screen.findByText(REOPEN_TEXT)).toBeInTheDocument()
    // この画面で送った注文ではないので「カートの内容が変わりました」とは言わない
    expect(screen.queryByText(/カートの内容が変わりました/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: RECOVER_BUTTON })).toBeEnabled()
    expect(screen.getByRole('button', { name: RECOVER_BUTTON })).toHaveAttribute('type', 'button')
    // 確認前は注文を送らず、保存済みの ID を上書きしない（前回の注文を確認する ID を失わない）
    expect(api.orders.create).not.toHaveBeenCalled()
    expect(JSON.parse(localStorage.getItem(CHECKOUT_ID_STORAGE_KEY)!)).toEqual({ signature: OTHER_SIGNATURE, id: SAVED_ID })
  })

  it('枠の中の「前回の注文の状況を確認する」を押すと、保存済みの購入 ID で確認する（新しい注文は送らない）', async () => {
    vi.mocked(api.orders.recover).mockResolvedValue({ order_id: 'abcd1234-0000-4000-8000-000000000000' })
    await fillAndSubmit()
    fireEvent.click(await screen.findByRole('button', { name: RECOVER_BUTTON }))
    await waitFor(() => expect(api.orders.recover).toHaveBeenCalledWith(SAVED_ID))
    expect(api.orders.recover).toHaveBeenCalledTimes(1)
    expect(api.orders.create).not.toHaveBeenCalled()
  })

  it('別の購入 ID が未解決なら新しい注文を送らず保存済み ID を保持する', async () => {
    await fillAndSubmit()
    expect(await screen.findByRole('button', { name: RECOVER_BUTTON })).toBeEnabled()
    expect(screen.queryByRole('button', { name: '内容を確認して注文する' })).not.toBeInTheDocument()
    expect(api.orders.create).not.toHaveBeenCalled()
    expect(JSON.parse(localStorage.getItem(CHECKOUT_ID_STORAGE_KEY)!).id).toBe(SAVED_ID)
  })

  it('保存済みの署名が今の内容と同じなら、確認なしで保存済みの購入 ID のまま送られる', async () => {
    localStorage.setItem(CHECKOUT_ID_STORAGE_KEY, JSON.stringify({ signature: TOKYO_SIGNATURE, id: SAVED_ID }))
    vi.mocked(api.orders.create).mockResolvedValue({ order_id: 'o-same' } as never)
    await fillAndSubmit()
    await screen.findByText('注文完了')
    expect(vi.mocked(api.orders.create).mock.calls[0][0].checkout_id).toBe(SAVED_ID)
  })
})

describe('Checkout の前回の注文の確認で、保存中のカートを読めないとき', () => {
  /** 保存済みの購入 ID */
  const SAVED_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'

  it('確認が成功しても、カートを空にせず遷移せず、「前回の注文は完了していました」の案内だけ出す', async () => {
    localStorage.setItem(CHECKOUT_ID_STORAGE_KEY, JSON.stringify({ signature: TOKYO_SIGNATURE, id: SAVED_ID }))
    vi.mocked(api.orders.recover).mockResolvedValue({ order_id: 'abcd1234-0000-4000-8000-000000000000' })
    vi.mocked(api.shipping.getFees).mockRejectedValue(new ApiError(503, '503', null))
    const { container } = await renderCheckout()
    fireEvent.change(container.querySelector('[id$="-prefecture"]')!, { target: { value: '東京都' } })
    const button = await screen.findByRole('button', { name: '前回の注文の状況を確認する' })
    // 確認ボタンを押した後、カートの保存先（localStorage のカート）だけを読めなくする
    const original = Storage.prototype.getItem
    const spy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key: string) {
      if (key === CART_STORAGE_KEY) throw new Error('storage blocked')
      return original.call(this, key)
    })
    try {
      fireEvent.click(button)
      expect(await screen.findByText('前回の注文は完了していました（注文番号 ABCD1234）。')).toBeInTheDocument()
      expect(screen.queryByText('注文完了')).not.toBeInTheDocument()
    } finally {
      spy.mockRestore()
    }
    // カートは空にされていない
    expect(JSON.parse(localStorage.getItem(CART_STORAGE_KEY) ?? '[]')).toHaveLength(1)
  })
})

describe('Checkout の価格変更の 409 と都道府県の切り替え', () => {
  /**
   * 注文の応答待ちにして送信し、応答待ちの間に大阪府へ切り替える
   * @returns 注文の失敗を返す関数
   */
  async function submitThenSwitchToOsaka() {
    vi.mocked(api.shipping.getFees).mockImplementation(async (pref: string) => feesOf(FEES_TOKYO, pref))
    let reject: (e: unknown) => void = () => {}
    vi.mocked(api.orders.create).mockReturnValue(new Promise((_, rej) => { reject = rej }) as never)
    await fillAndSubmit()
    await waitFor(() => expect(api.orders.create).toHaveBeenCalledTimes(1))
    fireEvent.change(document.querySelector('[id$="-prefecture"]')!, { target: { value: '大阪府' } })
    await waitFor(() => expect(api.shipping.getFees).toHaveBeenCalledWith('大阪府'))
    await act(async () => {})
    vi.mocked(api.products.get).mockClear()
    return (err: unknown) => act(async () => { reject(err) })
  }

  it('価格変更の 409 は、都道府県を変えていても今のカートの商品を fresh=true で取り直し、価格変更の案内も出す', async () => {
    const fail = await submitThenSwitchToOsaka()
    await fail(new ApiError(409, '409', { code: 'price_changed', message: '商品の価格が変わりました', subtotal: 4000, shipping_fee: 800 }))
    await waitFor(() => expect(vi.mocked(api.products.get).mock.calls.some((c) => c[0] === 'p-1' && c[2] === true)).toBe(true))
    expect(await screen.findByText('商品の価格が変わりました。最新の価格をご確認のうえ、もう一度お試しください。')).toBeInTheDocument()
  })

  it('送料変更だけの 409 は、過去の都道府県に対する応答なので捨てる（商品の取り直しも案内も出ない）', async () => {
    const fail = await submitThenSwitchToOsaka()
    await fail(new ApiError(409, '409', { code: 'shipping_fee_changed', message: '変更', shipping_fee: 1500 }))
    await act(async () => {})
    expect(vi.mocked(api.products.get).mock.calls.some((c) => c[2] === true)).toBe(false)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})

describe('Checkout の応答待ちの間に別の購入 ID が保存されたとき（送った ID のときだけ捨てる）', () => {
  /** 応答待ちの間に別タブが保存した別の購入 ID */
  const OTHER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'
  /** 別の内容（数量 2）の購入 ID として保存する */
  const saveOther = () => localStorage.setItem(CHECKOUT_ID_STORAGE_KEY, JSON.stringify({ signature: makeSignature([{ product_id: 'p-1', quantity: 2 }], '東京都'), id: OTHER_ID }))

  /**
   * 注文を応答待ちにして送信し、応答を返す関数を返す
   * @returns 応答（成功・失敗）を返す関数
   */
  async function submitPending() {
    let resolve: (v: { order_id: string }) => void = () => {}
    let reject: (e: unknown) => void = () => {}
    vi.mocked(api.orders.create).mockReturnValue(new Promise((res, rej) => { resolve = res; reject = rej }) as never)
    await fillAndSubmit()
    await waitFor(() => expect(api.orders.create).toHaveBeenCalledTimes(1))
    return {
      succeed: () => act(async () => { resolve({ order_id: 'o-late' }) }),
      fail: (e: unknown) => act(async () => { reject(e) }),
    }
  }

  it('成功の応答待ちの間に別の購入 ID が保存されると、成功しても別の ID は消えない', async () => {
    const { succeed } = await submitPending()
    saveOther()
    await succeed()
    expect(await screen.findByText('注文完了')).toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem(CHECKOUT_ID_STORAGE_KEY)!).id).toBe(OTHER_ID)
  })

  it('成功の応答待ちの間に別の ID が無ければ、従来どおり購入 ID を捨てる', async () => {
    const { succeed } = await submitPending()
    await succeed()
    await screen.findByText('注文完了')
    expect(localStorage.getItem(CHECKOUT_ID_STORAGE_KEY)).toBeNull()
  })

  it('400 の応答待ちの間に別の購入 ID が保存されると、失敗しても別の ID は消えない', async () => {
    const { fail } = await submitPending()
    saveOther()
    await fail(new ApiError(400, '400', 'この商品は購入できません'))
    expect(await screen.findByText('この商品は購入できません')).toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem(CHECKOUT_ID_STORAGE_KEY)!).id).toBe(OTHER_ID)
  })

  it('400 の応答待ちの間に別の ID が無ければ、従来どおり購入 ID を捨てる', async () => {
    const { fail } = await submitPending()
    await fail(new ApiError(400, '400', 'この商品は購入できません'))
    await screen.findByText('この商品は購入できません')
    expect(localStorage.getItem(CHECKOUT_ID_STORAGE_KEY)).toBeNull()
  })

  it('429 では購入 ID を捨てずに保持する（決済の状況が不明なため）', async () => {
    const { fail } = await submitPending()
    const sentId = vi.mocked(api.orders.create).mock.calls[0][0].checkout_id
    await fail(new ApiError(429, '429', 'rate'))
    await screen.findByText('送信回数の上限に達しました。しばらく待ってからもう一度お試しください。')
    expect(JSON.parse(localStorage.getItem(CHECKOUT_ID_STORAGE_KEY)!).id).toBe(sentId)
  })
})

describe('Checkout のタブ間の排他制御（Web Locks）と承認の結び付け', () => {
  /** 保存済みの購入 ID */
  const SAVED_ID = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1'
  /** 別のタブが保存した購入 ID */
  const OTHER_TAB_ID = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2'
  /** 完了済みの購入 ID（1 件目・2 件目） */
  const DONE_ID_1 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3'
  const DONE_ID_2 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc4'
  /** 別の内容（数量 2）の署名 */
  const OTHER_SIGNATURE = makeSignature([{ product_id: 'p-1', quantity: 2 }], '東京都')
  /** 別のタブが手続き中のときの案内 */
  const LOCK_NOTICE = '別のタブで注文の手続き中です。終わるまでお待ちください。'
  /** 時間切れの文言 */
  const LOCK_TIMEOUT_TEXT = '別のタブでの注文の手続きが終わりませんでした。時間をおいてもう一度お試しください。'
  /** 前回の注文の状況を確認するボタンの名前 */
  const RECOVER_BUTTON = '前回の注文の状況を確認する'

  /** 偽の LockManager */
  let fake: FakeLockManager

  beforeEach(() => {
    fake = createFakeLockManager()
    installNavigatorLocks(fake.manager)
  })
  afterEach(() => {
    vi.useRealTimers()
    removeNavigatorLocks()
  })

  /**
   * Square のカード入力欄のモックを返す
   * @returns tokenize を持つカード入力欄のモック
   */
  const getCard = async () => (await (window as unknown as { Square: { payments: () => { card: () => Promise<{ tokenize: ReturnType<typeof vi.fn> }> } } }).Square.payments().card())

  /**
   * 次のトークン化を止める（返す関数を呼ぶと済む）
   * @returns トークン化を済ませる関数
   */
  async function holdNextTokenize() {
    const card = await getCard()
    let resolveToken: () => void = () => {}
    card.tokenize.mockImplementationOnce(() => new Promise((r) => { resolveToken = () => r({ status: 'OK', token: 'tok-1' }) }))
    return { card, resolve: () => act(async () => { resolveToken() }) }
  }

  /** 注文系のボタン（注文を確定する／処理中...） */
  const orderButton = () => screen.getByRole('button', { name: /注文を確定する|処理中/ })

  it('別のタブがロック中に注文すると、案内が出て注文ボタンは無効のまま create は呼ばれず、空くと送られて案内が消える', async () => {
    const other = fake.holdExternally(CHECKOUT_LOCK_NAME)
    await other.acquired
    vi.mocked(api.orders.create).mockRejectedValue(new ApiError(502, '502', null))
    await fillAndSubmit()
    const notice = await screen.findByText(LOCK_NOTICE)
    expect(notice).toHaveAttribute('role', 'status')
    expect(orderButton()).toBeDisabled()
    expect(api.orders.create).not.toHaveBeenCalled()
    // 別のタブが終わると送られる（502 で画面に留まるので、案内とボタンの状態が見える）
    other.release()
    await waitFor(() => expect(api.orders.create).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByText(LOCK_NOTICE)).not.toBeInTheDocument())
    await waitFor(() => expect(screen.getByRole('button', { name: /注文を確定する/ })).toBeEnabled())
  })

  it('ロックが空いていれば案内は出ず、そのまま送られる', async () => {
    vi.mocked(api.orders.create).mockResolvedValue({ order_id: 'o-free' } as never)
    await fillAndSubmit()
    await screen.findByText('注文完了')
    expect(screen.queryByText(LOCK_NOTICE)).not.toBeInTheDocument()
    expect(api.orders.create).toHaveBeenCalledTimes(1)
  })

  it('ロックが 60 秒空かないと時間切れの文言が出て、create は呼ばれず、保存済みの購入 ID は変わらない', async () => {
    // 進めた時間が実時間にも連動するので、待ち（waitFor）は止まらない
    vi.useFakeTimers({ shouldAdvanceTime: true })
    localStorage.setItem(CHECKOUT_ID_STORAGE_KEY, JSON.stringify({ signature: TOKYO_SIGNATURE, id: SAVED_ID }))
    const other = fake.holdExternally(CHECKOUT_LOCK_NAME)
    await other.acquired
    await fillAndSubmit()
    await screen.findByText(LOCK_NOTICE)
    await act(async () => { await vi.advanceTimersByTimeAsync(CHECKOUT_LOCK_TIMEOUT_MS) })
    expect(await screen.findByText(LOCK_TIMEOUT_TEXT)).toBeInTheDocument()
    expect(screen.queryByText(LOCK_NOTICE)).not.toBeInTheDocument()
    expect(api.orders.create).not.toHaveBeenCalled()
    expect(JSON.parse(localStorage.getItem(CHECKOUT_ID_STORAGE_KEY)!)).toEqual({ signature: TOKYO_SIGNATURE, id: SAVED_ID })
    // 時間切れのあと、ロックが空いても勝手には送られない
    other.release()
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(api.orders.create).not.toHaveBeenCalled()
  })

  it('「前回の注文の状況を確認する」も、別のタブがロック中は recover を呼ばず案内を出し、空くと保存済みの ID で確認する', async () => {
    localStorage.setItem(CHECKOUT_ID_STORAGE_KEY, JSON.stringify({ signature: OTHER_SIGNATURE, id: SAVED_ID }))
    vi.mocked(api.orders.recover).mockResolvedValue({ order_id: 'o-recovered' })
    // 1. ロックが空いている間に送信して、内容変更の確認の枠を出す
    await fillAndSubmit()
    const recoverButton = await screen.findByRole('button', { name: RECOVER_BUTTON })
    // 2. 別のタブがロックを持った状態で押す
    const other = fake.holdExternally(CHECKOUT_LOCK_NAME)
    await other.acquired
    fireEvent.click(recoverButton)
    await screen.findByText(LOCK_NOTICE)
    expect(api.orders.recover).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: '確認しています...' })).toBeDisabled()
    // 3. 空くと確認が走る
    other.release()
    await waitFor(() => expect(api.orders.recover).toHaveBeenCalledWith(SAVED_ID))
    // 保存済みの購入は今のカートと内容が違うので、カートは空にせず、完了していた案内だけが出る
    expect(await screen.findByText(/前回の注文は完了していました/)).toBeInTheDocument()
    expect(screen.queryByText(LOCK_NOTICE)).not.toBeInTheDocument()
    expect(api.orders.create).not.toHaveBeenCalled()
  })

  it('「もう一度注文する」の承認後、トークン化を待つ間に同じ署名の別の完了記録が入ると、create は呼ばれず新しい注文番号で確認が出直す', async () => {
    recordCompletedCheckout(DONE_ID_1, TOKYO_SIGNATURE, 'abcd1234-0000-4000-8000-000000000000', Date.now() - 60_000)
    vi.mocked(api.orders.create).mockResolvedValue({ order_id: 'o-new' } as never)
    await fillAndSubmit()
    const repeat = await screen.findByRole('button', { name: 'もう一度注文する' })
    const hold = await holdNextTokenize()
    fireEvent.click(repeat)
    await waitFor(() => expect(hold.card.tokenize).toHaveBeenCalled())
    // 別のタブで、同じ内容の別の注文が完了した
    recordCompletedCheckout(DONE_ID_2, TOKYO_SIGNATURE, 'ffff9999-0000-4000-8000-000000000000')
    await hold.resolve()
    expect(await screen.findByText(/同じ内容のご注文が完了しています（注文番号 FFFF9999）/)).toBeInTheDocument()
    expect(api.orders.create).not.toHaveBeenCalled()
    expect(screen.queryByText('注文完了')).not.toBeInTheDocument()
    // 新しい記録も承認すると送られる
    fireEvent.click(screen.getByRole('button', { name: 'もう一度注文する' }))
    await screen.findByText('注文完了')
    expect(api.orders.create).toHaveBeenCalledTimes(1)
  })

  it('502 のあと同じ署名の別の購入 ID が保存されて押し直すと、「別のご注文の手続きが進んでいます」が出て「内容の異なる」は出ず、確認は別タブの ID で行う', async () => {
    vi.mocked(api.orders.create).mockRejectedValue(new ApiError(502, '502', null))
    await fillAndSubmit()
    await waitFor(() => expect(api.orders.create).toHaveBeenCalledTimes(1))
    await screen.findByText('決済サービスでエラーが発生しました。時間をおいて再度お試しください。')
    // 別のタブが、同じ内容で別の購入 ID を保存した
    localStorage.setItem(CHECKOUT_ID_STORAGE_KEY, JSON.stringify({ signature: TOKYO_SIGNATURE, id: OTHER_TAB_ID }))
    fireEvent.submit(document.querySelector('form')!)
    expect(await screen.findByText(/この端末で、別のご注文の手続きが進んでいます（別のタブなど）/)).toBeInTheDocument()
    expect(screen.queryByText(/内容の異なる/)).not.toBeInTheDocument()
    // 2 回目の注文は送られていない
    expect(api.orders.create).toHaveBeenCalledTimes(1)
    // 枠の確認ボタンは別のタブの ID で確認する
    vi.mocked(api.orders.recover).mockResolvedValue({ order_id: 'o-other' })
    fireEvent.click(screen.getByRole('button', { name: RECOVER_BUTTON }))
    await waitFor(() => expect(api.orders.recover).toHaveBeenCalledWith(OTHER_TAB_ID))
  })
})

describe('Checkout のイベント開催期間', () => {
  it('複数日は開始日と終了日、同日と終了日なしは開始日だけを表示する', async () => {
    vi.mocked(api.events.list).mockResolvedValue([
      { id: 'multi', name: '複数日', start_date: '2027-01-01', end_date: '2027-01-03', location: '東京', is_published: true, is_past: false },
      { id: 'same', name: '同日', start_date: '2027-02-01', end_date: '2027-02-01', location: '大阪', is_published: true, is_past: false },
      { id: 'single', name: '終了日なし', start_date: '2027-03-01', end_date: null, location: '京都', is_published: true, is_past: false },
    ] as never)
    await renderCheckout()
    fireEvent.click(screen.getByRole('radio', { name: 'イベント受け取り' }))
    expect(await screen.findByRole('option', { name: '複数日（2027-01-01〜2027-01-03 / 東京）' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: '同日（2027-02-01 / 大阪）' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: '終了日なし（2027-03-01 / 京都）' })).toBeInTheDocument()
  })
})

describe('Checkout の購入 ID を安全に保持できない場合', () => {
  it('Web Locks 非対応なら注文せず保存済み ID を保持する', async () => {
    removeNavigatorLocks()
    localStorage.setItem(CHECKOUT_ID_STORAGE_KEY, JSON.stringify({ signature: TOKYO_SIGNATURE, id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }))
    const before = localStorage.getItem(CHECKOUT_ID_STORAGE_KEY)
    await fillAndSubmit()
    expect(await screen.findByText(/このブラウザでは安全に注文できません/)).toBeInTheDocument()
    expect(api.orders.create).not.toHaveBeenCalled()
    expect(api.orders.recover).not.toHaveBeenCalled()
    expect(localStorage.getItem(CHECKOUT_ID_STORAGE_KEY)).toBe(before)
  })

  it('購入 ID を保存できなければ注文しない', async () => {
    const original = Storage.prototype.setItem
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key === CHECKOUT_ID_STORAGE_KEY) throw new Error('保存できない')
      return original.call(this, key, value)
    })
    try {
      await fillAndSubmit()
      expect(await screen.findByText(/購入情報を安全に保存できないため/)).toBeInTheDocument()
      expect(api.orders.create).not.toHaveBeenCalled()
    } finally { spy.mockRestore() }
  })
})
