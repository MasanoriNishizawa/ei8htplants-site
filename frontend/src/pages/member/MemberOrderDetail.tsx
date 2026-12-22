import { useEffect, useState } from 'react'
import { Link, useLocation, useParams } from 'react-router-dom'
import { useT } from '../../lib/lang/lang'
import { MEMBER_PATHS, safeMemberReturnPath } from '../../lib/member/memberConfig'
import { memberErrorMessage } from '../../lib/member/memberErrors'
import { memberDeliveryLabel, memberOrderStatusLabel } from '../../lib/member/orderLabels'
import { api, type MemberOrderDetail as MemberOrderDetailData } from '../../lib/api/api'
import { formatYen } from '../../lib/format'
import { formatPointsDelta } from '../../lib/points/pointsLabels'
import { formatJstDate } from '../../lib/localDate'
import { MemberMessage, MemberPage } from '../../components/member/MemberUi'
import { memberPanelStyle, memberSectionTitleStyle, memberTextLinkStyle } from '../../components/member/memberStyles'

/** 項目名と値の一覧（dl）の見た目 */
const dlStyle: React.CSSProperties = { margin: 0, fontSize: 15, lineHeight: 1.8, display: 'grid', gridTemplateColumns: 'minmax(110px, auto) 1fr', gap: '6px 16px' }

/**
 * 購入履歴の詳細（/member/orders/:orderId）。本人の注文だけが表示される（他人の注文・無い注文は「見つかりません」）
 * @returns 注文の詳細
 */
export default function MemberOrderDetail() {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // URL の注文 ID
  const { orderId = '' } = useParams()
  // 戻り先（一覧のページ番号つき）
  const location = useLocation()
  /** 一覧へ戻るリンクの行き先 */
  const backTo = safeMemberReturnPath((location.state as { from?: string } | null)?.from) ?? MEMBER_PATHS.orders
  // 注文の詳細（読み込み中・失敗は null）
  const [order, setOrder] = useState<MemberOrderDetailData | null>(null)
  // 読み込みの失敗の文言
  const [errorMsg, setErrorMsg] = useState('')

  // 注文 ID が変わるたびに読み込む（古い応答は捨てる）
  useEffect(() => {
    let cancelled = false
    setOrder(null)
    setErrorMsg('')
    api.members.order(orderId)
      .then((r) => { if (!cancelled) setOrder(r) })
      .catch((err: unknown) => { if (!cancelled) setErrorMsg(memberErrorMessage(err, t)) })
    return () => { cancelled = true }
    // 言語の切り替えでは読み込み直さない
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderId])

  /** お届け先を 1 行にまとめた文字列 */
  const address = order
    ? [order.postal_code ? `〒${order.postal_code}` : '', order.prefecture, order.city, order.address_line1, order.address_line2].filter(Boolean).join(' ')
    : ''

  return (
    <MemberPage title={t('ご注文の詳細', 'Order details')}>
      {errorMsg && <MemberMessage kind="error">{errorMsg}</MemberMessage>}
      {!order && !errorMsg && <p role="status" style={{ textAlign: 'center', color: 'var(--c-muted)' }}>{t('読み込み中...', 'Loading...')}</p>}
      {order && (
        <>
          {/* 注文の概要 */}
          <section style={memberPanelStyle}>
            <h2 style={memberSectionTitleStyle}>{t('ご注文', 'Order')}</h2>
            <dl style={dlStyle}>
              <dt style={{ color: 'var(--c-muted)' }}>{t('注文番号', 'Order number')}</dt>
              <dd style={{ margin: 0 }}>{order.order_no}</dd>
              <dt style={{ color: 'var(--c-muted)' }}>{t('注文日', 'Date')}</dt>
              <dd style={{ margin: 0 }}>{formatJstDate(order.created_at, true)}</dd>
              <dt style={{ color: 'var(--c-muted)' }}>{t('状態', 'Status')}</dt>
              <dd style={{ margin: 0 }}>{memberOrderStatusLabel(order.status, t)}</dd>
              <dt style={{ color: 'var(--c-muted)' }}>{t('受け取り方法', 'Delivery')}</dt>
              <dd style={{ margin: 0 }}>
                {memberDeliveryLabel(order.delivery_method, t)}
                {order.event_name ? `（${order.event_name}）` : ''}
              </dd>
              {/* イベント受け取りの引換番号 */}
              {order.pickup_code && <>
                <dt style={{ color: 'var(--c-muted)' }}>{t('引換番号', 'Pickup code')}</dt>
                <dd style={{ margin: 0 }}>{order.pickup_code}</dd>
              </>}
              {/* 発送後の配送会社・お問い合わせ番号 */}
              {order.carrier && <>
                <dt style={{ color: 'var(--c-muted)' }}>{t('配送会社', 'Carrier')}</dt>
                <dd style={{ margin: 0 }}>{order.carrier}</dd>
              </>}
              {order.tracking_number && <>
                <dt style={{ color: 'var(--c-muted)' }}>{t('お問い合わせ番号', 'Tracking number')}</dt>
                <dd style={{ margin: 0 }}>
                  {order.tracking_url
                    ? <a href={order.tracking_url} target="_blank" rel="noopener noreferrer" style={memberTextLinkStyle}>{order.tracking_number}</a>
                    : order.tracking_number}
                </dd>
              </>}
            </dl>
          </section>

          {/* 明細と金額 */}
          <section style={memberPanelStyle}>
            <h2 style={memberSectionTitleStyle}>{t('ご注文の商品', 'Items')}</h2>
            <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
              {order.items.map((i, idx) => (
                <li key={idx} style={{ display: 'flex', justifyContent: 'space-between', gap: 12, padding: '8px 0', borderBottom: '1px solid #f0f0f0', fontSize: 15 }}>
                  <span>{i.product_name} × {i.quantity}</span>
                  <span style={{ whiteSpace: 'nowrap' }}>{formatYen(i.price * i.quantity)}</span>
                </li>
              ))}
            </ul>
            {/* 小計・送料・合計 */}
            <dl style={{ ...dlStyle, marginTop: 12 }}>
              <dt style={{ color: 'var(--c-muted)' }}>{t('小計', 'Subtotal')}</dt>
              <dd style={{ margin: 0, textAlign: 'right' }}>{formatYen(order.subtotal)}</dd>
              <dt style={{ color: 'var(--c-muted)' }}>{t('送料', 'Shipping')}</dt>
              <dd style={{ margin: 0, textAlign: 'right' }}>{formatYen(order.shipping_fee)}</dd>
              {/* まとめて発送の着払いの送料（発送後に分かる） */}
              {order.cod_shipping_fee !== null && <>
                <dt style={{ color: 'var(--c-muted)' }}>{t('着払いの送料', 'Cash-on-delivery shipping')}</dt>
                <dd style={{ margin: 0, textAlign: 'right' }}>{formatYen(order.cod_shipping_fee)}</dd>
              </>}
              {/* ポイントの利用・付与（0・null のときは出さない） */}
              {(order.points_used ?? 0) > 0 && <>
                <dt style={{ color: 'var(--c-muted)' }}>{t('ポイント利用', 'Points used')}</dt>
                <dd style={{ margin: 0, textAlign: 'right' }}>{formatPointsDelta(-(order.points_used ?? 0))}</dd>
              </>}
              <dt style={{ color: 'var(--c-ink)' }}>{t('合計', 'Total')}</dt>
              <dd style={{ margin: 0, textAlign: 'right', color: 'var(--c-ink)' }}>{formatYen(order.total)}</dd>
              {(order.points_awarded ?? 0) > 0 && <>
                <dt style={{ color: 'var(--c-muted)' }}>{t('付与', 'Earned')}</dt>
                <dd style={{ margin: 0, textAlign: 'right' }}>{formatPointsDelta(order.points_awarded ?? 0)}</dd>
              </>}
            </dl>
          </section>

          {/* お客様情報・お届け先（注文のときの内容） */}
          <section style={memberPanelStyle}>
            <h2 style={memberSectionTitleStyle}>{t('お客様情報・お届け先', 'Your details and address')}</h2>
            <dl style={dlStyle}>
              <dt style={{ color: 'var(--c-muted)' }}>{t('お名前', 'Name')}</dt>
              <dd style={{ margin: 0 }}>{order.customer_name ?? ''}</dd>
              <dt style={{ color: 'var(--c-muted)' }}>{t('メール', 'Email')}</dt>
              <dd style={{ margin: 0, wordBreak: 'break-all' }}>{order.customer_email ?? ''}</dd>
              {order.customer_phone && <>
                <dt style={{ color: 'var(--c-muted)' }}>{t('電話番号', 'Phone')}</dt>
                <dd style={{ margin: 0 }}>{order.customer_phone}</dd>
              </>}
              {address && <>
                <dt style={{ color: 'var(--c-muted)' }}>{t('お届け先', 'Address')}</dt>
                <dd style={{ margin: 0 }}>{address}</dd>
              </>}
              {order.note && <>
                <dt style={{ color: 'var(--c-muted)' }}>{t('備考', 'Note')}</dt>
                <dd style={{ margin: 0, whiteSpace: 'pre-wrap' }}>{order.note}</dd>
              </>}
            </dl>
          </section>
        </>
      )}
      {/* 一覧へ戻るリンク */}
      <p style={{ textAlign: 'center' }}>
        <Link to={backTo} style={memberTextLinkStyle}>{t('購入履歴へ戻る', 'Back to order history')}</Link>
      </p>
    </MemberPage>
  )
}
