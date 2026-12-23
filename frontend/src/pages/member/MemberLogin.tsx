import { useId, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { useT } from '../../lib/lang/lang'
import { MEMBER_PATHS, safeMemberReturnPath } from '../../lib/member/memberConfig'
import { loadMemberClient, loadMemberProfile, signOutMemberLocal } from '../../lib/member/memberAuth'
import { memberErrorCode, memberErrorMessage } from '../../lib/member/memberErrors'
import { MemberMessage, MemberPage } from '../../components/member/MemberUi'
import { memberInputStyle, memberLabelStyle, memberPanelStyle, memberPrimaryButtonStyle, memberTextLinkStyle } from '../../components/member/memberStyles'

/**
 * 会員のログインの画面（メールアドレスとパスワード）
 * 戻り先（state.from）があれば、ログインのあとそこへ移る（購入画面の「ログインして購入」など）
 * @returns ログインのフォーム
 */
export default function MemberLogin() {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // label と入力欄を結び付ける id の先頭部分
  const uid = useId()
  // ログインのあとに移るため
  const navigate = useNavigate()
  // 戻り先（購入画面などから state.from で渡される）
  const location = useLocation()
  /** ログインのあとに移る先（無ければマイページ） */
  const returnTo = safeMemberReturnPath((location.state as { from?: string } | null)?.from) ?? MEMBER_PATHS.home
  /** 前の画面から渡されたお知らせの種類（パスワードの再設定が済んだときは passwordUpdated） */
  const notice = (location.state as { notice?: string } | null)?.notice
  // メールアドレス・パスワードの入力値
  const [email, setEmail] = useState('')
  // パスワードの入力値
  const [password, setPassword] = useState('')
  // 送信中か
  const [loading, setLoading] = useState(false)
  // フォームの下に出すエラー文
  const [errorMsg, setErrorMsg] = useState('')

  /**
   * ログインする
   * 1. 会員用クライアントで signInWithPassword
   * 2. 失敗したら理由に合わせた文言（メールアドレス・パスワードの誤り / メール確認が済んでいない / それ以外）
   * 3. 会員情報を読み、会員として使えるか確かめる（未確定なら initialize を呼んで続ける）
   * 4. 管理者のアカウント・退会済みなどで使えなければ、この端末だけログアウトして理由を出す
   * 5. 使えれば戻り先へ移る
   * @param e - フォームの送信イベント
   * @returns なし
   */
  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setLoading(true)
    setErrorMsg('')
    try {
      // 1. ログイン
      const client = await loadMemberClient()
      if (!client) throw new Error('member client unavailable')
      const { error } = await client.auth.signInWithPassword({ email: email.trim(), password })
      // 2. ログインの失敗
      if (error) {
        if (error.code === 'email_not_confirmed') {
          setErrorMsg(t('メールアドレスの確認が済んでいません。登録のときにお送りしたメールのリンクを開いてください。', 'Your email address has not been confirmed yet. Please open the link in the email we sent when you registered.'))
        } else if (error.code === 'invalid_credentials' || error.status === 400) {
          setErrorMsg(t('メールアドレスかパスワードが違います。', 'The email address or password is incorrect.'))
        } else if (error.status === 429) {
          setErrorMsg(t('操作が続いたため、少し時間をおいてからお試しください。', 'Too many attempts. Please wait a moment and try again.'))
        } else {
          setErrorMsg(t('ログインできませんでした。時間をおいてもう一度お試しください。', 'Could not log in. Please try again later.'))
        }
        return
      }
      // 3. 会員として使えるか
      try {
        await loadMemberProfile()
      } catch (err) {
        // 4. 使えない理由を出す（管理者のアカウント・退会済み・メール未確認は、この端末のログインを残さない）
        /** 会員 API の detail.code */
        const code = memberErrorCode(err)
        if (code === 'admin_account' || code === 'member_withdrawn' || code === 'email_not_confirmed') await signOutMemberLocal()
        setErrorMsg(memberErrorMessage(err, t))
        return
      }
      // 5. 戻り先へ
      setPassword('')
      navigate(returnTo, { replace: true })
    } catch {
      setErrorMsg(t('ログインできませんでした。時間をおいてもう一度お試しください。', 'Could not log in. Please try again later.'))
    } finally {
      setLoading(false)
    }
  }

  return (
    <MemberPage title={t('ログイン', 'Log in')}>
      {/* パスワードの再設定が済んで来たときの案内（新しいパスワードでログインしてもらう） */}
      {notice === 'passwordUpdated' && (
        <MemberMessage kind="info">{t('パスワードを変更しました。新しいパスワードでログインしてください。', 'Your password has been changed. Please log in with your new password.')}</MemberMessage>
      )}
      {/* 購入画面から来たときの案内 */}
      {returnTo !== MEMBER_PATHS.home && (
        <MemberMessage kind="note">{t('ログインすると、購入画面に戻ります。', 'After logging in, you will return to the checkout page.')}</MemberMessage>
      )}
      <form onSubmit={submit} style={memberPanelStyle}>
        {/* メールアドレス */}
        <div style={{ marginBottom: 20 }}>
          <label htmlFor={`${uid}-email`} style={memberLabelStyle}>{t('メールアドレス', 'Email')}</label>
          <input id={`${uid}-email`} required type="email" autoComplete="username" autoCapitalize="none" spellCheck={false}
            style={memberInputStyle} value={email} onChange={(e) => setEmail(e.target.value)} />
        </div>
        {/* パスワード */}
        <div style={{ marginBottom: 8 }}>
          <label htmlFor={`${uid}-password`} style={memberLabelStyle}>{t('パスワード', 'Password')}</label>
          <input id={`${uid}-password`} required type="password" autoComplete="current-password"
            style={memberInputStyle} value={password} onChange={(e) => setPassword(e.target.value)} />
        </div>
        {/* 失敗の文言 */}
        {errorMsg && <p role="alert" style={{ color: '#c0392b', fontSize: 14, margin: '16px 0 0' }}>{errorMsg}</p>}
        {/* ログインボタン（送信中は押せない） */}
        <button type="submit" disabled={loading} style={memberPrimaryButtonStyle}>
          {loading ? t('ログイン中...', 'Logging in...') : t('ログイン', 'Log in')}
        </button>
      </form>
      {/* パスワードの再設定・会員登録へのリンク（戻り先を引き継ぐ） */}
      <p style={{ textAlign: 'center', fontSize: 14, color: 'var(--c-muted)', lineHeight: 2.2 }}>
        <Link to={MEMBER_PATHS.forgotPassword} style={memberTextLinkStyle}>{t('パスワードを忘れた方', 'Forgot your password?')}</Link>
        <br />
        {t('はじめての方は', 'New here? ')}
        <Link to={MEMBER_PATHS.register} style={memberTextLinkStyle}>{t('会員登録', 'Create an account')}</Link>
      </p>
    </MemberPage>
  )
}
