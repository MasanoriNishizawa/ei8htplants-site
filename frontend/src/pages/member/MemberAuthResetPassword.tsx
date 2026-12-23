import { useEffect, useId, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useT } from '../../lib/lang/lang'
import { MEMBER_PASSWORD_MIN_LENGTH, MEMBER_PATHS } from '../../lib/member/memberConfig'
import type { MemberTemporaryClient } from '../../lib/memberSupabase'
import { releaseCapturedAuthCallback, takeAuthCallback, type CapturedAuthCallback } from '../../lib/member/authCallback'
import { MemberMessage, MemberPage } from '../../components/member/MemberUi'
import {
  memberInputStyle, memberLabelStyle, memberPanelStyle, memberPrimaryButtonStyle, memberTextLinkStyle,
} from '../../components/member/memberStyles'

/** 画面の状態（checking: リンクの確認中 / ready: 新しいパスワードの入力 / invalid: リンクが使えない） */
type ResetStage = 'checking' | 'ready' | 'invalid'

/**
 * パスワード再設定のリンクの戻り先（/member/auth/reset-password）。新しいパスワードを設定する。
 * この画面では GA を読み込まない（components/Analytics.tsx。/member 以下はすべて計測しない）
 * 1. 最初の描画で URL からトークン・エラーを読み取り、すぐに URL から消す（最初の非同期処理より前）
 * 2. 再設定のリンクのトークンだけに結び付けた一時のクライアント（保存しない・更新しない・URL を読まない）を作り、setSession に渡す。
 *    会員用の共有クライアントは使わない（別のタブで別の会員がログインしても、変えるのはリンクの会員のパスワードだけにするため）
 * 3. セッションを作れたら新しいパスワードの入力を出す（一時のクライアントの updateUser で変える）。作れなければ案内を出す
 * 4. 成功したら一時のクライアントを片付け、共有クライアントのセッションには触らずにログインの画面へ案内する
 * 一時のクライアントは、使い終わったとき（成功・やり直せない失敗）と画面を離れたときに dispose する。
 * 画面を離れたあとに届いた結果では、画面を移らない・状態を変えない
 * @returns 確認中の表示・新しいパスワードのフォーム・失敗の案内のどれか
 */
export default function MemberAuthResetPassword() {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // label と入力欄を結び付ける id の先頭部分
  const uid = useId()
  // 設定が済んだらログインの画面へ移るため
  const navigate = useNavigate()
  // 1. 表示した時点の URL の値（読み取ったら URL はすぐ消す）
  const [captured] = useState<CapturedAuthCallback>(() => takeAuthCallback())
  // 処理を始めたか（StrictMode で効果が 2 回動いても 1 回にする）
  const startedRef = useRef(false)
  // 画面に付いているか（離れたあとの結果を使わないため）
  const mountedRef = useRef(false)
  // 画面の状態
  const [stage, setStage] = useState<ResetStage>('checking')
  // 新しいパスワードと確認用の入力値
  const [password, setPassword] = useState('')
  // 新しいパスワードの確認用の入力値
  const [passwordConfirm, setPasswordConfirm] = useState('')
  // 送信中か
  const [saving, setSaving] = useState(false)
  // フォームの下に出すエラー文
  const [errorMsg, setErrorMsg] = useState('')
  // 再設定のリンクのトークンだけに結び付けた一時のクライアント（作る前・片付けたあとは null）
  const tempClientRef = useRef<MemberTemporaryClient | null>(null)

  /**
   * 一時のクライアントを片付ける（dispose して参照を消す）。何度呼んでもよい
   * @returns なし
   */
  const disposeTempClient = () => {
    // 1. 今の参照を取り出して消す
    /** 片付けるクライアント */
    const client = tempClientRef.current
    tempClientRef.current = null
    // 2. dispose する（失敗しても画面の動きには関係しないので無視する）
    if (client) void client.auth.dispose().catch(() => undefined)
  }

  useEffect(() => {
    mountedRef.current = true
    if (!startedRef.current) {
      startedRef.current = true
      void (async () => {
        /** この処理で作った一時のクライアント（作れなければ null） */
        let client: MemberTemporaryClient | null = null
        try {
          // 2. エラーが付いていない・トークンが 2 つともそろっているときだけ、一時のクライアントを作って setSession する
          /** セッションを作れたか */
          let ok = false
          if (!captured.params.hasError && captured.accessToken && captured.refreshToken) {
            const { createMemberTemporaryClient } = await import('../../lib/memberSupabase')
            client = createMemberTemporaryClient()
            if (client) {
              tempClientRef.current = client
              const { data, error } = await client.auth.setSession({ access_token: captured.accessToken, refresh_token: captured.refreshToken })
              ok = !error && data.session !== null
            }
          }
          // トークンは渡し終えたので、覚えておいた値を消す
          releaseCapturedAuthCallback()
          // 3. 離れていたら、一時のクライアントを片付けて何もしない
          if (!mountedRef.current) {
            if (tempClientRef.current === client) disposeTempClient()
            return
          }
          // 入力を出すか、案内を出すか（作れなければ一時のクライアントは使わないので片付ける）
          if (!ok) disposeTempClient()
          setStage(ok ? 'ready' : 'invalid')
        } catch {
          releaseCapturedAuthCallback()
          if (tempClientRef.current === client) disposeTempClient()
          if (mountedRef.current) setStage('invalid')
        }
      })()
    }
    // 画面を離れたら印を下ろし、一時のクライアントを片付ける。
    // 開発時の StrictMode は、付けた直後に一度外して付け直すので、次の処理の順番まで待ち、付け直されていなければ片付ける
    return () => {
      mountedRef.current = false
      setTimeout(() => { if (!mountedRef.current) disposeTempClient() }, 0)
    }
    // 表示したときの 1 回だけ行う
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /**
   * 新しいパスワードを設定する
   * 1. 長さと確認用の一致を確かめる
   * 2. 再設定のリンクの一時のクライアントの updateUser でパスワードを変える（共有の会員用クライアントは使わない）
   * 3. 入力のやり直しで直せる失敗（今と同じ・弱いパスワード）なら、一時のクライアントを残して文言を出す。
   *    それ以外の失敗なら一時のクライアントを片付け、再設定のメールからやり直す案内を出す
   * 4. 成功したら一時のクライアントを片付け、ログインの画面へ（完了の案内を state で渡す。共有クライアントのセッションには触らない）
   * @param e - フォームの送信イベント
   * @returns なし
   */
  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    // 1. 入力の確認
    if (password.length < MEMBER_PASSWORD_MIN_LENGTH) {
      setErrorMsg(t(`パスワードは${MEMBER_PASSWORD_MIN_LENGTH}文字以上にしてください。`, `Your password must be at least ${MEMBER_PASSWORD_MIN_LENGTH} characters.`))
      return
    }
    if (password !== passwordConfirm) {
      setErrorMsg(t('確認用のパスワードが一致しません。', 'The passwords do not match.'))
      return
    }
    setSaving(true)
    setErrorMsg('')
    try {
      // 2. パスワードを変える（一時のクライアントが無ければ、リンクが使えない扱い）
      /** 再設定のリンクの一時のクライアント */
      const client = tempClientRef.current
      if (!client) {
        setStage('invalid')
        return
      }
      const { error } = await client.auth.updateUser({ password })
      if (!mountedRef.current) return
      // 3. 失敗
      if (error) {
        if (error.code === 'same_password' || error.code === 'weak_password') {
          setErrorMsg(error.code === 'same_password'
            ? t('今のパスワードと違うパスワードにしてください。', 'Please choose a password different from your current one.')
            : t('このパスワードは使えません。より推測されにくいパスワードにしてください。', 'This password cannot be used. Please choose a stronger password.'))
          return
        }
        disposeTempClient()
        setErrorMsg(t('パスワードを変更できませんでした。もう一度、再設定のメールからお試しください。', 'Could not change your password. Please try again from a new reset email.'))
        setStage('invalid')
        return
      }
      // 4. 片付けてログインの画面へ
      disposeTempClient()
      navigate(MEMBER_PATHS.login, { replace: true, state: { notice: 'passwordUpdated' } })
    } catch {
      // 通信の失敗など（一時のクライアントは片付け、再設定のメールからやり直してもらう）
      disposeTempClient()
      if (mountedRef.current) {
        setErrorMsg(t('パスワードを変更できませんでした。時間をおいて、もう一度再設定のメールからお試しください。', 'Could not change your password. Please try again later from a new reset email.'))
        setStage('invalid')
      }
    } finally {
      if (mountedRef.current) setSaving(false)
    }
  }

  return (
    <MemberPage title={t('新しいパスワードの設定', 'Set a new password')}>
      {stage === 'checking' && (
        // リンクの確認中
        <p role="status" style={{ textAlign: 'center', color: 'var(--c-muted)' }}>{t('確認しています...', 'Checking...')}</p>
      )}
      {stage === 'invalid' && (
        <>
          {/* リンクが使えないときの案内と、再設定のメールを送る画面へのリンク。
              パスワードの変更に失敗して使えなくなったときは、その失敗の文言を出す */}
          <MemberMessage kind="error">
            {errorMsg || t('再設定のリンクが使用済みか、有効期限が切れています。もう一度、再設定のメールを送ってください。', 'The reset link has been used or has expired. Please request a new reset email.')}
          </MemberMessage>
          <p style={{ textAlign: 'center' }}>
            <Link to={MEMBER_PATHS.forgotPassword} style={memberTextLinkStyle}>{t('再設定のメールを送る', 'Send a reset email')}</Link>
          </p>
        </>
      )}
      {stage === 'ready' && (
        <form onSubmit={submit} style={memberPanelStyle}>
          {/* 新しいパスワード（8 文字以上） */}
          <div style={{ marginBottom: 20 }}>
            <label htmlFor={`${uid}-password`} style={memberLabelStyle}>
              {t(`新しいパスワード（${MEMBER_PASSWORD_MIN_LENGTH}文字以上）`, `New password (at least ${MEMBER_PASSWORD_MIN_LENGTH} characters)`)}
            </label>
            <input id={`${uid}-password`} required type="password" autoComplete="new-password" minLength={MEMBER_PASSWORD_MIN_LENGTH}
              style={memberInputStyle} value={password} onChange={(e) => setPassword(e.target.value)} />
          </div>
          {/* 確認用 */}
          <div style={{ marginBottom: 8 }}>
            <label htmlFor={`${uid}-password2`} style={memberLabelStyle}>{t('新しいパスワード（確認）', 'Confirm new password')}</label>
            <input id={`${uid}-password2`} required type="password" autoComplete="new-password" minLength={MEMBER_PASSWORD_MIN_LENGTH}
              style={memberInputStyle} value={passwordConfirm} onChange={(e) => setPasswordConfirm(e.target.value)} />
          </div>
          {/* 失敗の文言 */}
          {errorMsg && <p role="alert" style={{ color: '#c0392b', fontSize: 14, margin: '16px 0 0' }}>{errorMsg}</p>}
          {/* 設定ボタン（送信中は押せない） */}
          <button type="submit" disabled={saving} style={memberPrimaryButtonStyle}>
            {saving ? t('設定中...', 'Saving...') : t('パスワードを設定する', 'Set password')}
          </button>
        </form>
      )}
    </MemberPage>
  )
}
