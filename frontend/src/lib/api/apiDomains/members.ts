import type {
  AdminMemberDeletionRetryResult, AdminMemberDeletions, AdminMemberDetail, AdminMemberList, AdminMemberSearchBody,
  MemberPoints, MemberPointHistory, AdminMemberPoints, AdminPointHistory, AdminPointAdjustBody, AdminPointAdjustResult,
  PointSettings, AdminPointsSummary, PointSettingsUpdate, PointSettingsUpdateResult, MemberCardToken, MemberCardTokenBody, MemberOrderDetail, MemberOrderList, MemberProfile, MemberProfilePatch, MemberWithdrawResult,
} from '../apiTypes'

/**
 * 会員用の JSON API 呼び出しを受け取る型。
 * accessToken を渡すとそのトークンで送り、省略すると会員用クライアントの今のセッションのトークンで送る
 */
type MemberJsonRequest = <T>(path: string, options?: RequestInit, accessToken?: string) => Promise<T>

/** 管理用の認証付き JSON API 呼び出しを受け取る型 */
type AuthJsonRequest = <T>(path: string, options?: RequestInit) => Promise<T>

/**
 * 会員（お客様）の API 操作を作成する。通信は api.ts の memberRequest（会員用クライアントのトークン）に委ねる。
 * 管理用の authRequest とは混ぜない（管理者のトークンを会員 API に送らない）
 * @param memberRequest - 会員用のトークンを付ける JSON リクエスト
 * @returns api.members として公開する会員の操作
 */
export function createMembersApi(memberRequest: MemberJsonRequest) {
  return {
    /**
     * 会員登録を確定する（members の行を作る）。メール確認のあと最初に呼ぶ。再実行してよい。
     * accessToken を渡すとそのトークンで送る（メール確認の画面で、リンクのトークンで得た会員として確定するため）
     * @param accessToken - 送るアクセストークン（省略時は会員用クライアントの今のセッションのもの）
     * @returns 会員情報（退会済みなら 409 member_withdrawn）
     */
    initialize: (accessToken?: string) => memberRequest<MemberProfile>('/members/me/initialize', { method: 'POST' }, accessToken),
    /**
     * 本人の会員情報を取得する
     * @returns 会員情報（members の行が無ければ 403 member_not_initialized）
     */
    me: () => memberRequest<MemberProfile>('/members/me'),
    /** 本人のポイント残高を指定セッションで取得する。
     * @param accessToken - 表示中の会員のアクセストークン
     * @returns 残高と有効期限
     */
    points: (accessToken: string) => memberRequest<MemberPoints>('/members/me/points', undefined, accessToken),
    /**
     * 本人のポイント履歴を取得する（20 件ずつ・新しい順）
     * @param page - ページ番号（1 から）
     * @param accessToken - 表示中の会員のアクセストークン（省略時は今のセッションのもの）
     * @returns 1 ページ分の履歴
     */
    pointHistory: (page: number, accessToken?: string) =>
      memberRequest<MemberPointHistory>(`/members/me/points/history?page=${encodeURIComponent(String(page))}`, undefined, accessToken),
    /**
     * 本人の会員情報を更新する（送った項目だけ。空文字は消す）。
     * accessToken を渡すとそのトークンで送る（保存の直前に会員を確かめたセッションのトークンで送り、別の会員に送らないため）
     * @param body - 更新する項目と expected_updated_at
     * @param accessToken - 確かめたセッションのアクセストークン（省略時は今のセッションのもの）
     * @returns 更新後の会員情報（別の画面で先に更新されていれば 409 member_conflict）
     */
    update: (body: MemberProfilePatch, accessToken?: string) =>
      memberRequest<MemberProfile>('/members/me', { method: 'PATCH', body: JSON.stringify(body) }, accessToken),
    /**
     * 購入履歴の一覧を取得する（新しい順・1 ページ 20 件）
     * @param page - ページ番号（1 から）
     * @returns 1 ページ分の購入履歴
     */
    orders: (page: number) => memberRequest<MemberOrderList>(`/members/me/orders?page=${encodeURIComponent(String(page))}`),
    /**
     * 購入履歴の詳細を取得する（本人の注文だけ。他人の注文・無い注文は 404 order_not_found）
     * @param orderId - 注文 ID（パスに入れるので encodeURIComponent する）
     * @returns 注文の詳細
     */
    order: (orderId: string) => memberRequest<MemberOrderDetail>(`/members/me/orders/${encodeURIComponent(orderId)}`),
    /**
     * 会員証 QR の一時トークンを発行する（付与のみは有効期限 5 分、ポイントの使用つきは 2 分。1 分 6 回まで。
     * 退会済みは 403 member_withdrawn。使うポイントが正しくなければ 400 invalid_use_points、
     * 残高が足りなければ 409 insufficient_balance、ポイント機能が停止中なら 409 points_disabled）
     * @param usePoints - 会場で使うポイント（0 なら付与のみ。100 の倍数。省略は 0）
     * @returns トークン・有効期限・結びついた使用ポイント
     */
    issueCardToken: (usePoints = 0) => {
      /** 送る本文（使うポイントを QR に結びつける） */
      const body: MemberCardTokenBody = { use_points: usePoints }
      return memberRequest<MemberCardToken>('/members/me/card-token', { method: 'POST', body: JSON.stringify(body) })
    },
    /**
     * 退会する。直前にパスワードでログインし直した新しいトークンを渡す（古いトークンでは 403 reauth_required）
     * @param freshAccessToken - ログインし直したセッションのアクセストークン
     * @returns 退会の結果
     */
    withdraw: (freshAccessToken: string) =>
      memberRequest<MemberWithdrawResult>('/members/me/withdraw', { method: 'POST' }, freshAccessToken),
  }
}

/**
 * 管理画面の会員の API 操作を作成する。通信は既存の authRequest（管理用のトークン）に委ねる
 * @param authRequest - 管理用の認証付き JSON リクエスト
 * @returns api.adminMembers として公開する操作
 */
export function createAdminMembersApi(authRequest: AuthJsonRequest) {
  return {
    /**
     * 会員一覧を検索する（検索語をアクセスログに残さないよう POST の本文で送る）
     * @param body - 検索語とページ番号
     * @returns 1 ページ分の会員
     */
    search: (body: AdminMemberSearchBody) =>
      authRequest<AdminMemberList>('/admin/members/search', { method: 'POST', body: JSON.stringify(body) }),
    /**
     * 会員 1 人の情報と注文の一覧を取得する
     * @param userId - 会員のユーザー ID
     * @returns 会員情報と注文
     */
    get: (userId: string) => authRequest<AdminMemberDetail>(`/admin/members/${encodeURIComponent(userId)}`),
    /** 管理者が指定した会員のポイント残高を取得する。
     * @param userId - 対象会員 ID
     * @returns 残高と有効期限
     */
    points: (userId: string) => authRequest<AdminMemberPoints>(`/admin/members/${encodeURIComponent(userId)}/points`),
    /**
     * 会員のポイント履歴を取得する（理由・操作した管理者つき。20 件ずつ・新しい順）
     * @param userId - 対象会員 ID
     * @param page - ページ番号（1 から）
     * @returns 1 ページ分の履歴
     */
    pointHistory: (userId: string, page: number) =>
      authRequest<AdminPointHistory>(`/admin/members/${encodeURIComponent(userId)}/points/history?page=${encodeURIComponent(String(page))}`),
    /**
     * ポイントを手動で調整する（増減。理由必須。同じ operation_id の再送は二重にならない）
     * @param userId - 対象会員 ID
     * @param body - 増減・理由・operation_id
     * @returns 結果（applied か duplicate）と反映後の残高
     */
    adjustPoints: (userId: string, body: AdminPointAdjustBody) =>
      authRequest<AdminPointAdjustResult>(`/admin/members/${encodeURIComponent(userId)}/points/adjust`, { method: 'POST', body: JSON.stringify(body) }),
    /**
     * 退会で Supabase Auth のユーザー削除が済んでいない件数を取得する
     * @returns 件数
     */
    pendingDeletions: () => authRequest<AdminMemberDeletions>('/admin/members/deletions'),
    /**
     * 退会の削除を再試行する
     * @returns 再試行の結果
     */
    retryDeletions: () => authRequest<AdminMemberDeletionRetryResult>('/admin/members/deletions/retry', { method: 'POST' }),
  }
}

/**
 * 管理画面のポイント設定の API 操作を作成する（管理者のみ）
 * @param authRequest - 管理用の認証付き JSON リクエスト
 * @returns api.adminPoints として公開する操作
 */
export function createAdminPointsApi(authRequest: AuthJsonRequest) {
  return {
    /** ポイント設定（付与率・スイッチ・確保したままの件数・変更履歴）を取得する。 @returns 設定 */
    getSettings: () => authRequest<PointSettings>('/admin/points/settings'),
    /** ポイントの概要（残高の合計・期限が近い分・会場付与・マイナスの会員数）を取得する。 @returns 概要 */
    getSummary: () => authRequest<AdminPointsSummary>('/admin/points/summary'),
    /**
     * ポイント設定を更新する（付与率とスイッチは、少なくとも 1 つ送る）
     * @param body - 付与率（0〜1000）とスイッチ
     * @returns 更新後の設定と、OFF にしたときの警告
     */
    updateSettings: (body: PointSettingsUpdate) =>
      authRequest<PointSettingsUpdateResult>('/admin/points/settings', { method: 'PUT', body: JSON.stringify(body) }),
  }
}

/**
 * ポイント機能の公開の状態の API 操作を作成する（認証不要）。
 * ログインしていない人にも「ログインするとポイントが貯まります」を出してよいか（スイッチが ON か）を知るために使う。
 * 注意: backend にはまだ無い API（GET /api/points/status）を呼ぶ。無い間は 404 になり、画面は案内を出さない
 * @param request - 認証不要の共通 JSON リクエスト
 * @returns api.pointsPublic として公開する操作
 */
export function createPointsPublicApi(request: AuthJsonRequest) {
  return {
    /** ポイント機能のスイッチと付与率を取得する。 @returns スイッチと付与率（100 = 1%） */
    status: () => request<{ enabled: boolean; rate_bp: number }>('/points/status'),
  }
}
