/**
 * 退会の画面（pages/member/MemberWithdraw.tsx）と退会の完了の画面（MemberWithdrawn.tsx）のテスト
 * - パスワードでログインし直す → 新しいトークンで withdraw → 今の会員が同じなら 1 回だけ（scope: local の）ログアウト → 完了の画面
 * - 退会の応答を待つ間に別の会員がログインしていたら、その人はログアウトさせない
 * - ログインし直した会員が違う・パスワードが違う → withdraw を呼ばない
 * - 503 は 1 回だけ呼び直す（2 回目が成功なら退会済み・2 回目も 503 なら文言を出して止める）。403 member_withdrawn は退会済みとして扱う
 * - 完了の画面を直接開いてもログアウトしない（直接開いたときの案内を出す）
 *
 * 会員のログイン（lib/member/memberAuth.ts）と api.members.withdraw はモックにする（本物の Supabase・本番には接続しない）
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, configure } from '@testing-library/react'
import { MemoryRouter, Routes, Route, Outlet } from 'react-router-dom'
import { api, ApiError } from '../../../lib/api/api'
import { LangProvider } from '../../../lib/lang/lang'
import MemberWithdraw from '../MemberWithdraw'
import MemberWithdrawn from '../MemberWithdrawn'
import type { MemberAreaContext } from '../MemberArea'
import { memberAuthMock, memberAuthMockModule, memberSession } from './memberAuthMock'

vi.mock('../../../lib/member/memberAuth', async () => (await import('./memberAuthMock')).memberAuthMockModule)
vi.mock('../../../lib/api/api', async (importActual) => {
  const actual = await importActual<typeof import('../../../lib/api/api')>()
  return { ...actual, api: { members: { withdraw: vi.fn() } } }
})

/** 退会する会員 A */
const A = memberSession('member-a', 'a@member.test')
/** 別の会員 B */
const B = memberSession('member-b', 'b@member.test')

/** 会員用クライアントの偽物（パスワードでのログインだけ） */
const fakeClient = { auth: { signInWithPassword: vi.fn() } }

/**
 * ログインし直しの応答（成功）を作る
 * @param userId - ログインし直した会員のユーザー ID
 * @returns signInWithPassword の戻り値の形
 */
function reauthOk(userId: string) {
  return { data: { session: { access_token: `fresh-${userId}`, user: { id: userId } } }, error: null }
}

/**
 * 退会の画面を開く（MemberArea の代わりに Outlet で会員 A を渡す）
 * @param path - 開くパス（完了の画面を直接開くときは /member/withdrawn）
 * @returns なし
 */
function renderWithdraw(path = '/member/withdraw') {
  /** 子の画面に渡す値 */
  const context = {
    session: A, profile: { email: A.email } as MemberAreaContext['profile'],
    setProfile: () => {}, reloadProfile: async () => null, logout: async () => {},
  } satisfies MemberAreaContext
  render(
    <LangProvider>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route element={<Outlet context={context} />}>
            <Route path="/member/withdraw" element={<MemberWithdraw />} />
          </Route>
          <Route path="/member/withdrawn" element={<MemberWithdrawn />} />
        </Routes>
      </MemoryRouter>
    </LangProvider>,
  )
}

/**
 * パスワードを入れ、確認のチェックを入れて「退会する」を押す
 * @returns なし
 */
function submitWithdraw() {
  fireEvent.change(screen.getByLabelText('パスワード'), { target: { value: 'password123' } })
  fireEvent.click(screen.getByRole('checkbox'))
  fireEvent.click(screen.getByRole('button', { name: '退会する' }))
}

// 負荷が高いときでも findBy が先に時間切れにならないよう、待ち時間を 1 秒から 5 秒に延ばす
configure({ asyncUtilTimeout: 5000 })

beforeEach(() => {
  localStorage.setItem('site-lang', 'ja')
  memberAuthMock.reset()
  memberAuthMock.setSession(A)
  memberAuthMockModule.loadMemberClient.mockResolvedValue(fakeClient)
  fakeClient.auth.signInWithPassword.mockReset().mockResolvedValue(reauthOk(A.userId))
  vi.mocked(api.members.withdraw).mockReset().mockResolvedValue({ withdrawn: true })
})

describe('退会の手続き', () => {
  it('FE-MB-WD-01 確認のチェックを入れるまで「退会する」を押せない', () => {
    renderWithdraw()
    expect(screen.getByRole('button', { name: '退会する' })).toBeDisabled()
    fireEvent.click(screen.getByRole('checkbox'))
    expect(screen.getByRole('button', { name: '退会する' })).toBeEnabled()
  })

  it('FE-MB-WD-02 ログインし直した新しいトークンで withdraw を呼び、同じ会員なら 1 回だけ local でログアウトして完了の画面へ移る', async () => {
    renderWithdraw()
    submitWithdraw()
    expect(await screen.findByText('退会の手続きが完了しました。これまでご利用いただき、ありがとうございました。')).toBeInTheDocument()
    expect(fakeClient.auth.signInWithPassword).toHaveBeenCalledWith({ email: A.email, password: 'password123' })
    expect(api.members.withdraw).toHaveBeenCalledTimes(1)
    expect(api.members.withdraw).toHaveBeenCalledWith(`fresh-${A.userId}`)
    expect(memberAuthMockModule.signOutMemberLocal).toHaveBeenCalledTimes(1)
    expect(memberAuthMockModule.signOutMemberLocal).toHaveBeenCalledWith(A.userId)
  })

  it('FE-MB-WD-03 退会の応答を待つ間に別の会員 B がログインしていたら（otherMember）、B のログインは消さずに完了の画面へ移る', async () => {
    vi.mocked(api.members.withdraw).mockImplementation(async () => {
      // 応答を待つ間に別のタブで B がログインした
      memberAuthMock.setCurrentOnly(B)
      return { withdrawn: true }
    })
    // 退会した A を対象にしたログアウトは、保存されているのが B なので B を消さずに otherMember を返す
    memberAuthMockModule.signOutMemberLocal.mockResolvedValue('otherMember')
    renderWithdraw()
    submitWithdraw()
    expect(await screen.findByText(/退会の手続きが完了しました/)).toBeInTheDocument()
    // ログアウトの対象は退会した A（B ではない）
    expect(memberAuthMockModule.signOutMemberLocal).toHaveBeenCalledTimes(1)
    expect(memberAuthMockModule.signOutMemberLocal).toHaveBeenCalledWith(A.userId)
  })

  it('FE-MB-WD-04 ログインし直した会員が今の会員と違えば、withdraw を呼ばずに止める', async () => {
    fakeClient.auth.signInWithPassword.mockResolvedValue(reauthOk(B.userId))
    renderWithdraw()
    submitWithdraw()
    expect(await screen.findByRole('alert')).toHaveTextContent('ログイン中の会員が変わったため、退会の手続きを止めました。')
    expect(api.members.withdraw).not.toHaveBeenCalled()
    expect(memberAuthMockModule.signOutMemberLocal).not.toHaveBeenCalled()
  })

  it('FE-MB-WD-05 パスワードが違えば、withdraw を呼ばずに「パスワードが違います。」を出す', async () => {
    fakeClient.auth.signInWithPassword.mockResolvedValue({ data: { session: null }, error: { status: 400, code: 'invalid_credentials' } })
    renderWithdraw()
    submitWithdraw()
    expect(await screen.findByRole('alert')).toHaveTextContent('パスワードが違います。')
    expect(api.members.withdraw).not.toHaveBeenCalled()
  })

  it('FE-MB-WD-06 503 のあとは 1 回だけ呼び直し、成功すれば完了の画面へ移る', async () => {
    vi.mocked(api.members.withdraw)
      .mockRejectedValueOnce(new ApiError(503, '503', null))
      .mockResolvedValueOnce({ withdrawn: true })
    renderWithdraw()
    submitWithdraw()
    expect(await screen.findByText(/退会の手続きが完了しました/)).toBeInTheDocument()
    expect(api.members.withdraw).toHaveBeenCalledTimes(2)
    // 呼び直しも同じ新しいトークンで送る
    expect(vi.mocked(api.members.withdraw).mock.calls[1][0]).toBe(`fresh-${A.userId}`)
    expect(memberAuthMockModule.signOutMemberLocal).toHaveBeenCalledTimes(1)
  })

  it('FE-MB-WD-07 503 が 2 回続くと、3 回目は呼ばずに結果を確認できない旨を出し、ログアウトしない', async () => {
    vi.mocked(api.members.withdraw).mockRejectedValue(new ApiError(503, '503', null))
    renderWithdraw()
    submitWithdraw()
    expect(await screen.findByRole('alert')).toHaveTextContent('退会の処理の結果を確認できませんでした。')
    expect(api.members.withdraw).toHaveBeenCalledTimes(2)
    expect(memberAuthMockModule.signOutMemberLocal).not.toHaveBeenCalled()
    expect(screen.queryByText(/退会の手続きが完了しました/)).toBeNull()
  })

  it('FE-MB-WD-08 503 の呼び直しが 403 member_withdrawn（退会は済んでいた）なら退会済みとして完了の画面へ移る', async () => {
    vi.mocked(api.members.withdraw)
      .mockRejectedValueOnce(new ApiError(503, '503', null))
      .mockRejectedValueOnce(new ApiError(403, '403', { code: 'member_withdrawn', message: '退会済み' }))
    renderWithdraw()
    submitWithdraw()
    expect(await screen.findByText(/退会の手続きが完了しました/)).toBeInTheDocument()
    expect(api.members.withdraw).toHaveBeenCalledTimes(2)
  })

  it('FE-MB-WD-09 503 以外の失敗（403 reauth_required）は呼び直さず、理由を出す', async () => {
    vi.mocked(api.members.withdraw).mockRejectedValue(new ApiError(403, '403', { code: 'reauth_required', message: 'x' }))
    renderWithdraw()
    submitWithdraw()
    expect(await screen.findByRole('alert')).toHaveTextContent('もう一度パスワードを入力してください。')
    expect(api.members.withdraw).toHaveBeenCalledTimes(1)
  })
})

describe('退会のあとのログアウトの失敗', () => {
  it('FE-MB-WD-11 退会のあとのログアウトが失敗（failed）したら、完了の画面へ移らず「ログアウトをやり直す」を出し、押して成功すれば完了の画面へ移る', async () => {
    memberAuthMockModule.signOutMemberLocal.mockResolvedValueOnce('failed').mockResolvedValueOnce('signedOut')
    renderWithdraw()
    submitWithdraw()
    expect(await screen.findByRole('alert')).toHaveTextContent('退会の手続きは済みましたが、この端末のログアウトができませんでした。')
    expect(screen.queryByText(/退会の手続きが完了しました/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'ログアウトをやり直す' }))
    expect(await screen.findByText(/退会の手続きが完了しました/)).toBeInTheDocument()
    // 退会 API は 1 回だけ（やり直しはログアウトだけ）
    expect(api.members.withdraw).toHaveBeenCalledTimes(1)
    expect(memberAuthMockModule.signOutMemberLocal).toHaveBeenCalledTimes(2)
    expect(memberAuthMockModule.signOutMemberLocal).toHaveBeenLastCalledWith(A.userId)
  })

  it('FE-MB-WD-12 やり直しのログアウトも失敗したら、文言を出して画面に留まる', async () => {
    memberAuthMockModule.signOutMemberLocal.mockResolvedValue('failed')
    renderWithdraw()
    submitWithdraw()
    fireEvent.click(await screen.findByRole('button', { name: 'ログアウトをやり直す' }))
    expect(await screen.findByText('この端末のログアウトができませんでした。通信の状態をご確認のうえ、もう一度お試しください。')).toBeInTheDocument()
    expect(screen.queryByText(/退会の手続きが完了しました/)).toBeNull()
    expect(api.members.withdraw).toHaveBeenCalledTimes(1)
  })
})

describe('退会の完了の画面', () => {
  it('FE-MB-WD-10 直接開いても会員をログアウトさせず、直接開いたときの案内を出す', async () => {
    renderWithdraw('/member/withdrawn')
    expect(screen.getByText(/このページは、退会の手続きが済んだあとに表示されます。/)).toBeInTheDocument()
    expect(screen.queryByText(/退会の手続きが完了しました/)).toBeNull()
    await waitFor(() => expect(memberAuthMockModule.signOutMemberLocal).not.toHaveBeenCalled())
  })
})
