/**
 * 会員証の画面（pages/member/MemberCard.tsx）のテスト
 * - 表示している間だけ発行する（タブが隠れているときは発行せず、表示されたら発行する）
 * - 4 分ごとに作り直す。タブが隠れている間は作り直さない
 * - タブが隠れてから戻った直後に再発行が失敗しても、表示中の QR は有効期限が来たら隠れる
 * - 403 member_withdrawn で発行を止め、退会済みの案内を出す（その後は作り直さない）
 * - QR の中身は発行されたトークンだけ（名前・会員 ID は入れない）
 * - ポイントを使う選択: スイッチが ON のときだけ出す・100 ポイント単位・残高 100 未満は選べない・選んだ量を発行の本文に送る・
 *   使用つきは「◯◯ポイント使用の QR（有効 2 分）」と残り秒数を出し、自動では作り直さない（120 秒で隠れて選択が 0 に戻り案内が出る。
 *   付与のみの更新は続く）・「使わない」に戻したときの発行の失敗は 2 回までやり直し、尽きたら QR を隠してエラー・
 *   使用に関わるエラーの文言（日英）・発行の途中で量を変えたら古い結果を捨てる
 *
 * api.members.issueCardToken・api.members.points と QR の画像を作る qrcode はモックにする（本番・外部には接続しない）。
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
  return { ...actual, api: { members: { issueCardToken: vi.fn(), points: vi.fn() } } }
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
 * 成功の発行の応答を作る（付与のみは有効期限 5 分、使用つきは 2 分）
 * @param use - 使用ポイント（省略は 0）
 * @returns 発行の応答
 */
function okToken(use = 0) {
  issued += 1
  /** 有効期限までの秒数 */
  const ttl = use > 0 ? 120 : 300
  return { token: `card-token-${issued}`, expires_at: new Date(Date.now() + ttl * 1000).toISOString(), ttl_seconds: ttl, use_points: use }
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
  vi.mocked(api.members.issueCardToken).mockReset().mockImplementation(async (use?: number) => okToken(use ?? 0))
  // 既定はポイント機能 OFF（選択は出ない）
  vi.mocked(api.members.points).mockReset().mockResolvedValue({ balance: 0, expires_at: null, enabled: false })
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
    vi.mocked(api.members.issueCardToken).mockImplementation(async (use?: number) => okToken(use ?? 0))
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

/** 使うポイントの選択欄 */
const useSelect = () => screen.queryByLabelText(/ポイントを使う|Use points/) as HTMLSelectElement | null

/**
 * 使うポイントを選び、発行が終わるまで進める
 * @param value - 選ぶ使用ポイント
 * @returns 終わったら解決する Promise
 */
async function chooseUse(value: number) {
  await act(async () => {
    fireEvent.change(useSelect() as HTMLSelectElement, { target: { value: String(value) } })
    await vi.advanceTimersByTimeAsync(0)
  })
}

describe('ポイントを使う選択', () => {
  it('FE-MB-CARD-09 スイッチが OFF なら選択を出さず、付与のみ（use_points 0）で発行する', async () => {
    renderCard()
    await advance(0)
    expect(useSelect()).toBeNull()
    expect(api.members.issueCardToken).toHaveBeenCalledWith(0)
    expect(screen.queryByTestId('card-use-heading')).toBeNull()
  })

  it('FE-MB-CARD-10 ON なら「使わない（付与のみ）」が既定で、100 ポイント単位の選択肢を残高まで出す', async () => {
    vi.mocked(api.members.points).mockResolvedValue({ balance: 350, expires_at: null, enabled: true })
    renderCard()
    await advance(0)
    const select = useSelect() as HTMLSelectElement
    expect(select).not.toBeNull()
    expect(select.value).toBe('0')
    expect(Array.from(select.options).map((o) => o.textContent)).toEqual(['使わない（付与のみ）', '100 ポイント使う', '200 ポイント使う', '300 ポイント使う'])
    expect(screen.getByText('残高 350 ポイント。100 ポイント単位で使えます。')).toBeInTheDocument()
  })

  it('FE-MB-CARD-11 残高が 100 未満なら選べない旨を出し、選択欄を無効にする', async () => {
    vi.mocked(api.members.points).mockResolvedValue({ balance: 80, expires_at: null, enabled: true })
    renderCard()
    await advance(0)
    expect(useSelect()).toBeDisabled()
    expect(screen.getByText('残高 80 ポイント。100 ポイント未満のため、ポイントは使えません。')).toBeInTheDocument()
  })

  it('FE-MB-CARD-12 200 を選ぶと use_points 200 で発行し直し、「200 ポイント使用の QR（有効 2 分）」と残り秒数を出す', async () => {
    vi.mocked(api.members.points).mockResolvedValue({ balance: 350, expires_at: null, enabled: true })
    renderCard()
    await advance(0)
    await chooseUse(200)
    expect(api.members.issueCardToken).toHaveBeenLastCalledWith(200)
    expect(qrImage()).toHaveAttribute('src', 'data:image/png;base64,QR-card-token-2')
    expect(screen.getByTestId('card-use-heading')).toHaveTextContent('200 ポイント使用の QR（有効 2 分）')
    expect(screen.getByText(/（残り 120 秒）/)).toBeInTheDocument()
    await advance(1000)
    expect(screen.getByText(/（残り 119 秒）/)).toBeInTheDocument()
  })

  it('FE-MB-CARD-13 使用つきは自動で作り直さない（90 秒・100 秒たっても発行は増えず、同じ QR のまま）', async () => {
    vi.mocked(api.members.points).mockResolvedValue({ balance: 350, expires_at: null, enabled: true })
    renderCard()
    await advance(0)
    await chooseUse(100)
    expect(api.members.issueCardToken).toHaveBeenCalledTimes(2)
    await advance(100_000)
    expect(api.members.issueCardToken).toHaveBeenCalledTimes(2)
    expect(qrImage()).toHaveAttribute('src', 'data:image/png;base64,QR-card-token-2')
    // 量を選び直すたびに新しく発行する（同じ量に戻しても発行する）。「使わない」に戻すと付与のみで発行し、見出しは消える
    await chooseUse(200)
    expect(api.members.issueCardToken).toHaveBeenCalledTimes(3)
    await chooseUse(100)
    expect(api.members.issueCardToken).toHaveBeenCalledTimes(4)
    await chooseUse(0)
    expect(api.members.issueCardToken).toHaveBeenLastCalledWith(0)
    expect(screen.queryByTestId('card-use-heading')).toBeNull()
  })

  it('FE-MB-CARD-14 使用つきの QR は 120 秒で隠れ、選択は「使わない」に戻って案内が出る。付与のみの QR が発行され、以降は更新が続く', async () => {
    vi.mocked(api.members.points).mockResolvedValue({ balance: 350, expires_at: null, enabled: true })
    renderCard()
    await advance(0)
    await chooseUse(100)
    expect(api.members.issueCardToken).toHaveBeenCalledTimes(2)
    await advance(119_000)
    expect(qrImage()).toHaveAttribute('src', 'data:image/png;base64,QR-card-token-2')
    expect(api.members.issueCardToken).toHaveBeenCalledTimes(2)
    // 120 秒で隠れ、選択は 0 に戻り、案内が出て、付与のみの QR が発行される
    await advance(1000)
    expect(api.members.issueCardToken).toHaveBeenCalledTimes(3)
    expect(api.members.issueCardToken).toHaveBeenLastCalledWith(0)
    expect((useSelect() as HTMLSelectElement).value).toBe('0')
    expect(screen.getByText('使用つきの QR は 2 分で消えます。もう一度使うときは、ポイントの量を選び直してください。')).toBeInTheDocument()
    expect(screen.queryByTestId('card-use-heading')).toBeNull()
    expect(qrImage()).toHaveAttribute('src', 'data:image/png;base64,QR-card-token-3')
    // 付与のみの QR は 4 分ごとの更新が続く
    await advance(4 * MIN)
    expect(api.members.issueCardToken).toHaveBeenCalledTimes(4)
    expect(api.members.issueCardToken).toHaveBeenLastCalledWith(0)
  })

  it('FE-MB-CARD-14b 使用つきの QR を出したままタブを隠して 120 秒以上たってから戻ると、隠して「使わない」に戻す', async () => {
    vi.mocked(api.members.points).mockResolvedValue({ balance: 350, expires_at: null, enabled: true })
    renderCard()
    await advance(0)
    await chooseUse(100)
    await setVisibility('hidden')
    await advance(5 * MIN)
    expect(api.members.issueCardToken).toHaveBeenCalledTimes(2)
    await setVisibility('visible')
    expect(api.members.issueCardToken).toHaveBeenCalledTimes(3)
    expect(api.members.issueCardToken).toHaveBeenLastCalledWith(0)
    expect((useSelect() as HTMLSelectElement).value).toBe('0')
  })

  it('FE-MB-CARD-14c 「使わない」に戻したときの発行が失敗したら、2 回まで自動でやり直し、成功すれば QR が出る', async () => {
    vi.mocked(api.members.points).mockResolvedValue({ balance: 350, expires_at: null, enabled: true })
    renderCard()
    await advance(0)
    await chooseUse(100)
    vi.mocked(api.members.issueCardToken).mockRejectedValueOnce(new ApiError(503, '503', null)).mockRejectedValueOnce(new ApiError(503, '503', null))
    await chooseUse(0)
    // 失敗の間は古い使用つきの QR を見せない
    expect(qrImage()).toBeNull()
    expect(api.members.issueCardToken).toHaveBeenCalledTimes(3)
    await advance(1500)
    expect(api.members.issueCardToken).toHaveBeenCalledTimes(4)
    expect(qrImage()).toBeNull()
    await advance(1500)
    expect(api.members.issueCardToken).toHaveBeenCalledTimes(5)
    expect(qrImage()).not.toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('FE-MB-CARD-14d 「使わない」に戻したあとのやり直しも失敗したら、QR を隠してエラーを出し、それ以上は自動で発行しない', async () => {
    vi.mocked(api.members.points).mockResolvedValue({ balance: 350, expires_at: null, enabled: true })
    renderCard()
    await advance(0)
    await chooseUse(100)
    vi.mocked(api.members.issueCardToken).mockRejectedValue(new ApiError(503, '503', null))
    await chooseUse(0)
    await advance(1500)
    await advance(1500)
    // 最初の 1 回 + やり直し 2 回
    expect(api.members.issueCardToken).toHaveBeenCalledTimes(5)
    expect(qrImage()).toBeNull()
    expect(screen.getByText('いまは会員情報を確認できません。時間をおいてもう一度お試しください。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '表示し直す' })).toBeInTheDocument()
    await advance(10 * MIN)
    expect(api.members.issueCardToken).toHaveBeenCalledTimes(5)
  })

  it('FE-MB-CARD-15 insufficient_balance なら QR を隠して文言を出し、残高を読み直して選択を「使わない」に戻す', async () => {
    vi.mocked(api.members.points).mockResolvedValue({ balance: 350, expires_at: null, enabled: true })
    renderCard()
    await advance(0)
    vi.mocked(api.members.issueCardToken).mockRejectedValueOnce(new ApiError(409, '409', { code: 'insufficient_balance', message: 'x' }))
    vi.mocked(api.members.points).mockResolvedValue({ balance: 150, expires_at: null, enabled: true })
    await chooseUse(300)
    expect(qrImage()).toBeNull()
    expect(screen.getByText('ポイントの残高が足りません。使うポイントを選び直してください。')).toBeInTheDocument()
    expect(api.members.points).toHaveBeenCalledTimes(2)
    expect((useSelect() as HTMLSelectElement).value).toBe('0')
    // 「表示し直す」で付与のみの QR が出る
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '表示し直す' }))
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(api.members.issueCardToken).toHaveBeenLastCalledWith(0)
    expect(qrImage()).not.toBeNull()
  })

  it.each([
    ['invalid_use_points', 400, '使うポイントは 100 ポイント単位で、残高の範囲で選んでください。'],
    ['points_disabled', 409, 'ポイント機能は現在使えません。「使わない（付与のみ）」で表示し直してください。'],
  ])('FE-MB-CARD-16 %s の文言を出して QR を隠す', async (code, status, message) => {
    vi.mocked(api.members.points).mockResolvedValue({ balance: 350, expires_at: null, enabled: true })
    renderCard()
    await advance(0)
    vi.mocked(api.members.issueCardToken).mockRejectedValueOnce(new ApiError(status, String(status), { code, message: 'x' }))
    await chooseUse(100)
    expect(qrImage()).toBeNull()
    expect(screen.getByText(message)).toBeInTheDocument()
  })

  it('FE-MB-CARD-17 英語表示では選択肢・見出し・エラーが英語になる', async () => {
    localStorage.setItem('site-lang', 'en')
    vi.mocked(api.members.points).mockResolvedValue({ balance: 250, expires_at: null, enabled: true })
    renderCard()
    await advance(0)
    expect(Array.from((useSelect() as HTMLSelectElement).options).map((o) => o.textContent)).toEqual(['Do not use (earn only)', 'Use 100 points', 'Use 200 points'])
    await chooseUse(200)
    expect(screen.getByTestId('card-use-heading')).toHaveTextContent('QR to use 200 points (valid for 2 min)')
    vi.mocked(api.members.issueCardToken).mockRejectedValueOnce(new ApiError(409, '409', { code: 'insufficient_balance', message: 'x' }))
    await chooseUse(100)
    expect(screen.getByText('Your point balance is not enough. Please choose the points to use again.')).toBeInTheDocument()
  })

  it('FE-MB-CARD-18 発行の途中で量を変えると、古い発行の結果は出さず、今の量で発行し直す', async () => {
    vi.mocked(api.members.points).mockResolvedValue({ balance: 350, expires_at: null, enabled: true })
    /** 最初の発行を止めておくための解決関数 */
    let release: (() => void) | null = null
    vi.mocked(api.members.issueCardToken).mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve(okToken(0)) }))
    renderCard()
    await advance(0)
    // 最初の発行（use 0）が終わる前に 200 を選ぶ（発行中なのでこの時点では送らない）
    await chooseUse(200)
    expect(api.members.issueCardToken).toHaveBeenCalledTimes(1)
    // 最初の発行が終わると、その結果は捨てて 200 で発行し直す
    await act(async () => { release?.(); await vi.advanceTimersByTimeAsync(0) })
    expect(api.members.issueCardToken).toHaveBeenCalledTimes(2)
    expect(api.members.issueCardToken).toHaveBeenLastCalledWith(200)
    expect(qrImage()).toHaveAttribute('src', 'data:image/png;base64,QR-card-token-2')
    expect(screen.getByTestId('card-use-heading')).toHaveTextContent('200 ポイント使用の QR')
  })
})
