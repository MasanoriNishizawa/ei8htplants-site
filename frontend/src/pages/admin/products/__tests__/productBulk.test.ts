/**
 * 商品管理の一括設定の関数（productBulk.ts）のテスト（FE-GK-01〜）
 * 選択の整理・全選択の切り替え・上限・確認と結果の文言を確かめる。
 */
import { describe, it, expect } from 'vitest'
import {
  BULK_PUBLISH_MAX, areAllSelected, bulkConfirmMessage, bulkResultMessage, pruneSelection, toggleAllVisible, toggleSelected,
} from '../productBulk'

/**
 * id だけを持つ商品の配列を作る
 * @param ids - 商品 ID
 * @returns 商品の配列
 */
const items = (...ids: string[]) => ids.map((id) => ({ id }))

describe('BULK_PUBLISH_MAX', () => {
  it('一度に変えられる上限は 200 件（サーバーと同じ）', () => {
    expect(BULK_PUBLISH_MAX).toBe(200)
  })
  it('200 件ちょうどは超えず、201 件は超える（画面の判定 count > 上限）', () => {
    expect(200 > BULK_PUBLISH_MAX).toBe(false)
    expect(201 > BULK_PUBLISH_MAX).toBe(true)
  })
})

describe('pruneSelection', () => {
  it('一覧に出ていない ID を外す', () => {
    const next = pruneSelection(new Set(['a', 'b', 'c']), items('a', 'c'))
    expect([...next].sort()).toEqual(['a', 'c'])
  })
  it('変化が無ければ同じ集合（同じ参照）を返す', () => {
    const selected = new Set(['a'])
    expect(pruneSelection(selected, items('a', 'b'))).toBe(selected)
  })
  it('一覧が空なら空になり、選択が空なら空のまま', () => {
    expect(pruneSelection(new Set(['a']), []).size).toBe(0)
    expect(pruneSelection(new Set(), items('a')).size).toBe(0)
  })
  it('元の集合は書き換えない', () => {
    const selected = new Set(['a', 'b'])
    pruneSelection(selected, items('a'))
    expect(selected.size).toBe(2)
  })
})

describe('toggleSelected', () => {
  it('無ければ足し、あれば外す', () => {
    const added = toggleSelected(new Set(['a']), 'b')
    expect([...added].sort()).toEqual(['a', 'b'])
    const removed = toggleSelected(added, 'a')
    expect([...removed]).toEqual(['b'])
  })
  it('元の集合は書き換えない', () => {
    const selected = new Set(['a'])
    toggleSelected(selected, 'b')
    expect([...selected]).toEqual(['a'])
  })
})

describe('areAllSelected・toggleAllVisible', () => {
  it('表示が 0 件のときは全選択ではない', () => {
    expect(areAllSelected(new Set(['a']), [])).toBe(false)
  })
  it('表示中がすべて選ばれていれば true、1 件でも欠ければ false', () => {
    expect(areAllSelected(new Set(['a', 'b']), items('a', 'b'))).toBe(true)
    expect(areAllSelected(new Set(['a']), items('a', 'b'))).toBe(false)
  })
  it('一部しか選んでいないとき、切り替えると表示中をすべて選ぶ', () => {
    const next = toggleAllVisible(new Set(['a']), items('a', 'b', 'c'))
    expect([...next].sort()).toEqual(['a', 'b', 'c'])
  })
  it('すべて選んでいるとき、切り替えると空になる', () => {
    expect(toggleAllVisible(new Set(['a', 'b']), items('a', 'b')).size).toBe(0)
  })
  it('何も選んでいないとき、切り替えると表示中をすべて選ぶ', () => {
    expect(toggleAllVisible(new Set(), items('a', 'b')).size).toBe(2)
  })
  it('表示が 0 件なら、切り替えても空のまま', () => {
    expect(toggleAllVisible(new Set(), []).size).toBe(0)
  })
  it('表示外の選択は引き継がず、表示中だけを選ぶ', () => {
    const next = toggleAllVisible(new Set(['z']), items('a', 'b'))
    expect([...next].sort()).toEqual(['a', 'b'])
  })
})

describe('bulkConfirmMessage', () => {
  it('公開にする確認は、件数とショップに表示される旨を含む', () => {
    const m = bulkConfirmMessage(3, true)
    expect(m).toContain('3 件')
    expect(m).toContain('公開にします')
    expect(m).toContain('ショップに表示されます')
  })
  it('非公開にする確認は、件数とショップに表示されなくなる旨を含む', () => {
    const m = bulkConfirmMessage(1, false)
    expect(m).toContain('1 件')
    expect(m).toContain('非公開にします')
    expect(m).toContain('表示されなくなります')
  })
})

describe('bulkResultMessage', () => {
  it('公開にした件数を出す', () => {
    expect(bulkResultMessage(2, true, 0)).toBe('2 件を公開にしました')
  })
  it('非公開にした件数を出す', () => {
    expect(bulkResultMessage(4, false, 0)).toBe('4 件を非公開にしました')
  })
  it('見つからなかった商品があれば、その件数を続けて案内する', () => {
    const m = bulkResultMessage(1, true, 2)
    expect(m).toContain('1 件を公開にしました')
    expect(m).toContain('2 件は見つかりませんでした')
  })
  it('全部見つからなかったとき（0 件更新）も文言が崩れない', () => {
    const m = bulkResultMessage(0, false, 3)
    expect(m).toContain('0 件を非公開にしました')
    expect(m).toContain('3 件は見つかりませんでした')
  })
})
