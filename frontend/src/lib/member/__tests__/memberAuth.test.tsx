/**
 * 会員のログインの部品（lib/member/memberAuth.ts）のテスト
 * - signOutMemberLocal: scope 'local' でログアウトし、保存キー ei8ht-member-auth が消えたことを確かめて 'signedOut'。
 *   SDK のエラー・保存キーの残りは 'failed'。保存されているのが別の会員なら、その会員を消さずに 'otherMember'
 * - useMemberSession: 最初の確認に失敗したら 'error'。retry で確認をやり直せる。ログイン中・未ログイン・設定なし（unavailable）
 * - loadMemberProfile: 403 member_not_initialized なら initialize を呼んで続ける
 *
 * 会員用クライアント（lib/memberSupabase.ts）は偽物にする（本物の Supabase には接続しない）
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { ApiError, api } from '../../api/api'
import { loadMemberProfile, signOutMemberLocal, useMemberSession } from '../memberAuth'

/** 会員用クライアントの偽物の状態 */
const fake = vi.hoisted(() => ({
  /** クライアントを返すか（null なら設定なし） */
  exists: true,
  /** signOut の動き */
  signOut: null as null | ((opts: unknown) => Promise<{ error: unknown }>),
  /** getSession の動き */
  getSession: null as null | (() => Promise<unknown>),
}))

vi.mock('../../memberSupabase', () => ({
  get memberSupabase() {
    if (!fake.exists) return null
    return {
      auth: {
        signOut: (opts: unknown) => fake.signOut!(opts),
        getSession: () => fake.getSession!(),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
      },
    }
  },
}))
vi.mock('../../api/api', async (importActual) => {
  const actual = await importActual<typeof import('../../api/api')>()
  return { ...actual, api: { members: { me: vi.fn(), initialize: vi.fn() } } }
})

/** 会員用の保存キー */
const KEY = 'ei8ht-member-auth'

/**
 * 保存キーに入れるセッションの JSON を作る
 * @param userId - 会員のユーザー ID
 * @returns JSON 文字列
 */
const stored = (userId: string) => JSON.stringify({ access_token: 't', user: { id: userId } })

beforeEach(() => {
  localStorage.clear()
  fake.exists = true
  // 既定: signOut は保存キーを消して成功する
  fake.signOut = vi.fn(async () => { localStorage.removeItem(KEY); return { error: null } })
  fake.getSession = vi.fn(async () => ({ data: { session: null }, error: null }))
})

describe('signOutMemberLocal', () => {
  it('FE-MB-AU-01 scope local でログアウトし、保存キーが消えたら signedOut', async () => {
    localStorage.setItem(KEY, stored('member-a'))
    expect(await signOutMemberLocal('member-a')).toBe('signedOut')
    expect(fake.signOut).toHaveBeenCalledWith({ scope: 'local' })
    expect(localStorage.getItem(KEY)).toBeNull()
  })

  it('FE-MB-AU-02 SDK がエラーを返すと failed（ログアウトできたことにしない）', async () => {
    localStorage.setItem(KEY, stored('member-a'))
    fake.signOut = vi.fn(async () => ({ error: { message: 'network' } }))
    expect(await signOutMemberLocal('member-a')).toBe('failed')
  })

  it('FE-MB-AU-03 SDK は成功でも保存キーが残っていれば failed', async () => {
    localStorage.setItem(KEY, stored('member-a'))
    fake.signOut = vi.fn(async () => ({ error: null }))
    expect(await signOutMemberLocal('member-a')).toBe('failed')
  })

  it('FE-MB-AU-04 SDK が例外を投げても例外を外に出さず failed', async () => {
    localStorage.setItem(KEY, stored('member-a'))
    fake.signOut = vi.fn(async () => { throw new Error('boom') })
    await expect(signOutMemberLocal('member-a')).resolves.toBe('failed')
  })

  it('FE-MB-AU-05 保存されているのが別の会員なら、signOut を呼ばずに otherMember（その会員のログインは消さない）', async () => {
    localStorage.setItem(KEY, stored('member-b'))
    expect(await signOutMemberLocal('member-a')).toBe('otherMember')
    expect(fake.signOut).not.toHaveBeenCalled()
    expect(localStorage.getItem(KEY)).not.toBeNull()
  })

  it('FE-MB-AU-06 対象を省略すると、保存されている会員をログアウトする', async () => {
    localStorage.setItem(KEY, stored('member-a'))
    expect(await signOutMemberLocal()).toBe('signedOut')
  })

  it('FE-MB-AU-07 会員用クライアントが無い（設定なし）なら何もせず signedOut', async () => {
    fake.exists = false
    expect(await signOutMemberLocal('member-a')).toBe('signedOut')
  })
})

/**
 * useMemberSession の状態を出す部品
 * @returns 状態と retry のボタン
 */
function SessionProbe() {
  const s = useMemberSession()
  return (
    <div>
      <p data-testid="status">{s.status}</p>
      <p data-testid="user">{s.session?.userId ?? ''}</p>
      <button type="button" onClick={() => s.retry?.()}>やり直す</button>
    </div>
  )
}

describe('useMemberSession', () => {
  it('FE-MB-AU-08 ログイン中のセッションがあれば signedIn と会員 ID を返す', async () => {
    fake.getSession = vi.fn(async () => ({ data: { session: { access_token: 't', user: { id: 'member-a', email: 'a@member.test' } } }, error: null }))
    render(<SessionProbe />)
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('signedIn'))
    expect(screen.getByTestId('user')).toHaveTextContent('member-a')
  })

  it('FE-MB-AU-09 最初の確認に失敗すると error になり、retry でやり直して成功すれば signedOut になる', async () => {
    fake.getSession = vi.fn(async () => { throw new Error('network') })
    render(<SessionProbe />)
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('error'))
    fake.getSession = vi.fn(async () => ({ data: { session: null }, error: null }))
    fireEvent.click(screen.getByRole('button', { name: 'やり直す' }))
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('signedOut'))
  })

  it('FE-MB-AU-10 getSession が error を返したときも error になる', async () => {
    fake.getSession = vi.fn(async () => ({ data: { session: null }, error: { message: 'x' } }))
    render(<SessionProbe />)
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('error'))
  })

  it('FE-MB-AU-11 会員用クライアントが無ければ unavailable', async () => {
    fake.exists = false
    render(<SessionProbe />)
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('unavailable'))
  })
})

describe('loadMemberProfile', () => {
  it('FE-MB-AU-12 403 member_not_initialized なら initialize を呼んで、その結果を返す', async () => {
    vi.mocked(api.members.me).mockRejectedValue(new ApiError(403, '403', { code: 'member_not_initialized', message: 'x' }))
    vi.mocked(api.members.initialize).mockResolvedValue({ email: 'a@member.test' } as never)
    expect(await loadMemberProfile()).toEqual({ email: 'a@member.test' })
    expect(api.members.initialize).toHaveBeenCalledTimes(1)
  })

  it('FE-MB-AU-13 それ以外の失敗（403 member_withdrawn）は initialize を呼ばずにそのまま投げる', async () => {
    vi.mocked(api.members.initialize).mockReset()
    vi.mocked(api.members.me).mockRejectedValue(new ApiError(403, '403', { code: 'member_withdrawn', message: 'x' }))
    await expect(loadMemberProfile()).rejects.toBeInstanceOf(ApiError)
    expect(api.members.initialize).not.toHaveBeenCalled()
  })

  it('FE-MB-AU-14 一時的なサーバーエラー（503）は自動でやり直し、2 回目で読めれば会員情報を返す', async () => {
    vi.mocked(api.members.me).mockReset()
    vi.mocked(api.members.me)
      .mockRejectedValueOnce(new ApiError(503, '503', 'unavailable'))
      .mockResolvedValueOnce({ email: 'a@member.test' } as never)
    expect(await loadMemberProfile()).toEqual({ email: 'a@member.test' })
    expect(api.members.me).toHaveBeenCalledTimes(2)
  })

  it('FE-MB-AU-15 サーバーエラーが続くときは、最初と 2 回のやり直しの計 3 回で諦めて投げる', async () => {
    vi.mocked(api.members.me).mockReset()
    vi.mocked(api.members.me).mockRejectedValue(new ApiError(503, '503', 'unavailable'))
    await expect(loadMemberProfile()).rejects.toBeInstanceOf(ApiError)
    expect(api.members.me).toHaveBeenCalledTimes(3)
  })

  it('FE-MB-AU-16 やり直しても変わらない失敗（401・429）は 1 回で投げる', async () => {
    for (const status of [401, 429]) {
      vi.mocked(api.members.me).mockReset()
      vi.mocked(api.members.me).mockRejectedValue(new ApiError(status, String(status), 'x'))
      await expect(loadMemberProfile()).rejects.toBeInstanceOf(ApiError)
      expect(api.members.me).toHaveBeenCalledTimes(1)
    }
  })
})
