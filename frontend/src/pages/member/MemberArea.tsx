import { useCallback, useEffect, useRef, useState } from 'react'
import { Navigate, Outlet, useLocation, useNavigate, useOutletContext } from 'react-router-dom'
import { useT } from '../../lib/lang/lang'
import { MEMBER_PATHS } from '../../lib/member/memberConfig'
import { getMemberSession, loadMemberProfile, signOutMemberLocal, useMemberSession, type MemberSessionInfo } from '../../lib/member/memberAuth'
import { isMemberSignedOutError, memberErrorMessage } from '../../lib/member/memberErrors'
import type { MemberProfile } from '../../lib/api/api'
import { MemberMessage, MemberPage } from '../../components/member/MemberUi'
import { memberSecondaryButtonStyle } from '../../components/member/memberStyles'

/** ログインが必要な会員の画面に、MemberArea が渡す値（useMemberArea で読む） */
export interface MemberAreaContext {
  /** ログイン中のセッション */
  session: MemberSessionInfo
  /** 会員情報（読み込み済み） */
  profile: MemberProfile
  /**
   * 会員情報を差し替える（更新の応答を反映するため）。
   * userId が今表示している会員と同じときだけ反映する（別の会員に切り替わったあとに届いた応答で、別の人の情報を出さない）
   */
  setProfile: (userId: string, profile: MemberProfile) => void
  /**
   * 会員情報を読み込み直す。userId が今ログインしている会員と違えば読み込まない。
   * 読み込み終わった時点で別の会員に切り替わっていれば、結果は捨てて null を返す
   */
  reloadProfile: (userId: string) => Promise<MemberProfile | null>
  /** この端末だけログアウトしてログイン画面へ移る（ログアウトできなかったら移らず、logoutError に文言を入れる） */
  logout: () => Promise<void>
  /** ログアウトできなかったときの文言（空・無しなら出さない） */
  logoutError?: string
}

/**
 * ログインが必要な会員の画面で、MemberArea が渡す値を読むフック
 * @returns セッション・会員情報・操作
 */
// eslint-disable-next-line react-refresh/only-export-components
export function useMemberArea(): MemberAreaContext {
  return useOutletContext<MemberAreaContext>()
}

/**
 * ログインが必要な会員の画面（マイページ・会員情報・購入履歴・会員証・退会）の入口。
 * 1. 会員のログイン状態を確かめる。ログインしていなければログイン画面へ（戻り先を state.from で渡す）
 * 2. 会員情報を読む（未確定なら initialize を呼んで続ける）
 * 3. メール未確認・管理者のアカウント・退会済みなどで使えなければ、理由と「ログアウト」ボタンを出す
 * 4. 読めたら子の画面（Outlet）に、セッションと会員情報を渡す
 * 別のタブでログアウト・別の会員でログインしたときは、ユーザーが変わるので読み直す
 * @returns 子の画面、確認中の表示、または案内
 */
export default function MemberArea() {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // 今の場所（ログイン画面に戻り先として渡す）
  const location = useLocation()
  // ログアウトのあとにログイン画面へ移るため
  const navigate = useNavigate()
  // 会員のログイン状態
  const { status, session, retry: retrySession } = useMemberSession()
  // 会員情報（読み込み中・失敗は null）
  const [profile, setProfile] = useState<MemberProfile | null>(null)
  // 会員情報を読んだときのユーザー ID（別の会員に切り替わったら読み直すため）
  const [profileUserId, setProfileUserId] = useState<string | null>(null)
  // 会員情報の読み込みの失敗の文言
  const [errorMsg, setErrorMsg] = useState('')
  // ログアウトできなかったときの文言（空なら出さない。子の画面にも渡す）
  const [logoutError, setLogoutError] = useState('')
  // 読み込みの番号（新しい読み込みが始まったら、古い応答は捨てる）
  const loadSeqRef = useRef(0)
  // 今ログインしている会員のユーザー ID と、表示している会員情報のユーザー ID の最新値（非同期の処理の中で今の値を読むため）
  const sessionUserIdRef = useRef<string | null>(null)
  sessionUserIdRef.current = status === 'signedIn' ? session?.userId ?? null : null
  // 表示している会員情報のユーザー ID の最新値（sessionUserIdRef と突き合わせて、別の会員の情報を出さないため）
  const profileUserIdRef = useRef<string | null>(null)
  profileUserIdRef.current = profileUserId

  /**
   * 会員情報を読み込む（2. 3. の処理）
   * @param userId - 読み込む会員のユーザー ID（応答が届いたときに、まだ同じ会員かを確かめる）
   * @returns 読めた会員情報（失敗・古い応答なら null）
   */
  const load = useCallback(async (userId: string): Promise<MemberProfile | null> => {
    loadSeqRef.current += 1
    /** この読み込みの番号 */
    const seq = loadSeqRef.current
    setErrorMsg('')
    try {
      // 2. 会員情報。届いた時点で、まだ同じ会員でログイン中かを確かめる（違えば捨てる。新しい会員の分は効果が読み直す）
      const p = await loadMemberProfile()
      if (seq !== loadSeqRef.current) return null
      /** 届いた時点のセッション */
      const now = await getMemberSession()
      if (seq !== loadSeqRef.current || now?.userId !== userId) return null
      setProfile(p)
      setProfileUserId(userId)
      return p
    } catch (err) {
      if (seq !== loadSeqRef.current) return null
      // 3. 使えない理由。ログインが切れていれば、この端末のログインを消す（ログイン画面へ移る）。
      //    管理者のアカウント・退会済みは、案内を読めるよう画面に残し、「ログアウト」ボタンで消してもらう
      if (isMemberSignedOutError(err)) {
        await signOutMemberLocal(userId)
      } else {
        // 失敗が届いた時点で別の会員に切り替わっていれば、前の会員の失敗は出さない
        /** 届いた時点のセッション */
        const now = await getMemberSession()
        if (seq !== loadSeqRef.current || now?.userId !== userId) return null
      }
      setProfile(null)
      setProfileUserId(userId)
      setErrorMsg(memberErrorMessage(err, t))
      return null
    }
  }, [t])

  // ログイン中の会員が決まったら（変わったら）会員情報を読む
  useEffect(() => {
    if (status !== 'signedIn' || !session) return
    if (profileUserId === session.userId) return
    setProfile(null)
    void load(session.userId)
  }, [status, session, profileUserId, load])

  /**
   * 会員情報を差し替える（子の画面の保存の応答を反映する）。表示している会員と同じときだけ反映する
   * @param userId - 応答の対象の会員のユーザー ID
   * @param next - 新しい会員情報
   * @returns なし
   */
  const applyProfile = useCallback((userId: string, next: MemberProfile) => {
    if (profileUserIdRef.current !== userId || sessionUserIdRef.current !== userId) return
    setProfile(next)
  }, [])

  /**
   * 会員情報を読み込み直す（子の画面の 409 のあとなど）。今ログインしている会員と違えば読み込まない
   * @param userId - 読み込み直す会員のユーザー ID
   * @returns 読めた会員情報（読まなかった・捨てた・失敗なら null）
   */
  const reloadProfile = useCallback(async (userId: string): Promise<MemberProfile | null> => {
    if (sessionUserIdRef.current !== userId) return null
    return load(userId)
  }, [load])

  /**
   * この端末だけログアウトしてログイン画面へ移る
   * 1. 今表示している会員を対象にログアウトする（別のタブで別の会員が新しくログインしていたら、その会員のログインは消さない）
   * 2. ログアウトできなかったら（SDK のエラー・保存キーが残っている）、ログイン画面へは移らず「もう一度お試しください」と出す
   * 3. できたら（または別の会員のログインだったら）ログイン画面へ移る
   * @returns 終わったら解決する Promise
   */
  const logout = useCallback(async () => {
    // 1. ログアウトする
    setLogoutError('')
    /** 結果 */
    const result = await signOutMemberLocal(sessionUserIdRef.current ?? undefined)
    // 2. できなかった
    if (result === 'failed') {
      setLogoutError(t('ログアウトできませんでした。通信の状態をご確認のうえ、もう一度お試しください。', 'Could not log out. Please check your connection and try again.'))
      return
    }
    // 3. ログイン画面へ
    navigate(MEMBER_PATHS.login, { replace: true })
  }, [navigate, t])

  // 1. 確認中
  if (status === 'loading') {
    return <MemberPage title={t('マイページ', 'My account')}><p role="status" style={{ textAlign: 'center', color: 'var(--c-muted)' }}>{t('読み込み中...', 'Loading...')}</p></MemberPage>
  }
  // Supabase の設定が無い環境
  if (status === 'unavailable') {
    return <MemberPage title={t('マイページ', 'My account')}><MemberMessage kind="error">{t('いまは会員機能を利用できません。', 'Member features are not available right now.')}</MemberMessage></MemberPage>
  }
  // ログイン状態の確認に失敗した（会員用クライアントの読み込みの通信障害など）。再読み込みのボタンを出す
  if (status === 'error') {
    return (
      <MemberPage title={t('マイページ', 'My account')}>
        <MemberMessage kind="error">{t('ログインの状態を確認できませんでした。時間をおいてもう一度お試しください。', 'We could not check your login status. Please try again later.')}</MemberMessage>
        {/* 確認をやり直す */}
        <p style={{ textAlign: 'center' }}>
          <button type="button" style={memberSecondaryButtonStyle} onClick={() => retrySession?.()}>{t('再読み込み', 'Retry')}</button>
        </p>
      </MemberPage>
    )
  }
  // 1. 未ログインならログイン画面へ（戻り先を渡す）
  if (status === 'signedOut' || !session) {
    return <Navigate to={MEMBER_PATHS.login} replace state={{ from: `${location.pathname}${location.search}` }} />
  }
  // 3. 読み込みの失敗
  if (errorMsg && profileUserId === session.userId) {
    return (
      <MemberPage title={t('マイページ', 'My account')}>
        <MemberMessage kind="error">{errorMsg}</MemberMessage>
        {/* 読み込み直す・この端末だけログアウトする */}
        <p style={{ textAlign: 'center', display: 'flex', gap: 16, justifyContent: 'center', alignItems: 'center', flexWrap: 'wrap' }}>
          <button type="button" style={memberSecondaryButtonStyle} onClick={() => { void load(session.userId) }}>{t('読み込み直す', 'Reload')}</button>
          <button type="button" style={memberSecondaryButtonStyle} onClick={() => { void logout() }}>{t('ログアウト', 'Log out')}</button>
        </p>
        {/* ログアウトできなかったときの文言 */}
        {logoutError && <MemberMessage kind="error">{logoutError}</MemberMessage>}
      </MemberPage>
    )
  }
  // 2. 会員情報の読み込み中
  if (!profile || profileUserId !== session.userId) {
    return <MemberPage title={t('マイページ', 'My account')}><p role="status" style={{ textAlign: 'center', color: 'var(--c-muted)' }}>{t('読み込み中...', 'Loading...')}</p></MemberPage>
  }
  // 4. 子の画面へ渡す
  /** 子の画面に渡す値 */
  const context: MemberAreaContext = {
    session,
    profile,
    setProfile: applyProfile,
    reloadProfile,
    logout,
    logoutError,
  }
  return <Outlet context={context} />
}
