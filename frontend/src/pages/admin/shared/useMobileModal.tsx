import { useEffect, useRef, type RefObject } from 'react'
import { useBodyScrollLock } from '../../../hooks/useBodyScrollLock'

/** スマホ幅とみなす最大の画面幅（px）。これ以下でだけ、モーダルの見た目をスマホ向けに切り替える */
export const MOBILE_MODAL_MAX_WIDTH = 640

/**
 * モーダル用の CSS（スマホ幅だけに当たる。PC の見た目は変えない）。
 * 対象要素に className を付けて使う。インラインスタイルを上書きするため !important を使っている。
 * - .admin-modal-overlay: 暗い背景。画面全面（高さは 100vh、対応環境では 100dvh）。上寄せ・縦スクロール可。
 *   下に 45dvh の余白を付け、キーボードが出ても最後の欄までキーボードの上へスクロールできるようにする
 * - .admin-modal-box: 白い枠。高さ上限をやめ、内容の高さに任せる（スクロールはオーバーレイが担当）
 * - .admin-modal-actions: 保存・キャンセルの行。スクロールしても画面下に貼り付く
 */
const MOBILE_MODAL_CSS = `
@media (max-width: ${MOBILE_MODAL_MAX_WIDTH}px) {
  /* 背景: 全面に広げ、上寄せにして背景自体を縦スクロールさせる。下の大きな余白はキーボード分 */
  .admin-modal-overlay {
    align-items: flex-start !important;
    padding: 12px 12px 50vh !important;
    padding-bottom: 45dvh !important;
    overflow-y: auto !important;
    -webkit-overflow-scrolling: touch;
    overscroll-behavior: contain;
    height: 100vh;
    height: 100dvh;
    box-sizing: border-box;
  }
  /* 枠: 高さ上限と内側スクロールをやめる（二重スクロールと中央寄せのずれを防ぐ） */
  .admin-modal-box {
    max-height: none !important;
    overflow-y: visible !important;
    box-sizing: border-box;
  }
  /* ボタン行: 枠の下端に貼り付ける */
  .admin-modal-actions {
    position: sticky;
    bottom: 0;
    background: #fff;
    padding-top: 12px;
    padding-bottom: 4px;
    border-top: 1px solid #eee;
    z-index: 1;
  }
}
`

/**
 * モーダル用の CSS を描画する部品。モーダルの JSX 内に置く。
 * @returns スマホ幅向けの style 要素
 */
export function MobileModalStyle() {
  return <style>{MOBILE_MODAL_CSS}</style>
}

/**
 * スマホで管理画面のモーダルを操作しやすくするフック。
 * 1. 開いている間は背景のスクロールを止める（共通の useBodyScrollLock。iOS でも効くよう body を position: fixed で固定する）
 * 2. 入力欄にフォーカスしたとき・キーボードで見える範囲が変わったときに、欄が見える範囲の外にあるときだけ中央へ寄せる
 *    （ブラウザ自身の画面ずらしと二重に動かないよう、見えているときは何もしない・smooth は使わない）
 * @param active - モーダルが開いているか
 * @returns オーバーレイ（暗い背景）の要素に付ける ref
 */
export function useMobileModal(active: boolean): RefObject<HTMLDivElement | null> {
  /** オーバーレイ要素への参照 */
  const overlayRef = useRef<HTMLDivElement | null>(null)

  // 1. 背景のスクロール止め
  useBodyScrollLock(active)

  useEffect(() => {
    if (!active) return
    const overlay = overlayRef.current
    const viewport = window.visualViewport
    /**
     * フォーカス中の入力欄が見える範囲（キーボードを除く）の外にあるときだけ、中央へ寄せる。
     * 1. フォーカス中の要素がオーバーレイ内の入力欄でなければ何もしない
     * 2. 見える範囲の下端と入力欄の位置を比べ、はみ出しているときだけ scrollIntoView する
     * @returns なし
     */
    const revealFocused = () => {
      const el = document.activeElement
      if (!(el instanceof HTMLElement) || !overlay?.contains(el)) return
      if (!/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return
      /** 見える範囲の下端（キーボードを除く） */
      const visibleBottom = viewport ? viewport.offsetTop + viewport.height : window.innerHeight
      const rect = el.getBoundingClientRect()
      if (rect.top < 0 || rect.bottom > visibleBottom - 8) el.scrollIntoView({ block: 'center' })
    }
    /** フォーカス直後の確認を遅らせるタイマー ID（後始末で解除する） */
    let timer: number | undefined
    /**
     * 入力欄にフォーカスが入ったとき、キーボードがまだ出ていないので少し待ってから見える位置を確かめる。
     * 1. 前のタイマーがあれば取り消す 2. 350ms 後に revealFocused を呼ぶ
     * @returns なし
     */
    const onFocusIn = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(revealFocused, 350)
    }
    viewport?.addEventListener('resize', revealFocused)
    overlay?.addEventListener('focusin', onFocusIn)
    // 2. 後始末: タイマーとイベントを必ず外す
    return () => {
      window.clearTimeout(timer)
      viewport?.removeEventListener('resize', revealFocused)
      overlay?.removeEventListener('focusin', onFocusIn)
    }
  }, [active])

  return overlayRef
}
