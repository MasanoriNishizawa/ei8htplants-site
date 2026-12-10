import { useEffect } from 'react'

/** 今スクロールを止めている部品の数。0 から 1 になったときだけ止め、0 に戻ったときだけ元に戻す */
let lockCount = 0
/** 最初に止める直前の document.body.style.overflow の値。全部が解除されたときにこの値へ戻す */
let savedOverflow = ''
/** 最初に止める直前の body の position・top・left・right・width（解除時に戻す） */
let savedPosition = { position: '', top: '', left: '', right: '', width: '' }
/** 最初に止める直前のスクロール位置（px）。解除時にこの位置へ戻す */
let savedScrollY = 0
/** true のとき、次に全部が解除されるときにスクロール位置の復元をしない（パス遷移を伴う解除で、遷移前ページの位置を遷移後のページへ適用しないため）。解除時に false へ戻す */
let skipRestore = false

/**
 * 次の解除でスクロール位置の復元をしないよう印を付ける。
 * ブラウザの「戻る」などでパスが変わったときにメニューを閉じる場合、遷移前のページの Y 座標を新しいページへ適用しないために、閉じる直前に呼ぶ。
 * スクロールを止めている部品が無いときは何もしない（印が残って次回の通常の解除に影響するのを防ぐ）
 * @returns なし
 */
export function skipNextScrollRestore(): void {
  if (lockCount > 0) skipRestore = true
}

/**
 * 表示中のあいだ、ページ本体（body）のスクロールを止めるフック（モバイルメニュー・モーダル・写真の拡大表示など用）。
 * iOS Safari は body の overflow: hidden だけでは背景のスクロールを止められないため、
 * body を position: fixed にして今のスクロール位置のまま固定する方式を併用する。
 * 参照カウント式なので、メニューを開いたまま写真を拡大するなど複数の部品が同時に止めても、
 * 最後の 1 つが閉じるまでスクロールは止まったままになり、途中で勝手に解除されない
 * @param active - true のあいだスクロールを止める
 * @returns なし。効果の解除処理は React Effect が管理する
 */
export function useBodyScrollLock(active: boolean): void {
  useEffect(() => {
    if (!active) return
    // 1. 最初の 1 つだけが元の値とスクロール位置を覚え、overflow: hidden + position: fixed で止める
    if (lockCount === 0) {
      const style = document.body.style
      savedOverflow = style.overflow
      savedPosition = { position: style.position, top: style.top, left: style.left, right: style.right, width: style.width }
      // Safari の弾性スクロールで scrollY が負になることがあるので 0 以上に丸める（top に '--8px' のような無効値を入れない）
      savedScrollY = Math.max(0, window.scrollY)
      style.overflow = 'hidden'
      style.position = 'fixed'
      // 符号の反転は数値演算で行う（文字列の連結で '-' を付けない）
      style.top = `${-savedScrollY}px`
      style.left = '0'
      style.right = '0'
      style.width = '100%'
    }
    lockCount += 1
    // 2. 解除するときは数を減らし、0 になったら元の値へ戻してスクロール位置も復元する
    return () => {
      lockCount = Math.max(0, lockCount - 1)
      if (lockCount === 0) {
        const style = document.body.style
        style.overflow = savedOverflow
        style.position = savedPosition.position
        style.top = savedPosition.top
        style.left = savedPosition.left
        style.right = savedPosition.right
        style.width = savedPosition.width
        // パス遷移を伴う解除では復元しない（ScrollToTop が先頭へ戻す動きとぶつからないようにする）
        if (!skipRestore && savedScrollY !== 0) window.scrollTo(0, savedScrollY)
        skipRestore = false
      }
    }
  }, [active])
}
