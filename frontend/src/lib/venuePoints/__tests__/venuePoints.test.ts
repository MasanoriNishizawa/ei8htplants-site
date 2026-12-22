/**
 * 会場ポイントの計算とエラー文（lib/venuePoints/venuePoints.ts）のテスト
 * - 金額は半角数字の 1〜100000 だけ
 * - ポイントは floor(金額 × rate_bp / 10000)
 * - 理由コードごとの案内と画面の動き（読み取り直し・確認のやり直し・結果が分からない）
 */
import { describe, it, expect } from 'vitest'
import { ApiError } from '../../api/api'
import { parseVenueAmount, venueGrantError, venuePointsFor, venueResolveError, venueRevokeError } from '../venuePoints'

/**
 * {code, message} の detail を持つ ApiError を作る
 * @param status - HTTP ステータス
 * @param code - 理由コード
 * @returns ApiError
 */
function apiError(status: number, code: string): ApiError {
  return new ApiError(status, `${status} ${code}`, { code, message: 'サーバーの文' })
}

describe('parseVenueAmount', () => {
  it.each([['1', 1], ['3000', 3000], ['100000', 100000]])('%s は %s 円', (input, n) => {
    expect(parseVenueAmount(input)).toBe(n)
  })
  it.each([[''], ['0'], ['100001'], ['012'], ['１２３'], ['1,000'], ['12.5'], ['-5'], ['1e3'], [' 5'], ['abc']])('「%s」は金額にならない', (input) => {
    expect(parseVenueAmount(input)).toBeNull()
  })
})

describe('venuePointsFor', () => {
  it('付与率 1%（100）で 3,050 円なら 30 ポイント（切り捨て）', () => { expect(venuePointsFor(3050, 100)).toBe(30) })
  it('付与率 2.5%（250）で 999 円なら 24 ポイント', () => { expect(venuePointsFor(999, 250)).toBe(24) })
  it('少額は 0 ポイントになる', () => { expect(venuePointsFor(50, 100)).toBe(0) })
})

describe('venueGrantError', () => {
  it('token_invalid・token_used は「QR の有効期限が切れたか、すでに使われました」で読み取り直し', () => {
    for (const code of ['token_invalid', 'token_used']) {
      const r = venueGrantError(apiError(409, code))
      expect(r.message).toBe('QR の有効期限が切れたか、すでに使われました。お客様の画面の QR を、もう一度読み取ってください。')
      expect(r.action).toBe('rescan')
    }
  })
  it('rate_changed は確認のやり直し', () => {
    const r = venueGrantError(apiError(409, 'rate_changed'))
    expect(r.message).toBe('付与率が変わりました。もう一度金額を確認してください。')
    expect(r.action).toBe('reresolve')
  })
  it('zero_points は 0 ポイントの案内で入力に戻る', () => {
    const r = venueGrantError(apiError(400, 'zero_points'))
    expect(r.message).toBe('この金額では付与されるポイントが 0 になります。')
    expect(r.action).toBe('stay')
  })

  it('daily_limit は入力に戻る', () => {
    const r = venueGrantError(apiError(409, 'daily_limit'))
    expect(r.message).toContain('1 日の上限')
    expect(r.action).toBe('stay')
  })
  it('通信の失敗・500・503・429 は「結果が分からない」として再送の案内', () => {
    expect(venueGrantError(new TypeError('Failed to fetch')).action).toBe('unknown')
    expect(venueGrantError(new ApiError(503, '503', { code: 'venue_unavailable', message: 'x' })).action).toBe('unknown')
    expect(venueGrantError(new ApiError(500, '500', 'err')).action).toBe('unknown')
    expect(venueGrantError(new ApiError(429, '429', 'too many')).action).toBe('unknown')
  })
  it('知らない 4xx は入力に戻る', () => {
    expect(venueGrantError(new ApiError(422, '422', [])).action).toBe('stay')
  })
})

describe('venueResolveError・venueRevokeError', () => {
  it('確認の失敗は理由ごとの文', () => {
    expect(venueResolveError(apiError(409, 'token_invalid'))).toContain('もう一度読み取ってください')
    expect(venueResolveError(apiError(404, 'member_unavailable'))).toContain('退会済み')
    expect(venueResolveError(new TypeError('x'))).toContain('確認できませんでした')
  })
  it('revoke_expired は手動調整の案内', () => {
    expect(venueRevokeError(apiError(409, 'revoke_expired'))).toBe('付与から 24 時間を過ぎたため取り消せません。会員詳細の手動調整を使ってください。')
  })
})
