/**
 * 注文完了（pages/shop/OrderComplete.tsx）の付与ポイントの一文のテスト（会員機能の公開フラグが 'true' のとき）
 * - 注文のときと同じ会員でログイン中で、付与ポイントが 1 以上なら「N ポイントを付与しました。」を出す（3 桁区切り）
 * - 付与が 0・無いときは出さない
 * - ログイン状態が注文のときと違う・確認中・表示中に変わった・履歴から開き直したときは出さない
 * - 表示したらすぐ、履歴の state から付与ポイントも消す（注文 ID だけにする）
 * 履歴の state を確かめるため BrowserRouter で描画。会員のログインは偽物（memberAuthMock）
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
 * @param usr - 購入画面から渡された state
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

/**
 * 会員 A の注文の state を作る
 * @param pointsAwarded - 付与ポイント（省略なら項目なし）
 * @returns state
 */
const stateA = (pointsAwarded?: number) => ({
  orderId: ORDER_ID, customerName: '会員 エー', customerEmail: 'a@member.test', orderIdentity: A.userId,
  ...(pointsAwarded === undefined ? {} : { pointsAwarded }),
})

beforeEach(() => {
  localStorage.setItem('site-lang', 'ja')
  memberAuthMock.reset()
})
afterEach(() => {
  cleanup()
  window.history.replaceState(null, '', '/')
})

describe('注文完了の付与ポイント', () => {
  it('注文のときと同じ会員でログイン中なら、付与ポイントを 3 桁区切りの一文で出す', () => {
    memberAuthMock.setSession(A)
    openComplete(stateA(1234))
    expect(screen.getByText('1,234 ポイントを付与しました。')).toBeInTheDocument()
  })

  it('英語表示なら英語の一文にする', () => {
    localStorage.setItem('site-lang', 'en')
    memberAuthMock.setSession(A)
    openComplete(stateA(50))
    expect(screen.getByText('50 points have been added to your account.')).toBeInTheDocument()
  })

  it.each([[0], [undefined]])('付与が %s のときは一文を出さない', (points) => {
    memberAuthMock.setSession(A)
    openComplete(stateA(points))
    expect(screen.queryByText(/ポイントを付与しました/)).toBeNull()
    expect(screen.getByText('a@member.test')).toBeInTheDocument()
  })

  it('開いた時点で注文のときと違う会員なら、付与ポイントを出さない', () => {
    memberAuthMock.setSession(B)
    openComplete(stateA(500))
    expect(screen.queryByText(/ポイントを付与しました/)).toBeNull()
  })

  it.each(['loading', 'error'])('ログイン状態が %s の間は付与ポイントを出さない', (status) => {
    memberAuthMock.setSession(null, status)
    openComplete(stateA(500))
    expect(screen.queryByText(/ポイントを付与しました/)).toBeNull()
  })

  it('表示中にログイン状態が変わったら隠し、元の会員に戻っても出さない', () => {
    memberAuthMock.setSession(A)
    openComplete(stateA(500))
    expect(screen.getByText('500 ポイントを付与しました。')).toBeInTheDocument()
    act(() => { memberAuthMock.setSession(null) })
    expect(screen.queryByText(/ポイントを付与しました/)).toBeNull()
    act(() => { memberAuthMock.setSession(A) })
    expect(screen.queryByText(/ポイントを付与しました/)).toBeNull()
  })

  it('表示したらすぐ、履歴の state を注文 ID だけにする（付与ポイントも残さない）', () => {
    memberAuthMock.setSession(A)
    openComplete(stateA(500))
    expect((window.history.state as { usr: unknown }).usr).toEqual({ orderId: ORDER_ID })
  })

  it('履歴から開き直したとき（state が注文 ID だけ）は出さない', () => {
    memberAuthMock.setSession(A)
    openComplete({ orderId: ORDER_ID })
    expect(screen.queryByText(/ポイントを付与しました/)).toBeNull()
  })

  it('付与ポイントだけが state に残っていても、ログイン状態の印が無ければ出さない（注文のときの状態を確かめられない）', () => {
    memberAuthMock.setSession(A)
    openComplete({ orderId: ORDER_ID, pointsAwarded: 500 })
    expect(screen.queryByText(/ポイントを付与しました/)).toBeNull()
  })
})
