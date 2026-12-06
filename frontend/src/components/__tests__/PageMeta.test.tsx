/**
 * components/PageMeta.tsx（head の title・meta・link を設定するコンポーネント）のテスト
 * 既存の meta/link を更新して二重にならないこと、画面を離れたら元の値に戻る・作った要素が消えることを確かめる
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { render } from '@testing-library/react'
import PageMeta from '../PageMeta'
import { LangProvider } from '../../lib/lang/lang'

/**
 * head に、サーバーが最初の HTML に出すのと同じ既存のタグを用意する
 * @returns なし
 */
function seedHead() {
  document.head.innerHTML = `
    <meta name="description" content="初期の説明">
    <link rel="canonical" href="https://ei8htplants.com/">
    <meta property="og:locale" content="ja_JP">
    <meta property="og:title" content="初期タイトル">`
  document.title = '初期タイトル'
}

/**
 * head の中で指定のセレクタに合う要素の数を返す
 * @param sel - CSS セレクタ
 * @returns 要素数
 */
const count = (sel: string) => document.head.querySelectorAll(sel).length

/**
 * PageMeta を描画する
 * @param props - PageMeta に渡す値
 * @returns render の結果
 */
function renderMeta(props: Parameters<typeof PageMeta>[0] = {}) {
  return render(<LangProvider><PageMeta {...props} /></LangProvider>)
}

describe('PageMeta', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('site-lang', 'ja')
    seedHead()
  })

  it('既存の og:locale を更新し、同じ meta を二重に作らない', () => {
    localStorage.setItem('site-lang', 'en')
    renderMeta({ title: 'テスト' })
    expect(count('meta[property="og:locale"]')).toBe(1)
    expect(document.head.querySelector('meta[property="og:locale"]')!.getAttribute('content')).toBe('en_US')
  })

  it('既存の description・canonical・og:title も 1 つのまま値だけ更新される', () => {
    renderMeta({ title: 'テスト', description: '新しい説明' })
    expect(count('meta[name="description"]')).toBe(1)
    expect(document.head.querySelector('meta[name="description"]')!.getAttribute('content')).toBe('新しい説明')
    expect(count('link[rel="canonical"]')).toBe(1)
    expect(document.head.querySelector('link[rel="canonical"]')!.getAttribute('href')).toContain('https://')
    expect(count('meta[property="og:title"]')).toBe(1)
    expect(document.head.querySelector('meta[property="og:title"]')!.getAttribute('content')).toContain('テスト')
    expect(document.title).toContain('テスト')
  })

  it('head に無かったタグ（og:image・twitter:card など）は新しく作られる', () => {
    renderMeta()
    expect(count('meta[property="og:image"][data-page-meta]')).toBe(1)
    expect(document.head.querySelector('meta[name="twitter:card"]')!.getAttribute('content')).toBe('summary_large_image')
  })

  it('再描画（値の変更）でもタグが増えない', () => {
    const { rerender } = renderMeta({ title: 'A' })
    rerender(<LangProvider><PageMeta title="B" /></LangProvider>)
    expect(count('meta[property="og:title"]')).toBe(1)
    expect(count('meta[property="og:image"]')).toBe(1)
    expect(document.head.querySelector('meta[property="og:title"]')!.getAttribute('content')).toContain('B')
  })

  it('画面を離れると、既存のタグは元の値に戻り、作ったタグは消え、タイトルも戻る', () => {
    const { unmount } = renderMeta({ title: 'テスト', description: '新しい説明' })
    unmount()
    expect(document.head.querySelector('meta[property="og:locale"]')!.getAttribute('content')).toBe('ja_JP')
    expect(document.head.querySelector('meta[name="description"]')!.getAttribute('content')).toBe('初期の説明')
    expect(document.head.querySelector('link[rel="canonical"]')!.getAttribute('href')).toBe('https://ei8htplants.com/')
    expect(document.head.querySelector('meta[property="og:title"]')!.getAttribute('content')).toBe('初期タイトル')
    expect(count('meta[property="og:image"]')).toBe(0)
    expect(count('[data-page-meta]')).toBe(0)
    expect(document.title).toBe('初期タイトル')
  })

  it('ogType を渡すと og:type に入る', () => {
    renderMeta({ ogType: 'article' })
    expect(document.head.querySelector('meta[property="og:type"]')!.getAttribute('content')).toBe('article')
  })
})
