/**
 * 追跡番号（お問い合わせ番号）の文字列を 1 件ずつに分ける
 * 1. 改行・半角カンマ・全角カンマ・読点のどれでも区切る（保存は改行つなぎ。古いデータはカンマ・読点）
 * 2. 各要素の前後の空白を除く
 * 3. 空の要素を捨てる
 * @param value - 保存されている追跡番号の文字列（無ければ null・undefined）
 * @returns 追跡番号の配列（無ければ空）
 */
export function splitTrackingNumbers(value: string | null | undefined): string[] {
  if (!value) return []
  return value.split(/[\n\r,，、]/).map((s) => s.trim()).filter((s) => s !== '')
}
