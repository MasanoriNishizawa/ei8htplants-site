/**
 * pages/admin/shared/useMobileModal.tsx（スマホ向けモーダルのフック）のテスト
 * - 開いている間は body の overflow が hidden、閉じる・アンマウントで元の値（空・非空どちらも）に戻る
 * - visualViewport の resize / scroll でオーバーレイの CSS 変数 --vvh・--vvt が更新される
 * - 入力欄にフォーカスすると scrollIntoView が呼ばれる（jsdom には無いのでモックする）
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, act } from '@testing-library/react'
import { MobileModalStyle, useMobileModal } from '../useMobileModal'

/** 開閉できるモーダルの確認用の部品。active でフックを有効にし、入力欄と枠外のボタンを持つ */
function Modal({ active }: { active: boolean }) {
  const ref = useMobileModal(active)
  return (
    <>
      <button>枠の外</button>
      <div ref={ref} data-testid="overlay" className="admin-modal-overlay">
        <MobileModalStyle />
        <input aria-label="名前" />
      </div>
    </>
  )
}

/** visualViewport のモック（イベントの登録を記録し、手で発火できるようにする） */
let listeners: Record<string, Array<() => void>>
/** モックの visualViewport の値 */
let vv: { height: number; offsetTop: number; addEventListener: (t: string, f: () => void) => void; removeEventListener: (t: string, f: () => void) => void }
/** scrollIntoView のモック */
let scrollIntoView: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.useFakeTimers()
  document.body.style.overflow = ''
  listeners = {}
  vv = {
    height: 500, offsetTop: 10,
    addEventListener: (t, f) => { (listeners[t] ??= []).push(f) },
    removeEventListener: (t, f) => { listeners[t] = (listeners[t] ?? []).filter((x) => x !== f) },
  }
  Object.defineProperty(window, 'visualViewport', { configurable: true, value: vv })
  scrollIntoView = vi.fn()
  Element.prototype.scrollIntoView = scrollIntoView as unknown as typeof Element.prototype.scrollIntoView
})

afterEach(() => {
  vi.useRealTimers()
  document.body.style.overflow = ''
})

describe('useMobileModal の body のスクロール制限', () => {
  it('active の間は body の overflow が hidden で、閉じると元の空に戻る', () => {
    const { rerender } = render(<Modal active={false} />)
    expect(document.body.style.overflow).toBe('')
    rerender(<Modal active />)
    expect(document.body.style.overflow).toBe('hidden')
    rerender(<Modal active={false} />)
    expect(document.body.style.overflow).toBe('')
  })

  it('元の overflow が空でない（auto）ときは、閉じるとその値に戻る', () => {
    document.body.style.overflow = 'auto'
    const { rerender } = render(<Modal active />)
    expect(document.body.style.overflow).toBe('hidden')
    rerender(<Modal active={false} />)
    expect(document.body.style.overflow).toBe('auto')
  })

  it('開いたままアンマウントしても元の値に戻り、visualViewport のイベントも外れる', () => {
    document.body.style.overflow = 'scroll'
    const { unmount } = render(<Modal active />)
    expect(listeners.resize?.length).toBe(1)
    unmount()
    expect(document.body.style.overflow).toBe('scroll')
    expect(listeners.resize ?? []).toHaveLength(0)
    expect(listeners.scroll ?? []).toHaveLength(0)
  })

  it('閉じている間は何も設定せず、イベントも登録しない', () => {
    render(<Modal active={false} />)
    expect(listeners.resize ?? []).toHaveLength(0)
  })
})

describe('useMobileModal の visualViewport 連動', () => {
  it('開いた時点と resize のたびに --vvh・--vvt が見える範囲の値になる', () => {
    render(<Modal active />)
    const overlay = screen.getByTestId('overlay')
    expect(overlay.style.getPropertyValue('--vvh')).toBe('500px')
    expect(overlay.style.getPropertyValue('--vvt')).toBe('10px')
    // キーボードが出て見える高さが縮み、スクロールで位置もずれた
    vv.height = 300
    vv.offsetTop = 40
    act(() => { listeners.resize.forEach((f) => f()) })
    expect(overlay.style.getPropertyValue('--vvh')).toBe('300px')
    expect(overlay.style.getPropertyValue('--vvt')).toBe('40px')
  })

  it('visualViewport が無いブラウザでもエラーにならず、body の制限は効く', () => {
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: null })
    render(<Modal active />)
    expect(document.body.style.overflow).toBe('hidden')
    expect(screen.getByTestId('overlay').style.getPropertyValue('--vvh')).toBe('')
  })
})

describe('useMobileModal の入力欄の表示', () => {
  it('入力欄にフォーカスすると、少し待ってから scrollIntoView（中央）が呼ばれる', () => {
    render(<Modal active />)
    const input = screen.getByLabelText('名前')
    act(() => { input.focus() })
    fireEvent.focusIn(input)
    // キーボードが出る前（300ms 未満）はまだ呼ばない
    expect(scrollIntoView).not.toHaveBeenCalled()
    act(() => { vi.advanceTimersByTime(300) })
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center', behavior: 'smooth' })
  })

  it('モーダルの外のボタンにフォーカスしても scrollIntoView は呼ばれない', () => {
    render(<Modal active />)
    act(() => { screen.getByRole('button', { name: '枠の外' }).focus() })
    act(() => { listeners.resize?.forEach((f) => f()) })
    act(() => { vi.advanceTimersByTime(500) })
    expect(scrollIntoView).not.toHaveBeenCalled()
  })

  it('入力欄にフォーカスしたまま見える範囲が変わる（キーボード表示）と、その欄を中央へ寄せる', () => {
    render(<Modal active />)
    act(() => { screen.getByLabelText('名前').focus() })
    act(() => { listeners.resize.forEach((f) => f()) })
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center', behavior: 'smooth' })
  })
})
