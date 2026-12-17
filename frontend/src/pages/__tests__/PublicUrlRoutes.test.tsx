/**
 * 公開サイトの URL の入れ替え（2026-12-06。ei8htplants.com）の App.tsx のルートのテスト
 * - / は会社の公式ホーム、/ei8htplants は ei8ht plants のブランドページ（ブランド用ヘッダー）
 * - 旧 URL は転送する（クエリ・ハッシュを保つ）: /official → /、/about → /ei8htplants/about、/plants → /ei8htplants/plants
 * - /official/…（予約メールのキャンセルのリンク /official/cancel?id=… を含む）は転送しない
 * - /ei8htplants 配下の存在しない URL は NotFound（戻り先は /ei8htplants）
 * App 全体（本物のルート定義）を BrowserRouter で描画し、window.location で転送の結果を確かめる。React Router はモックしない
 */
import { describe, it, expect, afterEach, beforeEach } from 'vitest'
import { render, screen, waitFor, cleanup } from '@testing-library/react'
import App from '../../App'

/**
 * 指定した URL を開いた状態で App を描画する
 * @param url - 開く URL（パス・クエリ・ハッシュ）
 * @returns なし
 */
function openApp(url: string) {
  window.history.replaceState({}, '', url)
  render(<App />)
}

beforeEach(() => {
  localStorage.setItem('site-lang', 'ja')
  // 公式ホームの動き（スクロールの演出）が window.matchMedia を使う。jsdom には無いので、常に「一致しない」を返すスタブを置く
  window.matchMedia = ((query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
})

afterEach(() => {
  cleanup()
  // ほかのテストに影響しないよう、URL をトップに戻す
  window.history.replaceState({}, '', '/')
})

describe('旧 URL の転送（クエリ・ハッシュを保つ）', () => {
  it.each([
    ['/official', '/', '', ''],
    ['/official?ref=mail', '/', '?ref=mail', ''],
    ['/official?ref=mail#brands', '/', '?ref=mail', '#brands'],
    ['/about', '/ei8htplants/about', '', ''],
    ['/about?x=1#top', '/ei8htplants/about', '?x=1', '#top'],
    ['/plants', '/ei8htplants/plants', '', ''],
    ['/plants?x=2&y=3#plant-02', '/ei8htplants/plants', '?x=2&y=3', '#plant-02'],
  ])('FE-FB-01 %s を開くと %s%s%s へ転送される', async (from, path, search, hash) => {
    openApp(from)
    await waitFor(() => expect(window.location.pathname).toBe(path), { timeout: 5000 })
    expect(window.location.search).toBe(search)
    expect(window.location.hash).toBe(hash)
  })

  it('FE-FB-02 転送は履歴を置き換える（戻るで旧 URL に戻らない）', async () => {
    window.history.replaceState({}, '', '/')
    window.history.pushState({}, '', '/about')
    const before = window.history.length
    render(<App />)
    await waitFor(() => expect(window.location.pathname).toBe('/ei8htplants/about'), { timeout: 5000 })
    expect(window.history.length).toBe(before)
  })
})

describe('転送しない URL', () => {
  it('FE-FB-03 /official/cancel?id=… は転送されず、メールの id が入力欄の初期値になる', async () => {
    openApp('/official/cancel?id=Tok_en-1')
    expect(await screen.findByLabelText('キャンセルID', {}, { timeout: 5000 })).toHaveValue('Tok_en-1')
    expect(window.location.pathname).toBe('/official/cancel')
    expect(window.location.search).toBe('?id=Tok_en-1')
  })

  it('FE-FB-04 /official/events は転送されない', async () => {
    openApp('/official/events')
    expect(await screen.findByRole('banner', {}, { timeout: 5000 })).toBeInTheDocument()
    expect(window.location.pathname).toBe('/official/events')
  })

  it('FE-FB-05 / は /official へ転送されない（転送のループが無い）', async () => {
    openApp('/')
    expect(await screen.findByRole('banner', {}, { timeout: 5000 })).toBeInTheDocument()
    expect(window.location.pathname).toBe('/')
  })
})

describe('/（公式ホーム）と /ei8htplants（ブランドページ）', () => {
  it('FE-FB-06 / は通常のヘッダーの公式ホーム（ei8ht plants のブランド用ヘッダーは出ない）', async () => {
    openApp('/')
    expect(await screen.findByRole('banner', {}, { timeout: 5000 })).toBeInTheDocument()
    expect(screen.queryByRole('navigation', { name: 'ei8ht plants' })).toBeNull()
  })

  it.each(['/ei8htplants', '/ei8htplants/about', '/ei8htplants/plants'])('FE-FB-07 %s は ei8ht plants のブランド用ヘッダーで開く', async (path) => {
    openApp(path)
    expect((await screen.findAllByRole('navigation', { name: 'ei8ht plants' }, { timeout: 5000 })).length).toBeGreaterThan(0)
    expect(window.location.pathname).toBe(path)
  })

  it('FE-FB-08 /ei8htplants/zzz は NotFound で、ブランド用ヘッダーの中に出て、戻り先は /ei8htplants', async () => {
    openApp('/ei8htplants/zzz')
    expect(await screen.findByRole('heading', { name: 'お探しのページは見つかりませんでした。' }, { timeout: 5000 })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'トップページへ' })).toHaveAttribute('href', '/ei8htplants')
    expect(screen.getAllByRole('navigation', { name: 'ei8ht plants' }).length).toBeGreaterThan(0)
    expect(window.location.pathname).toBe('/ei8htplants/zzz')
  })

  it('FE-FB-09 /zzz は NotFound で、戻り先は公式ホーム（/）', async () => {
    openApp('/zzz')
    expect(await screen.findByRole('heading', { name: 'お探しのページは見つかりませんでした。' }, { timeout: 5000 })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'トップページへ' })).toHaveAttribute('href', '/')
  })
})
