/**
 * 会員の認証リンクの戻り先の画面のテスト
 * - メール確認（pages/member/MemberAuthConfirm.tsx・/member/auth/confirm）
 *   正常（リンクのトークンで setSession → 同じ会員なら、そのトークンで initialize → 会員情報の入力画面）・
 *   期限切れ（otp_expired）・ほかの種類のエラー・トークンが片方だけ（今のセッションに切り替えず「リンクが無効」）・
 *   確認の途中で別の会員に切り替わった（確定しない）・表示した時点で URL のトークンが消える・画面を離れたあとの応答で移動しない
 * - パスワード再設定（MemberAuthResetPassword.tsx・/member/auth/reset-password）
 *   正常（一時クライアントに setSession → updateUser → 片付けてログイン画面へ。「新しいパスワードでログインしてください」）・
 *   期限切れ・トークンが片方だけ・setSession の失敗・表示した時点で URL のトークンが消える・画面を離れたあとの応答で移動しない
 *
 * 会員のログイン（lib/member/memberAuth.ts）・一時クライアント（lib/memberSupabase.ts の createMemberTemporaryClient）・
 * api.members.initialize はモックにする（本物の Supabase・本番には接続しない）。URL は window.history で入れる
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react'
import { MemoryRouter, Routes, Route, Link, useLocation } from 'react-router-dom'
import { api } from '../../../lib/api/api'
import { LangProvider } from '../../../lib/lang/lang'
import MemberAuthConfirm from '../MemberAuthConfirm'
import MemberAuthResetPassword from '../MemberAuthResetPassword'
import MemberLogin from '../MemberLogin'
import { memberAuthMock, memberAuthMockModule, memberSession } from './memberAuthMock'

vi.mock('../../../lib/member/memberAuth', async () => (await import('./memberAuthMock')).memberAuthMockModule)
vi.mock('../../../lib/api/api', async (importActual) => {
  const actual = await importActual<typeof import('../../../lib/api/api')>()
  return { ...actual, api: { members: { initialize: vi.fn() } } }
})
/** 一時クライアントの偽物（再設定の画面が作る） */
const temp = vi.hoisted(() => ({
  client: null as null | { auth: { setSession: ReturnType<typeof import('vitest').vi.fn>; updateUser: ReturnType<typeof import('vitest').vi.fn>; dispose: ReturnType<typeof import('vitest').vi.fn> } },
  created: 0,
}))
vi.mock('../../../lib/memberSupabase', () => ({
  memberSupabase: null,
  createMemberTemporaryClient: () => { temp.created += 1; return temp.client },
}))

/** リンクの会員 A */
const A = memberSession('member-a', 'a@member.test', 'link-access')
/** 別の会員 B */
const B = memberSession('member-b', 'b@member.test')
/** 共有の会員用クライアントの偽物（メール確認の画面が setSession する） */
const sharedClient = { auth: { setSession: vi.fn() } }

/**
 * 今の場所を出す部品
 * @returns パスの表示
 */
function LocationProbe() {
  const loc = useLocation()
  return <p data-testid="loc">{loc.pathname}</p>
}

/**
 * 認証リンクの戻り先を、指定の URL（ハッシュ付き）で開く
 * @param url - 開く URL（パス＋クエリ＋ハッシュ）
 * @returns なし
 */
function openCallback(url: string) {
  window.history.replaceState({}, '', url)
  /** パスだけ */
  const path = url.split(/[?#]/)[0]
  render(
    <LangProvider>
      <MemoryRouter initialEntries={[path]}>
        {/* 画面を離れるためのリンク */}
        <Link to="/official/shop">ほかの画面へ</Link>
        <Routes>
          <Route path="/member/auth/confirm" element={<MemberAuthConfirm />} />
          <Route path="/member/auth/reset-password" element={<MemberAuthResetPassword />} />
          <Route path="/member/profile" element={<p>会員情報の入力画面</p>} />
          <Route path="/member/login" element={<MemberLogin />} />
          <Route path="/official/shop" element={<p>ショップ</p>} />
        </Routes>
        <LocationProbe />
      </MemoryRouter>
    </LangProvider>,
  )
}

/** 今の URL にトークン・エラーが残っていないか */
function expectUrlCleared() {
  expect(window.location.hash).toBe('')
  expect(window.location.search).toBe('')
  expect(window.location.href).not.toContain('link-access')
  expect(window.location.href).not.toContain('link-refresh')
}

/**
 * setSession の成功の応答を作る
 * @param userId - リンクの会員のユーザー ID
 * @returns setSession の戻り値の形
 */
function sessionOk(userId: string) {
  return { data: { session: { access_token: 'link-access', user: { id: userId } } }, error: null }
}

beforeEach(() => {
  localStorage.setItem('site-lang', 'ja')
  memberAuthMock.reset()
  memberAuthMockModule.loadMemberClient.mockResolvedValue(sharedClient)
  sharedClient.auth.setSession.mockReset().mockImplementation(async () => {
    // 共有クライアントにリンクのセッションが入ると、今のセッションもリンクの会員になる
    memberAuthMock.setCurrentOnly(A)
    return sessionOk(A.userId)
  })
  vi.mocked(api.members.initialize).mockReset().mockResolvedValue({ email: A.email } as never)
  temp.created = 0
  temp.client = { auth: { setSession: vi.fn().mockResolvedValue(sessionOk(A.userId)), updateUser: vi.fn().mockResolvedValue({ data: {}, error: null }), dispose: vi.fn().mockResolvedValue(undefined) } }
})

afterEach(() => {
  cleanup()
  window.history.replaceState({}, '', '/')
})

describe('メール確認のリンク（/member/auth/confirm）', () => {
  it('FE-MB-AC-01 正常: リンクのトークンで setSession し、同じ会員ならそのトークンで initialize して会員情報の入力画面へ移る', async () => {
    openCallback('/member/auth/confirm#access_token=link-access&refresh_token=link-refresh&type=signup')
    expect(await screen.findByText('会員情報の入力画面')).toBeInTheDocument()
    expect(sharedClient.auth.setSession).toHaveBeenCalledWith({ access_token: 'link-access', refresh_token: 'link-refresh' })
    expect(api.members.initialize).toHaveBeenCalledWith('link-access')
    expectUrlCleared()
  })

  it('FE-MB-AC-02 表示した時点で（setSession の応答より前に）URL のトークンが消える', async () => {
    sharedClient.auth.setSession.mockImplementation(() => new Promise(() => {}))
    openCallback('/member/auth/confirm#access_token=link-access&refresh_token=link-refresh&type=signup')
    expectUrlCleared()
    expect(screen.getByRole('status')).toHaveTextContent('確認しています...')
  })

  it('FE-MB-AC-03 期限切れ（otp_expired）なら setSession せず、期限切れの案内を出して URL を消す', async () => {
    openCallback('/member/auth/confirm#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired')
    expect(await screen.findByText(/確認のリンクの有効期限が切れています。/)).toBeInTheDocument()
    expect(sharedClient.auth.setSession).not.toHaveBeenCalled()
    expect(api.members.initialize).not.toHaveBeenCalled()
    expect(screen.getByRole('link', { name: 'ログイン画面へ' })).toHaveAttribute('href', '/member/login')
    expectUrlCleared()
  })

  it('FE-MB-AC-04 ほかの種類のエラー（クエリで届いた access_denied）は、使用済み・期限切れの可能性の案内になる', async () => {
    openCallback('/member/auth/confirm?error=access_denied&error_code=bad_link')
    expect(await screen.findByText(/メールアドレスを確認できませんでした。/)).toBeInTheDocument()
    expect(sharedClient.auth.setSession).not.toHaveBeenCalled()
    expectUrlCleared()
  })

  it('FE-MB-AC-05 トークンが片方だけなら、今のセッションに切り替えず「リンクが無効」と出す（initialize しない）', async () => {
    memberAuthMock.setSession(B)
    openCallback('/member/auth/confirm#access_token=link-access&type=signup')
    expect(await screen.findByText(/メールアドレスを確認できませんでした。/)).toBeInTheDocument()
    expect(sharedClient.auth.setSession).not.toHaveBeenCalled()
    expect(api.members.initialize).not.toHaveBeenCalled()
    expectUrlCleared()
  })

  it('FE-MB-AC-06 種類（type）だけが付いた URL も消し、「リンクが無効」と出す', async () => {
    openCallback('/member/auth/confirm#type=signup')
    expect(await screen.findByText(/メールアドレスを確認できませんでした。/)).toBeInTheDocument()
    expectUrlCleared()
  })

  it('FE-MB-AC-07 setSession に失敗したら「リンクが無効」と出す', async () => {
    sharedClient.auth.setSession.mockResolvedValue({ data: { session: null }, error: { message: 'invalid' } })
    openCallback('/member/auth/confirm#access_token=link-access&refresh_token=link-refresh&type=signup')
    expect(await screen.findByText(/メールアドレスを確認できませんでした。/)).toBeInTheDocument()
    expect(api.members.initialize).not.toHaveBeenCalled()
  })

  it('FE-MB-AC-08 確認の途中で別の会員 B に切り替わっていたら、会員登録を確定しない', async () => {
    sharedClient.auth.setSession.mockImplementation(async () => {
      // setSession のあと、別のタブで B がログインした
      memberAuthMock.setCurrentOnly(B)
      return sessionOk(A.userId)
    })
    openCallback('/member/auth/confirm#access_token=link-access&refresh_token=link-refresh&type=signup')
    expect(await screen.findByText(/確認の途中でログインの状態が変わったため、会員登録を確定しませんでした。/)).toBeInTheDocument()
    expect(api.members.initialize).not.toHaveBeenCalled()
  })

  it('FE-MB-AC-09 画面を離れたあとに setSession の応答が届いても、initialize せず、画面も移らない', async () => {
    /** setSession の応答を届ける関数 */
    let resolveSession: (v: unknown) => void = () => {}
    sharedClient.auth.setSession.mockImplementation(() => new Promise((r) => { resolveSession = r }))
    openCallback('/member/auth/confirm#access_token=link-access&refresh_token=link-refresh&type=signup')
    await waitFor(() => expect(sharedClient.auth.setSession).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('link', { name: 'ほかの画面へ' }))
    expect(await screen.findByText('ショップ')).toBeInTheDocument()
    memberAuthMock.setCurrentOnly(A)
    await act(async () => { resolveSession(sessionOk(A.userId)) })
    expect(api.members.initialize).not.toHaveBeenCalled()
    expect(screen.getByTestId('loc')).toHaveTextContent('/official/shop')
  })

  it('FE-MB-AC-10 画面を離れたあとに initialize の応答が届いても、会員情報の入力画面へ移らない', async () => {
    /** initialize の応答を届ける関数 */
    let resolveInit: (v: import('../../../lib/api/api').MemberProfile) => void = () => {}
    vi.mocked(api.members.initialize).mockImplementation(() => new Promise((r) => { resolveInit = r }))
    openCallback('/member/auth/confirm#access_token=link-access&refresh_token=link-refresh&type=signup')
    await waitFor(() => expect(api.members.initialize).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('link', { name: 'ほかの画面へ' }))
    await act(async () => { resolveInit({ email: A.email } as import('../../../lib/api/api').MemberProfile) })
    expect(screen.getByTestId('loc')).toHaveTextContent('/official/shop')
    expect(screen.queryByText('会員情報の入力画面')).toBeNull()
  })
})

// TODO: known issue — どちらの画面も URL の type（signup・recovery）を確かめていない。
// 再設定の画面にメール確認（type=signup）のリンクのトークンが付いて来ても、パスワードの入力を出す（逆も同じ）。
// 仕様で決まっていないため、今はテストで縛らない（PM に報告済み）

describe('パスワード再設定のリンク（/member/auth/reset-password）', () => {
  /**
   * 新しいパスワードを入れて設定する
   * @param pw - 新しいパスワード
   * @returns なし
   */
  async function submitPassword(pw = 'newpassword1') {
    fireEvent.change(await screen.findByLabelText('新しいパスワード（8文字以上）'), { target: { value: pw } })
    fireEvent.change(screen.getByLabelText('新しいパスワード（確認）'), { target: { value: pw } })
    fireEvent.click(screen.getByRole('button', { name: 'パスワードを設定する' }))
  }

  it('FE-MB-RP-01 正常: 一時クライアントに setSession し、updateUser で変えたら片付けてログイン画面へ移り、「新しいパスワードでログインしてください」と出す', async () => {
    openCallback('/member/auth/reset-password#access_token=link-access&refresh_token=link-refresh&type=recovery')
    expectUrlCleared()
    await submitPassword()
    expect(await screen.findByText('パスワードを変更しました。新しいパスワードでログインしてください。')).toBeInTheDocument()
    expect(screen.getByTestId('loc')).toHaveTextContent('/member/login')
    expect(temp.created).toBe(1)
    expect(temp.client!.auth.setSession).toHaveBeenCalledWith({ access_token: 'link-access', refresh_token: 'link-refresh' })
    expect(temp.client!.auth.updateUser).toHaveBeenCalledWith({ password: 'newpassword1' })
    expect(temp.client!.auth.dispose).toHaveBeenCalled()
    // 共有の会員用クライアントには触らない
    expect(sharedClient.auth.setSession).not.toHaveBeenCalled()
    expect(memberAuthMockModule.loadMemberClient).not.toHaveBeenCalled()
  })

  it('FE-MB-RP-02 表示した時点で（setSession の応答より前に）URL のトークンが消える', async () => {
    temp.client!.auth.setSession.mockImplementation(() => new Promise(() => {}))
    openCallback('/member/auth/reset-password#access_token=link-access&refresh_token=link-refresh&type=recovery')
    expectUrlCleared()
    expect(screen.getByRole('status')).toHaveTextContent('確認しています...')
  })

  it('FE-MB-RP-03 期限切れのリンクは一時クライアントを作らず、使えない旨と再設定のメールへのリンクを出す', async () => {
    openCallback('/member/auth/reset-password#error=access_denied&error_code=otp_expired')
    expect(await screen.findByText(/再設定のリンクが使用済みか、有効期限が切れています。/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '再設定のメールを送る' })).toHaveAttribute('href', '/member/forgot-password')
    expect(temp.created).toBe(0)
    expectUrlCleared()
  })

  it('FE-MB-RP-04 トークンが片方だけなら、使えない旨を出す（一時クライアントを作らない）', async () => {
    openCallback('/member/auth/reset-password#refresh_token=link-refresh&type=recovery')
    expect(await screen.findByText(/再設定のリンクが使用済みか、有効期限が切れています。/)).toBeInTheDocument()
    expect(temp.created).toBe(0)
    expectUrlCleared()
  })

  it('FE-MB-RP-05 setSession に失敗したら、使えない旨を出して一時クライアントを片付ける', async () => {
    temp.client!.auth.setSession.mockResolvedValue({ data: { session: null }, error: { message: 'expired' } })
    openCallback('/member/auth/reset-password#access_token=link-access&refresh_token=link-refresh&type=recovery')
    expect(await screen.findByText(/再設定のリンクが使用済みか、有効期限が切れています。/)).toBeInTheDocument()
    expect(temp.client!.auth.dispose).toHaveBeenCalled()
  })

  it('FE-MB-RP-06 今と同じパスワードは文言を出し、入力をやり直せる（一時クライアントは残す）', async () => {
    temp.client!.auth.updateUser.mockResolvedValueOnce({ data: {}, error: { code: 'same_password' } })
    openCallback('/member/auth/reset-password#access_token=link-access&refresh_token=link-refresh&type=recovery')
    await submitPassword()
    expect(await screen.findByRole('alert')).toHaveTextContent('今のパスワードと違うパスワードにしてください。')
    expect(temp.client!.auth.dispose).not.toHaveBeenCalled()
    await submitPassword('anotherpass2')
    expect(await screen.findByText(/新しいパスワードでログインしてください。/)).toBeInTheDocument()
  })

  it('FE-MB-RP-07 確認用のパスワードが違えば updateUser を呼ばない', async () => {
    openCallback('/member/auth/reset-password#access_token=link-access&refresh_token=link-refresh&type=recovery')
    fireEvent.change(await screen.findByLabelText('新しいパスワード（8文字以上）'), { target: { value: 'newpassword1' } })
    fireEvent.change(screen.getByLabelText('新しいパスワード（確認）'), { target: { value: 'newpassword2' } })
    fireEvent.click(screen.getByRole('button', { name: 'パスワードを設定する' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('確認用のパスワードが一致しません。')
    expect(temp.client!.auth.updateUser).not.toHaveBeenCalled()
  })

  it('FE-MB-RP-08 画面を離れたあとに updateUser の応答が届いても、ログイン画面へ移らない', async () => {
    /** updateUser の応答を届ける関数 */
    let resolveUpdate: (v: unknown) => void = () => {}
    temp.client!.auth.updateUser.mockImplementation(() => new Promise((r) => { resolveUpdate = r }))
    openCallback('/member/auth/reset-password#access_token=link-access&refresh_token=link-refresh&type=recovery')
    await submitPassword()
    await waitFor(() => expect(temp.client!.auth.updateUser).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('link', { name: 'ほかの画面へ' }))
    await act(async () => { resolveUpdate({ data: {}, error: null }) })
    expect(screen.getByTestId('loc')).toHaveTextContent('/official/shop')
  })

  it('FE-MB-RP-09 setSession の応答を待つ間に画面を離れると、一時クライアントを片付ける', async () => {
    /** setSession の応答を届ける関数 */
    let resolveSession: (v: unknown) => void = () => {}
    temp.client!.auth.setSession.mockImplementation(() => new Promise((r) => { resolveSession = r }))
    openCallback('/member/auth/reset-password#access_token=link-access&refresh_token=link-refresh&type=recovery')
    await waitFor(() => expect(temp.client!.auth.setSession).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('link', { name: 'ほかの画面へ' }))
    await act(async () => { resolveSession(sessionOk(A.userId)) })
    await waitFor(() => expect(temp.client!.auth.dispose).toHaveBeenCalled())
    expect(screen.getByTestId('loc')).toHaveTextContent('/official/shop')
  })
})
