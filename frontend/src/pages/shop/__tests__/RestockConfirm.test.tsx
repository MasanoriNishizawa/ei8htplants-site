/**
 * pages/shop/RestockConfirm.tsx（再入荷通知の確認ページ。確認メールのリンクの行き先）のテスト
 * 開いただけでは API を呼ばず、ボタンを押したときだけ POST する。成功・無効（404・token なし）・通信失敗（再試行）・noindex・token 変更時の初期化を確かめる。
 * api はモックで、本番には接続しない
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Link } from 'react-router-dom'
import RestockConfirm from '../RestockConfirm'
import { LangProvider } from '../../../lib/lang/lang'
import { api } from '../../../lib/api/api'

vi.mock('../../../lib/api/api', async (importActual) => {
  const actual = await importActual<typeof import('../../../lib/api/api')>()
  return { ...actual, api: { products: { confirmRestock: vi.fn() } } }
})

/** confirmRestock のモック */
const confirm = vi.mocked(api.products.confirmRestock)

/**
 * 確認ページを描画する
 * @param url - 初期 URL
 * @returns render の結果
 */
function renderPage(url = '/official/restock-confirm?token=valid') {
  return render(<LangProvider><MemoryRouter initialEntries={[url]}><RestockConfirm /></MemoryRouter></LangProvider>)
}

/**
 * HTTP ステータス付きのエラーを作る（api の request が投げる形）
 * @param status - HTTP ステータス
 * @returns Error
 */
function httpError(status: number): Error {
  return new Error(`${status} error`)
}

/** ボタン待ちの確認ボタン */
const registerButton = () => screen.getByRole('button', { name: '再入荷通知を登録する' })

describe('RestockConfirm', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('site-lang', 'ja')
    confirm.mockReset()
  })

  it('開いただけでは API を呼ばず、確認の問いかけとボタンだけが出る', async () => {
    renderPage()
    expect(screen.getByText('この内容で再入荷通知を登録しますか')).toBeInTheDocument()
    expect(registerButton()).toBeEnabled()
    await new Promise((r) => setTimeout(r, 50))
    expect(confirm).not.toHaveBeenCalled()
  })

  it('ボタンを押すと token を送り、成功すると商品名つきの完了文が出てボタンは消える', async () => {
    confirm.mockResolvedValue({ ok: true, product_name: 'アガベ チタノタ' })
    renderPage()
    await userEvent.click(registerButton())
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('アガベ チタノタの再入荷通知を登録しました'))
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(confirm).toHaveBeenCalledWith('valid')
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.getByRole('link', { name: /Shop 一覧に戻る/ })).toHaveAttribute('href', '/official/shop')
  })

  it('送信中はボタンが無効で「登録しています...」と出て、二重に押しても 1 回しか送らない', async () => {
    let resolve!: (v: { ok: boolean; product_name: string }) => void
    confirm.mockReturnValue(new Promise((r) => { resolve = r }))
    renderPage()
    await userEvent.click(registerButton())
    const busy = screen.getByRole('button', { name: '登録しています...' })
    expect(busy).toBeDisabled()
    await userEvent.click(busy)
    expect(confirm).toHaveBeenCalledTimes(1)
    resolve({ ok: true, product_name: '鉢A' })
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('鉢A'))
  })

  it('404 が返ると「リンクが無効です。確認メールをもう一度ご請求ください。」になり再試行ボタンは出ない', async () => {
    confirm.mockRejectedValue(httpError(404))
    renderPage('/official/restock-confirm?token=old')
    await userEvent.click(registerButton())
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('リンクが無効です。確認メールをもう一度ご請求ください。'))
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('token が無いと API を呼ばずに無効の文言が出て、ボタンもない', () => {
    renderPage('/official/restock-confirm')
    expect(screen.getByRole('alert')).toHaveTextContent('リンクが無効です。確認メールをもう一度ご請求ください。')
    expect(screen.queryByRole('button')).toBeNull()
    expect(confirm).not.toHaveBeenCalled()
  })

  it('token が空文字のときも API を呼ばず無効表示になる', () => {
    renderPage('/official/restock-confirm?token=')
    expect(screen.getByRole('alert')).toHaveTextContent('リンクが無効です')
    expect(confirm).not.toHaveBeenCalled()
  })

  it('通信に失敗すると再試行ボタンが出て、押すともう一度送って成功する', async () => {
    confirm.mockRejectedValueOnce(new Error('network'))
    renderPage()
    await userEvent.click(registerButton())
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('通信に失敗しました'))
    confirm.mockResolvedValueOnce({ ok: true, product_name: '鉢A' })
    await userEvent.click(screen.getByRole('button', { name: 'もう一度試す' }))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('鉢Aの再入荷通知を登録しました'))
    expect(confirm).toHaveBeenCalledTimes(2)
  })

  it('500 など 404 以外のエラーは通信失敗として扱い、無効表示にはしない', async () => {
    confirm.mockRejectedValue(httpError(500))
    renderPage()
    await userEvent.click(registerButton())
    await waitFor(() => expect(screen.getByRole('button', { name: 'もう一度試す' })).toBeInTheDocument())
    expect(screen.queryByText(/リンクが無効です/)).toBeNull()
  })

  it('英語表示では問いかけ・ボタン・完了文が英語になる', async () => {
    localStorage.setItem('site-lang', 'en')
    confirm.mockResolvedValue({ ok: true, product_name: 'Pot A' })
    renderPage()
    expect(screen.getByText('Register for restock notifications?')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Register for notifications' }))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('You are registered for restock notifications for Pot A'))
  })

  it('英語表示の無効リンクは英語で出る', () => {
    localStorage.setItem('site-lang', 'en')
    renderPage('/official/restock-confirm')
    expect(screen.getByRole('alert')).toHaveTextContent('This link is invalid. Please request the confirmation email again.')
  })

  it('noindex の meta が出ている', () => {
    renderPage()
    expect(document.querySelector('meta[name="robots"][content="noindex"]')).not.toBeNull()
  })

  it('token が変わるとボタン待ちに戻り、前の token の完了表示は残らない', async () => {
    confirm.mockResolvedValue({ ok: true, product_name: '鉢A' })
    render(
      <LangProvider>
        <MemoryRouter initialEntries={['/official/restock-confirm?token=t1']}>
          <Link to="/official/restock-confirm?token=t2">別のリンク</Link>
          <RestockConfirm />
        </MemoryRouter>
      </LangProvider>,
    )
    await userEvent.click(registerButton())
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('鉢A'))
    await userEvent.click(screen.getByRole('link', { name: '別のリンク' }))
    expect(screen.queryByRole('status')).toBeNull()
    expect(registerButton()).toBeEnabled()
    expect(confirm).toHaveBeenCalledTimes(1)
  })

  it('token が変わったあとに前の token の古い応答が届いても、新しい画面を上書きしない', async () => {
    let resolveOld!: (v: { ok: boolean; product_name: string }) => void
    confirm.mockReturnValueOnce(new Promise((r) => { resolveOld = r }))
    render(
      <LangProvider>
        <MemoryRouter initialEntries={['/official/restock-confirm?token=t1']}>
          <Link to="/official/restock-confirm?token=t2">別のリンク</Link>
          <RestockConfirm />
        </MemoryRouter>
      </LangProvider>,
    )
    await userEvent.click(registerButton())
    expect(screen.getByRole('button', { name: '登録しています...' })).toBeDisabled()
    await userEvent.click(screen.getByRole('link', { name: '別のリンク' }))
    // 新しい token の画面はボタン待ち
    expect(registerButton()).toBeEnabled()
    // 古い応答が届いても、新しい画面は完了表示にならない
    resolveOld({ ok: true, product_name: '古い鉢' })
    await new Promise((r) => setTimeout(r, 50))
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.queryByText(/古い鉢/)).toBeNull()
    expect(registerButton()).toBeEnabled()
  })
  it('A の応答を保留したまま B に移って B を送信中にしても、A の応答が来ても B の表示は変わらない', async () => {
    let resolveA!: (v: { ok: boolean; product_name: string }) => void
    let resolveB!: (v: { ok: boolean; product_name: string }) => void
    confirm.mockReturnValueOnce(new Promise((r) => { resolveA = r }))
    confirm.mockReturnValueOnce(new Promise((r) => { resolveB = r }))
    render(
      <LangProvider>
        <MemoryRouter initialEntries={['/official/restock-confirm?token=A']}>
          <Link to="/official/restock-confirm?token=B">別のリンク</Link>
          <RestockConfirm />
        </MemoryRouter>
      </LangProvider>,
    )
    // A を送信して応答を保留
    await userEvent.click(registerButton())
    expect(confirm).toHaveBeenLastCalledWith('A')
    // 同じ画面で B に移り、B を送信（応答は保留）
    await userEvent.click(screen.getByRole('link', { name: '別のリンク' }))
    await userEvent.click(registerButton())
    expect(confirm).toHaveBeenLastCalledWith('B')
    expect(screen.getByRole('button', { name: '登録しています...' })).toBeDisabled()
    // A の応答が解決しても B の送信中表示は保たれる
    resolveA({ ok: true, product_name: '鉢A' })
    await new Promise((r) => setTimeout(r, 50))
    expect(screen.getByRole('button', { name: '登録しています...' })).toBeDisabled()
    expect(screen.queryByRole('status')).toBeNull()
    // B の応答で B の完了表示になり、A の商品名は出ない
    resolveB({ ok: true, product_name: '鉢B' })
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('鉢Bの再入荷通知を登録しました'))
    expect(screen.queryByText(/鉢A/)).toBeNull()
    // A の応答が B の完了後に届いても完了表示は B のまま
    resolveA({ ok: true, product_name: '鉢A' })
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.getByRole('status')).toHaveTextContent('鉢B')
  })
})
