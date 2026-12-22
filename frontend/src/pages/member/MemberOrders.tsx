import { useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useT } from '../../lib/lang/lang'
import { MEMBER_PATHS } from '../../lib/member/memberConfig'
import { memberErrorMessage } from '../../lib/member/memberErrors'
import { memberOrderStatusLabel } from '../../lib/member/orderLabels'
import { api, type MemberOrderList } from '../../lib/api/api'
import { formatYen } from '../../lib/format'
import { formatPointsDelta } from '../../lib/points/pointsLabels'
import { formatJstDate } from '../../lib/localDate'
import { MemberMessage, MemberPage } from '../../components/member/MemberUi'
import { memberPanelStyle, memberSecondaryButtonStyle, memberTextLinkStyle } from '../../components/member/memberStyles'

/**
 * URL のクエリから 1 以上のページ番号を読む
 * @param raw - ?page= の値
 * @returns ページ番号（読めなければ 1）
 */
function pageOf(raw: string | null): number {
  /** 数にした値 */
  const n = Number(raw)
  return Number.isInteger(n) && n >= 1 ? n : 1
}

/**
 * 購入履歴の一覧（/member/orders?page=）。新しい順に 20 件ずつ出す。
 * ログイン中の会員として注文したものだけが出る（ゲストで注文したものは出ない）
 * @returns 購入履歴の一覧
 */
export default function MemberOrders() {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // ページ番号（URL の ?page=）
  const [searchParams, setSearchParams] = useSearchParams()
  /** 表示するページ番号 */
  const page = pageOf(searchParams.get('page'))
  // 読み込んだ一覧（読み込み中・失敗は null）
  const [data, setData] = useState<MemberOrderList | null>(null)
  // 読み込みの失敗の文言
  const [errorMsg, setErrorMsg] = useState('')

  // ページが変わるたびに読み込む（画面を離れたあと・ページを変えたあとの古い応答は捨てる）
  useEffect(() => {
    let cancelled = false
    setData(null)
    setErrorMsg('')
    api.members.orders(page)
      .then((r) => { if (!cancelled) setData(r) })
      .catch((err: unknown) => { if (!cancelled) setErrorMsg(memberErrorMessage(err, t)) })
    return () => { cancelled = true }
    // 言語の切り替えでは読み込み直さない
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page])

  /** 全ページ数（読み込み前は 1） */
  const pageCount = data ? Math.max(1, Math.ceil(data.total / data.page_size)) : 1

  return (
    <MemberPage title={t('購入履歴', 'Order history')}>
      {errorMsg && <MemberMessage kind="error">{errorMsg}</MemberMessage>}
      {!data && !errorMsg && <p role="status" style={{ textAlign: 'center', color: 'var(--c-muted)' }}>{t('読み込み中...', 'Loading...')}</p>}
      {data && data.items.length === 0 && (
        // 注文が無いときの案内
        <MemberMessage kind="note">{t('まだ購入履歴はありません。ログインしてご購入いただいた注文がここに表示されます。', 'No orders yet. Orders you place while logged in will appear here.')}</MemberMessage>
      )}
      {data && data.items.length > 0 && (
        // 注文の一覧（1 件ごとに日時・注文番号・状態・合計・商品名。押すと詳細へ）
        <ul style={{ ...memberPanelStyle, listStyle: 'none', paddingTop: 8, paddingBottom: 8 }}>
          {data.items.map((o) => (
            <li key={o.id} style={{ borderBottom: '1px solid #f0f0f0' }}>
              <Link to={`${MEMBER_PATHS.orders}/${encodeURIComponent(o.id)}`} state={{ from: `${MEMBER_PATHS.orders}?page=${page}` }}
                style={{ display: 'block', padding: '16px 4px', color: 'var(--c-ink)', textDecoration: 'none' }}>
                {/* 1 行目: 日時と状態 */}
                <span style={{ display: 'flex', justifyContent: 'space-between', gap: 12, fontSize: 13, color: 'var(--c-muted)' }}>
                  <span>{formatJstDate(o.created_at, true)}</span>
                  <span>{memberOrderStatusLabel(o.status, t)}</span>
                </span>
                {/* 2 行目: 注文番号と合計 */}
                <span style={{ display: 'flex', justifyContent: 'space-between', gap: 12, fontSize: 15, margin: '4px 0' }}>
                  <span>{t('注文番号', 'Order')} {o.order_no}</span>
                  <span>{formatYen(o.total)}</span>
                </span>
                {/* ポイント行: 使ったポイントと付与されたポイント（0・null のときは出さない） */}
                {((o.points_used ?? 0) > 0 || (o.points_awarded ?? 0) > 0) && (
                  <span style={{ display: 'flex', gap: 16, fontSize: 13, color: 'var(--c-body)', marginBottom: 4 }}>
                    {(o.points_used ?? 0) > 0 && <span>{t('ポイント利用', 'Points used')} {formatPointsDelta(-(o.points_used ?? 0))}</span>}
                    {(o.points_awarded ?? 0) > 0 && <span>{t('付与', 'Earned')} {formatPointsDelta(o.points_awarded ?? 0)}</span>}
                  </span>
                )}
                {/* 3 行目: 商品名（3 件まで） */}
                <span style={{ display: 'block', fontSize: 13, color: 'var(--c-body)', lineHeight: 1.6 }}>
                  {o.items.slice(0, 3).map((i) => i.product_name).join(' / ')}{o.items.length > 3 ? t(` ほか${o.items.length - 3}点`, ` and ${o.items.length - 3} more`) : ''}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      {/* ページ送り（2 ページ以上あるときだけ） */}
      {data && pageCount > 1 && (
        <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', gap: 16, marginBottom: 24 }}>
          <button type="button" style={memberSecondaryButtonStyle} disabled={page <= 1} onClick={() => setSearchParams({ page: String(page - 1) })}>{t('前へ', 'Previous')}</button>
          <span style={{ fontSize: 14, color: 'var(--c-muted)' }}>{page} / {pageCount}</span>
          <button type="button" style={memberSecondaryButtonStyle} disabled={page >= pageCount} onClick={() => setSearchParams({ page: String(page + 1) })}>{t('次へ', 'Next')}</button>
        </div>
      )}
      {/* マイページへ戻るリンク */}
      <p style={{ textAlign: 'center' }}>
        <Link to={MEMBER_PATHS.home} style={memberTextLinkStyle}>{t('マイページへ戻る', 'Back to my account')}</Link>
      </p>
    </MemberPage>
  )
}
