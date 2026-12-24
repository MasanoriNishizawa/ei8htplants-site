import { useState } from 'react'
import { api } from '../../../lib/api/api'
import { failMessage } from '../shared/errorMessage'
import { formatYen } from '../../../lib/format'
import type { OrderCancelResult, OrderDetail } from '../../../lib/api/api'
import { CHANGEABLE_STATUS_LABELS, StatusBadge } from './orderPresentation'
import { errorBoxStyle } from '../shared/adminStyles'
import { splitTrackingNumbers } from '../../../lib/trackingNumbers'
import { FulfillmentDate } from './FulfillmentDate'
import { MobileModalStyle, useMobileModal } from '../shared/useMobileModal'

/** 注文詳細モーダルへ親から渡す表示値と操作 */
interface OrderDetailModalProps {
  /** 表示する注文詳細 */
  detail: OrderDetail
  /** ステータス更新中か */
  updating: boolean
  /** 一覧ロード・詳細取得・状態変更で発生したエラー */
  error: string
  /** モーダルを閉じる操作 */
  onClose: () => void
  /** 注文のステータス変更を親へ依頼する */
  onStatusChange: (id: string, status: string) => void
  /** キャンセルを送信中か（ボタンを無効にする） */
  cancelling: boolean
  /** 直前のキャンセルの結果（取り消した付与ポイントと返却した使用ポイント。まだ・失敗なら null） */
  cancelResult: OrderCancelResult | null
  /** 専用のキャンセル（POST /orders/{id}/cancel）を親へ依頼する。確認ダイアログで確定したあとに呼ぶ */
  onCancel: (id: string) => void
}

/** 注文詳細情報とステータス変更操作を表示するモーダル。
 * @param props - 注文詳細、処理状態、親が所有する操作callback
 * @returns 注文詳細モーダル
 */
export function OrderDetailModal({ detail, updating, error, onClose, onStatusChange, cancelling, cancelResult, onCancel }: OrderDetailModalProps) {
  /** キャンセルの確認ダイアログを開いているか */
  const [confirmingCancel, setConfirmingCancel] = useState(false)
  /** キャンセル済みの注文か（true なら状態を変える操作をすべて無効にする） */
  const isCancelled = detail.status === 'cancelled'
  /** オーバーレイへの参照（開いている間だけ描画されるので常に有効。スマホの背景スクロール停止・入力欄の表示に使う） */
  const overlayRef = useMobileModal(true)
  /** 着払いの実際の料金と通知状態 */
  const [codFee, setCodFee] = useState('')
  // 着払いの通知メールを送信中か
  const [codSending, setCodSending] = useState(false)
  // 着払いの通知の結果の文言
  const [codMessage, setCodMessage] = useState('')
  // 通知済みの着払い料金（通知後に料金を変えたかの判定に使う）
  const [notifiedFee, setNotifiedFee] = useState(detail.cod_shipping_fee)
  /** 通知済みか、送信結果の確認が必要かを区別する */
  const [codState, setCodState] = useState<string | null>(detail.cod_notification_state ?? null)
  /** 発送後に入力された実際の着払い料金をメールで通知する。
   * @returns 通知が完了する Promise
   */
  const sendCodFee = async () => {
    if (!/^\d+$/.test(codFee) || Number(codFee) > 100000) { setCodMessage('送料は 0〜100000 円の整数で入力してください。'); return }
    if (!window.confirm(`着払い送料 ${Number(codFee).toLocaleString()} 円をお客様に通知しますか？`)) return
    setCodSending(true)
    setCodMessage('')
    try {
      const updated = await api.orders.notifyCodShipping(detail.id, Number(codFee))
      setNotifiedFee(updated.cod_shipping_fee ?? Number(codFee))
      setCodState(updated.cod_notification_state ?? 'sent')
      setCodMessage('着払い送料を通知しました。')
    } catch (error) {
      // 送信結果が不明な場合は最新の状態を取り直し、確認できなければ再送を止める。
      try {
        const latest = await api.orders.get(detail.id)
        setCodState(latest.cod_notification_state ?? null)
        setNotifiedFee(latest.cod_shipping_fee)
      } catch { setCodState('unknown') }
      setCodMessage(failMessage('着払い送料の通知に失敗しました', error))
    }
    finally { setCodSending(false) }
  }
  return (
    <div ref={overlayRef} className="admin-modal-overlay" style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', zIndex: 200, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }} onClick={onClose}>
      {/* スマホ幅だけ、上寄せ・スクロールにする CSS（PC は変わらない） */}
      <MobileModalStyle />
      <div className="admin-modal-box" role="dialog" aria-modal="true" aria-labelledby="order-detail-title" style={{ background: '#fff', maxWidth: 560, width: '100%', maxHeight: '90vh', overflowY: 'auto', padding: 32 }} onClick={(event) => event.stopPropagation()}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 24 }}>
          <h3 id="order-detail-title" style={{ margin: 0, fontFamily: "'Cormorant Garamond', 'Noto Serif JP', serif", fontWeight: 300, fontSize: 22 }}>注文詳細</h3>
          <StatusBadge status={detail.status} />
        </div>

        {/* お客様情報 */}
        <section style={{ marginBottom: 20 }}>
          <p style={{ fontSize: 11, letterSpacing: 1, color: '#999', margin: '0 0 10px' }}>お客様情報</p>
          <Row label="お名前" value={detail.customer_name} />
          <Row label="メールアドレス" value={detail.customer_email} />
          {detail.customer_phone && <Row label="電話番号" value={detail.customer_phone} />}
          <Row label="受け取り方法" value={detail.delivery_method === 'combined' ? 'まとめて発送（着払い）' : detail.delivery_method === 'event' ? 'イベント受け取り' : '通常発送'} />
          {detail.event_name && <Row label="受け取りイベント" value={detail.event_name} />}
          {detail.pickup_code && <Row label="引換番号" value={detail.pickup_code} mono />}
          {/* Square の支払い ID。全額ポイント払い（支払い ID が無く、合計 0 円で、ポイントを使った注文。044）は「ポイントのみ」、
              それ以外で支払い ID が無ければ「-」 */}
          <Row label="Square決済ID" value={paymentIdLabel(detail)} mono={paymentIdLabel(detail) !== 'ポイントのみ'} />
        </section>

        {/* お届け先。項目名は購入画面 Checkout.tsx の入力欄の見出しに合わせる */}
        <section style={{ marginBottom: 20 }}>
          <p style={{ fontSize: 11, letterSpacing: 1, color: '#999', margin: '0 0 10px' }}>お届け先</p>
          {/* イベント受け取りで住所が空の注文は、空欄の代わりに受け取り方法を示す */}
          {detail.delivery_method === 'event' && !detail.postal_code && !detail.prefecture && !detail.city && !detail.address_line1 ? (
            <Row label="お届け先" value="イベント受け取り（住所なし）" />
          ) : (
            <>
            <Row label="郵便番号" value={detail.postal_code} />
            <Row label="都道府県" value={detail.prefecture} />
            <Row label="市区町村" value={detail.city} />
            <Row label="番地・建物名" value={detail.address_line1} />
            </>
          )}
          {detail.address_line2 && <Row label="建物名・部屋番号" value={detail.address_line2} />}
          {detail.note && <Row label="備考" value={detail.note} />}
        </section>

        {/* 注文明細、小計、送料、合計 */}
        <section style={{ marginBottom: 20 }}>
          <p style={{ fontSize: 11, letterSpacing: 1, color: '#999', margin: '0 0 10px' }}>注文内容</p>
          {detail.items.map((item) => (
            <div key={item.id} style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 0', borderBottom: '1px solid #f0f0f5', fontSize: 13 }}>
              <span style={{ color: 'var(--c-body)' }}>{item.product_name} × {item.quantity}</span>
              <span style={{ color: 'var(--c-ink)', whiteSpace: 'nowrap' }}>{formatYen(item.price * item.quantity)}</span>
            </div>
          ))}
          <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'flex-end' }}>
            <span style={{ fontSize: 13, color: 'var(--c-muted)' }}>小計: {formatYen(detail.subtotal)}</span>
            <span style={{ fontSize: 13, color: 'var(--c-muted)' }}>送料: {formatYen(detail.shipping_fee)}</span>
            {/* ポイントを使った注文だけ、値引きの行を出す（送料には使えない） */}
            {(detail.points_used ?? 0) > 0 && <span style={{ fontSize: 13, color: 'var(--c-muted)' }}>ポイント利用: -{formatYen(detail.points_used ?? 0)}</span>}
            <span style={{ fontSize: 17, fontFamily: "'Cormorant Garamond', 'Noto Serif JP', serif", color: 'var(--c-ink)' }}>合計: {formatYen(detail.total)}</span>
            {/* 付与したポイント（付与があった注文だけ） */}
            {(detail.points_awarded ?? 0) > 0 && <span style={{ fontSize: 13, color: 'var(--c-muted)' }}>付与ポイント: {(detail.points_awarded ?? 0).toLocaleString('ja-JP')} pt</span>}
          </div>
        </section>

        {/* 発送済み時に登録した配送情報 */}
        {(detail.carrier || detail.tracking_number) && (
          <section style={{ marginBottom: 20 }}>
            <p style={{ fontSize: 11, letterSpacing: 1, color: '#999', margin: '0 0 10px' }}>配送情報</p>
            {detail.carrier && <Row label="配送会社" value={detail.carrier} />}
            {/* 追跡番号は 1 件ずつ行で並べる（複数口なら「n 個口」と添える） */}
            {splitTrackingNumbers(detail.tracking_number).map((no, i, all) => (
              <Row key={`${i}-${no}`} label={all.length > 1 ? `追跡番号 ${i + 1}（${all.length} 個口）` : '追跡番号'} value={no} mono />
            ))}
          </section>
        )}

        <FulfillmentDate key={detail.id} orderId={detail.id} isEvent={detail.delivery_method === 'event'} status={detail.status} />

        {/* 発送後に実際の着払い金額を入力して通知する */}
        {detail.delivery_method === 'combined' && ['shipped', 'delivered'].includes(detail.status) && (
          <section style={{ marginBottom: 24 }}>
            <p>着払い送料の通知</p>
            {codState === 'sent' && notifiedFee != null && <p>通知済み: {formatYen(notifiedFee)}</p>}
            {codState && codState !== 'sent' && <p role="alert">送信結果の確認が必要です。再送せず、メールの送信状況を確認してください。</p>}
            <label htmlFor="cod-fee">実際の送料（円）</label>
            <input id="cod-fee" type="number" min="0" max="100000" step="1" value={codFee} onChange={(event) => setCodFee(event.target.value)} />
            <button type="button" disabled={codSending || !!codState} onClick={() => void sendCodFee()}>{codSending ? '送信中...' : '着払い送料を通知'}</button>
            {codMessage && <p role="status">{codMessage}</p>}
          </section>
        )}
        {/* 現在のステータスは選択不可。更新処理は親へ依頼する。
            キャンセルはここには出さず（選べない）、下の専用ボタンで行う。キャンセル済みの注文は状態を変える操作をすべて無効にする */}
        <section style={{ marginBottom: 24 }}>
          <p style={{ fontSize: 11, letterSpacing: 1, color: '#999', margin: '0 0 8px' }}>ステータス変更</p>
          {error && <p role="alert" style={errorBoxStyle}>{error}</p>}
          {isCancelled ? (
            <p style={{ fontSize: 13, color: 'var(--c-muted)', margin: 0 }}>キャンセル済みの注文は、状態を変更できません。</p>
          ) : (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {Object.entries(CHANGEABLE_STATUS_LABELS).map(([value, label]) => (
                <button
                  key={value}
                  disabled={updating || cancelling || detail.status === value}
                  onClick={() => onStatusChange(detail.id, value)}
                  style={{
                    padding: '7px 16px', border: '1px solid #dddde8', fontSize: 12,
                    cursor: detail.status === value ? 'default' : 'pointer',
                    fontFamily: 'inherit',
                    background: detail.status === value ? '#1c2417' : '#fff',
                    color: detail.status === value ? '#fff' : '#3a4535',
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
        </section>

        {/* 直前のキャンセルの結果（取り消した付与ポイントと返却した使用ポイント） */}
        {cancelResult && (
          <p role="status" style={{ fontSize: 13, color: '#155724', background: '#d4edda', padding: '8px 14px', margin: '0 0 16px' }}>
            {cancelResult.result === 'already_cancelled' ? 'この注文はすでにキャンセル済みです。' : '注文をキャンセルしました。'}
            付与ポイントの取り消し: {cancelResult.points_revoked.toLocaleString('ja-JP')} pt ／ 使用ポイントの返却: {cancelResult.points_refunded.toLocaleString('ja-JP')} pt
          </p>
        )}

        {/* 専用のキャンセル（確認ダイアログつき。キャンセル済みの注文には出さない） */}
        {!isCancelled && (
          <section style={{ marginBottom: 24 }}>
            <p style={{ fontSize: 11, letterSpacing: 1, color: '#999', margin: '0 0 8px' }}>注文のキャンセル</p>
            {!confirmingCancel ? (
              <button
                type="button"
                disabled={updating || cancelling}
                onClick={() => setConfirmingCancel(true)}
                style={{ padding: '7px 16px', border: '1px solid #c0392b', background: '#fff', color: '#c0392b', fontSize: 12, cursor: 'pointer', fontFamily: 'inherit' }}
              >
                この注文をキャンセルする
              </button>
            ) : (
              // 確認ダイアログ（赤い枠）。確定するまで何も送らない
              <div role="alertdialog" aria-labelledby="order-cancel-title" style={{ border: '1px solid #c0392b', padding: '14px 16px', background: '#fdf0ee' }}>
                <p id="order-cancel-title" style={{ fontSize: 13, fontWeight: 500, color: '#c0392b', margin: '0 0 8px' }}>この注文をキャンセルしますか？</p>
                <ul style={{ fontSize: 13, color: 'var(--c-body)', margin: '0 0 12px', paddingLeft: 20, lineHeight: 1.8 }}>
                  <li>Square の返金は行いません。返金は Square の管理画面で別に行ってください。</li>
                  <li>付与したポイントの取り消しと、使われたポイントの返却を行います。</li>
                  <li>取り消せません（キャンセルしたあと、別の状態には戻せません）。</li>
                </ul>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    disabled={cancelling}
                    onClick={() => { setConfirmingCancel(false); onCancel(detail.id) }}
                    style={{ padding: '7px 16px', border: '1px solid #c0392b', background: '#c0392b', color: '#fff', fontSize: 12, cursor: 'pointer', fontFamily: 'inherit' }}
                  >
                    {cancelling ? 'キャンセル中...' : 'キャンセルを確定する'}
                  </button>
                  <button type="button" disabled={cancelling} onClick={() => setConfirmingCancel(false)} style={{ padding: '7px 16px', border: '1px solid #dddde8', background: '#fff', fontSize: 12, cursor: 'pointer', fontFamily: 'inherit' }}>
                    戻る
                  </button>
                </div>
              </div>
            )}
          </section>
        )}

        <div style={{ textAlign: 'right' }}>
          <button onClick={onClose} style={{ padding: '10px 24px', border: '1px solid #dddde8', background: '#fff', fontSize: 13, cursor: 'pointer', fontFamily: 'inherit' }}>
            閉じる
          </button>
        </div>
      </div>
    </div>
  )
}

/**
 * 注文詳細の「Square決済ID」の欄に出す文字列を決める。
 * 1. 支払い ID があればそのまま
 * 2. 支払い ID が無く、合計が 0 円で、ポイントを使った注文（全額ポイント払い。044）なら「ポイントのみ」
 * 3. それ以外は「-」
 * @param detail - 注文詳細（square_payment_id・total・points_used を使う）
 * @returns 欄に出す文字列
 */
function paymentIdLabel(detail: Pick<OrderDetail, 'square_payment_id' | 'total' | 'points_used'>): string {
  if (detail.square_payment_id) return detail.square_payment_id
  if (detail.total === 0 && (detail.points_used ?? 0) > 0) return 'ポイントのみ'
  return '-'
}

/** 注文詳細内のラベルと値を横並びで表示する行。
 * @param props - ラベル、表示値、等幅フォントを使うかどうか
 * @returns 項目名と値の1行
 */
function Row({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return (
    <div style={{ display: 'flex', gap: 16, padding: '5px 0', borderBottom: '1px solid #f0f0f5', fontSize: 13 }}>
      <span style={{ width: 120, flexShrink: 0, color: 'var(--c-muted)' }}>{label}</span>
      <span style={{ color: 'var(--c-ink)', wordBreak: 'break-all', fontFamily: mono ? 'monospace' : 'inherit' }}>{value}</span>
    </div>
  )
}
