/** 認証付き JSON API 呼び出しを受け取る型 */
type AuthJsonRequest = <T>(path: string, options?: RequestInit) => Promise<T>

/** 管理者の確認 API（GET /api/admin/me）の成功応答 */
export interface AdminMeResponse {
  /** 管理者として確認できたとき true */
  ok: boolean
}

/**
 * 管理者かどうかの確認 API を作成する。通信と認証は api.ts の共通関数へ委ねる。
 * 1. 認証付きの authRequest で /admin/me を呼ぶ
 * 2. 失敗は ApiError（401: トークンが無い・無効 / 403: 管理者でない会員 / それ以外: サーバーの失敗）で投げられる。
 *    トークンがそもそも取れないときは Error('401 Unauthorized') が投げられる
 * @param authRequest - 認証付きの共通 JSON リクエスト
 * @returns api.admin として公開する管理者確認の操作
 */
export function createAdminApi(authRequest: AuthJsonRequest) {
  return {
    /**
     * 今ログインしているアカウントが管理者かをサーバーに確かめる。
     * accessToken を渡すと、api.ts が別に getSession() で取るトークンではなく、そのトークンで確かめる
     * （確認の対象ユーザーとトークンを同じセッションから取るため。別タブでアカウントが切り替わっても取り違えない）。
     * @param accessToken - 確認の対象ユーザーのセッションから取ったアクセストークン（省略時は現在のセッションのもの）
     * @returns 管理者なら { ok: true }（管理者でなければ 403 の ApiError を投げる）
     */
    me: (accessToken?: string) =>
      authRequest<AdminMeResponse>('/admin/me', accessToken ? { headers: { Authorization: `Bearer ${accessToken}` } } : undefined),
  }
}
