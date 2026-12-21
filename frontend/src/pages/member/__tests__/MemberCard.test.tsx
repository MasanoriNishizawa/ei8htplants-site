/**
 * 会員証の画面（pages/member/MemberCard.tsx）のテスト
 * - 表示している間だけ発行する（タブが隠れているときは発行せず、表示されたら発行する）
 * - 4 分ごとに作り直す。タブが隠れている間は作り直さない
 * - タブが隠れてから戻った直後に再発行が失敗しても、表示中の QR は有効期限が来たら隠れる
 * - 403 member_withdrawn で発行を止め、退会済みの案内を出す（その後は作り直さない）
 * - QR の中身は発行されたトークンだけ（名前・会員 ID は入れない）
 *
 * api.members.issueCardToken と QR の画像を作る qrcode はモックにする（本番・外部には接続しない）。
 * 時間はフェイクのタイマー（setTimeout・Date）で進める
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act, fireEvent } from '@testing-library/react'
import { MemoryRouter, Routes, Route, Outlet } from 'react-router-dom'
import QRCode from 'qrcode'
import { api, ApiError, type MemberProfile } from '../../../lib/api/api'
import { LangProvider } from '../../../lib/lang/lang'
import MemberCard from '../MemberCard'
import type { MemberAreaContext } from '../MemberArea'

// 会員証の発行だけをモックにする（ApiError などはそのまま）
vi.mock('../../../lib/api/api', async (importActual) => {
  const actual = await importActual<typeof import('../../../lib/api/api')>()
  return { ...actual, api: { members: { issueCardToken: vi.fn() } } }
})

// QR の画像はトークンを埋めた data: URL の文字にする（jsdom には canvas が無いため）
vi.mock('qrcode', () => ({ default: { toDataURL: vi.fn(async (text: string) => `data:image/png;base64,QR-${text}`) } }))

/** 会員情報（名前だけ使う） */
const PROFILE = { email: 'demo@member.test', name: '山田 花子' } as MemberProfile
/** 1 分（ミリ秒） */
const MIN = 60_000

/** 今のタブの表示状態（visibilityState の代わり） */
let visibility: DocumentVisibilityState = 'visible'
/** 発行の通し番号 */
let issued = 0

/**
 * MemberArea の代わりに、会員情報を Outlet で渡して会員証を描画する
 * @returns なし
 */
function renderCard() {
  /** 子の画面に渡す値 */
  const context = {
    session: { userId: 'u-1', email: 'demo@member.test', accessToken: 'tok' },
    profile: PROFILE,
    setProfile: () => {},
    reloadProfile: async () => null,
    logout: async () => {},
  } satisfies MemberAreaContext
  render(
    <LangProvider>
      <MemoryRouter initialEntries={['/member/card']}>
        <Routes>
          <Route element={<Outlet context={context} />}>
            <Route path="/member/card" element={<MemberCard />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </LangProvider>,
  )
}

/**
 * 時間を進め、その間の Promise も済ませる
 * @param ms - 進める時間（ミリ秒）
 * @returns 終わったら解決する Promise
 */
async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}

/**
 * タブの表示状態を変えて visibilitychange を送る
 * @param state - 新しい表示状態
 * @returns 終わったら解決する Promise
 */
async function setVisibility(state: DocumentVisibilityState) {
  visibility = state
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(0)
  })
}

/**
 * 成功の発行の応答を作る（有効期限は今から 5 分）
 * @returns 発行の応答
 */
function okToken() {
  issued += 1
  return { token: `card-token-${issued}`, expires_at: new Date(Date.now() + 5 * MIN).toISOString(), ttl_seconds: 300 }
}

/** QR の画像（表示中だけある） */
const qrImage = () => screen.queryByRole('img', { name: '会員証の QR コード' })

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
  vi.setSystemTime(new Date('2026-12-21T10:00:00+09:00'))
  localStorage.setItem('site-lang', 'ja')
  visibility = 'visible'
  issued = 0
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })
  vi.mocked(api.members.issueCardToken).mockReset().mockImplementation(async () => okToken())
  vi.mocked(QRCode.toDataURL).mockClear()
})

afterEach(() => {
  vi.useRealTimers()
  // jsdom の元の visibilityState（Document.prototype の getter）に戻す
  delete (document as unknown as { visibilityState?: unknown }).visibilityState
})

describe('会員証の発行と作り直し', () => {
  it('FE-MB-CARD-01 表示すると 1 回発行し、QR にはトークンだけを入れて有効期限を出す', async () => {
    renderCard()
    await advance(0)
    expect(api.members.issueCardToken).toHaveBeenCalledTimes(1)
    expect(qrImage()).toHaveAttribute('src', 'data:image/png;base64,QR-card-token-1')
    // QR の中身（toDataURL の 1 つ目の引数）はトークンだけ
    expect(vi.mocked(QRCode.toDataURL).mock.calls[0][0]).toBe('card-token-1')
    // 有効期限（5 分後）の時:分（タイムゾーンに左右されないよう、画面と同じ方法で作る）
    const hhmm = new Date(Date.now() + 5 * MIN).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
    expect(screen.getByText(`有効期限 ${hhmm} まで`)).toBeInTheDocument()
    expect(screen.getByText('山田 花子')).toBeInTheDocument()
  })

  it('FE-MB-CARD-02 タブが隠れた状態で開くと発行せず、表示されたら発行する', async () => {
    visibility = 'hidden'
    renderCard()
    await advance(10 * MIN)
    expect(api.members.issueCardToken).not.toHaveBeenCalled()
    expect(qrImage()).toBeNull()
    await setVisibility('visible')
    expect(api.members.issueCardToken).toHaveBeenCalledTimes(1)
    expect(qrImage()).not.toBeNull()
  })

  it('FE-MB-CARD-03 4 分ごとに作り直す（4 分の直前は 1 回のまま）', async () => {
    renderCard()
    await advance(0)
    await advance(4 * MIN - 1000)
    expect(api.members.issueCardToken).toHaveBeenCalledTimes(1)
    await advance(1000)
    expect(api.members.issueCardToken).toHaveBeenCalledTimes(2)
    expect(qrImage()).toHaveAttribute('src', 'data:image/png;base64,QR-card-token-2')
    await advance(4 * MIN)
    expect(api.members.issueCardToken).toHaveBeenCalledTimes(3)
  })

  it('FE-MB-CARD-04 タブが隠れている間は作り直さない', async () => {
    renderCard()
    await advance(0)
    await setVisibility('hidden')
    await advance(20 * MIN)
    expect(api.members.issueCardToken).toHaveBeenCalledTimes(1)
  })

  it('FE-MB-CARD-05 隠れてから戻った直後に再発行が失敗しても、表示中の QR は有効期限が来たら隠れる', async () => {
    renderCard()
    await advance(0)
    // 1. 1 分後に隠れて、期限の 30 秒前（4 分 30 秒）に戻る
    await advance(1 * MIN)
    await setVisibility('hidden')
    await advance(3.5 * MIN)
    // 2. 戻ったときの再発行は通信の障害で失敗する
    vi.mocked(api.members.issueCardToken).mockRejectedValue(new ApiError(503, '503', null))
    await setVisibility('visible')
    expect(api.members.issueCardToken).toHaveBeenCalledTimes(2)
    // 失敗の文言は出るが、期限内の QR はまだ出ている
    expect(screen.getByText('いまは会員情報を確認できません。時間をおいてもう一度お試しください。')).toBeInTheDocument()
    expect(qrImage()).not.toBeNull()
    // 3. 期限（残り 30 秒）が来たら QR は隠れ、「有効期限が切れました」と「表示し直す」が出る
    await advance(30_000)
    expect(qrImage()).toBeNull()
    expect(screen.getByText('有効期限が切れました')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '表示し直す' })).toBeInTheDocument()
  })

  it('FE-MB-CARD-06 期限切れのあと「表示し直す」を押すと発行し直して QR が出る', async () => {
    renderCard()
    await advance(0)
    vi.mocked(api.members.issueCardToken).mockRejectedValueOnce(new ApiError(429, '429', null))
    await advance(4 * MIN)
    await advance(1 * MIN)
    expect(qrImage()).toBeNull()
    vi.mocked(api.members.issueCardToken).mockImplementation(async () => okToken())
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '表示し直す' }))
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(qrImage()).not.toBeNull()
  })

  it('FE-MB-CARD-07 最初の発行が 403 member_withdrawn なら退会済みの案内を出し、その後は発行しない', async () => {
    vi.mocked(api.members.issueCardToken).mockRejectedValue(new ApiError(403, '403', { code: 'member_withdrawn', message: '退会済み' }))
    renderCard()
    await advance(0)
    expect(screen.getByText('このアカウントは退会済みのため、会員証を表示できません。')).toBeInTheDocument()
    expect(qrImage()).toBeNull()
    await advance(20 * MIN)
    await setVisibility('hidden')
    await setVisibility('visible')
    expect(api.members.issueCardToken).toHaveBeenCalledTimes(1)
  })

  it('FE-MB-CARD-08 作り直しで 403 member_withdrawn になると、表示中の QR を消して作り直しを止める', async () => {
    renderCard()
    await advance(0)
    expect(qrImage()).not.toBeNull()
    vi.mocked(api.members.issueCardToken).mockRejectedValue(new ApiError(403, '403', { code: 'member_withdrawn', message: '退会済み' }))
    await advance(4 * MIN)
    expect(qrImage()).toBeNull()
    expect(screen.getByText('このアカウントは退会済みのため、会員証を表示できません。')).toBeInTheDocument()
    await advance(20 * MIN)
    expect(api.members.issueCardToken).toHaveBeenCalledTimes(2)
  })
})
