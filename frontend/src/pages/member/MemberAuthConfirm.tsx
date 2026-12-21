import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useT } from '../../lib/lang/lang'
import { MEMBER_PATHS } from '../../lib/member/memberConfig'
import { getMemberSession, loadMemberClient, signOutMemberLocal } from '../../lib/member/memberAuth'
import { releaseCapturedAuthCallback, takeAuthCallback, type CapturedAuthCallback } from '../../lib/member/authCallback'
import { memberErrorCode, memberErrorMessage } from '../../lib/member/memberErrors'
import { api } from '../../lib/api/api'
import { MemberMessage, MemberPage } from '../../components/member/MemberUi'
import { memberTextLinkStyle } from '../../components/member/memberStyles'

/**
 * メール確認のリンクの戻り先（/member/auth/confirm）。
 * この画面では GA を読み込まない（components/Analytics.tsx。/member 以下はすべて計測しない）
 * 1. 最初の描画で URL からトークン・エラーを読み取り、すぐに URL から消す（最初の非同期処理より前）
 * 2. エラーが付いていれば案内を出す
 * 3. トークンが 2 つ（アクセス・リフレッシュ）そろっていなければ、今のセッションには切り替えず「リンクが無効」と案内する
 * 4. トークンを会員用クライアントの setSession に渡して会員としてログインし、リンクのトークンで得た会員 ID を控える
 * 5. 今のセッションの会員 ID が、リンクの会員 ID と同じときだけ、リンクのトークンで会員登録の確定（initialize）を呼ぶ
 *    （別のタブで別の会員がログインしていたら、その会員を確定しない）。確定できたら会員情報の入力画面へ移る
 * 画面を離れたあとに届いた結果では、画面を移らない・文言を出さない
 * @returns 確認中の表示、または失敗の案内
 */
export default function MemberAuthConfirm() {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // 確認が済んだら会員情報の入力画面へ移るため
  const navigate = useNavigate()
  // 1. 表示した時点の URL の値（読み取ったら URL はすぐ消す）
  const [captured] = useState<CapturedAuthCallback>(() => takeAuthCallback())
  // 処理を始めたか（開発時の StrictMode で効果が 2 回動いても、確定の処理を 1 回にする）
  const startedRef = useRef(false)
  // 画面に付いているか（StrictMode の付け直しでは true に戻る。離れたあとの結果を使わないため）
  const mountedRef = useRef(false)
  // リンクのトークンで得た会員 ID（失敗のときに、この会員のログインだけを消すため。得られていなければ null）
  const linkUserIdRef = useRef<string | null>(null)
  // 画面に出す失敗の文言（空なら確認中）
  const [errorMsg, setErrorMsg] = useState('')

  useEffect(() => {
    mountedRef.current = true
    if (!startedRef.current) {
      startedRef.current = true
      void (async () => {
        try {
          // 2. エラーが付いていた
          if (captured.params.hasError) {
            releaseCapturedAuthCallback()
            if (!mountedRef.current) return
            setErrorMsg(captured.params.errorCode === 'otp_expired'
              ? t('確認のリンクの有効期限が切れています。ログイン画面からログインするか、もう一度会員登録をお試しください。', 'The confirmation link has expired. Please log in, or try registering again.')
              : t('メールアドレスを確認できませんでした。リンクが使用済みか、有効期限が切れている可能性があります。ログイン画面からお試しください。', 'We could not confirm your email address. The link may have been used or expired. Please try logging in.'))
            return
          }
          /** リンクが無効のときの文言（トークンがそろわない・ログインできない） */
          const invalidMessage = t('メールアドレスを確認できませんでした。リンクが使用済みか、有効期限が切れている可能性があります。ログイン画面からお試しください。', 'We could not confirm your email address. The link may have been used or expired. Please try logging in.')
          // 3. トークンがそろっていなければ、今のセッションには切り替えずに案内する
          if (!captured.accessToken || !captured.refreshToken) {
            releaseCapturedAuthCallback()
            if (mountedRef.current) setErrorMsg(invalidMessage)
            return
          }
          // 4. トークンでログインし、リンクの会員 ID を控える
          const client = await loadMemberClient()
          /** リンクのトークンで得たセッション（できなければ null） */
          let linkSession: { userId: string; accessToken: string } | null = null
          if (client) {
            const { data, error } = await client.auth.setSession({ access_token: captured.accessToken, refresh_token: captured.refreshToken })
            linkSession = !error && data.session ? { userId: data.session.user.id, accessToken: data.session.access_token } : null
          }
          linkUserIdRef.current = linkSession?.userId ?? null
          // トークンは渡し終えたので、覚えておいた値を消す
          releaseCapturedAuthCallback()
          if (!mountedRef.current) return
          if (!linkSession) {
            setErrorMsg(invalidMessage)
            return
          }
          // 5. 今のセッションがリンクの会員のままかを確かめ、リンクのトークンで会員登録を確定する（行があれば何もしない）
          /** 確定の直前の今のセッション */
          const now = await getMemberSession()
          if (!mountedRef.current) return
          if (now?.userId !== linkSession.userId) {
            setErrorMsg(t('確認の途中でログインの状態が変わったため、会員登録を確定しませんでした。ログイン画面からお試しください。', 'Your login status changed during confirmation, so your registration was not completed. Please try logging in.'))
            return
          }
          await api.members.initialize(linkSession.accessToken)
          if (!mountedRef.current) return
          navigate(MEMBER_PATHS.profile, { replace: true, state: { welcome: true } })
        } catch (err) {
          releaseCapturedAuthCallback()
          // 管理者のアカウント・退会済みは、この端末のログインを残さない
          // （ただし、今のセッションがリンクの会員のときだけ。別のタブでログインした別の会員はログアウトさせない）
          /** 会員 API の detail.code */
          const code = memberErrorCode(err)
          if (code === 'admin_account' || code === 'member_withdrawn') {
            /** 今のセッション */
            const now = await getMemberSession().catch(() => null)
            if (now && linkUserIdRef.current !== null && now.userId === linkUserIdRef.current) await signOutMemberLocal(linkUserIdRef.current)
          }
          if (!mountedRef.current) return
          setErrorMsg(memberErrorMessage(err, t))
        }
      })()
    }
    // 画面を離れたら印を下ろす
    return () => { mountedRef.current = false }
    // 表示したときの 1 回だけ行う
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <MemberPage title={t('メールアドレスの確認', 'Email confirmation')}>
      {errorMsg ? (
        <>
          {/* 失敗の案内とログイン画面へのリンク */}
          <MemberMessage kind="error">{errorMsg}</MemberMessage>
          <p style={{ textAlign: 'center' }}>
            <Link to={MEMBER_PATHS.login} style={memberTextLinkStyle}>{t('ログイン画面へ', 'Go to login')}</Link>
          </p>
        </>
      ) : (
        // 確認中の表示
        <p role="status" style={{ textAlign: 'center', color: 'var(--c-muted)' }}>{t('確認しています...', 'Confirming...')}</p>
      )}
    </MemberPage>
  )
}
