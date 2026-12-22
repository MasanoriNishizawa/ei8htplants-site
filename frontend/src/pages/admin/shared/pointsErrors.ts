// ポイント関係の管理 API の失敗を、画面に出す日本語の文言にする。
import { ApiError } from '../../../lib/api/api'
import { failMessage } from './errorMessage'

/** 管理者のポイント操作の 409・400 の code と、画面に出す文言 */
const POINT_ADMIN_MESSAGES: Record<string, string> = {
  self_adjust: '自分自身のポイントは調整できません。',
  target_admin: '管理者のポイントは調整できません。',
  operation_conflict: '同じ操作の ID で別の内容が送られました。画面を開き直してからやり直してください。',
  insufficient_balance: '残高が足りないため、この数だけ減らせません（残高は 0 を下回れません）。',
  member_unavailable: '会員が見つからない、または退会済みです。',
  invalid_input: '入力内容が正しくありません。',
  invalid_delta: '増減の数が正しくありません（0 以外の整数で、絶対値は 100,000 まで）。',
  invalid_reason: '理由が正しくありません（1〜200 文字。空白だけは不可）。',
}

/**
 * ポイント関係の管理 API の失敗から、画面に出す文言を作る。
 * 1. detail が辞書 {code, message} で、code が既知なら専用の日本語にする
 * 2. 辞書で message があればそれを使う
 * 3. それ以外は共通の failMessage
 * @param prefix - 何に失敗したか
 * @param e - 投げられた値
 * @returns 表示用の文言
 */
export function pointsAdminErrorMessage(prefix: string, e: unknown): string {
  if (e instanceof ApiError && typeof e.detail === 'object' && e.detail !== null) {
    const { code, message } = e.detail as { code?: unknown; message?: unknown }
    if (typeof code === 'string' && POINT_ADMIN_MESSAGES[code]) return `${prefix}（${POINT_ADMIN_MESSAGES[code]}）`
    if (typeof message === 'string' && message) return `${prefix}（${message}）`
  }
  return failMessage(prefix, e)
}
