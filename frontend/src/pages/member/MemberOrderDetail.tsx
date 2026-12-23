import { useEffect, useState } from 'react'
import { Link, useLocation, useParams } from 'react-router-dom'
import { useT } from '../../lib/lang/lang'
import { MEMBER_PATHS, safeMemberReturnPath } from '../../lib/member/memberConfig'
import { memberErrorMessage } from '../../lib/member/memberErrors'
import { memberDeliveryLabel, memberOrderStatusLabel } from '../../lib/member/orderLabels'
import { api, type MemberOrderDetail as MemberOrderDetailData } from '../../lib/api/api'
import { formatYen } from '../../lib/format'
import { formatPointsDelta } from '../../lib/points/pointsLabels'
import { splitTrackingNumbers } from '../../lib/trackingNumbers'
import { formatJstDate } from '../../lib/localDate'
import { MemberMessage, MemberPage } from '../../components/member/MemberUi'
import { memberTextLinkStyle } from '../../components/member/memberStyles'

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

  /** お問い合わせ番号の一覧（tracking_numbers があればそれ。古い応答では tracking_number を分ける） */
  const trackingList = order ? (order.tracking_numbers ?? splitTrackingNumbers(order.tracking_number)) : []
  /** 番号ごとの確認 URL（tracking_urls があればそれ。古い応答では番号が 1 件のときだけ tracking_url） */
  const trackingUrls = order ? (order.tracking_urls ?? trackingList.map(() => (trackingList.length === 1 ? order.tracking_url : null))) : []
  /** ヤマトのように全番号が同じ検索ページの URL を指すときのその URL（番号入りの URL なら null） */
  const sharedUrl = trackingList.length > 0 && trackingUrls[0] && trackingUrls[0].includes('kuronekoyamato') && trackingUrls.every((u) => u === trackingUrls[0]) ? trackingUrls[0] : null

  return (
    <MemberPage title={t('ご注文の詳細', 'Order details')}>
      {errorMsg && <MemberMessage kind="error">{errorMsg}</MemberMessage>}
      {!order && !errorMsg && <p role="status" style={{ textAlign: 'center', color: 'var(--c-muted)' }}>{t('読み込み中...', 'Loading...')}</p>}
      {order && (
        <>
          {/* 注文の概要 */}
          <section className="member-section">
            <div className="member-section-head"><h2 className="member-section-title">{t('ご注文', 'Order')}</h2></div>
            <dl className="member-dl">
              <dt>{t('注文番号', 'Order number')}</dt>
              <dd>{order.order_no}</dd>
              <dt>{t('注文日', 'Date')}</dt>
              <dd>{formatJstDate(order.created_at, true)}</dd>
              <dt>{t('状態', 'Status')}</dt>
              <dd>{memberOrderStatusLabel(order.status, t)}</dd>
              <dt>{t('受け取り方法', 'Delivery')}</dt>
              <dd>
                {memberDeliveryLabel(order.delivery_method, t)}
                {order.event_name ? `（${order.event_name}）` : ''}
              </dd>
              {/* イベント受け取りの引換番号 */}
              {order.pickup_code && <>
                <dt>{t('引換番号', 'Pickup code')}</dt>
                <dd>{order.pickup_code}</dd>
              </>}
              {/* 発送後の配送会社・お問い合わせ番号 */}
              {order.carrier && <>
                <dt>{t('配送会社', 'Carrier')}</dt>
                <dd>{order.carrier}</dd>
              </>}
              {trackingList.length > 0 && <>
                <dt>{t('お問い合わせ番号', 'Tracking number')}</dt>
                <dd>
                  {/* 番号を 1 件ずつ並べる（複数口なら個数も添える）。番号ごとの URL があり、全部が同じ URL でなければ番号をリンクにする */}
                  {trackingList.length > 1 && <span className="member-note">{t(`${trackingList.length} 個口`, `${trackingList.length} packages`)}</span>}
                  {trackingList.map((no, i) => {
                    /** この番号の確認 URL（無ければ null） */
                    const url = trackingUrls[i] ?? null
                    return (
                      <span key={`${i}-${no}`} style={{ display: 'block', wordBreak: 'break-all' }}>
                        {url && !sharedUrl
                          ? <a href={url} target="_blank" rel="noopener noreferrer" style={{ ...memberTextLinkStyle, color: 'var(--c-ink)' }}>{no}</a>
                          : no}
                      </span>
                    )
                  })}
                  {/* ヤマトのように全部が同じ検索ページなら、リンクは 1 つだけ出して案内を添える */}
                  {sharedUrl && <>
                    <a href={sharedUrl} target="_blank" rel="noopener noreferrer" style={{ ...memberTextLinkStyle, color: 'var(--c-ink)', display: 'inline-block', marginTop: 6 }}>
                      {t('ヤマト運輸の荷物お問い合わせページ', 'Yamato Transport shipment tracking page')}
                    </a>
                    <span className="member-note">{t('上のページで番号を入力して検索してください', 'Enter the number above on that page to search.')}</span>
                  </>}
                </dd>
              </>}
            </dl>
          </section>

          {/* 明細と金額 */}
          <section className="member-section">
            <div className="member-section-head"><h2 className="member-section-title">{t('ご注文の商品', 'Items')}</h2></div>
            <ul className="member-lines">
              {order.items.map((i, idx) => (
                <li key={idx}>
                  <span>{i.product_name} × {i.quantity}</span>
                  <span style={{ whiteSpace: 'nowrap' }}>{formatYen(i.price * i.quantity)}</span>
                </li>
              ))}
            </ul>
            {/* 小計・送料・合計 */}
            <dl className="member-dl" style={{ marginTop: 12 }}>
              <dt>{t('小計', 'Subtotal')}</dt>
              <dd className="member-dl-right">{formatYen(order.subtotal)}</dd>
              <dt>{t('送料', 'Shipping')}</dt>
              <dd className="member-dl-right">{formatYen(order.shipping_fee)}</dd>
              {/* まとめて発送の着払いの送料（発送後に分かる） */}
              {order.cod_shipping_fee !== null && <>
                <dt>{t('着払いの送料', 'Cash-on-delivery shipping')}</dt>
                <dd className="member-dl-right">{formatYen(order.cod_shipping_fee)}</dd>
              </>}
              {/* ポイントの利用・付与（0・null のときは出さない） */}
              {(order.points_used ?? 0) > 0 && <>
                <dt>{t('ポイント利用', 'Points used')}</dt>
                <dd className="member-dl-right">{formatPointsDelta(-(order.points_used ?? 0))}</dd>
              </>}
              <dt>{t('合計', 'Total')}</dt>
              <dd className="member-dl-right member-dl-total">{formatYen(order.total)}</dd>
              {(order.points_awarded ?? 0) > 0 && <>
                <dt>{t('付与', 'Earned')}</dt>
                <dd className="member-dl-right">{formatPointsDelta(order.points_awarded ?? 0)}</dd>
              </>}
            </dl>
          </section>

          {/* お客様情報・お届け先（注文のときの内容） */}
          <section className="member-section">
            <div className="member-section-head"><h2 className="member-section-title">{t('お客様情報・お届け先', 'Your details and address')}</h2></div>
            <dl className="member-dl">
              <dt>{t('お名前', 'Name')}</dt>
              <dd>{order.customer_name ?? ''}</dd>
              <dt>{t('メール', 'Email')}</dt>
              <dd>{order.customer_email ?? ''}</dd>
              {order.customer_phone && <>
                <dt>{t('電話番号', 'Phone')}</dt>
                <dd>{order.customer_phone}</dd>
              </>}
              {address && <>
                <dt>{t('お届け先', 'Address')}</dt>
                <dd>{address}</dd>
              </>}
              {order.note && <>
                <dt>{t('備考', 'Note')}</dt>
                <dd style={{ whiteSpace: 'pre-wrap' }}>{order.note}</dd>
              </>}
            </dl>
          </section>
        </>
      )}
      {/* 一覧へ戻るリンク */}
      <p className="member-foot">
        <Link to={backTo} className="member-quiet-link">{t('購入履歴へ戻る', 'Back to order history')}</Link>
      </p>
    </MemberPage>
  )
}
