import { useEffect, useState } from 'react'
import { Link, useLocation, useParams } from 'react-router-dom'
import { api, type MemberPoints, type AdminMemberDetail as AdminMemberDetailData } from '../../../lib/api/api'
import { failMessage } from '../shared/errorMessage'
import { formatJstDate } from '../../../lib/localDate'
import { formatYen } from '../../../lib/format'
import { ORDER_ERROR_BOX_STYLE, StatusBadge } from '../orders/orderPresentation'

/** 受け取り方法の表示名 */
const DELIVERY_LABELS: Record<string, string> = { standard: '通常発送', combined: 'まとめて発送', event: 'イベント受け取り' }

/** 項目名と値の一覧（dl）の見た目 */
const dlStyle: React.CSSProperties = { display: 'grid', gridTemplateColumns: 'minmax(120px, auto) 1fr', gap: '8px 20px', margin: 0, fontSize: 13 }
/** 白い枠（会員情報・注文の入れ物） */
const panelStyle: React.CSSProperties = { background: '#fff', border: '1px solid #dddde8', padding: '20px 24px', margin: '0 0 24px' }
/** 枠の小見出し */
const sectionTitleStyle: React.CSSProperties = { fontSize: 15, fontWeight: 500, margin: '0 0 16px', color: 'var(--c-ink)' }

/**
 * 管理画面の会員詳細（/admin/members/:userId）。会員情報と、その会員の注文の一覧を出す。
 * 注文は既存の注文管理の詳細へリンクする（/admin/orders?order=<注文 ID>）
 * @returns 会員詳細の画面
 */
export default function AdminMemberDetail() {
  // URL の会員のユーザー ID
  const { userId = '' } = useParams()
  // 戻り先（会員一覧と、その検索条件）
  const location = useLocation()
  /** 画面の state（一覧から渡された戻り先と検索条件） */
  const navState = location.state as { from?: string; listState?: { q?: string; page?: number } } | null
  /** 一覧へ戻るリンクの行き先（管理画面の中のパスだけ受け付ける） */
  const backTo = navState?.from?.startsWith('/admin/') ? navState.from : '/admin/members'
  // 会員情報と注文（読み込み中・失敗は null）
  const [data, setData] = useState<AdminMemberDetailData | null>(null)
  // 読み込みの失敗の文言
  const [pageError, setPageError] = useState('')
  /** 表示対象に紐づくポイントの読み込み結果 */
  const [points, setPoints] = useState<{ userId: string; value: MemberPoints | null; error: boolean } | null>(null)

  // 会員が変わるたびに読み込む（古い応答は捨てる）
  useEffect(() => {
    let cancelled = false
    setData(null)
    setPoints(null)
    setPageError('')
    api.adminMembers.points(userId)
      .then((value) => { if (!cancelled) setPoints({ userId, value, error: false }) })
      .catch(() => { if (!cancelled) setPoints({ userId, value: null, error: true }) })
    api.adminMembers.get(userId)
      .then((r) => { if (!cancelled) setData(r) })
      .catch((e: unknown) => { if (!cancelled) setPageError(failMessage('会員の読み込みに失敗しました', e)) })
    return () => { cancelled = true }
  }, [userId])

  /** 会員情報 */
  const m = data?.member
  /** 住所を 1 行にまとめた文字列 */
  const address = m ? [m.postal_code ? `〒${m.postal_code}` : '', m.prefecture, m.city, m.address_line1, m.address_line2].filter(Boolean).join(' ') : ''

  /**
   * 日時を表示用にする（無ければ「—」）
   * @param iso - ISO 形式の日時
   * @returns 表示用の日付
   */
  const dateOf = (iso: string | null | undefined): string => (iso ? formatJstDate(iso, true) : '—')

  return (
    <div>
      {/* 一覧へ戻る（検索条件を引き継ぐ） */}
      <p style={{ margin: '0 0 12px', fontSize: 13 }}>
        <Link to={backTo} state={navState?.listState} style={{ color: 'var(--c-body)' }}>会員一覧へ戻る</Link>
      </p>
      <h2 style={{ fontFamily: "'Cormorant Garamond', 'Noto Serif JP', serif", fontSize: 28, fontWeight: 300, margin: '0 0 24px' }}>会員詳細</h2>

      {pageError && <p role="alert" style={ORDER_ERROR_BOX_STYLE}>{pageError}</p>}
      {!data && !pageError && <p style={{ color: 'var(--c-muted)' }}>読み込み中...</p>}

      {data && m && (
        <>
          {/* 退会済みの印 */}
          {m.withdrawn_at && (
            <p role="status" style={{ fontSize: 13, color: '#721c24', background: '#f8d7da', padding: '8px 14px', margin: '0 0 16px' }}>
              {dateOf(m.withdrawn_at)} に退会済み（会員情報は消去済み）
            </p>
          )}
          {/* 会員情報 */}
          <section style={panelStyle}>
            <h3 style={sectionTitleStyle}>会員情報</h3>
            <dl style={dlStyle}>
              <dt style={{ color: 'var(--c-muted)' }}>お名前</dt><dd style={{ margin: 0 }}>{m.name ?? '—'}</dd>
              <dt style={{ color: 'var(--c-muted)' }}>フリガナ</dt><dd style={{ margin: 0 }}>{m.name_kana ?? '—'}</dd>
              <dt style={{ color: 'var(--c-muted)' }}>メール</dt><dd style={{ margin: 0, wordBreak: 'break-all' }}>{m.email ?? '—'}</dd>
              <dt style={{ color: 'var(--c-muted)' }}>電話番号</dt><dd style={{ margin: 0 }}>{m.phone ?? '—'}</dd>
              <dt style={{ color: 'var(--c-muted)' }}>住所</dt><dd style={{ margin: 0 }}>{address || '—'}</dd>
              <dt style={{ color: 'var(--c-muted)' }}>登録日</dt><dd style={{ margin: 0 }}>{dateOf(m.created_at)}</dd>
              <dt style={{ color: 'var(--c-muted)' }}>メール確認</dt><dd style={{ margin: 0 }}>{dateOf(m.email_confirmed_at)}</dd>
              <dt style={{ color: 'var(--c-muted)' }}>最終ログイン</dt><dd style={{ margin: 0 }}>{dateOf(m.last_sign_in_at)}</dd>
              <dt style={{ color: 'var(--c-muted)' }}>更新日</dt><dd style={{ margin: 0 }}>{dateOf(m.updated_at)}</dd>
            </dl>
          </section>

          {/* 別 API の残高。失敗時に 0 と表示しない。 */}
          <section style={panelStyle}>
            <h3 style={sectionTitleStyle}>ポイント機能準備中</h3>
            {points?.userId !== userId ? <p role="status">読み込み中...</p>
              : points.error ? <p role="alert">ポイントを読み込めませんでした。</p>
                : points.value && <p>ポイントは現在準備中です。</p>}
          </section>

          {/* 注文の一覧（新しい順。押すと注文管理の詳細を開く） */}
          <section style={panelStyle}>
            <h3 style={sectionTitleStyle}>注文（{data.orders.length} 件）</h3>
            {data.orders.length === 0 ? (
              <p style={{ color: 'var(--c-muted)', fontSize: 13, margin: 0 }}>会員としての注文はありません。</p>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                  <thead>
                    <tr style={{ borderBottom: '2px solid #dddde8', textAlign: 'left' }}>
                      {['日時', '注文番号', '受け取り', '合計', '状態', ''].map((h, i) => (
                        <th key={i} style={{ padding: '8px 12px', fontWeight: 500, color: 'var(--c-body)', whiteSpace: 'nowrap' }}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.orders.map((o) => (
                      <tr key={o.id} style={{ borderBottom: '1px solid #f0f0f5' }}>
                        <td style={{ padding: '8px 12px', whiteSpace: 'nowrap', color: 'var(--c-muted)' }}>{dateOf(o.created_at)}</td>
                        <td style={{ padding: '8px 12px', whiteSpace: 'nowrap' }}>{o.order_no ?? ''}</td>
                        <td style={{ padding: '8px 12px' }}>
                          {DELIVERY_LABELS[o.delivery_method ?? 'standard'] ?? o.delivery_method}
                          {o.event_name ? `（${o.event_name}）` : ''}
                        </td>
                        <td style={{ padding: '8px 12px', whiteSpace: 'nowrap' }}>{formatYen(o.total)}</td>
                        <td style={{ padding: '8px 12px' }}><StatusBadge status={o.status} /></td>
                        <td style={{ padding: '8px 12px' }}>
                          {/* 注文管理の詳細へ（戻り先としてこの会員詳細を渡す） */}
                          <Link to={`/admin/orders?order=${encodeURIComponent(o.id)}`} state={{ from: location.pathname }}
                            style={{ padding: '5px 14px', border: '1px solid #dddde8', background: '#fff', fontSize: 12, color: 'var(--c-ink)', textDecoration: 'none', whiteSpace: 'nowrap' }}>
                            注文詳細
                          </Link>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  )
}
