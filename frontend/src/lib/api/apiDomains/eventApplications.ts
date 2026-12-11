import type {
  EventApplication,
  EventApplicationAcceptResult,
  EventApplicationBody,
  EventApplicationStatus,
} from '../apiTypes'

/** 認証付き JSON API 呼び出しを受け取る型 */
type JsonRequest = <T>(path: string, options?: RequestInit) => Promise<T>

/**
 * イベントの応募（管理画面「応募一覧」）の API 操作を作成する。すべて管理者のみ。
 * @param authRequest - 認証付きの共通 JSON リクエスト
 * @returns api.eventApplications として公開する操作
 */
export function createEventApplicationsApi(authRequest: JsonRequest) {
  return {
    /** 応募の一覧を開始日の新しい順で取る（status で絞り込める） */
    list: (status?: EventApplicationStatus) =>
      authRequest<EventApplication[]>(`/event-applications${status ? `?status=${status}` : ''}`),
    /** 応募を登録する */
    create: (body: EventApplicationBody) =>
      authRequest<EventApplication>('/event-applications', { method: 'POST', body: JSON.stringify(body) }),
    /** 応募を更新する */
    update: (id: string, body: EventApplicationBody) =>
      authRequest<EventApplication>(`/event-applications/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
    /** 応募を削除する */
    delete: (id: string) =>
      authRequest<{ ok: boolean }>(`/event-applications/${id}`, { method: 'DELETE' }),
    /** 出店にする（非公開のイベントが作られる） */
    accept: (id: string) =>
      authRequest<EventApplicationAcceptResult>(`/event-applications/${id}/accept`, { method: 'POST' }),
    /** 落選にする */
    reject: (id: string) =>
      authRequest<EventApplication>(`/event-applications/${id}/reject`, { method: 'POST' }),
    /** 落選を応募中に戻す */
    reopen: (id: string) =>
      authRequest<EventApplication>(`/event-applications/${id}/reopen`, { method: 'POST' }),
  }
}
