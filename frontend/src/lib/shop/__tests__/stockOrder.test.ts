/** 売り切れを後ろへ回す soldOutLast のテスト */
import { describe, expect, it } from 'vitest'
import { soldOutLast } from '../stockOrder'

describe('soldOutLast', () => {
  it('売り切れだけを後ろへ回し、それぞれの中の並びと元の配列は変えない', () => {
    const list = [{ id: 'a', stock: 0 }, { id: 'b', stock: 2 }, { id: 'c', stock: 0 }, { id: 'd', stock: 1 }]
    expect(soldOutLast(list).map((p) => p.id)).toEqual(['b', 'd', 'a', 'c'])
    expect(list.map((p) => p.id)).toEqual(['a', 'b', 'c', 'd'])
  })

  it('空の一覧はそのまま空を返す', () => {
    expect(soldOutLast([])).toEqual([])
  })
})
