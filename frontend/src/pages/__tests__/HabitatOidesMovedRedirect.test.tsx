/**
 * 公式ドメイン（ei8htplants.com）上の /habitatoides・/habitatoides/workshop を専用ドメインへ転送する部品（App.tsx の MovedToBrandSiteRedirect）のテスト
 * - 転送先は https://habitatoides.com/ と https://habitatoides.com/workshop。クエリ・ハッシュを引き継ぐ
 * - /habitatoides/shop は転送しない（ショップは公式ドメインに残す）
 * window.location.replace はモックに差し替え、実際には遷移させない（外部への通信はしない）
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import App from '../../App'

/** window.location.replace の代わりに呼ばれたか・引数を記録するモック */
const replaceMock = vi.fn()
/** テスト前の window.location（afterEach で元に戻す） */
const originalLocation = window.location

/**
 * 指定の URL を開いた状態にし、replace だけモックに差し替えて App を描画する
 * @param url - 開く URL（パス・クエリ・ハッシュ）
 * @returns なし
 */
function openApp(url: string) {
  // 1. 先に履歴で URL を設定する（差し替えた location の値は、この時点のものが入る）
  window.history.replaceState({}, '', url)
  // 2. replace だけモックにして、遷移させない
  Object.defineProperty(window, 'location', { configurable: true, value: { ...originalLocation, pathname: originalLocation.pathname, search: originalLocation.search, hash: originalLocation.hash, replace: replaceMock } })
  render(<App />)
}

beforeEach(() => {
  replaceMock.mockClear()
  localStorage.setItem('site-lang', 'ja')
  window.matchMedia = ((query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
})

afterEach(() => {
  cleanup()
  Object.defineProperty(window, 'location', { configurable: true, value: originalLocation })
  window.history.replaceState({}, '', '/')
})

describe('公式ドメインの Habitat Oides ページの専用ドメインへの転送', () => {
  it.each([
    ['/habitatoides', 'https://habitatoides.com/'],
    ['/habitatoides?ref=mail', 'https://habitatoides.com/?ref=mail'],
    ['/habitatoides?ref=mail#concept', 'https://habitatoides.com/?ref=mail#concept'],
    ['/habitatoides/workshop', 'https://habitatoides.com/workshop'],
    ['/habitatoides/workshop?event=e1#top', 'https://habitatoides.com/workshop?event=e1#top'],
  ])('FE-GM-01 %s を開くと %s へ転送される（クエリ・ハッシュを保つ）', async (from, to) => {
    openApp(from)
    await vi.waitFor(() => expect(replaceMock).toHaveBeenCalledWith(to), { timeout: 5000 })
    expect(replaceMock).toHaveBeenCalledTimes(1)
  })

  it('FE-GM-02 /habitatoides/shop は転送されず、公式ドメインのショップが開く', async () => {
    openApp('/habitatoides/shop')
    expect(await screen.findByRole('banner', {}, { timeout: 5000 })).toBeInTheDocument()
    expect(replaceMock).not.toHaveBeenCalled()
  })
})

describe('公式ドメインの HUE ページの専用ドメインへの転送', () => {
  it.each([
    ['/hue', 'https://huebyei8htplants.com/'],
    ['/hue?ref=mail', 'https://huebyei8htplants.com/?ref=mail'],
    ['/hue?ref=mail#top', 'https://huebyei8htplants.com/?ref=mail#top'],
  ])('FE-GM-03 %s を開くと %s へ転送される（クエリ・ハッシュを保つ）', async (from, to) => {
    openApp(from)
    await vi.waitFor(() => expect(replaceMock).toHaveBeenCalledWith(to), { timeout: 5000 })
    expect(replaceMock).toHaveBeenCalledTimes(1)
  })

  it('FE-GM-04 /hue/shop は転送されず、公式ドメインのショップが開く', async () => {
    openApp('/hue/shop')
    expect(await screen.findByRole('banner', {}, { timeout: 5000 })).toBeInTheDocument()
    expect(replaceMock).not.toHaveBeenCalled()
  })
})
