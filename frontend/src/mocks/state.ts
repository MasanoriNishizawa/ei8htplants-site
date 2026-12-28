// MSW のモックのハンドラー同士が共有する「状態」（メモリに持つデータ）の置き場所。
// 状態はすべてここに 1 つだけ置き、handlers/ 以下の各ファイルは同じものを import して読み書きする（コピーを作らない）。
// テストごとに初期状態へ戻す resetSavedMockData もここに置く（外からは今までどおり handlers.ts から import する）
import { MOCK_PRODUCTS, MOCK_STOCKISTS, MOCK_GALLERY, MOCK_SESSIONS, MOCK_RESERVATIONS, MOCK_EVENT_APPLICATIONS } from './data'
import { PAGE_IMAGE_BRANDS } from '../lib/pageImages/pageImageSlots'
import { resetMemberMockData, resetPointMockData } from './memberHandlers'
import { todayJst } from '../lib/localDate'
import type {
  Article,
  ChatQA,
  Collaboration,
  Event,
  EventAdminInfo,
  EventApplication,
  EventFinances,
  GalleryImage,
  MediaAppearance,
  PotArtist,
  PrProposal,
  PrRun,
  PriceCalcEntry,
  Product,
  Reservation,
  Stockist,
  WsSession,
} from '../lib/api/api'

/** 送料設定のモック用の都道府県名（北から順の 47 件） */
export const MOCK_PREFECTURE_NAMES = [
  '北海道', '青森県', '岩手県', '宮城県', '秋田県', '山形県', '福島県',
  '茨城県', '栃木県', '群馬県', '埼玉県', '千葉県', '東京都', '神奈川県',
  '新潟県', '富山県', '石川県', '福井県', '山梨県', '長野県', '岐阜県', '静岡県', '愛知県',
  '三重県', '滋賀県', '京都府', '大阪府', '兵庫県', '奈良県', '和歌山県',
  '鳥取県', '島根県', '岡山県', '広島県', '山口県',
  '徳島県', '香川県', '愛媛県', '高知県',
  '福岡県', '佐賀県', '長崎県', '熊本県', '大分県', '宮崎県', '鹿児島県', '沖縄県',
]

/** 送料表のモック用の版（PUT のたびに変わる。送られた版が合わなければ 409） */
export let mockShippingVersion = 'v1'

/** 送料のモックで扱う発送サイズ（小さい順。api.ts から実行時の値は import しない） */
export const MOCK_SHIPPING_SIZES = [60, 80, 100, 120, 140, 160, 180, 200]

/** 送料の初期値（ヤマトの表のうち、東京都向け（関東）の値。サイズ → 円） */
export const MOCK_INITIAL_FEES: Record<number, number> = { 60: 940, 80: 1230, 100: 1530, 120: 2040, 140: 2630, 160: 3020, 180: 3680, 200: 4470 }

/**
 * 送料設定の初期の一覧を作る（全サイズ × 47 都道府県。どの都道府県も東京都向けの値）
 * @returns サイズ昇順・北から順の送料の一覧
 */
function initialMockShippingRates(): { size: number; prefecture: string; fee: number }[] {
  return MOCK_SHIPPING_SIZES.flatMap((size) => MOCK_PREFECTURE_NAMES.map((prefecture) => ({ size, prefecture, fee: MOCK_INITIAL_FEES[size] })))
}

/** 送料設定のモック用の保存内容（最初は全国で東京都向けの値。PUT で書き換わる） */
export let mockShippingRates: { size: number; prefecture: string; fee: number }[] = initialMockShippingRates()

/**
 * 保存（PUT）された管理情報。イベントID → 管理情報
 * ブラウザのメモリ上だけに持つため、ページを再読み込みすると空に戻る（E2E の各テストに影響しない）
 */
export const savedAdminInfo: Record<string, EventAdminInfo> = {}

/** 管理画面から保存した HUE の6画像 URL を並び順で保持する（Storage と同様、ブラウザのメモリだけ） */
export const hueColorStudyImages = Array(6).fill('') as string[]

/**
 * HUE の6枠のほかに、本物の API（backend/app/routes/site_assets.py の HUE_COLOR_KEYS）が持つ hue-color-study の URL。キー → URL
 * ページの枠の一覧（pageImageSlots.ts）にはないが、本物と同じく prefix=hue-color- の一括取得で返すために持つ。初期値は ''（未設定）
 */
export const hueExtraImages: Record<string, string> = { 'hue-color-study': '' }

/**
 * Habitat Oides の画像の URL。キー → URL。右下のサインはプロジェクト内のファイルだけで出すので、ここには持たない
 * - トップページの動く画像（habitat-hero-01〜05・habitat-object-01〜06 の11枠）
 *   placeholder（空の枠）の表示を確かめられるよう、初期値は hero-01 と object-01 だけに /img 以下の既存画像を入れ、ほかは ''（未設定）にする
 * - ページの写真（habitat-world・habitat-workshop-photo・habitat-workshop-main の3枠）。初期値は ''（公開ページはプロジェクト内の画像を出す）
 * HUE と同じくブラウザのメモリだけに持つ
 */
export const habitatMotionImages: Record<string, string> = Object.fromEntries(
  PAGE_IMAGE_BRANDS['habitat-oides'].slots.map(({ key }) => [key, ({
    'habitat-hero-01': '/img/habitatOides/habitat_oides_workshop_main.jpg',
    'habitat-object-01': '/img/logo-habitatoides.png',
  } as Record<string, string>)[key] ?? '']),
)

/**
 * ei8ht plants の各ページの画像（ei8ht-hero・ei8ht-wordmark・ei8ht-about-hero・ei8ht-plant-01〜04）の URL。キー → URL
 * 初期値はすべて ''（未設定。公開ページはプロジェクト内の画像を出す）。HUE と同じくブラウザのメモリだけに持つ
 */
export const ei8htPageImages: Record<string, string> = Object.fromEntries(PAGE_IMAGE_BRANDS.ei8htplants.slots.map(({ key }) => [key, '']))

/**
 * 公式サイト（/official 以下）の画像（official-hero・official-brand-ei8ht・official-brand-habitat・official-brand-hue）の URL。キー → URL
 * 初期値はすべて ''（未設定。公開ページはプロジェクト内の画像・今までどおりの出し方をする）。HUE と同じくブラウザのメモリだけに持つ
 */
export const officialPageImages: Record<string, string> = Object.fromEntries(PAGE_IMAGE_BRANDS.official.slots.map(({ key }) => [key, '']))

/**
 * 保存（PUT）された収支。イベントID → 収支
 * 管理情報と同じく、ページを再読み込みすると空に戻る
 */
export const savedFinances: Record<string, EventFinances> = {}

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
export const store = {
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
export const mockCompletedCheckouts: Record<string, string> = {}

/**
 * モックの ID を作る
 * @param prefix - 種類を見分ける頭の文字（例: 'article'）
 * @returns 「頭の文字-通し番号」の ID
 */
export function newMockId(prefix: string): string {
  mockSeq += 1
  return `mock-${prefix}-${mockSeq}`
}

/**
 * 送料表の保存内容と版を書き換える（import した側からは let に代入できないので、この関数を通す）
 * @param rates - 保存する送料の一覧
 * @param version - 新しい版
 * @returns なし
 */
export function saveMockShipping(rates: { size: number; prefecture: string; fee: number }[], version: string): void {
  mockShippingRates = rates
  mockShippingVersion = version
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
