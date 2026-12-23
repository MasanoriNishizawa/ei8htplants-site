import { useEffect, useRef, useState } from 'react'
import { Link, useLocation, useParams } from 'react-router-dom'
import { api, type AdminMemberPoints, type AdminPointHistoryItem, type AdminMemberDetail as AdminMemberDetailData } from '../../../lib/api/api'
import { pointsAdminErrorMessage } from '../shared/pointsErrors'
import { generateUuid } from '../../../lib/cart/checkout/checkoutId'
import { formatPoints, formatPointsDelta, pointKindLabel } from '../../../lib/points/pointsLabels'
import { failMessage } from '../shared/errorMessage'
import { formatJstDate } from '../../../lib/localDate'
import { formatYen } from '../../../lib/format'
import { StatusBadge } from '../orders/orderPresentation'
import { errorBoxStyle } from '../shared/adminStyles'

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
  const [points, setPoints] = useState<{ userId: string; value: AdminMemberPoints | null; error: boolean } | null>(null)
  /** ポイント履歴（新しい順に連結）。どの会員のものかを userId で持つ */
  const [history, setHistory] = useState<{ userId: string; items: AdminPointHistoryItem[]; page: number; hasMore: boolean } | null>(null)
  /** 履歴の読み込みの失敗の文言 */
  const [historyError, setHistoryError] = useState('')
  /** 手動調整の「増減の数」の入力中の文字列（減らすときはマイナス） */
  const [deltaInput, setDeltaInput] = useState('')
  /** 手動調整の理由の入力 */
  const [reasonInput, setReasonInput] = useState('')
  /** 手動調整の送信中か */
  const [adjusting, setAdjusting] = useState(false)
  /** 手動調整の結果の文言と失敗の文言 */
  const [adjustMessage, setAdjustMessage] = useState('')
  // 手動調整が失敗したときの文言
  const [adjustError, setAdjustError] = useState('')
  /**
   * 手動調整の操作 ID（画面が作る UUID）。二度押し・再送でも同じ値を送り、二重に反映されないようにする。
   * 入力（増減・理由）を変えたとき、成功したとき、会員が変わったときに作り直す（同じ ID で内容が違うとサーバーが 409 にするため）
   */
  const operationIdRef = useRef(generateUuid())

  // 会員が変わるたびに読み込む（古い応答は捨てる）
  useEffect(() => {
    let cancelled = false
    setData(null)
    setPoints(null)
    setHistory(null)
    setHistoryError('')
    setAdjustMessage('')
    setAdjustError('')
    setDeltaInput('')
    setReasonInput('')
    operationIdRef.current = generateUuid()
    setPageError('')
    api.adminMembers.pointHistory(userId, 1)
      .then((r) => { if (!cancelled) setHistory({ userId, items: r.items, page: r.page, hasMore: r.has_more }) })
      .catch((e: unknown) => { if (!cancelled) setHistoryError(pointsAdminErrorMessage('ポイント履歴の読み込みに失敗しました', e)) })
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
   * 履歴の次のページを読んで末尾に足す
   * @returns 読み込みが終わる Promise
   */
  const loadMoreHistory = async () => {
    if (!history) return
    try {
      const r = await api.adminMembers.pointHistory(userId, history.page + 1)
      setHistory((cur) => (cur && cur.userId === userId ? { userId, items: [...cur.items, ...r.items], page: r.page, hasMore: r.has_more } : cur))
    } catch (e) {
      setHistoryError(pointsAdminErrorMessage('ポイント履歴の読み込みに失敗しました', e))
    }
  }

  /** 入力した増減の数（0 以外の整数で絶対値 100,000 まで。そうでなければ null） */
  const deltaValue: number | null = /^-?\d{1,6}$/.test(deltaInput) && Number(deltaInput) !== 0 && Math.abs(Number(deltaInput)) <= 100000 ? Number(deltaInput) : null
  /** 理由（前後の空白を除いた文字数が 1〜200 のとき有効） */
  const reasonTrimmed = reasonInput.trim()
  const reasonValid = reasonTrimmed.length >= 1 && reasonTrimmed.length <= 200

  /**
   * ポイントを手動で調整する。確認ダイアログのあと、画面が作った operation_id つきで送る（二度押しでも同じ値）
   * 1. 入力が正しいか確かめ、確認ダイアログを出す
   * 2. POST する（結果が不明で押し直しても、同じ operation_id なので二重に反映されない）
   * 3. 成功したら入力を空にして操作 ID を作り直し、残高と履歴を読み直す
   * @returns 送信が終わる Promise
   */
  const submitAdjust = async () => {
    // 1. 確認
    if (deltaValue === null || !reasonValid || adjusting) return
    if (!window.confirm(`この会員のポイントを ${formatPointsDelta(deltaValue)} 調整します。\n理由: ${reasonTrimmed}\nよろしいですか？`)) return
    setAdjusting(true); setAdjustMessage(''); setAdjustError('')
    try {
      // 2. 送信
      /** 調整の結果 */
      const r = await api.adminMembers.adjustPoints(userId, { delta: deltaValue, reason: reasonTrimmed, operation_id: operationIdRef.current })
      // 3. 成功
      setAdjustMessage(`${r.result === 'duplicate' ? '同じ操作はすでに反映済みです' : 'ポイントを調整しました'}（残高: ${formatPoints(r.balance)}）`)
      setDeltaInput(''); setReasonInput('')
      operationIdRef.current = generateUuid()
      const [p, h] = await Promise.all([api.adminMembers.points(userId), api.adminMembers.pointHistory(userId, 1)])
      setPoints({ userId, value: p, error: false })
      setHistory({ userId, items: h.items, page: h.page, hasMore: h.has_more })
    } catch (e) {
      setAdjustError(pointsAdminErrorMessage('ポイントの調整に失敗しました', e))
    } finally { setAdjusting(false) }
  }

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

      {pageError && <p role="alert" style={errorBoxStyle}>{pageError}</p>}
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

          {/* ポイント（別 API の残高・最終購入日・履歴・手動調整）。失敗時に 0 と表示しない */}
          <section style={panelStyle}>
            <h3 style={sectionTitleStyle}>ポイント</h3>
            {points?.userId !== userId ? <p role="status">読み込み中...</p>
              : points.error ? <p role="alert">ポイントを読み込めませんでした。</p>
                : points.value && (
                  <dl style={dlStyle}>
                    <dt style={{ color: 'var(--c-muted)' }}>残高</dt><dd style={{ margin: 0 }}>{formatPoints(points.value.balance)}</dd>
                    <dt style={{ color: 'var(--c-muted)' }}>有効期限</dt>
                    <dd style={{ margin: 0 }}>{dateOf(points.value.expires_at)}{points.value.expired ? '（期限切れ。残高は 0 として扱います）' : ''}</dd>
                    <dt style={{ color: 'var(--c-muted)' }}>最終購入日</dt><dd style={{ margin: 0 }}>{dateOf(points.value.last_purchase_at)}</dd>
                  </dl>
                )}

            {/* 手動調整（退会済みの会員には出さない） */}
            {!m.withdrawn_at && (
              <form onSubmit={(e) => { e.preventDefault(); void submitAdjust() }} style={{ marginTop: 20, paddingTop: 16, borderTop: '1px solid #f0f0f5' }}>
                <p style={{ fontSize: 13, fontWeight: 500, margin: '0 0 8px' }}>ポイントの手動調整</p>
                <p style={{ fontSize: 12, color: '#c0392b', margin: '0 0 12px', lineHeight: 1.7 }}>
                  理由に個人情報（氏名・メール・電話番号・住所など）を書かないでください。理由は操作した管理者とともに履歴に残ります。
                </p>
                <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-end' }}>
                  <label style={{ fontSize: 12 }}>増減の数（減らすときはマイナス。1〜100,000）<br />
                    <input type="text" inputMode="numeric" value={deltaInput} disabled={adjusting} aria-invalid={deltaInput !== '' && deltaValue === null}
                      onChange={(e) => { setDeltaInput(e.target.value.trim()); operationIdRef.current = generateUuid() }}
                      style={{ width: 140, padding: '6px 10px', border: '1px solid #dddde8', fontSize: 13 }} />
                  </label>
                  <label style={{ fontSize: 12, flex: '1 1 240px' }}>理由（必須・200 文字まで）<br />
                    <input type="text" value={reasonInput} maxLength={200} disabled={adjusting}
                      onChange={(e) => { setReasonInput(e.target.value); operationIdRef.current = generateUuid() }}
                      style={{ width: '100%', boxSizing: 'border-box', padding: '6px 10px', border: '1px solid #dddde8', fontSize: 13 }} />
                  </label>
                  <button type="submit" disabled={adjusting || deltaValue === null || !reasonValid}
                    style={{ padding: '7px 20px', border: '1px solid #dddde8', background: '#fff', fontSize: 13, cursor: 'pointer', fontFamily: 'inherit' }}>
                    {adjusting ? '送信中...' : '調整する'}
                  </button>
                </div>
                {adjustError && <p role="alert" style={{ ...errorBoxStyle, marginTop: 12 }}>{adjustError}</p>}
                {adjustMessage && <p role="status" style={{ fontSize: 13, color: '#155724', margin: '12px 0 0' }}>{adjustMessage}</p>}
              </form>
            )}

            {/* 履歴（理由・操作した管理者の ID つき。20 件ずつ） */}
            <div style={{ marginTop: 20 }}>
              <p style={{ fontSize: 13, fontWeight: 500, margin: '0 0 8px' }}>ポイント履歴</p>
              {historyError && <p role="alert" style={errorBoxStyle}>{historyError}</p>}
              {!history && !historyError && <p style={{ color: 'var(--c-muted)', fontSize: 13 }}>読み込み中...</p>}
              {history && history.items.length === 0 && <p style={{ color: 'var(--c-muted)', fontSize: 13, margin: 0 }}>履歴はありません。</p>}
              {history && history.items.length > 0 && (
                <div style={{ overflowX: 'auto' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                    <thead>
                      <tr style={{ borderBottom: '2px solid #dddde8', textAlign: 'left' }}>
                        {['日時', '種類', '増減', '残高', '理由', '操作した管理者 ID'].map((h) => <th key={h} style={{ padding: '8px 12px', fontWeight: 500, whiteSpace: 'nowrap' }}>{h}</th>)}
                      </tr>
                    </thead>
                    <tbody>
                      {history.items.map((it) => (
                        <tr key={it.id} style={{ borderBottom: '1px solid #f0f0f5' }}>
                          <td style={{ padding: '8px 12px', whiteSpace: 'nowrap' }}>{dateOf(it.created_at)}</td>
                          <td style={{ padding: '8px 12px', whiteSpace: 'nowrap' }}>{pointKindLabel(it.kind, (ja) => ja)}</td>
                          <td style={{ padding: '8px 12px', whiteSpace: 'nowrap' }}>{formatPointsDelta(it.delta)}</td>
                          <td style={{ padding: '8px 12px', whiteSpace: 'nowrap' }}>{formatPoints(it.balance_after)}</td>
                          <td style={{ padding: '8px 12px' }}>{it.reason ?? '—'}</td>
                          <td style={{ padding: '8px 12px', wordBreak: 'break-all' }}>{it.actor_id ?? '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {history?.hasMore && (
                <p style={{ margin: '12px 0 0' }}>
                  <button type="button" onClick={() => { void loadMoreHistory() }} style={{ padding: '6px 18px', border: '1px solid #dddde8', background: '#fff', fontSize: 12, cursor: 'pointer', fontFamily: 'inherit' }}>もっと見る</button>
                </p>
              )}
            </div>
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
