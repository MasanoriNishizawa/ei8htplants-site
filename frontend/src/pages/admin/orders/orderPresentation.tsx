/** 発送モーダルで選択できる配送会社 */
export const CARRIERS = ['ヤマト運輸', '佐川急便', '日本郵便（ゆうパック）', 'その他']

/** 注文ステータスの値と画面表示名の対応表（バッジの表示用。cancelled を含む） */
export const STATUS_LABELS: Record<string, string> = {
  paid: '支払済', shipped: '発送済', delivered: '配達完了', cancelled: 'キャンセル',
}

/**
 * 管理画面から状態を変更できるステータスの対応表（cancelled を除く）。
 * キャンセルはポイントの取り消し・返却を伴うので、select やボタンでは選べず、専用の「キャンセル」ボタン（POST /orders/{id}/cancel）で行う
 */
export const CHANGEABLE_STATUS_LABELS: Record<string, string> = {
  paid: '支払済', shipped: '発送済', delivered: '配達完了',
}

/** ステータス詳細の色付きバッジ表示に必要な値 */
const STATUS_COLORS: Record<string, { bg: string; color: string }> = {
  paid:      { bg: '#fff3cd', color: '#856404' },
  shipped:   { bg: '#cce5ff', color: '#004085' },
  delivered: { bg: '#d4edda', color: '#155724' },
  cancelled: { bg: '#f8d7da', color: '#721c24' },
}

/** 注文ステータスを色付きバッジで表示する。
 * @param props - バッジに表示するステータスキー
 * @returns 色付きのステータスバッジ
 */
export function StatusBadge({ status }: { status: string }) {
  /** ステータスに対応する配色。未登録値は灰色で表示する */
  const style = STATUS_COLORS[status] ?? { bg: '#f0f0f5', color: '#666' }
  /** ステータスキーに対応する日本語名。未知の値はそのまま表示する */
  const label = STATUS_LABELS[status] ?? status

  return (
    <span style={{ padding: '3px 10px', borderRadius: 4, fontSize: 12, background: style.bg, color: style.color, whiteSpace: 'nowrap' }}>
      {label}
    </span>
  )
}


/**
 * 引換番号の検索入力をそろえる（前後・途中の空白をすべて除き、英字を大文字にする）
 * @param query - 管理者が入力した文字列
 * @returns 比較に使う文字列（空欄なら空文字）
 */
export function normalizePickupQuery(query: string): string {
  return query.replace(/\s+/g, '').toUpperCase()
}

/**
 * 注文が引換番号の検索入力に合うかを判定する（部分一致。古い 16 文字の番号にも合う）
 * 1. 入力をそろえる。空欄なら全件が合う
 * 2. 引換番号が無い注文は、入力があるとき合わない
 * 3. 引換番号（大文字にそろえる）に入力が含まれれば合う
 * @param order - 判定する注文（pickup_code だけを見る）
 * @param query - 管理者が入力した文字列
 * @returns 一覧に出してよければ true
 */
export function matchesPickupCode(order: { pickup_code?: string | null }, query: string): boolean {
  // 1. 入力をそろえる
  /** そろえた検索語 */
  const q = normalizePickupQuery(query)
  if (q === '') return true
  // 2. 番号が無い注文は出さない
  if (!order.pickup_code) return false
  // 3. 部分一致
  return order.pickup_code.toUpperCase().includes(q)
}
