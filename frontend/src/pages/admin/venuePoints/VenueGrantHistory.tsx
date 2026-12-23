import { useCallback, useEffect, useState } from 'react'
import { api, type VenueGrantListItem } from '../../../lib/api/api'
import { venueRevokeError } from '../../../lib/venuePoints/venuePoints'
import { failMessage } from '../shared/errorMessage'

/** 一覧の見出しなど小さな文字の色・サイズ */
const mutedStyle: React.CSSProperties = { fontSize: 12, color: 'var(--c-muted)' }
/** ボタン（スマホで押しやすい高さ） */
const buttonStyle: React.CSSProperties = { minHeight: 44, padding: '0 20px', border: '1px solid var(--c-border)', background: '#fff', fontSize: 14, cursor: 'pointer', fontFamily: 'inherit' }
/** エラーの枠 */
const errorStyle: React.CSSProperties = { fontSize: 13, color: '#721c24', background: '#f8d7da', padding: '8px 14px', margin: '0 0 12px' }
/** 使用を含む行の文字ラベル（「使用あり」。枠線つきの小さな文字。アイコンは使わない） */
const useLabelStyle: React.CSSProperties = { display: 'inline-block', fontSize: 12, border: '1px solid var(--c-blue)', color: 'var(--c-blue)', padding: '0 6px', marginRight: 8, lineHeight: 1.6 }

/** VenueGrantHistory が受け取る値 */
interface VenueGrantHistoryProps {
  /** この値が変わると一覧を 1 ページ目から読み直す（付与の成功のあとに増やす） */
  refreshKey: number
}

/**
 * 日時を日本時間の「12/23 14:05」の形にする
 * @param iso - ISO 形式の日時
 * @returns 表示用の文字列
 */
function formatTime(iso: string): string {
  return new Date(iso).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
}

/**
 * 会場での付与の一覧（新しい順・20 件ずつ）と、取り消し。
 * 1. 開いたとき・refreshKey が変わったときに 1 ページ目を読む。「もっと見る」で次のページを足す
 * 2. 取り消せる行（revocable）の「取り消す」を押すと理由の入力欄が開く（1〜200 文字・個人情報を書かない注意つき）
 * 3. 確認ダイアログのあと revoke を呼び、成功したら一覧を読み直す。24 時間を過ぎていたら手動調整を案内する
 * 使用を含む行（used_points > 0）は「使用あり」の文字ラベルと使用ポイントを出し、取り消すと使用分も会員に戻ることを確認ダイアログで知らせる
 * @param props.refreshKey - 読み直しの合図
 * @returns 付与の一覧
 */
export default function VenueGrantHistory({ refreshKey }: VenueGrantHistoryProps) {
  // 読み込んだ付与（新しい順）
  const [items, setItems] = useState<VenueGrantListItem[]>([])
  // 読み込んだ最後のページ番号
  const [page, setPage] = useState(0)
  // 次のページがあるか
  const [hasMore, setHasMore] = useState(false)
  // 読み込み中か
  const [loading, setLoading] = useState(true)
  // 読み込みの失敗の文言
  const [loadError, setLoadError] = useState('')
  // 取り消しの入力を開いている付与の ID（無ければ null）
  const [revokingId, setRevokingId] = useState<string | null>(null)
  // 取り消しの理由の入力
  const [reason, setReason] = useState('')
  // 取り消しの送信中か
  const [revokeBusy, setRevokeBusy] = useState(false)
  // 取り消しの結果（成功の文言・失敗の文言）
  const [notice, setNotice] = useState('')
  // 取り消しが失敗したときの文言
  const [revokeError, setRevokeError] = useState('')

  /**
   * 指定のページを読む。1 ページ目なら置き換え、2 ページ目以降なら足す
   * @param target - 読むページ番号
   * @returns 読み込みが終わる Promise
   */
  const loadPage = useCallback(async (target: number) => {
    setLoading(true)
    try {
      /** 読み込んだ 1 ページ分 */
      const r = await api.venuePoints.list(target)
      // 2 ページ目以降は、読み間違い（追加の付与でずれる）で同じ行が重ならないよう、id で重複を除いて足す
      setItems((prev) => {
        if (target === 1) return r.items
        /** すでに持っている行の ID */
        const seen = new Set(prev.map((x) => x.id))
        return [...prev, ...r.items.filter((x) => !seen.has(x.id))]
      })
      setPage(r.page)
      setHasMore(r.has_more)
      setLoadError('')
    } catch (e) {
      setLoadError(failMessage('付与の一覧の読み込みに失敗しました', e))
    } finally { setLoading(false) }
  }, [])

  // 1. 開いたとき・読み直しの合図が来たとき: 1 ページ目から読む（取り消しの入力は閉じる）
  useEffect(() => { setRevokingId(null); void loadPage(1) }, [refreshKey, loadPage])

  /**
   * 取り消しを実行する
   * 1. 理由を確かめる 2. 確認ダイアログ（使用を含む付与なら「使用 ◯◯ポイントも戻ります」を足す）
   * 3. revoke を呼び、取り消したポイントと戻した使用ポイント（points_refunded があるときだけ）を知らせて、一覧を読み直す
   * @param item - 取り消す付与
   * @returns 終わったら解決する Promise
   */
  const revoke = async (item: VenueGrantListItem) => {
    // 1. 理由
    /** 前後の空白を除いた理由 */
    const trimmed = reason.trim()
    if (trimmed.length < 1 || trimmed.length > 200) return
    // 2. 確認ダイアログ
    /** この付与で使われたポイント */
    const used = item.used_points ?? 0
    /** 確認ダイアログの文 */
    const lines = [`${item.display_name} さんの付与（${item.amount_yen.toLocaleString('ja-JP')} 円・${item.points.toLocaleString('ja-JP')} ポイント）を取り消します。`]
    if (used > 0) lines.push(`使用 ${used.toLocaleString('ja-JP')} ポイントも戻ります。`)
    lines.push(`理由: ${trimmed}`, 'よろしいですか？')
    if (!window.confirm(lines.join('\n'))) return
    // 3. 取り消し
    setRevokeBusy(true); setNotice(''); setRevokeError('')
    try {
      /** 取り消しの結果 */
      const r = await api.venuePoints.revoke(item.id, trimmed)
      /** 戻した使用ポイント（応答に無ければ 0 として出さない） */
      const refunded = r.points_refunded ?? 0
      /** 残高の表示（取得できないときは出さない） */
      const balanceText = r.balance != null ? `（残高 ${r.balance.toLocaleString('ja-JP')}）` : ''
      setNotice(r.result === 'duplicate'
        ? 'すでに取り消し済みでした。'
        : refunded > 0
          ? `${r.points_revoked.toLocaleString('ja-JP')} ポイントを取り消し、使用 ${refunded.toLocaleString('ja-JP')} ポイントを戻しました${balanceText}。`
          : `${r.points_revoked.toLocaleString('ja-JP')} ポイントを取り消しました${balanceText}。`)
      setRevokingId(null); setReason('')
      await loadPage(1)
    } catch (e) {
      setRevokeError(venueRevokeError(e))
    } finally { setRevokeBusy(false) }
  }

  return (
    <section aria-label="付与の一覧">
      <h3 style={{ fontSize: 16, fontWeight: 500, margin: '0 0 12px', color: 'var(--c-ink)' }}>会場での付与の一覧</h3>
      {loadError && <p role="alert" style={errorStyle}>{loadError}</p>}
      {notice && <p role="status" style={{ fontSize: 13, color: '#155724', background: '#d4edda', padding: '8px 14px', margin: '0 0 12px' }}>{notice}</p>}
      {!loading && !loadError && items.length === 0 && <p style={{ fontSize: 14, color: 'var(--c-muted)' }}>まだ付与はありません。</p>}
      <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
        {items.map((it) => (
          <li key={it.id} style={{ background: '#fff', border: '1px solid var(--c-border)', padding: '12px 14px', margin: '0 0 8px', opacity: it.revoked ? 0.7 : 1 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', fontSize: 14 }}>
              <span>
                {/* 使用を含む行の文字ラベル */}
                {(it.used_points ?? 0) > 0 && <span style={useLabelStyle}>使用あり</span>}
                {it.member_withdrawn ? '退会済みの会員' : it.display_name}
              </span>
              <span>
                {it.amount_yen.toLocaleString('ja-JP')} 円
                {(it.used_points ?? 0) > 0 ? `（使用 ${it.used_points.toLocaleString('ja-JP')} ポイント）` : ''}
                {' → '}{it.points.toLocaleString('ja-JP')} ポイント
              </span>
            </div>
            <div style={{ ...mutedStyle, marginTop: 4 }}>
              {formatTime(it.created_at)} ・ 操作: {it.by_me ? '自分' : '他の管理者'}
              {it.revoked && <strong style={{ color: '#721c24', marginLeft: 8 }}>取り消し済み</strong>}
            </div>
            {it.revoked && it.revoke_reason && <div style={{ ...mutedStyle, marginTop: 2 }}>取り消しの理由: {it.revoke_reason}</div>}
            {it.revocable && revokingId !== it.id && (
              <button type="button" style={{ ...buttonStyle, marginTop: 8 }} onClick={() => { setRevokingId(it.id); setReason(''); setRevokeError(''); setNotice('') }}>取り消す</button>
            )}
            {revokingId === it.id && (
              <div style={{ marginTop: 10 }}>
                <label style={{ fontSize: 13, display: 'block', marginBottom: 4 }} htmlFor={`revoke-reason-${it.id}`}>取り消しの理由（必須・200 文字まで）</label>
                <textarea id={`revoke-reason-${it.id}`} value={reason} maxLength={200} rows={2} onChange={(e) => setReason(e.target.value)}
                  style={{ width: '100%', boxSizing: 'border-box', fontSize: 16, padding: 8, border: '1px solid var(--c-border)', fontFamily: 'inherit' }} />
                <p style={{ ...mutedStyle, margin: '4px 0 8px' }}>理由に、お客様の名前・電話番号・メールアドレスなどの個人情報は書かないでください。</p>
                {revokeError && <p role="alert" style={errorStyle}>{revokeError}</p>}
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button type="button" style={buttonStyle} disabled={revokeBusy || reason.trim().length === 0} onClick={() => { void revoke(it) }}>取り消しを確定する</button>
                  <button type="button" style={buttonStyle} disabled={revokeBusy} onClick={() => { setRevokingId(null); setRevokeError('') }}>やめる</button>
                </div>
              </div>
            )}
          </li>
        ))}
      </ul>
      {loading && <p style={{ fontSize: 14, color: 'var(--c-muted)' }}>読み込み中...</p>}
      {hasMore && !loading && (
        <button type="button" style={buttonStyle} onClick={() => { void loadPage(page + 1) }}>もっと見る</button>
      )}
    </section>
  )
}
