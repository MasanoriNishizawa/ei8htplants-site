import type { Product } from '../../../lib/api/api'

/** 一括設定で一度に変えられる商品の最大数（サーバーの上限。超えたら分けて送らず画面で止める） */
export const BULK_PUBLISH_MAX = 200

/**
 * 選択のうち、いま一覧に出ている商品だけを残す（見えていない商品を一括操作しないため）
 * @param selected - 選んでいる商品 ID の集合
 * @param visible - いま一覧に出ている商品
 * @returns 絞った新しい集合（変化が無ければ同じ集合を返し、無駄な再描画を避ける）
 */
export function pruneSelection(selected: ReadonlySet<string>, visible: Pick<Product, 'id'>[]): ReadonlySet<string> {
  // 1. 一覧に出ている ID の集合を作る
  const visibleIds = new Set(visible.map((p) => p.id))
  // 2. 一覧にある ID だけ残す
  const next = new Set([...selected].filter((id) => visibleIds.has(id)))
  // 3. 変わっていなければ元の集合を返す
  return next.size === selected.size ? selected : next
}

/**
 * 1 件の選択を入れ外しする
 * @param selected - 選んでいる商品 ID の集合
 * @param id - 入れ外しする商品 ID
 * @returns 新しい集合
 */
export function toggleSelected(selected: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(selected)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  return next
}

/**
 * 「表示中をすべて選ぶ」の切り替え。表示中がすべて選択済みなら表示中を外し、そうでなければ表示中をすべて選ぶ
 * @param selected - 選んでいる商品 ID の集合
 * @param visible - いま一覧に出ている商品
 * @returns 新しい集合
 */
export function toggleAllVisible(selected: ReadonlySet<string>, visible: Pick<Product, 'id'>[]): Set<string> {
  return areAllSelected(selected, visible) ? new Set() : new Set(visible.map((p) => p.id))
}

/**
 * 表示中の商品がすべて選ばれているか（0 件のときは false）
 * @param selected - 選んでいる商品 ID の集合
 * @param visible - いま一覧に出ている商品
 * @returns すべて選ばれていれば true
 */
export function areAllSelected(selected: ReadonlySet<string>, visible: Pick<Product, 'id'>[]): boolean {
  return visible.length > 0 && visible.every((p) => selected.has(p.id))
}

/**
 * 実行前の確認の文言
 * @param count - 選んだ件数
 * @param publish - true なら公開にする、false なら非公開にする
 * @returns 確認の文言
 */
export function bulkConfirmMessage(count: number, publish: boolean): string {
  return publish
    ? `選んだ ${count} 件の商品を公開にします。ショップに表示されます。よろしいですか？`
    : `選んだ ${count} 件の商品を非公開にします。ショップに表示されなくなります。よろしいですか？`
}

/**
 * 実行後の成功の文言
 * @param updatedCount - 更新できた件数
 * @param publish - true なら公開にした、false なら非公開にした
 * @param missingCount - 見つからなかった件数
 * @returns 成功の文言（見つからなかった商品があれば続けて案内する）
 */
export function bulkResultMessage(updatedCount: number, publish: boolean, missingCount: number): string {
  const done = `${updatedCount} 件を${publish ? '公開' : '非公開'}にしました`
  return missingCount > 0 ? `${done}。${missingCount} 件は見つかりませんでした（すでに削除された可能性があります）` : done
}
