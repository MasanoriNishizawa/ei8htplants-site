// MSW のモック（handlers.ts）が返す固定のデータ。Vitest と E2E（`npm run mock:e2e`）で、本物のバックエンドの代わりに使う
import type { EventApplication } from '../lib/api/apiTypes'
import type { Event, EventFinances, EventAdminInfo, AdminInfoDashboardItem, GalleryImage, Stockist, Product, Reservation, WsSession } from '../lib/api/api'

/** 設計書の目次（GET /api/docs/tree）の 1 項目（type: ファイルかフォルダか、name: 表示名、path: doc/ からのパス、children: フォルダの中身） */
type DocTreeNode = { type: 'file' | 'dir'; name: string; path: string; children?: DocTreeNode[] }

/** 管理画面「設計書」の目次のモック */
export const MOCK_DOC_TREE: DocTreeNode[] = [
  {
    type: 'dir', name: '03_PM', path: '03_PM',
    children: [
      { type: 'file', name: '05_エージェント設計書.md', path: '03_PM/05_エージェント設計書.md' },
    ],
  },
  {
    type: 'dir', name: '04_TEST', path: '04_TEST',
    children: [
      { type: 'file', name: '01_マスターテスト計画書.md', path: '04_TEST/01_マスターテスト計画書.md' },
      { type: 'file', name: '07_テストケース一覧.md', path: '04_TEST/07_テストケース一覧.md' },
    ],
  },
]

/** 設計書の本文のモック（パス → Markdown の本文）。ここに無いパスは 404 を返す */
export const MOCK_DOC_CONTENTS: Record<string, string> = {
  '03_PM/05_エージェント設計書.md': `# PM-05 — エージェント設計書 (Agent Architecture)

## エージェント一覧

| エージェント | 役割 | ツール |
|---|---|---|
| pm | オーケストレーター | Bash, Read, Write, Edit, TodoWrite, Agent |
| qa | テスト実行・コードレビュー | Bash, Read, Write, Edit, TodoWrite |
| deploy | ビルド・コミット・プッシュ | Bash, Read, TodoWrite |

## qa チェックリスト

\`\`\`bash
cd frontend && npx tsc --noEmit
cd frontend && npx vitest run
cd backend && python -m pytest
cd frontend && npx playwright test
\`\`\`
`,
  '04_TEST/01_マスターテスト計画書.md': `# TEST-01 — マスターテスト計画書

## テストレベル

| テストレベル | ツール | 実行コマンド |
|---|---|---|
| UT / IT | Vitest / pytest | \`npm test\` / \`python -m pytest\` |
| ST | Playwright | \`npm run test:e2e\` |

## 合否基準

1. \`npx tsc --noEmit\` がエラーなし
2. Vitest 全ケース PASS
3. pytest 全ケース PASS
4. Playwright 全ケース PASS
`,
  '04_TEST/07_テストケース一覧.md': `# TEST-07 — テストケース一覧

## フロントエンド テストケース

| テスト ID | ケース | 状態 |
|---|---|---|
| FE-A-01 | fiscalYear: 4月は同年 | PASS |
| FE-D-01 | EventCard: 初期表示 | PASS |

## バックエンド テストケース

| テスト ID | ケース | 状態 |
|---|---|---|
| BE-A-01 | _calc_is_past: 過去の開始日 | PASS |
`,
}

/**
 * 開催前のイベント（GET /api/events）のモック
 * - mock-upcoming-1: 写真 2 枚・WS あり（予約制）・イベントページの文章あり
 * - mock-upcoming-2: HUE のみ・WS なし・写真なし
 * - mock-no-time: 時間・ブランドが未設定のイベント（未設定の表示を確かめる用）
 * - mock-ws-dates: 4 日間のうち、ワークショップを 7/2（金）と 7/4（日）だけ実施するイベント（ws_dates あり。枠は MOCK_SESSIONS）
 */
export const MOCK_EVENTS: Event[] = [
  {
    id: 'mock-upcoming-1',
    slug: 'green-market-2027',
    name: 'Green Market 2027',
    start_date: '2027-04-05',
    end_date: '2027-04-06',
    time: '10:00〜17:00',
    location: '代々木公園 イベント広場',
    booth_number: 'A-12',
    address: '東京都渋谷区代々木神園町2-1',
    official_url: 'https://example.com/green-market',
    brands: ['ei8ht plants', 'Habitat Oides'],
    has_workshop: true,
    ws_requires_reservation: true,
    is_past: false,
    display_order: 1,
    // 写真の左右矢印（前へ・次へ）の位置を画面テストで確かめるため、写真を2枚持たせる
    // 外部に接続しないよう public/img のローカル画像を使う（EventSite は height: auto のため、読み込めないと写真の高さが 0 になる）
    images: [
      { id: 'img-1', url: '/img/habitatOides/habitat_oides_hero.jpg', display_order: 1 },
      { id: 'img-2', url: '/img/habitatOides/habitat_oides_workshop_main.jpg', display_order: 2 },
    ],
    page_content: {
      hero: { tagline: '緑とともに過ごす週末', subtitle: '全国から集まるプランツショップ' },
      concept: '植物と暮らしをテーマにした野外マーケット。',
    },
    daily_times: null,
  },
  {
    id: 'mock-upcoming-2',
    slug: null,
    name: 'HUE POP-UP at Spiral',
    start_date: '2027-05-15',
    end_date: '2027-05-18',
    time: '11:00〜20:00',
    location: 'スパイラルガーデン',
    booth_number: null,
    address: '東京都港区南青山5-6-23',
    official_url: null,
    brands: ['HUE by ei8ht plants'],
    has_workshop: false,
    ws_requires_reservation: false,
    is_past: false,
    display_order: 2,
    images: [],
    page_content: null,
    daily_times: null,
  },
  {
    id: 'mock-no-time',
    slug: null,
    name: 'time 未設定のイベント',
    start_date: '2027-06-01',
    end_date: '2027-06-01',
    time: null,
    location: 'テスト会場',
    booth_number: null,
    address: null,
    official_url: null,
    brands: [],
    has_workshop: false,
    ws_requires_reservation: false,
    is_past: false,
    display_order: 3,
    images: [],
    page_content: null,
    daily_times: null,
  },
  {
    // 特定の日だけワークショップを実施するイベント（E2E で、予約日の選択肢・日ごとの枠・枠なしの日の送信を確かめる用）
    id: 'mock-ws-dates',
    slug: 'plants-weekend-2027',
    name: 'Plants Weekend 2027',
    start_date: '2027-07-01',
    end_date: '2027-07-04',
    time: '10:00〜17:00',
    location: '横浜赤レンガ倉庫 イベント広場',
    booth_number: 'B-3',
    address: '神奈川県横浜市中区新港1-1',
    official_url: null,
    brands: ['Habitat Oides'],
    has_workshop: true,
    ws_requires_reservation: true,
    is_past: false,
    display_order: 4,
    images: [],
    page_content: null,
    daily_times: null,
    // 7/2（金）と 7/4（日）だけ実施する。7/2 は時間枠 2 つ（1 つは満席）、7/4 は枠なし（時間指定なしで予約受付）
    ws_dates: ['2027-07-02', '2027-07-04'],
  },
]

/**
 * 最初から保存されている WS の時間枠（GET /api/events/:id/sessions）。イベント ID → 時間枠
 * - mock-ws-dates: 7/2（金）だけの枠が 2 つ（13:00〜14:00 は満席）。7/4（日）は枠なし
 * ほかのイベントは枠なし（管理画面で保存するとメモリに持つ）
 */
export const MOCK_SESSIONS: Record<string, WsSession[]> = {
  'mock-ws-dates': [
    { id: 'mock-ws-dates-s1', event_id: 'mock-ws-dates', time_label: '11:00〜12:00', max_participants: 6, reserved_count: 2, display_order: 0, session_date: '2027-07-02' },
    { id: 'mock-ws-dates-s2', event_id: 'mock-ws-dates', time_label: '13:00〜14:00', max_participants: 4, reserved_count: 4, display_order: 1, session_date: '2027-07-02' },
  ],
}

/**
 * 最初から入っている WS の予約（GET /api/reserves）
 * - mock-ws-dates の 7/2（金）11:00〜12:00 に 2 名（MOCK_SESSIONS の reserved_count 2 と合わせる）。
 *   イベント編集でこの日時の枠を消して保存すると、移し先が無いので 409 になる（E2E で使う）
 */
export const MOCK_RESERVATIONS: Reservation[] = [
  {
    id: 'mock-reservation-ws-dates-1',
    event_id: 'mock-ws-dates',
    name: '予約 太郎',
    email: 'taro@example.com',
    phone: null,
    participants: 2,
    note: null,
    status: 'pending',
    session_id: 'mock-ws-dates-s1',
    bring_plant: false,
    bring_pot: false,
    preferred_date: '2027-07-02',
    preferred_time: '11:00〜12:00',
    created_at: '2027-06-01T01:00:00Z',
    email_failed: false,
  },
]

/** 終了したイベント（GET /api/events?past=true）のモック。アーカイブの文章を持つ */
export const MOCK_PAST_EVENTS: Event[] = [
  {
    id: 'mock-past-1',
    slug: 'habitat-2026',
    name: 'Habitat Exhibition 2026',
    start_date: '2026-09-20',
    end_date: '2026-09-22',
    time: '10:00〜18:00',
    location: '渋谷ヒカリエ 8F',
    booth_number: null,
    address: '東京都渋谷区渋谷2-21-1',
    official_url: null,
    brands: ['Habitat Oides'],
    has_workshop: true,
    ws_requires_reservation: true,
    is_past: true,
    display_order: 0,
    images: [
      { id: 'img-past-1', url: 'https://placehold.co/600x800/8fb8c4/ffffff?text=Habitat+2026', display_order: 1 },
    ],
    page_content: {
      archive: { enabled: true, title: 'アーカイブ', message: 'ご来場ありがとうございました。' },
    },
    daily_times: null,
  },
]

/** イベントの収支のモック（mock-past-1 の分だけ。ほかのイベントは 404） */
export const MOCK_FINANCES: EventFinances[] = [
  {
    id: 'fin-1',
    event_id: 'mock-past-1',
    sales: 320000,
    booth_fee: 50000,
    distance: 20,
    gas_price: 170,
    expressway_toll: 3000,
    accommodation: 0,
    ws_participants: 8,
    payment_flag: true,
    ws_payment_done: false,
    other_expenses: 5000,
    other_expenses_note: '消耗品',
    notes: null,
    updated_at: '2026-09-25T10:00:00Z',
  },
]

/**
 * イベントID → 管理情報のモック。ここにないイベントは未入力（{}）として返す
 * mock-past-1 は出店要項（文章と画像3枚）を持つ。画像は外部に接続しないよう public/img のローカル画像を使う
 */
export const MOCK_ADMIN_INFO: Record<string, EventAdminInfo> = {
  'mock-past-1': {
    guidelines_text: '出店要項モック本文\n搬入は9時までに完了してください。',
    guidelines_image_urls: [
      '/img/logo-ei8htplants.png',
      '/img/logo-habitatoides.png',
      '/img/logo-hue.png',
    ],
  },
}

/**
 * 管理画面ダッシュボード（GET /api/events/admin-info/dashboard）のモック。MOCK_EVENTS・MOCK_PAST_EVENTS のイベントに合わせている
 * - mock-past-1: 終了済みだが出店料が未払いで期限切れ（「出店料の支払い」の先頭に赤で出る）
 * - mock-upcoming-1: 搬入・搬出・ホテル・出店料・期限がすべて入っている
 * - mock-upcoming-2: 出店料だけ入っていて期限が未設定・搬入などは未入力
 * - mock-no-time: 出店料は支払い済み（「出店料の支払い」には出ない）
 * 日付は固定なので、「期限まで何日」「今日から60日以内」の表示を画面テストで確かめるときはブラウザの時計を固定する
 */
export const MOCK_ADMIN_DASHBOARD: AdminInfoDashboardItem[] = [
  {
    event_id: 'mock-past-1',
    name: 'Habitat Exhibition 2026',
    start_date: '2026-09-20',
    end_date: '2026-09-22',
    location: '渋谷ヒカリエ 8F',
    carry_in_time: '2026-09-19T15:00',
    carry_in_end_time: '16:00',
    carry_out_time: '2026-09-22T19:00',
    carry_out_end_time: '19:30',
    hotel_name: null,
    booth_fee: 50000,
    booth_fee_pay_method: '事前振込',
    booth_fee_due: '2026-09-10',
    booth_fee_paid: false,
  },
  {
    event_id: 'mock-upcoming-1',
    name: 'Green Market 2027',
    start_date: '2027-04-05',
    end_date: '2027-04-06',
    location: '代々木公園 イベント広場',
    carry_in_time: '2027-04-05T08:00',
    carry_in_end_time: '09:00',
    carry_out_time: '2027-04-06T18:00',
    carry_out_end_time: '18:30',
    hotel_name: 'ホテル代々木',
    booth_fee: 14000,
    booth_fee_pay_method: '事前振込',
    booth_fee_due: '2027-03-20',
    booth_fee_paid: false,
  },
  {
    event_id: 'mock-upcoming-2',
    name: 'HUE POP-UP at Spiral',
    start_date: '2027-05-15',
    end_date: '2027-05-18',
    location: 'スパイラルガーデン',
    carry_in_time: null,
    carry_out_time: null,
    hotel_name: null,
    booth_fee: 30000,
    booth_fee_pay_method: '当日現金',
    booth_fee_due: null,
    booth_fee_paid: false,
  },
  {
    event_id: 'mock-no-time',
    name: 'time 未設定のイベント',
    start_date: '2027-06-01',
    end_date: '2027-06-01',
    location: 'テスト会場',
    carry_in_time: null,
    carry_out_time: null,
    hotel_name: null,
    booth_fee: 10000,
    booth_fee_pay_method: '当日現金',
    booth_fee_due: null,
    booth_fee_paid: true,
  },
]

/** 公開ギャラリーの写真のモック（ブランドごとに 1 枚） */
export const MOCK_GALLERY: GalleryImage[] = [
  { id: 'g-1', url: 'https://placehold.co/400x500/c8d8c4/ffffff?text=Gallery+1', alt: '植物 1', brand: 'ei8ht plants', display_order: 1 },
  { id: 'g-2', url: 'https://placehold.co/400x500/d4c8b8/ffffff?text=Gallery+2', alt: '植物 2', brand: 'Habitat Oides', display_order: 2 },
  { id: 'g-3', url: 'https://placehold.co/400x500/b8ccd4/ffffff?text=Gallery+3', alt: '植物 3', brand: 'HUE', display_order: 3 },
]

/** 取扱店のモック（エリアの違う 2 店） */
export const MOCK_STOCKISTS: Stockist[] = [
  { id: 's-1', name: 'Botany Tokyo', area: '東京', address: '東京都目黒区中目黒1-2-3', url: 'https://example.com', brands: ['ei8ht plants'] },
  { id: 's-2', name: 'Green Shop Osaka', area: '大阪', address: '大阪府大阪市中央区1-1-1', url: null, brands: ['Habitat Oides', 'ei8ht plants'] },
]

/** 商品のモック（在庫ありの 2 点と品切れの 1 点） */
export const MOCK_PRODUCTS: Product[] = [
  {
    id: 'p-1',
    name: 'Habitat Style Pot S',
    description: 'ハビタットスタイルのミニポット',
    price: 3800,
    stock: 5,
    image_urls: ['https://placehold.co/400x400/d8cfc4/ffffff?text=Pot+S'],
    tags: [],
    is_published: true,
    display_order: 1,
    category: null,
    brands: ['ei8htplants', 'habitat-oides'],
    created_at: '2026-01-01T00:00:00Z',
    shipping_size: 60,
  },
  {
    id: 'p-2',
    name: 'Habitat Style Pot M',
    description: 'ハビタットスタイルのミディアムポット',
    price: 6800,
    stock: 3,
    image_urls: ['https://placehold.co/400x400/c4cfd8/ffffff?text=Pot+M'],
    tags: [],
    is_published: true,
    display_order: 2,
    category: null,
    brands: ['ei8htplants', 'hue'],
    created_at: '2026-01-01T00:00:00Z',
    shipping_size: 60,
  },
  // 品切れ商品（stock=0）。shop.spec.ts の在庫切れ表示テスト用
  {
    id: 'p-sold-out',
    name: 'Habitat Style Pot L (Sold Out)',
    description: '品切れテスト用のラージポット',
    price: 9800,
    stock: 0,
    image_urls: ['https://placehold.co/400x400/d0c0b0/ffffff?text=Pot+L'],
    tags: [],
    is_published: true,
    display_order: 3,
    category: null,
    brands: ['ei8htplants'],
    created_at: '2026-01-01T00:00:00Z',
    shipping_size: 60,
  },
]

/**
 * 管理画面「応募一覧」（GET /api/event-applications）のモックの初期データ。
 * 日付は固定。応募中 2 件（うち 1 件は締切が近い想定）・出店 1 件・落選 1 件
 * - mock-app-1: 応募中（応募締切 2099-01-10。画面テストでは時計を固定して「締切が近い」を確かめる）
 * - mock-app-2: 応募中（締切が先）
 * - mock-app-3: 出店済み（event_id が mock-upcoming-1 のイベントに結びつく）
 * - mock-app-4: 落選
 */
export const MOCK_EVENT_APPLICATIONS: EventApplication[] = [
  {
    id: 'mock-app-1', name: '春のグリーンフェスタ', start_date: '2099-04-10', end_date: '2099-04-11', time: '10:00〜17:00',
    location: '大阪城公園', address: '大阪府大阪市中央区大阪城1-1', booth_fee: 15000, booth_size: '3m×3m',
    brands: ['ei8ht plants'], official_url: 'https://example.com/green', apply_deadline: '2099-01-10', result_date: '2099-02-01',
    notes: null, status: 'applied', event_id: null,
  },
  {
    id: 'mock-app-2', name: '夏の植物市', start_date: '2099-07-20', end_date: null, time: null,
    location: '神戸ハーバーランド', address: null, booth_fee: null, booth_size: null,
    brands: [], official_url: null, apply_deadline: '2099-05-01', result_date: null,
    notes: '要メール連絡', status: 'applied', event_id: null,
  },
  {
    id: 'mock-app-3', name: '秋のマルシェ', start_date: '2098-10-05', end_date: null, time: '11:00〜16:00',
    location: '京都市役所前', address: '京都府京都市中京区', booth_fee: 8000, booth_size: '2m×2m',
    brands: ['HUE by ei8ht plants'], official_url: null, apply_deadline: '2098-08-01', result_date: '2098-08-20',
    notes: null, status: 'accepted', event_id: 'mock-upcoming-1',
  },
  {
    id: 'mock-app-4', name: '冬のクラフト展', start_date: '2098-12-01', end_date: null, time: null,
    location: '名古屋栄', address: null, booth_fee: 12000, booth_size: null,
    brands: [], official_url: null, apply_deadline: null, result_date: '2098-10-01',
    notes: null, status: 'rejected', event_id: null,
  },
]
