// 会員 API の失敗を、画面に出す日英の文言にする関数をまとめたファイル。
// 会員 API の 4xx は detail が {code, message} の形（backend/app/routes/members.py・auth.py）
import { ApiError, MEMBER_NOT_SIGNED_IN } from '../api/api'

/** 翻訳関数の型（useT() が返す t） */
type Translate = <T>(ja: T, en: T) => T

/**
 * 会員 API のエラーから detail.code を取り出す
 * @param err - catch で受け取った値
 * @returns code（無ければ null）
 */
export function memberErrorCode(err: unknown): string | null {
  // 1. ApiError で detail がオブジェクトのときだけ読む
  if (!(err instanceof ApiError)) return null
  /** 応答の detail */
  const detail = err.detail
  if (detail === null || typeof detail !== 'object' || !('code' in detail)) return null
  // 2. code が文字列なら返す
  /** detail の code */
  const code = (detail as { code?: unknown }).code
  return typeof code === 'string' ? code : null
}

/**
 * 会員のログインが無い・切れたことを表すエラーか（会員用クライアントにセッションが無い、またはサーバーが 401 を返した）
 * @param err - catch で受け取った値
 * @returns ログインし直してもらう必要があれば true
 */
export function isMemberSignedOutError(err: unknown): boolean {
  if (err instanceof ApiError) return err.status === 401
  return err instanceof Error && err.message === MEMBER_NOT_SIGNED_IN
}

/**
 * 会員 API の失敗を、画面に出す文言にする。
 * 403 の code ごとの案内（メール確認・管理者のアカウント・退会済み）と、401・429・503・通信失敗を分ける
 * @param err - catch で受け取った値
 * @param t - 翻訳関数
 * @returns 画面に出す文言
 */
export function memberErrorMessage(err: unknown, t: Translate): string {
  // 1. code ごとの案内
  /** 会員 API の detail.code */
  const code = memberErrorCode(err)
  if (code === 'email_not_confirmed') {
    return t(
      'メールアドレスの確認が済んでいません。登録のときにお送りしたメールのリンクを開いてください。',
      'Your email address has not been confirmed yet. Please open the link in the email we sent when you registered.',
    )
  }
  if (code === 'admin_account') {
    return t('管理者のアカウントでは会員機能を使えません。', 'Member features are not available for administrator accounts.')
  }
  if (code === 'member_withdrawn') {
    return t('このアカウントは退会済みです。', 'This account has been closed.')
  }
  if (code === 'reauth_required') {
    return t('もう一度パスワードを入力してください。', 'Please enter your password again.')
  }
  if (code === 'member_conflict') {
    return t('別の画面で会員情報が更新されました。最新の内容を読み込み直しました。', 'Your member information was updated on another screen. The latest information has been reloaded.')
  }
  if (code === 'order_not_found') {
    return t('注文が見つかりません。', 'The order could not be found.')
  }
  // 2. ログインが無い・切れた
  if (isMemberSignedOutError(err)) {
    return t('ログインの有効期限が切れました。もう一度ログインしてください。', 'Your session has expired. Please log in again.')
  }
  // 3. ステータスごとの案内
  if (err instanceof ApiError) {
    if (err.status === 429) return t('操作が続いたため、少し時間をおいてからお試しください。', 'Too many requests. Please wait a moment and try again.')
    if (err.status === 422) return t('入力内容を確認してください（文字数が多すぎる項目があります）。', 'Please check your entries (some fields are too long).')
    if (err.status >= 500) return t('いまは会員情報を確認できません。時間をおいてもう一度お試しください。', 'Member information is not available right now. Please try again later.')
  }
  // 4. それ以外（通信の失敗など）
  return t('通信に失敗しました。通信状況をご確認のうえ、もう一度お試しください。', 'Connection failed. Please check your connection and try again.')
}
