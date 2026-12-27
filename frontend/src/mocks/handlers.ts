// MSW のモックの API。/api/〜 への通信を受けて data.ts の固定データを返す（本物のバックエンドにはつながない）。
// ブラウザ用（browser.ts）と Vitest 用（node.ts）で同じハンドラを使う
import { http, HttpResponse } from 'msw'
import {
  MOCK_EVENTS,
  MOCK_PAST_EVENTS,
  MOCK_FINANCES,
  MOCK_ADMIN_INFO,
  MOCK_ADMIN_DASHBOARD,
  MOCK_GALLERY,
  MOCK_STOCKISTS,
  MOCK_PRODUCTS,
  MOCK_DOC_TREE,
  MOCK_DOC_CONTENTS,
  MOCK_SESSIONS,
  MOCK_RESERVATIONS,
  MOCK_EVENT_APPLICATIONS,
} from './data'
import { PAGE_IMAGE_BRANDS } from '../lib/pageImages/pageImageSlots'
import { hasWsDateSelection, isWorkshopDay, workshopDates } from '../lib/reserve/wsDates'
import { applyMockOrderPoints, memberHandlers, recordMockMemberOrder, resetMemberMockData, resetPointMockData } from './memberHandlers'

/** 送料設定のモック用の都道府県名（北から順の 47 件） */
const MOCK_PREFECTURE_NAMES = [
  '北海道', '青森県', '岩手県', '宮城県', '秋田県', '山形県', '福島県',
  '茨城県', '栃木県', '群馬県', '埼玉県', '千葉県', '東京都', '神奈川県',
  '新潟県', '富山県', '石川県', '福井県', '山梨県', '長野県', '岐阜県', '静岡県', '愛知県',
  '三重県', '滋賀県', '京都府', '大阪府', '兵庫県', '奈良県', '和歌山県',
  '鳥取県', '島根県', '岡山県', '広島県', '山口県',
  '徳島県', '香川県', '愛媛県', '高知県',
  '福岡県', '佐賀県', '長崎県', '熊本県', '大分県', '宮崎県', '鹿児島県', '沖縄県',
]

/** 送料表のモック用の版（PUT のたびに変わる。送られた版が合わなければ 409） */
let mockShippingVersion = 'v1'

/** 送料のモックで扱う発送サイズ（小さい順。api.ts から実行時の値は import しない） */
const MOCK_SHIPPING_SIZES = [60, 80, 100, 120, 140, 160, 180, 200]

/** 送料の初期値（ヤマトの表のうち、東京都向け（関東）の値。サイズ → 円） */
const MOCK_INITIAL_FEES: Record<number, number> = { 60: 940, 80: 1230, 100: 1530, 120: 2040, 140: 2630, 160: 3020, 180: 3680, 200: 4470 }

/**
 * 送料設定の初期の一覧を作る（全サイズ × 47 都道府県。どの都道府県も東京都向けの値）
 * @returns サイズ昇順・北から順の送料の一覧
 */
function initialMockShippingRates(): { size: number; prefecture: string; fee: number }[] {
  return MOCK_SHIPPING_SIZES.flatMap((size) => MOCK_PREFECTURE_NAMES.map((prefecture) => ({ size, prefecture, fee: MOCK_INITIAL_FEES[size] })))
}

/**
 * モックの送料の一覧から、サイズ・都道府県の送料を引く
 * @param size - 発送サイズ
 * @param prefecture - 都道府県名
 * @returns 送料（無ければ undefined）
 */
function mockFeeOf(size: number, prefecture: string): number | undefined {
  return mockShippingRates.find((r) => r.size === size && r.prefecture === prefecture)?.fee
}

/** 送料設定のモック用の保存内容（最初は全国で東京都向けの値。PUT で書き換わる） */
let mockShippingRates: { size: number; prefecture: string; fee: number }[] = initialMockShippingRates()

import { todayJst } from '../lib/localDate'
import type {
  Article,
  ArticleBody,
  ChatLog,
  ChatQA,
  ChatQABody,
  Collaboration,
  CollaborationPayload,
  Event,
  EventAdminInfo,
  EventApplication,
  EventApplicationBody,
  EventBody,
  EventFinances,
  GalleryBody,
  GalleryImage,
  MediaAppearance,
  MediaAppearanceBody,
  PageContent,
  PotArtist,
  PrGenerateBody,
  PrProposal,
  PrProposalEditBody,
  PrRun,
  PrStatusInfo,
  PriceCalcEntry,
  PriceCalcEntryBody,
  Product,
  ProductBody,
  ProductBrand,
  Reservation,
  Stockist,
  StockistBody,
  WsSession,
  WsSessionInput,
} from '../lib/api/api'
// api.ts を経由せず apiTypes から値を読み込む（api.ts が先に読まれるとテストで devAuth のモックが効かなくなるため）
import { PRODUCT_BRANDS } from '../lib/api/apiTypes'

/**
 * 保存（PUT）された管理情報。イベントID → 管理情報
 * ブラウザのメモリ上だけに持つため、ページを再読み込みすると空に戻る（E2E の各テストに影響しない）
 */
const savedAdminInfo: Record<string, EventAdminInfo> = {}

/** 管理画面から保存した HUE の6画像 URL を並び順で保持する（Storage と同様、ブラウザのメモリだけ） */
const hueColorStudyImages = Array(6).fill('') as string[]

/**
 * HUE の6枠のほかに、本物の API（backend/app/routes/site_assets.py の HUE_COLOR_KEYS）が持つ hue-color-study の URL。キー → URL
 * ページの枠の一覧（pageImageSlots.ts）にはないが、本物と同じく prefix=hue-color- の一括取得で返すために持つ。初期値は ''（未設定）
 */
const hueExtraImages: Record<string, string> = { 'hue-color-study': '' }

/**
 * Habitat Oides の画像の URL。キー → URL。右下のサインはプロジェクト内のファイルだけで出すので、ここには持たない
 * - トップページの動く画像（habitat-hero-01〜05・habitat-object-01〜06 の11枠）
 *   placeholder（空の枠）の表示を確かめられるよう、初期値は hero-01 と object-01 だけに /img 以下の既存画像を入れ、ほかは ''（未設定）にする
 * - ページの写真（habitat-world・habitat-workshop-photo・habitat-workshop-main の3枠）。初期値は ''（公開ページはプロジェクト内の画像を出す）
 * HUE と同じくブラウザのメモリだけに持つ
 */
const habitatMotionImages: Record<string, string> = Object.fromEntries(
  PAGE_IMAGE_BRANDS['habitat-oides'].slots.map(({ key }) => [key, ({
    'habitat-hero-01': '/img/habitatOides/habitat_oides_workshop_main.jpg',
    'habitat-object-01': '/img/logo-habitatoides.png',
  } as Record<string, string>)[key] ?? '']),
)

/**
 * ei8ht plants の各ページの画像（ei8ht-hero・ei8ht-wordmark・ei8ht-about-hero・ei8ht-plant-01〜04）の URL。キー → URL
 * 初期値はすべて ''（未設定。公開ページはプロジェクト内の画像を出す）。HUE と同じくブラウザのメモリだけに持つ
 */
const ei8htPageImages: Record<string, string> = Object.fromEntries(PAGE_IMAGE_BRANDS.ei8htplants.slots.map(({ key }) => [key, '']))

/**
 * 公式サイト（/official 以下）の画像（official-hero・official-brand-ei8ht・official-brand-habitat・official-brand-hue）の URL。キー → URL
 * 初期値はすべて ''（未設定。公開ページはプロジェクト内の画像・今までどおりの出し方をする）。HUE と同じくブラウザのメモリだけに持つ
 */
const officialPageImages: Record<string, string> = Object.fromEntries(PAGE_IMAGE_BRANDS.official.slots.map(({ key }) => [key, '']))

/**
 * モックで読み書きできるサイト画像の URL を、キーから取り出す。
 * @param key - site_assets のキー
 * @returns 保存済み URL（未設定なら ''）。モックにないキーなら undefined
 */
function mockSiteAssetUrl(key: string): string | undefined {
  // 1. HUE の6枠（hue-color-01〜06）は並び順の配列から読む
  const hueIndex = /^hue-color-0([1-6])$/.exec(key)?.[1]
  if (hueIndex) return hueColorStudyImages[Number(hueIndex) - 1]
  // 1-2. HUE の hue-color-study はキーの辞書から読む
  if (key in hueExtraImages) return hueExtraImages[key]
  // 2. Habitat Oides の14枠はキーの辞書から読む
  if (key in habitatMotionImages) return habitatMotionImages[key]
  // 3. ei8ht plants の7枠もキーの辞書から読む
  if (key in ei8htPageImages) return ei8htPageImages[key]
  // 3-2. 公式サイトの4枠もキーの辞書から読む
  if (key in officialPageImages) return officialPageImages[key]
  // 4. どれでもなければ、モックにないキー
  return undefined
}

/**
 * 保存（PUT）された収支。イベントID → 収支
 * 管理情報と同じく、ページを再読み込みすると空に戻る
 */
const savedFinances: Record<string, EventFinances> = {}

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

/**
 * 最初から保存されている WS の時間枠（MOCK_SESSIONS）の写しを作る（書き換えても固定データを汚さない）
 * @returns イベントID → 時間枠
 */
function cloneMockSessions(): Record<string, WsSession[]> {
  return Object.fromEntries(Object.entries(MOCK_SESSIONS).map(([id, list]) => [id, list.map((s) => ({ ...s }))]))
}

/**
 * 広報の発信案のモックの初期データを作る（今日の日付の提案中 3 件）
 * @returns 提案の配列（呼ぶたびに新しい配列とオブジェクト）
 */
function initialMockPrProposals(): PrProposal[] {
  /** 3 件で共通の項目 */
  const base = {
    target_date: todayJst(), source_refs: [], topic_key: '', status: 'proposed' as const, reject_reason: null,
    edited: false, article_id: null, run_id: 'mock-run-1', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
  }
  return [
    { ...base, id: 'mock-pr-1', channel: 'instagram', brand: 'hue', title: '週末の鉢のご案内', body: '陶器の鉢に入った小さな植物が届きました。', hashtags: ['HUE', '観葉植物'], rationale: '週末の来店が増える時期のため', image_idea: '窓辺に置いた鉢の写真' },
    { ...base, id: 'mock-pr-2', channel: 'x', brand: 'ei8htplants', title: '今週のひとこと', body: '育てやすい植物をそろえています。', hashtags: [], rationale: '定番の紹介', image_idea: '' },
    { ...base, id: 'mock-pr-3', channel: 'article', brand: 'habitat-oides', title: '植物の置き場所の話', body: '## 光の入り方\n\n窓からの距離で光の量は大きく変わります。', hashtags: [], rationale: '読み物として需要があるため', image_idea: '窓辺の全景' },
  ]
}

/**
 * 管理画面の書き込み（追加・更新・削除）を受けてメモリに持つデータ。
 * ブラウザでは再読み込みで、Vitest では resetSavedMockData で初期状態（data.ts の固定データ）に戻る
 */
const store = {
  /** 管理画面で作成したイベント（固定データの後ろに足して返す） */
  createdEvents: [] as Event[],
  /** 固定データのイベントを更新した内容。イベントID → 更新後のイベント */
  updatedEvents: {} as Record<string, Event>,
  /** 削除したイベントの ID */
  deletedEventIds: [] as string[],
  /** 保存した WS の時間枠。イベントID → 時間枠（最初は data.ts の MOCK_SESSIONS。未保存のイベントは空） */
  sessions: cloneMockSessions(),
  /** 予約（最初は data.ts の MOCK_RESERVATIONS。当日参加などで足す） */
  reservations: MOCK_RESERVATIONS.map((r) => ({ ...r })) as Reservation[],
  /** 商品（固定データの写し） */
  products: [...MOCK_PRODUCTS] as Product[],
  /** 取扱店（固定データの写し） */
  stockists: [...MOCK_STOCKISTS] as Stockist[],
  /** ギャラリー（固定データの写し） */
  gallery: [...MOCK_GALLERY] as GalleryImage[],
  /** ジャーナルの記事 */
  articles: [] as Article[],
  /** コラボレーション */
  collaborations: [] as Collaboration[],
  /** メディア出演 */
  media: [] as MediaAppearance[],
  /** 鉢の作家 */
  potArtists: [] as PotArtist[],
  /** 価格計算の記録 */
  priceCalc: [] as PriceCalcEntry[],
  /** 広報の発信案（最初は固定の 3 件。採用・却下・編集で書き換わる） */
  prProposals: initialMockPrProposals(),
  /** 広報の実行の履歴（生成を呼ぶと先頭に足す） */
  prRuns: [] as PrRun[],
  /** AI チャットの Q&A */
  chatQa: [] as ChatQA[],
  /** イベントの応募（固定データの写し。出店・落選・戻すで状態が変わる） */
  applications: MOCK_EVENT_APPLICATIONS.map((a) => ({ ...a })) as EventApplication[],
}

/** モックで作る ID の通し番号（同じ ID が重ならないようにする） */
let mockSeq = 0

/**
 * 注文の送信（POST /api/orders）が成功した購入 ID と注文 ID の対応（購入 ID → 注文 ID）。
 * 前回の注文の確認（POST /api/orders/recover）で、完了済みの注文を返すのに使う。resetSavedMockData で空に戻る
 */
const mockCompletedCheckouts: Record<string, string> = {}

/**
 * モックの ID を作る
 * @param prefix - 種類を見分ける頭の文字（例: 'article'）
 * @returns 「頭の文字-通し番号」の ID
 */
function newMockId(prefix: string): string {
  mockSeq += 1
  return `mock-${prefix}-${mockSeq}`
}

/**
 * モックレコードの created_at などに使う現在日時を返す。
 * @returns 現在日時の ISO 文字列
 */
const nowIso = () => new Date().toISOString()

/**
 * 本番と同じ FastAPI 形式の 404 応答を作る。
 * @returns detail を含む 404 応答
 */
const notFound = () => HttpResponse.json({ detail: 'Not Found' }, { status: 404 })

/**
 * 固定データ・作成・更新・削除を合わせた、今のイベントの一覧
 * @returns 開催前と終了済みを合わせたイベント
 */
function allEvents(): Event[] {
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
function toMockEvent(id: string, body: EventBody, base?: Event): Event {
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
function applySessions(event: Event, inputs: WsSessionInput[]): { saved: WsSession[] } | { error: Response } {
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
function sessionsForDate(event: Event | undefined, sessions: WsSession[], date: string): WsSession[] {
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
function saveMockEvent(ev: Event): void {
  // 作成済みイベントかどうかを判定する配列位置
  const idx = store.createdEvents.findIndex((e) => e.id === ev.id)
  if (idx >= 0) store.createdEvents[idx] = ev
  else store.updatedEvents[ev.id] = ev
}

/**
 * 保存（PUT）でメモリに持った管理情報・収支を消して、モックデータの初期状態に戻す
 * Vitest ではモジュールがテストファイル単位で共有されるため、テストごとに呼んで影響を残さない
 * @returns なし
 */
export function resetSavedMockData(): void {
  // 1. 管理情報の保存値をすべて消す
  for (const key of Object.keys(savedAdminInfo)) delete savedAdminInfo[key]
  // 2. 収支の保存値をすべて消す
  for (const key of Object.keys(savedFinances)) delete savedFinances[key]
  // 3. 管理画面の書き込みで持ったデータを、固定データの初期状態に戻す
  store.createdEvents = []
  store.updatedEvents = {}
  store.deletedEventIds = []
  store.sessions = cloneMockSessions()
  store.reservations = MOCK_RESERVATIONS.map((r) => ({ ...r }))
  store.products = [...MOCK_PRODUCTS]
  store.stockists = [...MOCK_STOCKISTS]
  store.gallery = [...MOCK_GALLERY]
  store.articles = []
  store.prProposals = initialMockPrProposals()
  store.prRuns = []
  store.collaborations = []
  store.media = []
  store.potArtists = []
  store.priceCalc = []
  store.chatQa = []
  mockShippingRates = initialMockShippingRates()
  mockShippingVersion = 'v1'
  // 4. 注文の送信が成功した購入 ID の記録を消す
  for (const key of Object.keys(mockCompletedCheckouts)) delete mockCompletedCheckouts[key]
  store.applications = MOCK_EVENT_APPLICATIONS.map((a) => ({ ...a }))
  // 5. 会員のモック（会員・注文・トークン）を最初の状態に戻す
  resetMemberMockData()
  resetPointMockData()
}

/** モックの API の一覧。上から順に URL を照らし合わせるので、具体的なパスを :id より前に置く */
export const handlers = [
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

  // 公開ギャラリー。?brand= があれば、そのブランドの値と完全に一致する写真だけを返す
  http.get('/api/gallery', ({ request }) => {
    // ブランドの絞り込みにも使うリクエスト URL
    const url = new URL(request.url)
    // 絞り込むブランドの値（無ければ全部）
    const brand = url.searchParams.get('brand')
    // 指定ブランドで絞り込んだ写真、または写真全件
    const data = brand
      ? store.gallery.filter(g => g.brand === brand)
      : store.gallery
    return HttpResponse.json(data)
  }),

  // ギャラリーの写真の追加（本番と同じく、追加した行を返す。表示順は末尾）
  http.post('/api/gallery', async ({ request }) => {
    // 新しい写真の入力内容
    const body = (await request.json()) as GalleryBody
    // 応答とモックストアに登録する写真レコード
    const created: GalleryImage = { id: newMockId('gallery'), url: body.url, alt: body.alt ?? null, brand: body.brand ?? null, display_order: store.gallery.length + 1 }
    store.gallery.push(created)
    return HttpResponse.json(created)
  }),

  // ギャラリーの表示順の変更（無ければ 404）
  http.patch('/api/gallery/:id', async ({ params, request }) => {
    // 変更対象の写真が並んでいる位置
    const idx = store.gallery.findIndex((g) => g.id === params.id)
    if (idx < 0) return notFound()
    // 新しい表示順
    const { display_order } = (await request.json()) as { display_order: number }
    store.gallery[idx] = { ...store.gallery[idx], display_order }
    return HttpResponse.json(store.gallery[idx])
  }),

  // ギャラリーの写真の削除
  http.delete('/api/gallery/:id', ({ params }) => {
    store.gallery = store.gallery.filter((g) => g.id !== params.id)
    return HttpResponse.json({ ok: true })
  }),

  // 取扱店の一覧
  http.get('/api/stockists', () => {
    return HttpResponse.json(store.stockists)
  }),

  // 取扱店の追加（追加した行を返す）
  http.post('/api/stockists', async ({ request }) => {
    // フォームから送られた取扱店の項目
    const body = (await request.json()) as StockistBody
    // 応答とモックストアに登録する取扱店レコード
    const created: Stockist = { id: newMockId('stockist'), name: body.name, area: body.area ?? null, address: body.address ?? null, url: body.url ?? null, brands: body.brands ?? [] }
    store.stockists.push(created)
    return HttpResponse.json(created)
  }),

  // 取扱店の更新（無ければ 404。更新後の行を返す）
  http.patch('/api/stockists/:id', async ({ params, request }) => {
    // 更新対象の取扱店が並んでいる位置
    const idx = store.stockists.findIndex((x) => x.id === params.id)
    if (idx < 0) return notFound()
    // フォームから送られた変更内容
    const body = (await request.json()) as StockistBody
    store.stockists[idx] = { ...store.stockists[idx], ...body, brands: body.brands ?? store.stockists[idx].brands }
    return HttpResponse.json(store.stockists[idx])
  }),

  // 取扱店の削除
  http.delete('/api/stockists/:id', ({ params }) => {
    store.stockists = store.stockists.filter((x) => x.id !== params.id)
    return HttpResponse.json({ ok: true })
  }),

  // 商品の一覧（モックでは ?all=true の有無にかかわらず全件）
  // ?brand=<key> のときはそのブランドの商品だけ返す（未指定は全件）
  http.get('/api/products', ({ request }) => {
    // 絞り込むブランド（クエリに無ければ null。空文字のクエリも「付いている」ものとして扱う）
    const brand = new URL(request.url).searchParams.get('brand')
    // 3 つのブランド以外の値は本番と同じく 422 を返す
    if (brand !== null && !PRODUCT_BRANDS.includes(brand as ProductBrand)) return HttpResponse.json({ detail: 'invalid brand' }, { status: 422 })
    const rows = brand !== null ? store.products.filter((p) => (p.brands ?? []).includes(brand as ProductBrand)) : store.products
    return HttpResponse.json(rows)
  }),

  // 商品 1 件（無ければ 404）
  http.get('/api/products/:id', ({ params }) => {
    // パスの ID に一致する商品
    const product = store.products.find(p => p.id === params.id)
    if (!product) return new HttpResponse(null, { status: 404 })
    return HttpResponse.json(product)
  }),

  // 商品の作成（作成した行を返す）
  http.post('/api/products', async ({ request }) => {
    // 新商品の入力内容
    const body = (await request.json()) as ProductBody
    // 応答とモックストアに登録する商品レコード
    const created: Product = { ...body, brands: body.brands ?? ['ei8htplants'], id: newMockId('product'), description: body.description ?? null, created_at: nowIso(), shipping_size: body.shipping_size ?? 60 }
    store.products.push(created)
    return HttpResponse.json(created)
  }),

  // 商品の更新（無ければ 404。更新後の行を返す）
  http.put('/api/products/:id', async ({ params, request }) => {
    // 更新対象の商品が並んでいる位置
    const idx = store.products.findIndex((p) => p.id === params.id)
    if (idx < 0) return notFound()
    // フォームから送られた商品情報
    const body = (await request.json()) as ProductBody
    store.products[idx] = { ...store.products[idx], ...body, description: body.description ?? null }
    return HttpResponse.json(store.products[idx])
  }),

  // 商品の削除
  http.delete('/api/products/:id', ({ params }) => {
    store.products = store.products.filter((p) => p.id !== params.id)
    return HttpResponse.json({ ok: true })
  }),

  // 商品の公開・非公開の一括設定（公開状態だけを変える。見つからない ID は missing_ids で返す）
  http.patch('/api/products/bulk-publish', async ({ request }) => {
    // 対象の ID と設定する公開状態
    const { ids, is_published } = (await request.json()) as { ids: string[]; is_published: boolean }
    // 更新した商品の行
    const products: Product[] = []
    // 見つからなかった ID
    const missing_ids: string[] = []
    for (const id of ids) {
      const idx = store.products.findIndex((p) => p.id === id)
      if (idx < 0) { missing_ids.push(id); continue }
      store.products[idx] = { ...store.products[idx], is_published }
      products.push(store.products[idx])
    }
    return HttpResponse.json({ products, missing_ids })
  }),

  // 商品の在庫の変更（無ければ 404。更新後の行を返す）
  http.patch('/api/products/:id/stock', async ({ params, request }) => {
    // 在庫数を変更する商品が並んでいる位置
    const idx = store.products.findIndex((p) => p.id === params.id)
    if (idx < 0) return notFound()
    // 更新後の在庫数
    const { stock } = (await request.json()) as { stock: number }
    store.products[idx] = { ...store.products[idx], stock }
    return HttpResponse.json(store.products[idx])
  }),

  // 送料: 選べる都道府県の一覧
  http.get('/api/shipping/prefectures', () => {
    return HttpResponse.json(['東京都', '大阪府', '愛知県', '神奈川県', '埼玉県'])
  }),

  // 送料（旧）: 60 サイズの送料（互換のため残す。画面では使わない）
  http.get('/api/shipping/rate', ({ request }) => {
    /** 問い合わせられた都道府県 */
    const prefecture = new URL(request.url).searchParams.get('prefecture') ?? ''
    return HttpResponse.json({ fee: mockFeeOf(60, prefecture) ?? MOCK_INITIAL_FEES[60] })
  }),

  // 送料表（公開ページ用）: 全サイズ × 47 都道府県の送料とサイズの目安
  http.get('/api/shipping/table', () => {
    return HttpResponse.json({
      sizes: MOCK_SHIPPING_SIZES,
      rates: mockShippingRates,
      size_info: [[60, 2], [80, 5], [100, 10], [120, 15], [140, 20], [160, 25], [180, 30], [200, 30]].map(([size, maxKg]) => ({ size, max_edge_cm: size, max_kg: maxKg })),
    })
  }),

  // 送料: 都道府県の全サイズの送料（未対応の都道府県は 400）
  http.get('/api/shipping/fees', ({ request }) => {
    /** 問い合わせられた都道府県 */
    const prefecture = new URL(request.url).searchParams.get('prefecture') ?? ''
    if (!MOCK_PREFECTURE_NAMES.includes(prefecture)) {
      return HttpResponse.json({ detail: '未対応の都道府県です' }, { status: 400 })
    }
    /** サイズ（文字列）→ 送料の表 */
    const fees: Record<string, number> = {}
    for (const size of MOCK_SHIPPING_SIZES) fees[String(size)] = mockFeeOf(size, prefecture) ?? MOCK_INITIAL_FEES[size]
    return HttpResponse.json({ prefecture, fees })
  }),

  // 送料設定（管理画面）: 全サイズ × 47 都道府県の送料の取得
  http.get('/api/shipping/rates', () => {
    return HttpResponse.json({ sizes: MOCK_SHIPPING_SIZES, rates: mockShippingRates, version: mockShippingVersion })
  }),

  // 送料設定（管理画面）: 376 件すべての保存（過不足・重複・金額が不正なら 422、版が古ければ 409。保存後の一覧と新しい版を返す）
  http.put('/api/shipping/rates', async ({ request }) => {
    /** 画面から送られた送料の一覧 */
    const body = (await request.json()) as { rates?: { size: number; prefecture: string; fee: number }[]; version?: string }
    /** 保存しようとしている一覧 */
    const rates = body.rates ?? []
    // 1. 件数・金額の検証
    if (rates.length !== MOCK_SHIPPING_SIZES.length * 47 || rates.some((r) => !Number.isInteger(r.fee) || r.fee < 0 || r.fee > 100000)) {
      return HttpResponse.json({ detail: '送料は全サイズ・47 都道府県すべてを 0 円以上 100000 円以下の整数で指定してください' }, { status: 422 })
    }
    // 2. サイズと都道府県の組の重複・過不足の検証
    /** 送られた（サイズ, 都道府県）の組の集合 */
    const keys = new Set(rates.map((r) => `${r.size}/${r.prefecture}`))
    if (keys.size !== rates.length) {
      return HttpResponse.json({ detail: 'サイズと都道府県の組が重複しています' }, { status: 422 })
    }
    if (MOCK_SHIPPING_SIZES.some((s) => MOCK_PREFECTURE_NAMES.some((n) => !keys.has(`${s}/${n}`)))) {
      return HttpResponse.json({ detail: '全サイズ・47 都道府県すべてを過不足なく指定してください' }, { status: 422 })
    }
    // 3. 版の検証（古ければ 409）
    if (body.version !== mockShippingVersion) {
      return HttpResponse.json({ detail: '他の画面で送料が変更されています。再読み込みしてから、もう一度変更してください。' }, { status: 409 })
    }
    // 4. 保存して版を進める
    mockShippingRates = rates
    mockShippingVersion = `v${Number(mockShippingVersion.slice(1)) + 1}`
    return HttpResponse.json({ rates: mockShippingRates, version: mockShippingVersion })
  }),

  // 再入荷通知の登録（保存はせず成功を返す。メールアドレスの形式が明らかに違うときは 422）
  http.post('/api/restock-subscriptions', async ({ request }) => {
    /** 再入荷通知フォームから送られた内容 */
    const body = (await request.json()) as { product_id?: string; email?: string }
    if (!body.product_id || !body.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email)) {
      return HttpResponse.json({ detail: 'invalid email' }, { status: 422 })
    }
    return HttpResponse.json({ ok: true })
  }),

  // 再入荷通知の確認（token が 'valid' なら成功、それ以外（'invalid' など）は 404）
  http.post('/api/restock-subscriptions/confirm', async ({ request }) => {
    /** 確認ページから送られた token */
    const body = (await request.json()) as { token?: string }
    if (body.token === 'valid') return HttpResponse.json({ ok: true, product_name: 'モックの鉢' })
    return notFound()
  }),

  // お問い合わせの送信（何もせず成功を返す）
  http.post('/api/contact', () => {
    return HttpResponse.json({ ok: true })
  }),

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

  // ジャーナルの記事の一覧（?all=true なら非公開も含む全件、無ければ公開中だけ）
  http.get('/api/articles', ({ request }) => {
    // 公開状態で絞るかを指定するクエリ
    const all = new URL(request.url).searchParams.get('all') === 'true'
    return HttpResponse.json(all ? store.articles : store.articles.filter((a) => a.is_published))
  }),

  // 記事 1 件（無ければ 404）
  http.get('/api/articles/:id', ({ params }) => {
    // パスの ID に一致する記事
    const article = store.articles.find((a) => a.id === params.id)
    if (!article) return notFound()
    return HttpResponse.json(article)
  }),

  // 記事の作成（作成した行を返す。公開にしたら公開日時を入れる）
  http.post('/api/articles', async ({ request }) => {
    // 新しい記事の入力内容
    const body = (await request.json()) as ArticleBody
    // 応答とモックストアに登録する記事レコード
    const created: Article = { ...body, id: newMockId('article'), content: body.content ?? null, published_at: body.is_published ? nowIso() : null, created_at: nowIso() }
    store.articles.push(created)
    return HttpResponse.json(created)
  }),

  // 記事の更新（無ければ 404。更新後の行を返す）
  http.put('/api/articles/:id', async ({ params, request }) => {
    // 更新対象の記事が並んでいる位置
    const idx = store.articles.findIndex((a) => a.id === params.id)
    if (idx < 0) return notFound()
    // フォームから送られた記事の変更内容と、更新前の公開日時を引き継ぐ元レコード
    const body = (await request.json()) as ArticleBody
    // 公開日時などの既存値を引き継ぐ更新前の記事
    const prev = store.articles[idx]
    store.articles[idx] = { ...prev, ...body, content: body.content ?? null, published_at: body.is_published ? (prev.published_at ?? nowIso()) : prev.published_at }
    return HttpResponse.json(store.articles[idx])
  }),

  // 記事の削除
  http.delete('/api/articles/:id', ({ params }) => {
    store.articles = store.articles.filter((a) => a.id !== params.id)
    return HttpResponse.json({ ok: true })
  }),

  // コラボレーションの一覧
  http.get('/api/collaborations', () => {
    return HttpResponse.json(store.collaborations)
  }),

  // コラボレーションの追加（追加した行を返す）
  http.post('/api/collaborations', async ({ request }) => {
    // 新しいコラボレーションの入力内容
    const body = (await request.json()) as CollaborationPayload
    // 応答とモックストアに登録するコラボレーションレコード
    const created: Collaboration = {
      id: newMockId('collab'),
      title: body.title,
      partner_name: body.partner_name ?? null,
      description: body.description ?? null,
      video_url: body.video_url ?? null,
      image_url: body.image_url ?? null,
      event_date: body.event_date ?? null,
      display_order: store.collaborations.length,
      created_at: nowIso(),
    }
    store.collaborations.push(created)
    return HttpResponse.json(created)
  }),

  // コラボレーションの削除
  http.delete('/api/collaborations/:id', ({ params }) => {
    store.collaborations = store.collaborations.filter((c) => c.id !== params.id)
    return HttpResponse.json({ ok: true })
  }),

  // メディア出演の一覧
  http.get('/api/media-appearances', () => {
    return HttpResponse.json(store.media)
  }),

  // メディア出演の追加（追加した行を返す）
  http.post('/api/media-appearances', async ({ request }) => {
    // 新しいメディア掲載情報の入力内容
    const body = (await request.json()) as MediaAppearanceBody
    // 応答とモックストアに登録する掲載レコード
    const created: MediaAppearance = {
      id: newMockId('media'),
      title: body.title,
      youtube_url: body.youtube_url,
      description: body.description ?? null,
      published_at: body.published_at ?? null,
      display_order: body.display_order ?? 0,
      created_at: nowIso(),
    }
    store.media.unshift(created)
    return HttpResponse.json(created)
  }),

  // メディア出演の削除
  http.delete('/api/media-appearances/:id', ({ params }) => {
    store.media = store.media.filter((m) => m.id !== params.id)
    return HttpResponse.json({ ok: true })
  }),

  // お問い合わせの一覧（管理画面。空）
  http.get('/api/contacts', () => {
    return HttpResponse.json([])
  }),

  // お問い合わせの既読の切り替え（モックにはお問い合わせが無いので 404）
  http.patch('/api/contacts/:id', () => notFound()),

  // お問い合わせへの返信（何もせず成功を返す。メールは送らない）
  http.post('/api/contacts/:id/reply', () => {
    return HttpResponse.json({ ok: true })
  }),

  // 注文の送信（Square には接続せず、注文番号だけ返す）
  http.post('/api/orders', async ({ request }) => {
    // 表示した送料がモックの送料と違えば、決済前の 409（送料変更）を返す
    /** 画面から送られた注文の内容（送料の確認に使う項目だけ） */
    const body = (await request.json()) as { prefecture?: string; items?: { product_id: string; quantity: number }[]; expected_shipping_fee?: number; expected_subtotal?: number; checkout_id?: string; points_to_use?: number; expected_points_used?: number; expected_total?: number }
    // 1. 表示した小計がモックの価格の小計と違えば、決済前の 409（価格変更）を返す（送料の違いより優先）。
    //    モックに無い商品が含まれるときは価格が分からないので照合しない
    /** 注文の各行に対応するモックの商品（見つからなければ undefined） */
    const lineProducts = (body.items ?? []).map((item) => ({ item, product: store.products.find((p) => p.id === item.product_id) }))
    if (body.expected_subtotal !== undefined && lineProducts.every((l) => l.product !== undefined)) {
      /** サーバー側（モック）の商品の小計 */
      const subtotal = lineProducts.reduce((sum, l) => sum + l.item.quantity * (l.product?.price ?? 0), 0)
      if (body.expected_subtotal !== subtotal) {
        return HttpResponse.json(
          { detail: { code: 'price_changed', message: '商品の価格が変わりました', subtotal, shipping_fee: body.expected_shipping_fee ?? 0 } },
          { status: 409 },
        )
      }
    }
    // 2. 表示した送料の照合
    if (body.expected_shipping_fee !== undefined) {
      /** サーバー側（モック）の送料の合計（各商品の「個数 × そのサイズの送料」の合計。商品が見つからなければ 60 サイズ） */
      const current = (body.items ?? []).reduce((sum, item) => {
        /** 商品の発送サイズ */
        const size = store.products.find((p) => p.id === item.product_id)?.shipping_size ?? 60
        return sum + item.quantity * (mockFeeOf(size, body.prefecture ?? '') ?? MOCK_INITIAL_FEES[size] ?? 0)
      }, 0)
      if (body.expected_shipping_fee !== current) {
        return HttpResponse.json(
          { detail: { code: 'shipping_fee_changed', message: '送料が変更されました', shipping_fee: current } },
          { status: 409 },
        )
      }
    }
    // 2-1. ポイント（使うポイントの確認と、付与の見込み。ポイントを使わず機能が OFF なら何もしない）
    /** ポイントの結果（失敗の応答・使用と付与の数・無ければ null） */
    const pointsResult = applyMockOrderPoints(request, body, body.expected_subtotal ?? 0)
    if (pointsResult instanceof Response) return pointsResult
    // 3. 注文 ID を作り、前回の注文の確認で返せるよう購入 ID と対応させて覚える
    /** 作った注文 ID */
    const orderId = newMockId('order')
    if (body.checkout_id) mockCompletedCheckouts[body.checkout_id] = orderId
    // 4. 会員のトークンが付いていれば、その会員の購入履歴に入れる（無効ならゲストの注文のまま）
    recordMockMemberOrder(request, orderId, (body.expected_subtotal ?? 0) + (body.expected_shipping_fee ?? 0))
    return HttpResponse.json(pointsResult ? { order_id: orderId, ...pointsResult, total: (body.expected_subtotal ?? 0) - pointsResult.points_used + (body.expected_shipping_fee ?? 0) } : { order_id: orderId })
  }),

  // 前回の注文の状況の確認（新しい決済は始めない）。この購入 ID の注文がモックで成功していれば注文 ID、無ければ 404 no_pending_order
  http.post('/api/orders/recover', async ({ request }) => {
    /** 画面から送られた購入 ID */
    const body = (await request.json()) as { checkout_id?: string }
    /** その購入 ID で完了した注文 ID（無ければ undefined） */
    const orderId = body.checkout_id ? mockCompletedCheckouts[body.checkout_id] : undefined
    if (!orderId) {
      return HttpResponse.json(
        { detail: { code: 'no_pending_order', message: '確認できる注文はありません。' } },
        { status: 404 },
      )
    }
    return HttpResponse.json({ order_id: orderId })
  }),

  // 注文の一覧（管理画面。空）
  http.get('/api/orders', () => {
    return HttpResponse.json([])
  }),

  // 注文 1 件・注文の状態の変更（モックには注文が無いので 404）
  http.get('/api/orders/:id', () => notFound()),
  // 状態の変更。cancelled は専用の POST /api/orders/{id}/cancel だけで行うので 400（本物と同じ）。それ以外はモックに注文が無いので 404
  http.patch('/api/orders/:id', async ({ request }) => {
    /** 送られた内容 */
    const body = (await request.json().catch(() => ({}))) as { status?: string; tracking_numbers?: string[] }
    // 追跡番号の検証（本物と同じ上限。10 件・1 件 30 文字。422 の detail 配列）
    if (Array.isArray(body.tracking_numbers)) {
      /** 空白除去・空要素除去・重複まとめのあと */
      const nums = [...new Set(body.tracking_numbers.map((n) => String(n).trim()).filter((n) => n !== ''))]
      if (nums.length > 10) return HttpResponse.json({ detail: [{ type: 'value_error', loc: ['body', 'tracking_numbers'], msg: 'Value error, 追跡番号は 10 件までです' }] }, { status: 422 })
      if (nums.some((n) => n.length > 30)) return HttpResponse.json({ detail: [{ type: 'value_error', loc: ['body', 'tracking_numbers'], msg: 'Value error, 追跡番号は 1 件 30 文字までです' }] }, { status: 422 })
    }
    if (body.status === 'cancelled') return HttpResponse.json({ detail: 'キャンセルは専用のボタンから行ってください。' }, { status: 400 })
    return notFound()
  }),
  // 注文のキャンセル（専用。モックには注文が無いので 404）
  http.post('/api/orders/:id/cancel', () => notFound()),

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

  // 管理者の確認（管理画面に入るとき。モックでは常に管理者として 200 を返す）
  http.get('/api/admin/me', () => {
    return HttpResponse.json({ ok: true })
  }),

  // 価格計算の記録の一覧（/admin/price-calc 用。新しい順）
  http.get('/api/price-calc-entries', () => {
    return HttpResponse.json(store.priceCalc)
  }),

  // 価格計算の記録の追加（追加した行を返す）
  http.post('/api/price-calc-entries', async ({ request }) => {
    // 新しい価格計算記録の入力内容
    const body = (await request.json()) as PriceCalcEntryBody
    // mode は省略できる（本番の API と同じく、省略時は null で保存する）
    const created: PriceCalcEntry = { ...body, mode: body.mode ?? null, id: newMockId('price'), created_at: nowIso() }
    store.priceCalc.unshift(created)
    return HttpResponse.json(created)
  }),

  // 価格計算の記録の削除
  http.delete('/api/price-calc-entries/:id', ({ params }) => {
    store.priceCalc = store.priceCalc.filter((e) => e.id !== params.id)
    return HttpResponse.json({ ok: true })
  }),

  // 鉢の作家の一覧（/admin/price-calc 用）
  http.get('/api/pot-artists', () => {
    return HttpResponse.json(store.potArtists)
  }),

  // 鉢の作家の追加（追加した行を返す）
  http.post('/api/pot-artists', async ({ request }) => {
    // 新しい作家の表示名
    const { name } = (await request.json()) as { name: string }
    // 応答とモックストアに登録する作家レコード
    const created: PotArtist = { id: newMockId('artist'), name, created_at: nowIso() }
    store.potArtists.push(created)
    return HttpResponse.json(created)
  }),

  // 鉢の作家の削除
  http.delete('/api/pot-artists/:id', ({ params }) => {
    store.potArtists = store.potArtists.filter((a) => a.id !== params.id)
    return HttpResponse.json({ ok: true })
  }),

  // AI チャットの Q&A の一覧（?all=true なら無効も含む全件、無ければ有効なものだけ。表示順）
  http.get('/api/chat-qa', ({ request }) => {
    // 無効な Q&A も含めて返すかを決めるクエリ
    const all = new URL(request.url).searchParams.get('all') === 'true'
    /** 表示順に並べた Q&A */
    const sorted = [...store.chatQa].sort((a, b) => a.sort_order - b.sort_order)
    return HttpResponse.json(all ? sorted : sorted.filter((q) => q.enabled))
  }),

  // Q&A の追加（追加した行を返す）
  http.post('/api/chat-qa', async ({ request }) => {
    // 新しい Q&A の入力内容
    const body = (await request.json()) as ChatQABody
    // 応答とモックストアに登録する Q&A レコード
    const created: ChatQA = { ...body, id: newMockId('qa') }
    store.chatQa.push(created)
    return HttpResponse.json(created)
  }),

  // Q&A の更新（無ければ 404。更新後の行を返す）
  http.patch('/api/chat-qa/:id', async ({ params, request }) => {
    // 更新対象の Q&A が並んでいる位置
    const idx = store.chatQa.findIndex((q) => q.id === params.id)
    if (idx < 0) return notFound()
    // 更新項目に既存 ID を付けた Q&A レコード
    store.chatQa[idx] = { ...((await request.json()) as ChatQABody), id: store.chatQa[idx].id }
    return HttpResponse.json(store.chatQa[idx])
  }),

  // Q&A の削除
  http.delete('/api/chat-qa/:id', ({ params }) => {
    store.chatQa = store.chatQa.filter((q) => q.id !== params.id)
    return HttpResponse.json({ ok: true })
  }),

  // AI チャットの履歴（管理画面。新しい順。モックの 1 件だけ）
  http.get('/api/chat-logs', () => {
    /** モックの履歴 */
    const logs: ChatLog[] = [
      { id: 'mock-log-1', user_message: '次のイベントはいつですか？', ai_reply: 'イベント一覧ページをご覧ください。（モックの返事）', ip_hash: null, created_at: '2026-10-01T10:00:00Z' },
    ]
    return HttpResponse.json(logs)
  }),

  // 公開の AI チャット（AI には接続せず、決まった返事を返す）
  http.post('/api/chat', () => {
    return HttpResponse.json({ reply: 'これはモックの返事です。（開発用のモックでは AI に接続しません）' })
  }),

  // 画像・動画のアップロード（Storage には保存せず、public/img のローカル画像の URL を返す）
  http.post('/api/upload', () => {
    return HttpResponse.json({ url: '/img/logo-habitatoides.png' })
  }),
  http.post('/api/upload/video', () => {
    return HttpResponse.json({ url: '/img/mock-video.mp4' })
  }),

  // サイト画像の一括取得（?prefix= で始まるキーを、キー名の昇順で返す。未設定の枠も url: '' で含める）
  // 本物の API と同じく、prefix が空か、当てはまるキーが1つもなければ 404。
  // prefix=hue-color- のときは、本物と同じく hue-color-01〜06 と hue-color-study の7件を返す（昇順なので study が最後）
  http.get('/api/site-assets', ({ request }) => {
    // キーの頭の文字列（例: 'habitat-'）
    const prefix = new URL(request.url).searchParams.get('prefix') ?? ''
    // モックで扱う全キー（HUE の6枠と hue-color-study + Habitat Oides の14枠 + ei8ht plants の7枠 + 公式サイトの4枠）
    const allKeys = [
      ...Array.from({ length: 6 }, (_, index) => `hue-color-${String(index + 1).padStart(2, '0')}`),
      ...Object.keys(hueExtraImages),
      ...Object.keys(habitatMotionImages),
      ...Object.keys(ei8htPageImages),
      ...Object.keys(officialPageImages),
    ]
    // prefix で始まるキー（昇順）
    const keys = prefix ? allKeys.filter((key) => key.startsWith(prefix)).sort() : []
    if (keys.length === 0) return HttpResponse.json({ detail: 'Site asset not found' }, { status: 404 })
    return HttpResponse.json(keys.map((key) => ({ key, url: mockSiteAssetUrl(key) ?? '' })))
  }),

  // サイト画像の1件取得（HUE の6枚の写真・Habitat Oides の14枠・ei8ht plants の7枠・公式サイトの4枠）
  http.get('/api/site-assets/:key', ({ params }) => {
    // 保存済み URL（モックにないキーなら undefined）
    const url = mockSiteAssetUrl(String(params.key))
    if (url === undefined) return HttpResponse.json({ detail: 'Site asset not found' }, { status: 404 })
    return HttpResponse.json({ key: params.key, url })
  }),
  // サイト画像の保存（管理画面から URL を設定。'' なら画像を外す）
  http.put('/api/site-assets/:key', async ({ params, request }) => {
    // 保存先のキー
    const key = String(params.key)
    if (mockSiteAssetUrl(key) === undefined) return HttpResponse.json({ detail: 'Site asset not found' }, { status: 404 })
    // 管理画面から保存された公開画像 URL
    const body = await request.json() as { url: string }
    // 1. HUE の枠は並び順の配列へ、1-2. hue-color-study と 2. ei8ht plants の枠と 2-2. 公式サイトの枠と 3. Habitat Oides の枠はそれぞれのキーの辞書へ保存する
    const hueIndex = /^hue-color-0([1-6])$/.exec(key)?.[1]
    if (hueIndex) hueColorStudyImages[Number(hueIndex) - 1] = body.url
    else if (key in hueExtraImages) hueExtraImages[key] = body.url
    else if (key in ei8htPageImages) ei8htPageImages[key] = body.url
    else if (key in officialPageImages) officialPageImages[key] = body.url
    else habitatMotionImages[key] = body.url
    return HttpResponse.json({ key, url: body.url })
  }),

  // 設計書の目次（管理画面「設計書」用）
  http.get('/api/docs/tree', () => {
    return HttpResponse.json(MOCK_DOC_TREE)
  }),

  // 設計書の本文。?path= のファイルを Markdown の文字列で返す（無ければ 404）
  http.get('/api/docs/content', ({ request }) => {
    // 本文取得のクエリを読む URL
    const url = new URL(request.url)
    // doc/ からのパス
    const path = url.searchParams.get('path') ?? ''
    // 指定されたパスに対応する Markdown 本文
    const content = MOCK_DOC_CONTENTS[path]
    if (!content) return new HttpResponse(null, { status: 404 })
    return new HttpResponse(content, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
  }),

  // 広報: 提案の一覧（status・brand・channel・date で絞る）
  http.get('/api/pr/proposals', ({ request }) => {
    // 絞り込みのクエリ
    const q = new URL(request.url).searchParams
    return HttpResponse.json(store.prProposals.filter((p) =>
      (!q.get('status') || p.status === q.get('status'))
      && (!q.get('brand') || p.brand === q.get('brand'))
      && (!q.get('channel') || p.channel === q.get('channel'))
      && (!q.get('date') || p.target_date === q.get('date'))))
  }),

  // 広報: 提案の編集（無ければ 404。記事化済みは 409）
  http.patch('/api/pr/proposals/:id', async ({ params, request }) => {
    // 対象の提案
    const target = store.prProposals.find((p) => p.id === params.id)
    if (!target) return notFound()
    if (target.status === 'drafted') return HttpResponse.json({ detail: '記事の下書きにした案は編集できません' }, { status: 409 })
    // 送られた変更内容
    const body = (await request.json()) as PrProposalEditBody
    Object.assign(target, body, { edited: true, updated_at: nowIso() })
    return HttpResponse.json(target)
  }),

  // 広報: 採用
  http.post('/api/pr/proposals/:id/adopt', ({ params }) => {
    // 対象の提案
    const target = store.prProposals.find((p) => p.id === params.id)
    if (!target) return notFound()
    target.status = 'adopted'
    return HttpResponse.json(target)
  }),

  // 広報: 却下
  http.post('/api/pr/proposals/:id/reject', async ({ params, request }) => {
    // 対象の提案
    const target = store.prProposals.find((p) => p.id === params.id)
    if (!target) return notFound()
    // 送られた理由
    const body = (await request.json()) as { reason?: string }
    target.status = 'rejected'
    target.reject_reason = body.reason ?? null
    return HttpResponse.json(target)
  }),

  // 広報: 記事の下書き化（記事以外は 400。2 回目は created=false）
  http.post('/api/pr/proposals/:id/make-article', ({ params }) => {
    // 対象の提案
    const target = store.prProposals.find((p) => p.id === params.id)
    if (!target) return notFound()
    if (target.channel !== 'article') return HttpResponse.json({ detail: '記事の案ではありません' }, { status: 400 })
    if (target.article_id) return HttpResponse.json({ article_id: target.article_id, created: false })
    target.article_id = newMockId('article')
    target.status = 'drafted'
    return HttpResponse.json({ article_id: target.article_id, created: true })
  }),

  // 広報: 提案の生成（保存した件数だけ返す簡易版。実行の履歴にも足す）
  http.post('/api/pr/generate', async ({ request }) => {
    // 送られた入力
    const body = (await request.json()) as PrGenerateBody
    // 実行の ID
    const runId = newMockId('run')
    store.prRuns.unshift({
      id: runId, target_date: todayJst(), kind: 'manual', seq: store.prRuns.length + 1, status: 'succeeded', attempt_no: 1,
      proposals_saved: 1, discarded_count: 0, discard_reasons: {}, brand_results: {}, gemini_calls: 1, input_tokens: 0,
      output_tokens: 0, error_summary: null, started_at: nowIso(), finished_at: nowIso(), created_at: nowIso(),
    })
    store.prProposals.push({
      id: newMockId('pr'), target_date: todayJst(), channel: body.articles_only ? 'article' : 'threads', brand: body.brands?.[0] ?? 'hue', title: '追加の案',
      body: body.articles_only ? '記事だけの案です。' : 'もう一案です。', hashtags: [], rationale: '手動で作成', source_refs: [], image_idea: '', topic_key: '',
      status: 'proposed', reject_reason: null, edited: false, article_id: null, run_id: runId, created_at: nowIso(), updated_at: nowIso(),
    })
    return HttpResponse.json({
      status: 'succeeded', run_id: runId, target_date: todayJst(), proposals_saved: 1, discarded_count: 0, discard_reasons: {}, brand_results: {},
    })
  }),

  // 広報: 実行の履歴
  http.get('/api/pr/runs', () => HttpResponse.json(store.prRuns)),

  // 広報: 状態
  http.get('/api/pr/status', () => {
    // 今日の提案の数
    const today = store.prProposals.filter((p) => p.target_date === todayJst()).length
    // 返す状態
    const info: PrStatusInfo = {
      configured: true, model: 'mock', month: todayJst().slice(0, 7), monthly_calls: 3, monthly_limit: 100, today: todayJst(),
      manual_used_today: 0, manual_limit: 3, manual_remaining_today: 3, has_proposals_today: today > 0, proposals_today: today,
      enabled_brands: ['ei8htplants', 'habitat-oides', 'hue'], latest_run: store.prRuns[0] ?? null,
    }
    return HttpResponse.json(info)
  }),

  // 会員 API・管理者の会員 API・開発用の Supabase Auth の代わり（mocks/memberHandlers.ts）
  ...memberHandlers,

  // 上のどれにも当たらない /api/ の通信。開発用のモック（npm run mock）で本物のバックエンド（vite の中継先 8000）へ
  // 流れないよう、ここで止めて 501 を返す（モックに足りない API があれば、上にハンドラを足す）
  http.all('/api/*', ({ request }) => {
    return HttpResponse.json({ detail: `MSW のモックに無い API です: ${request.method} ${new URL(request.url).pathname}` }, { status: 501 })
  }),
]
