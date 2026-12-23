// MSW のモックの会員 API（/api/members/me...・/api/admin/members...）と、開発用の Supabase Auth の代わり。
// handlers.ts の一覧に組み込む（本物のバックエンド・Supabase にはつながない）。
//
// 開発サーバー（npm run mock）で会員の画面を確かめるための作り:
// - 会員用の Supabase クライアントからの Auth（/auth/v1/...）の通信（モックのときだけ付く印のヘッダー
//   MOCK_MEMBER_CLIENT_HEADER で見分ける）は、すべてこのモックが受ける。ログイン・登録できるのは「@member.test」で終わる
//   メールアドレスだけで、それ以外・知らないトークンは失敗の応答を返す（本物の Supabase へは通さない）
// - 印の無い通信（管理画面のログインなど）は passthrough で本物へ通す（管理画面の今の動きを変えない）
// - 最初から使える会員: demo@member.test / password123（会員情報と注文 2 件つき）
// - 登録（signUp）したアカウントは、確認メールの代わりにすぐ確認済みになる（ログインできる）
// - VITE_SUPABASE_URL が無い環境では Auth の代わりは作らない（会員の画面は「利用できません」になる）
import { http, HttpResponse, passthrough } from 'msw'
import { MOCK_MEMBER_CLIENT_HEADER } from '../lib/member/memberConfig'

/** モックの会員のメールアドレスの末尾（これで終わるメールアドレスだけ、モックでログイン・登録できる） */
const MOCK_MEMBER_EMAIL_SUFFIX = '@member.test'
/** モックが発行するトークン・セッション ID の頭（モックのトークンだと見分けやすくするため） */
const MOCK_TOKEN_PREFIX = 'mock-member'

/** モックの会員 1 人の保存内容 */
interface MockMember {
  /** ユーザー ID */
  userId: string
  /** メールアドレス */
  email: string
  /** パスワード */
  password: string
  /** members の行を作ったか（initialize 済みか） */
  initialized: boolean
  /** 会員情報の 8 項目 */
  profile: Record<string, string | null>
  /** 登録の日時 */
  createdAt: string
  /** 会員情報の更新の日時 */
  updatedAt: string
  /** 退会の日時（退会していなければ null） */
  withdrawnAt: string | null
}

/** モックのアクセストークン 1 つの中身 */
interface MockToken {
  /** ユーザー ID */
  userId: string
  /** パスワードでログインした時刻（ミリ秒。退会の再認証の確認に使う） */
  passwordLoginAt: number
}

/** モックの注文 1 件（購入履歴の詳細の形） */
interface MockMemberOrder {
  /** 注文した会員のユーザー ID */
  memberId: string
  /** 詳細の応答そのもの */
  detail: Record<string, unknown> & { id: string; created_at: string; status: string; total: number; delivery_method: string | null; event_name: string | null }
}

/** 会員情報の 8 項目の名前 */
const PROFILE_KEYS = ['name', 'name_kana', 'phone', 'postal_code', 'prefecture', 'city', 'address_line1', 'address_line2']
/** 会員情報の項目ごとの長さの上限（backend と同じ） */
const PROFILE_MAX: Record<string, number> = { name: 100, name_kana: 100, phone: 30, postal_code: 10, prefecture: 10, city: 100, address_line1: 200, address_line2: 200 }

/** モックの会員（ユーザー ID → 会員） */
const members = new Map<string, MockMember>()
/** モックのアクセストークン・リフレッシュトークン（トークン → 中身） */
const tokens = new Map<string, MockToken>()
/** モックの注文 */
let memberOrders: MockMemberOrder[] = []
/** 退会の削除待ちの件数（管理画面の再試行で 0 になる） */
let pendingDeletions = 0
/** トークンの通し番号 */
let tokenSeq = 0

/**
 * 今の日時を ISO 形式で返す
 * @returns ISO 形式の日時
 */
function nowIso(): string {
  return new Date().toISOString()
}

/**
 * 最初の状態に戻す（demo@member.test と注文 2 件だけにする）
 * @returns なし
 */
export function resetMemberMockData(): void {
  members.clear()
  tokens.clear()
  pendingDeletions = 1
  /** 最初からいる会員のユーザー ID */
  const demoId = '00000000-0000-4000-8000-00000000d001'
  members.set(demoId, {
    userId: demoId, email: 'demo@member.test', password: 'password123', initialized: true,
    profile: { name: '山田 花子', name_kana: 'ヤマダ ハナコ', phone: '090-0000-0000', postal_code: '1500001', prefecture: '東京都', city: '渋谷区', address_line1: '神宮前1-1-1', address_line2: null },
    createdAt: '2026-12-01T01:00:00.000Z', updatedAt: '2026-12-01T01:00:00.000Z', withdrawnAt: null,
  })
  memberOrders = [
    {
      memberId: demoId,
      detail: {
        id: 'a1b2c3d4-0000-4000-8000-000000000001', order_no: 'A1B2C3D4', created_at: '2026-12-10T03:00:00.000Z', status: 'shipped',
        subtotal: 8800, shipping_fee: 1230, total: 10030, delivery_method: 'standard', event_name: null,
        points_used: 300, points_awarded: 85,
        items: [{ product_name: 'アガベ チタノタ', price: 8800, quantity: 1 }],
        pickup_code: null, cod_shipping_fee: null, carrier: 'ヤマト運輸', tracking_number: '1234-5678-9012', tracking_url: null,
        customer_name: '山田 花子', customer_email: 'demo@member.test', customer_phone: '090-0000-0000', postal_code: '1500001',
        prefecture: '東京都', city: '渋谷区', address_line1: '神宮前1-1-1', address_line2: null, note: null,
      },
    },
    {
      memberId: demoId,
      detail: {
        id: 'e5f6a7b8-0000-4000-8000-000000000002', order_no: 'E5F6A7B8', created_at: '2026-12-15T05:00:00.000Z', status: 'paid',
        subtotal: 4400, shipping_fee: 0, total: 4400, delivery_method: 'event', event_name: 'ei8ht plants POP UP',
        points_used: null, points_awarded: null,
        items: [{ product_name: 'HUE 陶器鉢 S', price: 2200, quantity: 2 }],
        pickup_code: 'P-1234', cod_shipping_fee: null, carrier: null, tracking_number: null, tracking_url: null,
        customer_name: '山田 花子', customer_email: 'demo@member.test', customer_phone: '090-0000-0000', postal_code: '1500001',
        prefecture: '東京都', city: '渋谷区', address_line1: '神宮前1-1-1', address_line2: null, note: null,
      },
    },
  ]
}
resetMemberMockData()

/** モックのポイント履歴 1 件 */
interface MockPointEntry {
  /** 台帳の ID */
  id: number
  /** 会員のユーザー ID */
  userId: string
  /** 種類（hold・release・grant・revoke・refund・expire・adjust・venue_grant・venue_revoke・venue_use・venue_use_refund） */
  kind: string
  /** 増減 */
  delta: number
  /** 操作後の残高 */
  balanceAfter: number
  /** 理由（手動調整のとき） */
  reason: string | null
  /** 操作した管理者の ID */
  actorId: string | null
  /** 日時 */
  createdAt: string
}

/** モックのポイント設定（初期は OFF。既存の画面は「準備中」のまま動く） */
const pointSettings = { enabled: false, rate_bp: 100, updated_at: null as string | null, updated_by: null as string | null, history: [] as { rate_bp: number; enabled: boolean; changed_by: string | null; changed_at: string }[] }
/** モックの会員ごとのポイント残高（無ければ 0） */
const pointBalances = new Map<string, number>()
/** モックのポイント履歴（古い順に追加。返すときは新しい順にする） */
let pointLedger: MockPointEntry[] = []
/** 手動調整の operation_id → 結果（同じ ID の再送で二重に反映しないため） */
const pointOperations = new Map<string, { delta: number; reason: string; balance: number }>()

/** モックの会場での付与 1 件（一覧の応答の形に近い内容） */
interface MockVenueGrant {
  /** 付与の記録の ID */
  id: string
  /** 金額（円） */
  amountYen: number
  /** 付与率（100 = 1%） */
  rateBp: number
  /** 付与したポイント */
  points: number
  /** 使ったポイント（0 なら使用なし） */
  usedPoints: number
  /** 日時 */
  createdAt: string
  /** 取り消し済みか */
  revoked: boolean
  /** 取り消しの理由 */
  revokeReason: string | null
}
/** モックの会場での付与（古い順に追加。返すときは新しい順） */
let venueGrants: MockVenueGrant[] = []
/** 会場の付与の operation_id → 結果（同じ ID の再送は duplicate にするため） */
const venueOperations = new Map<string, { grantId: string; points: number; usedPoints: number; balance: number }>()
/** 付与に使い終わったトークン（再び使うと token_used） */
const venueUsedTokens = new Set<string>()
/** モックの会場の確認で見せる会員の残高 */
let venueBalance = 1200
/** 会員証のトークン → 会員が選んだ使用ポイント（発行のときに結びつけ、会場の確認・付与で読む） */
const cardTokenUses = new Map<string, number>()
/** 会員証の発行を経ていない、テスト用のトークンで使う使用ポイント（先頭が 'u' のトークンは 200 ポイント使用として扱う） */
const DEMO_USE_POINTS = 200

/**
 * トークンに結びついた使用ポイントを返す（発行で結びつけた値。無ければ、先頭 'u' のテスト用トークンは 200、それ以外は 0）
 * @param token - 会員証のトークン
 * @returns 使用ポイント
 */
function cardTokenUseOf(token: string): number {
  return cardTokenUses.get(token) ?? (token.startsWith('u') ? DEMO_USE_POINTS : 0)
}
/** 会員証のトークンの形（43 文字の base64url） */
const VENUE_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/

/**
 * モックのポイントを初期状態に戻す（resetSavedMockData から呼ぶ）
 * @returns なし
 */
export function resetPointMockData(): void {
  pointSettings.enabled = false
  pointSettings.rate_bp = 100
  pointSettings.updated_at = null
  pointSettings.updated_by = null
  pointSettings.history = []
  pointBalances.clear()
  pointLedger = []
  pointOperations.clear()
  venueGrants = []
  venueOperations.clear()
  venueUsedTokens.clear()
  venueBalance = 1200
  cardTokenUses.clear()
}

/**
 * テストから、モックの会員のポイントとスイッチを設定する
 * @param userId - 会員のユーザー ID
 * @param balance - 残高
 * @param enabled - スイッチ
 * @returns なし
 */
export function setMockPoints(userId: string, balance: number, enabled: boolean): void {
  pointBalances.set(userId, balance)
  pointSettings.enabled = enabled
}

/**
 * モックの注文（POST /api/orders）にポイントの規則を当てる。使うポイントがあれば残高から引き、付与の見込みを返す。
 * 規則に合わなければ 409 の応答を返す（本物と同じ code）
 * @param request - 注文のリクエスト（会員のトークンで会員を決める）
 * @param body - 注文の内容（ポイント関係の項目と小計）
 * @param subtotal - 小計（円）
 * @returns 失敗の応答、または {points_used, points_awarded}（ポイントを使わず、付与もないときは null）
 */
export function applyMockOrderPoints(
  request: Request,
  body: { points_to_use?: number; expected_points_used?: number },
  subtotal: number,
): Response | { points_used: number; points_awarded: number } | null {
  /** 使うポイント */
  const use = body.points_to_use ?? 0
  /** 会員（トークンが無効ならゲスト） */
  const auth = tokenOf(request)
  const m = auth ? members.get(auth.info.userId) : undefined
  /** 有効な会員か */
  const isMember = !!m && !m.withdrawnAt && m.initialized
  if (use > 0) {
    if (!isMember || !m) return memberError(409, 'points_member_required', '会員を確認できませんでした。')
    if (!pointSettings.enabled) return memberError(409, 'points_disabled', 'ポイントは現在使えません。')
    if (body.expected_points_used !== undefined && body.expected_points_used !== use) return memberError(409, 'points_changed', '使うポイントが変わりました。')
    /** 残高 */
    const balance = pointBalances.get(m.userId) ?? 0
    if (use > balance) return memberError(409, 'points_insufficient', 'ポイントの残高が足りません。')
    pointBalances.set(m.userId, balance - use)
    recordPoint(m.userId, 'hold', -use, null, null)
  }
  if (!isMember || !m || !pointSettings.enabled) return use > 0 ? { points_used: use, points_awarded: 0 } : null
  /** 付与（使用後の小計 × 付与率の切り捨て） */
  const awarded = Math.floor(((subtotal - use) * pointSettings.rate_bp) / 10000)
  if (awarded > 0) {
    pointBalances.set(m.userId, (pointBalances.get(m.userId) ?? 0) + awarded)
    recordPoint(m.userId, 'grant', awarded, null, null)
  }
  return { points_used: use, points_awarded: awarded }
}

/**
 * ポイントの台帳に 1 行足す（残高はすでに更新済みのものを使う）
 * @param userId - 会員のユーザー ID
 * @param kind - 種類
 * @param delta - 増減
 * @param reason - 理由
 * @param actorId - 操作した管理者の ID
 * @returns なし
 */
function recordPoint(userId: string, kind: string, delta: number, reason: string | null, actorId: string | null): void {
  pointLedger.push({ id: pointLedger.length + 1, userId, kind, delta, balanceAfter: pointBalances.get(userId) ?? 0, reason, actorId, createdAt: nowIso() })
}

/**
 * ページ番号から、新しい順の履歴 1 ページ分（20 件）を切り出す
 * @param userId - 会員のユーザー ID
 * @param page - ページ番号（1 から）
 * @returns その会員の台帳の 1 ページ分と、次があるか
 */
function pointPage(userId: string, page: number): { rows: MockPointEntry[]; hasMore: boolean } {
  /** 新しい順の全件 */
  const all = pointLedger.filter((e) => e.userId === userId).reverse()
  return { rows: all.slice((page - 1) * 20, page * 20), hasMore: all.length > page * 20 }
}

/**
 * base64url に変換する（JWT の形のトークンを作るため）
 * @param text - 変換する文字列
 * @returns base64url の文字列
 */
function base64url(text: string): string {
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/**
 * モックのアクセストークン（JWT の形。署名はダミー）を作って覚える
 * @param m - 会員
 * @param passwordLoginAt - パスワードでログインした時刻
 * @returns アクセストークン
 */
function issueAccessToken(m: MockMember, passwordLoginAt: number): string {
  tokenSeq += 1
  /** 今の時刻（秒） */
  const now = Math.floor(Date.now() / 1000)
  /** JWT の中身（supabase-js が読むかもしれない項目だけ） */
  const payload = { sub: m.userId, email: m.email, exp: now + 3600, iat: now, role: 'authenticated', aud: 'authenticated', session_id: `${MOCK_TOKEN_PREFIX}-${tokenSeq}` }
  /** アクセストークン（頭はモックの印） */
  const token = `${base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT', kid: MOCK_TOKEN_PREFIX }))}.${base64url(JSON.stringify(payload))}.${MOCK_TOKEN_PREFIX}${tokenSeq}`
  tokens.set(token, { userId: m.userId, passwordLoginAt })
  return token
}

/**
 * Supabase Auth の user の形を作る
 * @param m - 会員
 * @returns user
 */
function authUserOf(m: MockMember) {
  return {
    id: m.userId, aud: 'authenticated', role: 'authenticated', email: m.email,
    email_confirmed_at: m.createdAt, confirmed_at: m.createdAt, last_sign_in_at: nowIso(),
    app_metadata: { provider: 'email', providers: ['email'] }, user_metadata: {}, identities: [],
    created_at: m.createdAt, updated_at: m.updatedAt,
  }
}

/**
 * Supabase Auth のセッションの応答を作る
 * @param m - 会員
 * @param passwordLoginAt - パスワードでログインした時刻（リフレッシュでは引き継ぐ）
 * @returns セッション
 */
function sessionOf(m: MockMember, passwordLoginAt: number) {
  /** アクセストークン */
  const accessToken = issueAccessToken(m, passwordLoginAt)
  /** リフレッシュトークン */
  const refreshToken = `${MOCK_TOKEN_PREFIX}-refresh-${tokenSeq}`
  tokens.set(refreshToken, { userId: m.userId, passwordLoginAt })
  return {
    access_token: accessToken, token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600,
    refresh_token: refreshToken, user: authUserOf(m),
  }
}

/**
 * メールアドレスで会員を探す
 * @param email - メールアドレス
 * @returns 会員（いなければ undefined）
 */
function findByEmail(email: string): MockMember | undefined {
  /** 小文字にしたメールアドレス */
  const lower = email.toLowerCase()
  return [...members.values()].find((m) => m.email.toLowerCase() === lower)
}

/**
 * Authorization ヘッダーのモックのトークンを読む
 * @param request - リクエスト
 * @returns トークンと中身（モックのトークンでなければ null）
 */
function tokenOf(request: Request): { token: string; info: MockToken } | null {
  /** Bearer の後ろの値 */
  const token = (request.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '')
  /** トークンの中身 */
  const info = tokens.get(token)
  return info ? { token, info } : null
}

/**
 * 会員 API の {code, message} の失敗の応答を作る
 * @param status - HTTP のステータス
 * @param code - 識別子
 * @param message - 説明
 * @returns 応答
 */
function memberError(status: number, code: string, message: string) {
  return HttpResponse.json({ detail: { code, message } }, { status })
}

/**
 * 会員 API の共通の確認（トークン・退会・members の行）
 * @param request - リクエスト
 * @param requireInitialized - members の行が必要か（initialize だけ false）
 * @returns 会員、または失敗の応答
 */
function authMember(request: Request, requireInitialized = true): { member: MockMember; info: MockToken } | Response {
  /** トークン */
  const auth = tokenOf(request)
  if (!auth) return HttpResponse.json({ detail: 'Unauthorized' }, { status: 401 })
  /** 会員 */
  const member = members.get(auth.info.userId)
  if (!member) return HttpResponse.json({ detail: 'Unauthorized' }, { status: 401 })
  if (member.withdrawnAt) return memberError(403, 'member_withdrawn', 'このアカウントは退会済みです。')
  if (requireInitialized && !member.initialized) return memberError(403, 'member_not_initialized', '会員登録が完了していません。')
  return { member, info: auth.info }
}

/**
 * 会員情報の応答を作る
 * @param m - 会員
 * @returns 会員情報
 */
function profileOf(m: MockMember) {
  return { email: m.email, ...m.profile, created_at: m.createdAt, updated_at: m.updatedAt }
}

/**
 * 注文の概要（一覧の 1 件）を作る
 * @param o - 注文
 * @returns 概要
 */
function summaryOf(o: MockMemberOrder) {
  /** 詳細 */
  const d = o.detail
  return {
    id: d.id, order_no: d.order_no, created_at: d.created_at, status: d.status, subtotal: d.subtotal, shipping_fee: d.shipping_fee,
    total: d.total, delivery_method: d.delivery_method, event_name: d.event_name,
    points_used: d.points_used ?? null, points_awarded: d.points_awarded ?? null, items: d.items,
  }
}

/**
 * モックの注文の送信（POST /api/orders）で、会員のトークンが付いていれば、その会員の購入履歴に入れる。
 * 本物と同じく、トークンが無い・無効・退会済み・未確定ならゲストの注文として何もしない（注文は止めない）
 * @param request - 注文のリクエスト
 * @param orderId - 作った注文 ID
 * @param total - 合計（円。分からなければ 0）
 * @returns なし
 */
export function recordMockMemberOrder(request: Request, orderId: string, total: number): void {
  // 1. 有効な会員のトークンか
  /** トークン */
  const auth = tokenOf(request)
  /** 会員 */
  const m = auth ? members.get(auth.info.userId) : undefined
  if (!m || m.withdrawnAt || !m.initialized) return
  // 2. 購入履歴に入れる（明細はモックなので空）
  memberOrders.push({
    memberId: m.userId,
    detail: {
      id: orderId, order_no: orderId.split('-')[0].toUpperCase(), created_at: nowIso(), status: 'paid',
      subtotal: total, shipping_fee: 0, total, delivery_method: 'standard', event_name: null, points_used: null, points_awarded: null, items: [],
      pickup_code: null, cod_shipping_fee: null, carrier: null, tracking_number: null, tracking_url: null,
      customer_name: m.profile.name, customer_email: m.email, customer_phone: m.profile.phone, postal_code: m.profile.postal_code,
      prefecture: m.profile.prefecture, city: m.profile.city, address_line1: m.profile.address_line1, address_line2: m.profile.address_line2, note: null,
    },
  })
}

/** Supabase のプロジェクト URL（無ければ Auth の代わりは作らない） */
const SUPABASE_URL = (import.meta.env.VITE_SUPABASE_URL as string | undefined)?.replace(/\/+$/, '') ?? ''

/**
 * 会員用の Supabase クライアント（lib/memberSupabase.ts）からの通信か（モックのときだけ付く印のヘッダーで見分ける）
 * @param request - Auth へのリクエスト
 * @returns 会員用のクライアントからなら true（管理用のクライアントからなら false）
 */
function isMemberClientRequest(request: Request): boolean {
  return request.headers.get(MOCK_MEMBER_CLIENT_HEADER) === 'member'
}

/**
 * モックの Auth の失敗の応答を作る（Supabase Auth と同じく code・error_code・msg を返す）
 * @param status - HTTP のステータス
 * @param code - 識別子
 * @param msg - 説明
 * @returns 応答
 */
function authError(status: number, code: string, msg: string) {
  return HttpResponse.json({ code, error_code: code, msg }, { status })
}

/**
 * Supabase Auth の代わりのハンドラ。
 * - 会員用のクライアントからの通信（印のヘッダー付き）は、すべてこのモックが受ける。外へは通さず、
 *   モックの会員でないメールアドレス・知らないトークンは失敗の応答を返す（会員の画面から本物の Supabase へ通信しないため）
 * - 印の無い通信（管理画面のログインなど、管理用のクライアント）は、今までどおり passthrough で本物へ通す
 * @returns ハンドラの一覧（URL が無ければ空）
 */
function authHandlers() {
  if (!SUPABASE_URL) return []
  /** Auth の URL の頭 */
  const base = `${SUPABASE_URL}/auth/v1`
  return [
    // ログイン（パスワード）とトークンの更新
    http.post(`${base}/token`, async ({ request }) => {
      // 1. 管理用のクライアントからなら本物へ通す
      if (!isMemberClientRequest(request)) return passthrough()
      /** grant_type（password か refresh_token） */
      const grant = new URL(request.url).searchParams.get('grant_type')
      /** 本文 */
      const body = (await request.clone().json().catch(() => ({}))) as { email?: string; password?: string; refresh_token?: string }
      // 2. パスワードでのログイン（モックの会員でない・パスワードが違うなら失敗）
      if (grant === 'password') {
        /** 会員（モックの会員のメールアドレスのときだけ探す） */
        const m = body.email?.toLowerCase().endsWith(MOCK_MEMBER_EMAIL_SUFFIX) ? findByEmail(body.email) : undefined
        if (!m || m.password !== body.password) return authError(400, 'invalid_credentials', 'Invalid login credentials')
        return HttpResponse.json(sessionOf(m, Date.now()))
      }
      // 3. トークンの更新（モックの知らないトークンなら失敗）
      if (grant === 'refresh_token') {
        /** リフレッシュトークンの中身 */
        const info = body.refresh_token ? tokens.get(body.refresh_token) : undefined
        /** 会員 */
        const m = info ? members.get(info.userId) : undefined
        if (!info || !m) return authError(400, 'refresh_token_not_found', 'Invalid Refresh Token')
        return HttpResponse.json(sessionOf(m, info.passwordLoginAt))
      }
      // 4. それ以外の方式はモックでは受けない
      return authError(400, 'unsupported_grant_type', 'Unsupported grant type in mock')
    }),
    // 会員登録（確認メールの代わりに、すぐ確認済みにする。登録済みでも同じ応答）
    http.post(`${base}/signup`, async ({ request }) => {
      // 1. 管理用のクライアントからなら本物へ通す
      if (!isMemberClientRequest(request)) return passthrough()
      /** 本文 */
      const body = (await request.clone().json().catch(() => ({}))) as { email?: string; password?: string }
      // 2. モックの会員のメールアドレスでなければ失敗（本物へは通さない）
      if (!body.email?.toLowerCase().endsWith(MOCK_MEMBER_EMAIL_SUFFIX)) {
        return authError(400, 'email_address_invalid', `Only ${MOCK_MEMBER_EMAIL_SUFFIX} addresses can be used in the mock`)
      }
      // 3. 登録済みなら同じ形の応答を返す
      /** 既存の会員 */
      const existing = findByEmail(body.email)
      if (existing) return HttpResponse.json({ ...authUserOf(existing), identities: [] })
      // 4. 新しい会員を作る
      /** 新しい会員 */
      const m: MockMember = {
        userId: crypto.randomUUID(), email: body.email, password: body.password ?? '', initialized: false,
        profile: Object.fromEntries(PROFILE_KEYS.map((k) => [k, null])), createdAt: nowIso(), updatedAt: nowIso(), withdrawnAt: null,
      }
      members.set(m.userId, m)
      return HttpResponse.json(authUserOf(m))
    }),
    // ログイン中のユーザーの取得
    http.get(`${base}/user`, ({ request }) => {
      // 1. 管理用のクライアントからなら本物へ通す
      if (!isMemberClientRequest(request)) return passthrough()
      // 2. モックの知らないトークンなら失敗
      /** トークン */
      const auth = tokenOf(request)
      if (!auth) return authError(401, 'bad_jwt', 'Invalid token in mock')
      /** 会員 */
      const m = members.get(auth.info.userId)
      return m ? HttpResponse.json(authUserOf(m)) : authError(404, 'user_not_found', 'User not found')
    }),
    // パスワードの変更
    http.put(`${base}/user`, async ({ request }) => {
      // 1. 管理用のクライアントからなら本物へ通す
      if (!isMemberClientRequest(request)) return passthrough()
      // 2. モックの知らないトークンなら失敗
      /** トークン */
      const auth = tokenOf(request)
      if (!auth) return authError(401, 'bad_jwt', 'Invalid token in mock')
      /** 会員 */
      const m = members.get(auth.info.userId)
      if (!m) return authError(404, 'user_not_found', 'User not found')
      // 3. パスワードを変える
      /** 本文 */
      const body = (await request.json().catch(() => ({}))) as { password?: string }
      if (body.password) m.password = body.password
      return HttpResponse.json(authUserOf(m))
    }),
    // ログアウト
    http.post(`${base}/logout`, ({ request }) => {
      // 1. 管理用のクライアントからなら本物へ通す
      if (!isMemberClientRequest(request)) return passthrough()
      // 2. モックの知らないトークンなら失敗（本物へは通さない）
      /** トークン */
      const auth = tokenOf(request)
      if (!auth) return authError(401, 'bad_jwt', 'Invalid token in mock')
      // 3. トークンを無効にする
      tokens.delete(auth.token)
      return new HttpResponse(null, { status: 204 })
    }),
    // パスワードの再設定のメール（モックでは送らない。アカウントの有無・メールアドレスの種類で応答を変えない）
    http.post(`${base}/recover`, ({ request }) => {
      // 1. 管理用のクライアントからなら本物へ通す
      if (!isMemberClientRequest(request)) return passthrough()
      // 2. 会員用のクライアントからなら、どのメールアドレスでも送ったことにする（本物へは通さない）
      return HttpResponse.json({})
    }),
  ]
}

/** 会員 API・管理者の会員 API・Auth の代わりのハンドラ（handlers.ts の最後の「どれにも当たらない /api/」より前に入れる） */
export const memberHandlers = [
  ...authHandlers(),

  // 会員登録の確定（再実行可。退会済みは 409）
  http.post('/api/members/me/initialize', ({ request }) => {
    /** 確認の結果 */
    const auth = tokenOf(request)
    if (!auth) return HttpResponse.json({ detail: 'Unauthorized' }, { status: 401 })
    /** 会員 */
    const m = members.get(auth.info.userId)
    if (!m) return HttpResponse.json({ detail: 'Unauthorized' }, { status: 401 })
    if (m.withdrawnAt) return memberError(409, 'member_withdrawn', 'このアカウントは退会済みです。')
    m.initialized = true
    return HttpResponse.json(profileOf(m))
  }),

  // 会員情報
  http.get('/api/members/me', ({ request }) => {
    /** 確認の結果 */
    const r = authMember(request)
    return r instanceof Response ? r : HttpResponse.json(profileOf(r.member))
  }),

  // 会員本人のポイント残高・有効期限・スイッチ（スイッチが OFF の間は購入画面にポイントの欄が出ない）
  http.get('/api/members/me/points', ({ request }) => {
    const r = authMember(request)
    if (r instanceof Response) return r
    /** 残高 */
    const balance = pointBalances.get(r.member.userId) ?? 0
    return HttpResponse.json({ balance, expires_at: balance > 0 ? '2027-12-01T00:00:00.000Z' : null, enabled: pointSettings.enabled })
  }),

  // 会員本人のポイント履歴（20 件ずつ・新しい順。理由・操作した管理者は含めない）
  http.get('/api/members/me/points/history', ({ request }) => {
    const r = authMember(request)
    if (r instanceof Response) return r
    /** ページ番号 */
    const page = Math.max(1, Number(new URL(request.url).searchParams.get('page')) || 1)
    const { rows, hasMore } = pointPage(r.member.userId, page)
    return HttpResponse.json({
      items: rows.map((e) => ({ kind: e.kind, delta: e.delta, balance_after: e.balanceAfter, created_at: e.createdAt })),
      page, page_size: 20, has_more: hasMore,
    })
  }),

  // 未ログインの購入画面の案内用: ポイント機能の公開の状態
  http.get('/api/points/status', () => HttpResponse.json({ enabled: pointSettings.enabled, rate_bp: pointSettings.rate_bp })),

  // 管理画面: ポイント設定の取得
  http.get('/api/admin/points/settings', () => HttpResponse.json({ ...pointSettings, held_count: 0 })),

  // 管理画面: ポイントの概要（固定の値。個人情報は含まない）
  http.get('/api/admin/points/summary', () => HttpResponse.json({
    members_with_balance: 12, total_balance: 3400, expiring_30d: { members: 2, points: 150 },
    venue_total_granted: 500, venue_total_amount_yen: 50000, venue_total_used: venueGrants.filter((g) => !g.revoked).reduce((sum, g) => sum + g.usedPoints, 0), negative_members: 0,
  })),

  // 管理画面: ポイント設定の更新（rate_bp 0〜1000・enabled の少なくとも 1 つ）
  http.put('/api/admin/points/settings', async ({ request }) => {
    /** 送られた内容 */
    const body = (await request.json()) as { rate_bp?: number; enabled?: boolean }
    if (body.rate_bp === undefined && body.enabled === undefined) return HttpResponse.json({ detail: 'invalid_input' }, { status: 400 })
    if (body.rate_bp !== undefined && (!Number.isInteger(body.rate_bp) || body.rate_bp < 0 || body.rate_bp > 1000)) return HttpResponse.json({ detail: 'invalid_input' }, { status: 422 })
    if (body.rate_bp !== undefined) pointSettings.rate_bp = body.rate_bp
    if (body.enabled !== undefined) pointSettings.enabled = body.enabled
    pointSettings.updated_at = nowIso()
    pointSettings.history.unshift({ rate_bp: pointSettings.rate_bp, enabled: pointSettings.enabled, changed_by: null, changed_at: pointSettings.updated_at })
    return HttpResponse.json({ enabled: pointSettings.enabled, rate_bp: pointSettings.rate_bp, held_count: 0, warning: null })
  }),

  // 管理画面: 会員のポイント履歴（理由・操作した管理者つき）
  http.get('/api/admin/members/:userId/points/history', ({ request, params }) => {
    if (!members.has(String(params.userId))) return HttpResponse.json({ detail: 'Not found' }, { status: 404 })
    /** ページ番号 */
    const page = Math.max(1, Number(new URL(request.url).searchParams.get('page')) || 1)
    const { rows, hasMore } = pointPage(String(params.userId), page)
    return HttpResponse.json({
      items: rows.map((e) => ({ id: e.id, kind: e.kind, delta: e.delta, balance_after: e.balanceAfter, reason: e.reason, actor_id: e.actorId, created_at: e.createdAt })),
      page, page_size: 20, has_more: hasMore,
    })
  }),

  // 管理画面: ポイントの手動調整（同じ operation_id の再送は duplicate。0 を下回る減算は 409）
  http.post('/api/admin/members/:userId/points/adjust', async ({ request, params }) => {
    /** 対象の会員 */
    const userId = String(params.userId)
    const m = members.get(userId)
    if (!m || m.withdrawnAt) return memberError(404, 'member_unavailable', '会員が見つかりません。')
    /** 送られた内容 */
    const body = (await request.json()) as { delta?: number; reason?: string; operation_id?: string }
    if (!Number.isInteger(body.delta) || !body.delta || Math.abs(body.delta) > 100000) return memberError(400, 'invalid_delta', '増減の数が正しくありません。')
    if (!body.reason || !body.reason.trim() || body.reason.length > 200) return memberError(400, 'invalid_reason', '理由が正しくありません。')
    if (!body.operation_id) return memberError(400, 'invalid_input', '操作 ID がありません。')
    /** 同じ操作 ID の前回の結果 */
    const prev = pointOperations.get(body.operation_id)
    if (prev) {
      if (prev.delta !== body.delta || prev.reason !== body.reason) return memberError(409, 'operation_conflict', '同じ操作 ID で内容が違います。')
      return HttpResponse.json({ result: 'duplicate', balance: prev.balance })
    }
    /** 反映後の残高 */
    const next = (pointBalances.get(userId) ?? 0) + body.delta
    if (next < 0) return memberError(409, 'insufficient_balance', '残高が足りません。')
    pointBalances.set(userId, next)
    recordPoint(userId, 'adjust', body.delta, body.reason, 'mock-admin')
    pointOperations.set(body.operation_id, { delta: body.delta, reason: body.reason, balance: next })
    return HttpResponse.json({ result: 'applied', balance: next })
  }),

  // 会員情報の更新（expected_updated_at が今の updated_at と違えば 409 member_conflict）
  http.patch('/api/members/me', async ({ request }) => {
    /** 確認の結果 */
    const r = authMember(request)
    if (r instanceof Response) return r
    /** 本文 */
    const body = (await request.json()) as Record<string, unknown>
    if (!('expected_updated_at' in body)) return HttpResponse.json({ detail: [{ loc: ['body', 'expected_updated_at'], msg: 'Field required', type: 'missing' }] }, { status: 422 })
    if (body.expected_updated_at !== r.member.updatedAt) return memberError(409, 'member_conflict', '別の画面で会員情報が更新されました。')
    for (const k of PROFILE_KEYS) {
      if (!(k in body)) continue
      /** 送られた値 */
      const v = body[k]
      if (typeof v !== 'string') continue
      if (v.length > PROFILE_MAX[k]) return HttpResponse.json({ detail: [{ loc: ['body', k], msg: 'String should have at most characters', type: 'string_too_long', ctx: { max_length: PROFILE_MAX[k] } }] }, { status: 422 })
      r.member.profile[k] = v.trim() || null
    }
    // 更新の日時は必ず前と違う値にする（同じミリ秒に 2 回更新しても衝突を見分けられるように）
    /** 新しい更新の日時 */
    let next = nowIso()
    if (next === r.member.updatedAt) next = new Date(Date.parse(next) + 1).toISOString()
    r.member.updatedAt = next
    return HttpResponse.json(profileOf(r.member))
  }),

  // 購入履歴の一覧（新しい順・20 件ずつ）
  http.get('/api/members/me/orders', ({ request }) => {
    /** 確認の結果 */
    const r = authMember(request)
    if (r instanceof Response) return r
    /** ページ番号 */
    const page = Math.max(1, Number(new URL(request.url).searchParams.get('page')) || 1)
    /** 本人の注文（新しい順） */
    const mine = memberOrders.filter((o) => o.memberId === r.member.userId).sort((a, b) => b.detail.created_at.localeCompare(a.detail.created_at))
    return HttpResponse.json({ items: mine.slice((page - 1) * 20, page * 20).map(summaryOf), total: mine.length, page, page_size: 20 })
  }),

  // 購入履歴の詳細（本人の注文だけ。それ以外は 404）
  http.get('/api/members/me/orders/:orderId', ({ request, params }) => {
    /** 確認の結果 */
    const r = authMember(request)
    if (r instanceof Response) return r
    /** 注文 */
    const o = memberOrders.find((x) => x.detail.id === params.orderId && x.memberId === r.member.userId)
    return o ? HttpResponse.json(o.detail) : memberError(404, 'order_not_found', '注文が見つかりません。')
  }),

  // 会員証のトークンの発行（本文 {use_points}。付与のみは有効期限 5 分・使用つきは 2 分。退会済みは 403 member_withdrawn）
  http.post('/api/members/me/card-token', async ({ request }) => {
    /** 確認の結果 */
    const r = authMember(request)
    if (r instanceof Response) return r
    /** 送られた内容（本文が無ければ使用 0） */
    const body = (await request.json().catch(() => ({}))) as { use_points?: unknown }
    /** 使うポイント */
    const use = body.use_points ?? 0
    // 1. 100 の倍数の 0 以上の整数だけ
    if (typeof use !== 'number' || !Number.isInteger(use) || use < 0 || use % 100 !== 0) return memberError(400, 'invalid_use_points', '使うポイントが正しくありません。')
    // 2. 使うときは、ポイント機能が ON で残高が足りること
    if (use > 0 && !pointSettings.enabled) return memberError(409, 'points_disabled', 'ポイントは現在使えません。')
    if (use > (pointBalances.get(r.member.userId) ?? 0)) return memberError(409, 'insufficient_balance', 'ポイントの残高が足りません。')
    /** 乱数のトークン（モック。32 バイト相当の文字列） */
    const bytes = new Uint8Array(32)
    crypto.getRandomValues(bytes)
    /** QR に入れる文字列 */
    const token = base64url(String.fromCharCode(...bytes))
    // 3. 使うポイントをトークンに結びつける
    cardTokenUses.set(token, use)
    /** 有効期限までの秒数 */
    const ttl = use > 0 ? 120 : 300
    return HttpResponse.json({ token, expires_at: new Date(Date.now() + ttl * 1000).toISOString(), ttl_seconds: ttl, use_points: use })
  }),

  // 退会（パスワードでログインしてから 5 分以内のトークンだけ受け付ける）
  http.post('/api/members/me/withdraw', ({ request }) => {
    /** 確認の結果 */
    const r = authMember(request)
    if (r instanceof Response) return r
    if (Date.now() - r.info.passwordLoginAt > 300_000) return memberError(403, 'reauth_required', '退会するには、もう一度パスワードを入力してください。')
    r.member.withdrawnAt = nowIso()
    for (const k of PROFILE_KEYS) r.member.profile[k] = null
    memberOrders = memberOrders.filter((o) => o.memberId !== r.member.userId)
    pendingDeletions += 1
    return HttpResponse.json({ withdrawn: true })
  }),

  // 管理画面: 会員一覧の検索（本文 {q, page}。退会済みは出さない）
  http.post('/api/admin/members/search', async ({ request }) => {
    /** 本文 */
    const body = (await request.json().catch(() => ({}))) as { q?: string; page?: number }
    /** 検索語（小文字） */
    const q = (body.q ?? '').trim().toLowerCase()
    /** ページ番号 */
    const page = Math.max(1, Number(body.page) || 1)
    /** 条件に合う会員（登録の新しい順） */
    const list = [...members.values()]
      .filter((m) => !m.withdrawnAt && m.initialized)
      .filter((m) => !q || [m.email, m.profile.name ?? '', m.profile.name_kana ?? ''].some((v) => v.toLowerCase().includes(q)))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    return HttpResponse.json({
      items: list.slice((page - 1) * 20, page * 20).map((m) => {
        /** この会員の注文（キャンセルを除く） */
        const orders = memberOrders.filter((o) => o.memberId === m.userId && o.detail.status !== 'cancelled')
        /** 注文日時（古い順） */
        const dates = orders.map((o) => o.detail.created_at).sort()
        return {
          user_id: m.userId, email: m.email, name: m.profile.name, name_kana: m.profile.name_kana, created_at: m.createdAt,
          order_count: orders.length, last_order_at: dates.length > 0 ? dates[dates.length - 1] : null,
        }
      }),
      total: list.length, page, page_size: 20,
    })
  }),

  // 管理画面: 退会の削除待ちの件数
  http.get('/api/admin/members/deletions', () => HttpResponse.json({ pending: pendingDeletions })),

  // 管理画面: 退会の削除の再試行（モックでは全部済んだことにする）
  http.post('/api/admin/members/deletions/retry', () => {
    /** 試した件数 */
    const processed = pendingDeletions
    pendingDeletions = 0
    return HttpResponse.json({ processed, done: processed, failed: 0, skipped: 0, remaining: 0 })
  }),

  // 管理画面（会場ポイント）: 会員証の QR の確認。43 文字の base64url ならデモ会員として扱う（先頭が 'a' のトークンは管理者として付与不可、'z' は期限切れ、'u' は 200 ポイント使用）
  http.post('/api/admin/venue-points/resolve', async ({ request }) => {
    /** 送られた内容 */
    const body = (await request.json()) as { token?: string }
    if (typeof body.token !== 'string' || !VENUE_TOKEN_RE.test(body.token)) return memberError(400, 'token_malformed', '会員証の QR ではありません。')
    if (body.token.startsWith('z') || venueUsedTokens.has(body.token)) return memberError(409, 'token_invalid', '会員証の QR が無効です。')
    /** 管理者のトークンか（付与できない会員の確認用） */
    const isAdmin = body.token.startsWith('a')
    /** 直近 10 分の付与 */
    const cutoff = Date.now() - 10 * 60 * 1000
    return HttpResponse.json({
      display_name: '山＊＊', balance: venueBalance, ttl_seconds: 240, use_points: cardTokenUseOf(body.token), enabled: pointSettings.enabled, rate_bp: pointSettings.rate_bp,
      min_amount_yen: pointSettings.rate_bp > 0 ? Math.ceil(10000 / pointSettings.rate_bp) : null, max_amount_yen: 100000, grantable: pointSettings.enabled && !isAdmin,
      blocked_reason: !pointSettings.enabled ? 'points_disabled' : isAdmin ? 'target_admin' : null,
      blocked_message: !pointSettings.enabled ? 'ポイント機能が停止中のため、付与できません。' : isAdmin ? '管理者のアカウントにはポイントを付与できません。' : null,
      recent: venueGrants.filter((g) => Date.parse(g.createdAt) >= cutoff).map((g) => ({ created_at: g.createdAt, amount_yen: g.amountYen, used_points: g.usedPoints, points: g.points, revoked: g.revoked })),
    })
  }),

  // 管理画面（会場ポイント）: 使用と付与（同じ operation_id の再送は duplicate。使い終わったトークンは token_used。
  // 使用ポイントが QR に結びついた値と違えば use_points_mismatch、残高が足りなければ insufficient_balance、金額を超えれば use_exceeds_amount）
  http.post('/api/admin/venue-points/grant', async ({ request }) => {
    /** 送られた内容 */
    const body = (await request.json()) as { token?: string; amount_yen?: number; used_points?: number; expected_points?: number; operation_id?: string }
    if (typeof body.token !== 'string' || !VENUE_TOKEN_RE.test(body.token)) return memberError(400, 'token_malformed', '会員証の QR ではありません。')
    if (!Number.isInteger(body.amount_yen) || (body.amount_yen as number) < 1 || (body.amount_yen as number) > 100000 || !body.operation_id) return memberError(400, 'invalid_input', '入力が正しくありません。')
    /** 同じ操作 ID の前回の結果 */
    const prev = venueOperations.get(body.operation_id)
    if (prev) return HttpResponse.json({ result: 'duplicate', points: prev.points, used_points: prev.usedPoints, balance: prev.balance, grant_id: prev.grantId, display_name: '山＊＊' })
    if (venueUsedTokens.has(body.token)) return memberError(409, 'token_used', 'この会員証の QR はすでに使われました。')
    if (!pointSettings.enabled) return memberError(409, 'points_disabled', 'ポイント機能が停止中です。')
    /** QR に結びついた使用ポイント */
    const used = cardTokenUseOf(body.token)
    if ((body.used_points ?? 0) !== used) return memberError(409, 'use_points_mismatch', '使用ポイントが QR と一致しません。')
    if (used > venueBalance) return memberError(409, 'insufficient_balance', 'ポイントの残高が足りません。')
    if (used > (body.amount_yen as number)) return memberError(400, 'use_exceeds_amount', '使用ポイントが購入金額を超えています。')
    /** 今の付与率で計算したポイント（使用分を引いた支払いに対して） */
    const points = Math.floor((((body.amount_yen as number) - used) * pointSettings.rate_bp) / 10000)
    if (body.expected_points !== points) return memberError(409, 'rate_changed', 'ポイントの付与率が変わりました。')
    venueUsedTokens.add(body.token)
    venueBalance += points - used
    /** 付与の記録 */
    const grant: MockVenueGrant = { id: `00000000-0000-4000-8000-${String(venueGrants.length + 1).padStart(12, '0')}`, amountYen: body.amount_yen as number, rateBp: pointSettings.rate_bp, points, usedPoints: used, createdAt: nowIso(), revoked: false, revokeReason: null }
    venueGrants.push(grant)
    venueOperations.set(body.operation_id, { grantId: grant.id, points, usedPoints: used, balance: venueBalance })
    return HttpResponse.json({ result: 'applied', points, used_points: used, balance: venueBalance, grant_id: grant.id, display_name: '山＊＊' })
  }),

  // 管理画面（会場ポイント）: 付与の取り消し（理由は 1〜200 文字）
  http.post('/api/admin/venue-points/:grantId/revoke', async ({ request, params }) => {
    /** 対象の付与 */
    const grant = venueGrants.find((g) => g.id === String(params.grantId))
    if (!grant) return memberError(404, 'not_found', '付与の記録が見つかりません。')
    /** 送られた内容 */
    const body = (await request.json()) as { reason?: string }
    if (typeof body.reason !== 'string' || !body.reason.trim() || body.reason.length > 200) return memberError(400, 'invalid_reason', '理由が正しくありません。')
    if (grant.revoked) return HttpResponse.json({ result: 'duplicate', points_revoked: grant.points, points_refunded: grant.usedPoints, balance: venueBalance })
    // 付与を引き、使用分は会員に戻す
    grant.revoked = true; grant.revokeReason = body.reason.trim(); venueBalance = Math.max(0, venueBalance - grant.points + grant.usedPoints)
    return HttpResponse.json({ result: 'revoked', points_revoked: grant.points, points_refunded: grant.usedPoints, balance: venueBalance })
  }),

  // 管理画面（会場ポイント）: 付与の一覧（新しい順・20 件ずつ）
  http.get('/api/admin/venue-points', ({ request }) => {
    /** ページ番号 */
    const page = Math.max(1, Number(new URL(request.url).searchParams.get('page')) || 1)
    /** 新しい順に並べた付与 */
    const sorted = [...venueGrants].reverse()
    /** このページの付与 */
    const rows = sorted.slice((page - 1) * 20, page * 20)
    return HttpResponse.json({
      items: rows.map((g) => ({
        id: g.id, display_name: '山＊＊', member_withdrawn: false, amount_yen: g.amountYen, rate_bp: g.rateBp, points: g.points, used_points: g.usedPoints, actor_id: 'mock-admin', by_me: true,
        event_id: null, created_at: g.createdAt, revoked: g.revoked, revoked_at: g.revoked ? g.createdAt : null, revoked_by: g.revoked ? 'mock-admin' : null,
        revoke_reason: g.revokeReason, revocable: !g.revoked,
      })),
      page, page_size: 20, has_more: sorted.length > page * 20,
    })
  }),

  // 管理画面: 指定された会員のポイント残高
  http.get('/api/admin/members/:userId/points', ({ params }) => {
    if (!members.has(String(params.userId))) return HttpResponse.json({ detail: 'Not found' }, { status: 404 })
    /** 残高 */
    const balance = pointBalances.get(String(params.userId)) ?? 0
    return HttpResponse.json({ balance, expires_at: balance > 0 ? '2027-12-01T00:00:00.000Z' : null, last_purchase_at: null, expired: false })
  }),

  // 管理画面: 会員詳細（退会済みも含む）
  http.get('/api/admin/members/:userId', ({ params }) => {
    /** 会員 */
    const m = members.get(String(params.userId))
    if (!m) return HttpResponse.json({ detail: 'Not found' }, { status: 404 })
    return HttpResponse.json({
      member: {
        user_id: m.userId, email: m.withdrawnAt ? null : m.email, email_confirmed_at: m.createdAt, last_sign_in_at: null,
        ...m.profile, created_at: m.createdAt, updated_at: m.updatedAt, withdrawn_at: m.withdrawnAt,
      },
      orders: memberOrders.filter((o) => o.memberId === m.userId).map((o) => ({
        id: o.detail.id, order_no: o.detail.order_no, created_at: o.detail.created_at, status: o.detail.status,
        total: o.detail.total, delivery_method: o.detail.delivery_method, event_name: o.detail.event_name,
      })),
    })
  }),
]
