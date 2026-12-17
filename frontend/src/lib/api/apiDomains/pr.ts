import type {
  PrGenerateBody, PrGenerateResult, PrMakeArticleResult, PrProposal, PrProposalEditBody,
  PrProposalFilter, PrRun, PrStatusInfo,
} from '../apiTypes'

/** 認証付き JSON API 呼び出しを受け取る型 */
type AuthJsonRequest = <T>(path: string, options?: RequestInit) => Promise<T>

/**
 * 広報部エージェントの API 操作を作成する（すべて管理者のみ）。通信と認証は api.ts の共通関数へ委ねる。
 * @param authRequest - 認証付きの共通 JSON リクエスト
 * @returns api.pr として公開する広報の操作
 */
export function createPrApi(authRequest: AuthJsonRequest) {
  return {
    /**
     * 提案の一覧を取得する（最大 200 件）。
     * 1. 指定された条件だけをクエリにする
     * 2. 認証付きで GET する
     * @param filter - 絞り込み条件
     * @returns 提案の配列
     */
    listProposals: (filter: PrProposalFilter = {}) => {
      // 1. 値のある条件だけを並べる
      /** 送るクエリ */
      const query = new URLSearchParams()
      if (filter.status) query.set('status', filter.status)
      if (filter.brand) query.set('brand', filter.brand)
      if (filter.channel) query.set('channel', filter.channel)
      if (filter.date) query.set('date', filter.date)
      /** クエリ文字列（条件が無ければ空） */
      const qs = query.toString()
      // 2. 取得
      return authRequest<PrProposal[]>(`/pr/proposals${qs ? `?${qs}` : ''}`)
    },
    /**
     * 提案の題・本文・ハッシュタグを編集する。
     * @param id - 提案の ID
     * @param body - 変える項目（1 つ以上）
     * @returns 更新後の提案
     */
    editProposal: (id: string, body: PrProposalEditBody) =>
      authRequest<PrProposal>(`/pr/proposals/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(body) }),
    /**
     * 提案を採用済み（投稿した）にする。
     * @param id - 提案の ID
     * @returns 更新後の提案
     */
    adoptProposal: (id: string) =>
      authRequest<PrProposal>(`/pr/proposals/${encodeURIComponent(id)}/adopt`, { method: 'POST' }),
    /**
     * 提案を却下する。
     * @param id - 提案の ID
     * @param reason - 却下の理由（任意。200 字まで）
     * @returns 更新後の提案
     */
    rejectProposal: (id: string, reason?: string) =>
      authRequest<PrProposal>(`/pr/proposals/${encodeURIComponent(id)}/reject`, {
        method: 'POST',
        body: JSON.stringify(reason ? { reason } : {}),
      }),
    /**
     * 記事の提案から、記事管理に非公開の下書きを作る。
     * @param id - 記事の提案の ID
     * @returns 記事 ID と、今回新しく作ったか
     */
    makeArticle: (id: string) =>
      authRequest<PrMakeArticleResult>(`/pr/proposals/${encodeURIComponent(id)}/make-article`, { method: 'POST' }),
    /**
     * 提案を今すぐ作らせる（数十秒かかる）。
     * @param body - request_id（再送は同じ値）・ブランド・記事を作るか
     * @returns 生成の結果
     */
    generate: (body: PrGenerateBody) =>
      authRequest<PrGenerateResult>('/pr/generate', { method: 'POST', body: JSON.stringify(body) }),
    /**
     * 実行の履歴（最新 30 件）を取得する。
     * @returns 実行の配列
     */
    listRuns: () => authRequest<PrRun[]>('/pr/runs'),
    /**
     * 広報の状態（鍵の設定・今月の呼び出し回数・今日の残りなど）を取得する。
     * @returns 状態
     */
    status: () => authRequest<PrStatusInfo>('/pr/status'),
  }
}
