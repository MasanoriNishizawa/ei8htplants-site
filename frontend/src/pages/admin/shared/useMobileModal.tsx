import { useEffect, useRef, type RefObject } from 'react'
import { useBodyScrollLock } from '../../../hooks/useBodyScrollLock'
import { useModalFocusTrap } from '../../../hooks/useModalFocusTrap'

/** スマホ幅とみなす最大の画面幅（px）。これ以下でだけ、モーダルの見た目をスマホ向けに切り替える */
export const MOBILE_MODAL_MAX_WIDTH = 640

/**
 * モーダル用の CSS。対象要素に className を付けて使う。
 * 先頭の .admin-sheet-box は PC・スマホ共通（下から出る詳細シートの高さ上限）。
 * それ以外（.admin-modal-*）はスマホ幅だけに当たり、PC の見た目は変えない。インラインスタイルを上書きするため !important を使っている。
 * 高さは既定を vh（--app-height があればそれ）にし、dvh 対応ブラウザだけ @supports の中で dvh にする。
 * - .admin-sheet-box: 下から出る詳細シート。高さの上限は見える高さの 85%、はみ出す分は中でスクロールする
 * - .admin-modal-overlay: 暗い背景。画面全面（高さは 100vh、対応環境では 100dvh）。上寄せ・縦スクロール可。
 *   下に 45dvh の余白を付け、キーボードが出ても最後の欄までキーボードの上へスクロールできるようにする
 * - .admin-modal-box: 白い枠。高さ上限をやめ、内容の高さに任せる（スクロールはオーバーレイが担当）
 * - .admin-modal-actions: 保存・キャンセルの行。スクロールしても画面下に貼り付く
 */
const MOBILE_MODAL_CSS = `
/* 下から出る詳細シート（.admin-sheet-box。PC・スマホ共通）: 高さの上限は見える高さの 85%。既定は vh（dvh 非対応ブラウザでは --app-height）。はみ出す分は中でスクロールする */
.admin-sheet-box {
  max-height: calc(var(--app-height, 100vh) * 0.85);
  overflow-y: auto;
  overscroll-behavior: contain;
  -webkit-overflow-scrolling: touch;
}
@supports (height: 100dvh) {
  /* dvh 対応ブラウザ: アドレスバーを除いた高さを基準にする */
  .admin-sheet-box { max-height: 85dvh; }
}
@media (max-width: ${MOBILE_MODAL_MAX_WIDTH}px) {
  /* 背景: 全面に広げ、上寄せにして背景自体を縦スクロールさせる。下の大きな余白はキーボード分 */
  .admin-modal-overlay {
    align-items: flex-start !important;
    --modal-pad-bottom: 50vh;
    padding: 12px 12px var(--modal-pad-bottom) !important;
    overflow-y: auto !important;
    -webkit-overflow-scrolling: touch;
    overscroll-behavior: contain;
    height: var(--app-height, 100vh);
    box-sizing: border-box;
  }
  /* 枠: 高さ上限と内側スクロールをやめる（二重スクロールと中央寄せのずれを防ぐ） */
  .admin-modal-box {
    max-height: none !important;
    overflow-y: visible !important;
    box-sizing: border-box;
  }
  /* ボタン行: スクロール領域（オーバーレイ）の下端に貼り付ける。
     sticky の基準は「スクロール領域から padding を除いた範囲」なので、オーバーレイの下の余白（キーボード用）の分だけ
     bottom を負にして、余白を越えて画面の下端まで下げる（余白は枠の外側＝ボタン行より後ろの空き領域として残る） */
  .admin-modal-actions {
    position: sticky;
    bottom: calc(-1 * var(--modal-pad-bottom));
    background: #fff;
    padding-top: 12px;
    padding-bottom: 4px;
    border-top: 1px solid #eee;
    z-index: 1;
  }
}
@supports (height: 100dvh) {
  @media (max-width: ${MOBILE_MODAL_MAX_WIDTH}px) {
    /* dvh 対応ブラウザ: オーバーレイの高さと下の余白（キーボード分）を dvh にする */
    .admin-modal-overlay { height: 100dvh; --modal-pad-bottom: 45dvh; }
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
 * 2. キーボードのフォーカスをモーダルに閉じ込め、閉じたら元の要素へ戻す（useModalFocusTrap）
 * 3. 入力欄にフォーカスしたとき・キーボードで見える範囲が変わったときに、欄が見える範囲の外にあるときだけ中央へ寄せる
 *    （ブラウザ自身の画面ずらしと二重に動かないよう、見えているときは何もしない・smooth は使わない）
 * @param active - モーダルが開いているか
 * @param opener - 開く操作の発生元（onClick の currentTarget など。省略可。閉じたときのフォーカスの戻し先として優先される）
 * @returns オーバーレイ（暗い背景）の要素に付ける ref
 */
export function useMobileModal(active: boolean, opener?: HTMLElement | null): RefObject<HTMLDivElement | null> {
  /** オーバーレイ要素への参照 */
  const overlayRef = useRef<HTMLDivElement | null>(null)

  // 1. 背景のスクロール止め
  useBodyScrollLock(active)
  // 2. フォーカストラップ（開いたときダイアログへフォーカス・Tab の折り返し・閉じたら元へ戻す）
  useModalFocusTrap(active, overlayRef, opener)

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
