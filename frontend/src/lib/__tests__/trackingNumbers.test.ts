/**
 * lib/trackingNumbers.ts（追跡番号の文字列を 1 件ずつに分ける）のテスト
 */
import { describe, it, expect } from 'vitest'
import { splitTrackingNumbers } from '../trackingNumbers'

describe('splitTrackingNumbers', () => {
  it('改行つなぎの番号を 1 件ずつに分ける（CRLF も可）', () => {
    expect(splitTrackingNumbers('A\nB\r\nC')).toEqual(['A', 'B', 'C'])
  })

  it('半角カンマ・全角カンマ・読点でつないだ古いデータも分ける', () => {
    expect(splitTrackingNumbers('A,B，C、D')).toEqual(['A', 'B', 'C', 'D'])
  })

  it('前後の空白を除き、空の要素は捨てる', () => {
    expect(splitTrackingNumbers(' A , ,\n\n B ')).toEqual(['A', 'B'])
  })

  it('null・undefined・空文字は空の配列になる', () => {
    expect(splitTrackingNumbers(null)).toEqual([])
    expect(splitTrackingNumbers(undefined)).toEqual([])
    expect(splitTrackingNumbers('')).toEqual([])
  })

  it('1 件だけならそのまま 1 件の配列になる', () => {
    expect(splitTrackingNumbers('1234-5678')).toEqual(['1234-5678'])
  })
})
