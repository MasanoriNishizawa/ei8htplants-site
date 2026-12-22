import type { VenueGrantBody, VenueGrantList, VenueGrantResult, VenueResolveResult, VenueRevokeResult } from '../apiTypes'

/** 管理用の認証付き JSON API 呼び出しを受け取る型 */
type AuthJsonRequest = <T>(path: string, options?: RequestInit) => Promise<T>

/**
 * 会場でのポイント付与の API 操作を作成する（管理者のみ）。
 * QR のトークンは URL に載せず、必ず本文で送る（アクセスログに残さないため）
 * @param authRequest - 管理用の認証付き JSON リクエスト
 * @returns api.venuePoints として公開する操作
 */
export function createVenuePointsApi(authRequest: AuthJsonRequest) {
  return {
    /**
     * 会員証の QR を確認する（トークンは消費しない）
     * @param token - QR から読み取ったトークン
     * @returns 確認用の表示と付与率
     */
    resolve: (token: string) =>
      authRequest<VenueResolveResult>('/admin/venue-points/resolve', { method: 'POST', body: JSON.stringify({ token }) }),
    /**
     * ポイントを付与する（同じ operation_id の再送は二重にならない）
     * @param body - トークン・金額・期待ポイント・operation_id
     * @returns 付与の結果
     */
    grant: (body: VenueGrantBody) =>
      authRequest<VenueGrantResult>('/admin/venue-points/grant', { method: 'POST', body: JSON.stringify(body) }),
    /**
     * 付与を取り消す（付与から 24 時間以内）
     * @param grantId - 付与の記録の ID
     * @param reason - 理由（1〜200 文字）
     * @returns 取り消しの結果
     */
    revoke: (grantId: string, reason: string) =>
      authRequest<VenueRevokeResult>(`/admin/venue-points/${encodeURIComponent(grantId)}/revoke`, { method: 'POST', body: JSON.stringify({ reason }) }),
    /**
     * 付与の一覧を取得する（新しい順・20 件ずつ）
     * @param page - ページ番号（1 から）
     * @returns 1 ページ分の付与
     */
    list: (page: number) =>
      authRequest<VenueGrantList>(`/admin/venue-points?page=${encodeURIComponent(String(page))}`),
  }
}
