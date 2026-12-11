/**
 * jsdom にはレイアウト計算が無く、getClientRects() が常に空を返す（＝「表示されていない」と判定される）。
 * フォーカストラップ（useModalFocusTrap）の「表示されている要素だけを端として数える」判定を確かめるため、
 * 次のルールで getClientRects() を差し替える。
 * - 自分または祖先に style.display === 'none' があれば「表示されていない」（空の配列）
 * - 上以外は「表示されている」（1 つの矩形を返す）
 */

/** 元の getClientRects（復元用） */
const originalGetClientRects = Element.prototype.getClientRects

/**
 * getClientRects を差し替える
 * @returns 元に戻す関数（afterEach で呼ぶ）
 */
export function installFakeLayout(): () => void {
  Element.prototype.getClientRects = function getClientRects(this: Element) {
    for (let el: Element | null = this; el; el = el.parentElement) {
      if (el instanceof HTMLElement && el.style.display === 'none') return [] as unknown as DOMRectList
    }
    return [{ x: 0, y: 0, top: 0, left: 0, right: 10, bottom: 10, width: 10, height: 10 }] as unknown as DOMRectList
  }
  return () => { Element.prototype.getClientRects = originalGetClientRects }
}
