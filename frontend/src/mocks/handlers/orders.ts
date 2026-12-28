// 注文のモックの API（注文の送信・前回の注文の確認・管理画面の一覧・状態の変更・キャンセル）を担当する
import { http, HttpResponse } from 'msw'
import { applyMockOrderPoints, recordMockMemberOrder } from '../memberHandlers'
import { MOCK_INITIAL_FEES, mockCompletedCheckouts, newMockId, store } from '../state'
import { notFound } from './common'
import { mockFeeOf } from './shipping'

/** 注文のハンドラー */
export const orderHandlers = [
  // 注文の送信（Square には接続せず、注文番号だけ返す）
  http.post('/api/orders', async ({ request }) => {
    // 表示した送料がモックの送料と違えば、決済前の 409（送料変更）を返す
    /** 画面から送られた注文の内容（送料の確認に使う項目だけ） */
    const body = (await request.json()) as { prefecture?: string; items?: { product_id: string; quantity: number }[]; expected_shipping_fee?: number; expected_subtotal?: number; checkout_id?: string; points_to_use?: number; expected_points_used?: number; expected_total?: number }
    // 1. 表示した小計がモックの価格の小計と違えば、決済前の 409（価格変更）を返す（送料の違いより優先）。
    //    モックに無い商品が含まれるときは価格が分からないので照合しない
    /** 注文の各行に対応するモックの商品（見つからなければ undefined） */
    const lineProducts = (body.items ?? []).map((item) => ({ item, product: store.products.find((p) => p.id === item.product_id) }))
    if (body.expected_subtotal !== undefined && lineProducts.every((l) => l.product !== undefined)) {
      /** サーバー側（モック）の商品の小計 */
      const subtotal = lineProducts.reduce((sum, l) => sum + l.item.quantity * (l.product?.price ?? 0), 0)
      if (body.expected_subtotal !== subtotal) {
        return HttpResponse.json(
          { detail: { code: 'price_changed', message: '商品の価格が変わりました', subtotal, shipping_fee: body.expected_shipping_fee ?? 0 } },
          { status: 409 },
        )
      }
    }
    // 2. 表示した送料の照合
    if (body.expected_shipping_fee !== undefined) {
      /** サーバー側（モック）の送料の合計（各商品の「個数 × そのサイズの送料」の合計。商品が見つからなければ 60 サイズ） */
      const current = (body.items ?? []).reduce((sum, item) => {
        /** 商品の発送サイズ */
        const size = store.products.find((p) => p.id === item.product_id)?.shipping_size ?? 60
        return sum + item.quantity * (mockFeeOf(size, body.prefecture ?? '') ?? MOCK_INITIAL_FEES[size] ?? 0)
      }, 0)
      if (body.expected_shipping_fee !== current) {
        return HttpResponse.json(
          { detail: { code: 'shipping_fee_changed', message: '送料が変更されました', shipping_fee: current } },
          { status: 409 },
        )
      }
    }
    // 2-1. ポイント（使うポイントの確認と、付与の見込み。ポイントを使わず機能が OFF なら何もしない）
    /** ポイントの結果（失敗の応答・使用と付与の数・無ければ null） */
    const pointsResult = applyMockOrderPoints(request, body, body.expected_subtotal ?? 0)
    if (pointsResult instanceof Response) return pointsResult
    // 3. 注文 ID を作り、前回の注文の確認で返せるよう購入 ID と対応させて覚える
    /** 作った注文 ID */
    const orderId = newMockId('order')
    if (body.checkout_id) mockCompletedCheckouts[body.checkout_id] = orderId
    // 4. 会員のトークンが付いていれば、その会員の購入履歴に入れる（無効ならゲストの注文のまま）
    recordMockMemberOrder(request, orderId, (body.expected_subtotal ?? 0) + (body.expected_shipping_fee ?? 0))
    return HttpResponse.json(pointsResult ? { order_id: orderId, ...pointsResult, total: (body.expected_subtotal ?? 0) - pointsResult.points_used + (body.expected_shipping_fee ?? 0) } : { order_id: orderId })
  }),

  // 前回の注文の状況の確認（新しい決済は始めない）。この購入 ID の注文がモックで成功していれば注文 ID、無ければ 404 no_pending_order
  http.post('/api/orders/recover', async ({ request }) => {
    /** 画面から送られた購入 ID */
    const body = (await request.json()) as { checkout_id?: string }
    /** その購入 ID で完了した注文 ID（無ければ undefined） */
    const orderId = body.checkout_id ? mockCompletedCheckouts[body.checkout_id] : undefined
    if (!orderId) {
      return HttpResponse.json(
        { detail: { code: 'no_pending_order', message: '確認できる注文はありません。' } },
        { status: 404 },
      )
    }
    return HttpResponse.json({ order_id: orderId })
  }),

  // 注文の一覧（管理画面。空）
  http.get('/api/orders', () => {
    return HttpResponse.json([])
  }),

  // 注文 1 件・注文の状態の変更（モックには注文が無いので 404）
  http.get('/api/orders/:id', () => notFound()),
  // 状態の変更。cancelled は専用の POST /api/orders/{id}/cancel だけで行うので 400（本物と同じ）。それ以外はモックに注文が無いので 404
  http.patch('/api/orders/:id', async ({ request }) => {
    /** 送られた内容 */
    const body = (await request.json().catch(() => ({}))) as { status?: string; tracking_numbers?: string[] }
    // 追跡番号の検証（本物と同じ上限。10 件・1 件 30 文字。422 の detail 配列）
    if (Array.isArray(body.tracking_numbers)) {
      /** 空白除去・空要素除去・重複まとめのあと */
      const nums = [...new Set(body.tracking_numbers.map((n) => String(n).trim()).filter((n) => n !== ''))]
      if (nums.length > 10) return HttpResponse.json({ detail: [{ type: 'value_error', loc: ['body', 'tracking_numbers'], msg: 'Value error, 追跡番号は 10 件までです' }] }, { status: 422 })
      if (nums.some((n) => n.length > 30)) return HttpResponse.json({ detail: [{ type: 'value_error', loc: ['body', 'tracking_numbers'], msg: 'Value error, 追跡番号は 1 件 30 文字までです' }] }, { status: 422 })
    }
    if (body.status === 'cancelled') return HttpResponse.json({ detail: 'キャンセルは専用のボタンから行ってください。' }, { status: 400 })
    return notFound()
  }),
  // 注文のキャンセル（専用。モックには注文が無いので 404）
  http.post('/api/orders/:id/cancel', () => notFound()),
]
