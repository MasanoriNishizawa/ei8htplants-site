/**
 * HUE のトップ（Hue.tsx）と読みものページ（HueEditorialPage.tsx）の、動き（motion）と表示のテスト
 *
 * 確かめること:
 * 1. 管理画面のプレビューの編集モード・OS の「動きを減らす」設定・IntersectionObserver の無い環境では、ルートに hue-calm-still が付き、全文が出る
 * 2. 普通のときは hue-calm-still が付かない
 * 3. 最初の画面（hue-intro）・ページ全体・読みものページに svg（絵・線画・アイコン）が 1 つも無い
 * 4. 写真の棚は 6 区画で、写真が未登録の区画は絵を出さず色面（data-empty）だけになる
 * 5. 場面・読みものの写真の alt は空、棚と見出しの写真には説明の alt を付ける
 * 6. 編集モードの枠（本体）は、管理画面の枠の一覧（PAGE_IMAGE_BRANDS.hue）と同じキーだけ出る
 * 7. 英語表示では日本語の文字が出ず、葉の色を主役にした書き方が無い
 * 8. 横に流す条件（HUE_SCENES_FLOW_QUERY）を満たすときだけ、場面を横に流す版（hue-scenes--flow）を使う
 * 9. hueMotion.css: hover・focus-visible の位置を動かす指定は .hue-calm:not(.hue-calm-still) の中だけ。
 *    横並び・貼り付けは .hue-scenes--flow の指定だけ。写真の棚の写真は直角。アイコン・線画の指定が無い
 *
 * api はモックにして本番には接続しない。matchMedia・IntersectionObserver はテストごとに差し替える。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, render, cleanup } from '@testing-library/react'
import { hasReducedMotionListener, prefersReducedMotion } from 'motion-dom'
import { MemoryRouter } from 'react-router-dom'
import type { ReactElement } from 'react'
import { api } from '../../../../lib/api/api'
import { PageImageEditContext, type PageImageEditValue } from '../../../../lib/pageImages/pageImageEdit'
import { PAGE_IMAGE_BRANDS } from '../../../../lib/pageImages/pageImageSlots'
import { LangCtx } from '../../../../lib/lang/langContext'
import Hue from '../Hue'
import HueEditorialPage from '../HueEditorialPage'
import { HUE_SCENES_FLOW_QUERY } from '../hueMotionState'

// 写真の取得（api.siteAssets）だけをモックにする
vi.mock('../../../../lib/api/api', async (importActual) => {
  const actual = await importActual<typeof import('../../../../lib/api/api')>()
  return { ...actual, api: { siteAssets: { get: vi.fn(), list: vi.fn(), save: vi.fn() } } }
})

/** テスト前の window.IntersectionObserver（あとで戻す） */
const originalObserver = (window as { IntersectionObserver?: typeof IntersectionObserver }).IntersectionObserver
/** テスト前の window.matchMedia（あとで戻す） */
const originalMatchMedia = window.matchMedia

/**
 * IntersectionObserver を、何も通知しない偽物にする（motion が要素を見張れるようにするだけ）。
 * @returns なし
 */
function installObserver() {
  class FakeIntersectionObserver {
    /** 要素を見張りに加える（何もしない） @returns なし */
    observe() {}
    /** 見張りをやめる（何もしない） @returns なし */
    unobserve() {}
    /** すべての見張りをやめる（何もしない） @returns なし */
    disconnect() {}
    /** 未通知の記録を返す（いつも空） @returns 空の配列 */
    takeRecords() { return [] }
  }
  Object.defineProperty(window, 'IntersectionObserver', { configurable: true, writable: true, value: FakeIntersectionObserver })
}

/**
 * IntersectionObserver を消す（無い環境のまね）。
 * @returns なし
 */
function removeObserver() {
  Reflect.deleteProperty(window, 'IntersectionObserver')
}

/**
 * matchMedia を偽物にする。「動きを減らす」と「場面を横に流す条件」の問い合わせにだけ状態に合わせて答える（ほかは false）。
 * @param next - 「動きを減らす」設定か・横に流す条件を満たすか（省略した項目は false）
 * @returns なし
 */
function installMatchMedia(next: { reduced?: boolean; flow?: boolean } = {}) {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: query.includes('prefers-reduced-motion') ? Boolean(next.reduced) : query === HUE_SCENES_FLOW_QUERY ? Boolean(next.flow) : false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  })
}

/** 編集モードの値（草稿なし・何も選んでいない） */
const EDIT_VALUE: PageImageEditValue = { editMode: true, draftUrls: {}, selectedKey: null, onSelectSlot: () => {} }

/**
 * 画面を描画し、写真の取得を反映させる。
 * @param ui - 描画する画面
 * @param options.edit - true なら編集モードで包む
 * @param options.lang - 表示言語（省略すると日本語）
 * @returns 描画の結果
 */
async function renderPage(ui: ReactElement, options: { edit?: boolean; lang?: 'ja' | 'en' } = {}) {
  const wrapped = (
    <LangCtx.Provider value={{ lang: options.lang ?? 'ja', toggle: () => {} }}>
      <MemoryRouter>
        {options.edit ? <PageImageEditContext.Provider value={EDIT_VALUE}>{ui}</PageImageEditContext.Provider> : ui}
      </MemoryRouter>
    </LangCtx.Provider>
  )
  const result = render(wrapped)
  // 写真の取得（Promise）を反映させる
  await act(async () => { await Promise.resolve() })
  await act(async () => { await Promise.resolve() })
  return result
}

/**
 * ルート要素（.hue-calm）を返す。
 * @param container - 描画した要素
 * @returns ルート要素
 */
function rootOf(container: HTMLElement) {
  const root = container.querySelector<HTMLElement>('.hue-calm')
  if (!root) throw new Error('.hue-calm が見つからない')
  return root
}

describe('HUE のページの動きと表示', () => {
  beforeEach(() => {
    // hue-color-01・02 だけ写真があり、ほかは未登録（空文字）
    vi.mocked(api.siteAssets.get).mockReset()
    vi.mocked(api.siteAssets.get).mockImplementation(async (key: string) => ({ key, url: ['hue-color-01', 'hue-color-02'].includes(key) ? `/${key}.jpg` : '' }))
    installObserver()
    installMatchMedia()
  })

  afterEach(() => {
    cleanup()
    // 差し替えた IntersectionObserver・matchMedia を戻す
    if (originalObserver) Object.defineProperty(window, 'IntersectionObserver', { configurable: true, writable: true, value: originalObserver })
    else removeObserver()
    Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: originalMatchMedia })
    vi.restoreAllMocks()
  })

  it('普通のときは、動きを止める印（hue-calm-still）を付けない', async () => {
    const top = await renderPage(<Hue />)
    expect(rootOf(top.container)).not.toHaveClass('hue-calm-still')
    top.unmount()
    const about = await renderPage(<HueEditorialPage page="about" />)
    expect(rootOf(about.container)).not.toHaveClass('hue-calm-still')
  })

  it('編集モードでは、最初の描画から hue-calm-still が付き、全文が出る（トップ・読みもの）', async () => {
    const top = await renderPage(<Hue />, { edit: true })
    expect(rootOf(top.container)).toHaveClass('hue-calm-still')
    expect(top.container.textContent).toContain('植物と、')
    expect(top.container.textContent).toContain('暮らしの景色になる。')
    top.unmount()
    const about = await renderPage(<HueEditorialPage page="about" />, { edit: true })
    expect(rootOf(about.container)).toHaveClass('hue-calm-still')
  })

  it('「動きを減らす」設定のときは、hue-calm-still が付き、場面を横に流さず縦に並べる', async () => {
    // motion は「動きを減らす」設定を最初に読んだ値で覚えて使い回すので、覚えている値を直接「設定あり」にする（終わったら戻す）
    hasReducedMotionListener.current = true
    prefersReducedMotion.current = true
    installMatchMedia({ reduced: true, flow: true })
    try {
      await runReduced()
    } finally {
      prefersReducedMotion.current = false
    }
  })

  /**
   * 「動きを減らす」設定の状態でトップを描画し、動きが止まって縦に並ぶことを確かめる。
   * @returns なし
   */
  async function runReduced() {
    const { container } = await renderPage(<Hue />)
    expect(rootOf(container)).toHaveClass('hue-calm-still')
    expect(container.querySelector('.hue-scenes--flow')).toBeNull()
    expect(container.querySelectorAll('.hue-scene')).toHaveLength(3)
  }

  it('IntersectionObserver の無い環境でも、hue-calm-still が付き、全文が出る', async () => {
    removeObserver()
    const top = await renderPage(<Hue />)
    expect(rootOf(top.container)).toHaveClass('hue-calm-still')
    expect(top.container.textContent).toContain('植物と、')
    expect(top.container.textContent).toContain('暮らしに植物を添える、一鉢。')
    top.unmount()
    const choose = await renderPage(<HueEditorialPage page="choose" />)
    expect(rootOf(choose.container)).toHaveClass('hue-calm-still')
    expect((choose.container.textContent ?? '').length).toBeGreaterThan(200)
  })

  it('写真の棚は 6 区画で、写真が未登録の区画は絵を出さず色面（data-empty）だけになる', async () => {
    installMatchMedia({ reduced: true })
    const { container } = await renderPage(<Hue />)
    expect(container.querySelectorAll('.hue-photo-grid .hue-photo-shape')).toHaveLength(6)
    expect(container.querySelectorAll('.hue-photo-grid img')).toHaveLength(2)
    // 写真の無い 4 区画は data-empty の印だけで、中に svg・img を置かない
    const empty = container.querySelectorAll('.hue-photo-grid [data-empty="true"]')
    expect(empty).toHaveLength(4)
    empty.forEach((frame) => {
      expect(frame.querySelector('svg')).toBeNull()
      expect(frame.querySelector('img')).toBeNull()
    })
  })

  it('写真が 1 枚も未登録でも、最初の画面は絵を出さず色面（data-empty）だけになる', async () => {
    vi.mocked(api.siteAssets.get).mockImplementation(async (key: string) => ({ key, url: '' }))
    installMatchMedia({ reduced: true })
    const { container } = await renderPage(<Hue />)
    const photo = container.querySelector('.hue-intro .hue-intro-photo')
    expect(photo).toHaveAttribute('data-empty', 'true')
    expect(photo?.querySelector('img')).toBeNull()
    expect(photo?.querySelector('svg')).toBeNull()
    expect(container.querySelectorAll('img[src^="/hue-color"]')).toHaveLength(0)
  })

  it('SVG の絵・線画・アイコンが無い: トップは最初の画面にもページ全体にも svg が無く、読みものページも無い', async () => {
    installMatchMedia({ reduced: true })
    const top = await renderPage(<Hue />)
    expect(top.container.querySelectorAll('.hue-intro svg')).toHaveLength(0)
    expect(top.container.querySelectorAll('svg')).toHaveLength(0)
    top.unmount()
    for (const page of ['about', 'choose', 'living'] as const) {
      const view = await renderPage(<HueEditorialPage page={page} />)
      expect(view.container.querySelectorAll('svg')).toHaveLength(0)
      view.unmount()
    }
  })

  it('場面と読みものの写真の alt は空にして、棚と見出しの写真には説明を残す', async () => {
    installMatchMedia({ reduced: true })
    // 6 枚すべてに写真がある状態にする
    vi.mocked(api.siteAssets.get).mockImplementation(async (key: string) => ({ key, url: `/${key}.jpg` }))
    const top = await renderPage(<Hue />)
    // 1. 場面の写真 3 枚・案内カードの写真 3 枚は alt=""
    const sceneImages = Array.from(top.container.querySelectorAll('.hue-scene-frame img'))
    expect(sceneImages).toHaveLength(3)
    sceneImages.forEach((img) => expect(img).toHaveAttribute('alt', ''))
    const guideImages = Array.from(top.container.querySelectorAll('.hue-guide-image img'))
    expect(guideImages).toHaveLength(3)
    guideImages.forEach((img) => expect(img).toHaveAttribute('alt', ''))
    // 2. 棚の写真には説明の alt を付ける
    const shelfImages = Array.from(top.container.querySelectorAll('.hue-photo-grid img'))
    expect(shelfImages).toHaveLength(6)
    shelfImages.forEach((img) => expect(img.getAttribute('alt')).toMatch(/HUE by ei8ht plants の一鉢 \d/))
    // 3. 最初の画面の写真にも説明の alt がある
    expect(top.container.querySelector('.hue-intro-photo img')).toHaveAttribute('alt', 'HUE by ei8ht plants の一鉢')
    top.unmount()
    // 4. 読みものの話の写真は alt=""、見出しの写真は説明の alt
    const about = await renderPage(<HueEditorialPage page="about" />)
    const noteImages = Array.from(about.container.querySelectorAll('.hue-page-note-frame img'))
    expect(noteImages).toHaveLength(3)
    noteImages.forEach((img) => expect(img).toHaveAttribute('alt', ''))
    expect(about.container.querySelector('.hue-page-frame img')).toHaveAttribute('alt', 'HUE by ei8ht plants の一鉢')
  })

  it.each([
    ['home', <Hue key="home" />],
    ['about', <HueEditorialPage key="about" page="about" />],
    ['choose', <HueEditorialPage key="choose" page="choose" />],
    ['living', <HueEditorialPage key="living" page="living" />],
  ] as const)('編集モードの枠（本体）は、管理画面の枠の一覧と同じキーだけ出る（%s）', async (pageId, ui) => {
    const { container } = await renderPage(ui, { edit: true })
    const shown = Array.from(container.querySelectorAll('[data-testid^="editable-slot-"]'))
      .map((element) => element.getAttribute('data-testid')!.replace('editable-slot-', ''))
      .sort()
    const listed = PAGE_IMAGE_BRANDS.hue.pages.find((p) => p.id === pageId)!.slots.map((slot) => slot.key).sort()
    expect(shown).toEqual(listed)
  })

  it.each(['home', 'about', 'choose', 'living'] as const)('英語表示では日本語の文字が出ず、葉の色を主役にした書き方が無い（%s）', async (pageId) => {
    installMatchMedia({ reduced: true })
    const ui = pageId === 'home' ? <Hue /> : <HueEditorialPage page={pageId} />
    const en = await renderPage(ui, { lang: 'en' })
    const enText = en.container.textContent ?? ''
    expect(enText).not.toMatch(/[぀-ヿ一-龯]/)
    expect(enText).not.toMatch(/leaf colou?r|ornament/i)
    en.unmount()
    const ja = await renderPage(ui)
    const jaText = ja.container.textContent ?? ''
    expect(jaText).not.toMatch(/葉の色|オーナメント|色彩とフォルム/)
    expect(jaText).toMatch(/陶器の鉢/)
  })

  it('横に流す条件を満たすときだけ、場面を横に流す版（hue-scenes--flow）を使い、3 場面と進み具合の表示が出る', async () => {
    installMatchMedia({ flow: true })
    const flowing = await renderPage(<Hue />)
    const section = flowing.container.querySelector('.hue-scenes--flow')
    expect(section).not.toBeNull()
    expect(section?.querySelectorAll('.hue-scene')).toHaveLength(3)
    expect(section?.querySelector('.hue-scenes-counter')?.textContent).toBe('01 / 03')
    flowing.unmount()
    // 条件を満たさないとき・matchMedia が無いときは縦に並べる
    installMatchMedia({ flow: false })
    const stacked = await renderPage(<Hue />)
    expect(stacked.container.querySelector('.hue-scenes--flow')).toBeNull()
    expect(stacked.container.querySelectorAll('.hue-scene')).toHaveLength(3)
  })
})

describe('hueMotion.css（HUE の見た目と動きの CSS）', () => {
  /** コメントを取り除いた CSS（Vitest は CSS を読み込まないので、ファイルを直接読む） */
  const css = readFileSync(resolve(__dirname, '../hueMotion.css'), 'utf-8').replace(/\/\*[\s\S]*?\*\//g, '')

  /**
   * `@media (prefers-reduced-motion: no-preference) { ... }` のかたまりの中身と、それ以外に分ける（括弧の対応を数える）。
   * @returns かたまりの中身（つないだもの）と、かたまりの外
   */
  function splitNoPreference(): { inside: string; outside: string } {
    const marker = '@media (prefers-reduced-motion: no-preference)'
    let outside = css
    let inside = ''
    for (let start = outside.indexOf(marker); start !== -1; start = outside.indexOf(marker)) {
      const open = outside.indexOf('{', start)
      let depth = 0
      let end = open
      for (; end < outside.length; end += 1) {
        if (outside[end] === '{') depth += 1
        if (outside[end] === '}') { depth -= 1; if (depth === 0) break }
      }
      inside += outside.slice(open + 1, end)
      outside = outside.slice(0, start) + outside.slice(end + 1)
    }
    return { inside, outside }
  }

  it('位置が動く hover・focus-visible は、動きを許可していて止めていない（:not(.hue-calm-still)）ときだけに当たる', () => {
    const { inside, outside } = splitNoPreference()
    // 1. かたまりの外の hover・focus-visible の指定に、位置を動かす値（translate・transform）が無い
    const outsideRules = [...outside.matchAll(/([^{}]*:(?:hover|focus-visible)[^{}]*)\{([^}]*)\}/g)]
    outsideRules.forEach((rule) => expect(rule[2]).not.toMatch(/translate|transform/))
    // 2. かたまりの中の hover・focus-visible の指定は、すべて .hue-calm:not(.hue-calm-still) から始まる
    const insideRules = [...inside.matchAll(/([^{}]*:(?:hover|focus-visible)[^{}]*)\{/g)]
    expect(insideRules.length).toBeGreaterThan(0)
    insideRules.forEach((rule) => rule[1].split(',').forEach((sel) => expect(sel.trim().startsWith('.hue-calm:not(.hue-calm-still)')).toBe(true)))
  })

  it('場面の貼り付け（sticky）と横並び（flex）は、.hue-scenes--flow の指定だけにある', () => {
    const rules = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)]
    const flowRules = rules.filter((rule) => /position:\s*sticky/.test(rule[2]) || (/hue-scenes-track/.test(rule[1]) && /display:\s*flex/.test(rule[2])))
    // 貼り付け（sticky）と横並び（flex）の 2 つ以上が見つかる（空振りで通らないように）
    expect(flowRules.length).toBeGreaterThanOrEqual(2)
    flowRules.forEach((rule) => expect(rule[1].trim().startsWith('.hue-scenes--flow')).toBe(true))
  })

  it('写真の棚の写真は直角（border-radius: 0）で、鉢のようなゆがんだ丸みの指定が無い', () => {
    expect(css).toMatch(/border-radius:\s*0\s*[;}]/)
    expect(css).not.toMatch(/border-radius:[^;}]*\d+%\s*\/\s*\d+%/)
  })

  it('アイコン・線画の指定（hue-craft-icon・hue-potmark・hue-potart）が残っていない', () => {
    expect(css).not.toContain('hue-craft-icon')
    expect(css).not.toContain('hue-potmark')
    expect(css).not.toContain('hue-potart')
  })
})
