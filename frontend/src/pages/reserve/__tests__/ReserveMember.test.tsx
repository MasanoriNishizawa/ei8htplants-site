/**
 * WS 予約の画面（pages/reserve/Reserve.tsx）の会員まわりのテスト（会員機能の公開フラグが 'true' のとき）
 * - ログイン中の会員なら、お名前・メール・電話番号に会員情報が入り、「会員情報から入力しています」の案内が出る
 * - 電話番号が無い会員は、電話番号が空のまま
 * - 手で入力した項目は、遅れて届いた会員情報で上書きしない
 * - 未ログインなら入らない。会員情報の読み込みに失敗しても、手で入力して予約できる（エラー文は出さない）
 * - ログアウトしたら、自動で入れた項目だけを空に戻す（手で入力した項目は残す）
 *
 * 公開フラグはモックで true にし、会員のログインは偽物（memberAuthMock）にする。GET /api/events/:id は MSW（src/mocks/handlers.ts）。
 * 本物の Supabase・本番には接続しない。会員機能が無効のときの動きは Reserve.test.tsx（フラグが false のまま）が確かめる
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import { http, HttpResponse } from 'msw'
import { server } from '../../../mocks/node'
import Reserve from '../Reserve'
import { ApiError, type MemberProfile } from '../../../lib/api/api'
import { LangProvider } from '../../../lib/lang/lang'
import { memberAuthMock, memberAuthMockModule, memberSession } from '../../member/__tests__/memberAuthMock'

// 公開フラグを true にする（ほかの値はそのまま）
vi.mock('../../../lib/member/memberConfig', async (importActual) => {
  const actual = await importActual<typeof import('../../../lib/member/memberConfig')>()
  return { ...actual, MEMBERS_ENABLED: true }
})
// 会員のログインを偽物にする
vi.mock('../../../lib/member/memberAuth', async () => (await import('../../member/__tests__/memberAuthMock')).memberAuthMockModule)

/** 会員 A のログイン */
const A = memberSession('member-a', 'a@member.test')

/**
 * 会員情報を作る
 * @param name - お名前
 * @param phone - 電話番号（未登録は null）
 * @returns 会員情報
 */
function profileOf(name: string, phone: string | null): MemberProfile {
  return {
    email: 'a@member.test', name, name_kana: null, phone, postal_code: null, prefecture: null, city: null,
    address_line1: null, address_line2: null, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
  } as MemberProfile
}

/**
 * 時間枠の無いイベント（mock-no-time）の予約画面を開く
 * @returns render の結果
 */
function renderReserve() {
  return render(
    <LangProvider>
      <MemoryRouter initialEntries={['/reserve?event_id=mock-no-time']}>
        <Routes><Route path="/reserve" element={<Reserve />} /></Routes>
      </MemoryRouter>
    </LangProvider>,
  )
}

beforeEach(() => {
  localStorage.setItem('site-lang', 'ja')
  memberAuthMock.reset()
})

describe('Reserve の会員情報の自動入力', () => {
  it('RM-01: ログイン中の会員なら名前・メール・電話が入り、案内が出る', async () => {
    memberAuthMockModule.loadMemberProfile.mockResolvedValue(profileOf('会員 エー', '090-1111-2222'))
    memberAuthMock.setSession(A)
    renderReserve()
    await waitFor(() => expect(screen.getByLabelText(/お名前/)).toHaveValue('会員 エー'))
    expect(screen.getByLabelText(/メールアドレス/)).toHaveValue('a@member.test')
    expect(screen.getByLabelText(/電話番号/)).toHaveValue('090-1111-2222')
    expect(screen.getByText('会員情報から入力しています。変更もできます。')).toBeInTheDocument()
  })

  it('RM-02: 電話番号が無い会員は、電話番号が空のまま', async () => {
    memberAuthMockModule.loadMemberProfile.mockResolvedValue(profileOf('会員 エー', null))
    memberAuthMock.setSession(A)
    renderReserve()
    await waitFor(() => expect(screen.getByLabelText(/お名前/)).toHaveValue('会員 エー'))
    expect(screen.getByLabelText(/電話番号/)).toHaveValue('')
  })

  it('RM-03: 手で入力した項目は、遅れて届いた会員情報で上書きしない', async () => {
    // 1. 会員情報の応答を手動で遅らせる
    let resolve: (p: MemberProfile) => void = () => {}
    memberAuthMockModule.loadMemberProfile.mockReturnValue(new Promise<MemberProfile>((r) => { resolve = r }))
    memberAuthMock.setSession(A)
    renderReserve()
    // 2. 応答の前に名前を手で入力する
    fireEvent.change(await screen.findByLabelText(/お名前/), { target: { value: '手入力 太郎' } })
    // 3. 応答が届く
    await act(async () => { resolve(profileOf('会員 エー', '090-1111-2222')) })
    await waitFor(() => expect(screen.getByLabelText(/電話番号/)).toHaveValue('090-1111-2222'))
    expect(screen.getByLabelText(/お名前/)).toHaveValue('手入力 太郎')
    expect(screen.getByLabelText(/メールアドレス/)).toHaveValue('a@member.test')
  })

  it('RM-04: 未ログインなら入らず、案内も出ない', async () => {
    renderReserve()
    expect(await screen.findByLabelText(/お名前/)).toHaveValue('')
    expect(screen.getByLabelText(/メールアドレス/)).toHaveValue('')
    expect(memberAuthMockModule.loadMemberProfile).not.toHaveBeenCalled()
    expect(screen.queryByText(/会員情報から入力しています/)).toBeNull()
  })

  it('RM-05: 会員情報の読み込みに失敗しても、エラー文は出ず、手で入力して予約できる', async () => {
    memberAuthMockModule.loadMemberProfile.mockRejectedValue(new ApiError(500, '500', 'error'))
    memberAuthMock.setSession(A)
    let sent: Record<string, unknown> | null = null
    server.use(http.post('*/api/reserve', async ({ request }) => {
      sent = (await request.json()) as Record<string, unknown>
      return HttpResponse.json({ ok: true })
    }))
    renderReserve()
    fireEvent.change(await screen.findByLabelText(/お名前/), { target: { value: '山田 花子' } })
    fireEvent.change(screen.getByLabelText(/メールアドレス/), { target: { value: 'hanako@example.com' } })
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '予約する' }))
    await waitFor(() => expect(sent).not.toBeNull())
    expect(sent).toMatchObject({ name: '山田 花子', email: 'hanako@example.com' })
  })

  it('RM-06: ログアウトすると自動で入れた項目だけ空に戻り、手で入力した項目は残る', async () => {
    memberAuthMockModule.loadMemberProfile.mockResolvedValue(profileOf('会員 エー', '090-1111-2222'))
    memberAuthMock.setSession(A)
    renderReserve()
    await waitFor(() => expect(screen.getByLabelText(/お名前/)).toHaveValue('会員 エー'))
    // 1. 電話番号だけ手で書き換える
    fireEvent.change(screen.getByLabelText(/電話番号/), { target: { value: '080-0000-0000' } })
    // 2. ログアウトする
    await act(async () => { memberAuthMock.setSession(null) })
    await waitFor(() => expect(screen.getByLabelText(/お名前/)).toHaveValue(''))
    expect(screen.getByLabelText(/メールアドレス/)).toHaveValue('')
    expect(screen.getByLabelText(/電話番号/)).toHaveValue('080-0000-0000')
    expect(screen.queryByText(/会員情報から入力しています/)).toBeNull()
  })
})
