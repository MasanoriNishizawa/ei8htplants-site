// イベントの応募のモックの API（一覧・登録・更新・削除・出店・落選・応募中に戻す）を担当する
import { http, HttpResponse } from 'msw'
import { newMockId, store } from '../state'
import { notFound, nowIso } from './common'
import { allEvents, toMockEvent } from './eventHelpers'
import type { Event, EventApplication, EventApplicationBody } from '../../lib/api/api'

/**
 * 応募の入力から応募レコードを作る（空文字は null にする）
 * @param id - 応募の ID
 * @param body - 送られた入力
 * @param status - 状態
 * @param eventId - 結びついたイベントの ID
 * @returns 応募
 */
function toMockApplication(id: string, body: EventApplicationBody, status: EventApplication['status'], eventId: string | null): EventApplication {
  return {
    id,
    name: body.name,
    start_date: body.start_date,
    end_date: body.end_date || null,
    time: body.time || null,
    location: body.location,
    address: body.address || null,
    booth_fee: body.booth_fee ?? null,
    booth_size: body.booth_size || null,
    brands: body.brands ?? [],
    official_url: body.official_url || null,
    apply_deadline: body.apply_deadline || null,
    result_date: body.result_date || null,
    notes: body.notes || null,
    status,
    event_id: eventId,
    created_at: nowIso(),
    updated_at: nowIso(),
  }
}

/**
 * 応募の状態を変える（落選・応募中に戻す）。今の状態が from でなければ 409
 * @param id - 応募の ID
 * @param from - 変えられる今の状態
 * @param to - 変更後の状態
 * @returns 更新後の応募、または失敗の応答
 */
function changeMockApplication(id: string, from: EventApplication['status'], to: EventApplication['status']): Response {
  const idx = store.applications.findIndex((a) => a.id === id)
  if (idx < 0) return notFound()
  if (store.applications[idx].status !== from) return HttpResponse.json({ detail: '今の状態ではこの操作はできません' }, { status: 409 })
  store.applications[idx] = { ...store.applications[idx], status: to }
  return HttpResponse.json(store.applications[idx])
}

/** イベントの応募のハンドラー */
export const eventApplicationHandlers = [
  // イベントの応募の一覧（?status= で絞り込み。開始日の新しい順）
  http.get('/api/event-applications', ({ request }) => {
    // 絞り込む状態（無ければ全件）
    const status = new URL(request.url).searchParams.get('status')
    return HttpResponse.json(
      store.applications
        .filter((a) => !status || a.status === status)
        .sort((a, b) => b.start_date.localeCompare(a.start_date)),
    )
  }),

  // 応募の登録（必須項目が空なら 422。応募中で作る）
  http.post('/api/event-applications', async ({ request }) => {
    // 送られた応募の入力
    const body = (await request.json()) as EventApplicationBody
    if (!body.name || !body.start_date || !body.location) return HttpResponse.json({ detail: '必須項目が空です' }, { status: 422 })
    const created = toMockApplication(newMockId('app'), body, 'applied', null)
    store.applications.push(created)
    return HttpResponse.json(created)
  }),

  // 応募の更新（状態とイベント ID は変えない）
  http.put('/api/event-applications/:id', async ({ params, request }) => {
    const idx = store.applications.findIndex((a) => a.id === params.id)
    if (idx < 0) return notFound()
    const body = (await request.json()) as EventApplicationBody
    const old = store.applications[idx]
    store.applications[idx] = toMockApplication(old.id, body, old.status, old.event_id)
    return HttpResponse.json(store.applications[idx])
  }),

  // 応募の削除
  http.delete('/api/event-applications/:id', ({ params }) => {
    if (!store.applications.some((a) => a.id === params.id)) return notFound()
    store.applications = store.applications.filter((a) => a.id !== params.id)
    return HttpResponse.json({ ok: true })
  }),

  // 出店にする（応募中だけ。非公開のイベントを作り、応募に結びつける。それ以外は 409）
  http.post('/api/event-applications/:id/accept', ({ params }) => {
    const idx = store.applications.findIndex((a) => a.id === params.id)
    if (idx < 0) return notFound()
    const app = store.applications[idx]
    if (app.status !== 'applied') return HttpResponse.json({ detail: '応募中の応募だけ操作できます' }, { status: 409 })
    // 応募の内容から作る非公開のイベント
    const created: Event = {
      ...toMockEvent(newMockId('event'), {
        name: app.name, start_date: app.start_date, end_date: app.end_date ?? undefined, time: app.time ?? undefined,
        location: app.location, address: app.address ?? undefined, official_url: app.official_url ?? undefined,
        brands: app.brands, has_workshop: false, ws_requires_reservation: false, image_urls: [], is_published: false,
      }),
      display_order: allEvents().length,
    }
    store.createdEvents.push(created)
    store.applications[idx] = { ...app, status: 'accepted', event_id: created.id }
    return HttpResponse.json({ application_id: app.id, event_id: created.id, application: store.applications[idx] })
  }),

  // 落選にする（応募中だけ）
  http.post('/api/event-applications/:id/reject', ({ params }) => changeMockApplication(params.id as string, 'applied', 'rejected')),

  // 応募中に戻す（落選だけ）
  http.post('/api/event-applications/:id/reopen', ({ params }) => changeMockApplication(params.id as string, 'rejected', 'applied')),
]
