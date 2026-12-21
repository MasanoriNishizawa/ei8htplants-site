// 会員の画面（/member/...）で共通に使う見た目の部品。
// 公開サイトのお問い合わせ画面（pages/Contact.tsx）と同じ書体・余白・色に合わせる。アイコン・飾りの SVG は使わない
import type { ReactNode } from 'react'
import PageMeta from '../PageMeta'

/** MemberPage の引数 */
interface MemberPageProps {
  /** ページの見出し（タブのタイトルにも使う） */
  title: string
  /** 見出しの下の説明（任意） */
  lead?: ReactNode
  /** 中身 */
  children: ReactNode
}

/**
 * 会員の画面の外枠（見出し・説明・中身）。検索エンジンに登録しないよう noindex を付ける
 * @param props - 見出し・説明・中身
 * @returns 画面の外枠
 */
export function MemberPage({ title, lead, children }: MemberPageProps) {
  return (
    <>
      <PageMeta title={title} description={title} />
      <meta name="robots" content="noindex" />
      {/* 中央寄せの 640px の列（お問い合わせ画面と同じ幅と余白） */}
      <div style={{ width: '100%', maxWidth: 640, margin: '0 auto', padding: '48px 20px 80px', boxSizing: 'border-box' }}>
        {/* 見出しと説明。下に細い線を引いて中身と分ける */}
        <div style={{ textAlign: 'center', marginBottom: 32, paddingBottom: 24, borderBottom: '1px solid var(--c-border)' }}>
          <h1 style={{ fontSize: 'clamp(24px, 4.5vw, 34px)', fontWeight: 400, letterSpacing: '0.06em', margin: lead ? '0 0 12px' : 0, color: 'var(--c-ink)' }}>{title}</h1>
          {lead && <p style={{ fontSize: 15, color: 'var(--c-muted)', lineHeight: 1.8, margin: 0 }}>{lead}</p>}
        </div>
        {children}
      </div>
    </>
  )
}

/** MemberMessage の引数 */
interface MemberMessageProps {
  /** 種類（error: 赤の注意 / info: 緑のお知らせ / note: 灰色の案内） */
  kind: 'error' | 'info' | 'note'
  /** 中身 */
  children: ReactNode
}

/**
 * 会員の画面のお知らせ・エラーの枠
 * @param props - 種類と中身
 * @returns お知らせの枠（エラーは role="alert"、それ以外は role="status"）
 */
export function MemberMessage({ kind, children }: MemberMessageProps) {
  /** 種類ごとの色（赤: エラー / 緑: 完了などのお知らせ / 灰: 案内） */
  const colors = kind === 'error'
    ? { background: '#fdf0ee', border: '1px solid #f5c6c0', color: '#c0392b' }
    : kind === 'info'
      ? { background: '#e8f5e9', border: '1px solid #a5d6a7', color: '#2e7d32' }
      : { background: '#fff', border: '1px solid var(--c-border)', color: 'var(--c-body)' }
  return (
    <div role={kind === 'error' ? 'alert' : 'status'} style={{ ...colors, padding: '14px 18px', borderRadius: 4, fontSize: 14, lineHeight: 1.8, marginBottom: 20 }}>
      {children}
    </div>
  )
}
