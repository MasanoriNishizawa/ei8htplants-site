/**
 * 会員登録の画面（pages/member/MemberRegister.tsx）の「同意のチェック」のテスト
 * - チェックが無いと登録ボタンは無効で、案内を出し、signUp を呼ばない（Enter での送信も同じ）
 * - チェックすると押せて signUp を呼ぶ。外すとまた無効になる
 * - 会員規約・プライバシーポリシーのリンクは新しいタブで開く
 * 会員用クライアント（本物の Supabase）には接続せず、memberAuth を偽物にして signUp の呼び出しを数える
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { LangProvider } from '../../../lib/lang/lang'
import MemberRegister from '../MemberRegister'

// 会員用クライアントの signUp（成功を返す）。呼ばれた回数と引数を確かめる
const signUp = vi.hoisted(() => vi.fn())

vi.mock('../../../lib/member/memberAuth', () => ({
  loadMemberClient: async () => ({ auth: { signUp } }),
}))

/**
 * 登録画面を描画する
 * @returns render の結果
 */
function renderPage() {
  return render(
    <LangProvider>
      <MemoryRouter>
        <MemberRegister />
      </MemoryRouter>
    </LangProvider>
  )
}

/**
 * メールアドレスと、一致する 8 文字以上のパスワードを入れる
 * @returns なし
 */
function fillForm() {
  fireEvent.change(screen.getByLabelText('メールアドレス'), { target: { value: 'new@member.test' } })
  fireEvent.change(screen.getByLabelText(/^パスワード（8文字以上）/), { target: { value: 'password-123' } })
  fireEvent.change(screen.getByLabelText('パスワード（確認）'), { target: { value: 'password-123' } })
}

beforeEach(() => {
  localStorage.setItem('site-lang', 'ja')
  signUp.mockReset().mockResolvedValue({ error: null })
})

describe('MemberRegister — 同意のチェック', () => {
  it('FE-MB-LG-20 チェックが無いと登録ボタンは無効で、案内を出し、signUp を呼ばない', async () => {
    renderPage()
    fillForm()
    const button = screen.getByRole('button', { name: '登録する' })
    expect(button).toBeDisabled()
    expect(screen.getByLabelText(/に同意して登録する/)).not.toBeChecked()
    expect(screen.getByText('登録するには、同意のチェックが必要です。')).toBeInTheDocument()
    // 無効なボタンを押しても何も起きない
    fireEvent.click(button)
    await new Promise((r) => setTimeout(r, 30))
    expect(signUp).not.toHaveBeenCalled()
  })

  it('FE-MB-LG-21 チェックすると登録ボタンが押せ、案内が消え、押すと signUp を 1 回呼ぶ', async () => {
    renderPage()
    fillForm()
    fireEvent.click(screen.getByLabelText(/に同意して登録する/))
    const button = screen.getByRole('button', { name: '登録する' })
    expect(button).toBeEnabled()
    expect(screen.queryByText('登録するには、同意のチェックが必要です。')).toBeNull()
    fireEvent.click(button)
    await waitFor(() => expect(signUp).toHaveBeenCalledTimes(1))
    expect(signUp.mock.calls[0][0]).toMatchObject({ email: 'new@member.test', password: 'password-123' })
    // 受け付けた案内に変わる
    expect(await screen.findByText(/確認メールを送りました/)).toBeInTheDocument()
  })

  it('FE-MB-LG-22 チェックを外すと、また登録ボタンが無効になり案内が出る', () => {
    renderPage()
    fillForm()
    const check = screen.getByLabelText(/に同意して登録する/)
    fireEvent.click(check)
    expect(screen.getByRole('button', { name: '登録する' })).toBeEnabled()
    fireEvent.click(check)
    expect(check).not.toBeChecked()
    expect(screen.getByRole('button', { name: '登録する' })).toBeDisabled()
    expect(screen.getByText('登録するには、同意のチェックが必要です。')).toBeInTheDocument()
  })

  it('FE-MB-LG-23 チェックが無いままフォームを送信（Enter キー相当）しても signUp を呼ばず、エラーも出さない', async () => {
    const { container } = renderPage()
    fillForm()
    // Enter キーでの送信はフォームの submit イベントになる
    fireEvent.submit(container.querySelector('form') as HTMLFormElement)
    await new Promise((r) => setTimeout(r, 30))
    expect(signUp).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByText(/確認メールを送りました/)).toBeNull()
  })

  it('FE-MB-LG-24 会員規約・プライバシーポリシーのリンクは新しいタブで開き、それぞれ /official/member-terms・/official/privacy を指す', () => {
    renderPage()
    const terms = screen.getByRole('link', { name: '会員規約' })
    expect(terms).toHaveAttribute('href', '/official/member-terms')
    expect(terms).toHaveAttribute('target', '_blank')
    expect(terms).toHaveAttribute('rel', 'noopener noreferrer')
    const privacy = screen.getByRole('link', { name: 'プライバシーポリシー' })
    expect(privacy).toHaveAttribute('href', '/official/privacy')
    expect(privacy).toHaveAttribute('target', '_blank')
    expect(privacy).toHaveAttribute('rel', 'noopener noreferrer')
  })

  it('FE-MB-LG-25 パスワードが短いときは、同意していても signUp を呼ばずエラーを出す（既存の入力の確認が同意のあとも効く）', async () => {
    renderPage()
    fireEvent.change(screen.getByLabelText('メールアドレス'), { target: { value: 'new@member.test' } })
    fireEvent.change(screen.getByLabelText(/^パスワード（8文字以上）/), { target: { value: 'short' } })
    fireEvent.change(screen.getByLabelText('パスワード（確認）'), { target: { value: 'short' } })
    fireEvent.click(screen.getByLabelText(/に同意して登録する/))
    fireEvent.submit(screen.getByRole('button', { name: '登録する' }).closest('form') as HTMLFormElement)
    expect(await screen.findByRole('alert')).toHaveTextContent('パスワードは8文字以上にしてください。')
    expect(signUp).not.toHaveBeenCalled()
  })
})
