// 会員の画面（/member/...）で共通に使う見た目の部品。
// 公開サイトのお問い合わせ画面（pages/Contact.tsx）と同じ書体・余白・色に合わせる。アイコン・飾りの SVG は使わない
import type { ReactNode } from 'react'
import PageMeta from '../PageMeta'
import './member.css'

/** MemberPage の引数 */
interface MemberPageProps {
  /** ページの見出し（タブのタイトルにも使う） */
  title: string
  /** 見出しの下の説明（任意） */
  lead?: ReactNode
  /** 見出しの下に明朝体で出す挨拶（任意。お名前 様 など。空なら出さない） */
  greeting?: string
  /** 中身 */
  children: ReactNode
}

/**
 * 会員の画面の外枠（見出し・説明・中身）。検索エンジンに登録しないよう noindex を付ける
 * @param props - 見出し・説明・挨拶・中身
 * @returns 画面の外枠
 */
export function MemberPage({ title, lead, greeting, children }: MemberPageProps) {
  return (
    <>
      <PageMeta title={title} description={title} />
      <meta name="robots" content="noindex" />
      {/* 中央寄せの列（余白・フェードインは member.css の .member-page） */}
      <div className="member-page">
        {/* 見出しの塊: 見出し・挨拶・説明（下に罫線） */}
        <div className="member-head">
          <h1 className="member-title">{title}</h1>
          {greeting && <p className="member-greeting">{greeting}</p>}
          {lead && <p className="member-lead">{lead}</p>}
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
    ? { background: '#fbf1ef', border: '1px solid #ecc5bf', color: '#a8332a' }
    : kind === 'info'
      ? { background: '#eef2ea', border: '1px solid #c5d2bd', color: 'var(--c-green)' }
      : { background: 'transparent', border: '1px solid var(--c-border)', color: 'var(--c-body)' }
  return (
    <div role={kind === 'error' ? 'alert' : 'status'} style={{ ...colors, padding: '14px 18px', borderRadius: 0, fontSize: 14, lineHeight: 1.8, marginBottom: 20 }}>
      {children}
    </div>
  )
}
