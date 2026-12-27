/**
 * 引換番号の検索に使う関数（orderPresentation.tsx）のテスト
 * - normalizePickupQuery: 空白をすべて除き、英字を大文字にそろえる
 * - matchesPickupCode: 空欄は全件・番号なしは不一致・大文字小文字を問わない部分一致
 */
import { describe, it, expect } from 'vitest'
import { normalizePickupQuery, matchesPickupCode } from '../orderPresentation'

describe('normalizePickupQuery（引換番号の入力をそろえる）', () => {
  it('FE-ADO-09: 空文字は空文字のままになる', () => {
    expect(normalizePickupQuery('')).toBe('')
  })

  it('FE-ADO-10: 空白だけ（半角・全角・タブ）の入力は空文字になる', () => {
    expect(normalizePickupQuery('   ')).toBe('')
    expect(normalizePickupQuery('\u3000\t ')).toBe('')
  })

  it('FE-ADO-11: 小文字は大文字になり、前後の空白は除かれる', () => {
    expect(normalizePickupQuery('  k7m2qx ')).toBe('K7M2QX')
  })

  it('FE-ADO-12: 途中の空白もすべて除かれる', () => {
    expect(normalizePickupQuery('K7M 2 qx')).toBe('K7M2QX')
  })
})

describe('matchesPickupCode（注文が検索入力に合うか）', () => {
  it('FE-ADO-13: 入力が空欄や空白だけなら、番号がある注文もない注文も合う', () => {
    expect(matchesPickupCode({ pickup_code: 'K7M2QX' }, '')).toBe(true)
    expect(matchesPickupCode({ pickup_code: null }, '   ')).toBe(true)
    expect(matchesPickupCode({}, '')).toBe(true)
  })

  it('FE-ADO-14: 完全一致・部分一致で合い、小文字や途中の空白があっても合う', () => {
    expect(matchesPickupCode({ pickup_code: 'K7M2QX' }, 'K7M2QX')).toBe(true)
    expect(matchesPickupCode({ pickup_code: 'K7M2QX' }, 'm2q')).toBe(true)
    expect(matchesPickupCode({ pickup_code: 'K7M2QX' }, ' k7 m2 ')).toBe(true)
  })

  it('FE-ADO-15: 古い 16 文字の番号にも部分一致で合う', () => {
    const old = 'ABCD1234EFGH5678'
    expect(matchesPickupCode({ pickup_code: old }, 'efgh56')).toBe(true)
    expect(matchesPickupCode({ pickup_code: old }, old.toLowerCase())).toBe(true)
  })

  it('FE-ADO-16: 番号が一致しないときは合わない', () => {
    expect(matchesPickupCode({ pickup_code: 'K7M2QX' }, 'ZZZ')).toBe(false)
    expect(matchesPickupCode({ pickup_code: 'K7M2QX' }, 'K7M2QXA')).toBe(false)
  })

  it('FE-ADO-17: 番号が null・未設定・空文字の注文は、入力があると合わない', () => {
    expect(matchesPickupCode({ pickup_code: null }, 'K7')).toBe(false)
    expect(matchesPickupCode({}, 'K7')).toBe(false)
    expect(matchesPickupCode({ pickup_code: '' }, 'K7')).toBe(false)
  })

  it('FE-ADO-18: 番号側が小文字で保存されていても大文字の入力に合う', () => {
    expect(matchesPickupCode({ pickup_code: 'k7m2qx' }, 'K7M')).toBe(true)
  })
})
