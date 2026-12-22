/**
 * pointsLabels.ts（ポイント画面の共通の言葉・表記）のテスト
 * - pointKindLabel: 7 つの kind の表示名・知らない kind はそのまま返す
 * - floorToPointUnit: 100 単位への切り下げ（負・非数は 0）
 * - formatPoints / formatPointsDelta: 3 桁区切りと符号
 */
import { describe, it, expect } from 'vitest'
import { floorToPointUnit, formatPoints, formatPointsDelta, pointKindLabel } from '../pointsLabels'

/** 日本語を返す翻訳関数 */
const ja = (j: string) => j
/** 英語を返す翻訳関数 */
const en = (_j: string, e: string) => e

describe('pointKindLabel', () => {
  it.each([
    ['hold', 'ご利用'],
    ['release', 'ご利用の取り消し'],
    ['grant', '付与'],
    ['revoke', '付与の取り消し'],
    ['refund', 'ご利用分の返却'],
    ['expire', '有効期限切れ'],
    ['adjust', '調整'],
    ['venue_grant', '会場での付与'],
    ['venue_revoke', '会場での付与の取り消し'],
  ])('kind=%s は「%s」と表示する', (kind, label) => {
    expect(pointKindLabel(kind, ja)).toBe(label)
  })

  it('英語の翻訳関数なら英語を返す', () => {
    expect(pointKindLabel('grant', en)).toBe('Earned')
    expect(pointKindLabel('venue_grant', en)).toBe('Earned at the venue')
    expect(pointKindLabel('venue_revoke', en)).toBe('Venue points revoked')
  })

  it('知らない kind は落とさず、そのまま返す', () => {
    expect(pointKindLabel('withdraw_forfeit', ja)).toBe('withdraw_forfeit')
  })
})

describe('floorToPointUnit', () => {
  it.each([
    [0, 0], [99, 0], [100, 100], [250, 200], [1999, 1900], [-300, 0], [NaN, 0], [Infinity, 0],
  ])('%s は %s になる', (n, expected) => {
    expect(floorToPointUnit(n)).toBe(expected)
  })
})

describe('formatPoints / formatPointsDelta', () => {
  it('3 桁区切りで pt を付ける', () => {
    expect(formatPoints(1200)).toBe('1,200 pt')
    expect(formatPoints(-300)).toBe('-300 pt')
  })

  it('増減は増えたときだけ + を付ける', () => {
    expect(formatPointsDelta(500)).toBe('+500 pt')
    expect(formatPointsDelta(-500)).toBe('-500 pt')
    expect(formatPointsDelta(0)).toBe('0 pt')
  })
})
