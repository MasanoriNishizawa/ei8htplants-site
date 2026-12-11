/**
 * lib/viewportHeight.ts（installAppHeightFallback）のテスト
 * - dvh に対応していないとき（CSS.supports が false）だけ、window.innerHeight を --app-height（px）として <html> に設定し、
 *   resize / orientationchange で更新する
 * - dvh に対応しているときは何も設定せず、リスナーも付けない
 * CSS.supports を差し替えて確かめる（jsdom には CSS.supports が無い場合があるため）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { installAppHeightFallback } from '../viewportHeight'

/** 元の CSS オブジェクト（後始末で戻す） */
const originalCss = (globalThis as { CSS?: unknown }).CSS

/**
 * CSS.supports を差し替える
 * @param supportsDvh - 'height' + '100dvh' に対応しているとして答えるか
 * @returns 差し替えた supports のモック
 */
function mockCssSupports(supportsDvh: boolean) {
  const supports = vi.fn((prop: string, value: string) => (prop === 'height' && value === '100dvh' ? supportsDvh : false))
  Object.defineProperty(globalThis, 'CSS', { configurable: true, writable: true, value: { supports } })
  return supports
}

/**
 * window.innerHeight を設定する
 * @param height - 高さ（px）
 */
function setInnerHeight(height: number) {
  Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: height })
}

/** テスト中に window へ登録されたリスナー（前のテストの resize 更新が次のテストへ残らないよう、afterEach で外す） */
let added: Array<[string, EventListenerOrEventListenerObject]> = []

beforeEach(() => {
  added = []
  const original = window.addEventListener.bind(window)
  vi.spyOn(window, 'addEventListener').mockImplementation(((type: string, listener: EventListenerOrEventListenerObject, opts?: unknown) => {
    added.push([type, listener])
    original(type, listener, opts as AddEventListenerOptions)
  }) as typeof window.addEventListener)
  document.documentElement.style.removeProperty('--app-height')
})
afterEach(() => {
  added.forEach(([type, listener]) => window.removeEventListener(type, listener))
  vi.restoreAllMocks()
  Object.defineProperty(globalThis, 'CSS', { configurable: true, writable: true, value: originalCss })
  document.documentElement.style.removeProperty('--app-height')
})

describe('installAppHeightFallback — dvh 非対応のブラウザ', () => {
  it('innerHeight を --app-height（px）として <html> に設定する', () => {
    const supports = mockCssSupports(false)
    setInnerHeight(640)
    installAppHeightFallback()
    expect(supports).toHaveBeenCalledWith('height', '100dvh')
    expect(document.documentElement.style.getPropertyValue('--app-height')).toBe('640px')
  })

  it('resize で更新される', () => {
    mockCssSupports(false)
    setInnerHeight(640)
    installAppHeightFallback()
    setInnerHeight(480)
    window.dispatchEvent(new Event('resize'))
    expect(document.documentElement.style.getPropertyValue('--app-height')).toBe('480px')
  })

  it('orientationchange（向きの変更）でも更新される', () => {
    mockCssSupports(false)
    setInnerHeight(800)
    installAppHeightFallback()
    setInnerHeight(360)
    window.dispatchEvent(new Event('orientationchange'))
    expect(document.documentElement.style.getPropertyValue('--app-height')).toBe('360px')
  })
})

describe('installAppHeightFallback — dvh 対応のブラウザ', () => {
  it('何も設定しない（既存の 100dvh がそのまま効く）', () => {
    mockCssSupports(true)
    setInnerHeight(640)
    installAppHeightFallback()
    expect(document.documentElement.style.getPropertyValue('--app-height')).toBe('')
  })

  it('resize が起きても設定しない（リスナーを付けない）', () => {
    const add = window.addEventListener as unknown as ReturnType<typeof vi.fn>
    mockCssSupports(true)
    installAppHeightFallback()
    window.dispatchEvent(new Event('resize'))
    expect(document.documentElement.style.getPropertyValue('--app-height')).toBe('')
    expect(add).not.toHaveBeenCalledWith('resize', expect.anything())
  })
})

describe('installAppHeightFallback — CSS.supports が使えない環境', () => {
  it('CSS.supports が関数でなければ何もせずエラーにもならない', () => {
    Object.defineProperty(globalThis, 'CSS', { configurable: true, writable: true, value: {} })
    expect(() => installAppHeightFallback()).not.toThrow()
    expect(document.documentElement.style.getPropertyValue('--app-height')).toBe('')
  })
})
