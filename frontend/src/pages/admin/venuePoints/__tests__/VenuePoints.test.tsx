/**
 * 会場ポイントの画面（pages/admin/venuePoints/VenuePoints.tsx）のテスト
 * - 状態の移り変わり: 読み取り → 確認 → 金額 → 確認ダイアログ → 付与 → 完了
 * - エラーごとの案内（token_invalid・token_used・rate_changed・daily_limit）
 * - operation_id は、結果が分からないときの再送で同じ・新しい付与の操作で変わる
 * - 50,000 円以上の追加の確認の文、blocked のとき付与できないこと
 * - トークンが URL・localStorage・コンソールに出ないこと
 * - 5 分で読み取った情報を消す、完了後 10 秒で名前と残高を消す
 * - 付与の一覧と取り消し
 * カメラの読み取りの部品（QrCameraScanner）は、読み取りのボタンに置き換える。API は本番に接続しないようモックにする
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { api, ApiError, type VenueGrantListItem, type VenueResolveResult } from '../../../../lib/api/api'
import VenuePoints from '../VenuePoints'

// カメラの部品の代わり: 「読み取る」を押すと、テスト用のトークンを渡す
vi.mock('../../../../components/admin/QrCameraScanner', () => ({
  default: ({ onDetect, onClose }: { onDetect: (t: string) => void; onClose: () => void }) => (
    <div>
      <button type="button" onClick={() => onDetect('T'.repeat(43))}>読み取りの代わり</button>
      <button type="button" onClick={onClose}>カメラを閉じる</button>
    </div>
  ),
}))
vi.mock('../../../../lib/api/api', async (importActual) => {
  const actual = await importActual<typeof import('../../../../lib/api/api')>()
  return { ...actual, api: { venuePoints: { resolve: vi.fn(), grant: vi.fn(), revoke: vi.fn(), list: vi.fn() } } }
})

/** テスト用のトークン */
const TOKEN = 'T'.repeat(43)
/** 既定の確認の応答（付与率 1%・付与できる・直近の付与なし） */
const RESOLVED: VenueResolveResult = {
  display_name: '山＊＊', balance: 500, ttl_seconds: 240, enabled: true, rate_bp: 100, min_amount_yen: 100, max_amount_yen: 100000,
  grantable: true, blocked_reason: null, blocked_message: null, recent: [],
}
/** 一覧の 1 件 */
const ITEM: VenueGrantListItem = {
  id: 'g-1', display_name: '山＊＊', member_withdrawn: false, amount_yen: 3000, rate_bp: 100, points: 30, actor_id: 'a1', by_me: true,
  event_id: null, created_at: '2026-12-23T05:00:00Z', revoked: false, revoked_at: null, revoked_by: null, revoke_reason: null, revocable: true,
}

/** window.confirm のスパイ */
let confirmSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  vi.mocked(api.venuePoints.resolve).mockReset().mockResolvedValue(RESOLVED)
  vi.mocked(api.venuePoints.grant).mockReset().mockResolvedValue({ result: 'applied', points: 30, balance: 530, grant_id: 'g-1', display_name: '山＊＊' })
  vi.mocked(api.venuePoints.revoke).mockReset().mockResolvedValue({ result: 'revoked', points_revoked: 30, balance: 500 })
  vi.mocked(api.venuePoints.list).mockReset().mockResolvedValue({ items: [], page: 1, page_size: 20, has_more: false })
  confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
})
afterEach(() => { confirmSpy.mockRestore(); vi.useRealTimers() })

/**
 * 画面を開いて、読み取りから確認の表示まで進める
 * @returns なし
 */
async function scanToReady() {
  render(<VenuePoints />)
  fireEvent.click(screen.getByRole('button', { name: 'QR を読み取る' }))
  fireEvent.click(screen.getByRole('button', { name: '読み取りの代わり' }))
  await screen.findByLabelText(/購入金額/)
}

/**
 * 金額を入れて「ポイントを付与する」を押す
 * @param amount - 金額の文字
 * @returns なし
 */
async function enterAndGrant(amount: string) {
  fireEvent.change(screen.getByLabelText(/購入金額/), { target: { value: amount } })
  fireEvent.click(screen.getByRole('button', { name: 'ポイントを付与する' }))
}

describe('読み取りから付与まで', () => {
  it('読み取り → 確認（お名前・残高・残り秒数）→ 金額 → ポイント表示 → ダイアログ → 付与 → 完了', async () => {
    await scanToReady()
    expect(api.venuePoints.resolve).toHaveBeenCalledWith(TOKEN)
    expect(screen.getByText('山＊＊')).toBeInTheDocument()
    expect(screen.getByText('500 ポイント')).toBeInTheDocument()
    expect(screen.getByText('240 秒')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText(/購入金額/), { target: { value: '3050' } })
    expect(screen.getByText('30 ポイント')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'ポイントを付与する' }))
    expect(confirmSpy).toHaveBeenCalledTimes(1)
    const text = String(confirmSpy.mock.calls[0][0])
    expect(text).toContain('山＊＊')
    expect(text).toContain('3,050 円')
    expect(text).toContain('30 ポイント')
    expect(text).not.toContain('もう一度ご確認ください')
    expect(await screen.findByText('30 ポイントを付与しました（残高 530）')).toBeInTheDocument()
    expect(api.venuePoints.grant).toHaveBeenCalledWith(expect.objectContaining({ token: TOKEN, amount_yen: 3050, expected_points: 30 }))
    // 名前と残高は確認の表示から消えている
    expect(screen.queryByText('山＊＊')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '次のお客様を読み取る' })).toBeInTheDocument()
  })

  it('50,000 円以上は確認ダイアログに「金額に間違いがないか、もう一度ご確認ください」が加わる', async () => {
    await scanToReady()
    await enterAndGrant('50000')
    expect(String(confirmSpy.mock.calls[0][0])).toContain('金額に間違いがないか、もう一度ご確認ください')
  })

  it('確認ダイアログで「いいえ」なら付与を送らない', async () => {
    confirmSpy.mockReturnValue(false)
    await scanToReady()
    await enterAndGrant('1000')
    expect(api.venuePoints.grant).not.toHaveBeenCalled()
  })

  it('金額が正しくない（全角・0・100001）と付与のボタンが押せない', async () => {
    await scanToReady()
    const button = screen.getByRole('button', { name: 'ポイントを付与する' })
    for (const v of ['１０００', '0', '100001', '12.5']) {
      fireEvent.change(screen.getByLabelText(/購入金額/), { target: { value: v } })
      expect(button).toBeDisabled()
    }
  })

  it('完了の 10 秒後に残高が画面から消える', async () => {
    vi.useFakeTimers()
    render(<VenuePoints />)
    fireEvent.click(screen.getByRole('button', { name: 'QR を読み取る' }))
    fireEvent.click(screen.getByRole('button', { name: '読み取りの代わり' }))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    fireEvent.change(screen.getByLabelText(/購入金額/), { target: { value: '3000' } })
    fireEvent.click(screen.getByRole('button', { name: 'ポイントを付与する' }))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(screen.getByText('30 ポイントを付与しました（残高 530）')).toBeInTheDocument()
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
    expect(screen.getByText('30 ポイントを付与しました')).toBeInTheDocument()
    expect(screen.queryByText(/残高 530/)).not.toBeInTheDocument()
  })

  it('5 分操作がなければ読み取った情報を消して、読み取り前に戻る', async () => {
    vi.useFakeTimers()
    render(<VenuePoints />)
    fireEvent.click(screen.getByRole('button', { name: 'QR を読み取る' }))
    fireEvent.click(screen.getByRole('button', { name: '読み取りの代わり' }))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(screen.getByText('山＊＊')).toBeInTheDocument()
    await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 100) })
    expect(screen.queryByText('山＊＊')).not.toBeInTheDocument()
    expect(screen.getByText(/しばらく操作がなかった/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'QR を読み取る' })).toBeInTheDocument()
  })
})

describe('確認の表示', () => {
  it('結果が分からない（unknown）状態では 5 分たっても消えず、同じ operation_id で再送できる。案内文も出る', async () => {
    vi.mocked(api.venuePoints.grant).mockRejectedValueOnce(new TypeError('Failed to fetch'))
    vi.useFakeTimers()
    render(<VenuePoints />)
    fireEvent.click(screen.getByRole('button', { name: 'QR を読み取る' }))
    fireEvent.click(screen.getByRole('button', { name: '読み取りの代わり' }))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    fireEvent.change(screen.getByLabelText(/購入金額/), { target: { value: '1000' } })
    fireEvent.click(screen.getByRole('button', { name: 'ポイントを付与する' }))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(screen.getByText(/付与の一覧で付与されたかを確かめてから、QR を読み直してください/)).toBeInTheDocument()
    await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 100) })
    expect(screen.queryByText(/しばらく操作がなかった/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '同じ内容で再送する' }))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(api.venuePoints.grant).toHaveBeenCalledTimes(2)
    const [first, second] = vi.mocked(api.venuePoints.grant).mock.calls.map((c) => c[0])
    expect(second.operation_id).toBe(first.operation_id)
  })

  it('付与の結果の balance が null（退会済みの会員の duplicate）でも、残高なしで完了を表示する', async () => {
    vi.mocked(api.venuePoints.grant).mockResolvedValue({ result: 'duplicate', points: 30, balance: null, grant_id: 'g-1', display_name: '山＊＊' })
    await scanToReady()
    await enterAndGrant('3000')
    expect(await screen.findByText('この操作はすでに処理済みでした。30 ポイントを付与しました')).toBeInTheDocument()
  })

  it('直近に付与があれば警告を出す', async () => {
    vi.mocked(api.venuePoints.resolve).mockResolvedValue({ ...RESOLVED, recent: [{ created_at: '2026-12-23T05:00:00Z', amount_yen: 2000, points: 20, revoked: false }] })
    await scanToReady()
    expect(screen.getByText('直近に付与があります。二重付与に注意してください。')).toBeInTheDocument()
  })

  it('blocked_reason があれば blocked_message を出し、金額の入力も付与のボタンも出さない', async () => {
    vi.mocked(api.venuePoints.resolve).mockResolvedValue({ ...RESOLVED, grantable: false, blocked_reason: 'target_admin', blocked_message: '管理者のアカウントにはポイントを付与できません。' })
    render(<VenuePoints />)
    fireEvent.click(screen.getByRole('button', { name: 'QR を読み取る' }))
    fireEvent.click(screen.getByRole('button', { name: '読み取りの代わり' }))
    expect(await screen.findByText('管理者のアカウントにはポイントを付与できません。')).toBeInTheDocument()
    expect(screen.queryByLabelText(/購入金額/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'ポイントを付与する' })).not.toBeInTheDocument()
  })

  it('zero_points は「付与率が 0% のため付与できません」を出し、入力も付与のボタンも出さない', async () => {
    vi.mocked(api.venuePoints.resolve).mockResolvedValue({ ...RESOLVED, rate_bp: 0, min_amount_yen: null, grantable: false, blocked_reason: 'zero_points', blocked_message: 'x' })
    render(<VenuePoints />)
    fireEvent.click(screen.getByRole('button', { name: 'QR を読み取る' }))
    fireEvent.click(screen.getByRole('button', { name: '読み取りの代わり' }))
    expect(await screen.findByText('付与率が 0% のため付与できません。')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'ポイントを付与する' })).not.toBeInTheDocument()
  })

  it('金額が min_amount_yen 未満なら、案内を出して付与のボタンを無効にする', async () => {
    await scanToReady()
    fireEvent.change(screen.getByLabelText(/購入金額/), { target: { value: '99' } })
    expect(screen.getByText('この金額では付与ポイントが 0 になります（100 円以上）')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'ポイントを付与する' })).toBeDisabled()
    fireEvent.change(screen.getByLabelText(/購入金額/), { target: { value: '100' } })
    expect(screen.getByRole('button', { name: 'ポイントを付与する' })).toBeEnabled()
  })

  it('確認の失敗（token_invalid）は案内を出して読み取り前に戻る', async () => {
    vi.mocked(api.venuePoints.resolve).mockRejectedValue(new ApiError(409, '409', { code: 'token_invalid', message: 'x' }))
    render(<VenuePoints />)
    fireEvent.click(screen.getByRole('button', { name: 'QR を読み取る' }))
    fireEvent.click(screen.getByRole('button', { name: '読み取りの代わり' }))
    expect(await screen.findByText(/QR の有効期限が切れたか、すでに使われました/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'QR を読み取る' })).toBeInTheDocument()
  })
})

describe('付与のエラー', () => {
  it('token_used は読み取り前に戻り、「もう一度読み取ってください」と案内する', async () => {
    vi.mocked(api.venuePoints.grant).mockRejectedValue(new ApiError(409, '409', { code: 'token_used', message: 'x' }))
    await scanToReady()
    await enterAndGrant('1000')
    expect(await screen.findByText(/QR の有効期限が切れたか、すでに使われました。お客様の画面の QR を、もう一度読み取ってください。/)).toBeInTheDocument()
    expect(screen.queryByLabelText(/購入金額/)).not.toBeInTheDocument()
  })

  it('rate_changed は確認をやり直し、新しい付与率でポイントを表示し直す', async () => {
    vi.mocked(api.venuePoints.grant).mockRejectedValueOnce(new ApiError(409, '409', { code: 'rate_changed', message: 'x' }))
    await scanToReady()
    vi.mocked(api.venuePoints.resolve).mockResolvedValue({ ...RESOLVED, rate_bp: 200 })
    fireEvent.change(screen.getByLabelText(/購入金額/), { target: { value: '1000' } })
    fireEvent.click(screen.getByRole('button', { name: 'ポイントを付与する' }))
    expect(await screen.findByText('付与率が変わりました。もう一度金額を確認してください。')).toBeInTheDocument()
    await waitFor(() => expect(api.venuePoints.resolve).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByText('20 ポイント')).toBeInTheDocument())
  })

  it('daily_limit は 1 日の上限の案内を出し、入力に戻る', async () => {
    vi.mocked(api.venuePoints.grant).mockRejectedValue(new ApiError(409, '409', { code: 'daily_limit', message: 'x' }))
    await scanToReady()
    await enterAndGrant('1000')
    expect(await screen.findByText(/1 日の上限/)).toBeInTheDocument()
    expect(screen.getByLabelText(/購入金額/)).toBeInTheDocument()
  })
})

describe('zero_points', () => {
  it('zero_points は「付与されるポイントが 0 になります」と案内して入力に戻る', async () => {
    vi.mocked(api.venuePoints.grant).mockRejectedValue(new ApiError(400, '400', { code: 'zero_points', message: 'x' }))
    await scanToReady()
    await enterAndGrant('1000')
    expect(await screen.findByText('この金額では付与されるポイントが 0 になります。')).toBeInTheDocument()
    expect(screen.getByLabelText(/購入金額/)).toBeInTheDocument()
  })
})

describe('operation_id', () => {
  it('通信が切れて結果が分からないときは、同じ operation_id・同じ内容で再送する', async () => {
    vi.mocked(api.venuePoints.grant).mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await scanToReady()
    await enterAndGrant('1000')
    fireEvent.click(await screen.findByRole('button', { name: '同じ内容で再送する' }))
    expect(await screen.findByText('30 ポイントを付与しました（残高 530）')).toBeInTheDocument()
    expect(api.venuePoints.grant).toHaveBeenCalledTimes(2)
    const [first, second] = vi.mocked(api.venuePoints.grant).mock.calls.map((c) => c[0])
    expect(second.operation_id).toBe(first.operation_id)
    expect(second.amount_yen).toBe(first.amount_yen)
    expect(second.token).toBe(first.token)
  })

  it('新しい付与の操作では operation_id が変わる', async () => {
    vi.mocked(api.venuePoints.grant).mockRejectedValueOnce(new ApiError(409, '409', { code: 'daily_limit', message: 'x' }))
    await scanToReady()
    await enterAndGrant('1000')
    await screen.findByText(/1 日の上限/)
    fireEvent.click(screen.getByRole('button', { name: 'ポイントを付与する' }))
    await screen.findByText(/ポイントを付与しました/)
    const [first, second] = vi.mocked(api.venuePoints.grant).mock.calls.map((c) => c[0])
    expect(first.operation_id).toMatch(/^[0-9a-f-]{36}$/)
    expect(second.operation_id).not.toBe(first.operation_id)
  })
})

describe('トークンの扱い', () => {
  it('トークンは URL・localStorage・sessionStorage・コンソールに出ない', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}))
    await scanToReady()
    await enterAndGrant('1000')
    await screen.findByText(/ポイントを付与しました/)
    expect(window.location.href).not.toContain(TOKEN)
    expect(JSON.stringify({ ...localStorage })).not.toContain(TOKEN)
    expect(JSON.stringify({ ...sessionStorage })).not.toContain(TOKEN)
    for (const s of spies) { expect(JSON.stringify(s.mock.calls)).not.toContain(TOKEN); s.mockRestore() }
    expect(document.body.textContent).not.toContain(TOKEN)
  })
})

describe('付与の一覧と取り消し', () => {
  it('一覧に名前・金額・ポイント・「自分」・取り消し済みを出し、「もっと見る」で次のページを足す', async () => {
    vi.mocked(api.venuePoints.list)
      .mockResolvedValueOnce({ items: [ITEM, { ...ITEM, id: 'g-2', amount_yen: 500, points: 5, by_me: false, revoked: true, revocable: false, revoke_reason: '金額の間違い' }], page: 1, page_size: 20, has_more: true })
      .mockResolvedValueOnce({ items: [{ ...ITEM, id: 'g-3', amount_yen: 700, points: 7 }], page: 2, page_size: 20, has_more: false })
    render(<VenuePoints />)
    expect(await screen.findByText(/3,000 円 → 30 ポイント/)).toBeInTheDocument()
    expect(screen.getByText(/操作: 自分/)).toBeInTheDocument()
    expect(screen.getByText(/操作: 他の管理者/)).toBeInTheDocument()
    expect(screen.getByText('取り消し済み')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'もっと見る' }))
    expect(await screen.findByText(/700 円 → 7 ポイント/)).toBeInTheDocument()
    expect(api.venuePoints.list).toHaveBeenLastCalledWith(2)
    expect(screen.queryByRole('button', { name: 'もっと見る' })).not.toBeInTheDocument()
  })

  it('「もっと見る」で同じ id の行が返っても、重複して出さない', async () => {
    vi.mocked(api.venuePoints.list)
      .mockResolvedValueOnce({ items: [ITEM], page: 1, page_size: 20, has_more: true })
      .mockResolvedValueOnce({ items: [ITEM, { ...ITEM, id: 'g-9', amount_yen: 900, points: 9 }], page: 2, page_size: 20, has_more: false })
    render(<VenuePoints />)
    await screen.findByText(/3,000 円 → 30 ポイント/)
    fireEvent.click(screen.getByRole('button', { name: 'もっと見る' }))
    expect(await screen.findByText(/900 円 → 9 ポイント/)).toBeInTheDocument()
    expect(screen.getAllByText(/3,000 円 → 30 ポイント/)).toHaveLength(1)
  })

  it('取り消せない行には「取り消す」を出さない。取り消せる行は理由が必須で、個人情報の注意と確認ダイアログのあと revoke を呼ぶ', async () => {
    vi.mocked(api.venuePoints.list).mockResolvedValue({ items: [ITEM, { ...ITEM, id: 'g-9', amount_yen: 800, points: 8, revocable: false }], page: 1, page_size: 20, has_more: false })
    render(<VenuePoints />)
    await screen.findByText(/3,000 円 → 30 ポイント/)
    expect(screen.getAllByRole('button', { name: '取り消す' })).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: '取り消す' }))
    expect(screen.getByText(/個人情報は書かないでください/)).toBeInTheDocument()
    const confirmButton = screen.getByRole('button', { name: '取り消しを確定する' })
    expect(confirmButton).toBeDisabled()
    fireEvent.change(screen.getByLabelText(/取り消しの理由/), { target: { value: '金額の入力ミス' } })
    fireEvent.click(confirmButton)
    expect(confirmSpy).toHaveBeenCalled()
    await waitFor(() => expect(api.venuePoints.revoke).toHaveBeenCalledWith('g-1', '金額の入力ミス'))
    expect(await screen.findByText('30 ポイントを取り消しました（残高 500）。')).toBeInTheDocument()
  })

  it('revoke_expired は「付与から 24 時間を過ぎたため取り消せません。会員詳細の手動調整を使ってください」', async () => {
    vi.mocked(api.venuePoints.list).mockResolvedValue({ items: [ITEM], page: 1, page_size: 20, has_more: false })
    vi.mocked(api.venuePoints.revoke).mockRejectedValue(new ApiError(409, '409', { code: 'revoke_expired', message: 'x' }))
    render(<VenuePoints />)
    await screen.findByText(/3,000 円 → 30 ポイント/)
    fireEvent.click(screen.getByRole('button', { name: '取り消す' }))
    fireEvent.change(screen.getByLabelText(/取り消しの理由/), { target: { value: '間違い' } })
    fireEvent.click(screen.getByRole('button', { name: '取り消しを確定する' }))
    const alert = await screen.findByText('付与から 24 時間を過ぎたため取り消せません。会員詳細の手動調整を使ってください。')
    expect(within(alert.closest('li') as HTMLElement).getByRole('button', { name: '取り消しを確定する' })).toBeInTheDocument()
  })
})
