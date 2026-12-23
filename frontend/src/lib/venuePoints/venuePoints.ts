// 会場でのポイント付与の画面で使う、金額・ポイントの計算と、エラーの案内文。
import { ApiError } from '../api/api'

/** 1 回の金額の上限（円。backend の VENUE_MAX_AMOUNT_YEN と同じ） */
export const VENUE_MAX_AMOUNT_YEN = 100000
/** この金額以上のとき、確認ダイアログに「もう一度ご確認ください」を足す（円） */
export const VENUE_LARGE_AMOUNT_YEN = 50000
/** 操作がないまま経つと、読み取った情報を画面から消す時間（ミリ秒。5 分） */
export const VENUE_IDLE_MS = 5 * 60 * 1000
/** 付与の成功のあと、お名前と残高を画面に出しておく時間（ミリ秒。10 秒） */
export const VENUE_RESULT_MS = 10 * 1000

/**
 * 入力欄の文字を金額（円）にする。半角数字だけで 1〜100000 のときだけ数にする
 * @param input - 入力欄の文字
 * @returns 金額。正しくなければ null
 */
export function parseVenueAmount(input: string): number | null {
  // 1. 先頭が 0 でない半角数字だけ（全角・カンマ・小数・符号・空白は不可）
  if (!/^[1-9]\d{0,5}$/.test(input)) return null
  // 2. 範囲を確かめる
  const n = Number(input)
  return n >= 1 && n <= VENUE_MAX_AMOUNT_YEN ? n : null
}

/**
 * 金額から付与するポイントを計算する（backend と同じ floor(金額 × rate_bp / 10000)）
 * @param amountYen - 購入金額（円）
 * @param rateBp - 付与率（100 = 1%）
 * @returns 付与するポイント（切り捨て）
 */
export function venuePointsFor(amountYen: number, rateBp: number): number {
  return Math.floor((amountYen * rateBp) / 10000)
}

/** 購入金額と使用ポイントから出した、会場での内訳 */
export interface VenueBreakdown {
  /** 購入金額（円） */
  amountYen: number
  /** 使用ポイント（QR に結びついた値。1 ポイント = 1 円） */
  usedPoints: number
  /** お客様のお支払い（購入金額 − 使用ポイント。使用が金額を超えるときは 0） */
  payYen: number
  /** 付与ポイント（floor(お支払い × rate_bp / 10000)。使用が金額を超えるときは 0） */
  points: number
  /** 使用ポイントが購入金額を超えているか（このときは確定できない） */
  exceeds: boolean
}

/**
 * 購入金額・使用ポイント・付与率から内訳を出す（backend と同じ P = floor((A − U) × rate_bp / 10000)）
 * 1. 使用が金額を超えていれば、お支払い・付与を 0 にして exceeds を立てる
 * 2. 超えていなければ、お支払い（A − U）から付与ポイントを計算する
 * @param amountYen - 購入金額（円）
 * @param usedPoints - 使用ポイント
 * @param rateBp - 付与率（100 = 1%）
 * @returns 内訳
 */
export function venueBreakdown(amountYen: number, usedPoints: number, rateBp: number): VenueBreakdown {
  // 1. 使用が金額を超えている
  if (usedPoints > amountYen) return { amountYen, usedPoints, payYen: 0, points: 0, exceeds: true }
  // 2. お支払いと付与
  /** お客様のお支払い（円） */
  const payYen = amountYen - usedPoints
  return { amountYen, usedPoints, payYen, points: venuePointsFor(payYen, rateBp), exceeds: false }
}

/** エラーを受けたあとの画面の動き（rescan=読み取り直し / reresolve=確認をやり直す / stay=そのまま入力に戻る / unknown=結果が分からない・再送できる） */
export type VenueErrorAction = 'rescan' | 'reresolve' | 'stay' | 'unknown'

/** エラーの案内 */
export interface VenueErrorInfo {
  /** 画面に出す文 */
  message: string
  /** 画面の動き */
  action: VenueErrorAction
  /** サーバーが返した理由コード（無ければ null） */
  code: string | null
}

/** 理由コード → [案内の文, 画面の動き]（付与の確認・付与の API が返すもの） */
const GRANT_ERRORS: Record<string, [string, VenueErrorAction]> = {
  token_malformed: ['会員証の QR ではありません。お客様の会員証の画面の QR を、もう一度読み取ってください。', 'rescan'],
  token_invalid: ['QR の有効期限が切れたか、すでに使われました。お客様の画面の QR を、もう一度読み取ってください。', 'rescan'],
  token_used: ['QR の有効期限が切れたか、すでに使われました。お客様の画面の QR を、もう一度読み取ってください。', 'rescan'],
  member_unavailable: ['会員が見つかりません（退会済みの可能性があります）。', 'rescan'],
  rate_changed: ['付与率が変わりました。もう一度金額を確認してください。', 'reresolve'],
  daily_limit: ['本日の付与の合計が、1 日の上限（300,000 円）を超えるため付与できません。', 'stay'],
  over_limit: ['1 回の金額は 1〜100,000 円で入力してください。', 'stay'],
  invalid_input: ['入力が正しくありません。金額を確かめてください。', 'stay'],
  zero_points: ['この金額では付与されるポイントが 0 になります。', 'stay'],
  points_disabled: ['ポイント機能が停止中のため、付与できません。', 'rescan'],
  self_grant: ['自分自身にはポイントを付与できません。', 'rescan'],
  target_admin: ['管理者のアカウントにはポイントを付与できません。', 'rescan'],
  event_not_found: ['イベントが見つかりません。', 'stay'],
  operation_conflict: ['同じ操作がすでに別の内容で行われています。画面を読み込み直してから、もう一度お試しください。', 'rescan'],
  use_points_mismatch: ['お客様の QR の使用ポイントと一致しません。お客様に QR を出し直してもらってください。', 'rescan'],
  insufficient_balance: ['残高が足りません。お客様に QR を出し直してもらってください。', 'rescan'],
  use_exceeds_amount: ['使用ポイントが購入金額を超えています。購入金額を確かめてください。', 'stay'],
}

/** 理由コード → 案内の文（取り消しの API が返すもの） */
const REVOKE_ERRORS: Record<string, string> = {
  revoke_expired: '付与から 24 時間を過ぎたため取り消せません。会員詳細の手動調整を使ってください。',
  not_found: '付与の記録が見つかりません。',
  member_unavailable: '会員が退会済みのため、取り消せません。',
  retry: '同時に別の操作が行われました。少し待ってから、もう一度お試しください。',
  invalid_reason: '理由を 1〜200 文字で入力してください。',
  invalid_input: '入力が正しくありません。',
}

/**
 * ApiError の detail から理由コードを取り出す（{code, message} の形のとき）
 * @param e - 投げられた値
 * @returns 理由コード。無ければ null
 */
function codeOf(e: unknown): string | null {
  if (!(e instanceof ApiError) || typeof e.detail !== 'object' || e.detail === null) return null
  /** detail の code */
  const code = (e.detail as { code?: unknown }).code
  return typeof code === 'string' ? code : null
}

/**
 * 確認・付与の失敗を、案内の文と画面の動きにする
 * 1. 知っている理由コードなら、決めた文と動きにする
 * 2. 429・5xx・通信の失敗は「結果が分からない」として、同じ操作 ID での再送を案内する
 * 3. それ以外の 4xx は、入力に戻して汎用の文を出す
 * @param e - 投げられた値
 * @returns 案内
 */
export function venueGrantError(e: unknown): VenueErrorInfo {
  /** 理由コード */
  const code = codeOf(e)
  if (code && GRANT_ERRORS[code]) return { message: GRANT_ERRORS[code][0], action: GRANT_ERRORS[code][1], code }
  /** ステータス（ApiError でなければ通信の失敗など） */
  const status = e instanceof ApiError ? e.status : 0
  if (e instanceof ApiError && status === 401) return { message: 'ログインの期限が切れました。ログインし直してください。', action: 'stay', code }
  if (!(e instanceof ApiError) || status === 429 || status >= 500) {
    return {
      message: status === 429
        ? '短時間に操作が集中しました。少し待ってから、もう一度お試しください。'
        : '通信が切れたため、結果が分かりません。下の「同じ内容で再送する」を押してください（二重には付与されません）。',
      action: 'unknown', code,
    }
  }
  return { message: '付与できませんでした。入力を確かめて、もう一度お試しください。', action: 'stay', code }
}

/**
 * QR の確認（resolve）の失敗を、案内の文にする（トークンは使われていないので、読み取り直せば続けられる）
 * @param e - 投げられた値
 * @returns 案内の文
 */
export function venueResolveError(e: unknown): string {
  /** 理由コード */
  const code = codeOf(e)
  if (code && GRANT_ERRORS[code]) return GRANT_ERRORS[code][0]
  if (e instanceof ApiError && e.status === 429) return '短時間に読み取りが集中しました。少し待ってから、もう一度お試しください。'
  if (e instanceof ApiError && e.status === 401) return 'ログインの期限が切れました。ログインし直してください。'
  return 'QR を確認できませんでした。通信を確かめて、もう一度読み取ってください。'
}

/**
 * 取り消しの失敗を、案内の文にする
 * @param e - 投げられた値
 * @returns 案内の文
 */
export function venueRevokeError(e: unknown): string {
  /** 理由コード */
  const code = codeOf(e)
  if (code && REVOKE_ERRORS[code]) return REVOKE_ERRORS[code]
  if (e instanceof ApiError && e.status === 429) return '短時間に操作が集中しました。少し待ってから、もう一度お試しください。'
  if (e instanceof ApiError && e.status === 401) return 'ログインの期限が切れました。ログインし直してください。'
  return '取り消せませんでした。通信を確かめて、もう一度お試しください。'
}
