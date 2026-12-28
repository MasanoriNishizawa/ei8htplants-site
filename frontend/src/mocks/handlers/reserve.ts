// WS 予約のモックの API（公開ページからの予約・キャンセル、当日参加の登録、管理画面の予約の一覧と状態の変更）を担当する
import { http, HttpResponse } from 'msw'
import { isWorkshopDay, workshopDates } from '../../lib/reserve/wsDates'
import { todayJst } from '../../lib/localDate'
import { newMockId, store } from '../state'
import { notFound, nowIso } from './common'
import { allEvents, sessionsForDate } from './eventHelpers'
import type { Reservation } from '../../lib/api/api'

/** 予約の送信・キャンセル・当日参加のハンドラー */
export const reserveHandlers = [
  // WS 予約の送信（保存はせず成功を返す）。本番と同じく、次のときは 400 にする
  // - 予約不要のワークショップ / 複数日のワークショップで予約日なし / 実施しない日 / その日に枠があるのに枠なし・その日に使えない枠
  http.post('/api/reserve', async ({ request }) => {
    /** 予約フォームから送られた内容 */
    const body = (await request.json()) as { event_id: string; session_id?: string; preferred_date?: string }
    /** 予約するイベント（見つからなければ今までどおり成功を返す） */
    const event = allEvents().find((e) => e.id === body.event_id)
    if (!event || !event.has_workshop) return HttpResponse.json({ ok: true })
    /**
     * 400 の応答を作る
     * @param detail - 案内の文言
     * @returns detail つきの 400 応答
     */
    const bad = (detail: string) => HttpResponse.json({ detail }, { status: 400 })
    if (!event.ws_requires_reservation) return bad('このワークショップは予約不要です。当日会場へお越しください。')
    /** 開催期間の日数 */
    const days = workshopDates({ ...event, ws_dates: null }).length
    if (days > 1 && !body.preferred_date) return bad('予約日を選んでください')
    /** 確かめる予約日（1 日のイベントで省いたら開始日） */
    const day = body.preferred_date || event.start_date
    if (!isWorkshopDay(event, day)) return bad('この日はワークショップを実施していません')
    /** イベントの全部の枠 */
    const allSessions = store.sessions[event.id] ?? []
    /** その日に使える枠 */
    const daySessions = sessionsForDate(event, allSessions, day)
    if (body.session_id) {
      if (daySessions.some((s) => s.id === body.session_id)) return HttpResponse.json({ ok: true })
      return bad(allSessions.some((s) => s.id === body.session_id) ? 'この時間枠は選んだ日には使えません' : 'ワークショップの時間枠が正しくありません')
    }
    if (daySessions.length > 0) return bad('時間枠を選んでください')
    return HttpResponse.json({ ok: true })
  }),

  // 予約のキャンセル（メールのキャンセル ID。モックではいつも成功）
  http.post('/api/reserve/cancel', () => {
    return HttpResponse.json({ ok: true })
  }),

  // 当日参加の予約の登録（管理画面。本番と同じく、作成した予約の行を返す）
  http.post('/api/reserve/walkin', async ({ request }) => {
    // 当日参加の予約フォームから送られた項目
    const body = (await request.json()) as { event_id: string; participants: number; session_id?: string; preferred_time?: string; preferred_date?: string }
    /** 登録するイベント */
    const walkinEvent = allEvents().find((e) => e.id === body.event_id)
    // 参加日（送られた日。無ければ 1 日のイベントは開始日、複数日は今日）がワークショップの実施日でなければ 400（本番と同じ）
    if (walkinEvent) {
      /** 確かめる参加日 */
      const day = body.preferred_date || (workshopDates({ ...walkinEvent, ws_dates: null }).length > 1 ? todayJst() : walkinEvent.start_date)
      if (!isWorkshopDay(walkinEvent, day)) {
        return HttpResponse.json({ detail: 'この日はワークショップを実施していません' }, { status: 400 })
      }
    }
    // API が返す予約レコード
    const created: Reservation = {
      id: newMockId('reservation'),
      event_id: body.event_id,
      name: '当日参加',
      email: '',
      phone: null,
      participants: body.participants,
      note: null,
      status: 'confirmed',
      session_id: body.session_id ?? null,
      bring_plant: false,
      bring_pot: false,
      preferred_date: body.preferred_date ?? null,
      preferred_time: body.preferred_time ?? null,
      created_at: nowIso(),
      email_failed: null,
    }
    store.reservations.push(created)
    return HttpResponse.json(created)
  }),
]

/** 管理画面の予約の一覧・状態の変更のハンドラー（handlers.ts では注文のハンドラーの後ろに並べる） */
export const reserveAdminHandlers = [
  // WS 予約の一覧（管理画面。当日参加で追加した予約があれば返す。?event_id= があればそのイベントの分だけ）
  http.get('/api/reserves', ({ request }) => {
    // 予約一覧をイベント ID で絞り込むためのクエリ値
    const eventId = new URL(request.url).searchParams.get('event_id')
    return HttpResponse.json(eventId ? store.reservations.filter((r) => r.event_id === eventId) : store.reservations)
  }),

  // 予約の状態の変更（無ければ 404。更新後の行を返す）
  http.patch('/api/reserves/:id', async ({ params, request }) => {
    // 変更対象の予約が並んでいる位置
    const idx = store.reservations.findIndex((r) => r.id === params.id)
    if (idx < 0) return notFound()
    // フォームで選ばれた新しい予約状態
    const { status } = (await request.json()) as { status: string }
    store.reservations[idx] = { ...store.reservations[idx], status }
    return HttpResponse.json(store.reservations[idx])
  }),
]
