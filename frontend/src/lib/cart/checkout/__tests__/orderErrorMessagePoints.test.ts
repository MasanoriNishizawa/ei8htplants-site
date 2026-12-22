/**
 * orderErrorMessage.ts のポイント関係（orderErrorDetail・isPointsReconfirmError・isTotalChangedError・orderErrorMessage）のテスト
 * - 409 の code ごとに専用の案内が出る（points_changed・total_changed・points_over_limit・points_insufficient・points_disabled・points_member_required）
 * - 再確認が必要な code だけ isPointsReconfirmError が true になる
 * - 在庫不足（文字列の detail）は従来どおりの文言のまま
 * - 503 points_unavailable は時間をおく案内
 */
import { describe, it, expect } from 'vitest'
import { ApiError } from '../../../api/api'
import { isPointsReconfirmError, isTotalChangedError, orderErrorDetail, orderErrorMessage } from '../orderErrorMessage'

/** 日本語を返す翻訳関数 */
const ja = (j: string) => j
/** 英語を返す翻訳関数 */
const en = (_j: string, e: string) => e

/** 409 の ApiError を作る */
const conflict = (detail: unknown) => new ApiError(409, '409', detail)

describe('orderErrorDetail', () => {
  it('辞書の detail から code・max_points・retryable だけを取り出す', () => {
    expect(orderErrorDetail(conflict({ code: 'points_over_limit', max_points: 300, extra: 1 }))).toEqual({ code: 'points_over_limit', max_points: 300 })
    expect(orderErrorDetail(conflict({ code: 'points_member_required', retryable: true }))).toEqual({ code: 'points_member_required', retryable: true })
  })

  it.each([
    ['文字列の detail', conflict('在庫が不足しています')],
    ['code が文字列でない', conflict({ code: 1 })],
    ['detail が null', conflict(null)],
    ['ApiError でない', new Error('x')],
  ])('%s のときは null を返す', (_n, err) => {
    expect(orderErrorDetail(err)).toBeNull()
  })
})

describe('isPointsReconfirmError / isTotalChangedError', () => {
  it.each(['points_changed', 'total_changed', 'points_over_limit', 'points_insufficient', 'points_disabled'])('409 の %s は再確認が必要と判定する', (code) => {
    expect(isPointsReconfirmError(conflict({ code }))).toBe(true)
  })

  it.each([
    ['points_member_required', conflict({ code: 'points_member_required' })],
    ['在庫不足（文字列）', conflict('在庫が不足しています')],
    ['503 points_unavailable', new ApiError(503, '503', { code: 'points_unavailable' })],
    ['409 でない points_changed', new ApiError(400, '400', { code: 'points_changed' })],
  ])('%s は再確認の対象にしない', (_n, err) => {
    expect(isPointsReconfirmError(err)).toBe(false)
  })

  it('total_changed の 409 だけ isTotalChangedError が true になる', () => {
    expect(isTotalChangedError(conflict({ code: 'total_changed' }))).toBe(true)
    expect(isTotalChangedError(conflict({ code: 'points_changed' }))).toBe(false)
    expect(isTotalChangedError(new ApiError(400, '400', { code: 'total_changed' }))).toBe(false)
  })
})

describe('orderErrorMessage のポイント系', () => {
  it('points_changed は金額の確認を促す', () => {
    expect(orderErrorMessage(conflict({ code: 'points_changed', points_used: 100 }), ja)).toContain('ご利用ポイントが最新の内容と変わりました')
  })

  it('total_changed はお支払い金額が変わったと伝える', () => {
    expect(orderErrorMessage(conflict({ code: 'total_changed' }), ja)).toContain('お支払い金額が変わりました')
  })

  it('points_over_limit は上限を 3 桁区切りで出し、max_points が無ければ上限の数字を出さない', () => {
    expect(orderErrorMessage(conflict({ code: 'points_over_limit', max_points: 1200 }), ja)).toContain('上限 1,200 ポイント')
    expect(orderErrorMessage(conflict({ code: 'points_over_limit' }), ja)).not.toContain('上限 ')
    expect(orderErrorMessage(conflict({ code: 'points_over_limit', max_points: 300 }), en)).toContain('limit: 300 points')
  })

  it('points_insufficient は残高不足を伝える', () => {
    expect(orderErrorMessage(conflict({ code: 'points_insufficient', balance: 0 }), ja)).toContain('残高が足りません')
  })

  it('points_member_required は retryable の有無で、時間をおく案内とログインし直す案内に分かれる', () => {
    expect(orderErrorMessage(conflict({ code: 'points_member_required', retryable: true }), ja)).toContain('時間をおいて')
    expect(orderErrorMessage(conflict({ code: 'points_member_required' }), ja)).toContain('ログインし直して')
  })

  it('points_disabled はポイントを使わずに試すよう案内する', () => {
    expect(orderErrorMessage(conflict({ code: 'points_disabled' }), ja)).toContain('ポイントを使えません')
  })

  it('member_unavailable・invalid_points も専用の案内になる', () => {
    expect(orderErrorMessage(conflict({ code: 'member_unavailable' }), ja)).toContain('会員の情報を確認できません')
    expect(orderErrorMessage(conflict({ code: 'invalid_points' }), ja)).toContain('100 ポイント単位')
  })

  it('知らない code や文字列の 409 は従来の在庫不足の案内のまま', () => {
    expect(orderErrorMessage(conflict({ code: 'something_else' }), ja)).toContain('在庫が不足')
    expect(orderErrorMessage(conflict('在庫が不足しています'), ja)).toContain('在庫が不足')
  })

  it('503 points_unavailable は時間をおく案内、code の無い 503 には出さない', () => {
    expect(orderErrorMessage(new ApiError(503, '503', { code: 'points_unavailable' }), ja)).toContain('ポイントの情報を読み込めませんでした')
    expect(orderErrorMessage(new ApiError(503, '503', 'x'), ja)).not.toContain('ポイントの情報')
  })
})
