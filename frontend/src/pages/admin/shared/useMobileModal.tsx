import { useEffect, useRef, type RefObject } from 'react'

/** スマホ幅とみなす最大の画面幅（px）。これ以下でだけ、モーダルの見た目をスマホ向けに切り替える */
export const MOBILE_MODAL_MAX_WIDTH = 640

/**
 * モーダル用の CSS（スマホ幅だけに当たる。PC の見た目は変えない）。
 * 対象要素に className を付けて使う。インラインスタイルを上書きするため !important を使っている。
 * - .admin-modal-overlay: 暗い背景。上寄せ・縦スクロール可・高さは「実際に見えている範囲」（キーボードを除く）
 * - .admin-modal-box: 白い枠。高さ上限をやめ、内容の高さに任せる（スクロールはオーバーレイが担当）
 * - .admin-modal-actions: 保存・キャンセルの行。スクロールしても画面下に貼り付く
 */
const MOBILE_MODAL_CSS = `
@media (max-width: ${MOBILE_MODAL_MAX_WIDTH}px) {
  /* 背景: 上寄せにして、背景自体を縦スクロールさせる。高さは visualViewport（キーボードを引いた見える高さ）に合わせる */
  .admin-modal-overlay {
    align-items: flex-start !important;
    padding: 12px !important;
    overflow-y: auto !important;
    -webkit-overflow-scrolling: touch;
    overscroll-behavior: contain;
    bottom: auto !important;
    height: 100vh;
    height: 100dvh;
    height: var(--vvh, 100dvh);
    top: var(--vvt, 0px) !important;
  }
  /* 枠: 高さ上限と内側スクロールをやめる（二重スクロールと中央寄せのずれを防ぐ） */
  .admin-modal-box {
    max-height: none !important;
    overflow-y: visible !important;
    padding: 20px !important;
  }
  /* ボタン行: 枠の下端に貼り付ける（枠の下余白 20px を打ち消して端まで広げる） */
  .admin-modal-actions {
    position: sticky;
    bottom: 0;
    background: #fff;
    margin: 16px -20px -20px !important;
    padding: 12px 20px 16px;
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
 * 1. 開いている間は背景（body）のスクロールを止め、閉じる・アンマウント時に元の値へ戻す
 * 2. visualViewport（キーボードを除いた見える範囲）の高さと位置を CSS 変数 --vvh / --vvt としてオーバーレイに設定する
 * 3. 入力欄にフォーカスしたとき・見える範囲が変わったとき（キーボード表示）に、その欄を画面中央へスクロールする
 * @param active - モーダルが開いているか
 * @returns オーバーレイ（暗い背景）の要素に付ける ref
 */
export function useMobileModal(active: boolean): RefObject<HTMLDivElement | null> {
  /** オーバーレイ要素への参照 */
  const overlayRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!active) return
    // 1. 背景のスクロールを止める（元の値を覚えておき、後始末で戻す）
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'

    const overlay = overlayRef.current
    const viewport = window.visualViewport
    /** 現在フォーカス中の入力欄を、見える範囲の中央へ寄せる */
    const revealFocused = () => {
      const el = document.activeElement
      if (el instanceof HTMLElement && overlay?.contains(el) && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) {
        el.scrollIntoView({ block: 'center', behavior: 'smooth' })
      }
    }
    /** 2. 見える範囲の高さ・位置をオーバーレイへ反映し、3. フォーカス中の欄を見える位置へ寄せる */
    const syncViewport = () => {
      if (viewport && overlay) {
        overlay.style.setProperty('--vvh', `${viewport.height}px`)
        overlay.style.setProperty('--vvt', `${viewport.offsetTop}px`)
      }
      revealFocused()
    }
    /** フォーカス直後はキーボードがまだ出ていないので、少し待ってから寄せる */
    let timer: number | undefined
    const onFocusIn = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(revealFocused, 300)
    }
    syncViewport()
    viewport?.addEventListener('resize', syncViewport)
    viewport?.addEventListener('scroll', syncViewport)
    overlay?.addEventListener('focusin', onFocusIn)

    // 後始末: スクロール制限・イベントを必ず元に戻す
    return () => {
      window.clearTimeout(timer)
      document.body.style.overflow = previousOverflow
      viewport?.removeEventListener('resize', syncViewport)
      viewport?.removeEventListener('scroll', syncViewport)
      overlay?.removeEventListener('focusin', onFocusIn)
    }
  }, [active])

  return overlayRef
}
