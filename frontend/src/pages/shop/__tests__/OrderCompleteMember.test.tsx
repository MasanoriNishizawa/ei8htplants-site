/**
 * 注文完了（pages/shop/OrderComplete.tsx）の個人情報の扱いのテスト（会員機能の公開フラグが 'true' のとき）
 * - 表示したらすぐ、ブラウザの履歴の state を注文 ID だけにする（氏名・メール・注文のときのログイン状態を消す）
 * - 注文のときと同じログイン状態なら氏名・メールを出す。違う・確認中・確認の失敗なら出さない
 * - 表示中にログイン状態が変わったら隠し、元に戻っても出さない
 * - 「戻る」などで履歴から開き直したときは（state が注文 ID だけなので）氏名・メールを出さない
 *
 * 履歴の state を確かめるため、BrowserRouter（window.history）で描画する。
 * 公開フラグはモックで true にし、会員のログインは偽物（memberAuthMock）にする（本物の Supabase には接続しない）
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act, cleanup } from '@testing-library/react'
import { BrowserRouter, Routes, Route } from 'react-router-dom'
import { LangProvider } from '../../../lib/lang/lang'
import OrderComplete from '../OrderComplete'
import { memberAuthMock, memberSession } from '../../member/__tests__/memberAuthMock'

vi.mock('../../../lib/member/memberConfig', async (importActual) => {
  const actual = await importActual<typeof import('../../../lib/member/memberConfig')>()
  return { ...actual, MEMBERS_ENABLED: true }
})
vi.mock('../../../lib/member/memberAuth', async () => (await import('../../member/__tests__/memberAuthMock')).memberAuthMockModule)

/** 会員 A */
const A = memberSession('member-a', 'a@member.test')
/** 会員 B */
const B = memberSession('member-b', 'b@member.test')
/** 注文 ID */
const ORDER_ID = 'abcd1234-0000-4000-8000-000000000000'

/**
 * 完了ページを、購入画面から渡された state 付きで開く
 * @param usr - 購入画面から渡された state（null なら state なし）
 * @returns なし
 */
function openComplete(usr: Record<string, unknown> | null) {
  window.history.replaceState({ usr, key: 'k1', idx: 0 }, '', '/official/order/complete')
  render(
    <LangProvider>
      <BrowserRouter>
        <Routes>
          <Route path="/official/order/complete" element={<OrderComplete />} />
        </Routes>
      </BrowserRouter>
    </LangProvider>,
  )
}

/** 氏名・メールつきの state（会員 A の注文） */
const STATE_A = { orderId: ORDER_ID, customerName: '会員 エー', customerEmail: 'a@member.test', orderIdentity: A.userId }

beforeEach(() => {
  localStorage.setItem('site-lang', 'ja')
  memberAuthMock.reset()
})

afterEach(() => {
  cleanup()
  window.history.replaceState(null, '', '/')
})

describe('注文完了の個人情報', () => {
  it('FE-MB-OC-01 表示したらすぐ、履歴の state を注文 ID だけにする（氏名・メール・ログイン状態を消す）', () => {
    memberAuthMock.setSession(A)
    openComplete(STATE_A)
    expect((window.history.state as { usr: unknown }).usr).toEqual({ orderId: ORDER_ID })
    expect(JSON.stringify(window.history.state)).not.toContain('会員 エー')
    expect(JSON.stringify(window.history.state)).not.toContain('a@member.test')
  })

  it('FE-MB-OC-02 注文のときと同じ会員でログイン中なら、氏名・メール・注文番号を出す', () => {
    memberAuthMock.setSession(A)
    openComplete(STATE_A)
    expect(screen.getByRole('heading', { name: '会員 エー 様、ご注文ありがとうございます' })).toBeInTheDocument()
    expect(screen.getByText('a@member.test')).toBeInTheDocument()
    expect(screen.getByText('ABCD1234')).toBeInTheDocument()
  })

  it('FE-MB-OC-03 ゲストの注文でゲストのままなら、氏名・メールを出す', () => {
    memberAuthMock.setSession(null)
    openComplete({ orderId: ORDER_ID, customerName: 'ゲスト 太郎', customerEmail: 'g@example.com', orderIdentity: 'guest' })
    expect(screen.getByRole('heading', { name: 'ゲスト 太郎 様、ご注文ありがとうございます' })).toBeInTheDocument()
  })

  it('FE-MB-OC-04 開いた時点で注文のときと違う会員なら、氏名・メールを出さない（注文番号は出す）', () => {
    memberAuthMock.setSession(B)
    openComplete(STATE_A)
    expect(screen.getByRole('heading', { name: 'ご注文ありがとうございます' })).toBeInTheDocument()
    expect(screen.queryByText('a@member.test')).toBeNull()
    expect(screen.getByText('ABCD1234')).toBeInTheDocument()
  })

  it.each(['loading', 'error'])('FE-MB-OC-05 ログイン状態が %s の間は氏名・メールを出さない', (status) => {
    memberAuthMock.setSession(null, status)
    openComplete(STATE_A)
    expect(screen.queryByText(/会員 エー/)).toBeNull()
    expect(screen.queryByText('a@member.test')).toBeNull()
  })

  it('FE-MB-OC-06 表示中にログイン状態が変わったら隠し、元の会員に戻っても出さない', () => {
    memberAuthMock.setSession(A)
    openComplete(STATE_A)
    expect(screen.getByText('a@member.test')).toBeInTheDocument()
    act(() => { memberAuthMock.setSession(null) })
    expect(screen.queryByText('a@member.test')).toBeNull()
    expect(screen.queryByText(/会員 エー/)).toBeNull()
    act(() => { memberAuthMock.setSession(A) })
    expect(screen.queryByText('a@member.test')).toBeNull()
  })

  it('FE-MB-OC-07 「戻る」などで履歴から開き直したとき（state が注文 ID だけ）は、氏名・メールを出さない', () => {
    memberAuthMock.setSession(A)
    openComplete({ orderId: ORDER_ID })
    expect(screen.getByRole('heading', { name: 'ご注文ありがとうございます' })).toBeInTheDocument()
    expect(screen.getByText('ABCD1234')).toBeInTheDocument()
    expect(screen.queryByText('a@member.test')).toBeNull()
  })
})
