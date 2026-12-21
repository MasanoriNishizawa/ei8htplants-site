/**
 * 会員の画面・購入画面のテストで使う、会員のログイン（lib/member/memberAuth.ts）の偽物。
 * テストから「ログイン中の会員」を切り替えられるようにし、本物の Supabase には接続しない。
 * 使い方: vi.mock('<…>/lib/member/memberAuth', async () => (await import('<…>/memberAuthMock')).memberAuthMockModule)
 *
 * - memberAuthMock.setSession(...) で、useMemberSession（フック）と getMemberSession（その場の確認）の両方を切り替える
 *   （別のタブでログインし直して、ログイン状態の知らせが届いたときに当たる）
 * - memberAuthMock.setCurrentOnly(...) で、getMemberSession だけを切り替える
 *   （別のタブで切り替わったが、この画面にはまだ知らせが届いていないときに当たる）
 * - loadMemberProfile・signOutMemberLocal・loadMemberClient は vi.fn なので、テストごとに応答を決める
 */
import { useSyncExternalStore } from 'react'
import { vi } from 'vitest'
import type { MemberSessionInfo, MemberSessionState } from '../../../lib/member/memberAuth'

/** フックが返す今の状態 */
let hookState: MemberSessionState = { status: 'signedOut', session: null }
/** getMemberSession が返す今のセッション（フックと別にずらせる） */
let currentSession: MemberSessionInfo | null = null
/** フックの購読者 */
const listeners = new Set<() => void>()

/**
 * 会員のセッションの値を作る
 * @param userId - ユーザー ID
 * @param email - メールアドレス（省略時は <userId>@member.test）
 * @param accessToken - アクセストークン（省略時は token-<userId>）
 * @returns セッションの値
 */
export function memberSession(userId: string, email = `${userId}@member.test`, accessToken = `token-${userId}`): MemberSessionInfo {
  return { userId, email, accessToken }
}

/** テストから操作する口 */
export const memberAuthMock = {
  /**
   * フックの状態と、その場の確認の両方を切り替える
   * @param session - 新しいセッション（null ならログアウト）
   * @param status - 状態を直接決めるとき（loading・unavailable・error など）
   * @returns なし
   */
  setSession(session: MemberSessionInfo | null, status?: string) {
    currentSession = session
    hookState = { status: (status ?? (session ? 'signedIn' : 'signedOut')) as MemberSessionState['status'], session }
    listeners.forEach((l) => l())
  },
  /**
   * その場の確認（getMemberSession）だけを切り替える
   * @param session - 新しいセッション（null ならログアウト）
   * @returns なし
   */
  setCurrentOnly(session: MemberSessionInfo | null) {
    currentSession = session
  },
  /**
   * 最初の状態（未ログイン）に戻し、vi.fn の記録と応答を消す
   * @returns なし
   */
  reset() {
    hookState = { status: 'signedOut', session: null }
    currentSession = null
    listeners.clear()
    memberAuthMockModule.loadMemberProfile.mockReset()
    memberAuthMockModule.signOutMemberLocal.mockReset().mockResolvedValue('signedOut')
    memberAuthMockModule.retry.mockReset()
    memberAuthMockModule.loadMemberClient.mockReset().mockResolvedValue(null)
    memberAuthMockModule.getMemberSession.mockClear()
  },
}

/** vi.mock に渡すモジュールの中身（memberAuth.ts と同じ名前で出す） */
export const memberAuthMockModule = {
  /** 会員用クライアント（テストごとに偽物を返す） */
  loadMemberClient: vi.fn(async (): Promise<unknown> => null),
  /** その場のセッションの確認 */
  getMemberSession: vi.fn(async () => currentSession),
  /** この端末だけのログアウト（結果は 'signedOut'・'failed'・'otherMember'） */
  signOutMemberLocal: vi.fn(async (_expectedUserId?: string): Promise<'signedOut' | 'failed' | 'otherMember'> => 'signedOut'),
  /** フックの retry（最初の確認のやり直し）が呼ばれたかを数える */
  retry: vi.fn(),
  /** 会員情報の読み込み */
  loadMemberProfile: vi.fn(),
  /**
   * ログイン状態を見張るフックの代わり
   * @param enabled - false なら未ログインのまま
   * @returns 今の状態
   */
  useMemberSession(enabled = true): MemberSessionState {
    const state = useSyncExternalStore(
      (cb) => { listeners.add(cb); return () => { listeners.delete(cb) } },
      () => hookState,
    )
    return enabled ? { ...state, retry: memberAuthMockModule.retry } : { status: 'signedOut', session: null }
  },
}
