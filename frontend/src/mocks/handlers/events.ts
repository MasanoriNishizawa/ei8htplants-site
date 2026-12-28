// イベントのモックの API（一覧・1 件・作成・更新・削除・ページの中身・収支・WS の時間枠・管理情報）を担当する
import { http, HttpResponse } from 'msw'
import { MOCK_ADMIN_DASHBOARD, MOCK_ADMIN_INFO, MOCK_FINANCES } from '../data'
import { newMockId, savedAdminInfo, savedFinances, store } from '../state'
import { notFound } from './common'
import { allEvents, applySessions, saveMockEvent, sessionsForDate, toMockEvent } from './eventHelpers'
import type { Event, EventAdminInfo, EventBody, EventFinances, PageContent, WsSessionInput } from '../../lib/api/api'

/**
 * 収支が未登録のイベントで返す既定値。本番（backend/app/routes/events.py の FinanceBody の既定値）と同じ。
 * ガソリン単価の既定値も本番の DEFAULT_GAS_PRICE（170 円/L）にそろえる
 */
const FINANCE_DEFAULTS: Omit<EventFinances, 'id' | 'event_id' | 'updated_at'> = {
  sales: 0,
  booth_fee: 0,
  distance: 0,
  gas_price: 170,
  expressway_toll: 0,
  accommodation: 0,
  ws_participants: 0,
  payment_flag: false,
  ws_payment_done: false,
  other_expenses: 0,
  other_expenses_note: null,
  notes: null,
}

/** イベントのハンドラー（具体的なパスを :id より前に置く） */
export const eventHandlers = [
  // イベントの一覧。?past=true なら終了したイベントを返す
  http.get('/api/events', ({ request }) => {
    // クエリを含むリクエスト URL
    const url = new URL(request.url)
    // 終了したイベントを求められているか
    const past = url.searchParams.get('past') === 'true'
    // 固定データ（作成・更新・削除を反映）を、終了済みかどうかで分ける
    // 管理者（Authorization ヘッダーあり）以外には非公開のイベントを出さない（本番と同じ）
    const isAdmin = request.headers.has('Authorization')
    return HttpResponse.json(allEvents().filter((e) => e.is_past === past && (isAdmin || e.is_published !== false)))
  }),

  // 全イベントの収支の一覧（管理画面の「収支」用）
  http.get('/api/events/finances', () => {
    return HttpResponse.json(MOCK_FINANCES)
  }),

  // 管理画面ダッシュボード用の管理情報の一覧（出店料の支払い・今後の搬入予定）。
  // /api/events/:id より前に置き、パスの取り違えが起きないようにする
  http.get('/api/events/admin-info/dashboard', () => {
    return HttpResponse.json({ items: MOCK_ADMIN_DASHBOARD })
  }),

  // イベント 1 件。id でも slug でも引ける（イベントページの URL は slug のことがある）。無ければ 404
  http.get('/api/events/:id', ({ params, request }) => {
    // 開催前と終了済みのイベント（作成・更新・削除を反映）をまとめて探す
    const event = allEvents().find(e => e.id === params.id || e.slug === params.id)
    if (!event) return new HttpResponse(null, { status: 404 })
    // 非公開のイベントは管理者（Authorization ヘッダーあり）以外には見つからないものにする
    if (event.is_published === false && !request.headers.has('Authorization')) return new HttpResponse(null, { status: 404 })
    return HttpResponse.json(event)
  }),

  // イベントの作成（本番と同じく、作成したイベントを返す）
  http.post('/api/events', async ({ request }) => {
    // 作成 API に送られたイベント入力
    const body = (await request.json()) as EventBody
    /** 作成したイベント（表示順は末尾） */
    const created = { ...toMockEvent(newMockId('event'), body), display_order: allEvents().length }
    // 時間枠が一緒に送られたら、イベントと一緒に保存する（失敗したらイベントも作らない）
    if (body.sessions) {
      /** 枠の保存の結果 */
      const result = applySessions(created, body.sessions)
      if ('error' in result) return result.error
    }
    store.createdEvents.push(created)
    return HttpResponse.json(created)
  }),

  // イベントの更新（無ければ 404。更新後のイベントを返す）
  http.put('/api/events/:id', async ({ params, request }) => {
    // 更新対象の既存イベント
    const base = allEvents().find((e) => e.id === params.id)
    if (!base) return notFound()
    /** 送られた入力 */
    const body = (await request.json()) as EventBody
    // 入力と既存イベントから作った更新後データ
    const updated = toMockEvent(base.id, body, base)
    // 時間枠が一緒に送られたら、イベントと一緒に保存する（409・422 ならイベントも書き換えない）
    if (body.sessions) {
      /** 枠の保存の結果 */
      const result = applySessions(updated, body.sessions)
      if ('error' in result) return result.error
    }
    saveMockEvent(updated)
    return HttpResponse.json(updated)
  }),

  // イベントの削除（無ければ 404）
  http.delete('/api/events/:id', ({ params }) => {
    // 削除対象を特定するイベント ID
    const id = params.id as string
    if (!allEvents().some((e) => e.id === id)) return notFound()
    store.deletedEventIds.push(id)
    return HttpResponse.json({ ok: true })
  }),

  // イベントページの中身の保存（PATCH /page。本番と同じく保存後のイベントを返す）
  http.patch('/api/events/:id/page', async ({ params, request }) => {
    // ページ本文を保存するイベント
    const base = allEvents().find((e) => e.id === params.id)
    if (!base) return notFound()
    // リクエスト本文に含まれる編集済みページコンテンツ
    const { page_content } = (await request.json()) as { page_content: PageContent }
    // ページ本文を差し替えたイベント
    const updated: Event = { ...base, page_content }
    saveMockEvent(updated)
    return HttpResponse.json(updated)
  }),

  // 収支の取得。このページ読み込み中に保存（PUT）した値があればそれを返す
  http.get('/api/events/:id/finances', ({ params }) => {
    // この実行中に保存されたイベント収支
    const saved = savedFinances[params.id as string]
    if (saved) return HttpResponse.json(saved)
    // 固定データに収支が登録されている場合の値
    const fin = MOCK_FINANCES.find(f => f.event_id === params.id)
    // 未登録なら本番（events.py の get_finances）と同じく、既定値に event_id を付けて返す
    if (!fin) return HttpResponse.json({ event_id: params.id as string, ...FINANCE_DEFAULTS })
    return HttpResponse.json(fin)
  }),

  // 収支の保存。送られた本文に id・event_id を付けて、メモリ上に保持して返す
  // （管理情報ページの保存時に出店料・宿泊費を同期するため呼ばれる）
  http.put('/api/events/:id/finances', async ({ params, request }) => {
    // 収支を保存するイベント ID
    const id = params.id as string
    // 1. 送られた収支の入力項目を受け取る
    const body = (await request.json()) as Record<string, unknown>
    // 2. 既存の id があれば引き継ぎ、無ければモック用の id を付ける
    const existing = savedFinances[id] ?? MOCK_FINANCES.find(f => f.event_id === id)
    // 3. API の応答形式に合わせて識別子を付けた保存データ
    const saved = { ...body, id: existing?.id ?? `fin-${id}`, event_id: id } as unknown as EventFinances
    // 保存データをメモリに保持し、保存後の内容を返す
    savedFinances[id] = saved
    return HttpResponse.json(saved)
  }),

  // WS の時間枠（保存した枠があれば返す。無ければ空）。?date= があれば、その日に使える枠だけ（実施しない日は空）
  http.get('/api/events/:id/sessions', ({ params, request }) => {
    /** イベントの全部の時間枠 */
    const all = store.sessions[params.id as string] ?? []
    /** 絞り込む日付（無ければ全部） */
    const date = new URL(request.url).searchParams.get('date')
    if (!date) return HttpResponse.json(all)
    return HttpResponse.json(sessionsForDate(allEvents().find((e) => e.id === params.id), all, date))
  }),

  // WS の時間枠の保存（本番と同じく、保存後の枠の一覧を返す。id の無い行には新しい id を付ける）
  http.put('/api/events/:id/sessions', async ({ params, request }) => {
    // 時間枠を保存するイベント ID
    const id = params.id as string
    if (!allEvents().some((e) => e.id === id)) return notFound()
    // フォームから送信された時間枠の一覧
    const { sessions } = (await request.json()) as { sessions: WsSessionInput[] }
    /** 保存先のイベント */
    const event = allEvents().find((e) => e.id === id)!
    // イベントの保存と同じ処理で枠を保存する（日付の確かめ・予約の付け替え・409）
    /** 枠の保存の結果 */
    const result = applySessions(event, sessions)
    if ('error' in result) return result.error
    return HttpResponse.json(result.saved)
  }),

  // 管理情報（搬入時間・ホテル・ブース費用等）の取得・保存
  // mock-past-1 だけ出店要項（文章・画像3枚）を持つ管理情報を返し、ほかのイベントは未入力（{}）を返す
  // このページ読み込み中に保存（PUT）した値があればそれを優先して返す
  http.get('/api/events/:id/admin-info', ({ params }) => {
    // 取得対象のイベント ID
    const id = params.id as string
    // 今回の実行中に保存した値を固定の初期値より優先する
    const info = savedAdminInfo[id] ?? MOCK_ADMIN_INFO[id]
    return HttpResponse.json(info ?? {})
  }),

  // 管理情報の保存。送られた本文をメモリ上に保持する（ページを再読み込みすると元に戻る）
  http.put('/api/events/:id/admin-info', async ({ params, request }) => {
    // リクエスト本文をイベント ID に対応づけて保存する
    savedAdminInfo[params.id as string] = (await request.json()) as EventAdminInfo
    return HttpResponse.json({ ok: true })
  }),
]
