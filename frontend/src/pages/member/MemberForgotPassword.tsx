import { useId, useState } from 'react'
import { Link } from 'react-router-dom'
import { useT } from '../../lib/lang/lang'
import { MEMBER_PATHS } from '../../lib/member/memberConfig'
import { loadMemberClient } from '../../lib/member/memberAuth'
import { MemberMessage, MemberPage } from '../../components/member/MemberUi'
import { memberInputStyle, memberLabelStyle, memberPanelStyle, memberPrimaryButtonStyle, memberTextLinkStyle } from '../../components/member/memberStyles'

/**
 * パスワードの再設定のメールを送る画面。
 * アカウントがあるかどうかで文言を変えない（他人のメールアドレスが登録済みかを調べられないようにする）
 * @returns メールアドレスの入力フォーム、または送った旨の案内
 */
export default function MemberForgotPassword() {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // label と入力欄を結び付ける id の先頭部分
  const uid = useId()
  // メールアドレスの入力値
  const [email, setEmail] = useState('')
  // 送信の状態（idle: 入力中 / loading: 送信中 / sent: 受け付けた）
  const [status, setStatus] = useState<'idle' | 'loading' | 'sent'>('idle')
  // 回数制限などで受け付けられなかったときの文言
  const [errorMsg, setErrorMsg] = useState('')

  /**
   * 再設定のメールを送る
   * 1. 会員用クライアントで resetPasswordForEmail（戻り先は /member/auth/reset-password）
   * 2. 回数制限なら理由を、サーバーの障害・通信の失敗（500 以上・ステータスが無い）なら再試行の案内を出す。
   *    それ以外は（アカウントが無いときも）「送りました」を出す（アカウントの有無で文言を変えない）
   * @param e - フォームの送信イベント
   * @returns 戻り値なし。
   */
  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setStatus('loading')
    setErrorMsg('')
    try {
      // 1. メールを送る
      const client = await loadMemberClient()
      if (!client) throw new Error('member client unavailable')
      const { error } = await client.auth.resetPasswordForEmail(email.trim(), {
        redirectTo: `${window.location.origin}${MEMBER_PATHS.authResetPassword}`,
      })
      // 2. 回数制限は理由を出す
      if (error && (error.status === 429 || error.code === 'over_email_send_rate_limit')) {
        setErrorMsg(t('送信が続いたため受け付けられませんでした。時間をおいてからお試しください。', 'Too many attempts. Please wait a while and try again.'))
        setStatus('idle')
        return
      }
      // 2. サーバーの障害・通信の失敗は再試行を案内する（アカウントの有無とは関係ない失敗なので、文言から有無は分からない）
      if (error && (error.status === undefined || error.status === 0 || error.status >= 500)) {
        setErrorMsg(t('送信できませんでした。時間をおいてもう一度お試しください。', 'Could not send the email. Please try again later.'))
        setStatus('idle')
        return
      }
      setStatus('sent')
    } catch {
      setErrorMsg(t('送信できませんでした。時間をおいてもう一度お試しください。', 'Could not send the email. Please try again later.'))
      setStatus('idle')
    }
  }

  return (
    <MemberPage
      title={t('パスワードの再設定', 'Reset your password')}
      lead={t('登録したメールアドレスに、再設定のリンクをお送りします。', 'We will send a reset link to your registered email address.')}
    >
      {status === 'sent' ? (
        // 受け付けたあとの案内（アカウントの有無で変えない）
        <MemberMessage kind="info">
          {t(
            'ご登録のメールアドレスであれば、再設定のメールをお送りしました。メールのリンクを開いて、新しいパスワードを設定してください。',
            'If this email address is registered, we have sent you a reset email. Please open the link in the email to set a new password.',
          )}
        </MemberMessage>
      ) : (
        <form onSubmit={submit} style={memberPanelStyle}>
          {/* メールアドレス */}
          <div style={{ marginBottom: 8 }}>
            <label htmlFor={`${uid}-email`} style={memberLabelStyle}>{t('メールアドレス', 'Email')}</label>
            <input id={`${uid}-email`} required type="email" autoComplete="email" autoCapitalize="none" spellCheck={false}
              style={memberInputStyle} value={email} onChange={(e) => setEmail(e.target.value)} />
          </div>
          {/* 失敗の文言 */}
          {errorMsg && <p role="alert" style={{ color: '#c0392b', fontSize: 14, margin: '16px 0 0' }}>{errorMsg}</p>}
          {/* 送信ボタン（送信中は押せない） */}
          <button type="submit" disabled={status === 'loading'} style={memberPrimaryButtonStyle}>
            {status === 'loading' ? t('送信中...', 'Sending...') : t('再設定のメールを送る', 'Send reset email')}
          </button>
        </form>
      )}
      {/* ログイン画面へのリンク */}
      <p style={{ textAlign: 'center', fontSize: 14 }}>
        <Link to={MEMBER_PATHS.login} style={memberTextLinkStyle}>{t('ログイン画面へ戻る', 'Back to login')}</Link>
      </p>
    </MemberPage>
  )
}
