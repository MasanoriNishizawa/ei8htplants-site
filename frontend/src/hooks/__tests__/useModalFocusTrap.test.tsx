/**
 * hooks/useModalFocusTrap.ts（モーダルのフォーカストラップ）のテスト
 * - 開くと、モーダル内にフォーカスが無ければ role="dialog"（無ければコンテナ）へ移る。すでに内側にあれば動かさない
 * - Tab が最後の要素から最初へ、Shift+Tab が最初から最後へ折り返す。途中の Tab には関与しない
 * - 閉じる・アンマウントすると開く前の要素へフォーカスが戻り、キーのイベントも外れる
 * - active が false のときは何もしない
 * jsdom は getClientRects() が常に空なので、「表示されている」判定ができるよう test/fakeLayout.ts で差し替える。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { useRef, type ReactNode } from 'react'
import { useModalFocusTrap } from '../useModalFocusTrap'
import { installFakeLayout } from '../../test/fakeLayout'

/** getClientRects の差し替えを元に戻す関数 */
let restoreLayout: () => void

beforeEach(() => { restoreLayout = installFakeLayout() })
afterEach(() => { restoreLayout() })

/**
 * 確認用のモーダル。枠外ボタン + (active のとき) 暗い背景 > dialog > 3 つのボタン
 * @param props.active - フォーカストラップを有効にするか
 * @param props.withDialog - role="dialog" の要素を持つか（false のときはコンテナ自身が対象）
 * @param props.children - 背景の中身を差し替えたいとき
 */
function Modal({ active, withDialog = true, children }: { active: boolean; withDialog?: boolean; children?: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useModalFocusTrap(active, ref)
  return (
    <>
      <button>枠の外</button>
      <div ref={ref} data-testid="overlay">
        {children ?? (withDialog ? (
          <div role="dialog" aria-label="確認">
            <button>最初</button>
            <button>真ん中</button>
            <button>最後</button>
          </div>
        ) : (
          <>
            <button>最初</button>
            <button>最後</button>
          </>
        ))}
      </div>
    </>
  )
}

describe('useModalFocusTrap の初期フォーカス', () => {
  it('開くと、モーダル内にフォーカスが無ければ dialog 要素へフォーカスが移る（入力欄・ボタンには移さない）', () => {
    render(<Modal active />)
    expect(screen.getByRole('dialog')).toHaveFocus()
  })

  it('dialog 要素が無いときは、コンテナ自身へフォーカスが移る', () => {
    render(<Modal active withDialog={false} />)
    expect(screen.getByTestId('overlay')).toHaveFocus()
  })

  it('すでにモーダルの内側にフォーカスがあるときは動かさない（各画面の初期フォーカスを優先）', () => {
    render(<Modal active><div role="dialog"><input aria-label="名前" autoFocus /><button>保存</button></div></Modal>)
    expect(screen.getByLabelText('名前')).toHaveFocus()
  })

  it('active が false のときは何もしない（フォーカスも動かさず、Tab も折り返さない）', () => {
    render(<Modal active={false} />)
    expect(screen.getByRole('dialog')).not.toHaveFocus()
    screen.getByRole('button', { name: '最後' }).focus()
    const notPrevented = fireEvent.keyDown(document, { key: 'Tab' })
    expect(notPrevented).toBe(true)
    expect(screen.getByRole('button', { name: '最後' })).toHaveFocus()
  })
})

describe('useModalFocusTrap の Tab の折り返し', () => {
  it('最後の要素で Tab を押すと最初の要素へ折り返す（既定の移動は止める）', () => {
    render(<Modal active />)
    screen.getByRole('button', { name: '最後' }).focus()
    const notPrevented = fireEvent.keyDown(document, { key: 'Tab' })
    expect(notPrevented).toBe(false)
    expect(screen.getByRole('button', { name: '最初' })).toHaveFocus()
  })

  it('最初の要素で Shift+Tab を押すと最後の要素へ折り返す', () => {
    render(<Modal active />)
    screen.getByRole('button', { name: '最初' }).focus()
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })
    expect(screen.getByRole('button', { name: '最後' })).toHaveFocus()
  })

  it('dialog 自身にフォーカスがある状態で Shift+Tab を押すと最後の要素へ移る', () => {
    render(<Modal active />)
    expect(screen.getByRole('dialog')).toHaveFocus()
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })
    expect(screen.getByRole('button', { name: '最後' })).toHaveFocus()
  })

  it('途中の要素での Tab・Shift+Tab には関与しない（ブラウザの標準の移動に任せる）', () => {
    render(<Modal active />)
    screen.getByRole('button', { name: '真ん中' }).focus()
    expect(fireEvent.keyDown(document, { key: 'Tab' })).toBe(true)
    expect(fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })).toBe(true)
    expect(screen.getByRole('button', { name: '真ん中' })).toHaveFocus()
  })

  it('フォーカスがモーダルの外に出てしまったときに Tab を押すと、最初の要素へ戻す', () => {
    render(<Modal active />)
    screen.getByRole('button', { name: '枠の外' }).focus()
    fireEvent.keyDown(document, { key: 'Tab' })
    expect(screen.getByRole('button', { name: '最初' })).toHaveFocus()
  })

  it('Tab 以外のキー（Enter など）には関与しない', () => {
    render(<Modal active />)
    screen.getByRole('button', { name: '最後' }).focus()
    expect(fireEvent.keyDown(document, { key: 'Enter' })).toBe(true)
    expect(screen.getByRole('button', { name: '最後' })).toHaveFocus()
  })

  it('移動できる要素が 1 つも無いときは Tab を止めて dialog にとどめる', () => {
    render(<Modal active><div role="dialog" aria-label="空" /></Modal>)
    const notPrevented = fireEvent.keyDown(document, { key: 'Tab' })
    expect(notPrevented).toBe(false)
    expect(screen.getByRole('dialog')).toHaveFocus()
  })
})

describe('useModalFocusTrap の後始末', () => {
  it('閉じる（active が false になる）と、開く前にフォーカスしていた要素へフォーカスが戻る', () => {
    const { rerender } = render(<Modal active={false} />)
    const opener = screen.getByRole('button', { name: '枠の外' })
    opener.focus()
    rerender(<Modal active />)
    expect(opener).not.toHaveFocus()
    rerender(<Modal active={false} />)
    expect(opener).toHaveFocus()
  })

  it('アンマウントすると元の要素へフォーカスが戻り、Tab の折り返しも解除される', () => {
    /** モーダルを持たない外側の要素 */
    const outside = document.createElement('button')
    document.body.appendChild(outside)
    outside.focus()
    const { unmount } = render(<Modal active />)
    expect(outside).not.toHaveFocus()
    unmount()
    expect(outside).toHaveFocus()
    // 解除後は Tab を止めない
    expect(fireEvent.keyDown(document, { key: 'Tab' })).toBe(true)
    outside.remove()
  })
})

/**
 * 重ねて開く確認用の部品。下のモーダル（注文詳細）の上に、上のモーダル（発送情報）を重ねられる
 * @param props.topOpen - 上のモーダルを開いているか
 */
function Stacked({ topOpen }: { topOpen: boolean }) {
  return (
    <>
      <Layer name="下" active>
        <button>下の最初</button>
        <button>発送情報を開く</button>
      </Layer>
      {topOpen && (
        <Layer name="上" active>
          <button>上の最初</button>
          <button>上の最後</button>
        </Layer>
      )}
    </>
  )
}

/**
 * 1 枚のモーダル（暗い背景 > dialog）。useModalFocusTrap を自分の背景に当てる
 * @param props.name - dialog の名前
 * @param props.active - トラップを有効にするか
 * @param props.children - dialog の中身
 */
function Layer({ name, active, children }: { name: string; active: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useModalFocusTrap(active, ref)
  return <div ref={ref}><div role="dialog" aria-label={name}>{children}</div></div>
}

describe('useModalFocusTrap のモーダルの重なり（最前面だけが Tab を処理する）', () => {
  it('上のモーダルの最後で Tab を押すと、上の最初へ折り返し、下のモーダルへフォーカスを奪い返されない', () => {
    const { rerender } = render(<Stacked topOpen={false} />)
    screen.getByRole('button', { name: '発送情報を開く' }).focus()
    rerender(<Stacked topOpen />)
    expect(screen.getByRole('dialog', { name: '上' })).toHaveFocus()
    screen.getByRole('button', { name: '上の最後' }).focus()
    fireEvent.keyDown(document, { key: 'Tab' })
    expect(screen.getByRole('button', { name: '上の最初' })).toHaveFocus()
  })

  it('上のモーダルの最初で Shift+Tab を押すと、上の最後へ折り返す（下のモーダルの端へ飛ばない）', () => {
    const { rerender } = render(<Stacked topOpen={false} />)
    rerender(<Stacked topOpen />)
    screen.getByRole('button', { name: '上の最初' }).focus()
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })
    expect(screen.getByRole('button', { name: '上の最後' })).toHaveFocus()
  })

  it('最前面を閉じると、下のモーダルが Tab の処理を引き継ぎ、フォーカスは開いたボタンへ戻る', () => {
    const { rerender } = render(<Stacked topOpen={false} />)
    const opener = screen.getByRole('button', { name: '発送情報を開く' })
    opener.focus()
    rerender(<Stacked topOpen />)
    rerender(<Stacked topOpen={false} />)
    expect(opener).toHaveFocus()
    // 下のモーダルの最後（opener）から Tab で、下の最初へ折り返す
    fireEvent.keyDown(document, { key: 'Tab' })
    expect(screen.getByRole('button', { name: '下の最初' })).toHaveFocus()
  })
})

describe('useModalFocusTrap の復帰先が使えないとき', () => {
  /**
   * 開く前のボタンを用意し、モーダルを開いて閉じたあとのフォーカス位置を返す
   * @param prepare - 閉じる直前に復帰先へ加える変更
   * @returns 復帰先のボタンと、閉じたあとにフォーカスがある要素
   */
  function openAndClose(prepare: (opener: HTMLButtonElement) => void) {
    // 代替先（main 領域）を用意し、その中に開くボタンを置く
    const main = document.createElement('main')
    const opener = document.createElement('button')
    opener.textContent = '開くボタン'
    main.appendChild(opener)
    document.body.appendChild(main)
    opener.focus()
    const { rerender } = render(<Modal active />)
    prepare(opener)
    rerender(<Modal active={false} />)
    return { opener, after: document.activeElement }
  }

  it('復帰先が disabled になっていたら、その要素へは戻さず、別の場所（body 以外）へ戻す', () => {
    const { opener, after } = openAndClose((o) => { o.disabled = true })
    expect(after).not.toBe(opener)
    expect(after).not.toBe(document.body)
    opener.remove()
    document.querySelector('main')?.remove()
  })

  it('復帰先が非表示（display: none）になっていたら、その要素へは戻さず代替先へ戻す', () => {
    const { opener, after } = openAndClose((o) => { o.style.display = 'none' })
    expect(after).not.toBe(opener)
    expect(after).not.toBe(document.body)
    opener.remove()
    document.querySelector('main')?.remove()
  })

  it('復帰先が DOM から削除されていても、エラーにならず代替先（main 領域）へ戻す', () => {
    let after: Element | null = null
    expect(() => { after = openAndClose((o) => o.remove()).after }).not.toThrow()
    expect(after).not.toBe(document.body)
    document.querySelector('main')?.remove()
  })
})

describe('useModalFocusTrap の折り返しの端の数え方', () => {
  it('tabindex=-1・disabled・非表示の要素は端として数えない（最後の「有効な」要素で Tab すると最初へ折り返す）', () => {
    render(
      <Modal active>
        <div role="dialog" aria-label="確認">
          <button>最初</button>
          <button>最後の有効</button>
          <button tabIndex={-1}>除外 tabindex</button>
          <button disabled>除外 disabled</button>
          <button style={{ display: 'none' }}>除外 非表示</button>
        </div>
      </Modal>,
    )
    screen.getByRole('button', { name: '最後の有効' }).focus()
    fireEvent.keyDown(document, { key: 'Tab' })
    expect(screen.getByRole('button', { name: '最初' })).toHaveFocus()
  })

  it('先頭側の除外要素も端にならない（有効な最初の要素で Shift+Tab すると最後の有効な要素へ折り返す）', () => {
    render(
      <Modal active>
        <div role="dialog" aria-label="確認">
          <button tabIndex={-1}>除外 tabindex</button>
          <button disabled>除外 disabled</button>
          <button>有効な最初</button>
          <button>有効な最後</button>
        </div>
      </Modal>,
    )
    screen.getByRole('button', { name: '有効な最初' }).focus()
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })
    expect(screen.getByRole('button', { name: '有効な最後' })).toHaveFocus()
  })
})

describe('useModalFocusTrap の opener 引数', () => {
  it('opener を渡すと、フォーカスがどこにあっても（Safari のようにボタンにフォーカスが無くても）閉じたとき opener へ戻る', () => {
    const opener = document.createElement('button')
    document.body.appendChild(opener)
    /** opener を戻し先に指定するモーダル */
    function WithOpener({ active }: { active: boolean }) {
      const ref = useRef<HTMLDivElement>(null)
      useModalFocusTrap(active, ref, opener)
      return <div ref={ref}><div role="dialog"><button>中</button></div></div>
    }
    const { rerender } = render(<WithOpener active={false} />)
    rerender(<WithOpener active />)
    rerender(<WithOpener active={false} />)
    expect(opener).toHaveFocus()
    opener.remove()
  })
})
