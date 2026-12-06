import { useState } from 'react'
import { api } from '../../lib/api/api'
import { useLang } from '../../lib/lang/lang'

/** メールアドレスの簡易な形式チェック（厳密な検証はサーバー側） */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * 売り切れ商品の再入荷通知フォーム。メールアドレスを登録すると、再入荷時に知らせる。
 * @param props.productId - 通知を受けたい商品の ID
 * @returns フォーム（登録後は「登録しました」の表示に変わる）
 */
export default function RestockForm({ productId }: { productId: string }) {
  // 現在の表示言語（API に通知メールの言語として送る）
  const { lang } = useLang()
  /**
   * 日英の文言を選ぶ。
   * @param ja - 日本語
   * @param en - 英語
   * @returns 現在の言語の文言
   */
  const t = (ja: string, en: string) => (lang === 'ja' ? ja : en)
  // 入力中のメールアドレス
  const [email, setEmail] = useState('')
  // 送信中か
  const [sending, setSending] = useState(false)
  // 確認メールの送信依頼が済んだか（true で「確認メールを送りました」の表示に切り替える）
  const [done, setDone] = useState(false)
  // 表示するエラー文（なければ空）
  const [error, setError] = useState('')

  /**
   * 再入荷通知を登録する。
   * 二重オプトイン: ここで送るのは確認メールの依頼まで。メール内のリンクを押した人だけが通知対象になる。
   * 1. ブラウザ標準の送信（ページ再読み込み）を止める
   * 2. 前後の空白を除いたメールアドレスの形式を確認し、違えばエラーを出して送らない
   * 3. エラー表示を消し、送信中にしてボタンの二重押しを防ぐ
   * 4. API に送る。成功なら「確認メールを送りました」の表示に切り替え、失敗ならエラー文を出す
   * 5. 成功・失敗のどちらでも、最後に送信中を解除する
   * @param e - フォーム送信イベント
   * @returns 戻り値なし（Promise。state を更新して画面を切り替える）
   */
  const submit = async (e: React.FormEvent) => {
    // 1. ブラウザ標準の送信を止める
    e.preventDefault()
    /** 前後の空白を除いたメールアドレス */
    const trimmed = email.trim()
    // 2. 形式チェック
    if (!EMAIL_RE.test(trimmed)) {
      setError(t('メールアドレスの形式を確認してください。', 'Please check the email address format.'))
      return
    }
    // 3. エラーを消して送信中にする
    setError('')
    setSending(true)
    try {
      // 4. 確認メールの送信を依頼する
      await api.products.subscribeRestock({ product_id: productId, email: trimmed, lang })
      setDone(true)
    } catch {
      setError(t('登録できませんでした。時間をおいてもう一度お試しください。', 'Could not register. Please try again later.'))
    } finally {
      // 5. 送信中を解除する
      setSending(false)
    }
  }

  if (done) {
    return (
      <p role="status" style={{ fontFamily: "'Noto Sans JP', sans-serif", fontSize: 13, color: 'var(--c-green)', margin: 0 }}>
        {t('確認メールを送りました。メール内のリンクを押すと登録が完了します。', 'We have sent you a confirmation email. Click the link in it to complete your registration.')}
      </p>
    )
  }

  return (
    <form onSubmit={submit} noValidate>
      <p style={{ fontFamily: "'Noto Sans JP', sans-serif", fontSize: 12, color: '#717171', margin: '0 0 10px' }}>
        {t('再入荷をメールでお知らせします。', 'We will email you when it is back in stock.')}
      </p>
      <input
        type="email"
        value={email}
        onChange={(e) => setEmail(e.target.value)}
        aria-label={t('メールアドレス', 'Email address')}
        placeholder="name@example.com"
        autoComplete="email"
        style={{ width: '100%', boxSizing: 'border-box', padding: '12px 14px', border: '1px solid #ddd', fontFamily: "'Noto Sans JP', sans-serif", fontSize: 14, marginBottom: 10 }}
      />
      {error && <p role="alert" style={{ fontFamily: "'Noto Sans JP', sans-serif", fontSize: 12, color: '#c0392b', margin: '0 0 10px' }}>{error}</p>}
      <button
        type="submit"
        disabled={sending}
        style={{ width: '100%', padding: '14px 0', border: '1px solid #1c1c1c', background: 'transparent', color: '#1c1c1c', fontFamily: "'Noto Sans JP', sans-serif", fontSize: 13, letterSpacing: '2px', cursor: sending ? 'default' : 'pointer' }}
      >
        {sending ? t('送信中...', 'Sending...') : t('再入荷を知らせる', 'Notify me')}
      </button>
    </form>
  )
}
