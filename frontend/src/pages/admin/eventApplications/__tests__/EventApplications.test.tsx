/**
 * 応募一覧ページ（管理画面）のテスト
 * 1. 一覧の表示（開始日の新しい順・状態バッジ・出店料・ブースサイズ・出店済みのイベントへのリンク）
 * 2. 応募締切が 7 日以内の応募中だけ目立たせる
 * 3. 状態での絞り込み
 * 4. 出店ボタン（確認ダイアログ → accept → 追加の案内とリンク）・確認をやめたら呼ばない
 * 5. 落選・応募中に戻す・削除
 * 6. 登録モーダル（必須チェック・保存・キャンセルの確認）
 * api は一部をモックにして本番には接続しない
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import EventApplications from '../EventApplications'
import { api, type EventApplication } from '../../../../lib/api/api'

// 使う api の関数だけをモックする（型・ApiError などは本物を使う）
vi.mock('../../../../lib/api/api', async (importActual) => {
  const actual = await importActual<typeof import('../../../../lib/api/api')>()
  return {
    ...actual,
    api: {
      eventApplications: {
        list: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn(),
        accept: vi.fn(), reject: vi.fn(), reopen: vi.fn(),
      },
    },
  }
})

/**
 * テスト用の応募を作る
 * @param over - 上書きする項目
 * @returns 応募
 */
function app(over: Partial<EventApplication>): EventApplication {
  return {
    id: 'a', name: 'イベント', start_date: '2099-04-10', end_date: null, time: null, location: '会場', address: null,
    booth_fee: null, booth_size: null, brands: [], official_url: null, apply_deadline: null, result_date: null,
    notes: null, status: 'applied', event_id: null, ...over,
  }
}

/** 応募中（締切が今日から 3 日後）。「あとN日」で目立つ */
const SOON = app({ id: 'soon', name: '締切間近フェス', start_date: '2099-05-01', booth_fee: 15000, booth_size: '3m×3m', apply_deadline: '2099-01-10' })
/** 応募中（締切が遠い） */
const FAR = app({ id: 'far', name: '締切遠いフェス', start_date: '2099-03-01', apply_deadline: '2099-12-01' })
/** 出店済み（イベント mock-ev に結びつく） */
const ACCEPTED = app({ id: 'acc', name: '出店済みマルシェ', start_date: '2098-10-01', status: 'accepted', event_id: 'mock-ev' })
/** 落選 */
const REJECTED = app({ id: 'rej', name: '落選クラフト', start_date: '2098-01-01', status: 'rejected' })

/**
 * ページを描画する
 * @returns Testing Library の結果
 */
function renderPage() {
  return render(<MemoryRouter><EventApplications /></MemoryRouter>)
}

/**
 * 行の操作ボタン（絞り込みのボタンは aria-pressed を持つので除く）を、画面の上から順に返す
 * @param name - ボタンの文言
 * @returns 一致したボタン
 */
function rowButtons(name: string): HTMLElement[] {
  return screen.getAllByRole('button', { name }).filter((b) => !b.hasAttribute('aria-pressed'))
}

beforeEach(() => {
  vi.clearAllMocks()
  // 時計を 2099-01-07（JST）に固定する（SOON の締切 2099-01-10 は 3 日後）
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2099-01-07T03:00:00Z') })
  vi.mocked(api.eventApplications.list).mockResolvedValue([FAR, ACCEPTED, SOON, REJECTED])
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('応募一覧 — 表示', () => {
  it('開始日の新しい順に並び、状態バッジ・出店料・ブースサイズを出す', async () => {
    renderPage()
    await screen.findByText('締切間近フェス')
    /** 名前の並び */
    const names = screen.getAllByText(/フェス|マルシェ|クラフト/).map((e) => e.textContent)
    expect(names).toEqual(['締切間近フェス', '締切遠いフェス', '出店済みマルシェ', '落選クラフト'])
    expect(screen.getByText('出店料: 15,000円')).toBeInTheDocument()
    expect(screen.getByText('ブース: 3m×3m')).toBeInTheDocument()
  })

  it('出店済みの行にだけ、作られたイベントの編集画面へのリンクが出る', async () => {
    renderPage()
    await screen.findByText('出店済みマルシェ')
    /** リンク */
    const links = screen.getAllByRole('link', { name: 'イベントの編集画面を開く' })
    expect(links).toHaveLength(1)
    expect(links[0]).toHaveAttribute('href', '/admin/events/mock-ev/edit')
  })

  it('応募中で締切まで 7 日以内の行だけ「あとN日」と目立たせる', async () => {
    renderPage()
    await screen.findByText('締切間近フェス')
    expect(screen.getByText(/応募締切: 2099-01-10（あと3日）/)).toBeInTheDocument()
    // 遠い締切は目立たせない
    expect(screen.getByText('応募締切: 2099-12-01')).toBeInTheDocument()
    expect(screen.queryByText(/2099-12-01（あと/)).toBeNull()
  })

  it('状態で絞り込める', async () => {
    renderPage()
    await screen.findByText('締切間近フェス')
    fireEvent.click(screen.getByRole('button', { name: '落選', pressed: false }))
    expect(screen.getByText('落選クラフト')).toBeInTheDocument()
    expect(screen.queryByText('締切間近フェス')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '出店', pressed: false }))
    expect(screen.getByText('出店済みマルシェ')).toBeInTheDocument()
    expect(screen.queryByText('落選クラフト')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'すべて' }))
    expect(screen.getByText('落選クラフト')).toBeInTheDocument()
  })
})

describe('応募一覧 — 出店・落選・戻す', () => {
  it('出店は確認のあと accept を呼び、追加の案内とイベントへのリンクを出す', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    vi.mocked(api.eventApplications.accept).mockResolvedValue({ application_id: 'far', event_id: 'new-ev', application: { ...FAR, status: 'accepted', event_id: 'new-ev' } })
    renderPage()
    await screen.findByText('締切遠いフェス')
    // 行の「出店」ボタンは応募中の 2 件分（並びは締切間近フェス → 締切遠いフェス）。2 つ目が締切遠いフェス
    fireEvent.click(rowButtons('出店')[1])
    await waitFor(() => expect(api.eventApplications.accept).toHaveBeenCalledTimes(1))
    expect(api.eventApplications.accept).toHaveBeenCalledWith('far')
    expect(await screen.findByText(/イベント一覧に追加しました（非公開です。公開は編集画面で切り替えます）/)).toBeInTheDocument()
    expect(screen.getAllByRole('link', { name: 'イベントの編集画面を開く' }).some((a) => a.getAttribute('href') === '/admin/events/new-ev/edit')).toBe(true)
  })

  it('出店の確認でキャンセルしたら accept を呼ばない', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(false)
    renderPage()
    await screen.findByText('締切遠いフェス')
    fireEvent.click(rowButtons('出店')[0])
    expect(api.eventApplications.accept).not.toHaveBeenCalled()
  })

  it('落選は reject を呼び、落選の行の「応募中に戻す」は reopen を呼ぶ', async () => {
    vi.mocked(api.eventApplications.reject).mockResolvedValue({ ...SOON, status: 'rejected' })
    vi.mocked(api.eventApplications.reopen).mockResolvedValue({ ...REJECTED, status: 'applied' })
    renderPage()
    await screen.findByText('落選クラフト')
    // 落選ボタン（絞り込みのボタンは aria-pressed を持つので除く）。並びの先頭は締切間近フェス
    fireEvent.click(rowButtons('落選')[0])
    await waitFor(() => expect(api.eventApplications.reject).toHaveBeenCalledWith('soon'))
    fireEvent.click(screen.getByRole('button', { name: '応募中に戻す' }))
    await waitFor(() => expect(api.eventApplications.reopen).toHaveBeenCalledWith('rej'))
    // 操作のあとは一覧を読み直す
    expect(vi.mocked(api.eventApplications.list).mock.calls.length).toBeGreaterThanOrEqual(3)
  })

  it('操作に失敗したら文言を出す', async () => {
    vi.mocked(api.eventApplications.reopen).mockRejectedValue(new Error('通信エラー'))
    renderPage()
    await screen.findByText('落選クラフト')
    fireEvent.click(screen.getByRole('button', { name: '応募中に戻す' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('応募中に戻せませんでした')
  })
})

describe('応募一覧 — 登録モーダル', () => {
  it('必須（イベント名・開始日・会場）が空なら保存せず文言を出す', async () => {
    renderPage()
    await screen.findByText('締切間近フェス')
    fireEvent.click(screen.getByRole('button', { name: '+ 応募を登録' }))
    const dialog = screen.getByRole('dialog', { name: '応募を登録' })
    // 外側は暗い背景（スマホ用のモーダルの共通クラス）
    expect(dialog).toHaveClass('admin-modal-box')
    expect(dialog.parentElement).toHaveClass('admin-modal-overlay')
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }))
    expect(within(dialog).getByRole('alert')).toHaveTextContent('イベント名・開始日・会場は必須です')
    expect(api.eventApplications.create).not.toHaveBeenCalled()
  })

  it('入力して保存すると create を呼び、モーダルを閉じて一覧を読み直す', async () => {
    vi.mocked(api.eventApplications.create).mockResolvedValue(app({ id: 'new' }))
    renderPage()
    await screen.findByText('締切間近フェス')
    fireEvent.click(screen.getByRole('button', { name: '+ 応募を登録' }))
    const dialog = screen.getByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('イベント名（必須）'), { target: { value: '新しいイベント' } })
    fireEvent.change(within(dialog).getByLabelText('開始日（必須）'), { target: { value: '2099-09-01' } })
    fireEvent.change(within(dialog).getByLabelText('会場（必須）'), { target: { value: '新会場' } })
    fireEvent.change(within(dialog).getByLabelText('出店料（円）'), { target: { value: '12000' } })
    fireEvent.change(within(dialog).getByLabelText('ブースサイズ'), { target: { value: '2m×2m' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.eventApplications.create).toHaveBeenCalledTimes(1))
    expect(api.eventApplications.create).toHaveBeenCalledWith(expect.objectContaining({
      name: '新しいイベント', start_date: '2099-09-01', location: '新会場', booth_fee: 12000, booth_size: '2m×2m', end_date: null, brands: [],
    }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(vi.mocked(api.eventApplications.list).mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('編集は既存の値が入り、update を呼ぶ。書きかけでキャンセルすると確認し、やめれば開いたまま', async () => {
    vi.mocked(api.eventApplications.update).mockResolvedValue(SOON)
    renderPage()
    await screen.findByText('締切間近フェス')
    fireEvent.click(screen.getAllByRole('button', { name: '編集' })[0])
    const dialog = screen.getByRole('dialog', { name: '応募を編集' })
    expect(within(dialog).getByLabelText('イベント名（必須）')).toHaveValue('締切間近フェス')
    // 書きかけにしてキャンセル → 確認でやめる
    fireEvent.change(within(dialog).getByLabelText('メモ'), { target: { value: '追記' } })
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    fireEvent.click(within(dialog).getByRole('button', { name: 'キャンセル' }))
    expect(confirmSpy).toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    // 保存する
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.eventApplications.update).toHaveBeenCalledWith('soon', expect.objectContaining({ notes: '追記' })))
  })

  it('変更が無ければ確認なしで閉じられる', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm')
    renderPage()
    await screen.findByText('締切間近フェス')
    fireEvent.click(screen.getByRole('button', { name: '+ 応募を登録' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'キャンセル' }))
    expect(confirmSpy).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
