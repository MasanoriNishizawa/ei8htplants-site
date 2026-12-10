/**
 * hooks/useBodyScrollLock.ts（表示中に body のスクロールを止める）のテスト
 * 参照カウント式なので、複数の部品が同時に止めても最後の 1 つが外れるまで止まったままになる
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { renderHook } from '@testing-library/react'
import { useBodyScrollLock, skipNextScrollRestore } from '../useBodyScrollLock'

describe('useBodyScrollLock', () => {
  beforeEach(() => {
    // 各テストの前に body の overflow を空に戻す
    document.body.style.overflow = ''
  })

  it('active が true のあいだ body の overflow が hidden になり、外すと元に戻る', () => {
    const { rerender } = renderHook(({ active }) => useBodyScrollLock(active), { initialProps: { active: true } })
    expect(document.body.style.overflow).toBe('hidden')
    rerender({ active: false })
    expect(document.body.style.overflow).toBe('')
  })

  it('active が false なら何も変えない', () => {
    document.body.style.overflow = 'auto'
    renderHook(() => useBodyScrollLock(false))
    expect(document.body.style.overflow).toBe('auto')
  })

  it('止める前の overflow の値（scroll）を覚えておき、解除するとその値に戻る', () => {
    document.body.style.overflow = 'scroll'
    const { unmount } = renderHook(() => useBodyScrollLock(true))
    expect(document.body.style.overflow).toBe('hidden')
    unmount()
    expect(document.body.style.overflow).toBe('scroll')
  })

  it('2 つの部品が止めているとき、先に 1 つが外れてもスクロールは止まったまま、両方外れると戻る', () => {
    // それぞれ独立したスクロールロックを持つメニューと拡大表示
    const menu = renderHook(() => useBodyScrollLock(true))
    const lightbox = renderHook(() => useBodyScrollLock(true))
    expect(document.body.style.overflow).toBe('hidden')
    // 1. メニューだけ閉じる → まだ写真の拡大表示が止めている
    menu.unmount()
    expect(document.body.style.overflow).toBe('hidden')
    // 2. 拡大表示も閉じる → 元に戻る
    lightbox.unmount()
    expect(document.body.style.overflow).toBe('')
  })

  it('止めている間は body が position: fixed になり、解除すると元の（空の）スタイルに戻る', () => {
    const { unmount } = renderHook(() => useBodyScrollLock(true))
    expect(document.body.style.position).toBe('fixed')
    expect(document.body.style.width).toBe('100%')
    unmount()
    expect(document.body.style.position).toBe('')
    expect(document.body.style.top).toBe('')
    expect(document.body.style.width).toBe('')
  })

  it('元の position・top が値ありでも、解除するとその値に戻る', () => {
    document.body.style.position = 'relative'
    document.body.style.top = '5px'
    const { unmount } = renderHook(() => useBodyScrollLock(true))
    expect(document.body.style.position).toBe('fixed')
    unmount()
    expect(document.body.style.position).toBe('relative')
    expect(document.body.style.top).toBe('5px')
    document.body.style.position = ''
    document.body.style.top = ''
  })

  it('アンマウントでも固定が外れて元に戻る', () => {
    const { unmount } = renderHook(() => useBodyScrollLock(true))
    unmount()
    expect(document.body.style.overflow).toBe('')
    expect(document.body.style.position).toBe('')
  })

  it('2 つ同時に使っても、最後の解除まで position: fixed のまま固定される', () => {
    const a = renderHook(() => useBodyScrollLock(true))
    const b = renderHook(() => useBodyScrollLock(true))
    a.unmount()
    expect(document.body.style.position).toBe('fixed')
    expect(document.body.style.overflow).toBe('hidden')
    b.unmount()
    expect(document.body.style.position).toBe('')
    expect(document.body.style.overflow).toBe('')
  })

  describe('スクロール位置の保存と復元', () => {
    /** window.scrollTo のモック */
    let scrollTo: ReturnType<typeof vi.fn>
    /** 元の scrollTo（後始末で戻す） */
    const originalScrollTo = window.scrollTo
    beforeEach(() => {
      scrollTo = vi.fn()
      window.scrollTo = scrollTo as unknown as typeof window.scrollTo
      Object.defineProperty(window, 'scrollY', { configurable: true, value: 320 })
    })
    afterEach(() => {
      window.scrollTo = originalScrollTo
      Object.defineProperty(window, 'scrollY', { configurable: true, value: 0 })
    })

    it('固定時に top が -スクロール位置 になり、解除で同じ位置へ window.scrollTo で戻る', () => {
      const { unmount } = renderHook(() => useBodyScrollLock(true))
      expect(document.body.style.top).toBe('-320px')
      expect(scrollTo).not.toHaveBeenCalled()
      unmount()
      expect(scrollTo).toHaveBeenCalledWith(0, 320)
      expect(document.body.style.top).toBe('')
    })

    it('2 つ同時のときスクロール位置の復元は最後の解除で 1 回だけ行われる', () => {
      const a = renderHook(() => useBodyScrollLock(true))
      const b = renderHook(() => useBodyScrollLock(true))
      a.unmount()
      expect(scrollTo).not.toHaveBeenCalled()
      b.unmount()
      expect(scrollTo).toHaveBeenCalledTimes(1)
      expect(scrollTo).toHaveBeenCalledWith(0, 320)
    })

    it('scrollY が負（弾性スクロール）でも top は 0px になり、無効な値にならない・復元もしない', () => {
      Object.defineProperty(window, 'scrollY', { configurable: true, value: -40 })
      const { unmount } = renderHook(() => useBodyScrollLock(true))
      expect(document.body.style.top).toBe('0px')
      unmount()
      expect(scrollTo).not.toHaveBeenCalled()
    })

    it('skipNextScrollRestore を呼ぶと次の解除ではスクロール位置を復元せず、固定は戻る', () => {
      const { unmount } = renderHook(() => useBodyScrollLock(true))
      skipNextScrollRestore()
      unmount()
      expect(scrollTo).not.toHaveBeenCalled()
      expect(document.body.style.position).toBe('')
    })

    it('復元しなかった解除のあとは印が戻り、次の解除では通常どおり復元される', () => {
      const first = renderHook(() => useBodyScrollLock(true))
      skipNextScrollRestore()
      first.unmount()
      const second = renderHook(() => useBodyScrollLock(true))
      second.unmount()
      expect(scrollTo).toHaveBeenCalledTimes(1)
      expect(scrollTo).toHaveBeenCalledWith(0, 320)
    })

    it('ロックが無いときに呼んでも印は付かず、次の通常の解除で復元される', () => {
      skipNextScrollRestore()
      const { unmount } = renderHook(() => useBodyScrollLock(true))
      unmount()
      expect(scrollTo).toHaveBeenCalledWith(0, 320)
    })

    it('2 つ同時のとき、印を付けても最後の解除まで復元は起きず、最後の解除でも復元しない', () => {
      const a = renderHook(() => useBodyScrollLock(true))
      const b = renderHook(() => useBodyScrollLock(true))
      skipNextScrollRestore()
      a.unmount()
      expect(document.body.style.position).toBe('fixed')
      b.unmount()
      expect(scrollTo).not.toHaveBeenCalled()
    })
  })
})
