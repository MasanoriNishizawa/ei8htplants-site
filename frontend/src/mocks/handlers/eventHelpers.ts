// イベント・WS の時間枠のモックの共通の処理（一覧の合成・応答の形づくり・時間枠の保存・保存先の振り分け）。
// events.ts・reserve.ts・eventApplications.ts から使う
import { HttpResponse } from 'msw'
import { MOCK_EVENTS, MOCK_PAST_EVENTS } from '../data'
import { hasWsDateSelection, isWorkshopDay, workshopDates } from '../../lib/reserve/wsDates'
import { newMockId, store } from '../state'
import type { Event, EventBody, WsSession, WsSessionInput } from '../../lib/api/api'

/**
 * 固定データ・作成・更新・削除を合わせた、今のイベントの一覧
 * @returns 開催前と終了済みを合わせたイベント
 */
export function allEvents(): Event[] {
  return [...MOCK_EVENTS, ...MOCK_PAST_EVENTS, ...store.createdEvents]
    .filter((e) => !store.deletedEventIds.includes(e.id))
    .map((e) => store.updatedEvents[e.id] ?? e)
}

/**
 * 送られたイベントの入力から、API が返すイベントの形を作る（本番の get_event の応答に合わせる）
 * @param id - イベントの ID
 * @param body - 送られた入力
 * @param base - 更新のときは元のイベント（ページの中身・表示順などを引き継ぐ）
 * @returns イベント
 */
export function toMockEvent(id: string, body: EventBody, base?: Event): Event {
  return {
    id,
    slug: body.slug ?? null,
    name: body.name,
    start_date: body.start_date,
    end_date: body.end_date || null,
    time: body.time || null,
    location: body.location,
    booth_number: body.booth_number || null,
    address: body.address || null,
    official_url: body.official_url || null,
    brands: body.brands,
    has_workshop: body.has_workshop,
    ws_requires_reservation: body.ws_requires_reservation,
    is_past: base?.is_past ?? false,
    display_order: base?.display_order ?? 0,
    images: body.image_urls.map((url, i) => ({ id: `${id}-img-${i}`, url, display_order: i })),
    page_content: base?.page_content ?? null,
    daily_times: body.daily_times ?? null,
    ws_dates: body.ws_dates ?? null,
    // 公開状態: 送られた値を優先し、無ければ元のイベントの値（新規作成は公開）
    is_published: body.is_published ?? base?.is_published ?? true,
  }
}

/** 時間枠の保存で、移し先の無い予約があったときの案内（本番と同じ文言） */
const SESSION_CONFLICT_DETAIL = '予約が入っている日時を変更・削除しようとしています。先に予約をキャンセルするか、別の日時へ変更してください。'

/**
 * 時間枠を保存する（本番の「イベントと枠を 1 回で保存し、既存の予約を新しい枠へ付け替える」と同じ考え方）
 * 1. 枠の日付がイベントの実施日の設定に合うか確かめる（合わなければ 422）
 * 2. 送られた枠を既存の枠と突き合わせる（id → (表示名, 日付) の順。無ければ新しい id）
 * 3. 既存の予約（キャンセル以外）を、予約日に使える枠へ付け替える（同じ枠が使えればそのまま、無ければ同じ表示名の枠）。
 *    移し先が無い予約があれば、何も書き込まずに 409（conflicts つき）を返す
 * 4. 枠と予約を書き込む。予約済みの人数は付け替えたあとの予約から数え直す
 * @param event - 保存後のイベント（ws_dates は新しい値）
 * @param inputs - 送られた時間枠
 * @returns 保存後の枠、または失敗の応答
 */
export function applySessions(event: Event, inputs: WsSessionInput[]): { saved: WsSession[] } | { error: Response } {
  // 1. 日付の確かめ
  if (hasWsDateSelection(event)) {
    /** 実施日 */
    const days = workshopDates(event)
    if (inputs.some((s) => !s.session_date || !days.includes(s.session_date))) {
      return { error: HttpResponse.json({ detail: '時間枠ごとに実施日を指定してください' }, { status: 422 }) }
    }
  } else if (inputs.some((s) => s.session_date)) {
    return { error: HttpResponse.json({ detail: 'このイベントは全日程でワークショップを実施するため、時間枠に日付は指定できません' }, { status: 422 }) }
  }
  // 2. 突き合わせ
  /** 今の枠 */
  const old = store.sessions[event.id] ?? []
  /** すでに使った既存の枠の id */
  const used = new Set<string>()
  /** 保存後の枠（予約済みの人数はあとで数える） */
  const next: WsSession[] = inputs.map((s, i) => {
    /** 突き合わせた既存の枠 */
    const match = (s.id ? old.find((o) => o.id === s.id && !used.has(o.id)) : undefined)
      ?? old.find((o) => !used.has(o.id) && o.time_label === s.time_label && (o.session_date ?? null) === (s.session_date ?? null))
    if (match) used.add(match.id)
    return {
      id: match?.id ?? newMockId('session'), event_id: event.id, time_label: s.time_label,
      max_participants: s.max_participants, reserved_count: 0, display_order: i, session_date: s.session_date ?? null,
    }
  })
  // 3. 予約の付け替え
  /** 予約 id → 付け替え先の枠 id（null は枠なしにする） */
  const moves = new Map<string, string | null>()
  /** 移し先の無い予約（日付と表示名ごとの件数） */
  const conflicts = new Map<string, { date: string | null; time_label: string; count: number }>()
  store.reservations.filter((r) => r.event_id === event.id && r.session_id && old.some((o) => o.id === r.session_id)).forEach((r) => {
    /** 予約していた枠 */
    const was = old.find((o) => o.id === r.session_id)!
    /**
     * その予約日に使える枠か
     * @param s - 保存後の枠
     * @returns 使えるなら true
     */
    const usable = (s: WsSession) => !s.session_date || !r.preferred_date || s.session_date === r.preferred_date
    /** 付け替え先（同じ枠 → 同じ表示名のその日の枠 → 同じ表示名の共通の枠） */
    const target = next.find((s) => s.id === was.id && usable(s))
      ?? next.find((s) => s.time_label === was.time_label && s.session_date && s.session_date === r.preferred_date)
      ?? next.find((s) => s.time_label === was.time_label && !s.session_date)
    if (target) { moves.set(r.id, target.id); return }
    if (r.status === 'cancelled') { moves.set(r.id, null); return }
    /** まとめる鍵 */
    const key = `${r.preferred_date ?? ''}|${was.time_label}`
    /** 今までの件数 */
    const cur = conflicts.get(key) ?? { date: r.preferred_date, time_label: was.time_label, count: 0 }
    conflicts.set(key, { ...cur, count: cur.count + 1 })
  })
  if (conflicts.size > 0) {
    return { error: HttpResponse.json({ detail: SESSION_CONFLICT_DETAIL, conflicts: [...conflicts.values()] }, { status: 409 }) }
  }
  // 4. 書き込み
  store.reservations = store.reservations.map((r) => (moves.has(r.id) ? { ...r, session_id: moves.get(r.id) ?? null } : r))
  next.forEach((s) => {
    s.reserved_count = store.reservations
      .filter((r) => r.session_id === s.id && r.status !== 'cancelled')
      .reduce((sum, r) => sum + r.participants, 0)
  })
  store.sessions[event.id] = next
  return { saved: next }
}

/**
 * その日に使える時間枠（共通の枠＋その日だけの枠）を返す。実施しない日（開催期間外・ws_dates に無い日など）は空
 * 本番の GET /api/events/{id}/sessions?date= と同じ考え方（ただし残り人数は日ごとに数え直さず、保存した値のまま）
 * @param event - イベント（見つからなければ undefined）
 * @param sessions - イベントの全部の時間枠
 * @param date - 日付（YYYY-MM-DD）
 * @returns その日に使える時間枠
 */
export function sessionsForDate(event: Event | undefined, sessions: WsSession[], date: string): WsSession[] {
  // 1. 実施しない日（イベントが無い・WS なし・開催期間外・ws_dates に無い日）は空
  if (!event || !isWorkshopDay(event, date)) return []
  // 2. 共通の枠と、その日だけの枠
  return sessions.filter((s) => !s.session_date || s.session_date === date)
}

/**
 * イベントを更新した内容を保存する（固定データのイベントは updatedEvents、作成したイベントは createdEvents を書き換える）
 * @param ev - 更新後のイベント
 * @returns なし
 */
export function saveMockEvent(ev: Event): void {
  // 作成済みイベントかどうかを判定する配列位置
  const idx = store.createdEvents.findIndex((e) => e.id === ev.id)
  if (idx >= 0) store.createdEvents[idx] = ev
  else store.updatedEvents[ev.id] = ev
}
