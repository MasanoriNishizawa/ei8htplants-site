import { useId, useState } from 'react'
import { Link } from 'react-router-dom'
import { useT } from '../../lib/lang/lang'
import { MEMBER_PASSWORD_MIN_LENGTH, MEMBER_PATHS } from '../../lib/member/memberConfig'
import { loadMemberClient } from '../../lib/member/memberAuth'
import { MemberMessage, MemberPage } from '../../components/member/MemberUi'
import PointsPromo from '../../components/member/PointsPromo'
import { memberInputStyle, memberLabelStyle, memberPanelStyle, memberPrimaryButtonStyle, memberTextLinkStyle } from '../../components/member/memberStyles'

/** 送信の状態（idle: 入力中 / loading: 送信中 / sent: 受け付けた / error: 失敗） */
type RegisterStatus = 'idle' | 'loading' | 'sent' | 'error'

/**
 * 必須項目のラベルの横に付ける小さな赤い「必須」の文字（英語表示では Required）。
 * 「*」ではなく文字で示す。絵・アイコン・飾り線は使わない。色はお問い合わせ画面の必須印と同じ赤（#c0392b）
 * @returns 小さな赤い文字の span
 */
function RequiredMark() {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  return (
    // 設定: 左に余白、文字は小さく（11px）、赤、字間は詰める（ラベルの広い字間を打ち消す）
    <span style={{ marginLeft: 8, fontSize: 11, letterSpacing: '0.04em', color: '#c0392b' }}>{t('必須', 'Required')}</span>
  )
}

/**
 * 会員登録の画面（メールアドレスとパスワード）。
 * 登録済みのメールアドレスかどうかで文言を変えない（他人のメールアドレスが登録済みかを調べられないようにする）
 * @returns 会員登録のフォーム、または確認メールを送った旨の案内
 */
export default function MemberRegister() {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // label と入力欄を結び付ける id の先頭部分
  const uid = useId()
  // メールアドレス・パスワード・確認用のパスワードの入力値
  const [email, setEmail] = useState('')
  // パスワードの入力値
  const [password, setPassword] = useState('')
  // パスワードの確認用の入力値
  const [passwordConfirm, setPasswordConfirm] = useState('')
  // 会員規約とプライバシーポリシーに同意したか（チェックが無いと登録ボタンを押せない）
  const [agreed, setAgreed] = useState(false)
  // 送信の状態
  const [status, setStatus] = useState<RegisterStatus>('idle')
  // フォームの下に出すエラー文
  const [errorMsg, setErrorMsg] = useState('')

  /**
   * 登録を送る
   * 1. パスワードの長さと確認用の一致を確かめる
   * 2. 会員用クライアントで signUp（確認メールの戻り先は /member/auth/confirm）
   * 3. 登録済みのメールアドレスのときも、新規のときと同じ「確認メールを送りました」を出す
   * 4. パスワードが弱い・送信回数の上限は理由を出す。それ以外の失敗は共通の文言
   * @param e - フォームの送信イベント
   * @returns なし
   */
  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    // 0. 同意のチェックが無ければ送らない（ボタンは無効だが、Enter キーなどでの送信も防ぐ）
    if (!agreed) return
    // 1. 入力の確認
    if (password.length < MEMBER_PASSWORD_MIN_LENGTH) {
      setErrorMsg(t(`パスワードは${MEMBER_PASSWORD_MIN_LENGTH}文字以上にしてください。`, `Your password must be at least ${MEMBER_PASSWORD_MIN_LENGTH} characters.`))
      return
    }
    if (password !== passwordConfirm) {
      setErrorMsg(t('確認用のパスワードが一致しません。', 'The passwords do not match.'))
      return
    }
    setStatus('loading')
    setErrorMsg('')
    try {
      // 2. 登録
      const client = await loadMemberClient()
      if (!client) throw new Error('member client unavailable')
      const { error } = await client.auth.signUp({
        email: email.trim(),
        password,
        options: { emailRedirectTo: `${window.location.origin}${MEMBER_PATHS.authConfirm}` },
      })
      // 3. 登録済みのメールアドレスも、受け付けたときと同じ扱い
      if (!error || error.code === 'user_already_exists' || error.code === 'email_exists') {
        setStatus('sent')
        setPassword('')
        setPasswordConfirm('')
        return
      }
      // 4. 理由を出せる失敗
      if (error.code === 'weak_password') {
        setErrorMsg(t('このパスワードは使えません。より推測されにくいパスワードにしてください。', 'This password cannot be used. Please choose a stronger password.'))
      } else if (error.code === 'over_email_send_rate_limit' || error.status === 429) {
        setErrorMsg(t('送信が続いたため受け付けられませんでした。時間をおいてからお試しください。', 'Too many attempts. Please wait a while and try again.'))
      } else {
        setErrorMsg(t('登録を受け付けられませんでした。時間をおいてもう一度お試しください。', 'We could not accept your registration. Please try again later.'))
      }
      setStatus('error')
    } catch {
      setErrorMsg(t('登録を受け付けられませんでした。時間をおいてもう一度お試しください。', 'We could not accept your registration. Please try again later.'))
      setStatus('error')
    }
  }

  return (
    <MemberPage
      title={t('会員登録', 'Create an account')}
      lead={t('会員になると、購入履歴をマイページで見られます。', 'As a member, you can view your order history on your account page.')}
    >
      {status === 'sent' ? (
        // 受け付けたあとの案内（登録済みのメールアドレスでも同じ文言）
        <MemberMessage kind="info">
          {t(
            '確認メールを送りました。メールのリンクを開いて登録を完了してください。メールが届かない場合は、迷惑メールのフォルダもご確認ください。すでに登録済みのメールアドレスの場合は、ログイン画面からログインしてください。',
            'We have sent you a confirmation email. Please open the link in the email to complete your registration. If you do not see it, please check your spam folder. If this email address is already registered, please log in from the login page.',
          )}
        </MemberMessage>
      ) : (
        <form onSubmit={submit} style={memberPanelStyle}>
          {/* 会員の特典（ポイントが貯まる・使える・有効期限）。ポイント機能が ON のときだけ */}
          <PointsPromo variant="benefits" skipSessionCheck style={{ marginBottom: 24, paddingBottom: 20, borderBottom: '1px solid #f0f0f0' }} />
          {/* メールアドレス */}
          <div style={{ marginBottom: 20 }}>
            <label htmlFor={`${uid}-email`} style={memberLabelStyle}>{t('メールアドレス', 'Email')}<RequiredMark /></label>
            <input id={`${uid}-email`} required type="email" autoComplete="email" autoCapitalize="none" spellCheck={false}
              style={memberInputStyle} value={email} onChange={(e) => setEmail(e.target.value)} />
          </div>
          {/* パスワード（8 文字以上） */}
          <div style={{ marginBottom: 20 }}>
            <label htmlFor={`${uid}-password`} style={memberLabelStyle}>
              {t(`パスワード（${MEMBER_PASSWORD_MIN_LENGTH}文字以上）`, `Password (at least ${MEMBER_PASSWORD_MIN_LENGTH} characters)`)}<RequiredMark />
            </label>
            <input id={`${uid}-password`} required type="password" autoComplete="new-password" minLength={MEMBER_PASSWORD_MIN_LENGTH}
              style={memberInputStyle} value={password} onChange={(e) => setPassword(e.target.value)} />
          </div>
          {/* 確認用のパスワード */}
          <div style={{ marginBottom: 8 }}>
            <label htmlFor={`${uid}-password2`} style={memberLabelStyle}>{t('パスワード（確認）', 'Confirm password')}<RequiredMark /></label>
            <input id={`${uid}-password2`} required type="password" autoComplete="new-password" minLength={MEMBER_PASSWORD_MIN_LENGTH}
              style={memberInputStyle} value={passwordConfirm} onChange={(e) => setPasswordConfirm(e.target.value)} />
          </div>
          {/* 同意のチェック（会員規約とプライバシーポリシーへのリンクは新しいタブで開く） */}
          <div style={{ margin: '16px 0 0' }}>
            <label htmlFor={`${uid}-agree`} style={{ display: 'flex', alignItems: 'flex-start', gap: 10, fontSize: 13, color: 'var(--c-body)', lineHeight: 1.8, cursor: 'pointer' }}>
              <input id={`${uid}-agree`} type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)}
                style={{ marginTop: 6, flexShrink: 0 }} />
              <span>
                <a href="/official/member-terms" target="_blank" rel="noopener noreferrer" style={memberTextLinkStyle}>{t('会員規約', 'Member Terms')}</a>
                {t('と', ' and ')}
                <a href="/official/privacy" target="_blank" rel="noopener noreferrer" style={memberTextLinkStyle}>{t('プライバシーポリシー', 'Privacy Policy')}</a>
                {t('に同意して登録する', ' - I agree and register')}
              </span>
            </label>
            {/* チェックが無いときの理由（登録ボタンが無効な理由） */}
            {!agreed && (
              <p style={{ fontSize: 12, color: 'var(--c-muted)', margin: '6px 0 0' }}>
                {t('登録するには、同意のチェックが必要です。', 'Please check the box to agree before registering.')}
              </p>
            )}
          </div>
          {/* 失敗の文言 */}
          {errorMsg && <p role="alert" style={{ color: '#c0392b', fontSize: 14, margin: '16px 0 0' }}>{errorMsg}</p>}
          {/* 送信ボタン（送信中と、同意のチェックが無いときは押せない） */}
          <button type="submit" disabled={status === 'loading' || !agreed}
            style={{ ...memberPrimaryButtonStyle, ...(agreed ? {} : { opacity: 0.5, cursor: 'not-allowed' }) }}>
            {status === 'loading' ? t('送信中...', 'Sending...') : t('登録する', 'Register')}
          </button>
        </form>
      )}
      {/* ログイン画面へのリンク */}
      <p style={{ textAlign: 'center', fontSize: 14, color: 'var(--c-muted)' }}>
        {t('会員の方は', 'Already a member? ')}
        <Link to={MEMBER_PATHS.login} style={memberTextLinkStyle}>{t('ログイン', 'Log in')}</Link>
      </p>
    </MemberPage>
  )
}
