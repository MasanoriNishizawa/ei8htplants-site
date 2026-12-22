// 会員のログイン状態と会員情報の読み込みをまとめたファイル。
// 会員用の Supabase クライアント（lib/memberSupabase.ts）は、ここから遅れて読み込む（管理画面・公開サイトの最初の表示では読み込まない）
import { useCallback, useEffect, useState } from 'react'
import type { Session, SupabaseClient } from '@supabase/supabase-js'
import { api, ApiError, MEMBER_NOT_SIGNED_IN, type MemberProfile } from '../api/api'
import { memberErrorCode } from './memberErrors'
import { MEMBER_SESSION_STORAGE_KEY } from './memberConfig'

/** 会員のログインのセッションから画面で使う値 */
export interface MemberSessionInfo {
  /** 会員のユーザー ID（Supabase Auth の user.id） */
  userId: string
  /** ログインのメールアドレス */
  email: string | null
  /** このセッションのアクセストークン（会員 API・注文の送信に使う） */
  accessToken: string
}

/**
 * 会員用の Supabase クライアントを遅れて読み込む
 * @returns クライアント（環境変数が無ければ null）
 */
export async function loadMemberClient(): Promise<SupabaseClient | null> {
  const { memberSupabase } = await import('../memberSupabase')
  return memberSupabase
}

/**
 * 会員用クライアントの今のセッションを読む（期限が近ければ supabase-js が更新してから返す）
 * 1. クライアントを読み込む（無ければ null）
 * 2. セッションがあればユーザー ID・メール・トークンを返す
 * @returns セッションの値（ログインしていなければ null）
 */
export async function getMemberSession(): Promise<MemberSessionInfo | null> {
  // 1. クライアント
  const client = await loadMemberClient()
  if (!client) return null
  // 2. セッション
  const { data } = await client.auth.getSession()
  /** 今のセッション */
  const session = data.session
  if (!session) return null
  return { userId: session.user.id, email: session.user.email ?? null, accessToken: session.access_token }
}

/**
 * signOutMemberLocal の結果
 * - signedOut: この端末から会員のログインが消えた（または、もともと無かった）
 * - failed: ログアウトできなかった（SDK がエラーを返した・例外になった・保存キーが残っている）。画面は「もう一度お試しください」と出す
 * - otherMember: 端末に保存されているのが、対象と違う会員のログインだった（別のタブで別の会員が新しくログインした）。その会員のログインは消さない
 */
export type MemberSignOutResult = 'signedOut' | 'failed' | 'otherMember'

/**
 * 端末に保存されている会員のログイン（localStorage の ei8ht-member-auth）の会員 ID を読む
 * @returns 会員 ID（保存が無ければ null、保存先を読めない・形が分からなければ undefined）
 */
function readStoredMemberUserId(): string | null | undefined {
  try {
    // 1. 保存の中身を読む（無ければ null）
    /** 保存されている文字列 */
    const raw = localStorage.getItem(MEMBER_SESSION_STORAGE_KEY)
    if (raw === null) return null
    // 2. セッションの user.id を取り出す（取り出せなければ形が分からない）
    /** 保存されているセッション */
    const parsed: unknown = JSON.parse(raw)
    /** セッションの user（無ければ undefined） */
    const user = parsed && typeof parsed === 'object' && 'user' in parsed ? (parsed as { user?: unknown }).user : undefined
    /** user.id（無ければ undefined） */
    const id = user && typeof user === 'object' && 'id' in user ? (user as { id?: unknown }).id : undefined
    return typeof id === 'string' && id ? id : undefined
  } catch {
    return undefined
  }
}

/**
 * 会員をこの端末だけでログアウトする（scope: 'local'。ほかの端末のログインは切らない）。例外は出さず、結果を返す。
 * 1. 対象の会員（expectedUserId）が渡されていて、端末に保存されているのが別の会員なら、その会員のログインは消さずに otherMember を返す
 * 2. SDK の signOut を呼ぶ（返ってきた error・例外を控える）
 * 3. 端末の保存キー（ei8ht-member-auth）が消えたかを確かめる。
 *    SDK がエラーを返した・保存キーに対象の会員のログインが残っているなら failed（通信が戻ったあとにログインが戻りうるため、
 *    ログアウトできたことにしない）。残っているのが別の会員のログインなら otherMember
 * 残る弱点（直していない）: 1 の照合から 2 のログアウトの通信が終わるまでの間に、別のタブで別の会員が新しくログインすると、
 * SDK の signOut がその新しいログインを消してしまうことがある（ログイン・ログアウトをタブをまたいで排他していないため）。
 * その場合は結果が signedOut になることもある。消えるのはこの端末の別の会員のログインだけで（その会員はもう一度ログインすれば使える）、
 * 別の会員の情報が見えるようになることはない
 * @param expectedUserId - ログアウトする会員のユーザー ID（分かるときに渡す。省略時は保存されているログインを対象にする）
 * @returns 結果（signedOut・failed・otherMember）
 */
export async function signOutMemberLocal(expectedUserId?: string): Promise<MemberSignOutResult> {
  // 1. クライアントを読み込み、対象の会員のログインかを確かめる
  /** 会員用クライアント（読めなければ null） */
  const client = await loadMemberClient().catch(() => undefined)
  if (client === undefined) return 'failed'
  if (client === null) return 'signedOut'
  /** ログアウトする前に保存されている会員 ID */
  const before = readStoredMemberUserId()
  if (expectedUserId !== undefined && typeof before === 'string' && before !== expectedUserId) return 'otherMember'
  // 2. ログアウトする
  /** SDK がエラーを返した・例外になったか */
  let sdkFailed = false
  try {
    const { error } = await client.auth.signOut({ scope: 'local' })
    sdkFailed = Boolean(error)
  } catch {
    sdkFailed = true
  }
  // 3. 保存キーが消えたかを確かめる
  /** ログアウトのあとに保存されている会員 ID（無ければ null、読めなければ undefined） */
  const after = readStoredMemberUserId()
  /** 対象の会員（渡されなければ、ログアウトの前に保存されていた会員） */
  const target = expectedUserId ?? (typeof before === 'string' ? before : undefined)
  if (typeof after === 'string' && target !== undefined && after !== target) return 'otherMember'
  if (sdkFailed) return 'failed'
  // 保存キーが残っていれば失敗（保存先そのものを読めない環境では、SDK の結果だけで決める）
  if (hasStoredMemberSession() === true) return 'failed'
  return 'signedOut'
}

/**
 * 端末の会員の保存キー（ei8ht-member-auth）が残っているかを確かめる
 * @returns 残っていれば true、無ければ false、保存先を読めなければ undefined
 */
function hasStoredMemberSession(): boolean | undefined {
  try {
    return localStorage.getItem(MEMBER_SESSION_STORAGE_KEY) !== null
  } catch {
    return undefined
  }
}

/**
 * 会員情報の読み込みを自動でやり直すときの待ち時間（ミリ秒）。配列の長さがやり直しの回数（2 回）
 * 一時的なサーバー・通信の不調（デプロイの切り替わりや DB の再読み込みなど）を、お客様に見せずに吸収するための値
 */
const MEMBER_PROFILE_RETRY_DELAYS_MS = [400, 1200]

/**
 * 一時的な失敗か（サーバーエラー 5xx と、通信の失敗）。401・403・409・422・429 などは、やり直しても結果が変わらないので false
 * @param err 投げられたエラー
 * @returns やり直す価値がある一時的な失敗なら true
 */
function isTransientMemberError(err: unknown): boolean {
  // 1. API の応答があるときは 5xx だけ
  if (err instanceof ApiError) return err.status >= 500
  // 2. 応答が無い（通信の失敗）。未ログイン・設定なしの印は、やり直しても変わらない
  return !(err instanceof Error && err.message === MEMBER_NOT_SIGNED_IN)
}

/**
 * 会員情報を読み込む。members の行がまだ無い（403 member_not_initialized）ときは、会員登録の確定（initialize）を呼んで続ける
 * 1. GET /members/me（一時的な失敗なら、少し待って最大 2 回やり直す）
 * 2. 403 member_not_initialized なら POST /members/me/initialize の結果を返す
 * 3. それ以外の失敗はそのまま投げる（画面が memberErrorMessage で案内する）
 * @returns 会員情報
 */
export async function loadMemberProfile(): Promise<MemberProfile> {
  // 1. やり直した回数
  let attempt = 0
  for (;;) {
    try {
      // 2. 会員情報
      return await api.members.me()
    } catch (err) {
      // 3. 未確定なら確定して続ける
      if (memberErrorCode(err) === 'member_not_initialized') return api.members.initialize()
      // 4. 一時的な失敗は、少し待ってやり直す。回数を使い切ったら、そのまま投げる
      if (!isTransientMemberError(err) || attempt >= MEMBER_PROFILE_RETRY_DELAYS_MS.length) throw err
      await new Promise<void>((resolve) => setTimeout(resolve, MEMBER_PROFILE_RETRY_DELAYS_MS[attempt]))
      attempt += 1
    }
  }
}

/**
 * useMemberSession の状態（loading: 確認中 / signedIn: ログイン中 / signedOut: 未ログイン / unavailable: Supabase の設定が無い /
 * error: 最初の確認に失敗した（会員用クライアントの読み込みの通信障害など。retry でやり直せる））
 */
export type MemberSessionStatus = 'loading' | 'signedIn' | 'signedOut' | 'unavailable' | 'error'

/** useMemberSession の戻り値 */
export interface MemberSessionState {
  /** ログインの状態 */
  status: MemberSessionStatus
  /** ログイン中のセッションの値（ログインしていなければ null） */
  session: MemberSessionInfo | null
  /** 最初の確認をやり直す（error のときの「再読み込み」ボタンから呼ぶ。状態は loading に戻る） */
  retry?: () => void
}

/**
 * 会員のログイン状態を見張るフック。別のタブでのログイン・ログアウトも反映する（supabase-js の onAuthStateChange）
 * 1. 会員用クライアントを読み込み、今のセッションを読む（失敗したら error の状態にする。retry でやり直せる）
 * 2. ログイン状態の変化を購読し、ユーザーが変わったら状態を更新する
 * 3. 画面を離れたら購読をやめ、遅れて届いた結果は使わない
 * @param enabled - false なら何もしない（会員機能の公開フラグが無いときなど）。状態は signedOut のまま
 * @returns ログインの状態とセッション
 */
export function useMemberSession(enabled = true): MemberSessionState {
  // ログインの状態とセッション
  const [state, setState] = useState<Omit<MemberSessionState, 'retry'>>({ status: enabled ? 'loading' : 'signedOut', session: null })
  // 最初の確認をやり直した回数（retry で増やすと、効果がもう一度確認する）
  const [attempt, setAttempt] = useState(0)
  /**
   * 最初の確認をやり直す（確認中に戻してから、効果をもう一度動かす）
   * @returns 戻り値なし。
   */
  const retry = useCallback(() => {
    setState({ status: 'loading', session: null })
    setAttempt((n) => n + 1)
  }, [])

  useEffect(() => {
    if (!enabled) return
    // 画面を離れたあとの結果を使わないための印
    let cancelled = false
    // ログイン状態の変化の購読を解除する関数
    let unsubscribe: (() => void) | null = null
    void (async () => {
      // 1. クライアントと今のセッション（読み込み・確認が例外で失敗したら error の状態にする）
      /** 会員用クライアント */
      let client: Awaited<ReturnType<typeof loadMemberClient>>
      /** 今のセッション（無ければ null） */
      let initialSession: Session | null
      try {
        client = await loadMemberClient()
        if (cancelled) return
        if (!client) { setState({ status: 'unavailable', session: null }); return }
        const { data, error } = await client.auth.getSession()
        if (error) throw error
        initialSession = data.session
      } catch {
        if (!cancelled) setState({ status: 'error', session: null })
        return
      }
      if (cancelled) return
      /** 今のセッション（下の書き方を変えないための別名） */
      const data = { session: initialSession }
      setState(data.session
        ? { status: 'signedIn', session: { userId: data.session.user.id, email: data.session.user.email ?? null, accessToken: data.session.access_token } }
        : { status: 'signedOut', session: null })
      // 2. 変化の購読（トークンの更新でもアクセストークンを差し替える）
      const sub = client.auth.onAuthStateChange((_event, session) => {
        if (cancelled) return
        setState(session
          ? { status: 'signedIn', session: { userId: session.user.id, email: session.user.email ?? null, accessToken: session.access_token } }
          : { status: 'signedOut', session: null })
      })
      unsubscribe = () => sub.data.subscription.unsubscribe()
    })()
    // 3. 片付け
    return () => {
      cancelled = true
      unsubscribe?.()
    }
  }, [enabled, attempt])

  return { ...state, retry }
}
