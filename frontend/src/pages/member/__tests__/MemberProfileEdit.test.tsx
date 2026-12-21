/**
 * 会員情報の画面（pages/member/MemberProfileEdit.tsx）を、ログインが必要な画面の入口（MemberArea.tsx）と一緒に動かすテスト
 * - 保存は、保存の直前に確かめた会員のトークンで、8 項目と expected_updated_at を送り、成功したらマイページへ移る
 * - 会員 A の保存の応答が、別の会員 B のログイン後に届いたら捨てる（B の画面に A の情報を出さない・画面を移らない）
 * - 保存の直前に会員が変わっていたら保存しない
 * - 409 member_conflict なら最新の内容を読み直して入力欄に入れ、読み直しの案内を出す
 *
 * 会員のログイン（lib/member/memberAuth.ts）と api.members.update はモックにする（本物の Supabase・本番には接続しない）
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import { api, ApiError, type MemberProfile } from '../../../lib/api/api'
import { LangProvider } from '../../../lib/lang/lang'
import MemberArea, { useMemberArea } from '../MemberArea'
import MemberProfileEdit from '../MemberProfileEdit'
import { memberAuthMock, memberAuthMockModule, memberSession } from './memberAuthMock'

vi.mock('../../../lib/member/memberAuth', async () => (await import('./memberAuthMock')).memberAuthMockModule)
vi.mock('../../../lib/api/api', async (importActual) => {
  const actual = await importActual<typeof import('../../../lib/api/api')>()
  return { ...actual, api: { members: { update: vi.fn() } } }
})

/** 会員 A */
const A = memberSession('member-a', 'a@member.test')
/** 会員 B */
const B = memberSession('member-b', 'b@member.test')

/**
 * 会員情報を作る
 * @param email - メールアドレス
 * @param name - お名前
 * @param updatedAt - 更新の日時
 * @returns 会員情報
 */
function profileOf(email: string, name: string, updatedAt = '2026-12-01T00:00:00.000Z'): MemberProfile {
  return {
    email, name, name_kana: null, phone: '090-0000-0000', postal_code: '1500001', prefecture: '東京都', city: '渋谷区',
    address_line1: '神宮前1-1-1', address_line2: null, created_at: '2026-12-01T00:00:00.000Z', updated_at: updatedAt,
  } as MemberProfile
}

/**
 * マイページの代わり（表示中の会員情報の名前を出す）
 * @returns 名前の表示
 */
function HomeStub() {
  const { profile } = useMemberArea()
  return <p>マイページ: {profile.name}</p>
}

/**
 * 会員情報の画面を開く
 * @returns なし
 */
function renderProfile() {
  render(
    <LangProvider>
      <MemoryRouter initialEntries={['/member/profile']}>
        <Routes>
          <Route element={<MemberArea />}>
            <Route path="/member" element={<HomeStub />} />
            <Route path="/member/profile" element={<MemberProfileEdit />} />
          </Route>
          <Route path="/member/login" element={<p>ログイン画面</p>} />
        </Routes>
      </MemoryRouter>
    </LangProvider>,
  )
}

/** お名前の入力欄 */
const nameInput = () => screen.getByLabelText('お名前') as HTMLInputElement

beforeEach(() => {
  localStorage.setItem('site-lang', 'ja')
  memberAuthMock.reset()
  memberAuthMock.setSession(A)
  // 今ログインしている会員の情報を返す
  memberAuthMockModule.loadMemberProfile.mockImplementation(async () => {
    const now = await memberAuthMockModule.getMemberSession()
    return now?.userId === B.userId ? profileOf(B.email!, '佐藤 次郎') : profileOf(A.email!, '山田 花子')
  })
  vi.mocked(api.members.update).mockReset()
})

describe('会員情報の保存', () => {
  it('FE-MB-PF-01 保存は確かめた会員のトークンで 8 項目と expected_updated_at を送り、成功したらマイページへ移って新しい名前を出す', async () => {
    vi.mocked(api.members.update).mockResolvedValue(profileOf(A.email!, '山田 花子2', '2026-12-02T00:00:00.000Z'))
    renderProfile()
    expect(await screen.findByDisplayValue('山田 花子')).toBeInTheDocument()
    fireEvent.change(nameInput(), { target: { value: '山田 花子2' } })
    fireEvent.click(screen.getByRole('button', { name: '保存する' }))
    expect(await screen.findByText('マイページ: 山田 花子2')).toBeInTheDocument()
    const [body, token] = vi.mocked(api.members.update).mock.calls[0]
    expect(token).toBe(A.accessToken)
    expect(body).toMatchObject({ name: '山田 花子2', expected_updated_at: '2026-12-01T00:00:00.000Z', prefecture: '東京都', address_line2: '' })
  })

  it('FE-MB-PF-02 会員 A の保存の応答が、会員 B のログイン後に届いたら捨てる（B の画面に A の情報を出さず、画面も移らない）', async () => {
    /** 保存の応答を届ける関数 */
    let resolveUpdate: (p: MemberProfile) => void = () => {}
    vi.mocked(api.members.update).mockImplementation(() => new Promise((r) => { resolveUpdate = r }))
    renderProfile()
    await screen.findByDisplayValue('山田 花子')
    fireEvent.change(nameInput(), { target: { value: 'A の新しい名前' } })
    fireEvent.click(screen.getByRole('button', { name: '保存する' }))
    await waitFor(() => expect(api.members.update).toHaveBeenCalledTimes(1))
    // 1. 応答を待つ間に別のタブで B がログインし、B の会員情報が読み込まれる
    act(() => { memberAuthMock.setSession(B) })
    expect(await screen.findByDisplayValue('佐藤 次郎')).toBeInTheDocument()
    // 2. A の保存の応答が遅れて届く
    await act(async () => { resolveUpdate(profileOf(A.email!, 'A の新しい名前', '2026-12-02T00:00:00.000Z')) })
    // 3. B の画面のまま。A の情報は出ず、マイページへも移らない
    expect(screen.getByDisplayValue('佐藤 次郎')).toBeInTheDocument()
    expect(screen.queryByText(/A の新しい名前/)).toBeNull()
    expect(screen.queryByDisplayValue('A の新しい名前')).toBeNull()
    expect(screen.queryByText(/マイページ:/)).toBeNull()
  })

  it('FE-MB-PF-03 応答が届いた時点で会員が変わっていれば（知らせがまだでも）、応答を捨ててマイページへ移らない', async () => {
    vi.mocked(api.members.update).mockImplementation(async () => {
      // 応答を待つ間に別のタブで B に切り替わった（この画面にはまだ知らせが届いていない）
      memberAuthMock.setCurrentOnly(B)
      return profileOf(A.email!, 'A の新しい名前', '2026-12-02T00:00:00.000Z')
    })
    renderProfile()
    await screen.findByDisplayValue('山田 花子')
    fireEvent.click(screen.getByRole('button', { name: '保存する' }))
    await waitFor(() => expect(api.members.update).toHaveBeenCalledTimes(1))
    await act(async () => {})
    expect(screen.queryByText(/マイページ:/)).toBeNull()
  })

  it('FE-MB-PF-04 保存の直前に会員が変わっていたら保存せず、案内を出す', async () => {
    renderProfile()
    await screen.findByDisplayValue('山田 花子')
    memberAuthMock.setCurrentOnly(B)
    fireEvent.click(screen.getByRole('button', { name: '保存する' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('ログイン中の会員が変わったため、保存しませんでした。')
    expect(api.members.update).not.toHaveBeenCalled()
  })

  it('FE-MB-PF-05 409 member_conflict なら最新の内容を読み直して入力欄に入れ、読み直しの案内を出す', async () => {
    vi.mocked(api.members.update).mockRejectedValue(new ApiError(409, '409', { code: 'member_conflict', message: '別の画面で更新' }))
    renderProfile()
    await screen.findByDisplayValue('山田 花子')
    // 別の画面で先に更新された最新の内容
    memberAuthMockModule.loadMemberProfile.mockResolvedValue(profileOf(A.email!, '別の画面で直した名前', '2026-12-03T00:00:00.000Z'))
    fireEvent.change(nameInput(), { target: { value: '古い画面で直した名前' } })
    fireEvent.click(screen.getByRole('button', { name: '保存する' }))
    expect(await screen.findByText('別の画面で会員情報が更新されました。最新の内容を読み込み直しました。')).toBeInTheDocument()
    expect(nameInput()).toHaveValue('別の画面で直した名前')
    // 画面は移らない
    expect(screen.queryByText(/マイページ:/)).toBeNull()
  })

  it('FE-MB-PF-06 422 などの失敗は理由を出し、入力は残す', async () => {
    vi.mocked(api.members.update).mockRejectedValue(new ApiError(422, '422', [{ loc: ['body', 'name'], msg: 'too long' }]))
    renderProfile()
    await screen.findByDisplayValue('山田 花子')
    fireEvent.change(nameInput(), { target: { value: '入力した名前' } })
    fireEvent.click(screen.getByRole('button', { name: '保存する' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('入力内容を確認してください')
    expect(nameInput()).toHaveValue('入力した名前')
  })
})
