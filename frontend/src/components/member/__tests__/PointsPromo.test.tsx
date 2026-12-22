/**
 * 会員登録の案内（components/member/PointsPromo.tsx）のテスト（会員機能の公開フラグが 'true' のとき）
 * - 未ログインで、ポイント機能が ON・付与率が 1 以上のときだけ出る。付与率は API の値から計算する
 * - スイッチ OFF・取得失敗（503・通信断）・ログイン中・付与率 0 では出ない
 * - 公開フラグが false のときは API も呼ばず、出さない
 * 本物の Supabase・本番には接続しない
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, act } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { api, ApiError } from '../../../lib/api/api'
import { LangProvider } from '../../../lib/lang/lang'
import PointsPromo, { formatRatePercent } from '../PointsPromo'
import { memberAuthMock, memberSession } from '../../../pages/member/__tests__/memberAuthMock'

// 会員機能の公開フラグを true にする
vi.mock('../../../lib/member/memberConfig', async (importActual) => {
  const actual = await importActual<typeof import('../../../lib/member/memberConfig')>()
  return { ...actual, MEMBERS_ENABLED: true }
})
// 会員のログインを偽物にする
vi.mock('../../../lib/member/memberAuth', async () => (await import('../../../pages/member/__tests__/memberAuthMock')).memberAuthMockModule)
// 公開のスイッチの API だけをモックする
vi.mock('../../../lib/api/api', async (importActual) => {
  const actual = await importActual<typeof import('../../../lib/api/api')>()
  return { ...actual, api: { pointsPublic: { status: vi.fn() } } }
})

beforeEach(() => {
  localStorage.setItem('site-lang', 'ja')
  memberAuthMock.reset()
  vi.mocked(api.pointsPublic.status).mockReset()
})
afterEach(() => cleanup())

/**
 * 案内を描画して、非同期の読み込みが終わるまで待つ
 * @param variant - 文言の種類
 * @param skip - ログイン確認を省略するか
 * @returns なし
 */
async function renderPromo(variant: 'short' | 'checkout' | 'afterOrder' | 'benefits', skip = false) {
  render(<LangProvider><MemoryRouter><PointsPromo variant={variant} skipSessionCheck={skip} /></MemoryRouter></LangProvider>)
  await act(async () => {})
}

describe('PointsPromo', () => {
  it('付与率 1%（rate_bp 100）を計算して出し、会員登録へのリンクを付ける', async () => {
    vi.mocked(api.pointsPublic.status).mockResolvedValue({ enabled: true, rate_bp: 100 })
    await renderPromo('short')
    expect(screen.getByTestId('points-promo')).toHaveTextContent('会員登録すると、お買い物のたびにポイントが貯まります（商品代金の 1%）。')
    expect(screen.getByRole('link', { name: '会員登録' })).toHaveAttribute('href', '/member/register')
  })

  it('付与率 1.5%（rate_bp 150）は 1.5% と出す。特典の説明には使い道と有効期限を含む', async () => {
    vi.mocked(api.pointsPublic.status).mockResolvedValue({ enabled: true, rate_bp: 150 })
    await renderPromo('benefits', true)
    const text = screen.getByTestId('points-promo').textContent ?? ''
    expect(text).toContain('商品代金の 1.5%')
    expect(text).toContain('100 ポイントから 100 ポイント単位')
    expect(text).toContain('最後のご購入から 1 年')
  })

  it('注文完了後の文言を出す', async () => {
    vi.mocked(api.pointsPublic.status).mockResolvedValue({ enabled: true, rate_bp: 100 })
    await renderPromo('afterOrder')
    expect(screen.getByTestId('points-promo')).toHaveTextContent('会員登録していただくと、次回以降のお買い物でポイントが貯まります')
  })

  it.each([
    ['スイッチ OFF', () => vi.mocked(api.pointsPublic.status).mockResolvedValue({ enabled: false, rate_bp: 100 })],
    ['付与率 0', () => vi.mocked(api.pointsPublic.status).mockResolvedValue({ enabled: true, rate_bp: 0 })],
    ['503', () => vi.mocked(api.pointsPublic.status).mockRejectedValue(new ApiError(503, '503', 'Unavailable'))],
    ['通信断', () => vi.mocked(api.pointsPublic.status).mockRejectedValue(new TypeError('Failed to fetch'))],
  ])('%s のときは出さない', async (_name, setup) => {
    setup()
    await renderPromo('short')
    expect(screen.queryByTestId('points-promo')).not.toBeInTheDocument()
  })

  it('ログイン中は出さず、API も読まない', async () => {
    vi.mocked(api.pointsPublic.status).mockResolvedValue({ enabled: true, rate_bp: 100 })
    memberAuthMock.setSession(memberSession('member-a'))
    await renderPromo('short')
    expect(screen.queryByTestId('points-promo')).not.toBeInTheDocument()
    expect(api.pointsPublic.status).not.toHaveBeenCalled()
  })
})

describe('英語表示', () => {
  it('英語の文言で付与率を出す', async () => {
    localStorage.setItem('site-lang', 'en')
    vi.mocked(api.pointsPublic.status).mockResolvedValue({ enabled: true, rate_bp: 100 })
    await renderPromo('afterOrder')
    expect(screen.getByTestId('points-promo')).toHaveTextContent('Create an account to earn points on your next purchases (1% of the item total).')
  })
})

describe('formatRatePercent', () => {
  it('末尾の 0 を付けずに百分率にする', () => {
    expect(formatRatePercent(100)).toBe('1')
    expect(formatRatePercent(150)).toBe('1.5')
    expect(formatRatePercent(25)).toBe('0.25')
  })
})
