// @vitest-environment-options {"url": "https://ei8htplants.com/official/checkout"}
/**
 * 購入画面（pages/shop/Checkout.tsx・components/checkout/CheckoutPointsBox.tsx）のポイント利用のテスト（会員機能の公開フラグが 'true' のとき）
 * - ポイントの欄は「会員として購入していて、ポイント機能が有効（enabled: true）」のときだけ出る
 *   （ゲスト・「ログインせずに購入」・enabled false・残高の取得失敗では出ない）
 * - 未ログインのときは、公開のスイッチが ON のときだけ会員登録・ログインの案内（ポイントが貯まる旨と付与率）を出す
 * - 使える上限（通常発送は min(残高, 小計, 合計 - 100) を 100 単位に切り下げ。イベント受け取り・まとめて発送で送料 0 円なら、
 *   小計が 100 の倍数なら小計、そうでなければ floor100(小計 - 100)。どちらも残高で頭打ち。044）・100 単位・数字だけ。外れると送信を止める
 * - 商品代金より大きいポイントを入れたときだけ「商品代金以上のポイントは使用できません」を出す
 * - ポイントの使い方の説明を、ポイントの欄の中にいつも出す
 * - 全額ポイント払い（支払い合計 0 円。044）: カード入力を求めず、トークンを取らずに source_id なしで送る
 * - ポイントを使うと、値引きの行と値引き後のお支払い金額を出し、リクエストに points_to_use・expected_points_used・expected_total を付ける。
 *   使わない（0・空）ときは従来のリクエスト（ポイントの項目なし）
 * - 409 の code ごとの案内。確定した失敗では購入 ID を作り直し、結果が分からない失敗（5xx・通信断）では同じ購入 ID で再送する
 * - 注文の成功で、付与ポイントを完了画面へ渡す
 *
 * 準備は CheckoutMember.test.tsx と同じ（公開フラグ・会員のログイン・Square の SDK・api をモックにする。本番には接続しない）
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act, cleanup, within } from '@testing-library/react'
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom'
import type { ComponentType } from 'react'
import { api, ApiError, type Event, type MemberProfile, type Product } from '../../../lib/api/api'
import { LangProvider } from '../../../lib/lang/lang'
import { CartProvider } from '../../../lib/cart/cart'
import { CART_STORAGE_KEY } from '../../../lib/cart/cartContext'
import { resetCheckoutId } from '../../../lib/cart/checkout/checkoutId'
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


/** 会員 A のポイント（残高 1,000・有効期限あり・機能 ON） */
const POINTS_ON = { balance: 1000, expires_at: '2027-12-01T00:00:00Z', enabled: true }

/**
 * ポイントの欄を出す条件（会員 A・機能 ON）を整えて開き、欄が出るまで待つ
 * @param points - 会員の残高の応答（省略なら POINTS_ON）
 * @returns 使うポイントの入力欄
 */
async function openWithPoints(points: typeof POINTS_ON = POINTS_ON) {
  vi.mocked(api.members.points).mockResolvedValue(points)
  await openAsA()
  return (await screen.findByLabelText('使うポイント')) as HTMLInputElement
}

/**
 * 使うポイントを入力する
 * @param value - 入力する文字列
 * @returns なし
 */
function typePoints(value: string) {
  fireEvent.change(screen.getByLabelText('使うポイント'), { target: { value } })
}

/**
 * 注文 API に送られた n 回目のリクエスト本文を返す
 * @param n - 0 から数えた呼び出しの番号
 * @returns リクエスト本文
 */
function payloadOf(n = 0) {
  return vi.mocked(api.orders.create).mock.calls[n][0] as unknown as Record<string, unknown>
}

describe('ポイントの欄が出る条件', () => {
  it('会員として購入していて機能が ON なら、残高・有効期限・上限の案内つきで出る', async () => {
    await openWithPoints()
    expect(screen.getByText(/保有ポイント: 1,000 pt/)).toHaveTextContent('有効期限 2027/12/01')
    expect(screen.getByText(/100 ポイント単位・最大 1,000 ptまで/)).toBeInTheDocument()
    expect(api.members.points).toHaveBeenCalledWith(A.accessToken)
    // 会員として購入している間は、ゲストへの切り替え向けの案内は出ない
    expect(screen.queryByText('会員として購入すると、ポイントが貯まり、使うこともできます。')).not.toBeInTheDocument()
  })

  it('enabled が false なら出ない（会員向けのポイントの案内も出ない）', async () => {
    vi.mocked(api.members.points).mockResolvedValue({ ...POINTS_ON, enabled: false })
    await openAsA()
    await act(async () => {})
    expect(screen.queryByLabelText('使うポイント')).not.toBeInTheDocument()
    expect(screen.queryByText('ポイントを使う')).not.toBeInTheDocument()
    expect(screen.queryByText(/ポイントが貯まり/)).not.toBeInTheDocument()
  })

  it('残高の取得に失敗したら出ない。ポイントを使わない購入はそのまま進められる', async () => {
    vi.mocked(api.members.points).mockRejectedValue(new ApiError(503, '503', { code: 'points_unavailable' }))
    await openAsA()
    await act(async () => {})
    expect(screen.queryByLabelText('使うポイント')).not.toBeInTheDocument()
    await submit()
    expect(await screen.findByText('注文完了')).toBeInTheDocument()
    expect(payloadOf()).not.toHaveProperty('points_to_use')
  })

  it('「ログインせずに購入する」を選ぶとゲストなので出ない', async () => {
    await openWithPoints()
    fireEvent.click(screen.getByRole('button', { name: 'ログインせずに購入する' }))
    await waitFor(() => expect(screen.queryByLabelText('使うポイント')).not.toBeInTheDocument())
    // 機能が ON のときだけ、会員として購入するとポイントが貯まる・使える旨の案内を出す
    expect(screen.getByText('会員として購入すると、ポイントが貯まり、使うこともできます。')).toBeInTheDocument()
  })

  it('「ログインせずに購入する」を選んでも、機能が OFF ならポイントの案内は出ない', async () => {
    vi.mocked(api.members.points).mockResolvedValue({ ...POINTS_ON, enabled: false })
    await openAsA()
    fireEvent.click(screen.getByRole('button', { name: 'ログインせずに購入する' }))
    await screen.findByText(/ログインせずに購入します/)
    expect(screen.queryByText(/ポイントが貯まり/)).not.toBeInTheDocument()
  })

  it('未ログイン（ゲスト）なら出ず、残高も読まない', async () => {
    memberAuthMock.setSession(null)
    openCheckout()
    await loadSquare()
    await screen.findByRole('link', { name: 'ログインして購入' })
    expect(screen.queryByLabelText('使うポイント')).not.toBeInTheDocument()
    expect(api.members.points).not.toHaveBeenCalled()
  })

  it('残高が 100 未満なら入力欄は出ず、100 ポイントから使える旨を出す。負の残高はご利用できない旨を出す', async () => {
    vi.mocked(api.members.points).mockResolvedValue({ ...POINTS_ON, balance: 50 })
    await openAsA()
    expect(await screen.findByText('ポイントは 100 ポイントからご利用いただけます。')).toBeInTheDocument()
    expect(screen.queryByLabelText('使うポイント')).not.toBeInTheDocument()
    cleanup()
    vi.mocked(api.members.points).mockResolvedValue({ ...POINTS_ON, balance: -300 })
    await openAsA()
    expect(await screen.findByText('ポイントの残高がマイナスのため、いまはご利用いただけません。')).toBeInTheDocument()
    expect(screen.queryByLabelText('使うポイント')).not.toBeInTheDocument()
  })
})

describe('未ログインの案内', () => {
  it('公開のスイッチが ON なら、付与率つきで会員登録・ログインの案内を出す', async () => {
    vi.mocked(api.pointsPublic.status).mockResolvedValue({ enabled: true, rate_bp: 100 } as never)
    memberAuthMock.setSession(null)
    openCheckout()
    const promo = await screen.findByTestId('points-promo')
    expect(promo).toHaveTextContent('会員登録すると、お買い物のたびにポイントが貯まります（商品代金の 1%）。')
    expect(within(promo).getByRole('link', { name: '会員登録' })).toHaveAttribute('href', '/member/register')
    expect(within(promo).getByRole('link', { name: 'ログイン' })).toHaveAttribute('href', '/member/login')
  })

  it.each([
    ['スイッチが OFF', () => vi.mocked(api.pointsPublic.status).mockResolvedValue({ enabled: false, rate_bp: 100 } as never)],
    ['公開 API を読めない（404 など）', () => vi.mocked(api.pointsPublic.status).mockRejectedValue(new ApiError(404, '404', 'Not Found'))],
  ])('%s なら出さない', async (_name, setup) => {
    setup()
    memberAuthMock.setSession(null)
    openCheckout()
    await loadSquare()
    await screen.findByRole('link', { name: 'ログインして購入' })
    await act(async () => {})
    expect(api.pointsPublic.status).toHaveBeenCalled()
    expect(screen.queryByTestId('points-promo')).not.toBeInTheDocument()
  })

  it('ログイン中の会員には出さず、公開のスイッチも読まない', async () => {
    vi.mocked(api.pointsPublic.status).mockResolvedValue({ enabled: true, rate_bp: 100 } as never)
    await openAsA()
    expect(screen.queryByTestId('points-promo')).not.toBeInTheDocument()
    expect(api.pointsPublic.status).not.toHaveBeenCalled()
  })
})

describe('使うポイントの入力と上限', () => {
  it('100 単位の数字なら有効で、値引きの行と値引き後のお支払い金額を出す', async () => {
    await openWithPoints()
    typePoints('500')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByTestId('points-discount-line')).toHaveTextContent('ポイント利用-¥500')
    expect(screen.getByText(/ポイント利用後のお支払い金額: ¥4,100/)).toBeInTheDocument()
    // 注文の合計欄も値引き後（小計 3,800 + 送料 800 - 500）
    expect(screen.getByRole('button', { name: /注文を確定する/ })).toHaveTextContent('¥4,100')
  })

  it('空・0 のときは値引きの行を出さず、お支払い金額は元の合計のまま', async () => {
    await openWithPoints()
    expect(screen.queryByTestId('points-discount-line')).not.toBeInTheDocument()
    expect(screen.getByText(/ポイント利用後のお支払い金額: ¥4,600/)).toBeInTheDocument()
    typePoints('0')
    expect(screen.queryByTestId('points-discount-line')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it.each(['150', '99', 'abc', '1.5', '-100', '１００', '1100', '1e3'])('「%s」は規則に合わないので案内を出し、入力欄を無効扱いにする', async (value) => {
    const input = await openWithPoints()
    typePoints(value)
    expect(screen.getByRole('alert')).toHaveTextContent('半角の数字で、100 ポイント単位（1,000 ptまで）で入力してください。')
    expect(input).toHaveAttribute('aria-invalid', 'true')
    // 無効な入力は値引きに反映しない
    expect(screen.queryByTestId('points-discount-line')).not.toBeInTheDocument()
  })

  it('上限ちょうど（残高 1,000）は有効、上限を超える 1,100 は無効（境界）', async () => {
    const input = await openWithPoints()
    typePoints('1000')
    expect(input).toHaveAttribute('aria-invalid', 'false')
    typePoints('1100')
    expect(input).toHaveAttribute('aria-invalid', 'true')
  })

  it('前後の空白は取り除く', async () => {
    const input = await openWithPoints()
    typePoints('  300  ')
    expect(input).toHaveValue('300')
    expect(input).toHaveAttribute('aria-invalid', 'false')
  })

  it('残高が小計より多いときの上限は小計（残高 5,000・小計 3,800 なら 3,800）', async () => {
    await openWithPoints({ ...POINTS_ON, balance: 5000 })
    expect(screen.getByText(/最大 3,800 ptまで/)).toBeInTheDocument()
  })

  it('残高が 100 単位でないときは 100 単位に切り下げた額が上限（残高 1,250 なら 1,200）', async () => {
    await openWithPoints({ ...POINTS_ON, balance: 1250 })
    expect(screen.getByText(/最大 1,200 ptまで/)).toBeInTheDocument()
  })

  it('通常発送で送料が 0 円のとき、決済の最小額の 100 円を残すので、上限は合計 - 100 を 100 単位に切り下げた額（小計 3,800 なら 3,700。044 でも通常発送は今まで通り）', async () => {
    vi.mocked(api.shipping.getFees).mockResolvedValue({ prefecture: '東京都', fees: Object.fromEntries(Object.keys(FEES_TOKYO).map((k) => [k, 0])) })
    vi.mocked(api.members.points).mockResolvedValue({ ...POINTS_ON, balance: 9999 })
    memberAuthMock.setSession(A)
    openCheckout()
    await loadSquare()
    await waitFor(() => expect(field('name')).toHaveValue('会員 エー'))
    expect(await screen.findByText(/最大 3,700 ptまで/)).toBeInTheDocument()
    typePoints('3800')
    expect(screen.getByRole('alert')).toBeInTheDocument()
    typePoints('3700')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('規則に合わない入力のまま確定を押すと、注文を送らずに案内を出す', async () => {
    await openWithPoints()
    typePoints('150')
    await submit()
    expect(api.orders.create).not.toHaveBeenCalled()
    expect(await screen.findByText(/使うポイントは、半角の数字で 100 ポイント単位/)).toBeInTheDocument()
  })
})

describe('注文リクエスト', () => {
  it('ポイントを使うと、points_to_use・expected_points_used・expected_total（小計 - ポイント + 送料）を付けて会員のトークンで送る', async () => {
    await openWithPoints()
    typePoints('500')
    await submit()
    expect(await screen.findByText('注文完了')).toBeInTheDocument()
    expect(payloadOf()).toMatchObject({ points_to_use: 500, expected_points_used: 500, expected_total: 4100, expected_subtotal: 3800, expected_shipping_fee: 800 })
    expect(vi.mocked(api.orders.create).mock.calls[0][1]).toBe(A.accessToken)
  })

  it.each([[''], ['0']])('使うポイントが「%s」のときは従来のリクエスト（ポイントの項目を付けない）', async (value) => {
    await openWithPoints()
    typePoints(value)
    await submit()
    expect(await screen.findByText('注文完了')).toBeInTheDocument()
    const p = payloadOf()
    expect(p).not.toHaveProperty('points_to_use')
    expect(p).not.toHaveProperty('expected_points_used')
    expect(p).not.toHaveProperty('expected_total')
  })

  it('上限ちょうどのポイントも送れる', async () => {
    await openWithPoints()
    typePoints('1000')
    await submit()
    await screen.findByText('注文完了')
    expect(payloadOf()).toMatchObject({ points_to_use: 1000, expected_total: 3600 })
  })

  it('ポイントを入力したあとで「ログインせずに購入する」に切り替えると、ポイントを付けずにゲストとして送る', async () => {
    await openWithPoints()
    typePoints('500')
    fireEvent.click(screen.getByRole('button', { name: 'ログインせずに購入する' }))
    await waitFor(() => expect(screen.queryByLabelText('使うポイント')).not.toBeInTheDocument())
    await submit()
    expect(await screen.findByText('注文完了')).toBeInTheDocument()
    expect(payloadOf()).not.toHaveProperty('points_to_use')
    expect(vi.mocked(api.orders.create).mock.calls[0]).toHaveLength(1)
  })

  it('付与ポイントが返ったら、完了画面へ pointsAwarded を渡す。無い・0 なら渡さない', async () => {
    vi.mocked(api.orders.create).mockResolvedValue({ order_id: 'o-new', points_used: 500, points_awarded: 33, total: 4100 } as never)
    await openWithPoints()
    typePoints('500')
    await submit()
    expect(JSON.parse((await screen.findByTestId('complete-state')).textContent!)).toMatchObject({ orderId: 'o-new', pointsAwarded: 33 })
    cleanup()
    localStorage.setItem(CART_STORAGE_KEY, JSON.stringify([{ product: PRODUCT, quantity: 1 }]))
    resetCheckoutId()
    vi.mocked(api.orders.create).mockResolvedValue({ order_id: 'o-2', points_used: 0, points_awarded: 0, total: 4600 } as never)
    await openWithPoints()
    await submit()
    expect(JSON.parse((await screen.findByTestId('complete-state')).textContent!)).not.toHaveProperty('pointsAwarded')
  })
})

describe('409 の案内と購入 ID', () => {
  it.each([
    ['points_changed', {}, 'ご利用ポイントが最新の内容と変わりました'],
    ['total_changed', { subtotal: 3800, shipping_fee: 800, points_used: 500, total: 4100 }, 'お支払い金額が変わりました'],
    ['points_over_limit', { max_points: 300 }, 'ご利用いただけるポイントの上限を超えています（上限 300 ポイント）'],
    ['points_insufficient', { balance: 100 }, 'ポイントの残高が足りません'],
    ['points_disabled', {}, 'いまはポイントを使えません'],
    ['points_member_required', {}, 'ログインし直してください'],
    ['points_member_required', { retryable: true }, '時間をおいてもう一度お試しください'],
  ])('409 %s %j は専用の案内を出し、購入 ID を作り直し、残高とスイッチを読み直す', async (code, extra, text) => {
    vi.mocked(api.orders.create).mockRejectedValueOnce(new ApiError(409, '409', { code, message: 'x', ...extra }))
    await openWithPoints()
    typePoints('500')
    await submit()
    expect(await screen.findByText((c) => c.includes(text))).toBeInTheDocument()
    // 残高とスイッチを読み直した（開いたときと合わせて 2 回）
    await waitFor(() => expect(api.members.points).toHaveBeenCalledTimes(2))
    // 確定した失敗なので、購入 ID は作り直される（もう一度送ると別の ID）
    await waitFor(() => expect(screen.getByRole('button', { name: /注文を確定する/ })).toBeEnabled())
    await submit()
    await waitFor(() => expect(api.orders.create).toHaveBeenCalledTimes(2))
    expect(payloadOf(1).checkout_id).not.toBe(payloadOf(0).checkout_id)
  })

  it('points_disabled のあと、残高の応答が enabled: false なら、ポイントの欄が消える', async () => {
    vi.mocked(api.orders.create).mockRejectedValueOnce(new ApiError(409, '409', { code: 'points_disabled', message: 'x' }))
    await openWithPoints()
    vi.mocked(api.members.points).mockResolvedValue({ ...POINTS_ON, enabled: false })
    typePoints('500')
    await submit()
    await waitFor(() => expect(screen.queryByLabelText('使うポイント')).not.toBeInTheDocument())
    expect(await screen.findByText(/いまはポイントを使えません/)).toBeInTheDocument()
  })

  it('在庫不足（文字列の 409）は従来の案内のまま', async () => {
    vi.mocked(api.orders.create).mockRejectedValueOnce(new ApiError(409, '409', '在庫が不足しています'))
    await openWithPoints()
    typePoints('500')
    await submit()
    expect(await screen.findByText(/在庫が不足しています/)).toBeInTheDocument()
  })

  it.each([
    ['500 のサーバーエラー', () => new ApiError(500, '500', 'Internal Server Error')],
    ['503 のサーバーエラー', () => new ApiError(503, '503', 'unavailable')],
    ['通信断', () => new TypeError('Failed to fetch')],
  ])('結果が分からない失敗（%s）では、同じ購入 ID・同じポイントで再送する（二重決済を避ける）', async (_name, make) => {
    vi.mocked(api.orders.create).mockRejectedValueOnce(make())
    await openWithPoints()
    typePoints('500')
    await submit()
    await waitFor(() => expect(screen.getByRole('button', { name: /注文を確定する|Place Order/ })).toBeEnabled())
    await submit()
    await waitFor(() => expect(api.orders.create).toHaveBeenCalledTimes(2))
    expect(payloadOf(1).checkout_id).toBe(payloadOf(0).checkout_id)
    expect(payloadOf(1)).toMatchObject({ points_to_use: 500, expected_total: 4100 })
  })

  it('503 points_unavailable（決済前の失敗）は時間をおく案内を出す', async () => {
    vi.mocked(api.orders.create).mockRejectedValueOnce(new ApiError(503, '503', { code: 'points_unavailable' }))
    await openWithPoints()
    typePoints('500')
    await submit()
    expect(await screen.findByText(/ポイントの情報を読み込めませんでした/)).toBeInTheDocument()
  })
})


/**
 * お届け方法を選ぶ（ラジオボタンの見出しで探す）
 * @param label - お届け方法の見出し（「まとめて発送（着払い）」「イベント受け取り」「通常発送」）
 * @returns なし
 */
function chooseDelivery(label: string) {
  fireEvent.click(screen.getByLabelText(label))
}

/** 受け取りに選べるイベント（公開中・開催予定） */
const EVENT = {
  id: 'ev-1', slug: null, name: '春の植物市', start_date: '2027-03-01', end_date: null, time: null, location: '代々木公園',
  is_published: true, is_past: false,
} as unknown as Event

describe('上限の式（044。イベント受け取り・まとめて発送は全額を払える）', () => {
  it('まとめて発送（送料 0）で小計が 100 の倍数なら、上限は小計の全額（小計 3,800・残高 5,000 なら 3,800）', async () => {
    await openWithPoints({ ...POINTS_ON, balance: 5000 })
    chooseDelivery('まとめて発送（着払い）')
    expect(await screen.findByText(/最大 3,800 ptまで/)).toBeInTheDocument()
    typePoints('3800')
    expect(screen.getByLabelText('使うポイント')).toHaveAttribute('aria-invalid', 'false')
  })

  it('イベント受け取り（送料 0）で小計が 100 の倍数なら、上限は小計の全額', async () => {
    vi.mocked(api.events.list).mockResolvedValue([EVENT])
    await openWithPoints({ ...POINTS_ON, balance: 5000 })
    chooseDelivery('イベント受け取り')
    expect(await screen.findByText(/最大 3,800 ptまで/)).toBeInTheDocument()
  })

  it('まとめて発送で小計が 100 の倍数でないなら、上限は floor100(小計 - 100)（小計 3,850 なら 3,700）', async () => {
    const odd = { ...PRODUCT, price: 3850 } as Product
    localStorage.setItem(CART_STORAGE_KEY, JSON.stringify([{ product: odd, quantity: 1 }]))
    vi.mocked(api.products.get).mockResolvedValue(odd)
    vi.mocked(api.members.points).mockResolvedValue({ ...POINTS_ON, balance: 9999 })
    memberAuthMock.setSession(A)
    openCheckout()
    await loadSquare()
    await waitFor(() => expect(field('name')).toHaveValue('会員 エー'))
    chooseDelivery('まとめて発送（着払い）')
    expect(await screen.findByText(/最大 3,700 ptまで/)).toBeInTheDocument()
    typePoints('3800')
    expect(screen.getByLabelText('使うポイント')).toHaveAttribute('aria-invalid', 'true')
  })

  it('通常発送（送料 800）は今まで通り（小計 3,850・残高 9,999 なら floor100(min(3,850, 4,550)) = 3,800）', async () => {
    const odd = { ...PRODUCT, price: 3850 } as Product
    localStorage.setItem(CART_STORAGE_KEY, JSON.stringify([{ product: odd, quantity: 1 }]))
    vi.mocked(api.products.get).mockResolvedValue(odd)
    await openWithPoints({ ...POINTS_ON, balance: 9999 })
    expect(screen.getByText(/最大 3,800 ptまで/)).toBeInTheDocument()
  })

  it('まとめて発送でも残高で頭打ち（残高 1,000 なら 1,000）', async () => {
    await openWithPoints()
    chooseDelivery('まとめて発送（着払い）')
    expect(await screen.findByText(/最大 1,000 ptまで/)).toBeInTheDocument()
  })
})

describe('「商品代金以上のポイントは使用できません」と説明文', () => {
  it('商品代金（小計 3,800）より大きいポイントを入れたときだけ出す', async () => {
    await openWithPoints({ ...POINTS_ON, balance: 9999 })
    typePoints('3900')
    expect(screen.getByRole('alert')).toHaveTextContent('商品代金以上のポイントは使用できません。')
    // 100 の倍数でない・数字でないものも、小計より大きければ同じ文
    typePoints('3850')
    expect(screen.getByRole('alert')).toHaveTextContent('商品代金以上のポイントは使用できません。')
  })

  it.each(['150', 'abc', '3800'])('小計以下の「%s」（100 単位でない・数字でない・上限超過）は従来の案内のまま', async (value) => {
    // 通常発送・送料 800・小計 3,800・残高 9,999 → 上限 3,800。3800 は有効なので案内なし、150・abc は従来の案内
    await openWithPoints({ ...POINTS_ON, balance: 9999 })
    typePoints(value)
    expect(screen.queryByText('商品代金以上のポイントは使用できません。')).not.toBeInTheDocument()
    if (value !== '3800') expect(screen.getByRole('alert')).toHaveTextContent('半角の数字で、100 ポイント単位')
  })

  it('残高を超える（小計以下）ときも従来の案内のまま（残高 1,000 で 1,100）', async () => {
    await openWithPoints()
    typePoints('1100')
    expect(screen.getByRole('alert')).toHaveTextContent('半角の数字で、100 ポイント単位（1,000 ptまで）で入力してください。')
    expect(screen.queryByText('商品代金以上のポイントは使用できません。')).not.toBeInTheDocument()
  })

  it('ポイントの使い方の説明 3 文を、入力欄がある・無いのどちらでも欄の中に出す', async () => {
    const guide = [
      'ポイントは 100 ポイント単位で使えます（1 ポイント = 1 円）。送料にはポイントを使えません。',
      'イベント受け取りとまとめて発送は送料がかからないため、商品代金の全額をポイントでお支払いいただけます。',
      '商品代金が 100 円単位でないときは、端数分をカードでお支払いいただきます。カードのご請求は「0 円か 100 円以上」になるため、使えるポイントが商品代金より少なくなることがあります。',
    ]
    await openWithPoints()
    for (const text of guide) expect(within(screen.getByTestId('points-guide')).getByText(text)).toBeInTheDocument()
    cleanup()
    // 残高が 100 未満で入力欄が出ないときも出す
    vi.mocked(api.members.points).mockResolvedValue({ ...POINTS_ON, balance: 50 })
    await openAsA()
    await screen.findByText('ポイントは 100 ポイントからご利用いただけます。')
    for (const text of guide) expect(within(screen.getByTestId('points-guide')).getByText(text)).toBeInTheDocument()
  })

  it('英語表示では説明文も英語になる', async () => {
    localStorage.setItem('site-lang', 'en')
    vi.mocked(api.members.points).mockResolvedValue(POINTS_ON)
    memberAuthMock.setSession(A)
    openCheckout()
    expect(await screen.findByText(/Event pickup and combined shipping have no shipping fee at checkout/)).toBeInTheDocument()
  })
})

describe('全額ポイント払い（支払い合計 0 円。044）', () => {
  it('まとめて発送で小計の全額を使うと、カードの決済が無いことを出し、トークンを取らずに source_id なしで送る', async () => {
    await openWithPoints({ ...POINTS_ON, balance: 5000 })
    chooseDelivery('まとめて発送（着払い）')
    await screen.findByText(/最大 3,800 ptまで/)
    typePoints('3800')
    // カード入力が不要なことと、カードの決済が無いことの案内
    expect(screen.getByText('お支払い金額が 0 円のため、カード情報の入力は不要です。ポイントで全額お支払いいただきます。')).toBeInTheDocument()
    expect(screen.getByText(/ポイントで全額お支払いのため、カードの決済は行われません。/)).toBeInTheDocument()
    expect(screen.queryByText(/ご注文確定と同時に決済が行われます。/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /注文を確定する/ })).toHaveTextContent('¥0')
    await submit()
    expect(await screen.findByText('注文完了')).toBeInTheDocument()
    const p = payloadOf()
    expect(p).not.toHaveProperty('source_id')
    expect(p).toMatchObject({
      delivery_method: 'combined', points_to_use: 3800, expected_points_used: 3800, expected_total: 0, expected_shipping_fee: 0, expected_subtotal: 3800,
    })
    expect(p.event_id).toBeUndefined()
    // カードのトークン化は呼ばれない
    expect(cards.every((c) => c.tokenize.mock.calls.length === 0)).toBe(true)
    expect(vi.mocked(api.orders.create).mock.calls[0][1]).toBe(A.accessToken)
  })

  it('イベント受け取りで小計の全額を使うと、event_id 付き・source_id なしで送る', async () => {
    vi.mocked(api.events.list).mockResolvedValue([EVENT])
    await openWithPoints({ ...POINTS_ON, balance: 5000 })
    chooseDelivery('イベント受け取り')
    const select = await screen.findByLabelText('受け取りイベント')
    await waitFor(() => expect(select).toBeEnabled())
    fireEvent.change(select, { target: { value: 'ev-1' } })
    typePoints('3800')
    await submit()
    expect(await screen.findByText('注文完了')).toBeInTheDocument()
    const p = payloadOf()
    expect(p).not.toHaveProperty('source_id')
    expect(p).toMatchObject({
      delivery_method: 'event', event_id: 'ev-1', points_to_use: 3800, expected_points_used: 3800, expected_total: 0, expected_shipping_fee: 0, expected_subtotal: 3800,
    })
    expect(cards.every((c) => c.tokenize.mock.calls.length === 0)).toBe(true)
  })

  it('カード入力欄の準備ができていなくても（Square の読み込み前）、全額ポイント払いなら注文できる', async () => {
    vi.mocked(api.members.points).mockResolvedValue({ ...POINTS_ON, balance: 5000 })
    memberAuthMock.setSession(A)
    openCheckout()
    // Square の SDK の onload を呼ばない（カード入力欄が準備できていない）
    await waitFor(() => expect(field('name')).toHaveValue('会員 エー'))
    chooseDelivery('まとめて発送（着払い）')
    await screen.findByLabelText('使うポイント')
    typePoints('3800')
    expect(screen.getByRole('button', { name: /注文を確定する/ })).toBeEnabled()
    // 全額ポイント払いの間は「カード入力フォームを読み込み中...」を出さない
    expect(screen.queryByText('カード入力フォームを読み込み中...')).not.toBeInTheDocument()
    await submit()
    expect(await screen.findByText('注文完了')).toBeInTheDocument()
    expect(payloadOf()).not.toHaveProperty('source_id')
  })

  it('まとめて発送でも全額を使わない（合計 1 円以上）ときは、今まで通りトークンを取って source_id 付きで送る', async () => {
    await openWithPoints({ ...POINTS_ON, balance: 5000 })
    chooseDelivery('まとめて発送（着払い）')
    await screen.findByText(/最大 3,800 ptまで/)
    typePoints('3700')
    expect(screen.queryByText(/カード情報の入力は不要です/)).not.toBeInTheDocument()
    expect(screen.getByText(/ご注文確定と同時に決済が行われます。/)).toBeInTheDocument()
    await submit()
    expect(await screen.findByText('注文完了')).toBeInTheDocument()
    expect(payloadOf()).toMatchObject({ source_id: 'tok-1', delivery_method: 'combined', points_to_use: 3700, expected_total: 100 })
    expect(cards.some((c) => c.tokenize.mock.calls.length > 0)).toBe(true)
  })

  it('全額のポイントを入れたあとで通常発送に戻すと、カード払いの表示に戻り、送料ありの上限で確かめる', async () => {
    await openWithPoints({ ...POINTS_ON, balance: 5000 })
    chooseDelivery('まとめて発送（着払い）')
    await screen.findByText(/最大 3,800 ptまで/)
    typePoints('3800')
    expect(screen.getByText(/カード情報の入力は不要です/)).toBeInTheDocument()
    chooseDelivery('通常発送')
    await waitFor(() => expect(screen.getByTestId('shipping-total')).toHaveTextContent('¥800'))
    // 通常発送（送料 800）の上限は 3,800 のままだが、合計は 800 円なのでカード払い
    expect(screen.queryByText(/カード情報の入力は不要です/)).not.toBeInTheDocument()
    await submit()
    expect(await screen.findByText('注文完了')).toBeInTheDocument()
    expect(payloadOf()).toMatchObject({ source_id: 'tok-1', delivery_method: 'standard', points_to_use: 3800, expected_total: 800 })
  })
})
