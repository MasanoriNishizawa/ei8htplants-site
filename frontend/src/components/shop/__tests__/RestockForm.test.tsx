/**
 * components/shop/RestockForm.tsx（売り切れ商品の再入荷通知フォーム）のテスト
 * 成功・形式エラー・API 失敗・送信中の表示・言語の引き渡しを確かめる。api はモックで、本番には接続しない
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import RestockForm from '../RestockForm'
import { LangProvider } from '../../../lib/lang/lang'
import { api } from '../../../lib/api/api'

vi.mock('../../../lib/api/api', () => ({
  api: { products: { subscribeRestock: vi.fn() } },
}))

/** subscribeRestock のモック */
const subscribe = vi.mocked(api.products.subscribeRestock)

/**
 * フォームを描画する
 * @returns render の結果
 */
function renderForm() {
  return render(<LangProvider><RestockForm productId="p-9" /></LangProvider>)
}

describe('RestockForm', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('site-lang', 'ja')
    subscribe.mockReset()
  })

  it('正しいメールを入れて送ると、商品 ID・メール・言語つきで API が呼ばれ、完了表示に変わる', async () => {
    subscribe.mockResolvedValue({ ok: true })
    renderForm()
    await userEvent.type(screen.getByLabelText('メールアドレス'), ' me@example.com ')
    await userEvent.click(screen.getByRole('button', { name: '再入荷を知らせる' }))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('確認メールを送りました。メール内のリンクを押すと登録が完了します。'))
    expect(subscribe).toHaveBeenCalledWith({ product_id: 'p-9', email: 'me@example.com', lang: 'ja' })
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('メールの形式が違うとエラーを出し、API は呼ばれない', async () => {
    renderForm()
    await userEvent.type(screen.getByLabelText('メールアドレス'), 'not-an-email')
    await userEvent.click(screen.getByRole('button', { name: '再入荷を知らせる' }))
    expect(screen.getByRole('alert')).toHaveTextContent('メールアドレスの形式を確認してください。')
    expect(subscribe).not.toHaveBeenCalled()
  })

  it('空のまま送るとエラーになり API は呼ばれない', async () => {
    renderForm()
    await userEvent.click(screen.getByRole('button', { name: '再入荷を知らせる' }))
    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(subscribe).not.toHaveBeenCalled()
  })

  it('API が失敗するとエラー文を出し、フォームは残って再送できる', async () => {
    subscribe.mockRejectedValueOnce(new Error('500'))
    renderForm()
    await userEvent.type(screen.getByLabelText('メールアドレス'), 'me@example.com')
    await userEvent.click(screen.getByRole('button', { name: '再入荷を知らせる' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('登録できませんでした'))
    expect(screen.queryByRole('status')).toBeNull()
    subscribe.mockResolvedValueOnce({ ok: true })
    await userEvent.click(screen.getByRole('button', { name: '再入荷を知らせる' }))
    await waitFor(() => expect(screen.getByRole('status')).toBeInTheDocument())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('形式エラーのあとに正しいメールで送ると、エラーが消えて成功する', async () => {
    subscribe.mockResolvedValue({ ok: true })
    renderForm()
    const input = screen.getByLabelText('メールアドレス')
    await userEvent.type(input, 'bad')
    await userEvent.click(screen.getByRole('button', { name: '再入荷を知らせる' }))
    expect(screen.getByRole('alert')).toBeInTheDocument()
    await userEvent.clear(input)
    await userEvent.type(input, 'ok@example.com')
    await userEvent.click(screen.getByRole('button', { name: '再入荷を知らせる' }))
    await waitFor(() => expect(screen.getByRole('status')).toBeInTheDocument())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('送信中はボタンが無効になり「送信中...」と出る', async () => {
    let resolve!: (v: { ok: boolean }) => void
    subscribe.mockReturnValue(new Promise((r) => { resolve = r }))
    renderForm()
    await userEvent.type(screen.getByLabelText('メールアドレス'), 'me@example.com')
    await userEvent.click(screen.getByRole('button', { name: '再入荷を知らせる' }))
    expect(screen.getByRole('button', { name: '送信中...' })).toBeDisabled()
    resolve({ ok: true })
    await waitFor(() => expect(screen.getByRole('status')).toBeInTheDocument())
  })

  it('英語表示では英語の文言になり、lang=en で API が呼ばれる', async () => {
    localStorage.setItem('site-lang', 'en')
    subscribe.mockResolvedValue({ ok: true })
    renderForm()
    await userEvent.type(screen.getByLabelText('Email address'), 'me@example.com')
    await userEvent.click(screen.getByRole('button', { name: 'Notify me' }))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('We have sent you a confirmation email. Click the link in it to complete your registration.'))
    expect(subscribe).toHaveBeenCalledWith({ product_id: 'p-9', email: 'me@example.com', lang: 'en' })
  })

  it('英語表示の形式エラーは英語で出る', async () => {
    localStorage.setItem('site-lang', 'en')
    renderForm()
    await userEvent.click(screen.getByRole('button', { name: 'Notify me' }))
    expect(screen.getByRole('alert')).toHaveTextContent('Please check the email address format.')
  })
})
