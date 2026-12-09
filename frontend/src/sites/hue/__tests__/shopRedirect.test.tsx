/**
 * ブランド専用ドメイン（habitatoides.com・huebyei8htplants.com）の /shop 系 URL の転送と、ナビの Shop リンクのテスト
 * - ショップは ei8htplants.com の /habitatoides/shop・/hue/shop に一本化したため、旧 URL は対応する URL へ転送する
 * - ナビの Shop リンクは ei8htplants.com 上のブランド別ショップを指す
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
  it('HUE: /shop は ei8htplants.com/hue/shop へ転送される', () => {
    renderAt(HueSite, '/shop')
    expect(replaceMock).toHaveBeenCalledWith('https://ei8htplants.com/hue/shop')
  })

  it('HUE: /shop/p-2?x=1#top はパス・クエリ・ハッシュを引き継いで転送される', () => {
    renderAt(HueSite, '/shop/p-2?x=1#top')
    expect(replaceMock).toHaveBeenCalledWith('https://ei8htplants.com/hue/shop/p-2?x=1#top')
  })

  it('Habitat Oides: /shop/checkout は ei8htplants.com/habitatoides/shop/checkout へ転送される', () => {
    renderAt(HabitatOidesSite, '/shop/checkout')
    expect(replaceMock).toHaveBeenCalledWith('https://ei8htplants.com/habitatoides/shop/checkout')
  })

  it('Habitat Oides: /shop/p-1?a=b は商品とクエリを引き継いで転送される', () => {
    renderAt(HabitatOidesSite, '/shop/p-1?a=b')
    expect(replaceMock).toHaveBeenCalledWith('https://ei8htplants.com/habitatoides/shop/p-1?a=b')
  })

  it('ショップ以外のパス（/）では転送しない', () => {
    renderAt(HueSite, '/')
    renderAt(HabitatOidesSite, '/')
    expect(replaceMock).not.toHaveBeenCalled()
  })
})

describe('ブランドサイトのナビの Shop リンク', () => {
  it('HUE の Shop は ei8htplants.com/hue/shop を指す', () => {
    expect(hueSite.sections.find((n) => n.label === 'Shop')?.href).toBe('https://ei8htplants.com/hue/shop')
  })

  it('Habitat Oides の Shop は ei8htplants.com/habitatoides/shop を指す', () => {
    expect(habitatOidesSite.sections.find((n) => n.label === 'Shop')?.href).toBe('https://ei8htplants.com/habitatoides/shop')
  })
})
