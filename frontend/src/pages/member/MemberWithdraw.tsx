import { useId, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useT } from '../../lib/lang/lang'
import { MEMBER_PATHS } from '../../lib/member/memberConfig'
import { loadMemberClient, signOutMemberLocal } from '../../lib/member/memberAuth'
import { memberErrorCode, memberErrorMessage } from '../../lib/member/memberErrors'
import { api, ApiError } from '../../lib/api/api'
import { useMemberArea } from './MemberArea'
import { MemberMessage, MemberPage } from '../../components/member/MemberUi'
import { memberInputStyle, memberLabelStyle, memberPanelStyle, memberPrimaryButtonStyle, memberSectionTitleStyle, memberTextLinkStyle } from '../../components/member/memberStyles'

/** 箇条書きの見た目 */
const listStyle: React.CSSProperties = { margin: 0, paddingLeft: '1.4em', fontSize: 14, lineHeight: 1.9, color: 'var(--c-body)' }

/**
 * 退会 API を呼ぶ。503 のときは、DB では退会が確定したのに応答だけが途切れた可能性があるので、もう一度だけ呼ぶ
 * 1. withdraw を呼ぶ。成功なら退会済み
 * 2. 403 member_withdrawn（すでに退会済み）も退会済みとして扱う
 * 3. 503 ならもう一度呼び、成功か 403 member_withdrawn なら退会済み
 * 4. それ以外の失敗はそのまま投げる
 * @param freshAccessToken - パスワードでログインし直したセッションのアクセストークン
 * @returns 終わったら解決する Promise（退会済みにできなければ例外）
 */
async function withdrawWithRetry(freshAccessToken: string): Promise<void> {
  /**
   * 1 回呼んで、退会済みとみなせるかを返す
   * @returns 退会済みなら true
   */
  const once = async (): Promise<true> => {
    try {
      await api.members.withdraw(freshAccessToken)
      return true
    } catch (err) {
      // 2. すでに退会済み
      if (memberErrorCode(err) === 'member_withdrawn') return true
      throw err
    }
  }
  try {
    // 1. 1 回目
    await once()
  } catch (err) {
    // 3. 503 だけもう一度
    if (err instanceof ApiError && err.status === 503) {
      await once()
      return
    }
    // 4. それ以外
    throw err
  }
}

/**
 * 退会の画面（/member/withdraw）。退会で消える情報と、取引の記録として残る情報を示し、パスワードを入れ直してもらってから退会する
 * @returns 退会の画面
 */
export default function MemberWithdraw() {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // label と入力欄を結び付ける id の先頭部分
  const uid = useId()
  // 退会のあとに完了の画面へ移るため
  const navigate = useNavigate()
  // ログイン中のセッション
  const { session } = useMemberArea()
  // パスワードの入力値と、内容を確かめたかのチェック
  const [password, setPassword] = useState('')
  // 退会の内容を確かめたことのチェック
  const [agreed, setAgreed] = useState(false)
  // 送信中か
  const [loading, setLoading] = useState(false)
  // 失敗の文言
  const [errorMsg, setErrorMsg] = useState('')
  // 退会は済んだが、この端末のログアウトができなかった会員のユーザー ID（ログアウトのやり直しのボタンを出す。無ければ null）
  const [signOutRetryUserId, setSignOutRetryUserId] = useState<string | null>(null)

  /**
   * 退会する
   * 1. ログイン中のメールアドレスとパスワードで signInWithPassword し直す（直近のログインが退会の条件）
   * 2. ログインし直したユーザーが今の会員と同じか確かめる（違えば止める）
   * 3. ログインし直した新しいトークンで退会 API を呼ぶ（503 なら 1 回だけ呼び直す）
   * 4. 退会できたら、今のセッションがログインし直した会員と同じときだけ、この端末を 1 回だけログアウトする
   *    （退会の応答を待つ間に別のタブで別の会員がログインしていたら、その人はログアウトさせない）
   * 5. 完了の画面へ移る（退会の手続きから来たことを state で渡す。完了の画面ではログアウトしない）
   * @param e - フォームの送信イベント
   * @returns なし
   */
  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!agreed || !session.email) return
    setLoading(true)
    setErrorMsg('')
    try {
      // 1. ログインし直す
      const client = await loadMemberClient()
      if (!client) throw new Error('member client unavailable')
      const { data, error } = await client.auth.signInWithPassword({ email: session.email, password })
      if (error || !data.session) {
        setErrorMsg(error?.status === 429
          ? t('操作が続いたため、少し時間をおいてからお試しください。', 'Too many attempts. Please wait a moment and try again.')
          : t('パスワードが違います。', 'The password is incorrect.'))
        return
      }
      // 2. 同じ会員か
      if (data.session.user.id !== session.userId) {
        setErrorMsg(t('ログイン中の会員が変わったため、退会の手続きを止めました。マイページを開き直してください。', 'The logged-in member has changed, so the request was stopped. Please reopen your account page.'))
        return
      }
      /** ログインし直した会員のユーザー ID */
      const reauthUserId = data.session.user.id
      // 3. 新しいトークンで退会
      await withdrawWithRetry(data.session.access_token)
      setPassword('')
      // 4. 退会した会員を対象に、1 回だけログアウトする（今のセッションを読まずに直接呼ぶ。セッションの読み込みに失敗しても
      //    ログアウトを飛ばさないため。別のタブで別の会員がログインしていれば、その会員のログインは消さない（otherMember））。
      //    signedOut・otherMember なら完了の画面へ、failed なら完了の画面へは移らず、やり直しのボタンを出す
      if (await signOutMemberLocal(reauthUserId) === 'failed') {
        setSignOutRetryUserId(reauthUserId)
        setErrorMsg(t('退会の手続きは済みましたが、この端末のログアウトができませんでした。下のボタンで、もう一度お試しください。', 'Your account has been closed, but we could not log you out on this device. Please try again with the button below.'))
        return
      }
      // 5. 完了の画面へ（ログインが必要な画面の外にあるので、ログアウトしても移った先は変わらない）
      navigate(MEMBER_PATHS.withdrawn, { replace: true, state: { withdrawn: true } })
    } catch (err) {
      setErrorMsg(err instanceof ApiError && err.status === 503
        ? t('退会の処理の結果を確認できませんでした。時間をおいて、もう一度お試しください。', 'We could not confirm the result of your request. Please try again later.')
        : memberErrorMessage(err, t))
    } finally {
      setLoading(false)
    }
  }

  /**
   * 退会のあとのログアウトをやり直す（退会は済んでいるので、ログアウトだけを行う）
   * 1. 退会した会員を対象にログアウトする
   * 2. できなかったら文言を出したままにする。できた（または別の会員のログインだった）ら完了の画面へ
   * @returns なし
   */
  const retrySignOut = async () => {
    if (signOutRetryUserId === null) return
    setLoading(true)
    // 1. ログアウトする
    /** 結果 */
    const result = await signOutMemberLocal(signOutRetryUserId)
    setLoading(false)
    // 2. 結果に合わせる
    if (result === 'failed') {
      setErrorMsg(t('この端末のログアウトができませんでした。通信の状態をご確認のうえ、もう一度お試しください。', 'We could not log you out on this device. Please check your connection and try again.'))
      return
    }
    navigate(MEMBER_PATHS.withdrawn, { replace: true, state: { withdrawn: true } })
  }

  return (
    <MemberPage title={t('退会', 'Close account')}>
      {/* 退会は済んだが、この端末のログアウトができなかったとき（文言とログアウトのやり直しのボタン） */}
      {signOutRetryUserId !== null && (
        <>
          <MemberMessage kind="error">{errorMsg}</MemberMessage>
          <p style={{ textAlign: 'center' }}>
            <button type="button" disabled={loading} style={memberPrimaryButtonStyle} onClick={() => { void retrySignOut() }}>
              {loading ? t('ログアウト中...', 'Logging out...') : t('ログアウトをやり直す', 'Try logging out again')}
            </button>
          </p>
        </>
      )}
      {/* 退会で消える情報と残る情報 */}
      <section style={memberPanelStyle}>
        <h2 style={memberSectionTitleStyle}>{t('退会すると消える情報', 'Information that will be deleted')}</h2>
        <ul style={listStyle}>
          <li>{t('ログインのアカウント（メールアドレスとパスワード）', 'Your login account (email address and password)')}</li>
          <li>{t('会員情報（お名前・フリガナ・電話番号・ご住所）', 'Your member information (name, name in kana, phone number, address)')}</li>
          <li>{t('会員証', 'Your member card')}</li>
          <li>{t('マイページの購入履歴（注文と会員のつながり）', 'The order history on your account page (the link between orders and your account)')}</li>
        </ul>
        <h2 style={{ ...memberSectionTitleStyle, marginTop: 28 }}>{t('取引の記録として残る情報', 'Information kept as transaction records')}</h2>
        <ul style={listStyle}>
          <li>{t('これまでのご注文の内容（注文のときのお名前・メールアドレス・電話番号・お届け先・商品・金額）', 'Details of past orders (the name, email address, phone number, shipping address, items and amounts at the time of the order)')}</li>
          <li>{t('お支払いの記録（決済会社の取引の記録を含む）', 'Payment records (including records held by the payment provider)')}</li>
          <li>{t('お送りした注文確認などのメール', 'Emails we have sent, such as order confirmations')}</li>
        </ul>
        <p style={{ fontSize: 13, color: 'var(--c-muted)', lineHeight: 1.8, margin: '12px 0 0' }}>
          {t(
            '取引の記録は、法令で定められた期間、保管します。退会したあとは、同じメールアドレスで新しく会員登録できます（これまでの購入履歴は引き継がれません）。',
            'Transaction records are kept for the period required by law. After closing your account, you can register again with the same email address (your past order history will not be carried over).',
          )}
        </p>
      </section>

      {/* パスワードの入れ直しと確認（退会が済んだあとのログアウトのやり直し中は出さない） */}
      {signOutRetryUserId === null && (
      <form onSubmit={submit} style={memberPanelStyle}>
        <div style={{ marginBottom: 20 }}>
          <label htmlFor={`${uid}-password`} style={memberLabelStyle}>{t('パスワード', 'Password')}</label>
          <input id={`${uid}-password`} required type="password" autoComplete="current-password"
            style={memberInputStyle} value={password} onChange={(e) => setPassword(e.target.value)} />
        </div>
        {/* 内容を確かめたかのチェック（入れるまで退会のボタンを押せない） */}
        <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start', fontSize: 14, lineHeight: 1.7, color: 'var(--c-body)', cursor: 'pointer' }}>
          <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} style={{ marginTop: 5 }} />
          {t('上の内容を確認し、退会します。', 'I have read the above and want to close my account.')}
        </label>
        {/* 失敗の文言 */}
        {errorMsg && <p role="alert" style={{ color: '#c0392b', fontSize: 14, margin: '16px 0 0' }}>{errorMsg}</p>}
        {/* 退会ボタン（送信中・未確認のあいだは押せない） */}
        <button type="submit" disabled={loading || !agreed || !session.email} style={{ ...memberPrimaryButtonStyle, opacity: loading || !agreed ? 0.5 : 1 }}>
          {loading ? t('手続き中...', 'Processing...') : t('退会する', 'Close my account')}
        </button>
      </form>
      )}
      {!session.email && <MemberMessage kind="error">{t('メールアドレスを確認できないため、退会の手続きができません。お問い合わせください。', 'We cannot verify your email address, so the request cannot be processed. Please contact us.')}</MemberMessage>}
      {/* マイページへ戻るリンク */}
      <p style={{ textAlign: 'center' }}>
        <Link to={MEMBER_PATHS.home} style={memberTextLinkStyle}>{t('マイページへ戻る', 'Back to my account')}</Link>
      </p>
    </MemberPage>
  )
}
