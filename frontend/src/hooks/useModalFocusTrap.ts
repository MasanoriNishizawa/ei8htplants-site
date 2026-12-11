import { useEffect, type RefObject } from 'react'

/** Tab で移動しうる要素の候補を広めに拾うセレクター。実際に移動できるかは isTabbable で絞る */
const CANDIDATE_SELECTOR = 'a[href],button,input:not([type="hidden"]),select,textarea,summary,[tabindex],[contenteditable]:not([contenteditable="false"])'

/** 開いているモーダル 1 つ分の情報 */
interface TrapEntry {
  /** モーダル全体（暗い背景を含む要素） */
  container: HTMLElement
  /** 閉じたときにフォーカスを戻す先（開く前にフォーカスしていた要素、または開く操作の発生元） */
  returnTo: HTMLElement | null
}

/** 開いているモーダルのスタック（開いた順。末尾が最前面）。最前面のモーダルだけが Tab を処理する */
const stack: TrapEntry[] = []

/**
 * 要素が今フォーカスできる状態か（DOM にある・無効でない・inert の中でない・表示されている）を判定する
 * @param el - 調べる要素
 * @returns フォーカスできるなら true
 */
function isFocusable(el: HTMLElement): boolean {
  if (!el.isConnected || el.matches(':disabled') || el.closest('[inert]')) return false
  if (el.getClientRects().length === 0) return false
  return window.getComputedStyle(el).visibility !== 'hidden'
}

/**
 * 要素が Tab キーで実際に移動できるか（tabIndex が 0 以上・フォーカスできる状態）を判定する
 * @param el - 調べる要素
 * @returns Tab で止まるなら true
 */
function isTabbable(el: HTMLElement): boolean {
  return el.tabIndex >= 0 && isFocusable(el)
}

/**
 * コンテナ内の Tab で移動できる要素を、ブラウザと同じ順序（正の tabindex を小さい順、そのあと tabindex 0 を DOM 順）で返す
 * @param container - 探す範囲
 * @returns 移動できる要素の配列
 */
function tabbableIn(container: HTMLElement): HTMLElement[] {
  const all = Array.from(container.querySelectorAll<HTMLElement>(CANDIDATE_SELECTOR)).filter(isTabbable)
  const positive = all.filter((el) => el.tabIndex > 0).sort((a, b) => a.tabIndex - b.tabIndex)
  const zero = all.filter((el) => el.tabIndex === 0)
  return [...positive, ...zero]
}

/**
 * 閉じたモーダルのフォーカスの戻し先を決めて、フォーカスを移す。
 * 1. 戻し先がフォーカスできるならそこへ
 * 2. できなければ、まだ残っている最前面のモーダルのダイアログへ
 * 3. 無ければ、戻し先の最も近いフォーカスできる祖先へ（戻し先が DOM に残っている場合）
 * 4. それも無ければ main 領域へ（tabindex=-1 を付けて）
 * @param target - 戻し先の候補
 * @returns なし
 */
function restoreFocus(target: HTMLElement | null): void {
  if (target && isFocusable(target)) { target.focus({ preventScroll: true }); return }
  const top = stack[stack.length - 1]
  if (top) {
    const dialog = top.container.querySelector<HTMLElement>('[role="dialog"]') ?? top.container
    dialog.focus({ preventScroll: true })
    return
  }
  for (let el = target?.parentElement ?? null; el; el = el.parentElement) {
    if (el.matches(CANDIDATE_SELECTOR) && isTabbable(el)) { el.focus({ preventScroll: true }); return }
  }
  const main = document.querySelector<HTMLElement>('main')
  if (main) {
    if (!main.hasAttribute('tabindex')) main.setAttribute('tabindex', '-1')
    main.focus({ preventScroll: true })
  }
}

/**
 * モーダルのフォーカストラップ。開いている間、キーボードのフォーカスをモーダルの中に閉じ込める。
 * 1. 開いたとき、すでにモーダル内にフォーカスがあればそのまま（各画面の初期フォーカス指定を優先）。無ければ dialog 要素そのもの
 *    （無ければコンテナ）へフォーカスを移す。入力欄へは移さない（スマホでキーボードが勝手に出るのを避ける）
 * 2. モーダルは開いた順のスタックで管理し、最前面のモーダルだけが Tab / Shift+Tab を処理する（重なったモーダルで奪い合わない）。
 *    端に来たら反対の端へ折り返す
 * 3. 閉じたとき、最前面だったならフォーカスを戻す。戻し先が使えないときは restoreFocus のとおり代わりの場所へ。
 *    最前面でない側が先に閉じたとき（順不同）は、フォーカスは動かさず、戻し先を上に重なっているモーダルへ引き継ぐ
 * Esc で閉じる・幕を押して閉じる処理には関与しない。
 * @param active - モーダルが開いているか
 * @param containerRef - モーダル全体（暗い背景を含む要素）への ref
 * @param opener - 開く操作の発生元（onClick の currentTarget など）。省略可。Safari ではクリックしてもボタンにフォーカスが移らず
 *   document.activeElement だけでは戻し先が分からないため、渡せるときは優先して戻し先にする
 * @returns なし
 */
export function useModalFocusTrap(active: boolean, containerRef: RefObject<HTMLElement | null>, opener?: HTMLElement | null): void {
  useEffect(() => {
    const container = containerRef.current
    if (!active || !container) return
    // 戻し先: 開く操作の発生元（DOM にあれば）を優先し、無ければ今フォーカス中の要素
    const returnTo = opener?.isConnected ? opener : (document.activeElement instanceof HTMLElement ? document.activeElement : null)
    /** このモーダルのスタック上の情報 */
    const entry: TrapEntry = { container, returnTo }
    stack.push(entry)
    // 1. 初期フォーカス: すでに中にあればそのまま。無ければ dialog 要素へ
    if (!container.contains(document.activeElement)) {
      const target = container.querySelector<HTMLElement>('[role="dialog"]') ?? container
      if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1')
      target.focus({ preventScroll: true })
    }
    /**
     * Tab キーが端に来たら反対の端へ折り返す（最前面のモーダルだけが処理する）
     * @param e - キーボードイベント
     * @returns なし
     */
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || stack[stack.length - 1] !== entry) return
      /** モーダル内で Tab で移動できる要素 */
      const items = tabbableIn(container)
      const dialog = container.querySelector<HTMLElement>('[role="dialog"]') ?? container
      if (items.length === 0) { e.preventDefault(); dialog.focus(); return }
      const first = items[0]
      const last = items[items.length - 1]
      const current = document.activeElement
      // 2. 先頭（または dialog 自身・外）から Shift+Tab は末尾へ、末尾から Tab は先頭へ
      if (e.shiftKey && (current === first || current === dialog || !container.contains(current))) {
        e.preventDefault(); last.focus()
      } else if (!e.shiftKey && (current === last || !container.contains(current))) {
        e.preventDefault(); first.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    // 3. 後始末
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      const index = stack.indexOf(entry)
      const wasTop = index === stack.length - 1
      if (index >= 0) stack.splice(index, 1)
      if (wasTop) {
        restoreFocus(entry.returnTo)
      } else if (index >= 0) {
        // 順不同で下のモーダルが先に閉じた: 上に重なるモーダルの戻し先がこのモーダルの中なら、このモーダルの戻し先を引き継ぐ
        const above = stack[index]
        if (above?.returnTo && container.contains(above.returnTo)) above.returnTo = entry.returnTo
      }
    }
    // opener は開いた瞬間の値だけ使う（変わっても開き直さない）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, containerRef])
}
