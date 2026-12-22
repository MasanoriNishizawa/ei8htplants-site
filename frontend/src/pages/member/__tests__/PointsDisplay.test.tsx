/** ポイント準備中の会員・管理者画面を実際に描画して確認する。 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { LangProvider } from '../../../lib/lang/lang'
import { api } from '../../../lib/api/api'
import MemberHome from '../MemberHome'
import AdminMemberDetail from '../../admin/members/MemberDetail'

vi.mock('../MemberArea', () => ({ useMemberArea: () => ({ session: { userId: 'member-a', accessToken: 'member-token', email: 'test@example.com' }, profile: {}, logout: vi.fn() }) }))
vi.mock('../../../lib/api/api', async (importActual) => {
  const actual = await importActual<typeof import('../../../lib/api/api')>()
  return { ...actual, api: { members: { points: vi.fn() }, adminMembers: { points: vi.fn(), get: vi.fn() } } }
})
beforeEach(() => {
  localStorage.setItem('site-lang', 'ja')
  vi.mocked(api.members.points).mockReset()
  vi.mocked(api.adminMembers.points).mockReset()
  vi.mocked(api.adminMembers.get).mockReset().mockResolvedValue({ member: { user_id: 'member-a', withdrawn_at: null }, orders: [] } as never)
})
/** 会員画面を表示する。 */
function openMember() { render(<LangProvider><MemoryRouter><MemberHome /></MemoryRouter></LangProvider>) }
/** 管理画面の会員詳細を表示する。 */
function openAdmin() { render(<MemoryRouter initialEntries={['/admin/members/member-a']}><Routes><Route path="/admin/members/:userId" element={<AdminMemberDetail />} /></Routes></MemoryRouter>) }

describe('会員のポイント準備中表示', () => {
  it('期限切れ残高が返っても準備中と表示し金額や期限を表示しない', async () => {
    vi.mocked(api.members.points).mockResolvedValue({ balance: 12345, expires_at: '2020-01-01T00:00:00Z' })
    openMember()
    expect(await screen.findByText('ポイントは現在準備中です。')).toBeInTheDocument()
    expect(screen.getByText('ポイント機能準備中')).toBeInTheDocument()
    expect(screen.queryByText(/12,345|保有ポイント|有効期限/)).not.toBeInTheDocument()
    expect(api.members.points).toHaveBeenCalledWith('member-token')
  })
  it('取得失敗なら0と表示せずエラーを出す', async () => {
    vi.mocked(api.members.points).mockRejectedValue(new Error('DB error'))
    openMember()
    expect(await screen.findByRole('alert')).toHaveTextContent('ポイントを読み込めませんでした。')
    expect(screen.queryByText(/0 pt|保有ポイント/)).not.toBeInTheDocument()
  })
})
describe('管理者のポイント準備中表示', () => {
  it('期限切れ残高が返っても準備中だけを表示する', async () => {
    vi.mocked(api.adminMembers.points).mockResolvedValue({ balance: 12345, expires_at: '2020-01-01T00:00:00Z' })
    openAdmin()
    expect(await screen.findByText('ポイントは現在準備中です。')).toBeInTheDocument()
    expect(screen.getByText('ポイント機能準備中')).toBeInTheDocument()
    expect(screen.queryByText(/12,345|保有ポイント|有効期限/)).not.toBeInTheDocument()
    expect(api.adminMembers.points).toHaveBeenCalledWith('member-a')
  })
  it('取得失敗なら0と表示せずエラーを出す', async () => {
    vi.mocked(api.adminMembers.points).mockRejectedValue(new Error('DB error'))
    openAdmin()
    expect(await screen.findByRole('alert')).toHaveTextContent('ポイントを読み込めませんでした。')
    expect(screen.queryByText(/0 pt|保有ポイント/)).not.toBeInTheDocument()
  })
})
