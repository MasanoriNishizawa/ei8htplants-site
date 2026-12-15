/**
 * 購入手続きのロック（checkoutLock.ts の withCheckoutLock）のテスト。
 * 偽の LockManager（fakeLockManager.ts）を navigator.locks に入れ、別のタブがロックを持っている状態を作って確かめる。
 * 順に動く・案内（onWaiting）の有無と回数・時間切れ・呼び出し側の中止・取ったあとの中止・fn のエラー・navigator.locks が無いとき
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  withCheckoutLock, getCheckoutLockManager, CheckoutLockTimeoutError, CheckoutLockAbortedError,
  CHECKOUT_LOCK_NAME, CHECKOUT_LOCK_TIMEOUT_MS, CHECKOUT_LOCK_NOTICE_DELAY_MS,
} from '../checkoutLock'
import { createFakeLockManager, installNavigatorLocks, removeNavigatorLocks, type FakeLockManager } from './fakeLockManager'

/** 偽の LockManager */
let fake: FakeLockManager

beforeEach(() => {
  vi.useFakeTimers()
  fake = createFakeLockManager()
  installNavigatorLocks(fake.manager)
})
afterEach(() => {
  vi.useRealTimers()
  removeNavigatorLocks()
})

describe('withCheckoutLock', () => {
  it('ロックが空いていれば、すぐに fn が動いて戻り値が返り、onWaiting は呼ばれない', async () => {
    const onWaiting = vi.fn()
    const result = await withCheckoutLock(async () => 'ok', { onWaiting })
    expect(result).toBe('ok')
    // 案内のタイマーが残っていても呼ばれないこと
    await vi.advanceTimersByTimeAsync(CHECKOUT_LOCK_NOTICE_DELAY_MS * 5)
    expect(onWaiting).not.toHaveBeenCalled()
  })

  it('同時に 2 つ呼ぶと、先の fn が終わってから後の fn が動く（重ならない）', async () => {
    const log: string[] = []
    let finishFirst: () => void = () => {}
    const first = withCheckoutLock(async () => {
      log.push('1 開始')
      await new Promise<void>((r) => { finishFirst = r })
      log.push('1 終了')
    })
    const second = withCheckoutLock(async () => { log.push('2 開始') })
    await vi.advanceTimersByTimeAsync(10)
    expect(log).toEqual(['1 開始'])
    finishFirst()
    await Promise.all([first, second])
    expect(log).toEqual(['1 開始', '1 終了', '2 開始'])
  })

  it('別のタブがロックを持っていると、案内の時間（200ms）まで待つと onWaiting が 1 回だけ呼ばれ、空くと fn が動く', async () => {
    const other = fake.holdExternally(CHECKOUT_LOCK_NAME)
    await other.acquired
    const onWaiting = vi.fn()
    const fn = vi.fn(async () => 'done')
    const p = withCheckoutLock(fn, { onWaiting })
    await vi.advanceTimersByTimeAsync(CHECKOUT_LOCK_NOTICE_DELAY_MS - 1)
    expect(onWaiting).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(onWaiting).toHaveBeenCalledTimes(1)
    // さらに待っても 1 回のまま
    await vi.advanceTimersByTimeAsync(10_000)
    expect(onWaiting).toHaveBeenCalledTimes(1)
    expect(fn).not.toHaveBeenCalled()
    other.release()
    expect(await p).toBe('done')
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('案内の時間より前にロックが空けば、onWaiting は呼ばれない', async () => {
    const other = fake.holdExternally(CHECKOUT_LOCK_NAME)
    await other.acquired
    const onWaiting = vi.fn()
    const p = withCheckoutLock(async () => 1, { onWaiting })
    await vi.advanceTimersByTimeAsync(50)
    other.release()
    await p
    await vi.advanceTimersByTimeAsync(1000)
    expect(onWaiting).not.toHaveBeenCalled()
  })

  it('上限（60 秒）までロックが取れないと CheckoutLockTimeoutError で失敗し、fn は呼ばれない', async () => {
    const other = fake.holdExternally(CHECKOUT_LOCK_NAME)
    await other.acquired
    const fn = vi.fn(async () => 'x')
    const p = withCheckoutLock(fn)
    const assertion = expect(p).rejects.toBeInstanceOf(CheckoutLockTimeoutError)
    await vi.advanceTimersByTimeAsync(CHECKOUT_LOCK_TIMEOUT_MS)
    await assertion
    expect(fn).not.toHaveBeenCalled()
    // 時間切れのあと、ロックが空いても fn は動かない
    other.release()
    await vi.advanceTimersByTimeAsync(100)
    expect(fn).not.toHaveBeenCalled()
  })

  it('timeoutMs を指定すると、その時間で時間切れになる（上限の手前では失敗しない）', async () => {
    const other = fake.holdExternally(CHECKOUT_LOCK_NAME)
    await other.acquired
    const p = withCheckoutLock(async () => 'x', { timeoutMs: 1000 })
    const assertion = expect(p).rejects.toBeInstanceOf(CheckoutLockTimeoutError)
    await vi.advanceTimersByTimeAsync(1000)
    await assertion
  })

  it('待っている間に呼び出し側が中止すると CheckoutLockAbortedError で失敗し、fn は呼ばれない', async () => {
    const other = fake.holdExternally(CHECKOUT_LOCK_NAME)
    await other.acquired
    const controller = new AbortController()
    const fn = vi.fn(async () => 'x')
    const p = withCheckoutLock(fn, { signal: controller.signal })
    const assertion = expect(p).rejects.toBeInstanceOf(CheckoutLockAbortedError)
    await vi.advanceTimersByTimeAsync(100)
    controller.abort()
    await assertion
    other.release()
    await vi.advanceTimersByTimeAsync(100)
    expect(fn).not.toHaveBeenCalled()
  })

  it('最初から中止済みの signal を渡すと、ロックを要求せずに CheckoutLockAbortedError で失敗する', async () => {
    const controller = new AbortController()
    controller.abort()
    const fn = vi.fn(async () => 'x')
    await expect(withCheckoutLock(fn, { signal: controller.signal })).rejects.toBeInstanceOf(CheckoutLockAbortedError)
    expect(fn).not.toHaveBeenCalled()
    expect(fake.requestCount()).toBe(0)
  })

  it('ロックを取ったあとに中止しても、fn は最後まで動いて戻り値が返る', async () => {
    const controller = new AbortController()
    let finish: () => void = () => {}
    const steps: string[] = []
    const p = withCheckoutLock(async () => {
      steps.push('開始')
      await new Promise<void>((r) => { finish = r })
      steps.push('終了')
      return 'full'
    }, { signal: controller.signal })
    await vi.advanceTimersByTimeAsync(10)
    controller.abort()
    await vi.advanceTimersByTimeAsync(CHECKOUT_LOCK_TIMEOUT_MS * 2)
    finish()
    expect(await p).toBe('full')
    expect(steps).toEqual(['開始', '終了'])
  })

  it('fn が長くかかっても（上限を超えても）時間切れにならない', async () => {
    let finish: () => void = () => {}
    const p = withCheckoutLock(() => new Promise<string>((r) => { finish = () => r('late') }))
    await vi.advanceTimersByTimeAsync(CHECKOUT_LOCK_TIMEOUT_MS * 2)
    finish()
    expect(await p).toBe('late')
  })

  it('fn が投げたエラーは、そのまま投げ直され（時間切れ・中止のエラーに変わらない）、ロックは手放される', async () => {
    const boom = new Error('boom')
    await expect(withCheckoutLock(async () => { throw boom })).rejects.toBe(boom)
    // 手放されているので次の呼び出しがすぐ動く
    expect(await withCheckoutLock(async () => 'next')).toBe('next')
  })

  it('navigator.locks が無いブラウザでは、ロックなしで fn がそのまま動く（onWaiting も呼ばれない）', async () => {
    removeNavigatorLocks()
    expect(getCheckoutLockManager()).toBeNull()
    const onWaiting = vi.fn()
    expect(await withCheckoutLock(async () => 'nolock', { onWaiting })).toBe('nolock')
    await vi.advanceTimersByTimeAsync(1000)
    expect(onWaiting).not.toHaveBeenCalled()
    // 中止済みの signal を渡しても、ロックが無ければそのまま動く
    const c = new AbortController(); c.abort()
    expect(await withCheckoutLock(async () => 'nolock2', { signal: c.signal })).toBe('nolock2')
  })

  it('navigator.locks があっても request が関数でなければ、ロックなしで動く', async () => {
    Object.defineProperty(navigator, 'locks', { value: {}, configurable: true, writable: true })
    expect(getCheckoutLockManager()).toBeNull()
    expect(await withCheckoutLock(async () => 'ok')).toBe('ok')
  })
})
