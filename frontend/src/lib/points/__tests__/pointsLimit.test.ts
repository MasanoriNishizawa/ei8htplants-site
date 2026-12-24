/**
 * 購入画面のポイントの上限の式（lib/points/pointsLimit.ts）のテスト（044）
 * - maxPointsFor: バックエンドの _max_points_for と同じ式か
 *   - イベント受け取り・まとめて発送で送料 0 円: 小計が 100 の倍数なら小計、そうでなければ floor100(小計 - 100)
 *   - 通常発送（standard）: floor100(min(小計, 小計 + 送料 - 100))（今まで通り）
 * - isFreeOrder: 全額ポイント払い（event・combined・送料 0・小計 1 円以上・使うポイント = 小計）の判定
 */
import { describe, it, expect } from 'vitest'
import { isFreeOrder, maxPointsFor } from '../pointsLimit'

describe('maxPointsFor（使えるポイントの上限。残高を考えない）', () => {
  it.each([
    ['event', 3800, 3800],
    ['combined', 3800, 3800],
    ['event', 100, 100],
    ['combined', 10000, 10000],
  ] as const)('%s・送料 0・小計 %i（100 の倍数）なら全額 %i まで使える', (method, subtotal, expected) => {
    expect(maxPointsFor(subtotal, 0, method)).toBe(expected)
  })

  it.each([
    ['event', 3850, 3700],
    ['combined', 3850, 3700],
    ['event', 3801, 3700],
    ['combined', 3899, 3700],
    ['event', 150, 0],
    ['combined', 99, 0],
    ['event', 199, 0],
    ['combined', 201, 100],
  ] as const)('%s・送料 0・小計 %i（100 の倍数でない）なら floor100(小計 - 100) = %i', (method, subtotal, expected) => {
    expect(maxPointsFor(subtotal, 0, method)).toBe(expected)
  })

  it.each([
    [3800, 800, 3800],
    [3850, 800, 3800],
    [3800, 0, 3700],
    [3850, 0, 3700],
    [100, 0, 0],
    [100, 100, 100],
    [150, 30, 0],
  ])('通常発送・小計 %i・送料 %i は今まで通り floor100(min(小計, 小計 + 送料 - 100)) = %i', (subtotal, fee, expected) => {
    expect(maxPointsFor(subtotal, fee, 'standard')).toBe(expected)
  })

  it('小計 0 円なら、どの受け取り方法でも 0', () => {
    expect(maxPointsFor(0, 0, 'event')).toBe(0)
    expect(maxPointsFor(0, 0, 'combined')).toBe(0)
    expect(maxPointsFor(0, 800, 'standard')).toBe(0)
  })

  it('event・combined でも送料が 0 円でなければ通常発送と同じ式（念のため）', () => {
    expect(maxPointsFor(3800, 500, 'combined')).toBe(3800)
    expect(maxPointsFor(3850, 50, 'event')).toBe(3800)
  })
})

describe('isFreeOrder（全額ポイント払いの判定）', () => {
  it('event・combined で送料 0・使うポイント = 小計なら true', () => {
    expect(isFreeOrder(3800, 0, 'event', 3800)).toBe(true)
    expect(isFreeOrder(3800, 0, 'combined', 3800)).toBe(true)
  })

  it('通常発送・送料が 0 でない・未確定・使うポイントが小計と違う・小計 0 なら false', () => {
    expect(isFreeOrder(3800, 0, 'standard', 3800)).toBe(false)
    expect(isFreeOrder(3800, 800, 'combined', 3800)).toBe(false)
    expect(isFreeOrder(3800, null, 'event', 3800)).toBe(false)
    expect(isFreeOrder(3800, 0, 'event', 3700)).toBe(false)
    expect(isFreeOrder(0, 0, 'event', 0)).toBe(false)
  })
})
