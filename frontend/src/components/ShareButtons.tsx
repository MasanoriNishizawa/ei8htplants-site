import { useEffect, useState } from 'react'
import { SANS } from '../pages/home/homeTypography'
import { useT } from '../lib/lang/lang'

/** ShareButtons に渡す値 */
interface Props {
  /** シェアするページの URL */
  url: string
  /** シェアの本文に入れる文字（記事のタイトルなど） */
  text: string
}

/**
 * X・Threads・共有シートの各ボタンに適用する共通スタイル。
 * 枠線だけの小さなボタンとして表示し、マウスを乗せると文字色と枠線色を濃くする。
 */
const btnStyle: React.CSSProperties = {
  display: 'inline-flex', alignItems: 'center', gap: 8,
  fontFamily: SANS, fontSize: 12, letterSpacing: '0.02em',
  textDecoration: 'none', color: 'var(--c-muted)',
  border: '1px solid var(--c-border)', padding: '8px 16px',
  background: 'none', cursor: 'pointer', whiteSpace: 'nowrap',
  transition: 'color 0.15s, border-color 0.15s',
}

/**
 * X・Threads・Web Share API へのシェアボタンをまとめたコンポーネント
 * @param url - シェアする URL
 * @param text - シェアするテキスト（タイトルなど）
 * @returns シェアボタンの並び
 */
export default function ShareButtons({ url, text }: Props) {
  // 表示言語に応じて文言を切り替える関数
  const t = useT()
  // 端末の共有シート（Web Share API）を使えるか。使えるときだけ「Share」ボタンを出す
  const [canShare, setCanShare] = useState(false)

  // Web Share API が利用可能かをクライアントサイドで確認（SSR 対策で useEffect 内で判定）
  useEffect(() => {
    // 1. navigator が存在するブラウザー環境かを確認する
    // 2. 共有 API の有無を state に保存し、対応環境だけ共有ボタンを表示する
    setCanShare(typeof navigator !== 'undefined' && typeof navigator.share === 'function')
  }, [])

  /** URL のクエリに入れられるよう文字列をエンコードする。
   * @param s - エンコードする文字列
   * @returns URL クエリに使えるパーセントエンコード済み文字列
   */
  const enc = (s: string) => encodeURIComponent(s)
  // X の投稿画面を開く URL（本文と URL を入れておく）
  const xUrl = `https://x.com/intent/tweet?text=${enc(text)}&url=${enc(url)}`
  // Threads の投稿画面を開く URL（本文の後に改行して URL を入れる）
  const threadsUrl = `https://www.threads.net/intent/post?text=${enc(text + '\n' + url)}`

  /** 端末の共有シートを開く。利用者が閉じた（キャンセルした）ときの例外は無視する。
     * @returns 共有シートの処理が完了する Promise
   */
  const handleWebShare = async () => {
    try { await navigator.share({ title: text, url }) } catch { /* 共有シートを閉じただけなので何もしない */ }
  }

  return (
    <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
      {/* シェア操作のボタンを横並びにし、狭い幅では折り返すコンテナ */}
      {/* X に投稿（新しいタブで開く） */}
      <a
        href={xUrl} target="_blank" rel="noopener noreferrer"
        style={btnStyle}
        onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.color = 'var(--c-ink)'; (e.currentTarget as HTMLElement).style.borderColor = 'var(--c-ink)' }}
        onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.color = 'var(--c-muted)'; (e.currentTarget as HTMLElement).style.borderColor = 'var(--c-border)' }}
      >
        {t('X で共有', 'Post on X')}
      </a>
      {/* Threads に投稿（新しいタブで開く） */}
      <a
        href={threadsUrl} target="_blank" rel="noopener noreferrer"
        style={btnStyle}
        onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.color = 'var(--c-ink)'; (e.currentTarget as HTMLElement).style.borderColor = 'var(--c-ink)' }}
        onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.color = 'var(--c-muted)'; (e.currentTarget as HTMLElement).style.borderColor = 'var(--c-border)' }}
      >
        {t('Threads で共有', 'Share on Threads')}
      </a>
      {/* 端末の共有シート（スマートフォンなど対応している環境だけ） */}
      {canShare && (
        <button
          onClick={handleWebShare}
          style={btnStyle}
          onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.color = 'var(--c-ink)'; (e.currentTarget as HTMLElement).style.borderColor = 'var(--c-ink)' }}
          onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.color = 'var(--c-muted)'; (e.currentTarget as HTMLElement).style.borderColor = 'var(--c-border)' }}
        >
          {t('共有', 'Share')}
        </button>
      )}
    </div>
  )
}
