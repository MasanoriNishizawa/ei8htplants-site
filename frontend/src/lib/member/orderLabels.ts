// 会員の購入履歴で使う、注文の状態・受け取り方法の表示名（日英）

/** 翻訳関数の型（useT() が返す t） */
type Translate = <T>(ja: T, en: T) => T

/**
 * 注文の状態の表示名を返す
 * @param status - 注文の状態（paid・shipped・delivered・cancelled）
 * @param t - 翻訳関数
 * @returns 表示名（知らない値はそのまま）
 */
export function memberOrderStatusLabel(status: string, t: Translate): string {
  if (status === 'paid') return t('お支払い済み', 'Paid')
  if (status === 'shipped') return t('発送済み', 'Shipped')
  if (status === 'delivered') return t('お届け済み', 'Delivered')
  if (status === 'cancelled') return t('キャンセル', 'Cancelled')
  return status
}

/**
 * 受け取り方法の表示名を返す
 * @param method - 受け取り方法（standard・combined・event。無ければ通常発送とみなす）
 * @param t - 翻訳関数
 * @returns 表示名
 */
export function memberDeliveryLabel(method: string | null, t: Translate): string {
  if (method === 'combined') return t('まとめて発送（着払い）', 'Combined shipping (cash on delivery)')
  if (method === 'event') return t('イベント受け取り', 'Event pickup')
  return t('通常発送', 'Standard shipping')
}
