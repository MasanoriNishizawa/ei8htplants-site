// ポイント機能の画面で共通に使う、単位・表記・履歴の種類の言葉。
import type { PointKind } from '../api/api'
import { formatJstDate } from '../localDate'

/** 使えるポイントの単位（100 ポイント単位。1 ポイント = 1 円） */
export const POINT_UNIT = 100

/** useT() が返す翻訳関数（日本語と英語の文を受け取り、今の言語の方を返す） */
type Translate = (ja: string, en: string) => string

/**
 * 数値を 100 単位に切り下げる（負の値は 0 にする）
 * @param n - 切り下げる値
 * @returns 100 の倍数（0 以上）
 */
export function floorToPointUnit(n: number): number {
  // 1. 負・非数は 0、2. 100 で割って切り捨ててから戻す
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.floor(n / POINT_UNIT) * POINT_UNIT
}

/**
 * ポイントを 3 桁区切りで表記する（例: 1,200 pt）
 * @param n - ポイント
 * @returns 表記
 */
export function formatPoints(n: number): string {
  return `${n.toLocaleString('ja-JP')} pt`
}

/**
 * 増減のポイントを符号つきで表記する（例: +1,200 pt / -300 pt）
 * @param delta - 増減
 * @returns 表記
 */
export function formatPointsDelta(delta: number): string {
  return `${delta > 0 ? '+' : ''}${delta.toLocaleString('ja-JP')} pt`
}

/**
 * 日時を日本時間の日付にする（2026/12/23 の形）
 * @param iso - ISO 形式の日時
 * @returns 日付の表記
 */
export function formatPointsDate(iso: string): string {
  return formatJstDate(iso, true)
}

/**
 * 履歴の種類（kind）を、会員に見せる言葉にする。知らない種類は落とさず、そのまま返す
 * - hold=ご利用、release=ご利用の取り消し、grant=付与、revoke=付与の取り消し、
 *   refund=ご利用分の返却、expire=有効期限切れ、adjust=調整、
 *   venue_grant=会場での付与、venue_revoke=会場での付与の取り消し、
 *   venue_use=会場でのポイント使用、venue_use_refund=会場でのポイント使用の戻し（付与の取り消しで使用分を戻したとき）
 * @param kind - 履歴の種類
 * @param t - 翻訳関数
 * @returns 表示用の言葉
 */
export function pointKindLabel(kind: PointKind | string, t: Translate): string {
  switch (kind) {
    case 'hold': return t('ご利用', 'Used')
    case 'release': return t('ご利用の取り消し', 'Use cancelled')
    case 'grant': return t('付与', 'Earned')
    case 'revoke': return t('付与の取り消し', 'Earned points revoked')
    case 'refund': return t('ご利用分の返却', 'Returned (cancelled order)')
    case 'expire': return t('有効期限切れ', 'Expired')
    case 'adjust': return t('調整', 'Adjustment')
    case 'venue_grant': return t('会場での付与', 'Earned at the venue')
    case 'venue_revoke': return t('会場での付与の取り消し', 'Venue points revoked')
    case 'venue_use': return t('会場でのポイント使用', 'Used at the venue')
    case 'venue_use_refund': return t('会場でのポイント使用の戻し', 'Venue use returned')
    default: return kind
  }
}
