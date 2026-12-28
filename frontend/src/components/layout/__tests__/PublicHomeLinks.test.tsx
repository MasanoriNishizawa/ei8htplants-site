/**
 * 公開サイトのヘッダー・フッターが指すトップのリンクのテスト（2026-12-06 追加）
 * ei8htplants.com の URL を入れ替えて、会社の公式ホームを / に、ei8ht plants のブランドページを /ei8htplants 配下にした。
 * - Layout: ブランド専用のヘッダーを使うのは /ei8htplants とその配下だけ（/・/official/…・/ei8htplantsx は通常のヘッダー）
 * - 通常のヘッダー（Header）のロゴは / を指し、ナビは 6 項目で「Home」は無い（2026-12 変更）
 * - ブランド用のヘッダー（Ei8htPlantsHeader）の「Home」「Our Story」「Plants」は /ei8htplants 配下、「Official Site」は /（スマホのメニューも同じ）
 * - フッター（Footer）の「Home」は /、ei8ht plants のブランドリンクは https://ei8htplants.com/ei8htplants
 * React Router・言語の部品はモックしない
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import Layout from '../Layout'
import Footer from '../Footer'
import Header from '../Header'
import { LangProvider } from '../../../lib/lang/lang'

/**
 * 公開サイトのレイアウトの中で、指定した URL を開く
 * @param path - 開く URL（ページの中身は URL を出すだけの部品にする）
 * @returns render の結果
 */
function renderLayoutAt(path: string) {
  return render(
    <LangProvider>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route element={<Layout />}>
            <Route path="*" element={<p>ページの中身</p>} />
          </Route>
        </Routes>
      </MemoryRouter>
    </LangProvider>,
  )
}

beforeEach(() => {
  localStorage.setItem('site-lang', 'ja')
})

describe('Layout のヘッダーの選び分け', () => {
  it.each([
    '/ei8htplants',
    '/ei8htplants/about',
    '/ei8htplants/plants',
    '/ei8htplants/zzz',
  ])('FE-FA-01 %s では ei8ht plants のブランド用ヘッダー（navigation「ei8ht plants」）を出す', async (path) => {
    renderLayoutAt(path)
    expect((await screen.findAllByRole('navigation', { name: 'ei8ht plants' })).length).toBeGreaterThan(0)
  })

  it.each([
    '/',
    '/official',
    '/official/events',
    '/official/cancel',
    '/ei8htplantsx',
    '/about',
    '/plants',
  ])('FE-FA-02 %s では通常のヘッダーで、ブランド用ヘッダーは出さない', async (path) => {
    renderLayoutAt(path)
    expect(await screen.findByText('ページの中身')).toBeInTheDocument()
    expect(screen.queryByRole('navigation', { name: 'ei8ht plants' })).toBeNull()
    expect(screen.getByRole('banner')).toBeInTheDocument()
  })
})

describe('ヘッダー・フッターのトップへのリンク', () => {
  it('FE-FA-03 通常のヘッダーのロゴは / を指し（/official ではない）、ナビは 6 項目で「Home」は無い', () => {
    render(
      <LangProvider>
        <MemoryRouter initialEntries={['/official/events']}>
          <Header />
        </MemoryRouter>
      </LangProvider>,
    )
    const hrefs = screen.getAllByRole('link', { hidden: true }).map((a) => a.getAttribute('href'))
    expect(hrefs).toContain('/')
    expect(hrefs).not.toContain('/official')
    // ホームへの入口はロゴ（画像の alt「ei8ht plants」）。ナビに「Home」は置かない
    expect(screen.getAllByRole('link', { name: 'ei8ht plants', hidden: true })[0]).toHaveAttribute('href', '/')
    expect(screen.queryByRole('link', { name: 'Home', hidden: true })).toBeNull()
    // PC 用ナビのリンクは Brands・Events・Shop・Stockists・Concept・Contact の 6 項目
    const nav = screen.getByRole('navigation', { name: 'サイト内のページ', hidden: true })
    expect(within(nav).getAllByRole('link', { hidden: true }).map((a) => a.textContent)).toEqual(['Brands', 'Events', 'Shop', 'Stockists', 'Concept', 'Contact'])
  })

  it('FE-FA-04 ブランド用ヘッダーの Home・Our Story・Plants は /ei8htplants 配下、Official Site は /（PC とスマホのメニューの両方）', async () => {
    renderLayoutAt('/ei8htplants')
    const navs = await screen.findAllByRole('navigation', { name: 'ei8ht plants' })
    expect(navs.length).toBeGreaterThanOrEqual(1)
    const links = Array.from(document.querySelectorAll<HTMLAnchorElement>('nav[aria-label="ei8ht plants"] a'))
    /** 文字 → href の一覧 */
    const byText = (text: string) => links.filter((a) => a.textContent?.trim().startsWith(text)).map((a) => a.getAttribute('href'))
    expect(byText('Home').length).toBeGreaterThan(0)
    byText('Home').forEach((h) => expect(h).toBe('/ei8htplants'))
    byText('Our Story').forEach((h) => expect(h).toBe('/ei8htplants/about'))
    byText('Plants').forEach((h) => expect(h).toBe('/ei8htplants/plants'))
    expect(byText('Official Site').length).toBeGreaterThan(0)
    byText('Official Site').forEach((h) => expect(h).toBe('/'))
    // ロゴもブランドホーム
    expect(document.querySelector('a[aria-label="ei8ht plants ブランドホーム"]')).toHaveAttribute('href', '/ei8htplants')
  })

  it('FE-FA-12 ブランド用ヘッダーは、自分のページ（Home・Our Story・Plants・Shop・Official Site）と他ブランドのサイト（別のまとまり・新しいタブ）を分けて表示する', async () => {
    renderLayoutAt('/ei8htplants')
    await screen.findAllByRole('navigation', { name: 'ei8ht plants' })
    // 自分のページのまとまりには、他ブランドのリンクを含めない
    const own = Array.from(document.querySelectorAll<HTMLAnchorElement>('nav[aria-label="ei8ht plants"] a'))
    expect(own.map((a) => a.textContent?.trim())).toEqual(expect.arrayContaining(['Home', 'Our Story', 'Plants', 'Shop', 'Official Site']))
    expect(own.some((a) => /Habitat Oides|HUE/.test(a.textContent ?? ''))).toBe(false)
    // 自分のページは同じタブで開く（別タブ指定なし）
    own.forEach((a) => expect(a.getAttribute('target')).toBeNull())
    // 他ブランドのまとまりには Habitat Oides と HUE だけがあり、新しいタブで開く
    const others = Array.from(document.querySelectorAll<HTMLAnchorElement>('nav[aria-label="Other brand sites"] a'))
    expect(others.map((a) => a.textContent?.trim())).toEqual(expect.arrayContaining(['Habitat Oides', 'HUE by ei8ht plants']))
    others.forEach((a) => {
      expect(a.getAttribute('target')).toBe('_blank')
      expect(a.getAttribute('href')).toMatch(/^https:\/\//)
    })
  })

  it('FE-FA-05 フッターの「Home」は /、ei8ht plants のブランドリンクは https://ei8htplants.com/ei8htplants', () => {
    render(
      <LangProvider>
        <MemoryRouter initialEntries={['/official/events']}>
          <Footer />
        </MemoryRouter>
      </LangProvider>,
    )
    expect(screen.getByRole('link', { name: 'Home' })).toHaveAttribute('href', '/')
    expect(screen.queryByRole('link', { name: 'Home' })).not.toHaveAttribute('href', '/official')
    const brandLink = screen.getAllByRole('link').find((a) => a.getAttribute('href') === 'https://ei8htplants.com/ei8htplants')
    expect(brandLink).toBeDefined()
    // 旧ブランド URL（トップ）は残っていない
    expect(within(document.body).queryAllByRole('link').some((a) => a.getAttribute('href') === 'https://ei8htplants.com/')).toBe(false)
  })
})
