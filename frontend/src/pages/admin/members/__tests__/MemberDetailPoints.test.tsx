/**
 * 管理画面の会員詳細のポイント部分（pages/admin/members/MemberDetail.tsx）のテスト
 * - 残高・有効期限（期限切れの注記）・最終購入日を出す。残高の読み込み失敗は 0 と出さずエラーにする
 * - 履歴は種類・増減・理由・操作した管理者 ID を出し、「もっと見る」で次のページを足す
 * - 手動調整: 増減（0 以外の整数・絶対値 100,000 まで）と理由（1〜200 文字・空白だけは不可）が正しいときだけ送れる。
 *   確認ダイアログで「いいえ」なら送らない。operation_id は二度押し（失敗後の再送）で同じ値、入力を変える・成功すると変わる
 * - 失敗は code に応じた文言（self_adjust など）。退会済みの会員には調整の欄を出さない
 * api はモックにして本番には接続しない
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { api, ApiError, type PointKind } from '../../../../lib/api/api'
import AdminMemberDetail from '../MemberDetail'

vi.mock('../../../../lib/api/api', async (importActual) => {
  const actual = await importActual<typeof import('../../../../lib/api/api')>()
  return { ...actual, api: { adminMembers: { get: vi.fn(), points: vi.fn(), pointHistory: vi.fn(), adjustPoints: vi.fn() } } }
})

/** 会員（退会していない） */
const MEMBER = {
  user_id: 'member-a', email: 'a@example.com', email_confirmed_at: null, last_sign_in_at: null, name: '山田 花子', name_kana: null, phone: null,
  postal_code: null, prefecture: null, city: null, address_line1: null, address_line2: null,
  created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-02T00:00:00Z', withdrawn_at: null,
}
/** 既定の残高 */
const POINTS = { balance: 1200, expires_at: '2027-12-01T00:00:00Z', last_purchase_at: '2026-12-15T00:00:00Z', expired: false }

/** window.confirm のスパイ */
let confirmSpy: ReturnType<typeof vi.spyOn>

/**
 * 履歴 1 件を作る
 * @param id - 台帳の ID
 * @param kind - 種類
 * @param delta - 増減
 * @param reason - 理由
 * @returns 履歴 1 件
 */
const hist = (id: number, kind: PointKind, delta: number, reason: string | null = null) => ({
  id, kind, delta, balance_after: 100 + delta, reason, actor_id: reason ? 'admin-9' : null, created_at: '2026-12-20T03:00:00Z',
})

beforeEach(() => {
  localStorage.setItem('site-lang', 'ja')
  vi.mocked(api.adminMembers.get).mockReset().mockResolvedValue({ member: MEMBER, orders: [] } as never)
  vi.mocked(api.adminMembers.points).mockReset().mockResolvedValue(POINTS)
  vi.mocked(api.adminMembers.pointHistory).mockReset().mockResolvedValue({ items: [], page: 1, page_size: 20, has_more: false })
  vi.mocked(api.adminMembers.adjustPoints).mockReset().mockResolvedValue({ result: 'applied', balance: 1300 })
  confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
})
afterEach(() => { confirmSpy.mockRestore() })

/**
 * 会員詳細を開いて、会員情報の表示を待つ
 * @returns なし
 */
async function openAdmin() {
  render(<MemoryRouter initialEntries={['/admin/members/member-a']}><Routes><Route path="/admin/members/:userId" element={<AdminMemberDetail />} /></Routes></MemoryRouter>)
  await screen.findByText('ポイントの手動調整').catch(() => screen.findByText('会員詳細'))
  await waitFor(() => expect(api.adminMembers.get).toHaveBeenCalled())
}

/** 増減の入力欄 */
const deltaInput = () => screen.getByLabelText(/増減の数/) as HTMLInputElement
/** 理由の入力欄 */
const reasonInput = () => screen.getByLabelText(/理由（必須/) as HTMLInputElement
/** 調整ボタン */
const adjustButton = () => screen.getByRole('button', { name: '調整する' })
/**
 * 増減と理由を入れる
 * @param delta - 増減の文字列
 * @param reason - 理由
 * @returns なし
 */
function fill(delta: string, reason: string) {
  fireEvent.change(deltaInput(), { target: { value: delta } })
  fireEvent.change(reasonInput(), { target: { value: reason } })
}

describe('残高と履歴の表示', () => {
  it('残高・有効期限・最終購入日を出す', async () => {
    await openAdmin()
    expect(await screen.findByText('1,200 pt')).toBeInTheDocument()
    expect(screen.getByText('2027/12/01')).toBeInTheDocument()
    expect(screen.getByText('2026/12/15')).toBeInTheDocument()
    expect(api.adminMembers.points).toHaveBeenCalledWith('member-a')
    expect(screen.queryByText(/期限切れ。残高は 0/)).not.toBeInTheDocument()
  })

  it('期限切れ（expired）なら、残高は 0 として扱う旨を添える', async () => {
    vi.mocked(api.adminMembers.points).mockResolvedValue({ balance: 0, expires_at: '2025-01-01T00:00:00Z', last_purchase_at: null, expired: true })
    await openAdmin()
    expect(await screen.findByText(/期限切れ。残高は 0 として扱います/)).toBeInTheDocument()
  })

  it('負の残高もそのまま出す', async () => {
    vi.mocked(api.adminMembers.points).mockResolvedValue({ ...POINTS, balance: -300 })
    await openAdmin()
    expect(await screen.findByText('-300 pt')).toBeInTheDocument()
  })

  it('残高の取得に失敗したら 0 と出さず、エラーを出す', async () => {
    vi.mocked(api.adminMembers.points).mockRejectedValue(new Error('DB error'))
    await openAdmin()
    expect(await screen.findByText('ポイントを読み込めませんでした。')).toBeInTheDocument()
    expect(screen.queryByText(/0 pt/)).not.toBeInTheDocument()
  })

  it('履歴は種類・増減・理由・操作した管理者の ID を出す。理由が無いものは「—」', async () => {
    vi.mocked(api.adminMembers.pointHistory).mockResolvedValue({
      items: [hist(2, 'adjust', 500, '詫びのポイント'), hist(1, 'grant', 100)], page: 1, page_size: 20, has_more: false,
    })
    await openAdmin()
    const table = await screen.findByRole('table')
    expect(within(table).getByText('調整')).toBeInTheDocument()
    expect(within(table).getByText('+500 pt')).toBeInTheDocument()
    expect(within(table).getByText('詫びのポイント')).toBeInTheDocument()
    expect(within(table).getByText('admin-9')).toBeInTheDocument()
    expect(within(table).getByText('付与')).toBeInTheDocument()
    expect(within(table).getAllByText('—').length).toBeGreaterThanOrEqual(2)
  })

  it('履歴が 0 件なら「履歴はありません。」を出す', async () => {
    await openAdmin()
    expect(await screen.findByText('履歴はありません。')).toBeInTheDocument()
  })

  it('「もっと見る」で 2 ページ目を末尾に足し、最後まで読んだらボタンが消える', async () => {
    vi.mocked(api.adminMembers.pointHistory)
      .mockResolvedValueOnce({ items: [hist(2, 'grant', 100)], page: 1, page_size: 20, has_more: true })
      .mockResolvedValueOnce({ items: [hist(1, 'expire', -50)], page: 2, page_size: 20, has_more: false })
    await openAdmin()
    fireEvent.click(await screen.findByRole('button', { name: 'もっと見る' }))
    expect(await screen.findByText('有効期限切れ')).toBeInTheDocument()
    expect(api.adminMembers.pointHistory).toHaveBeenLastCalledWith('member-a', 2)
    expect(screen.queryByRole('button', { name: 'もっと見る' })).not.toBeInTheDocument()
  })

  it('履歴の取得に失敗したらエラーを出す', async () => {
    vi.mocked(api.adminMembers.pointHistory).mockRejectedValue(new ApiError(500, '500', null))
    await openAdmin()
    expect(await screen.findByText(/ポイント履歴の読み込みに失敗しました/)).toBeInTheDocument()
  })
})

describe('手動調整の入力チェック', () => {
  it('最初は調整ボタンが無効', async () => {
    await openAdmin()
    expect(adjustButton()).toBeDisabled()
  })

  it.each(['500', '-500', '1', '100000', '-100000'])('増減 %s と理由があれば送れる', async (delta) => {
    await openAdmin()
    fill(delta, '理由')
    expect(adjustButton()).toBeEnabled()
  })

  it.each(['0', '-0', '100001', '-100001', '1.5', 'abc', '', '+5', '1234567'])('増減「%s」は送れない', async (delta) => {
    await openAdmin()
    fill(delta, '理由')
    expect(adjustButton()).toBeDisabled()
  })

  it('理由が空・空白だけなら送れない。200 文字は送れ、input の上限は 200 文字', async () => {
    await openAdmin()
    fill('100', '')
    expect(adjustButton()).toBeDisabled()
    fill('100', '   ')
    expect(adjustButton()).toBeDisabled()
    fill('100', 'あ'.repeat(200))
    expect(adjustButton()).toBeEnabled()
    expect(reasonInput()).toHaveAttribute('maxlength', '200')
  })
})

describe('手動調整の送信', () => {
  it('確認ダイアログに増減と理由を出し、「はい」で delta・trim 済みの reason・operation_id を送る。成功で入力を空にし、残高と履歴を読み直す', async () => {
    await openAdmin()
    fill('100', '  お詫び  ')
    fireEvent.click(adjustButton())
    expect(confirmSpy).toHaveBeenCalledTimes(1)
    expect(confirmSpy.mock.calls[0][0]).toContain('+100 pt')
    expect(confirmSpy.mock.calls[0][0]).toContain('理由: お詫び')
    await waitFor(() => expect(api.adminMembers.adjustPoints).toHaveBeenCalledTimes(1))
    const [uid, body] = vi.mocked(api.adminMembers.adjustPoints).mock.calls[0]
    expect(uid).toBe('member-a')
    expect(body).toMatchObject({ delta: 100, reason: 'お詫び' })
    expect(body.operation_id).toMatch(/^[0-9a-f-]{36}$/)
    expect(await screen.findByText(/ポイントを調整しました（残高: 1,300 pt）/)).toBeInTheDocument()
    expect(deltaInput()).toHaveValue('')
    expect(reasonInput()).toHaveValue('')
    // 初回の読み込み 1 回 + 成功後の読み直し 1 回
    expect(api.adminMembers.points).toHaveBeenCalledTimes(2)
    expect(api.adminMembers.pointHistory).toHaveBeenCalledTimes(2)
  })

  it('減らす（マイナス）の確認には符号つきで出す', async () => {
    await openAdmin()
    fill('-300', '誤付与の訂正')
    fireEvent.click(adjustButton())
    expect(confirmSpy.mock.calls[0][0]).toContain('-300 pt')
  })

  it('確認ダイアログで「いいえ」を選ぶと送らず、入力もそのまま残る', async () => {
    confirmSpy.mockReturnValue(false)
    await openAdmin()
    fill('100', '理由')
    fireEvent.click(adjustButton())
    expect(api.adminMembers.adjustPoints).not.toHaveBeenCalled()
    expect(deltaInput()).toHaveValue('100')
  })

  it('同じ操作の二度押し（失敗後の再送）は同じ operation_id、入力を変えると別の operation_id、成功すると次の操作は別の operation_id になる', async () => {
    vi.mocked(api.adminMembers.adjustPoints)
      .mockRejectedValueOnce(new ApiError(500, '500', null))
      .mockResolvedValue({ result: 'duplicate', balance: 1300 })
    await openAdmin()
    fill('100', '理由')
    fireEvent.click(adjustButton())
    await screen.findByText(/ポイントの調整に失敗しました/)
    // 失敗後にそのまま再送 → 同じ operation_id
    fireEvent.click(adjustButton())
    await waitFor(() => expect(api.adminMembers.adjustPoints).toHaveBeenCalledTimes(2))
    const calls = vi.mocked(api.adminMembers.adjustPoints).mock.calls
    expect(calls[1][1].operation_id).toBe(calls[0][1].operation_id)
    expect(await screen.findByText(/同じ操作はすでに反映済みです（残高: 1,300 pt）/)).toBeInTheDocument()
    // 成功後に同じ内容をもう一度入れて送る → 別の operation_id
    fill('100', '理由')
    fireEvent.click(adjustButton())
    await waitFor(() => expect(api.adminMembers.adjustPoints).toHaveBeenCalledTimes(3))
    expect(vi.mocked(api.adminMembers.adjustPoints).mock.calls[2][1].operation_id).not.toBe(calls[0][1].operation_id)
  })

  it('失敗のあとで入力を変えて送ると、別の operation_id になる（同じ ID で内容が違うと 409 になるため）', async () => {
    vi.mocked(api.adminMembers.adjustPoints).mockRejectedValueOnce(new ApiError(500, '500', null)).mockResolvedValue({ result: 'applied', balance: 1 })
    await openAdmin()
    fill('100', '理由')
    fireEvent.click(adjustButton())
    await screen.findByText(/ポイントの調整に失敗しました/)
    fireEvent.change(deltaInput(), { target: { value: '200' } })
    fireEvent.click(adjustButton())
    await waitFor(() => expect(api.adminMembers.adjustPoints).toHaveBeenCalledTimes(2))
    const calls = vi.mocked(api.adminMembers.adjustPoints).mock.calls
    expect(calls[1][1].operation_id).not.toBe(calls[0][1].operation_id)
  })

  it.each([
    ['self_adjust', '自分自身のポイントは調整できません'],
    ['target_admin', '管理者のポイントは調整できません'],
    ['operation_conflict', '画面を開き直してからやり直してください'],
    ['insufficient_balance', '残高が足りないため'],
    ['member_unavailable', '会員が見つからない、または退会済みです'],
  ])('409・404 の code=%s は専用の文言で出す', async (code, text) => {
    vi.mocked(api.adminMembers.adjustPoints).mockRejectedValue(new ApiError(409, '409', { code, message: 'x' }))
    await openAdmin()
    fill('100', '理由')
    fireEvent.click(adjustButton())
    expect(await screen.findByText(new RegExp(text))).toBeInTheDocument()
    // 失敗しても入力は残り、再送できる
    expect(deltaInput()).toHaveValue('100')
  })
})

describe('退会済みの会員', () => {
  it('手動調整の欄を出さない（残高と履歴は見られる）', async () => {
    vi.mocked(api.adminMembers.get).mockResolvedValue({ member: { ...MEMBER, withdrawn_at: '2026-12-10T00:00:00Z' }, orders: [] } as never)
    render(<MemoryRouter initialEntries={['/admin/members/member-a']}><Routes><Route path="/admin/members/:userId" element={<AdminMemberDetail />} /></Routes></MemoryRouter>)
    expect(await screen.findByText(/に退会済み/)).toBeInTheDocument()
    expect(screen.queryByText('ポイントの手動調整')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '調整する' })).not.toBeInTheDocument()
    expect(await screen.findByText('1,200 pt')).toBeInTheDocument()
  })
})
