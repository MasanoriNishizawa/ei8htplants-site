import type { FulfillmentDateEntry, FulfillmentDatePayload, FulfillmentDateResult, Order, OrderCancelResult, OrderCreateResult, OrderDetail, OrderPayload, OrderRecoverPayload } from '../apiTypes'

/** 認証不要の JSON API 呼び出しを受け取る型 */
type JsonRequest = <T>(path: string, options?: RequestInit) => Promise<T>

/** 認証付き JSON API 呼び出しを受け取る型 */
type AuthJsonRequest = <T>(path: string, options?: RequestInit) => Promise<T>

/**
 * 注文領域の API 操作を作成する。通信と認証は api.ts の共通関数へ委ねる。
 * 1. 注文確定（create）と前回の注文の状況の確認（recover）は認証不要の request、それ以外の注文管理操作は authRequest を使う
 * 2. 既存の URL・HTTP メソッド・JSON 本文・応答型を保って操作を返す
 * @param request - 認証不要の共通 JSON リクエスト
 * @param authRequest - 認証付きの共通 JSON リクエスト
 * @returns api.orders として公開する注文操作
 */
export function createOrdersApi(request: JsonRequest, authRequest: AuthJsonRequest) {
  return {
    /**
     * 公開サイトから注文を確定する。
     * 1. 注文内容を既存どおり JSON 文字列にする
     * 2. 会員のアクセストークンが渡されたときだけ Authorization に付ける（ゲストの注文では付けない。
     *    管理用のトークンは付けない）。サーバーはトークンが無効・期限切れ・未確認でもゲストとして注文を通す
     * 3. POST /orders を呼び出し、注文 ID を返す
     * @param body - 決済トークンと配送先を含む注文内容
     * @param memberAccessToken - ログイン中の会員として注文するときの、確認に使った会員のアクセストークン（省略時はゲスト）
     * @returns 作成された注文の ID
     */
    create: (body: OrderPayload, memberAccessToken?: string) =>
      request<OrderCreateResult>('/orders', {
        method: 'POST',
        body: JSON.stringify(body),
        ...(memberAccessToken ? { headers: { Authorization: `Bearer ${memberAccessToken}` } } : {}),
      }),
    /**
     * 前回の注文の状況を確認する（送料の読み込みに失敗していても使える）。
     * サーバーは新しい決済を始めず、保存済みの購入 ID の注文が完了していれば注文 ID を返す。
     * 1. 購入 ID だけを JSON にする
     * 2. 認証不要で POST /orders/recover を呼び出す
     *    （確認できる注文が無いと 404 detail.code: no_pending_order、処理中は 429、結果不明は 502 など）
     * @param checkoutId - この端末に保存済みの購入 ID
     * @returns 確認できた注文の ID（POST /orders の成功と同じ形）
     */
    recover: (checkoutId: string) =>
      request<OrderCreateResult>('/orders/recover', {
        method: 'POST',
        body: JSON.stringify({ checkout_id: checkoutId } satisfies OrderRecoverPayload),
      }),
    /** 配達日・引渡日の現在値と訂正履歴を取得する。 @param id - 注文 ID @returns 記録 */
    getFulfillmentDate: (id: string) => authRequest<FulfillmentDateResult>(`/orders/${encodeURIComponent(id)}/fulfillment-date`),
    /** 配達日・引渡日を版と操作 ID 付きで記録する。 @param id - 注文 ID @param body - 日付と版 @returns 更新後の記録 */
    saveFulfillmentDate: (id: string, body: FulfillmentDatePayload) => authRequest<FulfillmentDateEntry>(`/orders/${encodeURIComponent(id)}/fulfillment-date`, { method: 'PUT', body: JSON.stringify(body) }),
    /** 発送後に実際の着払い送料を通知する（注文 ID は encodeURIComponent してパスに入れる）。
     * @param id - 注文 ID
     * @param fee - 実際の送料（円）
     * @returns 通知結果
     */
    notifyCodShipping: (id: string, fee: number) =>
      authRequest<Order>(`/orders/${encodeURIComponent(id)}/cod-shipping-notification`, { method: 'POST', body: JSON.stringify({ fee }) }),
    /**
     * 管理画面から注文一覧を取得する。
     * 1. 認証付きで GET /orders を呼び出す
     * @returns 注文一覧
     */
    list: () => authRequest<Order[]>('/orders'),
    /**
     * 管理画面から注文を明細つきで取得する。
     * 1. 受け取った注文 ID を encodeURIComponent して URL に入れる（区切り文字で別の API のパスにならないように）
     * 2. 認証付きで注文詳細を取得する
     * @param id - 取得する注文の ID
     * @returns 注文と明細
     */
    get: (id: string) => authRequest<OrderDetail>(`/orders/${encodeURIComponent(id)}`),
    /**
     * 管理画面から注文の状態と配送情報を更新する。
     * 1. 受け取った注文 ID を encodeURIComponent して URL に入れる（区切り文字で別の API のパスにならないように）
     * 2. status・carrier・tracking_number を既存どおり JSON 化して認証付き PATCH を送る
     *    trackingNumber が undefined の場合は JSON.stringify により従来どおり本文から省かれる
     * @param id - 更新する注文の ID
     * @param status - 更新後の注文状態
     * @param carrier - 配送業者（省略可）
     * @param trackingNumber - 追跡番号（省略可）
     * @returns 更新された注文
     */
    /**
     * 注文をキャンセルする専用の API（管理者のみ）。付与したポイントの取り消しと、使われたポイントの返却を 1 回で行う。
     * Square の返金はしない（返金は Square の管理画面で別に行う）。status の PATCH では cancelled にできない
     * @param id - キャンセルする注文の ID
     * @returns キャンセルの結果（取り消した付与ポイントと返却した使用ポイント）
     */
    cancel: (id: string) => authRequest<OrderCancelResult>(`/orders/${encodeURIComponent(id)}/cancel`, { method: 'POST' }),
    updateStatus: (id: string, status: string, carrier?: string, trackingNumber?: string) =>
      authRequest<Order>(`/orders/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ status, carrier, tracking_number: trackingNumber }) }),
  }
}
