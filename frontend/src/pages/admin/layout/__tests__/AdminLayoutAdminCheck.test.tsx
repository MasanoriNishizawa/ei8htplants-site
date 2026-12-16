/**
 * AdminLayout の管理者確認（GET /api/admin/me）のテスト
 *
 * 確かめること:
 * 1. 確認中は PageLoading だけが出て、子（管理画面の中身）・メニュー・ログインフォームは出ない
 * 2. 200 なら管理画面（メニューと中身）が出る
 * 3. 403 は signOut してログイン画面に「このアカウントには管理画面の権限がありません。」を出す
 * 4. 401（ApiError・トークン無しのローカル 401）は signOut してログイン画面に有効期限切れの文言を出す
 * 5. 500・通信エラーは中身を出さず、「確認できませんでした」と「もう一度確認する」「ログアウト」を出す。再試行で 200 なら入れる
 * 6. 同じユーザーのトークン更新（onAuthStateChange）では確認を呼び直さない
 * 7. ユーザーが変われば確認を呼び直す
 * 8. アンマウント後に確認が終わっても結果を反映しない（signOut もしない）
 * Supabase と api.admin.me はモックにして、本番には接続しない。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, act, fireEvent } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import AdminLayout from '../AdminLayout'
import { api, ApiError } from '../../../../lib/api/api'
import { supabase } from '../../../../lib/supabase'

/** supabase モックの状態（getSession の結果と、onAuthStateChange に登録された関数） */
const h = vi.hoisted(() => ({
  session: null as { user: { id: string }; access_token: string } | null,
  listener: null as null | ((event: string, session: unknown) => void),
  signOut: vi.fn(),
}))

vi.mock('../../../../lib/supabase', () => ({
  supabase: {
    auth: {
      getSession: vi.fn(() => Promise.resolve({ data: { session: h.session } })),
      onAuthStateChange: vi.fn((cb: (event: string, session: unknown) => void) => {
        h.listener = cb
        return { data: { subscription: { unsubscribe: vi.fn() } } }
      }),
      signInWithPassword: vi.fn(),
      signOut: (...a: unknown[]) => h.signOut(...a),
    },
  },
}))

/** 管理者確認 API のスパイ */
let meSpy: ReturnType<typeof vi.spyOn>

/**
 * テスト用のセッションを作る
 * 処理: ユーザー ID から、ユーザー・アクセストークンだけを持つ最小のセッションを組み立てる
 * @param id - ユーザー ID（トークンは `token-<id>` になる）
 * @param token - アクセストークンを指定したいとき（同じユーザーのトークン更新を作る用。省略時は `token-<id>`）
 * @returns user.id と access_token を持つセッション
 */
const sess = (id: string, token?: string) => ({ user: { id }, access_token: token ?? `token-${id}` })

/**
 * AdminLayout を /admin に描画する
 * 処理: MemoryRouter の中に、index の子（「ダッシュボードの中身」）を持つ AdminLayout を置く
 * @returns render の戻り値（unmount などを含む）
 */
function renderLayout() {
  return render(
    <MemoryRouter initialEntries={['/admin']}>
      <Routes>
        <Route path="/admin" element={<AdminLayout />}>
          <Route index element={<div>ダッシュボードの中身</div>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  )
}

/**
 * 解決・拒否を外から操作できる Promise を作る
 * 処理: Promise の resolve / reject を外へ取り出して返す（応答が返るタイミングをテストが決める用）
 * @returns promise 本体と、それを解決する resolve・拒否する reject
 */
function deferred<T>() {
  /** Promise を解決する関数 */
  let resolve!: (v: T) => void
  /** Promise を拒否する関数 */
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

beforeEach(() => {
  h.session = sess('u1')
  h.listener = null
  h.signOut.mockReset()
  h.signOut.mockResolvedValue({ error: null })
  meSpy = vi.spyOn(api.admin, 'me').mockResolvedValue({ ok: true })
})

describe('AdminLayout の管理者確認', () => {
  it('確認中は PageLoading だけが出て、中身・メニュー・ログインフォームは出ない', async () => {
    const d = deferred<{ ok: boolean }>()
    meSpy.mockReturnValue(d.promise)
    renderLayout()
    await waitFor(() => expect(meSpy).toHaveBeenCalledTimes(1))
    expect(screen.queryByText('ダッシュボードの中身')).not.toBeInTheDocument()
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'ログイン' })).not.toBeInTheDocument()
    // 確認が終わると中身が出る
    await act(async () => { d.resolve({ ok: true }) })
    expect(await screen.findByText('ダッシュボードの中身')).toBeInTheDocument()
  })

  it('200 なら管理画面のメニューと中身が出る', async () => {
    renderLayout()
    expect(await screen.findByText('ダッシュボードの中身')).toBeInTheDocument()
    expect(screen.getByRole('complementary')).toBeInTheDocument()
    expect(meSpy).toHaveBeenCalledTimes(1)
  })

  it('403 なら signOut してログイン画面に権限なしの文言を出し、中身は出さない', async () => {
    meSpy.mockRejectedValue(new ApiError(403, '403 forbidden', 'forbidden', null))
    renderLayout()
    expect(await screen.findByText('このアカウントには管理画面の権限がありません。')).toBeInTheDocument()
    expect(h.signOut).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'ログイン' })).toBeInTheDocument()
    expect(screen.queryByText('ダッシュボードの中身')).not.toBeInTheDocument()
  })

  it('401 なら signOut してログイン画面に有効期限切れの文言を出す', async () => {
    meSpy.mockRejectedValue(new ApiError(401, '401 unauthorized', 'unauthorized', null))
    renderLayout()
    expect(await screen.findByText('ログインの有効期限が切れました。もう一度ログインしてください。')).toBeInTheDocument()
    expect(h.signOut).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('ダッシュボードの中身')).not.toBeInTheDocument()
  })

  it('トークンが取れないローカルの 401（Error）でも有効期限切れの扱いになる', async () => {
    meSpy.mockRejectedValue(new Error('401 Unauthorized'))
    renderLayout()
    expect(await screen.findByText('ログインの有効期限が切れました。もう一度ログインしてください。')).toBeInTheDocument()
    expect(h.signOut).toHaveBeenCalledTimes(1)
  })

  it('500 なら中身は出さず、再試行とログアウトのボタンを出す（signOut はしない）', async () => {
    meSpy.mockRejectedValue(new ApiError(500, '500 server error', 'server error', null))
    renderLayout()
    expect(await screen.findByText('確認できませんでした。時間をおいてもう一度お試しください。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'もう一度確認する' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'ログアウト' })).toBeInTheDocument()
    expect(screen.queryByText('ダッシュボードの中身')).not.toBeInTheDocument()
    expect(h.signOut).not.toHaveBeenCalled()
  })

  it('通信エラー（TypeError）でも再試行画面になり、「もう一度確認する」で成功すれば入れる', async () => {
    meSpy.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    renderLayout()
    fireEvent.click(await screen.findByRole('button', { name: 'もう一度確認する' }))
    expect(await screen.findByText('ダッシュボードの中身')).toBeInTheDocument()
    expect(meSpy).toHaveBeenCalledTimes(2)
  })

  it('再試行画面の「ログアウト」で signOut してログイン画面に戻る', async () => {
    meSpy.mockRejectedValue(new ApiError(503, '503 unavailable', 'unavailable', null))
    renderLayout()
    fireEvent.click(await screen.findByRole('button', { name: 'ログアウト' }))
    expect(await screen.findByRole('button', { name: 'ログイン' })).toBeInTheDocument()
    expect(h.signOut).toHaveBeenCalledTimes(1)
  })

  it('同じユーザーのトークン更新では確認を呼び直さず、中身も出たままになる', async () => {
    renderLayout()
    await screen.findByText('ダッシュボードの中身')
    await act(async () => { h.listener?.('TOKEN_REFRESHED', sess('u1')) })
    expect(screen.getByText('ダッシュボードの中身')).toBeInTheDocument()
    expect(meSpy).toHaveBeenCalledTimes(1)
  })

  it('ユーザーが変わると確認を呼び直す', async () => {
    renderLayout()
    await screen.findByText('ダッシュボードの中身')
    // 確認の前後に getSession でも同じユーザーか確かめるため、モックのセッションも u2 にそろえる
    h.session = sess('u2')
    await act(async () => { h.listener?.('SIGNED_IN', sess('u2')) })
    await waitFor(() => expect(meSpy).toHaveBeenCalledTimes(2))
    expect(await screen.findByText('ダッシュボードの中身')).toBeInTheDocument()
  })

  it('別ユーザーへの切り替え中に前のユーザーの結果が返っても、新しい確認が終わるまで中身は出ない', async () => {
    const d1 = deferred<{ ok: boolean }>()
    const d2 = deferred<{ ok: boolean }>()
    meSpy.mockReturnValueOnce(d1.promise).mockReturnValueOnce(d2.promise)
    renderLayout()
    await waitFor(() => expect(meSpy).toHaveBeenCalledTimes(1))
    h.session = sess('u2')
    await act(async () => { h.listener?.('SIGNED_IN', sess('u2')) })
    await waitFor(() => expect(meSpy).toHaveBeenCalledTimes(2))
    await act(async () => { d1.resolve({ ok: true }) })
    expect(screen.queryByText('ダッシュボードの中身')).not.toBeInTheDocument()
    await act(async () => { d2.resolve({ ok: true }) })
    expect(await screen.findByText('ダッシュボードの中身')).toBeInTheDocument()
  })

  it('アンマウント後に 403 で確認が終わっても signOut などを反映しない', async () => {
    const d = deferred<{ ok: boolean }>()
    meSpy.mockReturnValue(d.promise)
    const { unmount } = renderLayout()
    await waitFor(() => expect(meSpy).toHaveBeenCalledTimes(1))
    unmount()
    await act(async () => { d.reject(new ApiError(403, '403 forbidden', 'forbidden', null)) })
    expect(h.signOut).not.toHaveBeenCalled()
  })

  it('未ログインなら確認を呼ばずにログインフォームを出す', async () => {
    h.session = null
    renderLayout()
    expect(await screen.findByRole('button', { name: 'ログイン' })).toBeInTheDocument()
    expect(meSpy).not.toHaveBeenCalled()
  })

  /**
   * getSession を n 回目の呼び出しだけ指定のセッションで返すようにする
   * @param session - 返すセッション（null なら未ログイン）
   * @returns なし
   */
  const nextGetSession = (session: ReturnType<typeof sess> | null) => {
    vi.mocked(supabase!.auth.getSession).mockResolvedValueOnce({ data: { session } } as never)
  }

  it('FE-ADC-14: 403 のとき signOut は { scope: "local" }（この端末だけ）で呼ばれる', async () => {
    meSpy.mockRejectedValue(new ApiError(403, '403 forbidden', 'forbidden', null))
    renderLayout()
    await screen.findByText('このアカウントには管理画面の権限がありません。')
    expect(h.signOut).toHaveBeenCalledWith({ scope: 'local' })
  })

  it('FE-ADC-15: 401 のとき signOut は { scope: "local" } で呼ばれる', async () => {
    meSpy.mockRejectedValue(new ApiError(401, '401 unauthorized', 'unauthorized', null))
    renderLayout()
    await screen.findByText('ログインの有効期限が切れました。もう一度ログインしてください。')
    expect(h.signOut).toHaveBeenCalledWith({ scope: 'local' })
  })

  it('FE-ADC-16: 「ログアウト」ボタンは引数なしの signOut() を呼ぶ（全端末のログアウト）', async () => {
    meSpy.mockRejectedValue(new ApiError(500, '500 server error', 'server error', null))
    renderLayout()
    fireEvent.click(await screen.findByRole('button', { name: 'ログアウト' }))
    await screen.findByRole('button', { name: 'ログイン' })
    expect(h.signOut).toHaveBeenCalledTimes(1)
    expect(h.signOut.mock.calls[0]).toEqual([])
  })

  it('FE-ADC-17: 確認の直前の getSession が別ユーザーを返したら、古いユーザーでは確認せず、新しいユーザーで確認し直す', async () => {
    // 1 回目（初回）は u1、2 回目（確認の直前）は u2、以降は u2
    nextGetSession(sess('u1'))
    nextGetSession(sess('u2'))
    h.session = sess('u2')
    renderLayout()
    expect(await screen.findByText('ダッシュボードの中身')).toBeInTheDocument()
    // u1 のトークンでは一度も確認していない
    expect(meSpy).toHaveBeenCalledTimes(1)
    expect(meSpy).toHaveBeenCalledWith('token-u2')
  })

  it('FE-ADC-18: api.admin.me の完了後の getSession が別ユーザーを返したら結果を捨て、新しいユーザーで確認し直す', async () => {
    const d1 = deferred<{ ok: boolean }>()
    const d2 = deferred<{ ok: boolean }>()
    meSpy.mockReturnValueOnce(d1.promise).mockReturnValueOnce(d2.promise)
    // 初回 u1・確認の直前 u1・確認の完了後 u2、以降は u2
    nextGetSession(sess('u1'))
    nextGetSession(sess('u1'))
    nextGetSession(sess('u2'))
    h.session = sess('u2')
    renderLayout()
    await waitFor(() => expect(meSpy).toHaveBeenCalledTimes(1))
    await act(async () => { d1.resolve({ ok: true }) })
    // u1 の結果は記録されず、u2 の確認が走る（それが終わるまで中身は出ない）
    await waitFor(() => expect(meSpy).toHaveBeenCalledTimes(2))
    expect(meSpy).toHaveBeenNthCalledWith(1, 'token-u1')
    expect(meSpy).toHaveBeenNthCalledWith(2, 'token-u2')
    expect(screen.queryByText('ダッシュボードの中身')).not.toBeInTheDocument()
    await act(async () => { d2.resolve({ ok: true }) })
    expect(await screen.findByText('ダッシュボードの中身')).toBeInTheDocument()
  })

  it('FE-ADC-19: 初回 getSession が遅れて返る前に onAuthStateChange が来たら、古い結果で userId を上書きしない', async () => {
    // 初回 getSession は止めておく（u1 の古い結果を後から返す）
    const first = deferred<{ data: { session: ReturnType<typeof sess> } }>()
    vi.mocked(supabase!.auth.getSession).mockImplementationOnce(() => first.promise as never)
    h.session = sess('u2')
    renderLayout()
    // 先に u2 のログインの通知が届く
    await act(async () => { h.listener?.('SIGNED_IN', sess('u2')) })
    expect(await screen.findByText('ダッシュボードの中身')).toBeInTheDocument()
    // そのあとに古い u1 の結果が返る
    await act(async () => { first.resolve({ data: { session: sess('u1') } }) })
    expect(screen.getByText('ダッシュボードの中身')).toBeInTheDocument()
    // u1 のトークンでは確認していない
    expect(meSpy).not.toHaveBeenCalledWith('token-u1')
    expect(meSpy).toHaveBeenCalledWith('token-u2')
  })

  it('FE-ADC-20: 403 のとき signOut の最中に SIGNED_OUT が届いても、権限なしの文言がログイン画面に残る', async () => {
    meSpy.mockRejectedValue(new ApiError(403, '403 forbidden', 'forbidden', null))
    // signOut の最中に SIGNED_OUT の通知を発火させる（確認の effect が cancelled になる状況）
    h.signOut.mockImplementation(async () => {
      await act(async () => { h.listener?.('SIGNED_OUT', null) })
      return { error: null }
    })
    renderLayout()
    expect(await screen.findByText('このアカウントには管理画面の権限がありません。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'ログイン' })).toBeInTheDocument()
    expect(screen.queryByText('ダッシュボードの中身')).not.toBeInTheDocument()
  })

  it('FE-ADC-21: 401 のときも signOut の最中に SIGNED_OUT が届いて、有効期限切れの文言が残る', async () => {
    meSpy.mockRejectedValue(new ApiError(401, '401 unauthorized', 'unauthorized', null))
    h.signOut.mockImplementation(async () => {
      await act(async () => { h.listener?.('SIGNED_OUT', null) })
      return { error: null }
    })
    renderLayout()
    expect(await screen.findByText('ログインの有効期限が切れました。もう一度ログインしてください。')).toBeInTheDocument()
  })
})

/**
 * 401・403 の返却前後でセッションが変わったときの扱い、{ ok: true } 以外の応答、パスワード state の消去のテスト
 * （Codex 再確認の指摘の修正）
 */
describe('AdminLayout の管理者確認（401・403 の再確認・応答の検証・パスワードの消去）', () => {
  /** 権限なしの文言 */
  const MSG_FORBIDDEN = 'このアカウントには管理画面の権限がありません。'
  /** 有効期限切れの文言 */
  const MSG_EXPIRED = 'ログインの有効期限が切れました。もう一度ログインしてください。'
  /** 再試行画面の文言 */
  const MSG_RETRY = '確認できませんでした。時間をおいてもう一度お試しください。'

  it('FE-ADC-22: 403 の返却前にセッションが別ユーザーへ切り替わったら、signOut も文言も出さず、新しいユーザーで確認し直す', async () => {
    const d1 = deferred<{ ok: boolean }>()
    meSpy.mockReturnValueOnce(d1.promise).mockResolvedValueOnce({ ok: true })
    renderLayout()
    await waitFor(() => expect(meSpy).toHaveBeenCalledTimes(1))
    // 403 が返る前に、別タブで u2 に切り替わった
    h.session = sess('u2')
    await act(async () => { d1.reject(new ApiError(403, '403 forbidden', 'forbidden', null)) })
    await waitFor(() => expect(meSpy).toHaveBeenCalledTimes(2))
    expect(meSpy).toHaveBeenNthCalledWith(2, 'token-u2')
    expect(await screen.findByText('ダッシュボードの中身')).toBeInTheDocument()
    expect(h.signOut).not.toHaveBeenCalled()
    expect(screen.queryByText(MSG_FORBIDDEN)).not.toBeInTheDocument()
  })

  it('FE-ADC-23: 401 の返却前に同じユーザーのトークンが更新されたら、signOut せず新しいトークンで再確認する', async () => {
    const d1 = deferred<{ ok: boolean }>()
    meSpy.mockReturnValueOnce(d1.promise).mockResolvedValueOnce({ ok: true })
    renderLayout()
    await waitFor(() => expect(meSpy).toHaveBeenCalledTimes(1))
    expect(meSpy).toHaveBeenNthCalledWith(1, 'token-u1')
    // 同じユーザーのままトークンだけ更新された
    h.session = sess('u1', 'token-u1-new')
    await act(async () => { d1.reject(new ApiError(401, '401 unauthorized', 'unauthorized', null)) })
    await waitFor(() => expect(meSpy).toHaveBeenCalledTimes(2))
    expect(meSpy).toHaveBeenNthCalledWith(2, 'token-u1-new')
    expect(await screen.findByText('ダッシュボードの中身')).toBeInTheDocument()
    expect(h.signOut).not.toHaveBeenCalled()
    expect(screen.queryByText(MSG_EXPIRED)).not.toBeInTheDocument()
  })

  it('FE-ADC-24: 403 のあとセッションが同じユーザー・同じトークンのままなら、signOut({ scope: "local" }) と権限なしの文言が出る', async () => {
    meSpy.mockRejectedValue(new ApiError(403, '403 forbidden', 'forbidden', null))
    renderLayout()
    expect(await screen.findByText(MSG_FORBIDDEN)).toBeInTheDocument()
    expect(h.signOut).toHaveBeenCalledTimes(1)
    expect(h.signOut).toHaveBeenCalledWith({ scope: 'local' })
    expect(meSpy).toHaveBeenCalledTimes(1)
  })

  it('FE-ADC-25: 401 のあとセッションが同じユーザー・同じトークンのままなら、signOut({ scope: "local" }) と有効期限切れの文言が出る', async () => {
    meSpy.mockRejectedValue(new ApiError(401, '401 unauthorized', 'unauthorized', null))
    renderLayout()
    expect(await screen.findByText(MSG_EXPIRED)).toBeInTheDocument()
    expect(h.signOut).toHaveBeenCalledTimes(1)
    expect(h.signOut).toHaveBeenCalledWith({ scope: 'local' })
    expect(meSpy).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['403', new ApiError(403, '403 forbidden', 'forbidden', null)],
    ['401', new ApiError(401, '401 unauthorized', 'unauthorized', null)],
  ])('FE-ADC-26: %s の比較用 getSession が reject したら、signOut せず再試行画面になる', async (_label, err) => {
    meSpy.mockRejectedValue(err)
    // 1 回目（初回）・2 回目（確認の直前）・3 回目（確認の完了後は呼ばれず 401・403 の比較用）の順。比較用だけ reject させる
    const gs = vi.mocked(supabase!.auth.getSession)
    gs.mockResolvedValueOnce({ data: { session: h.session } } as never)
    gs.mockResolvedValueOnce({ data: { session: h.session } } as never)
    gs.mockRejectedValueOnce(new Error('network'))
    renderLayout()
    expect(await screen.findByText(MSG_RETRY)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'もう一度確認する' })).toBeInTheDocument()
    expect(h.signOut).not.toHaveBeenCalled()
    expect(screen.queryByText('ダッシュボードの中身')).not.toBeInTheDocument()
  })

  it.each([
    ['{ ok: false }', { ok: false }],
    ['{}', {}],
    ['null', null],
  ])('FE-ADC-27: 200 でも応答が %s なら管理者にせず、再試行画面になり signOut もしない', async (_label, body) => {
    meSpy.mockResolvedValue(body as never)
    renderLayout()
    expect(await screen.findByText(MSG_RETRY)).toBeInTheDocument()
    expect(h.signOut).not.toHaveBeenCalled()
    expect(screen.queryByText('ダッシュボードの中身')).not.toBeInTheDocument()
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument()
  })

  /**
   * 未ログインの状態からログインフォームでメールアドレスとパスワードを入れて送信する
   * @param signIn - signInWithPassword の結果（成功ならログイン後のセッションを返す）
   * @returns 送信操作までを行う Promise（結果の確認は各テストが行う）
   */
  async function typeAndLogin(signIn: 'ok' | 'fail') {
    h.session = null
    const sb = supabase!.auth.signInWithPassword as ReturnType<typeof vi.fn>
    if (signIn === 'ok') {
      sb.mockImplementation(async () => { h.session = sess('u1'); return { data: { session: sess('u1') }, error: null } })
    } else {
      sb.mockResolvedValue({ data: { session: null }, error: { message: 'Invalid login credentials' } })
    }
    renderLayout()
    fireEvent.change(await screen.findByLabelText('ID'), { target: { value: 'admin@example.com' } })
    fireEvent.change(screen.getByLabelText('パスワード'), { target: { value: 'secret-pass' } })
    fireEvent.click(screen.getByRole('button', { name: 'ログイン' }))
  }

  it('FE-ADC-28: ログイン成功のあと 403 でログアウトされたら、パスワード欄は空でメールアドレスは残る', async () => {
    meSpy.mockRejectedValue(new ApiError(403, '403 forbidden', 'forbidden', null))
    await typeAndLogin('ok')
    expect(await screen.findByText(MSG_FORBIDDEN)).toBeInTheDocument()
    expect(screen.getByLabelText('パスワード')).toHaveValue('')
    expect(screen.getByLabelText('ID')).toHaveValue('admin@example.com')
  })

  it('FE-ADC-29: ログイン成功のあと 401 でログアウトされたら、パスワード欄は空でメールアドレスは残る', async () => {
    meSpy.mockRejectedValue(new ApiError(401, '401 unauthorized', 'unauthorized', null))
    await typeAndLogin('ok')
    expect(await screen.findByText(MSG_EXPIRED)).toBeInTheDocument()
    expect(screen.getByLabelText('パスワード')).toHaveValue('')
    expect(screen.getByLabelText('ID')).toHaveValue('admin@example.com')
  })

  it('FE-ADC-30: 通常のログアウトのあと、パスワード欄は空になる', async () => {
    await typeAndLogin('ok')
    expect(await screen.findByText('ダッシュボードの中身')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'ログアウト' }))
    expect(await screen.findByRole('button', { name: 'ログイン' })).toBeInTheDocument()
    expect(screen.getByLabelText('パスワード')).toHaveValue('')
  })

  it('FE-ADC-31: 確認エラー画面のログアウトのあと、パスワード欄は空になる', async () => {
    meSpy.mockRejectedValue(new ApiError(500, '500 server error', 'server error', null))
    await typeAndLogin('ok')
    fireEvent.click(await screen.findByRole('button', { name: 'ログアウト' }))
    expect(await screen.findByRole('button', { name: 'ログイン' })).toBeInTheDocument()
    expect(screen.getByLabelText('パスワード')).toHaveValue('')
  })

  it('FE-ADC-32: onAuthStateChange で session が無くなったら、パスワード欄は空になる', async () => {
    await typeAndLogin('ok')
    expect(await screen.findByText('ダッシュボードの中身')).toBeInTheDocument()
    h.session = null
    await act(async () => { h.listener?.('SIGNED_OUT', null) })
    expect(await screen.findByRole('button', { name: 'ログイン' })).toBeInTheDocument()
    expect(screen.getByLabelText('パスワード')).toHaveValue('')
  })

  it('FE-ADC-33: ログインに失敗したときは、入力したパスワードとメールアドレスが残り、エラーが出る', async () => {
    await typeAndLogin('fail')
    expect(await screen.findByText('Invalid login credentials')).toBeInTheDocument()
    expect(screen.getByLabelText('パスワード')).toHaveValue('secret-pass')
    expect(screen.getByLabelText('ID')).toHaveValue('admin@example.com')
    expect(meSpy).not.toHaveBeenCalled()
  })
})
