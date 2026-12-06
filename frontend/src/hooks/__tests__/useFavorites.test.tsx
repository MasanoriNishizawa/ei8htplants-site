/**
 * hooks/useFavorites.ts（お気に入りを localStorage に保存するフック）のテスト
 * 保存・読み出し・壊れた値・localStorage が使えない環境でも落ちないこと・別タブの変更の取り込みを確かめる
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { useFavorites, FAVORITES_KEY } from '../useFavorites'

describe('useFavorites', () => {
  beforeEach(() => {
    localStorage.clear()
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('保存が無いときは空で始まり、どの商品もお気に入りではない', () => {
    const { result } = renderHook(() => useFavorites())
    expect(result.current.ids).toEqual([])
    expect(result.current.isFavorite('a')).toBe(false)
  })

  it('toggle で追加すると isFavorite が true になり localStorage に保存される', () => {
    const { result } = renderHook(() => useFavorites())
    act(() => result.current.toggle('a'))
    expect(result.current.isFavorite('a')).toBe(true)
    expect(JSON.parse(localStorage.getItem(FAVORITES_KEY)!)).toEqual(['a'])
  })

  it('同じ商品をもう一度 toggle すると外れ、保存も空配列になる', () => {
    const { result } = renderHook(() => useFavorites())
    act(() => result.current.toggle('a'))
    act(() => result.current.toggle('a'))
    expect(result.current.isFavorite('a')).toBe(false)
    expect(JSON.parse(localStorage.getItem(FAVORITES_KEY)!)).toEqual([])
  })

  it('複数の商品を追加すると追加した順で保存される', () => {
    const { result } = renderHook(() => useFavorites())
    act(() => result.current.toggle('a'))
    act(() => result.current.toggle('b'))
    expect(result.current.ids).toEqual(['a', 'b'])
  })

  it('保存済みの値があれば、次にフックを使ったときに読み出される', () => {
    localStorage.setItem(FAVORITES_KEY, JSON.stringify(['x', 'y']))
    const { result } = renderHook(() => useFavorites())
    expect(result.current.ids).toEqual(['x', 'y'])
    expect(result.current.isFavorite('y')).toBe(true)
  })

  it('保存された JSON が壊れていても空で始まり落ちない', () => {
    localStorage.setItem(FAVORITES_KEY, '{broken')
    const { result } = renderHook(() => useFavorites())
    expect(result.current.ids).toEqual([])
  })

  it('配列でない値は空として扱う', () => {
    localStorage.setItem(FAVORITES_KEY, JSON.stringify({ a: 1 }))
    const { result } = renderHook(() => useFavorites())
    expect(result.current.ids).toEqual([])
  })

  it('配列の中の文字列以外は捨てる', () => {
    localStorage.setItem(FAVORITES_KEY, JSON.stringify(['a', 1, null, 'b']))
    const { result } = renderHook(() => useFavorites())
    expect(result.current.ids).toEqual(['a', 'b'])
  })

  it('localStorage の読み込みが例外でも空で始まり落ちない', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied') })
    const { result } = renderHook(() => useFavorites())
    expect(result.current.ids).toEqual([])
  })

  it('localStorage への保存が例外でも toggle は落ちず、表示中だけ反映される', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    const { result } = renderHook(() => useFavorites())
    expect(() => act(() => result.current.toggle('a'))).not.toThrow()
    expect(result.current.isFavorite('a')).toBe(true)
  })

  it('別タブの storage イベントで読み直される', () => {
    const { result } = renderHook(() => useFavorites())
    localStorage.setItem(FAVORITES_KEY, JSON.stringify(['z']))
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: FAVORITES_KEY })) })
    expect(result.current.ids).toEqual(['z'])
  })

  it('関係ないキーの storage イベントでは読み直さない', () => {
    const { result } = renderHook(() => useFavorites())
    localStorage.setItem(FAVORITES_KEY, JSON.stringify(['z']))
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: 'other' })) })
    expect(result.current.ids).toEqual([])
  })

  it('別タブで先に追加された内容が、こちらの toggle で消えない（書き込み直前に読み直す）', () => {
    const { result } = renderHook(() => useFavorites())
    // 別タブが storage イベントなしで 'other' を保存した状況（このタブの state はまだ空のまま）
    localStorage.setItem(FAVORITES_KEY, JSON.stringify(['other']))
    act(() => result.current.toggle('a'))
    expect(JSON.parse(localStorage.getItem(FAVORITES_KEY)!)).toEqual(['other', 'a'])
    expect(result.current.ids).toEqual(['other', 'a'])
  })

  it('別タブで先に外された商品を、こちらの toggle で復活させない', () => {
    localStorage.setItem(FAVORITES_KEY, JSON.stringify(['a', 'b']))
    const { result } = renderHook(() => useFavorites())
    localStorage.setItem(FAVORITES_KEY, JSON.stringify(['a']))
    act(() => result.current.toggle('c'))
    expect(JSON.parse(localStorage.getItem(FAVORITES_KEY)!)).toEqual(['a', 'c'])
  })

  it('別タブで先に追加された同じ商品を toggle すると、外す動きになる', () => {
    const { result } = renderHook(() => useFavorites())
    localStorage.setItem(FAVORITES_KEY, JSON.stringify(['a']))
    act(() => result.current.toggle('a'))
    expect(JSON.parse(localStorage.getItem(FAVORITES_KEY)!)).toEqual([])
    expect(result.current.isFavorite('a')).toBe(false)
  })
})
