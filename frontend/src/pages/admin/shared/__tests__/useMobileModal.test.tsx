/**
 * pages/admin/shared/useMobileModal.tsx（スマホ向けモーダルのフック）のテスト
 * - 開いている間は body が固定（overflow: hidden・position: fixed）され、閉じる・アンマウントで元の値（空・非空どちらも）に戻る
 * - 入力欄が見える範囲の外にあるときだけ scrollIntoView（中央・smooth なし）が呼ばれ、見えているときは呼ばれない
 * - visualViewport / --vvh / --vvt は使わない（廃止）
 * - jsdom には scrollIntoView・レイアウトが無いのでモックする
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

/** scrollIntoView のモック */
let scrollIntoView: ReturnType<typeof vi.fn>

/**
 * 入力欄の getBoundingClientRect を固定値にする（jsdom は常に 0 を返すため）
 * @param top - 欄の上端（画面上端からの px）
 * @param bottom - 欄の下端
 */
function mockRect(top: number, bottom: number) {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    top, bottom, left: 0, right: 100, width: 100, height: bottom - top, x: 0, y: top, toJSON: () => ({}),
  } as DOMRect)
}

beforeEach(() => {
  vi.useFakeTimers()
  document.body.style.overflow = ''
  document.body.style.position = ''
  Object.defineProperty(window, 'visualViewport', { configurable: true, value: null })
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 600 })
  scrollIntoView = vi.fn()
  Element.prototype.scrollIntoView = scrollIntoView as unknown as typeof Element.prototype.scrollIntoView
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  document.body.style.overflow = ''
  document.body.style.position = ''
})

describe('useMobileModal の body のスクロール制限', () => {
  it('active の間は body が overflow: hidden・position: fixed で、閉じると元の空に戻る', () => {
    const { rerender } = render(<Modal active={false} />)
    expect(document.body.style.overflow).toBe('')
    rerender(<Modal active />)
    expect(document.body.style.overflow).toBe('hidden')
    expect(document.body.style.position).toBe('fixed')
    rerender(<Modal active={false} />)
    expect(document.body.style.overflow).toBe('')
    expect(document.body.style.position).toBe('')
  })

  it('元の overflow が空でない（auto）ときは、閉じるとその値に戻る', () => {
    document.body.style.overflow = 'auto'
    const { rerender } = render(<Modal active />)
    expect(document.body.style.overflow).toBe('hidden')
    rerender(<Modal active={false} />)
    expect(document.body.style.overflow).toBe('auto')
  })

  it('開いたままアンマウントしても元の値に戻る', () => {
    document.body.style.overflow = 'scroll'
    const { unmount } = render(<Modal active />)
    unmount()
    expect(document.body.style.overflow).toBe('scroll')
    expect(document.body.style.position).toBe('')
  })

  it('閉じている間は何も設定しない', () => {
    render(<Modal active={false} />)
    expect(document.body.style.position).toBe('')
  })
})

describe('useMobileModal の廃止した仕組み', () => {
  it('オーバーレイに --vvh・--vvt を設定しない（visualViewport があっても）', () => {
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: { height: 500, offsetTop: 10, addEventListener: vi.fn(), removeEventListener: vi.fn() },
    })
    render(<Modal active />)
    const overlay = screen.getByTestId('overlay')
    expect(overlay.style.getPropertyValue('--vvh')).toBe('')
    expect(overlay.style.getPropertyValue('--vvt')).toBe('')
  })

  it('スタイルは 100dvh の全面・ボタン行 sticky を含み、--vvh を参照しない', () => {
    const { container } = render(<Modal active />)
    const css = container.querySelector('style')!.textContent!
    expect(css).toContain('100dvh')
    expect(css).toContain('position: sticky')
    expect(css).not.toContain('--vvh')
  })
})

describe('useMobileModal の入力欄の表示', () => {
  it('入力欄が見える範囲の外（下端が画面外）のとき、少し待ってから scrollIntoView（中央・smooth なし）が呼ばれる', () => {
    render(<Modal active />)
    mockRect(500, 596) // 画面の高さ 600 に対し下端が余白 8px 以内に入っている
    const input = screen.getByLabelText('名前')
    act(() => { input.focus() })
    fireEvent.focusIn(input)
    // キーボードが出る前（300ms 未満）はまだ呼ばない
    expect(scrollIntoView).not.toHaveBeenCalled()
    act(() => { vi.advanceTimersByTime(400) })
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center' })
  })

  it('入力欄が画面の上にはみ出しているときも scrollIntoView が呼ばれる', () => {
    render(<Modal active />)
    mockRect(-20, 20)
    const input = screen.getByLabelText('名前')
    act(() => { input.focus() })
    fireEvent.focusIn(input)
    act(() => { vi.advanceTimersByTime(400) })
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
  })

  it('入力欄が見える範囲に収まっているときは scrollIntoView を呼ばない', () => {
    render(<Modal active />)
    mockRect(100, 140)
    const input = screen.getByLabelText('名前')
    act(() => { input.focus() })
    fireEvent.focusIn(input)
    act(() => { vi.advanceTimersByTime(500) })
    expect(scrollIntoView).not.toHaveBeenCalled()
  })

  it('visualViewport があるときは、その見える高さ（キーボードを除く）を基準に判定する', () => {
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: { height: 300, offsetTop: 0, addEventListener: vi.fn(), removeEventListener: vi.fn() },
    })
    render(<Modal active />)
    mockRect(250, 295) // 画面(600)では見えているが、キーボードを除く 300 では下端が余白内
    const input = screen.getByLabelText('名前')
    act(() => { input.focus() })
    fireEvent.focusIn(input)
    act(() => { vi.advanceTimersByTime(400) })
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
  })

  it('モーダルの外のボタンにフォーカスしても scrollIntoView は呼ばれない', () => {
    render(<Modal active />)
    mockRect(-20, 700)
    act(() => { screen.getByRole('button', { name: '枠の外' }).focus() })
    act(() => { vi.advanceTimersByTime(500) })
    expect(scrollIntoView).not.toHaveBeenCalled()
  })

  it('閉じた（アンマウントした）あとはタイマーが残っても scrollIntoView は呼ばれない', () => {
    const { unmount } = render(<Modal active />)
    mockRect(500, 596)
    const input = screen.getByLabelText('名前')
    act(() => { input.focus() })
    fireEvent.focusIn(input)
    unmount()
    act(() => { vi.advanceTimersByTime(500) })
    expect(scrollIntoView).not.toHaveBeenCalled()
  })
})
