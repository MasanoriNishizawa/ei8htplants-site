/**
 * ブランド別ショップ（/ei8htplants・/habitatoides・/hue の各 /shop 配下）での共通部品の出し分けのテスト
 * - Layout の ChatFab（右下のチャットボタン）: ショップ配下では出さない。パスの大文字小文字は区別しない
 * - Footer の特定商取引法リンク・送料表リンク: ショップ配下でだけ出す
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import Layout from '../Layout'
import Footer from '../Footer'
import { LangProvider } from '../../../lib/lang/lang'

beforeEach(() => {
  localStorage.setItem('site-lang', 'ja')
})

/**
 * 指定のパスで Layout を描画し、チャットボタン（/official/chat へのリンク）の数を返す
 * @param path - 開くパス
 * @returns チャットボタンの数
 */
function chatFabCount(path: string): number {
  const { container, unmount } = render(
    <LangProvider>
      <MemoryRouter initialEntries={[path]}>
        <Routes><Route element={<Layout />}><Route path="*" element={<div>本文</div>} /></Route></Routes>
      </MemoryRouter>
    </LangProvider>,
  )
  const n = container.querySelectorAll('a.chat-fab').length
  unmount()
  return n
}

/**
 * 指定のパスで Footer を描画し、特定商取引法のリンクが出ているかを返す
 * @param path - 開くパス
 * @returns 出ていれば true
 */
function hasLegalLink(path: string): boolean {
  const { unmount } = render(<LangProvider><MemoryRouter initialEntries={[path]}><Footer /></MemoryRouter></LangProvider>)
  const has = screen.queryByRole('link', { name: '特定商取引法' }) !== null
  unmount()
  return has
}

describe('ChatFab の非表示パス', () => {
  it.each([
    '/ei8htplants/shop', '/habitatoides/shop', '/hue/shop',
    '/habitatoides/shop/p-1', '/hue/shop/cart', '/ei8htplants/shop/cart', '/hue/shop/checkout', '/hue/shop/order/complete',
  ])('%s ではチャットボタンが出ない', (path) => {
    expect(chatFabCount(path)).toBe(0)
  })

  it.each(['/HUE/SHOP', '/Habitatoides/Shop/p-1', '/hue/Shop'])('大文字小文字が違う %s でも出ない', (path) => {
    expect(chatFabCount(path)).toBe(0)
  })

  it.each(['/habitatoides', '/hue', '/ei8htplants', '/hue/shopping', '/official/events'])('%s では出る（前方一致の取り違えもない）', (path) => {
    expect(chatFabCount(path)).toBe(1)
  })

  it('チャットページ（/official/chat）では出ない', () => {
    expect(chatFabCount('/official/chat')).toBe(0)
  })
})

describe('Footer の特定商取引法リンク', () => {
  it.each(['/habitatoides/shop', '/habitatoides/shop/p-1', '/hue/shop', '/hue/shop/cart', '/official/cart', '/hue/shop/checkout', '/ei8htplants/shop'])('%s では出る', (path) => {
    expect(hasLegalLink(path)).toBe(true)
  })

  it.each(['/habitatoides', '/hue', '/official/events'])('%s では出ない', (path) => {
    expect(hasLegalLink(path)).toBe(false)
  })
})

describe('Footer の送料表リンク', () => {
  /**
   * 指定のパスで Footer を描画し、「送料表」のリンク（href）を返す
   * @param path - 開くパス
   * @returns 出ていればリンクの href、出ていなければ null
   */
  function shippingLinkHref(path: string): string | null {
    const { unmount } = render(<LangProvider><MemoryRouter initialEntries={[path]}><Footer /></MemoryRouter></LangProvider>)
    const link = screen.queryByRole('link', { name: '送料表' })
    const href = link ? link.getAttribute('href') : null
    unmount()
    return href
  }

  it.each(['/habitatoides/shop', '/hue/shop/cart', '/official/cart', '/hue/shop/checkout', '/ei8htplants/shop'])('%s では /official/shipping へのリンクが出る', (path) => {
    expect(shippingLinkHref(path)).toBe('/official/shipping')
  })

  it.each(['/habitatoides', '/hue', '/official/events'])('%s では出ない', (path) => {
    expect(shippingLinkHref(path)).toBeNull()
  })

  it('英語では「Shipping Rates」になる', () => {
    localStorage.setItem('site-lang', 'en')
    render(<LangProvider><MemoryRouter initialEntries={['/hue/shop']}><Footer /></MemoryRouter></LangProvider>)
    expect(screen.getByRole('link', { name: 'Shipping Rates' })).toHaveAttribute('href', '/official/shipping')
  })
})
