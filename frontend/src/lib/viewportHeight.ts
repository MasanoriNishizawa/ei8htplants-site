/**
 * dvh（アドレスバーを除いた高さ）に対応していないブラウザ（Safari 15.3 以前など）向けの高さのフォールバックを設定する。
 * 1. CSS.supports('height', '100dvh') が true のブラウザでは何もしない（既存の dvh の指定がそのまま効く）
 * 2. 非対応のブラウザでは、window.innerHeight を CSS 変数 --app-height（px）として <html> に設定する
 * 3. 画面サイズ・向きが変わるたびに更新する（resize / orientationchange）
 * CSS 側は `height: var(--app-height, 100vh)` を基本にし、dvh 対応ブラウザだけ @supports (height: 100dvh) の中で 100dvh にする
 * （変数が無い環境でも 100vh に戻る）。
 * アプリの起動時に 1 回だけ呼ぶ（main.tsx）。
 * @returns なし
 */
export function installAppHeightFallback(): void {
  if (typeof window === 'undefined' || typeof CSS === 'undefined' || typeof CSS.supports !== 'function') return
  if (CSS.supports('height', '100dvh')) return
  /**
   * 今の見える高さを --app-height へ反映する。
   * 1. window.innerHeight（アドレスバーを除いた今の高さ）を読む 2. <html> の --app-height に px で設定する
   * @returns なし
   */
  const update = () => document.documentElement.style.setProperty('--app-height', `${window.innerHeight}px`)
  update()
  window.addEventListener('resize', update)
  window.addEventListener('orientationchange', update)
}
