/**
 * ログインが必要な会員の画面の入口（pages/member/MemberArea.tsx）とマイページ（MemberHome.tsx）のテスト
 * - 未ログインならログイン画面へ移る
 * - ログイン状態の確認に失敗（error）したら案内と「再読み込み」を出し、押すと確認をやり直す
 * - 「ログアウト」: 表示している会員を対象にログアウトし、できたらログイン画面へ。できなかった（failed）ら移らずに「もう一度お試しください」
 * - 会員情報が読めない（管理者のアカウントなど）ときは理由を出す
 *
 * 会員のログイン（lib/member/memberAuth.ts）はモックにする（本物の Supabase・本番には接続しない）
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import { ApiError, type MemberProfile } from '../../../lib/api/api'
import { LangProvider } from '../../../lib/lang/lang'
import MemberArea from '../MemberArea'
import MemberHome from '../MemberHome'
import { memberAuthMock, memberAuthMockModule, memberSession } from './memberAuthMock'

vi.mock('../../../lib/member/memberAuth', async () => (await import('./memberAuthMock')).memberAuthMockModule)

/** 会員 A */
const A = memberSession('member-a', 'a@member.test')
/** 会員 A の会員情報 */
const PROFILE_A = {
  email: A.email, name: '山田 花子', name_kana: null, phone: null, postal_code: null, prefecture: null, city: null,
  address_line1: null, address_line2: null, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
} as MemberProfile

/**
 * マイページを開く
 * @returns なし
 */
function renderHome() {
  render(
    <LangProvider>
      <MemoryRouter initialEntries={['/member']}>
        <Routes>
          <Route element={<MemberArea />}>
            <Route path="/member" element={<MemberHome />} />
          </Route>
          <Route path="/member/login" element={<p>ログイン画面</p>} />
        </Routes>
      </MemoryRouter>
    </LangProvider>,
  )
}

beforeEach(() => {
  localStorage.setItem('site-lang', 'ja')
  memberAuthMock.reset()
  memberAuthMockModule.loadMemberProfile.mockResolvedValue(PROFILE_A)
})

describe('MemberArea とマイページ', () => {
  it('FE-MB-AR-01 未ログインならログイン画面へ移る', async () => {
    memberAuthMock.setSession(null)
    renderHome()
    expect(await screen.findByText('ログイン画面')).toBeInTheDocument()
  })

  it('FE-MB-AR-02 ログイン状態の確認に失敗したら案内を出し、「再読み込み」で確認をやり直す', async () => {
    memberAuthMock.setSession(null, 'error')
    renderHome()
    expect(await screen.findByText('ログインの状態を確認できませんでした。時間をおいてもう一度お試しください。')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /読み込み/ }))
    expect(memberAuthMockModule.retry).toHaveBeenCalledTimes(1)
  })

  it('FE-MB-AR-03 「ログアウト」で表示中の会員を対象にログアウトし、できたらログイン画面へ移る', async () => {
    memberAuthMock.setSession(A)
    renderHome()
    fireEvent.click(await screen.findByRole('button', { name: 'ログアウト' }))
    expect(await screen.findByText('ログイン画面')).toBeInTheDocument()
    expect(memberAuthMockModule.signOutMemberLocal).toHaveBeenCalledWith(A.userId)
  })

  it('FE-MB-AR-04 ログアウトできなかったら（failed）、ログイン画面へ移らずに「もう一度お試しください」と出す', async () => {
    memberAuthMock.setSession(A)
    memberAuthMockModule.signOutMemberLocal.mockResolvedValue('failed')
    renderHome()
    fireEvent.click(await screen.findByRole('button', { name: 'ログアウト' }))
    expect(await screen.findByText('ログアウトできませんでした。通信の状態をご確認のうえ、もう一度お試しください。')).toBeInTheDocument()
    expect(screen.queryByText('ログイン画面')).toBeNull()
  })

  it('FE-MB-AR-05 会員情報が読めない（管理者のアカウント）ときは理由と「ログアウト」を出す', async () => {
    memberAuthMock.setSession(A)
    memberAuthMockModule.loadMemberProfile.mockRejectedValue(new ApiError(403, '403', { code: 'admin_account', message: 'x' }))
    renderHome()
    expect(await screen.findByText('管理者のアカウントでは会員機能を使えません。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'ログアウト' })).toBeInTheDocument()
  })
})
