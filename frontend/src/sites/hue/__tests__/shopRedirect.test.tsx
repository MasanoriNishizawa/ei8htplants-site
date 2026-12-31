/**
 * ブランド専用ドメイン（habitatoides.com・huebyei8htplants.com）の /shop 系 URL の転送と、ナビの Shop リンクのテスト
 * - ショップは ei8htplants.com の公式ショップ（/official/…）に一本化したため、旧 URL は公式ショップの対応する URL へ転送する
 * - ナビの Shop リンクは公式ショップの絶対 URL（?brand= 付き）を指す
 * - 旧ショップの画面・計測を呼ぶ BrandSiteLayout は描画されない
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { LangProvider } from '../../../lib/lang/lang'
import HueSite, { hueSite } from '../site'
import HabitatOidesSite, { habitatOidesSite } from '../../habitat-oides/site'

/** window.location.replace の代わりに呼ばれたか・引数を記録するモック */
const replaceMock = vi.fn()
/** テスト前の window.location（afterEach で元に戻す） */
const originalLocation = window.location

beforeEach(() => {
  replaceMock.mockClear()
  localStorage.setItem('site-lang', 'ja')
  // 1. 実際には遷移させず、replace の引数だけ確かめられるようにする
  Object.defineProperty(window, 'location', { configurable: true, value: { ...originalLocation, replace: replaceMock } })
  // 2. BrandSiteLayout が使う matchMedia を用意する
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false, media: query, onchange: null, addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
  }))
})

afterEach(() => {
  Object.defineProperty(window, 'location', { configurable: true, value: originalLocation })
})

/**
 * 指定のサイトを、指定のパスで描画する
 * @param Site - HueSite または HabitatOidesSite
 * @param path - 開く URL（パス・クエリ・ハッシュ）
 */
function renderAt(Site: () => React.JSX.Element, path: string) {
  return render(<LangProvider><MemoryRouter initialEntries={[path]}><Site /></MemoryRouter></LangProvider>)
}

describe('ブランドドメインの /shop 転送', () => {
  it('HUE: /shop は公式ショップの HUE のチェック付き一覧へ転送される', () => {
    renderAt(HueSite, '/shop')
    expect(replaceMock).toHaveBeenCalledWith('https://ei8htplants.com/official/shop?brand=hue')
  })

  it('HUE: /shop/p-2?x=1#top は公式ショップの商品へ、クエリ・ハッシュを引き継いで転送される（brand は足さない）', () => {
    renderAt(HueSite, '/shop/p-2?x=1#top')
    expect(replaceMock).toHaveBeenCalledWith('https://ei8htplants.com/official/shop/p-2?x=1#top')
  })

  it('Habitat Oides: /shop/checkout は公式の購入手続きへ転送される', () => {
    renderAt(HabitatOidesSite, '/shop/checkout')
    expect(replaceMock).toHaveBeenCalledWith('https://ei8htplants.com/official/checkout')
  })

  it('Habitat Oides: /shop/p-1?a=b は公式の商品とクエリを引き継いで転送される', () => {
    renderAt(HabitatOidesSite, '/shop/p-1?a=b')
    expect(replaceMock).toHaveBeenCalledWith('https://ei8htplants.com/official/shop/p-1?a=b')
  })

  it('Habitat Oides: /shop は公式ショップの Habitat Oides のチェック付き一覧、/shop/cart は公式のカートへ転送される', () => {
    renderAt(HabitatOidesSite, '/shop')
    expect(replaceMock).toHaveBeenLastCalledWith('https://ei8htplants.com/official/shop?brand=habitat-oides')
    renderAt(HabitatOidesSite, '/shop/cart')
    expect(replaceMock).toHaveBeenLastCalledWith('https://ei8htplants.com/official/cart')
  })

  it('HUE: /shop/?brand=x&sort=newest は元の brand を捨て、固定の brand=hue のあとに残りを付ける', () => {
    renderAt(HueSite, '/shop/?brand=x&sort=newest')
    expect(replaceMock).toHaveBeenCalledWith('https://ei8htplants.com/official/shop?brand=hue&sort=newest')
  })

  it('注文完了（/shop/order/complete）も公式の注文完了へ転送される（別ドメインなので state は渡らず、個人情報なしの表示）', () => {
    renderAt(HabitatOidesSite, '/shop/order/complete')
    expect(replaceMock).toHaveBeenCalledWith('https://ei8htplants.com/official/order/complete')
  })

  it('転送のとき、ブランドサイトのヘッダー（旧画面・計測を持つレイアウト）は描画されない', () => {
    renderAt(HueSite, '/shop')
    expect(document.querySelector('header')).toBeNull()
  })

  it('ショップ以外のパス（/）では転送しない', () => {
    renderAt(HueSite, '/')
    renderAt(HabitatOidesSite, '/')
    expect(replaceMock).not.toHaveBeenCalled()
  })
})

describe('ブランドサイトのナビの Shop リンク', () => {
  it('HUE の Shop は公式ショップの HUE のチェック付き一覧（絶対 URL）を指す', () => {
    expect(hueSite.sections.find((n) => n.label === 'Shop')?.href).toBe('https://ei8htplants.com/official/shop?brand=hue')
  })

  it('Habitat Oides の Shop は公式ショップの Habitat Oides のチェック付き一覧（絶対 URL）を指す', () => {
    expect(habitatOidesSite.sections.find((n) => n.label === 'Shop')?.href).toBe('https://ei8htplants.com/official/shop?brand=habitat-oides')
  })
})
