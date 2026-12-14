import type { ShippingTableResponse, ShippingFeesResponse, ShippingRatesResponse, ShippingRatesSaveBody } from '../apiTypes'

/** JSON API 呼び出しを受け取り、送料領域の API 操作を組み立てる型 */
type JsonRequest = <T>(path: string, options?: RequestInit) => Promise<T>

/**
 * 送料領域の API 操作を作成する。通信は api.ts の共通関数へ委ねる。
 * 1. 送料取得と都道府県一覧のどちらも認証不要の request を使う
 * 2. 既存の URL・GET メソッド・応答型を保って操作を返す
 * @param request - 認証不要の共通 JSON リクエスト
 * @param authRequest - 認証付きの共通 JSON リクエスト（管理画面の送料設定で使う）
 * @returns api.shipping として公開する送料操作
 */
export function createShippingApi(request: JsonRequest, authRequest: JsonRequest) {
  return {
    /**
     * 指定した都道府県の送料を取得する。
     * @param prefecture - 送料を調べる都道府県名
     * @returns 送料の金額
     */
    getRate: (prefecture: string) =>
      request<{ fee: number }>(`/shipping/rate?prefecture=${encodeURIComponent(prefecture)}`),
    /**
     * 指定した都道府県の、全サイズの送料を取得する（購入画面の送料の計算に使う）。
     * 未対応の都道府県は 400、障害は 503。
     * @param prefecture - お届け先の都道府県名
     * @returns 都道府県名と、サイズ（文字列）→ 送料の表
     */
    getFees: (prefecture: string) =>
      request<ShippingFeesResponse>(`/shipping/fees?prefecture=${encodeURIComponent(prefecture)}`),
    /**
     * 公開ページ「送料表」用に、全サイズ × 47 都道府県の送料とサイズの目安を取得する（認証不要。障害時は 503）。
     * @returns サイズ一覧・送料の一覧・サイズごとの目安
     */
    getTable: () => request<ShippingTableResponse>('/shipping/table'),
    /**
     * 送料設定がある都道府県の一覧を取得する。
     * @returns 都道府県名の一覧
     */
    getPrefectures: () => request<string[]>('/shipping/prefectures'),
    /**
     * 管理画面用に、全サイズ × 47 都道府県の送料の一覧を取得する（要ログイン）。
     * @returns サイズ一覧・サイズと都道府県ごとの送料の一覧・版（障害時は 503）
     */
    listRates: () => authRequest<ShippingRatesResponse>('/shipping/rates'),
    /**
     * 全サイズ × 47 都道府県の送料（376 件）を保存する（要ログイン）。検証エラーは 422、保存失敗は 500。
     * @param body - 保存する送料の一覧（376 件すべて）と、取得時に受け取った版（古いと 409）
     * @returns 保存後の送料の一覧と新しい版
     */
    saveRates: (body: ShippingRatesSaveBody) =>
      authRequest<ShippingRatesResponse>('/shipping/rates', { method: 'PUT', body: JSON.stringify(body) }),
  }
}
