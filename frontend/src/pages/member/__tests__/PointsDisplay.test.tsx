/**
 * マイページのポイント表示（pages/member/MemberHome.tsx・components/member/MemberPointHistory.tsx）のテスト
 * - ポイント機能が無効（enabled: false）のあいだは「準備中」だけを出し、残高・期限・履歴は出さない
 * - 有効なら残高・有効期限を出す。残高 0 や期限なしは「なし」。負の残高には注意を出す
 * - 履歴は 20 件ずつ「もっと見る」で足す。種類は会員向けの言葉。履歴の読み込み失敗・0 件
 * - 残高の読み込みに失敗したら 0 と表示せずエラーを出す
 * api はモックにして本番には接続しない
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { LangProvider } from '../../../lib/lang/lang'
import { api, type PointKind } from '../../../lib/api/api'
import MemberHome from '../MemberHome'

// 会員のセッションとプロフィールは固定の偽物にする
vi.mock('../MemberArea', () => ({ useMemberArea: () => ({ session: { userId: 'member-a', accessToken: 'member-token', email: 'test@example.com' }, profile: {}, logout: vi.fn() }) }))
vi.mock('../../../lib/api/api', async (importActual) => {
  const actual = await importActual<typeof import('../../../lib/api/api')>()
  return { ...actual, api: { members: { points: vi.fn(), pointHistory: vi.fn() } } }
})

/**
 * 履歴 1 件を作る
 * @param kind - 種類
 * @param delta - 増減
 * @param after - 操作後の残高
 * @returns 履歴 1 件
 */
const entry = (kind: PointKind, delta: number, after: number) => ({ kind, delta, balance_after: after, created_at: '2026-12-20T03:00:00Z' })

beforeEach(() => {
  localStorage.setItem('site-lang', 'ja')
  vi.mocked(api.members.points).mockReset()
  vi.mocked(api.members.pointHistory).mockReset().mockResolvedValue({ items: [], page: 1, page_size: 20, has_more: false })
})

/** 会員画面を表示する。 */
function openMember() { render(<LangProvider><MemoryRouter><MemberHome /></MemoryRouter></LangProvider>) }

describe('マイページのポイント（機能が無効のとき）', () => {
  it('enabled が false なら、残高や期限が返っても準備中と表示し、金額・期限・履歴を出さない', async () => {
    vi.mocked(api.members.points).mockResolvedValue({ balance: 12345, expires_at: '2020-01-01T00:00:00Z', enabled: false })
    openMember()
    expect(await screen.findByText('ポイントは現在準備中です。')).toBeInTheDocument()
    expect(screen.getByText('ポイント機能準備中')).toBeInTheDocument()
    expect(screen.queryByText(/12,345|保有ポイント|有効期限/)).not.toBeInTheDocument()
    expect(screen.queryByText('ポイント履歴')).not.toBeInTheDocument()
    expect(api.members.points).toHaveBeenCalledWith('member-token')
    expect(api.members.pointHistory).not.toHaveBeenCalled()
  })

  it('残高の取得に失敗したら 0 と表示せず、エラーを出す', async () => {
    vi.mocked(api.members.points).mockRejectedValue(new Error('DB error'))
    openMember()
    expect(await screen.findByRole('alert')).toHaveTextContent('ポイントを読み込めませんでした。')
    expect(screen.queryByText(/0 pt|保有ポイント/)).not.toBeInTheDocument()
  })
})

describe('マイページのポイント（機能が有効のとき）', () => {
  it('残高と有効期限を出し、見出しは「ポイント」になる（準備中の文言は出さない）', async () => {
    vi.mocked(api.members.points).mockResolvedValue({ balance: 1200, expires_at: '2027-12-01T00:00:00Z', enabled: true })
    openMember()
    expect(await screen.findByText('1,200 pt')).toBeInTheDocument()
    expect(screen.getByText('2027/12/01')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'ポイント' })).toBeInTheDocument()
    expect(screen.queryByText('ポイントは現在準備中です。')).not.toBeInTheDocument()
  })

  it('残高が 0 のときは、期限があっても有効期限を「なし」と出す', async () => {
    vi.mocked(api.members.points).mockResolvedValue({ balance: 0, expires_at: '2027-12-01T00:00:00Z', enabled: true })
    openMember()
    expect(await screen.findByText('0 pt')).toBeInTheDocument()
    expect(screen.getByText('なし')).toBeInTheDocument()
    expect(screen.queryByText('2027/12/01')).not.toBeInTheDocument()
  })

  it('残高が負のときは、そのまま表示し、ご利用できない旨の注意を出す', async () => {
    vi.mocked(api.members.points).mockResolvedValue({ balance: -300, expires_at: null, enabled: true })
    openMember()
    expect(await screen.findByText('-300 pt')).toBeInTheDocument()
    expect(screen.getByText(/ポイントの残高がマイナスです/)).toBeInTheDocument()
    expect(screen.getByText(/残高がプラスに戻るまで、ポイントはご利用いただけません/)).toBeInTheDocument()
  })

  it('正の残高には負の残高の注意を出さない', async () => {
    vi.mocked(api.members.points).mockResolvedValue({ balance: 100, expires_at: '2027-12-01T00:00:00Z', enabled: true })
    openMember()
    await screen.findByText('100 pt')
    expect(screen.queryByText(/残高がマイナスです/)).not.toBeInTheDocument()
  })

  it('履歴は種類を会員向けの言葉にし、知らない種類はそのまま出す。増減には符号が付く', async () => {
    vi.mocked(api.members.points).mockResolvedValue({ balance: 500, expires_at: '2027-12-01T00:00:00Z', enabled: true })
    vi.mocked(api.members.pointHistory).mockResolvedValue({
      items: [entry('grant', 500, 500), entry('hold', -200, 300), entry('mystery' as PointKind, 1, 301)], page: 1, page_size: 20, has_more: false,
    })
    openMember()
    const table = await screen.findByRole('table')
    expect(within(table).getByText('付与')).toBeInTheDocument()
    expect(within(table).getByText('ご利用')).toBeInTheDocument()
    expect(within(table).getByText('mystery')).toBeInTheDocument()
    expect(within(table).getByText('+500 pt')).toBeInTheDocument()
    expect(within(table).getByText('-200 pt')).toBeInTheDocument()
    expect(api.members.pointHistory).toHaveBeenCalledWith(1, 'member-token')
    // 次のページが無いので「もっと見る」は出ない
    expect(screen.queryByRole('button', { name: 'もっと見る' })).not.toBeInTheDocument()
  })

  it('履歴が 0 件なら「まだ履歴はありません。」を出す', async () => {
    vi.mocked(api.members.points).mockResolvedValue({ balance: 0, expires_at: null, enabled: true })
    openMember()
    expect(await screen.findByText('まだ履歴はありません。')).toBeInTheDocument()
  })

  it('次のページがあれば「もっと見る」で 2 ページ目を末尾に足し、最後まで読んだらボタンが消える', async () => {
    vi.mocked(api.members.points).mockResolvedValue({ balance: 500, expires_at: '2027-12-01T00:00:00Z', enabled: true })
    vi.mocked(api.members.pointHistory)
      .mockResolvedValueOnce({ items: [entry('grant', 500, 500)], page: 1, page_size: 20, has_more: true })
      .mockResolvedValueOnce({ items: [entry('expire', -100, 400)], page: 2, page_size: 20, has_more: false })
    openMember()
    fireEvent.click(await screen.findByRole('button', { name: 'もっと見る' }))
    expect(await screen.findByText('有効期限切れ')).toBeInTheDocument()
    expect(screen.getByText('付与')).toBeInTheDocument()
    expect(api.members.pointHistory).toHaveBeenLastCalledWith(2, 'member-token')
    expect(screen.queryByRole('button', { name: 'もっと見る' })).not.toBeInTheDocument()
  })

  it('履歴の読み込みに失敗したら、エラーを出す（残高の表示は残る）', async () => {
    vi.mocked(api.members.points).mockResolvedValue({ balance: 500, expires_at: '2027-12-01T00:00:00Z', enabled: true })
    vi.mocked(api.members.pointHistory).mockRejectedValue(new Error('x'))
    openMember()
    expect(await screen.findByText('ポイント履歴を読み込めませんでした。')).toBeInTheDocument()
    expect(screen.getByText('500 pt')).toBeInTheDocument()
  })
})
