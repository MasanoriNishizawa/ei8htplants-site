// @vitest-environment-options {"url": "https://ei8htplants.com/official/checkout"}
/**
 * 購入画面（pages/shop/Checkout.tsx）の会員まわりのテスト（会員機能の公開フラグが 'true' のとき）
 * - ログイン状態の確認中は、入力欄を無効にし、カード入力欄も作らない
 * - ログイン中なら会員情報を自動で入れ、会員のトークンで注文する。ゲスト・「ログインせずに購入」はトークンを付けない
 * - 確定を押した時点・カードの処理中・別のタブのロック待ちの間に会員が変わった（ログアウトを含む）ら、注文を送らない
 * - 確定したログイン状態が変わったら（ゲスト→会員・会員 A→会員 B・ログアウト）、入力の有無に関係なく、お客様情報・備考・
 *   「もう一度注文する」の承認を消し、カード入力欄を作り直す。会員 B には B の情報が入る
 * - 同じログイン状態の中で手で入れた項目は、遅れて届いた会員情報で上書きしない
 * - 開いた時点で結果の分からない購入 ID があれば、自動入力のあとも「前回の注文の状況を確認する」を出す
 * - 未解決の購入 ID の持ち主（作ったときのログイン状態）が今と違えば、通常の送信をせず先に前回の注文を確認する
 *
 * 1. 公開フラグ（lib/member/memberConfig の MEMBERS_ENABLED）はモックで true にする（ビルド時の定数のため）
 * 2. 会員のログイン（lib/member/memberAuth）は偽物（memberAuthMock）にして、テストからログイン中の会員を切り替える
 * 3. Square の SDK はモック（window.Square）。カード入力欄を作るたびに新しい偽物を返し、作り直し（destroy と作成）を数える
 * 4. api（商品・送料・注文・ポイント）はモック。ポイント機能は OFF にしてある（ポイントの動きは CheckoutPoints.test.tsx）。本物の Supabase・Square・本番には接続しない
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react'
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom'
import type { ComponentType } from 'react'
import { api, ApiError, type MemberProfile, type Product } from '../../../lib/api/api'
import { LangProvider } from '../../../lib/lang/lang'
import { CartProvider } from '../../../lib/cart/cart'
import { CART_STORAGE_KEY } from '../../../lib/cart/cartContext'
import { CHECKOUT_ID_STORAGE_KEY, findCompletedCheckout, makeSignature, recordCompletedCheckout, resetCheckoutId } from '../../../lib/cart/checkout/checkoutId'
import { CHECKOUT_LOCK_NAME } from '../../../lib/cart/checkout/checkoutLock'
import { createFakeLockManager, installNavigatorLocks, removeNavigatorLocks, type FakeLockManager } from '../../../lib/cart/checkout/__tests__/fakeLockManager'
import { memberAuthMock, memberAuthMockModule, memberSession } from '../../member/__tests__/memberAuthMock'

// 1. 公開フラグを true にする（ほかの値はそのまま）
vi.mock('../../../lib/member/memberConfig', async (importActual) => {
  const actual = await importActual<typeof import('../../../lib/member/memberConfig')>()
  return { ...actual, MEMBERS_ENABLED: true }
})
// 2. 会員のログインを偽物にする
vi.mock('../../../lib/member/memberAuth', async () => (await import('../../member/__tests__/memberAuthMock')).memberAuthMockModule)
// 4. 使う api の関数だけをモックする
vi.mock('../../../lib/api/api', async (importActual) => {
  const actual = await importActual<typeof import('../../../lib/api/api')>()
  return {
    ...actual,
    api: {
      products: { get: vi.fn() },
      shipping: { getFees: vi.fn(), getPrefectures: vi.fn() },
      orders: { create: vi.fn(), recover: vi.fn() },
      events: { list: vi.fn() },
      // ポイント機能（購入画面が会員の残高と公開のスイッチを読む。このテストでは機能 OFF の状態にして、ポイントの欄を出さない）
      members: { points: vi.fn() },
      pointsPublic: { status: vi.fn() },
    },
  }
})

/** カートに入れる商品 */
const PRODUCT = {
  id: 'p-1', name: '鉢 S', description: null, price: 3800, stock: 5, image_urls: [], tags: [],
  is_published: true, display_order: 1, category: null, brands: ['ei8htplants'], created_at: '2026-01-01T00:00:00Z', shipping_size: 60,
} as Product
/** 東京都のサイズ別送料 */
const FEES_TOKYO: Record<string, number> = { '60': 800, '80': 1000, '100': 1500, '120': 1800, '140': 2200, '160': 2600, '180': 3200, '200': 4000 }
/** カート（p-1 を 1 個）・東京都・通常発送の署名 */
const TOKYO_SIGNATURE = makeSignature([{ product_id: 'p-1', quantity: 1 }], '東京都')
/** 別のタブが手続き中のときの案内 */
const LOCK_NOTICE = '別のタブで注文の手続き中です。終わるまでお待ちください。'
/** 会員が変わって送らなかったときの文言の頭 */
const MEMBER_CHANGED = 'ログイン中の会員が変わったため、注文を送りませんでした。'
/** ログイン状態が変わって入力を消したときのお知らせの頭 */
const IDENTITY_CHANGED = 'ログインの状態が変わったため、入力されていたお客様情報・お届け先・備考とカード情報を消しました。'

/** 会員 A */
const A = memberSession('member-a', 'a@member.test')
/** 会員 B */
const B = memberSession('member-b', 'b@member.test')

/**
 * 会員情報を作る
 * @param email - メールアドレス
 * @param name - お名前
 * @param city - 市区町村
 * @returns 会員情報（東京都）
 */
function profileOf(email: string, name: string, city: string): MemberProfile {
  return {
    email, name, name_kana: null, phone: '090-1111-2222', postal_code: '1500001', prefecture: '東京都', city,
    address_line1: '神宮前1-1-1', address_line2: null, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
  } as MemberProfile
}
/** 会員 A の会員情報 */
const PROFILE_A = profileOf(A.email!, '会員 エー', '渋谷区')
/** 会員 B の会員情報 */
const PROFILE_B = profileOf(B.email!, '会員 ビー', '新宿区')

/** Square のカード入力欄の偽物の一覧（作った順） */
let cards: { attach: ReturnType<typeof vi.fn>; tokenize: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> }[] = []
/** 次に作るカード入力欄の tokenize の動き（無ければすぐ成功） */
let nextTokenize: (() => Promise<unknown>) | null = null
/** 偽の LockManager */
let fake: FakeLockManager
/** stubEnv のあとに読み込む Checkout */
let Checkout: ComponentType

/**
 * 完了ページの代わり（渡された state を出す）
 * @returns 完了ページの代わり
 */
function CompleteStub() {
  const { state } = useLocation()
  return <div><p>注文完了</p><pre data-testid="complete-state">{JSON.stringify(state)}</pre></div>
}

beforeAll(async () => {
  vi.stubEnv('VITE_SQUARE_APP_ID', 'sandbox-app-id')
  vi.stubEnv('VITE_SQUARE_LOCATION_ID', 'loc-id')
  Checkout = (await import('../Checkout')).default
  // 3. カード入力欄を作るたびに新しい偽物を返す
  ;(window as unknown as { Square: unknown }).Square = {
    payments: () => ({
      card: () => {
        const card = {
          attach: vi.fn().mockResolvedValue(undefined),
          tokenize: vi.fn(() => (nextTokenize ? nextTokenize() : Promise.resolve({ status: 'OK', token: 'tok-1' }))),
          destroy: vi.fn(),
        }
        cards.push(card)
        return Promise.resolve(card)
      },
    }),
  }
})

afterAll(() => {
  removeNavigatorLocks()
  vi.unstubAllEnvs()
  delete (window as unknown as { Square?: unknown }).Square
})

beforeEach(() => {
  fake = createFakeLockManager()
  installNavigatorLocks(fake.manager)
  localStorage.clear()
  resetCheckoutId()
  localStorage.setItem('site-lang', 'ja')
  localStorage.setItem(CART_STORAGE_KEY, JSON.stringify([{ product: PRODUCT, quantity: 1 }]))
  cards = []
  nextTokenize = null
  memberAuthMock.reset()
  // 今ログインしている会員の情報を返す
  memberAuthMockModule.loadMemberProfile.mockImplementation(async () => {
    const now = await memberAuthMockModule.getMemberSession()
    if (now?.userId === A.userId) return PROFILE_A
    if (now?.userId === B.userId) return PROFILE_B
    throw new ApiError(401, '401', 'Unauthorized')
  })
  vi.mocked(api.products.get).mockReset().mockResolvedValue(PRODUCT)
  vi.mocked(api.shipping.getFees).mockReset().mockResolvedValue({ prefecture: '東京都', fees: FEES_TOKYO })
  vi.mocked(api.orders.create).mockReset().mockResolvedValue({ order_id: 'o-new' } as never)
  vi.mocked(api.orders.recover).mockReset()
  vi.mocked(api.events.list).mockReset().mockResolvedValue([])
  // ポイント機能は OFF（会員の残高の応答は enabled: false、未ログイン向けの公開のスイッチも OFF）
  vi.mocked(api.members.points).mockReset().mockResolvedValue({ balance: 0, expires_at: null, enabled: false })
  vi.mocked(api.pointsPublic.status).mockReset().mockResolvedValue({ enabled: false } as never)
})

afterEach(() => {
  cleanup()
})

/**
 * 購入画面を開く（ログイン状態は開く前に memberAuthMock で決めておく）
 * @returns render の結果
 */
function openCheckout() {
  return render(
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
}

/**
 * 画面が足した Square の SDK の script の onload を呼んで、カード入力欄を用意させる
 * @returns なし
 */
async function loadSquare() {
  const script = await waitFor(() => {
    const s = Array.from(document.head.querySelectorAll('script')).find((el) => el.src.includes('squarecdn'))
    if (!s) throw new Error('SDK の script がまだ無い')
    return s
  })
  await act(async () => { await (script.onload as () => Promise<void>)() })
}

/**
 * 入力欄を id の末尾で取る
 * @param suffix - 項目名の末尾（name・email・note など）
 * @returns 入力欄
 */
function field(suffix: string): HTMLInputElement {
  const el = document.querySelector(`[id$="-${suffix}"]`)
  if (!el) throw new Error(`入力欄が見つかりません: ${suffix}`)
  return el as HTMLInputElement
}

/**
 * ゲストとして必須項目を手で入れる
 * @returns なし
 */
function fillGuest() {
  fireEvent.change(field('name'), { target: { value: 'ゲスト 太郎' } })
  fireEvent.change(field('email'), { target: { value: 'guest@example.com' } })
  fireEvent.change(field('postal'), { target: { value: '150-0001' } })
  fireEvent.change(field('prefecture'), { target: { value: '東京都' } })
  fireEvent.change(field('city'), { target: { value: '渋谷区' } })
  fireEvent.change(field('address1'), { target: { value: '神宮前1-1-1' } })
}

/**
 * 会員 A としてログインした状態で開き、自動入力と送料の読み込みを待つ
 * @returns なし
 */
async function openAsA() {
  memberAuthMock.setSession(A)
  openCheckout()
  await loadSquare()
  await waitFor(() => expect(field('name')).toHaveValue('会員 エー'))
  await waitFor(() => expect(screen.getByTestId('shipping-total')).toHaveTextContent('¥800'))
}

/**
 * フォームを送る（送料が決まってから）
 * @returns なし
 */
async function submit() {
  await act(async () => {})
  fireEvent.submit(document.querySelector('form')!)
}

describe('ログイン状態の確認中', () => {
  it('FE-MB-CO-01 確認中は「ログインの状態を確認しています...」を出し、入力欄を無効にして、カード入力欄（Square の SDK）も読み込まない', async () => {
    memberAuthMock.setSession(null, 'loading')
    openCheckout()
    expect(await screen.findByText('ログインの状態を確認しています...')).toBeInTheDocument()
    expect(field('name')).toBeDisabled()
    await act(async () => {})
    expect(Array.from(document.head.querySelectorAll('script')).some((el) => el.src.includes('squarecdn'))).toBe(false)
    // 確認が終わる（未ログイン）と入力でき、カード入力欄も読み込む
    act(() => { memberAuthMock.setSession(null) })
    await waitFor(() => expect(field('name')).toBeEnabled())
    await loadSquare()
    expect(cards).toHaveLength(1)
  })
})

describe('会員の自動入力とトークン', () => {
  it('FE-MB-CO-02 ログイン中なら会員情報（名前・メール・電話・住所）を自動で入れ、会員として購入する旨を出す（備考は変えない）', async () => {
    await openAsA()
    expect(field('email')).toHaveValue('a@member.test')
    expect(field('phone')).toHaveValue('090-1111-2222')
    expect(field('postal')).toHaveValue('1500001')
    expect(field('prefecture')).toHaveValue('東京都')
    expect(field('city')).toHaveValue('渋谷区')
    expect(field('address1')).toHaveValue('神宮前1-1-1')
    expect(field('note')).toHaveValue('')
    expect(screen.getByText(/会員（a@member\.test）としてご購入します。/)).toBeInTheDocument()
  })

  it('FE-MB-CO-03 会員として注文すると、確かめた会員のトークンを付けて送る', async () => {
    await openAsA()
    await submit()
    expect(await screen.findByText('注文完了')).toBeInTheDocument()
    expect(api.orders.create).toHaveBeenCalledTimes(1)
    const [payload, token] = vi.mocked(api.orders.create).mock.calls[0]
    expect(token).toBe(A.accessToken)
    expect(payload.customer_name).toBe('会員 エー')
    expect(payload.customer_email).toBe('a@member.test')
  })

  it('FE-MB-CO-04 ゲスト（未ログイン）の注文はトークンを付けない', async () => {
    memberAuthMock.setSession(null)
    openCheckout()
    await loadSquare()
    expect(await screen.findByRole('link', { name: 'ログインして購入' })).toBeInTheDocument()
    fillGuest()
    await waitFor(() => expect(screen.getByTestId('shipping-total')).toHaveTextContent('¥800'))
    await submit()
    expect(await screen.findByText('注文完了')).toBeInTheDocument()
    expect(vi.mocked(api.orders.create).mock.calls[0]).toHaveLength(1)
  })

  it('FE-MB-CO-05 ログイン中でも「ログインせずに購入する」を選ぶと、トークンを付けずに注文する', async () => {
    await openAsA()
    fireEvent.click(screen.getByRole('button', { name: 'ログインせずに購入する' }))
    expect(await screen.findByText(/ログインせずに購入します/)).toBeInTheDocument()
    await submit()
    expect(await screen.findByText('注文完了')).toBeInTheDocument()
    expect(vi.mocked(api.orders.create).mock.calls[0]).toHaveLength(1)
  })

  it('FE-MB-CO-06 同じログイン状態の中で手で入れた項目は、遅れて届いた会員情報で上書きしない', async () => {
    /** 会員情報の応答を届ける関数 */
    let resolveProfile: (p: MemberProfile) => void = () => {}
    memberAuthMockModule.loadMemberProfile.mockImplementation(() => new Promise((r) => { resolveProfile = r }))
    memberAuthMock.setSession(A)
    openCheckout()
    await loadSquare()
    await waitFor(() => expect(field('name')).toBeEnabled())
    fireEvent.change(field('name'), { target: { value: '手で入れた名前' } })
    await act(async () => { resolveProfile(PROFILE_A) })
    expect(field('name')).toHaveValue('手で入れた名前')
    // 手で入れていない項目は会員情報で入る
    await waitFor(() => expect(field('city')).toHaveValue('渋谷区'))
  })
})

describe('送る前・送る途中の会員の変化', () => {
  it('FE-MB-CO-07 確定を押した時点で別の会員に変わっていたら、カードの処理も注文もせず、入力を消して知らせる', async () => {
    await openAsA()
    memberAuthMock.setCurrentOnly(B)
    await submit()
    expect(await screen.findByText(new RegExp(MEMBER_CHANGED))).toBeInTheDocument()
    expect(cards[0].tokenize).not.toHaveBeenCalled()
    expect(api.orders.create).not.toHaveBeenCalled()
    expect(field('name')).toHaveValue('')
  })

  it('FE-MB-CO-08 カードの処理中に別の会員に変わったら、注文を送らない', async () => {
    await openAsA()
    /** トークン化を済ませる関数 */
    let resolveToken: () => void = () => {}
    cards[0].tokenize.mockImplementationOnce(() => new Promise((r) => { resolveToken = () => r({ status: 'OK', token: 'tok-1' }) }))
    await submit()
    await waitFor(() => expect(cards[0].tokenize).toHaveBeenCalledTimes(1))
    memberAuthMock.setCurrentOnly(B)
    await act(async () => { resolveToken() })
    expect(await screen.findByText(new RegExp(MEMBER_CHANGED))).toBeInTheDocument()
    expect(api.orders.create).not.toHaveBeenCalled()
  })

  it('FE-MB-CO-09 別のタブのロック待ちの間にログアウトしたら、ロックが空いても注文を送らない', async () => {
    const other = fake.holdExternally(CHECKOUT_LOCK_NAME)
    await other.acquired
    await openAsA()
    await submit()
    expect(await screen.findByText(LOCK_NOTICE)).toBeInTheDocument()
    memberAuthMock.setCurrentOnly(null)
    await act(async () => { other.release() })
    expect(await screen.findByText(new RegExp(MEMBER_CHANGED))).toBeInTheDocument()
    expect(api.orders.create).not.toHaveBeenCalled()
  })

  it('FE-MB-CO-10 ロック待ちの間に会員が変わらなければ、ロックが空いたら会員のトークンで送る', async () => {
    const other = fake.holdExternally(CHECKOUT_LOCK_NAME)
    await other.acquired
    await openAsA()
    await submit()
    expect(await screen.findByText(LOCK_NOTICE)).toBeInTheDocument()
    await act(async () => { other.release() })
    expect(await screen.findByText('注文完了')).toBeInTheDocument()
    expect(vi.mocked(api.orders.create).mock.calls[0][1]).toBe(A.accessToken)
  })
})

describe('確定したログイン状態が変わったとき', () => {
  it('FE-MB-CO-11 会員 A から B へ直接切り替わると、A の入力と備考を消し、カード入力欄を作り直して、B の情報が入る', async () => {
    await openAsA()
    fireEvent.change(field('note'), { target: { value: 'A の備考' } })
    expect(cards).toHaveLength(1)
    act(() => { memberAuthMock.setSession(B) })
    await waitFor(() => expect(field('name')).toHaveValue('会員 ビー'))
    expect(field('city')).toHaveValue('新宿区')
    expect(field('email')).toHaveValue('b@member.test')
    expect(field('note')).toHaveValue('')
    // カード入力欄は前のものを片付けて、新しく作り直す
    expect(cards[0].destroy).toHaveBeenCalled()
    await waitFor(() => expect(cards).toHaveLength(2))
    // B のトークンで注文する
    await waitFor(() => expect(screen.getByTestId('shipping-total')).toHaveTextContent('¥800'))
    await submit()
    expect(await screen.findByText('注文完了')).toBeInTheDocument()
    expect(vi.mocked(api.orders.create).mock.calls[0][1]).toBe(B.accessToken)
  })

  it('FE-MB-CO-12 ログアウトすると、お客様情報・備考を消してお知らせを出し、カード入力欄を作り直す', async () => {
    await openAsA()
    fireEvent.change(field('note'), { target: { value: 'A の備考' } })
    act(() => { memberAuthMock.setSession(null) })
    expect(await screen.findByText(new RegExp(IDENTITY_CHANGED))).toBeInTheDocument()
    expect(field('name')).toHaveValue('')
    expect(field('email')).toHaveValue('')
    expect(field('city')).toHaveValue('')
    expect(field('note')).toHaveValue('')
    expect(cards[0].destroy).toHaveBeenCalled()
    await waitFor(() => expect(cards).toHaveLength(2))
  })

  it('FE-MB-CO-13 ゲストとして入力中にログインすると、入力を消してから会員情報を入れる（前の人の入力は残らない）', async () => {
    memberAuthMock.setSession(null)
    openCheckout()
    await loadSquare()
    await waitFor(() => expect(field('name')).toBeEnabled())
    fillGuest()
    fireEvent.change(field('note'), { target: { value: 'ゲストの備考' } })
    fireEvent.change(field('address2'), { target: { value: 'ゲストの建物' } })
    act(() => { memberAuthMock.setSession(A) })
    await waitFor(() => expect(field('name')).toHaveValue('会員 エー'))
    expect(field('email')).toHaveValue('a@member.test')
    expect(field('note')).toHaveValue('')
    // A の会員情報に建物名は無いので、ゲストの入力が残らず空になる
    expect(field('address2')).toHaveValue('')
  })

  it('FE-MB-CO-14 会員 A の「もう一度注文する」の承認は、会員が変わると消え、B が同じ内容で確定すると確認がもう一度出る', async () => {
    // 同じ内容（p-1・東京都・通常発送）の注文が直近に完了している
    recordCompletedCheckout('55555555-5555-4555-8555-555555555555', TOKYO_SIGNATURE, 'abcd1234-0000-4000-8000-000000000000')
    await openAsA()
    await submit()
    fireEvent.click(await screen.findByRole('button', { name: 'もう一度注文する' }))
    // A がカードの処理中に、別のタブで B に切り替わる
    nextTokenize = null
    /** トークン化を済ませる関数 */
    let resolveToken: () => void = () => {}
    cards[0].tokenize.mockImplementationOnce(() => new Promise((r) => { resolveToken = () => r({ status: 'OK', token: 'tok-1' }) }))
    await waitFor(() => expect(cards[0].tokenize).toHaveBeenCalled())
    memberAuthMock.setCurrentOnly(B)
    await act(async () => { resolveToken() })
    expect(await screen.findByText(new RegExp(MEMBER_CHANGED))).toBeInTheDocument()
    expect(api.orders.create).not.toHaveBeenCalled()
    // B の知らせが届き、B の情報が入る
    act(() => { memberAuthMock.setSession(B) })
    await waitFor(() => expect(field('name')).toHaveValue('会員 ビー'))
    await waitFor(() => expect(screen.getByTestId('shipping-total')).toHaveTextContent('¥800'))
    // B が同じ内容で確定すると、A の承認は引き継がれず、確認がもう一度出る
    await submit()
    expect(await screen.findByRole('button', { name: 'もう一度注文する' })).toBeInTheDocument()
    expect(api.orders.create).not.toHaveBeenCalled()
  })
})

describe('前回の注文の状況の確認と会員', () => {
  it('FE-MB-CO-15 開いた時点で結果の分からない購入 ID があれば、自動入力で送料が読めても「前回の注文の状況を確認する」を出す', async () => {
    localStorage.setItem(CHECKOUT_ID_STORAGE_KEY, JSON.stringify({ signature: TOKYO_SIGNATURE, id: '22222222-2222-4222-8222-222222222222', owner: A.userId }))
    await openAsA()
    expect(await screen.findByRole('button', { name: '前回の注文の状況を確認する' })).toBeEnabled()
  })

  it('FE-MB-CO-16 未解決の購入 ID の持ち主がゲストで今は会員なら、確定を押しても通常の送信をせず、先に前回の注文を確認する', async () => {
    /** ゲストのときに作った購入 ID */
    const guestId = '33333333-3333-4333-8333-333333333333'
    localStorage.setItem(CHECKOUT_ID_STORAGE_KEY, JSON.stringify({ signature: TOKYO_SIGNATURE, id: guestId, owner: 'guest' }))
    vi.mocked(api.orders.recover).mockRejectedValue(new ApiError(404, '404', { code: 'no_pending_order' }))
    await openAsA()
    await submit()
    await waitFor(() => expect(api.orders.recover).toHaveBeenCalledWith(guestId))
    expect(api.orders.create).not.toHaveBeenCalled()
  })
})

describe('ログイン状態の確認の失敗と、確認中の前回の注文の確認', () => {
  it('FE-MB-CO-17 ログイン状態の確認に失敗（error）したら、ゲストとして購入できる案内と「もう一度読み込む」を出し、押すと確認をやり直す', async () => {
    memberAuthMock.setSession(null, 'error')
    openCheckout()
    expect(await screen.findByText('会員の情報を読み込めませんでした。ゲストとして購入できます。')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'もう一度読み込む' }))
    expect(memberAuthMockModule.retry).toHaveBeenCalledTimes(1)
    // ゲストとして入力できる
    await waitFor(() => expect(field('name')).toBeEnabled())
  })

  it('FE-MB-CO-18 ログイン状態の確認中は「前回の注文の状況を確認する」を押せず、確認が終わると押せる', async () => {
    localStorage.setItem(CHECKOUT_ID_STORAGE_KEY, JSON.stringify({ signature: TOKYO_SIGNATURE, id: '44444444-4444-4444-8444-444444444444', owner: 'guest' }))
    memberAuthMock.setSession(null, 'loading')
    openCheckout()
    expect(await screen.findByRole('button', { name: '前回の注文の状況を確認する' })).toBeDisabled()
    act(() => { memberAuthMock.setSession(null) })
    await waitFor(() => expect(screen.getByRole('button', { name: '前回の注文の状況を確認する' })).toBeEnabled())
    expect(api.orders.recover).not.toHaveBeenCalled()
  })
})

describe('購入 ID と完了の記録の持ち主', () => {
  /** 前の人の注文 ID（画面には先頭の区切りまでを大文字にした注文番号が出る） */
  const PREV_ORDER = 'beef0001-0000-4000-8000-000000000000'

  it('FE-MB-CO-19 ゲストの購入 ID を会員 A で確定すると先に確認し、完了していたら注文番号を出さず・カートを消さずに案内し、次は A の新しい購入 ID で注文できる', async () => {
    /** ゲストのときに作った購入 ID */
    const guestId = '66666666-6666-4666-8666-666666666666'
    localStorage.setItem(CHECKOUT_ID_STORAGE_KEY, JSON.stringify({ signature: TOKYO_SIGNATURE, id: guestId, owner: 'guest' }))
    vi.mocked(api.orders.recover).mockResolvedValue({ order_id: PREV_ORDER })
    await openAsA()
    await submit()
    expect(await screen.findByText('前の注文が完了していたことを確かめました。あらためてご注文ください。')).toBeInTheDocument()
    expect(api.orders.recover).toHaveBeenCalledWith(guestId)
    expect(api.orders.create).not.toHaveBeenCalled()
    // 前の人の注文番号は出さず、完了ページへも移らず、カートも消さない
    expect(screen.queryByText(/BEEF0001/)).toBeNull()
    expect(screen.queryByText('注文完了')).toBeNull()
    expect(JSON.parse(localStorage.getItem(CART_STORAGE_KEY)!)).toHaveLength(1)
    // 完了の記録は元の持ち主（ゲスト）つきで残り、ゲストの購入 ID は捨てる
    expect(findCompletedCheckout(TOKYO_SIGNATURE)?.owner).toBe('guest')
    expect(localStorage.getItem(CHECKOUT_ID_STORAGE_KEY)).toBeNull()
    // A がもう一度確定すると、再注文の確認は出ず、新しい購入 ID で A のトークンを付けて送る
    await submit()
    expect(await screen.findByText('注文完了')).toBeInTheDocument()
    const [payload, token] = vi.mocked(api.orders.create).mock.calls[0]
    expect(payload.checkout_id).not.toBe(guestId)
    expect(token).toBe(A.accessToken)
  })

  it('FE-MB-CO-20 持ち主が会員 A の完了の記録は、A が同じ内容で確定したときだけ再注文の確認を出す', async () => {
    recordCompletedCheckout('77777777-7777-4777-8777-777777777771', TOKYO_SIGNATURE, PREV_ORDER, Date.now(), A.userId)
    await openAsA()
    await submit()
    expect(await screen.findByRole('button', { name: 'もう一度注文する' })).toBeInTheDocument()
    expect(screen.getByText(/注文番号 BEEF0001/)).toBeInTheDocument()
    expect(api.orders.create).not.toHaveBeenCalled()
  })

  it('FE-MB-CO-21 持ち主が会員 A の完了の記録は、B やゲストには再注文の確認を出さず（注文番号も出さず）、そのまま注文する', async () => {
    recordCompletedCheckout('77777777-7777-4777-8777-777777777772', TOKYO_SIGNATURE, PREV_ORDER, Date.now(), A.userId)
    memberAuthMock.setSession(B)
    openCheckout()
    await loadSquare()
    await waitFor(() => expect(field('name')).toHaveValue('会員 ビー'))
    await waitFor(() => expect(screen.getByTestId('shipping-total')).toHaveTextContent('¥800'))
    await submit()
    expect(await screen.findByText('注文完了')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'もう一度注文する' })).toBeNull()
    expect(vi.mocked(api.orders.create).mock.calls[0][1]).toBe(B.accessToken)
  })

  it('FE-MB-CO-22 持ち主の無い古い完了の記録は、今までどおりだれにでも再注文の確認を出す', async () => {
    recordCompletedCheckout('77777777-7777-4777-8777-777777777773', TOKYO_SIGNATURE, PREV_ORDER)
    memberAuthMock.setSession(B)
    openCheckout()
    await loadSquare()
    await waitFor(() => expect(field('name')).toHaveValue('会員 ビー'))
    await waitFor(() => expect(screen.getByTestId('shipping-total')).toHaveTextContent('¥800'))
    await submit()
    expect(await screen.findByRole('button', { name: 'もう一度注文する' })).toBeInTheDocument()
    expect(api.orders.create).not.toHaveBeenCalled()
  })

  it('FE-MB-CO-23 前回の注文の確認の応答が届いた時点でログイン状態が変わっていたら、完了ページへ移らず・カートを消さず、注文番号なしの案内にする', async () => {
    /** 会員 A のときに作った購入 ID */
    const aId = '88888888-8888-4888-8888-888888888888'
    localStorage.setItem(CHECKOUT_ID_STORAGE_KEY, JSON.stringify({ signature: TOKYO_SIGNATURE, id: aId, owner: A.userId }))
    /** recover の応答を届ける関数 */
    let resolveRecover: (v: { order_id: string }) => void = () => {}
    vi.mocked(api.orders.recover).mockImplementation(() => new Promise((r) => { resolveRecover = r }))
    await openAsA()
    fireEvent.click(await screen.findByRole('button', { name: '前回の注文の状況を確認する' }))
    await waitFor(() => expect(api.orders.recover).toHaveBeenCalledWith(aId))
    // 応答を待つ間に B へ切り替わる
    act(() => { memberAuthMock.setSession(B) })
    await waitFor(() => expect(field('name')).toHaveValue('会員 ビー'))
    await act(async () => { resolveRecover({ order_id: PREV_ORDER }) })
    expect(await screen.findByText('前の注文が完了していたことを確かめました。あらためてご注文ください。')).toBeInTheDocument()
    expect(screen.queryByText('注文完了')).toBeNull()
    expect(screen.queryByText(/BEEF0001/)).toBeNull()
    expect(JSON.parse(localStorage.getItem(CART_STORAGE_KEY)!)).toHaveLength(1)
    // 完了の記録は元の持ち主（A）つき。B には再注文の確認は出ない
    expect(findCompletedCheckout(TOKYO_SIGNATURE)?.owner).toBe(A.userId)
  })
})
