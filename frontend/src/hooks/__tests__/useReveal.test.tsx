/**
 * hooks/useReveal.ts（data-reveal の要素を画面に入ったときにふわっと表示する見張り）のテスト
 * - 動かすと html 要素に data-reveal-ready が付き、画面を離れると外れる（管理画面のプレビューなど、動かさない画面では隠さない）
 * - IntersectionObserver が無い環境ではすぐ表示済み（data-revealed）にする
 * - IntersectionObserver があるときは、画面に入った要素だけを表示済みにし、一度表示したら見張りをやめる
 * - 後から増えた要素（ページ切り替え・データ読み込み）も見張る
 * - 「動きを減らす」設定（prefers-reduced-motion）で動かさない指定は index.css 側（no-preference のときだけ隠す）
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { useRevealObserver, REVEAL_ATTR } from '../useReveal'

/** 作った IntersectionObserver の偽物（コールバックと、見張り・解除した要素を記録する） */
interface FakeIO {
  /** 画面に入ったかの通知を受けるコールバック */
  callback: IntersectionObserverCallback
  /** 見張り中の要素 */
  observed: Set<Element>
  /** 見張りをやめた要素 */
  unobserved: Element[]
  /** disconnect が呼ばれたか */
  disconnected: boolean
}

/** 作られた偽物の一覧 */
let fakes: FakeIO[] = []

/**
 * IntersectionObserver を偽物に差し替える
 * @returns なし
 */
function installFakeIO() {
  fakes = []
  class FakeIntersectionObserver {
    state: FakeIO
    constructor(cb: IntersectionObserverCallback) {
      this.state = { callback: cb, observed: new Set(), unobserved: [], disconnected: false }
      fakes.push(this.state)
    }
    observe(el: Element) { this.state.observed.add(el) }
    unobserve(el: Element) { this.state.observed.delete(el); this.state.unobserved.push(el) }
    disconnect() { this.state.disconnected = true }
  }
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver)
}

/**
 * 画面に入った通知を偽物に送る
 * @param el - 画面に入った要素
 * @param isIntersecting - 画面に入っているか
 * @returns なし
 */
function notify(el: Element, isIntersecting: boolean) {
  fakes[0].callback([{ target: el, isIntersecting } as IntersectionObserverEntry], {} as IntersectionObserver)
}

/**
 * data-reveal の要素を body に足す
 * @returns 足した要素
 */
function addRevealEl(): HTMLElement {
  const el = document.createElement('div')
  el.setAttribute(REVEAL_ATTR, '')
  document.body.appendChild(el)
  return el
}

describe('useRevealObserver', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    document.documentElement.removeAttribute('data-reveal-ready')
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('動かすと html に data-reveal-ready が付き、画面を離れると外れる', () => {
    const { unmount } = renderHook(() => useRevealObserver())
    expect(document.documentElement).toHaveAttribute('data-reveal-ready', 'true')
    unmount()
    expect(document.documentElement).not.toHaveAttribute('data-reveal-ready')
  })

  it('このフックを呼ばない画面（管理画面のプレビュー）では data-reveal があっても印が付かず、隠されない', () => {
    const el = addRevealEl()
    expect(document.documentElement).not.toHaveAttribute('data-reveal-ready')
    expect(el).not.toHaveAttribute('data-revealed')
  })

  it('IntersectionObserver が無い環境では、今ある data-reveal の要素をすぐ表示済みにする', () => {
    vi.stubGlobal('IntersectionObserver', undefined)
    const a = addRevealEl()
    const b = addRevealEl()
    renderHook(() => useRevealObserver())
    expect(a).toHaveAttribute('data-revealed', 'true')
    expect(b).toHaveAttribute('data-revealed', 'true')
  })

  it('IntersectionObserver があるときは、画面に入るまでは表示済みにせず、入った要素だけを表示済みにして見張りをやめる', () => {
    installFakeIO()
    const a = addRevealEl()
    const b = addRevealEl()
    renderHook(() => useRevealObserver())
    expect(fakes[0].observed.size).toBe(2)
    expect(a).not.toHaveAttribute('data-revealed')
    // 画面の外のままの通知では何も変わらない
    notify(a, false)
    expect(a).not.toHaveAttribute('data-revealed')
    // a だけが画面に入る
    notify(a, true)
    expect(a).toHaveAttribute('data-revealed', 'true')
    expect(b).not.toHaveAttribute('data-revealed')
    expect(fakes[0].unobserved).toEqual([a])
  })

  it('後から増えた data-reveal の要素も見張り、同じ要素は二重に見張らない', async () => {
    installFakeIO()
    renderHook(() => useRevealObserver())
    expect(fakes[0].observed.size).toBe(0)
    const late = addRevealEl()
    await waitFor(() => expect(fakes[0].observed.has(late)).toBe(true))
    // 別の要素を足して再び走査されても、late は 1 回だけ登録されたまま
    const another = addRevealEl()
    await waitFor(() => expect(fakes[0].observed.has(another)).toBe(true))
    expect(fakes[0].observed.size).toBe(2)
  })

  it('画面を離れると見張りをやめ、そのあとに増えた要素は見張らない', async () => {
    installFakeIO()
    const { unmount } = renderHook(() => useRevealObserver())
    unmount()
    expect(fakes[0].disconnected).toBe(true)
    const late = addRevealEl()
    await new Promise((r) => setTimeout(r, 20))
    expect(fakes[0].observed.has(late)).toBe(false)
  })

  it('styles/base.css（index.css から読み込む）は「動きを減らす」設定が無いときだけ（no-preference）data-reveal を隠し、見張り中の html だけが対象', () => {
    const css = readFileSync(resolve(__dirname, '../../styles/base.css'), 'utf-8')
    const start = css.indexOf('@media (prefers-reduced-motion: no-preference)')
    expect(start).toBeGreaterThan(-1)
    const block = css.slice(start, css.indexOf('/* すべての要素', start))
    expect(block).toContain('html[data-reveal-ready] [data-reveal]:not([data-revealed])')
    expect(block).toContain('opacity: 0')
    // 隠す指定は no-preference のブロックの外には無い（reduced のときは最初から表示）
    const outside = css.slice(0, start) + css.slice(start + block.length)
    expect(outside).not.toContain('[data-reveal]:not([data-revealed])')
  })
})
