/**
 * lib/withRetry.ts（一時的な失敗のやり直し）のテスト
 * - 成功時はやり直さない・一時的な失敗は待ってやり直す・回数を使い切ると投げる
 * - 一時的でない失敗はすぐ投げる・recover が引き取れば代わりの結果を返す
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { withRetry } from '../withRetry'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('withRetry', () => {
  it('最初の実行が成功するとやり直さずに結果を返す', async () => {
    const fn = vi.fn().mockResolvedValue('ok')
    await expect(withRetry(fn, { delaysMs: [10], isTransient: () => true })).resolves.toBe('ok')
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('一時的な失敗は待ってやり直し、成功すれば結果を返す', async () => {
    const fn = vi.fn().mockRejectedValueOnce(new Error('x')).mockResolvedValue('ok')
    const p = withRetry(fn, { delaysMs: [100, 200], isTransient: () => true })
    await vi.advanceTimersByTimeAsync(99)
    expect(fn).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await expect(p).resolves.toBe('ok')
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it('回数を使い切ると最後の失敗をそのまま投げる（実行は 1 + やり直し回数）', async () => {
    const err = new Error('down')
    const fn = vi.fn().mockRejectedValue(err)
    const p = withRetry(fn, { delaysMs: [10, 10], isTransient: () => true })
    const assertion = expect(p).rejects.toBe(err)
    await vi.advanceTimersByTimeAsync(20)
    await assertion
    expect(fn).toHaveBeenCalledTimes(3)
  })

  it('一時的でない失敗は待たずにすぐ投げる', async () => {
    const err = new Error('bad')
    const fn = vi.fn().mockRejectedValue(err)
    await expect(withRetry(fn, { delaysMs: [10], isTransient: () => false })).rejects.toBe(err)
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('やり直しの回数が 0 なら一時的な失敗でもすぐ投げる', async () => {
    const err = new Error('x')
    const fn = vi.fn().mockRejectedValue(err)
    await expect(withRetry(fn, { delaysMs: [], isTransient: () => true })).rejects.toBe(err)
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('recover が結果を返せば、やり直さずにその結果を返す', async () => {
    const fn = vi.fn().mockRejectedValue(new Error('x'))
    const isTransient = vi.fn(() => true)
    const result = await withRetry(fn, { delaysMs: [10], isTransient, recover: () => Promise.resolve('代わり') })
    expect(result).toBe('代わり')
    expect(fn).toHaveBeenCalledTimes(1)
    expect(isTransient).not.toHaveBeenCalled()
  })

  it('recover が undefined を返せば、通常のやり直しの判定に進む', async () => {
    const fn = vi.fn().mockRejectedValueOnce(new Error('x')).mockResolvedValue('ok')
    const p = withRetry(fn, { delaysMs: [5], isTransient: () => true, recover: () => undefined })
    await vi.advanceTimersByTimeAsync(5)
    await expect(p).resolves.toBe('ok')
  })
})
