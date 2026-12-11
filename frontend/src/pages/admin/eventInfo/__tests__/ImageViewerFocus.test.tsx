/**
 * AdminInfoParts.tsx の ImageViewer（画像の拡大表示）のフォーカストラップのテスト
 * - 開くと拡大表示の dialog へフォーカスが移り、閉じると開く前のボタンへ戻る
 * - Tab・Shift+Tab は拡大表示の中で折り返す（背後のボタンへ出ない）
 * - Esc で閉じる操作は従来どおり onClose を呼ぶ
 * jsdom は getClientRects() が常に空のため、test/fakeLayout.ts で表示されている扱いに差し替える。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { useState } from 'react'
import { ImageViewer } from '../AdminInfoParts'
import { installFakeLayout } from '../../../../test/fakeLayout'

/** getClientRects の差し替えを元に戻す関数 */
let restoreLayout: () => void
beforeEach(() => { restoreLayout = installFakeLayout() })
afterEach(() => { restoreLayout() })

/** 開くボタン付きの確認用ラッパー。開くと ImageViewer を出す */
function Wrapper({ onClose }: { onClose?: () => void }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button onClick={() => setOpen(true)}>拡大する</button>
      {open && <ImageViewer urls={['/a.png', '/b.png']} index={0} onChange={() => {}} onClose={() => { onClose?.(); setOpen(false) }} />}
    </>
  )
}

describe('ImageViewer のフォーカストラップ', () => {
  it('開くと拡大表示の dialog にフォーカスが移る', () => {
    render(<Wrapper />)
    fireEvent.click(screen.getByRole('button', { name: '拡大する' }))
    expect(screen.getByRole('dialog', { name: '出店要項の画像の拡大表示' })).toHaveFocus()
  })

  it('Tab を何度押しても、フォーカスは拡大表示の中にとどまる（背後の「拡大する」ボタンへ出ない）', () => {
    render(<Wrapper />)
    const opener = screen.getByRole('button', { name: '拡大する' })
    opener.focus()
    fireEvent.click(opener)
    const dialog = screen.getByRole('dialog')
    for (let i = 0; i < 6; i++) {
      const el = document.activeElement as HTMLElement
      // ブラウザの標準の移動は jsdom では起きないので、折り返しで止められなかったときは次の要素へ手で進める
      const notPrevented = fireEvent.keyDown(document, { key: 'Tab' })
      if (notPrevented) {
        const all = Array.from(dialog.querySelectorAll<HTMLElement>('button'))
        const next = all[all.indexOf(el) + 1]
        next?.focus()
      }
      expect(dialog.contains(document.activeElement)).toBe(true)
    }
  })

  it('Shift+Tab でも拡大表示の外へ出ず、最後のボタンへ折り返す', () => {
    render(<Wrapper />)
    fireEvent.click(screen.getByRole('button', { name: '拡大する' }))
    const dialog = screen.getByRole('dialog')
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })
    expect(dialog).not.toHaveFocus()
    expect(dialog.contains(document.activeElement)).toBe(true)
  })

  it('Esc で閉じると onClose が呼ばれ、フォーカスが開いたボタンへ戻る', () => {
    const onClose = vi.fn()
    render(<Wrapper onClose={onClose} />)
    const opener = screen.getByRole('button', { name: '拡大する' })
    opener.focus()
    fireEvent.click(opener)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(opener).toHaveFocus()
  })
})
