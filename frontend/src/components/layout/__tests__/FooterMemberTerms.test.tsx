// @vitest-environment-options {"url": "https://ei8htplants.com/"}
/**
 * フッターの「会員規約」リンク（公開フラグ VITE_MEMBERS_ENABLED で出し分け）のテスト
 * - 未設定: リンクが出ない
 * - 'true': /official/member-terms へのリンクが出る
 * - /official/member-terms 自体は、フラグに関係なく開ける（App 全体を描画して確かめる）
 * フラグの切り替え方は membersFlag.test.tsx と同じ（vi.stubEnv → vi.resetModules → 動的 import）
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import type { ComponentType, ReactNode } from 'react'

/**
 * フラグを決めて、フッターなどを読み込み直す
 * @param enabled - VITE_MEMBERS_ENABLED に 'true' を入れるか（false なら空）
 * @returns 読み込み直した部品
 */
async function loadWithFlag(enabled: boolean) {
  vi.resetModules()
  vi.stubEnv('VITE_MEMBERS_ENABLED', enabled ? 'true' : '')
  const [{ default: App }, { default: Footer }, lang, router] = await Promise.all([
    import('../../../App'),
    import('../Footer'),
    import('../../../lib/lang/lang'),
    import('react-router-dom'),
  ])
  return { App, Footer, LangProvider: lang.LangProvider, MemoryRouter: router.MemoryRouter }
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('site-lang', 'ja')
  // 公式ホームの演出が使う window.matchMedia（jsdom には無い）
  window.matchMedia = ((query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
})

afterEach(() => {
  cleanup()
  window.history.replaceState({}, '', '/')
  vi.unstubAllEnvs()
  vi.resetModules()
})

/**
 * フッターだけを描画する
 * @param m - 読み込み直した部品
 * @returns なし
 */
function renderFooter(m: Awaited<ReturnType<typeof loadWithFlag>>) {
  const Lang = m.LangProvider as ComponentType<{ children: ReactNode }>
  render(<Lang><m.MemoryRouter initialEntries={['/official/shop']}><m.Footer /></m.MemoryRouter></Lang>)
}

describe('フッターの会員規約リンク', () => {
  it('FE-MB-LG-30 フラグが未設定なら「会員規約」のリンクが出ない（プライバシーポリシーは出る）', async () => {
    const m = await loadWithFlag(false)
    renderFooter(m)
    expect(screen.getByRole('link', { name: 'プライバシーポリシー' })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: '会員規約' })).toBeNull()
    expect(document.querySelector('a[href="/official/member-terms"]')).toBeNull()
  })

  it('FE-MB-LG-31 フラグが true なら「会員規約」のリンクが /official/member-terms を指して出る', async () => {
    const m = await loadWithFlag(true)
    renderFooter(m)
    expect(screen.getByRole('link', { name: '会員規約' })).toHaveAttribute('href', '/official/member-terms')
  })
})

describe('/official/member-terms のルート', () => {
  it.each([false, true])('FE-MB-LG-32 フラグが %s でも /official/member-terms は会員規約として開ける', async (enabled) => {
    const m = await loadWithFlag(enabled)
    window.history.replaceState({}, '', '/official/member-terms')
    render(<m.App />)
    expect(await screen.findByRole('heading', { level: 1, name: '会員規約' }, { timeout: 5000 })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'お探しのページは見つかりませんでした。' })).toBeNull()
    expect(window.location.pathname).toBe('/official/member-terms')
  })
})
