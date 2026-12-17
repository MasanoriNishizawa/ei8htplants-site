import { useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { api } from '../../lib/api/api'
import { httpStatusOf } from '../../lib/api/httpError'
import { useT } from '../../lib/lang/lang'
import PageMeta from '../../components/PageMeta'

/** 見出しに使う明朝体 */
const SERIF = "'Cormorant Garamond', 'Noto Serif JP', serif"
/** 本文に使うゴシック体 */
const SANS = "'Noto Sans JP', sans-serif"

/** 確認の進み具合。ready=ボタン待ち / loading=送信中 / done=登録完了 / invalid=リンクが無効 / failed=通信の失敗 */
type ConfirmState = 'ready' | 'loading' | 'done' | 'invalid' | 'failed'

/**
 * 再入荷通知の登録を確定するページ（確認メール内のリンクの行き先: /official/restock-confirm?token=...）。
 * メールのリンク検査などがページを開いただけで確定してしまわないよう、開いただけでは送らない。
 * 「再入荷通知を登録する」ボタンを押したときにだけ、POST で token を送って確定する。
 * 検索エンジンには載せない（noindex）。
 * token が変わったときは、確認の画面を key で作り直す。古い token の通信の応答が、新しい token の画面の状態に
 * 一切影響しないようにするため（古い画面は取り除かれるので、その応答は捨てられる）。
 * @returns 確認画面（ボタン待ち・送信中・登録完了・リンク無効・通信失敗のどれか）
 */
export default function RestockConfirm() {
  // URL のクエリ（?token=...）
  const [searchParams] = useSearchParams()
  /** メールのリンクに付いていた token（無ければ空文字） */
  const token = searchParams.get('token') ?? ''
  return <RestockConfirmBody key={token} token={token} />
}

/**
 * 1 つの token に対する確認画面。状態はこの部品の中だけに持つ（token ごとに作り直される）。
 * @param props.token - 確認メールのリンクに付いていた token（空なら最初から無効表示）
 * @returns 確認画面
 */
function RestockConfirmBody({ token }: { token: string }) {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // 確認の進み具合（token が無ければ最初から無効、あればボタン待ち）
  const [state, setState] = useState<ConfirmState>(token ? 'ready' : 'invalid')
  // 登録した商品の名前（完了時だけ入る）
  const [productName, setProductName] = useState('')

  /**
   * ボタンを押したときに、token をサーバーに送って登録を確定する（通信失敗後の再試行も同じ）。
   * 1. 送信中の状態にする（ボタンの二重押しを防ぐ）
   * 2. API に token を送る
   * 3. 成功なら商品名つきで完了、404 ならリンク無効、それ以外は通信失敗にする
   * この画面が取り除かれたあとに届いた応答の state 更新は、React が無視する
   * @returns 戻り値なし（Promise。state を更新して画面を切り替える）
   */
  const confirm = async () => {
    // 1. 送信中にする
    setState('loading')
    try {
      // 2. 確定を依頼する
      const res = await api.products.confirmRestock(token)
      // 3. 成功
      setProductName(res.product_name)
      setState('done')
    } catch (err: unknown) {
      // 3. 失敗（404 は無効、それ以外は通信失敗）
      setState(httpStatusOf(err) === 404 ? 'invalid' : 'failed')
    }
  }

  return (
    <>
      {/* 検索エンジンに登録させない（token 付きの個別リンクのため） */}
      <meta name="robots" content="noindex" />
      <PageMeta title={t('再入荷通知の確認', 'Restock notification')} description={t('再入荷通知の登録を確認します。', 'Confirming your restock notification.')} />
      <div style={{ background: '#faf9f7', minHeight: '60vh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '60px 24px' }}>
        <div style={{ maxWidth: 520, width: '100%', textAlign: 'center' }}>
          {(state === 'ready' || state === 'loading') && (
            <>
              <p style={{ fontFamily: SERIF, fontSize: 'clamp(18px, 3vw, 24px)', color: '#1c1c1c', lineHeight: 1.8, margin: '0 0 24px' }}>
                {t('この内容で再入荷通知を登録しますか', 'Register for restock notifications?')}
              </p>
              <button type="button" onClick={confirm} disabled={state === 'loading'} style={{ padding: '14px 36px', border: '1px solid #1c1c1c', background: '#1c1c1c', color: '#fff', fontFamily: SANS, fontSize: 13, letterSpacing: '2px', cursor: state === 'loading' ? 'default' : 'pointer', opacity: state === 'loading' ? 0.6 : 1 }}>
                {state === 'loading' ? t('登録しています...', 'Registering...') : t('再入荷通知を登録する', 'Register for notifications')}
              </button>
            </>
          )}
          {state === 'done' && (
            <p role="status" style={{ fontFamily: SERIF, fontSize: 'clamp(18px, 3vw, 24px)', color: '#1c1c1c', lineHeight: 1.8, margin: 0 }}>
              {t(`${productName}の再入荷通知を登録しました`, `You are registered for restock notifications for ${productName}`)}
            </p>
          )}
          {state === 'invalid' && (
            <p role="alert" style={{ fontFamily: SANS, fontSize: 14, color: '#c0392b', lineHeight: 2, margin: 0 }}>
              {t('リンクが無効です。確認メールをもう一度ご請求ください。', 'This link is invalid. Please request the confirmation email again.')}
            </p>
          )}
          {state === 'failed' && (
            <>
              <p role="alert" style={{ fontFamily: SANS, fontSize: 14, color: '#c0392b', lineHeight: 2, margin: '0 0 16px' }}>
                {t('通信に失敗しました。もう一度お試しください。', 'Communication failed. Please try again.')}
              </p>
              <button type="button" onClick={confirm} style={{ padding: '12px 32px', border: '1px solid #1c1c1c', background: 'transparent', color: '#1c1c1c', fontFamily: SANS, fontSize: 13, letterSpacing: '2px', cursor: 'pointer' }}>
                {t('もう一度試す', 'Try again')}
              </button>
            </>
          )}
          {/* ショップへ戻るリンク（確認が終わったあとに出す） */}
          {state !== 'loading' && state !== 'ready' && (
            <p style={{ margin: '32px 0 0' }}>
              <Link to="/official/shop" style={{ fontFamily: SANS, fontSize: 13, color: 'var(--c-muted)', textDecoration: 'none', letterSpacing: 1 }}>{t('← Shop 一覧に戻る', '← Back to Shop')}</Link>
            </p>
          )}
        </div>
      </div>
    </>
  )
}
