import { useEffect, useState } from 'react'
import { api, ApiError, type Order, type OrderCancelResult, type OrderDetail } from '../../../lib/api/api'
import { failMessage } from '../shared/errorMessage'
import { OrderTable } from './OrderTable'
import { OrderDetailModal } from './OrderDetailModal'
import { ShipInfoModal } from './ShipInfoModal'
import { CARRIERS, matchesPickupCode, normalizePickupQuery } from './orderPresentation'
import { errorBoxStyle, inputStyle } from '../shared/adminStyles'

/** URL の ?order= で受け付ける注文 ID の形（UUID。大文字・小文字どちらも可） */
const ORDER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * 注文管理。一覧・ステータス変更・発送情報入力・詳細確認を行うページ
 * @returns 注文の表と、発送情報・詳細のモーダル
 */
export default function AdminOrders() {
  /** 注文の一覧 */
  const [orders, setOrders] = useState<Order[]>([])
  /** 一覧を読み込み中か */
  const [loading, setLoading] = useState(true)
  /** 詳細モーダルに出している注文（null なら閉じている） */
  const [detail, setDetail] = useState<OrderDetail | null>(null)
  /** ステータスの変更を送信中か（ボタン・select を無効にする） */
  const [updating, setUpdating] = useState(false)
  /** 一覧の読み込み・ステータス変更・詳細の取得の失敗の文言（一覧の上か詳細モーダルの中に出す） */
  const [pageError, setPageError] = useState('')

  /** 引換番号の検索欄の入力（そのままの文字列。絞り込みのときにそろえる） */
  const [pickupQuery, setPickupQuery] = useState('')

  /** キャンセルを送信中か（詳細モーダルのボタンを無効にする） */
  const [cancelling, setCancelling] = useState(false)
  /** 直前のキャンセルの結果（詳細モーダルに出す。モーダルを閉じる・別の注文を開くと消す） */
  const [cancelResult, setCancelResult] = useState<OrderCancelResult | null>(null)

  /** 発送情報の入力モーダルの対象（null なら閉じている） */
  const [shipModal, setShipModal] = useState<{ orderId: string } | null>(null)
  /** 発送モーダルで選んだ配送会社 */
  const [carrier, setCarrier] = useState(CARRIERS[0])
  /** 発送モーダルのお問い合わせ番号の入力欄（1 個口ごとに 1 つ。最初は空欄 1 つ。空欄は送るときに除く） */
  const [trackingNumbers, setTrackingNumbers] = useState<string[]>([''])
  /** 発送確定の失敗の文言（発送モーダルの中に出す） */
  const [shipError, setShipError] = useState('')

  // 画面を開いたときに注文の一覧を読み込む
  useEffect(() => {
    api.orders.list()
      .then(setOrders)
      .catch((e: unknown) => setPageError(failMessage('注文の読み込みに失敗しました', e)))
      .finally(() => setLoading(false))
  }, [])

  // URL に ?order=<注文 ID> があれば（会員詳細の「注文詳細」から来たとき）、開いたときにその注文の詳細を開く。
  // ルーターのフックを使わず window.location から読む（この画面はルーターの外でも描画されるため）。無ければ何もしない
  // UUID の形でない値（パスの区切りや別の文字を含むもの）は受け付けず、何もしない
  useEffect(() => {
    // 1. URL から ?order= の値を読む（無ければ null）
    /** 開く注文の ID（無ければ null） */
    const orderId = new URLSearchParams(window.location.search).get('order')
    // 2. UUID の形のときだけ詳細を開く
    if (orderId !== null && ORDER_ID_PATTERN.test(orderId)) void openDetail(orderId)
    // 開いたときの 1 回だけ
  }, [])

  /**
   * 発送情報の入力モーダルを開く（入力は初期値に戻す）
   * @param orderId - 発送済みにする注文の id
   * @returns なし
   */
  const openShipModal = (orderId: string) => {
    setCarrier(CARRIERS[0])
    setTrackingNumbers([''])
    setShipError('')
    setShipModal({ orderId })
  }

  /**
   * 発送を確定する（お客様に発送通知メールが送られる）
   * 1. 送信中にする
   * 2. 空欄を除いた追跡番号を tracking_numbers で送る。成功したら一覧と詳細モーダルの両方に status・carrier・tracking_number を反映し、モーダルを閉じる
   * 3. 失敗したらモーダルを開いたまま（入力は残る）エラーを出す。もう一度押して再送できる
   * @returns なし
   */
  const confirmShip = async () => {
    if (!shipModal) return
    // 1. 送信中
    setUpdating(true)
    setShipError('')
    try {
      // 2. 成功
      /** 空欄・前後の空白を除いた追跡番号 */
      const numbers = trackingNumbers.map((n) => n.trim()).filter((n) => n !== '')
      /** 更新後の注文 */
      const updated = await api.orders.updateStatus(shipModal.orderId, 'shipped', carrier, numbers.length > 0 ? numbers : undefined)
      setOrders((prev) => prev.map((o) => o.id === updated.id ? updated : o))
      if (detail?.id === shipModal.orderId) setDetail((d) => d ? { ...d, status: 'shipped', carrier: updated.carrier, tracking_number: updated.tracking_number } : d)
      setShipModal(null)
    } catch (e) {
      // 3. 失敗
      // 追跡番号の件数・文字数の 422 は、サーバーの日本語のメッセージをそのまま出す
      /** サーバーが返した追跡番号のエラー文言（無ければ undefined） */
      const trackingMsg = e instanceof ApiError && e.status === 422 && Array.isArray(e.detail)
        ? (e.detail as { msg?: string }[]).map((d) => (d.msg ?? '').replace(/^Value error,\s*/, '')).find((m) => m.startsWith('追跡番号'))
        : undefined
      setShipError(trackingMsg ?? failMessage('発送済みへの変更に失敗しました', e))
    } finally {
      setUpdating(false)
    }
  }

  /**
   * ステータスを変更する。「発送済」は発送情報の入力が要るのでモーダルを開く
   * 失敗したら表示は元のまま（select も元の値に戻る）にしてエラーを出す
   * @param id - 注文の id
   * @param status - 新しいステータス
   * @returns なし
   */
  const handleStatusChange = async (id: string, status: string) => {
    // キャンセルはここでは受け付けない（専用の handleCancel で行う。サーバーも PATCH の cancelled は 400 にする）
    if (status === 'cancelled') return
    // キャンセル済みの注文は状態を変えない（サーバーも 409 にする）
    if (orders.find((o) => o.id === id)?.status === 'cancelled' || (detail?.id === id && detail.status === 'cancelled')) return
    if (status === 'shipped') { openShipModal(id); return }
    setUpdating(true)
    setPageError('')
    try {
      /** 更新後の注文 */
      const updated = await api.orders.updateStatus(id, status)
      setOrders((prev) => prev.map((o) => o.id === updated.id ? updated : o))
      if (detail?.id === id) setDetail((d) => d ? { ...d, status } : d)
    } catch (e) {
      setPageError(failMessage('ステータスの変更に失敗しました。元の状態のままです', e))
    } finally {
      setUpdating(false)
    }
  }

  /**
   * 注文をキャンセルする（専用の API。付与したポイントの取り消しと、使われたポイントの返却を行う。Square の返金はしない）
   * 1. 送信中にして、前回の結果を消す
   * 2. POST /orders/{id}/cancel を呼ぶ（応答に注文の行は含まれない）
   * 3. 応答（取り消し・返却のポイント）を控え、注文を読み直して一覧と詳細に反映する
   * 4. 失敗しても結果が分からない（通信断・5xx）ことがあるので、注文を読み直して今の状態を見せる。エラーは詳細の中に出す
   * @param id - キャンセルする注文の id
   * @returns なし
   */
  const handleCancel = async (id: string) => {
    // 1. 送信中
    setCancelling(true)
    setCancelResult(null)
    setPageError('')
    try {
      // 2. キャンセル
      /** キャンセルの結果 */
      const result = await api.orders.cancel(id)
      setCancelResult(result)
      // 3. 注文を読み直して反映する
      await refreshOrder(id)
    } catch (e) {
      // 4. 失敗（結果不明を含む）。今の状態を読み直してから、エラーを出す
      setPageError(failMessage('キャンセルに失敗しました', e))
      await refreshOrder(id).catch(() => undefined)
    } finally {
      setCancelling(false)
    }
  }

  /**
   * 注文を読み直して、一覧と（開いていれば）詳細に反映する
   * @param id - 注文の id
   * @returns 読み直しが終わる Promise
   */
  const refreshOrder = async (id: string) => {
    /** 読み直した注文 */
    const fresh = await api.orders.get(id)
    setOrders((prev) => prev.map((o) => o.id === id ? { ...o, status: fresh.status, points_used: fresh.points_used, points_awarded: fresh.points_awarded } : o))
    setDetail((d) => d && d.id === id ? fresh : d)
  }

  /**
   * 注文の詳細（明細つき）を取得してモーダルを開く。失敗したら一覧の上にエラーを出す
   * @param id - 注文の id
   * @returns なし
   */
  const openDetail = async (id: string) => {
    setPageError('')
    setCancelResult(null)
    try {
      setDetail(await api.orders.get(id))
    } catch (e) {
      setPageError(failMessage('注文の詳細の取得に失敗しました', e))
    }
  }

  /** 引換番号の検索語（そろえた後）。空なら絞り込まない */
  const normalizedQuery = normalizePickupQuery(pickupQuery)
  /** 検索欄の入力に合う注文だけの一覧（入力が空なら全件） */
  const visibleOrders = orders.filter((o) => matchesPickupCode(o, pickupQuery))

  return (
    <div>
      <h2 style={{ fontFamily: "'Cormorant Garamond', 'Noto Serif JP', serif", fontSize: 28, fontWeight: 300, margin: '0 0 24px' }}>注文管理</h2>

      {/* 詳細モーダルを開いているときは、エラーはモーダルの中に出す */}
      {pageError && !detail && <p role="alert" style={errorBoxStyle}>{pageError}</p>}

      {/* 引換番号で探す検索欄（幅は最大 320px。スマホでは幅いっぱい） */}
      <div style={{ margin: '0 0 16px', maxWidth: 320 }}>
        <label htmlFor="order-pickup-search" style={{ display: 'block', fontSize: 13, color: 'var(--c-body)', marginBottom: 6 }}>引換番号で探す</label>
        <input
          id="order-pickup-search"
          type="search"
          value={pickupQuery}
          onChange={(e) => setPickupQuery(e.target.value)}
          placeholder="例: K7M2QX"
          autoComplete="off"
          style={inputStyle}
        />
        {/* 入力があるときだけ、絞り込み後の件数を出す */}
        {normalizedQuery !== '' && !loading && (
          <p style={{ margin: '6px 0 0', fontSize: 12, color: 'var(--c-muted)' }}>{visibleOrders.length} 件</p>
        )}
      </div>

      {/* 注文一覧の表示を委譲し、イベント処理は親に残す */}
      <OrderTable
        orders={visibleOrders}
        filtered={normalizedQuery !== ''}
        loading={loading}
        updating={updating}
        onStatusChange={handleStatusChange}
        onOpenDetail={openDetail}
      />

      {/* 発送情報入力モーダル（詳細モーダルより手前に出す） */}
      {shipModal && (
        <ShipInfoModal
          carrier={carrier}
          trackingNumbers={trackingNumbers}
          error={shipError}
          updating={updating}
          onClose={() => setShipModal(null)}
          onCarrierChange={setCarrier}
          onTrackingNumbersChange={setTrackingNumbers}
          onConfirm={confirmShip}
        />
      )}

      {/* 詳細モーダル（暗い背景を押すと閉じる） */}
      {detail && (
        <OrderDetailModal
          detail={detail}
          updating={updating}
          error={pageError}
          onClose={() => { setDetail(null); setCancelResult(null) }}
          onStatusChange={handleStatusChange}
          cancelling={cancelling}
          cancelResult={cancelResult}
          onCancel={handleCancel}
        />
      )}
    </div>
  )
}
