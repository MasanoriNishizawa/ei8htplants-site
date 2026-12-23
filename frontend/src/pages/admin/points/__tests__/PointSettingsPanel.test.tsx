/**
 * 管理画面のポイント設定（pages/admin/points/PointSettingsPanel.tsx）のテスト
 * - 設定（スイッチ・付与率・確保したままの件数・変更履歴）を表示する。読み込みの失敗
 * - 付与率は % で入力し、rate_bp（100 = 1%）に直して PUT に rate_bp だけを送る。0〜10 の範囲・小数第 2 位まで・半角
 * - 現在と同じ値は保存できない。確認ダイアログで「いいえ」なら送らない
 * - スイッチは enabled だけを送る。OFF にするとき held_count が 0 でなければ警告つきの確認を出す
 * - 更新の失敗（409 などの code の文言）と、OFF の警告の表示
 * - ポイントの概要（会場での付与の合計・会場での使用の合計・マイナスの会員）
 * api.adminPoints はモックにして本番には接続しない
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { api, ApiError, type PointSettings as PointSettingsData } from '../../../../lib/api/api'
import PointSettingsPanel from '../PointSettingsPanel'

// ポイント設定の API だけを置き換える（ApiError などはそのまま使う）
vi.mock('../../../../lib/api/api', async (importActual) => {
  const actual = await importActual<typeof import('../../../../lib/api/api')>()
  return { ...actual, api: { adminPoints: { getSettings: vi.fn(), getSummary: vi.fn(), updateSettings: vi.fn() } } }
})

/** 既定の設定（ON・1%・確保なし・履歴 1 件） */
const SETTINGS: PointSettingsData = {
  enabled: true, rate_bp: 100, updated_at: '2026-12-20T03:00:00Z', updated_by: 'admin-1', held_count: 0,
  history: [{ rate_bp: 100, enabled: true, changed_by: 'admin-1', changed_at: '2026-12-20T03:00:00Z' }],
}

/** 既定の概要 */
const SUMMARY = {
  members_with_balance: 12, total_balance: 3400, expiring_30d: { members: 2, points: 150 },
  venue_total_granted: 500, venue_total_amount_yen: 50000, venue_total_used: 1200, negative_members: 0,
}

/** window.confirm のスパイ（既定は「はい」） */
let confirmSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  vi.mocked(api.adminPoints.getSettings).mockReset().mockResolvedValue(SETTINGS)
  vi.mocked(api.adminPoints.getSummary).mockReset().mockResolvedValue(SUMMARY)
  vi.mocked(api.adminPoints.updateSettings).mockReset().mockResolvedValue({ enabled: true, rate_bp: 100, held_count: 0, warning: null })
  confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
})
afterEach(() => { confirmSpy.mockRestore() })

/**
 * 画面を開いて、設定の読み込みを待つ
 * @returns なし
 */
async function openSettings() {
  render(<PointSettingsPanel />)
  await screen.findByText('ポイント機能のスイッチ')
}

/** 付与率の入力欄 */
const rateInput = () => screen.getByLabelText('付与率（%）') as HTMLInputElement

describe('ポイント設定の表示', () => {
  it('スイッチの状態・付与率・確保したままの件数・変更履歴を出す', async () => {
    await openSettings()
    expect(screen.getByText('ON', { selector: 'strong' })).toBeInTheDocument()
    expect(rateInput()).toHaveValue('1')
    expect(screen.getByText(/確保したままの件数: 0 件/)).toBeInTheDocument()
    const table = screen.getAllByRole('table')[1]
    expect(within(table).getByText('1%')).toBeInTheDocument()
    expect(within(table).getByText('admin-1')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'OFF にする' })).toBeInTheDocument()
  })

  it('スイッチが OFF のときは「ON にする」ボタンになる。履歴が空なら「履歴はありません。」', async () => {
    vi.mocked(api.adminPoints.getSettings).mockResolvedValue({ ...SETTINGS, enabled: false, history: [], updated_at: null, updated_by: null })
    await openSettings()
    expect(screen.getByRole('button', { name: 'ON にする' })).toBeInTheDocument()
    expect(screen.getByText('履歴はありません。')).toBeInTheDocument()
    expect(screen.getByText(/更新の記録なし/)).toBeInTheDocument()
  })

  it('読み込みに失敗したらエラーを出す', async () => {
    vi.mocked(api.adminPoints.getSettings).mockRejectedValue(new ApiError(403, '403', null))
    render(<PointSettingsPanel />)
    expect(await screen.findByRole('alert')).toHaveTextContent('ポイント設定の読み込みに失敗しました')
  })
})

describe('付与率の保存', () => {
  it('% で入力した値を rate_bp に直し、rate_bp だけを送る（1.5% は 150）', async () => {
    await openSettings()
    fireEvent.change(rateInput(), { target: { value: '1.5' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.adminPoints.updateSettings).toHaveBeenCalledWith({ rate_bp: 150 }))
    expect(await screen.findByText('付与率を保存しました。')).toBeInTheDocument()
    // 保存後に設定を読み直す
    expect(api.adminPoints.getSettings).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['0', 0], ['10', 1000], ['0.01', 1], ['2.55', 255],
  ])('範囲の端・小数第 2 位の %s%% は rate_bp %s として送れる', async (input, bp) => {
    // 現在値（1%）と同じにならないよう、現在値を 5% にしておく
    vi.mocked(api.adminPoints.getSettings).mockResolvedValue({ ...SETTINGS, rate_bp: 500 })
    await openSettings()
    fireEvent.change(rateInput(), { target: { value: input } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.adminPoints.updateSettings).toHaveBeenCalledWith({ rate_bp: bp }))
  })

  it.each(['10.01', '11', '-1', '1.234', 'abc', '', '１'])('範囲外・形式外の「%s」は保存ボタンが無効で、案内を出す', async (input) => {
    await openSettings()
    fireEvent.change(rateInput(), { target: { value: input } })
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled()
    expect(screen.getByRole('alert')).toHaveTextContent('0〜10 の数')
    expect(api.adminPoints.updateSettings).not.toHaveBeenCalled()
  })

  it('いまと同じ値は保存できない', async () => {
    await openSettings()
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled()
  })

  it('確認ダイアログで「いいえ」を選ぶと送らない', async () => {
    confirmSpy.mockReturnValue(false)
    await openSettings()
    fireEvent.change(rateInput(), { target: { value: '2' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(confirmSpy).toHaveBeenCalledTimes(1)
    expect(api.adminPoints.updateSettings).not.toHaveBeenCalled()
  })

  it('保存に失敗したら、code に応じた文言のエラーを出し、設定を読み直す', async () => {
    vi.mocked(api.adminPoints.updateSettings).mockRejectedValue(new ApiError(503, '503', { code: 'x', message: 'スイッチだけ失敗しました' }))
    await openSettings()
    fireEvent.change(rateInput(), { target: { value: '2' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('付与率の保存に失敗しました（スイッチだけ失敗しました）')
    expect(api.adminPoints.getSettings).toHaveBeenCalledTimes(2)
  })
})

describe('スイッチの切り替え', () => {
  it('OFF にすると enabled: false だけを送る（確保したままの件数が 0 なら通常の確認）', async () => {
    vi.mocked(api.adminPoints.updateSettings).mockResolvedValue({ enabled: false, rate_bp: 100, held_count: 0, warning: null })
    await openSettings()
    fireEvent.click(screen.getByRole('button', { name: 'OFF にする' }))
    expect(confirmSpy).toHaveBeenCalledWith('ポイント機能を OFF にします。よろしいですか？')
    await waitFor(() => expect(api.adminPoints.updateSettings).toHaveBeenCalledWith({ enabled: false }))
    expect(await screen.findByText(/ポイント機能を OFF にしました。/)).toBeInTheDocument()
  })

  it('OFF にするとき確保したままの件数があれば、その件数を入れた警告つきの確認を出す', async () => {
    vi.mocked(api.adminPoints.getSettings).mockResolvedValue({ ...SETTINGS, held_count: 3 })
    await openSettings()
    expect(screen.getByText(/確保したままの件数: 3 件/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'OFF にする' }))
    expect(confirmSpy.mock.calls[0][0]).toContain('確保したままの注文が 3 件あります')
  })

  it('警告つきの確認で「いいえ」を選ぶと送らない', async () => {
    vi.mocked(api.adminPoints.getSettings).mockResolvedValue({ ...SETTINGS, held_count: 3 })
    confirmSpy.mockReturnValue(false)
    await openSettings()
    fireEvent.click(screen.getByRole('button', { name: 'OFF にする' }))
    expect(api.adminPoints.updateSettings).not.toHaveBeenCalled()
  })

  it('サーバーが返した warning（OFF にしたときの警告）を結果に表示する', async () => {
    vi.mocked(api.adminPoints.updateSettings).mockResolvedValue({ enabled: false, rate_bp: 100, held_count: 2, warning: '2 件の確保が残っています' })
    await openSettings()
    fireEvent.click(screen.getByRole('button', { name: 'OFF にする' }))
    expect(await screen.findByText(/警告: 2 件の確保が残っています/)).toBeInTheDocument()
  })

  it('OFF のとき「ON にする」を押すと enabled: true だけを送る', async () => {
    vi.mocked(api.adminPoints.getSettings).mockResolvedValue({ ...SETTINGS, enabled: false })
    await openSettings()
    fireEvent.click(screen.getByRole('button', { name: 'ON にする' }))
    expect(confirmSpy.mock.calls[0][0]).toContain('ON にします')
    await waitFor(() => expect(api.adminPoints.updateSettings).toHaveBeenCalledWith({ enabled: true }))
  })

  it('切り替えに失敗したらエラーを出す', async () => {
    vi.mocked(api.adminPoints.updateSettings).mockRejectedValue(new ApiError(500, '500', null))
    await openSettings()
    fireEvent.click(screen.getByRole('button', { name: 'OFF にする' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('スイッチの切り替えに失敗しました')
  })
})

describe('ポイントの概要', () => {
  it('各項目を表示し、マイナスの会員が 0 人でも行を出す', async () => {
    await openSettings()
    expect(await screen.findByText('12 人')).toBeInTheDocument()
    expect(screen.getByText('3,400 pt')).toBeInTheDocument()
    expect(screen.getByText('2 人・150 pt')).toBeInTheDocument()
    expect(screen.getByText('500 pt（購入金額 ¥50,000）')).toBeInTheDocument()
    expect(screen.getByTestId('negative-members')).toHaveTextContent('0 人')
  })

  it('会場での使用の合計（venue_total_used）の行を出す', async () => {
    await openSettings()
    const header = await screen.findByRole('rowheader', { name: '会場での使用の合計' })
    expect(within(header.closest('tr') as HTMLElement).getByText('1,200 pt')).toBeInTheDocument()
  })

  it('マイナスの会員がいれば注意の色で出す', async () => {
    vi.mocked(api.adminPoints.getSummary).mockResolvedValue({ ...SUMMARY, negative_members: 3 })
    await openSettings()
    const cell = await screen.findByText('3 人')
    expect(cell).toHaveStyle({ color: '#c0392b' })
  })

  it('読み込みに失敗しても設定は動き、再試行で読み直せる', async () => {
    vi.mocked(api.adminPoints.getSummary).mockRejectedValueOnce(new ApiError(403, '403', null))
    await openSettings()
    expect(await screen.findByText(/読み込めませんでした。/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'OFF にする' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '再試行' }))
    expect(await screen.findByText('3,400 pt')).toBeInTheDocument()
    expect(api.adminPoints.getSummary).toHaveBeenCalledTimes(2)
  })
})

/**
 * fake timers を進め、React の更新を反映させる
 * @param ms - 進める時間（ミリ秒）
 * @returns 反映が終わる Promise
 */
async function tick(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}

describe('読み込みの自動やり直しと再試行', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('一時的な失敗（503）は自動でやり直して成功し、エラーを出さない', async () => {
    vi.mocked(api.adminPoints.getSettings).mockRejectedValueOnce(new ApiError(503, '503', null)).mockResolvedValue(SETTINGS)
    render(<PointSettingsPanel />)
    await tick(400)
    await tick(0)
    expect(screen.getByText('ポイント機能のスイッチ')).toBeInTheDocument()
    expect(api.adminPoints.getSettings).toHaveBeenCalledTimes(2)
    expect(screen.queryByText(/読み込みに失敗しました/)).not.toBeInTheDocument()
  })

  it('通信エラーも自動でやり直す（概要も同じ）', async () => {
    vi.mocked(api.adminPoints.getSummary).mockRejectedValueOnce(new TypeError('network')).mockResolvedValue(SUMMARY)
    render(<PointSettingsPanel />)
    await tick(400)
    await tick(0)
    expect(screen.getByText('3,400 pt')).toBeInTheDocument()
    expect(api.adminPoints.getSummary).toHaveBeenCalledTimes(2)
  })

  it('やり直しても失敗なら再試行ボタンを出し、押して成功するとエラー帯が消える。概要も読み直す', async () => {
    vi.mocked(api.adminPoints.getSettings).mockRejectedValueOnce(new ApiError(503, '503', null)).mockRejectedValueOnce(new ApiError(503, '503', null))
      .mockRejectedValueOnce(new ApiError(503, '503', null)).mockResolvedValue(SETTINGS)
    vi.mocked(api.adminPoints.getSummary).mockRejectedValueOnce(new ApiError(503, '503', null)).mockRejectedValueOnce(new ApiError(503, '503', null))
      .mockRejectedValueOnce(new ApiError(503, '503', null)).mockResolvedValue(SUMMARY)
    render(<PointSettingsPanel />)
    await tick(400 + 1200)
    await tick(0)
    expect(api.adminPoints.getSettings).toHaveBeenCalledTimes(3)
    const banner = screen.getByText(/ポイント設定の読み込みに失敗しました/).closest('p') as HTMLElement
    await act(async () => { fireEvent.click(within(banner).getByRole('button', { name: '再試行' })) })
    await tick(2000)
    expect(screen.getByText('ポイント機能のスイッチ')).toBeInTheDocument()
    expect(screen.queryByText(/読み込みに失敗しました/)).not.toBeInTheDocument()
    expect(screen.getByText('3,400 pt')).toBeInTheDocument()
  })

  it('4xx はやり直さない', async () => {
    vi.mocked(api.adminPoints.getSettings).mockRejectedValue(new ApiError(403, '403', null))
    render(<PointSettingsPanel />)
    await tick(3000)
    await tick(0)
    expect(api.adminPoints.getSettings).toHaveBeenCalledTimes(1)
    expect(screen.getByText(/ポイント設定の読み込みに失敗しました/)).toBeInTheDocument()
  })
})
