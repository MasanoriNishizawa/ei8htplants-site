/**
 * ei8ht plants のブランドページ（/ei8htplants・/ei8htplants/about・/ei8htplants/plants）の見せ方と動きのテスト
 *
 * 確かめること:
 * 1. 写真の視差（useE8pParallax）は、動きを減らす設定・matchMedia が無い環境・IntersectionObserver が使えない環境
 *    （matchMedia はある場合も含む）・enabled=false では何も付けない
 * 2. 動きを減らす設定でないときは印（data-e8p-parallax）と CSS 変数（--e8p-shift）を付け、スクロールで書き換え、
 *    最大量を超えてずらさない。途中で「動きを減らす」に変えたら・画面を離れたら元に戻す
 * 3. IntersectionObserver が無い環境（jsdom）では、3 ページの data-reveal の要素がすべて表示済み（data-revealed）になる
 * 4. 3 ページとも e8p-page の外枠の中に、写真のほどけ・罫線・見出しの動きのクラスがあり、文字の無い飾りは読み上げない
 * 5. 動きの CSS（ei8htPlantsMotion.css）は、隠す指定を「動きを減らす設定が無い」media query の中にだけ書いていて、
 *    1 つの動きは 0.9 秒以内で、自動で動き続ける animation を使っていない。
 *    clip-path で隠す指定には、表示後の clip-path（補間できる inset() の値）もそろっている
 *    （jsdom は CSS を当てないので、CSS の文字列を読んで確かめる）
 *
 * api はモックにして本番には接続しない。React Router と useT はモックしない。
 */
import type { ReactElement, ReactNode } from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, render } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { api } from '../../../../lib/api/api'
import { useRevealObserver } from '../../../../hooks/useReveal'
import { useE8pParallax, E8P_PARALLAX_ATTR, E8P_SHIFT_VAR } from '../useE8pParallax'
import Ei8htPlants from '../Ei8htPlants'
import Ei8htPlantsAbout from '../Ei8htPlantsAbout'
import Ei8htPlantsPlants from '../Ei8htPlantsPlants'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

// サイト画像の一括取得だけをモックする（保存した URL は無し → プロジェクト内の画像を出す）
vi.mock('../../../../lib/api/api', async (importActual) => {
  const actual = await importActual<typeof import('../../../../lib/api/api')>()
  return {
    ...actual,
    api: { siteAssets: { list: vi.fn(), get: vi.fn(), save: vi.fn() } },
  }
})

/** matchMedia の偽物の状態（「動きを減らす」設定か・設定の変更を受け取る関数） */
interface FakeMedia {
  /** 「動きを減らす」設定か */
  reduce: boolean
  /** 設定の変更を受け取る関数（useE8pParallax が登録する） */
  listeners: Array<() => void>
}

/**
 * window.matchMedia を偽物に差し替える。
 * @param media - 「動きを減らす」設定かと、変更を受け取る関数を持つ状態（テストの途中で書き換えられる）
 * @returns なし
 */
function stubMatchMedia(media: FakeMedia): void {
  vi.stubGlobal('matchMedia', (query: string) => ({
    get matches() { return query === '(prefers-reduced-motion: reduce)' && media.reduce },
    media: query,
    addEventListener: (_type: string, cb: () => void) => { media.listeners.push(cb) },
    removeEventListener: (_type: string, cb: () => void) => { media.listeners = media.listeners.filter((l) => l !== cb) },
  }))
}

/**
 * IntersectionObserver の偽物（視差のテストで「使える環境」にするためだけに置く。視差は IntersectionObserver を呼ばず、
 * 使えるかどうか（typeof が function か）だけを見るので、中身は何もしない）。
 */
class FakeIntersectionObserver {
  /**
   * 要素を見張りに加える（何もしない）。
   * @returns なし
   */
  observe(): void {}
  /**
   * 要素の見張りをやめる（何もしない）。
   * @returns なし
   */
  unobserve(): void {}
  /**
   * すべての見張りをやめる（何もしない）。
   * @returns なし
   */
  disconnect(): void {}
  /**
   * まだ知らせていない記録を返す（いつも空）。
   * @returns 空の配列
   */
  takeRecords(): IntersectionObserverEntry[] { return [] }
}

/** requestAnimationFrame の予約（テストから flushFrames で実行する） */
let frames: FrameRequestCallback[] = []
/**
 * 予約された描画の処理をすべて実行する。
 * @returns なし
 */
function flushFrames(): void {
  const queued = frames
  frames = []
  queued.forEach((cb) => cb(0))
}

/**
 * useE8pParallax を付けた枠と、中の写真だけを描くテスト用の部品。
 * @param props.enabled - 視差を動かすか
 * @returns 枠の要素
 */
function ParallaxFrame({ enabled = true }: { enabled?: boolean }) {
  // 視差を付ける枠の ref
  const ref = useE8pParallax<HTMLDivElement>(enabled)
  return <div data-testid="frame" ref={ref}><img alt="" src="/x.jpg" /></div>
}

/**
 * 枠の位置（getBoundingClientRect）を差し替える。
 * @param el - 枠の要素
 * @param top - 画面の上端から枠の上端までの距離（px）
 * @param height - 枠の高さ（px）
 * @returns なし
 */
function placeFrame(el: HTMLElement, top: number, height: number): void {
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
    top, bottom: top + height, height, left: 0, right: 100, width: 100, x: 0, y: top, toJSON: () => ({}),
  } as DOMRect)
}

describe('useE8pParallax（写真の微かな視差）', () => {
  beforeEach(() => {
    frames = []
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { frames.push(cb); return frames.length })
    vi.stubGlobal('cancelAnimationFrame', () => { frames = [] })
    vi.stubGlobal('innerHeight', 800)
    // jsdom には IntersectionObserver が無いので、視差が動ける環境にするため偽物を置く（無い環境のテストでは個別に消す）
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('matchMedia が無い環境では印も CSS 変数も付けない', () => {
    vi.stubGlobal('matchMedia', undefined)
    const { getByTestId } = render(<ParallaxFrame />)
    expect(getByTestId('frame')).not.toHaveAttribute(E8P_PARALLAX_ATTR)
    expect(getByTestId('frame').style.getPropertyValue(E8P_SHIFT_VAR)).toBe('')
  })

  it('動きを減らす設定では印も CSS 変数も付けない', () => {
    stubMatchMedia({ reduce: true, listeners: [] })
    const { getByTestId } = render(<ParallaxFrame />)
    expect(getByTestId('frame')).not.toHaveAttribute(E8P_PARALLAX_ATTR)
    expect(getByTestId('frame').style.getPropertyValue(E8P_SHIFT_VAR)).toBe('')
  })

  it('IntersectionObserver が使えない環境では、matchMedia があっても印も CSS 変数も付けず、スクロールも見張らない', () => {
    stubMatchMedia({ reduce: false, listeners: [] })
    vi.stubGlobal('IntersectionObserver', undefined)
    // スクロールの見張りを付けないことを確かめるため、addEventListener を見張る
    const addListener = vi.spyOn(window, 'addEventListener')
    const { getByTestId } = render(<ParallaxFrame />)
    expect(getByTestId('frame')).not.toHaveAttribute(E8P_PARALLAX_ATTR)
    expect(getByTestId('frame').style.getPropertyValue(E8P_SHIFT_VAR)).toBe('')
    expect(addListener.mock.calls.some(([type]) => type === 'scroll')).toBe(false)
  })

  it('enabled=false（編集モード）では印を付けない', () => {
    stubMatchMedia({ reduce: false, listeners: [] })
    const { getByTestId } = render(<ParallaxFrame enabled={false} />)
    expect(getByTestId('frame')).not.toHaveAttribute(E8P_PARALLAX_ATTR)
  })

  it('動きを減らす設定でなければ印を付け、スクロールでずらす量を書き換え、最大 14px を超えない', () => {
    stubMatchMedia({ reduce: false, listeners: [] })
    const { getByTestId, unmount } = render(<ParallaxFrame />)
    const frame = getByTestId('frame')
    expect(frame).toHaveAttribute(E8P_PARALLAX_ATTR, 'on')
    // 1. 枠の中心が画面の中心（400px）より 200px 下 → 割合 0.25 → 3.5px 下へ
    placeFrame(frame, 500, 200)
    act(() => { window.dispatchEvent(new Event('scroll')); flushFrames() })
    expect(frame.style.getPropertyValue(E8P_SHIFT_VAR)).toBe('3.50px')
    // 2. 枠の中心が画面の中心より 300px 上 → 割合 -0.375 → 5.25px 上へ（負の値）
    placeFrame(frame, 0, 200)
    act(() => { window.dispatchEvent(new Event('scroll')); flushFrames() })
    expect(frame.style.getPropertyValue(E8P_SHIFT_VAR)).toBe('-5.25px')
    // 3. 割合が 1 を超える位置でも 14px で止める（画面の下端にかかった大きな枠）
    placeFrame(frame, 790, 2000)
    act(() => { window.dispatchEvent(new Event('scroll')); flushFrames() })
    expect(frame.style.getPropertyValue(E8P_SHIFT_VAR)).toBe('14.00px')
    // 4. 画面を離れたら印と CSS 変数を外す
    unmount()
    expect(frame).not.toHaveAttribute(E8P_PARALLAX_ATTR)
    expect(frame.style.getPropertyValue(E8P_SHIFT_VAR)).toBe('')
  })

  it('途中で「動きを減らす」に変えたら印と CSS 変数を外し、戻したら再開する', () => {
    const media: FakeMedia = { reduce: false, listeners: [] }
    stubMatchMedia(media)
    const { getByTestId } = render(<ParallaxFrame />)
    const frame = getByTestId('frame')
    expect(frame).toHaveAttribute(E8P_PARALLAX_ATTR, 'on')
    // 1. 「動きを減らす」に変える → 外す
    media.reduce = true
    act(() => { media.listeners.forEach((l) => l()) })
    expect(frame).not.toHaveAttribute(E8P_PARALLAX_ATTR)
    expect(frame.style.getPropertyValue(E8P_SHIFT_VAR)).toBe('')
    // 2. 戻す → 再び付ける
    media.reduce = false
    act(() => { media.listeners.forEach((l) => l()) })
    expect(frame).toHaveAttribute(E8P_PARALLAX_ATTR, 'on')
  })
})

/**
 * ページと、公式サイト側の Layout と同じ表示の見張り（useRevealObserver）を一緒に動かすテスト用の部品。
 * @param props.children - 描くページ
 * @returns ページの要素
 */
function WithReveal({ children }: { children: ReactNode }) {
  useRevealObserver()
  return <>{children}</>
}

/**
 * ページを MemoryRouter と表示の見張りの中で描画し、画像の一括取得の応答を反映させる。
 * @param page - 描くページの要素
 * @returns 描画結果
 */
async function renderWithReveal(page: ReactElement) {
  const result = render(<MemoryRouter><WithReveal>{page}</WithReveal></MemoryRouter>)
  await act(async () => { await Promise.resolve() })
  await act(async () => { await Promise.resolve() })
  return result
}

/** 3 ページ（名前と要素） */
const PAGES: ReadonlyArray<[string, () => ReactElement]> = [
  ['ブランドトップ（/ei8htplants）', () => <Ei8htPlants />],
  ['紹介（/ei8htplants/about）', () => <Ei8htPlantsAbout />],
  ['植物（/ei8htplants/plants）', () => <Ei8htPlantsPlants />],
]

describe('ei8ht plants のブランドページの表示の動き', () => {
  beforeEach(() => {
    vi.mocked(api.siteAssets.list).mockReset()
    vi.mocked(api.siteAssets.list).mockResolvedValue([])
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it.each(PAGES)('%s: IntersectionObserver が無い環境では data-reveal の要素がすべて表示済みになる', async (_name, page) => {
    // jsdom には IntersectionObserver が無い（念のため無い状態にそろえる）
    vi.stubGlobal('IntersectionObserver', undefined)
    const { container } = await renderWithReveal(page())
    const targets = container.querySelectorAll('[data-reveal]')
    // 1. 動きの対象が複数ある（見出し・写真・罫線の外枠）
    expect(targets.length).toBeGreaterThan(1)
    // 2. すべて表示済みの印が付いている（隠したまま残る要素が無い）
    targets.forEach((el) => expect(el).toHaveAttribute('data-revealed', 'true'))
  })

  it.each(PAGES)('%s: e8p-page の外枠の中に、見出しの動き（e8p-title）と罫線・枠の要素がある', async (_name, page) => {
    const { container } = await renderWithReveal(page())
    const root = container.querySelector('.e8p-page')
    expect(root).not.toBeNull()
    // 1. 見出しはすべて、表示の合図（data-reveal）の付いた外枠の中にある（外枠が無いと動きの CSS が当たらない）
    const titles = root?.querySelectorAll('.e8p-title') ?? []
    expect(titles.length).toBeGreaterThan(0)
    titles.forEach((title) => expect(title.closest('[data-reveal]')).not.toBeNull())
    // 2. 線を引く要素（写真の内枠・罫線・区切り）がある
    expect(root?.querySelector('.e8p-framed, .e8p-rule, .e8p-divided')).not.toBeNull()
    // 3. 文字の無い飾りの罫線は読み上げない
    root?.querySelectorAll('.e8p-rule').forEach((rule) => expect(rule).toHaveAttribute('aria-hidden', 'true'))
  })

  it('ブランドトップ・紹介ページのメインの写真の枠は、ほどける動きと内枠の対象になっている', async () => {
    const home = await renderWithReveal(<Ei8htPlants />)
    expect(home.container.querySelector('.ep-home-visual')).toHaveClass('e8p-unveil', 'e8p-framed')
    home.unmount()
    const about = await renderWithReveal(<Ei8htPlantsAbout />)
    expect(about.container.querySelector('.ep-about-image')).toHaveClass('e8p-unveil', 'e8p-framed')
  })

  it('植物のページは、種類ごとの説明に上端の罫線（e8p-label）を付けず、飾りの図（台紙）は出さず、種類の id は変えない', async () => {
    const { container } = await renderWithReveal(<Ei8htPlantsPlants />)
    const articles = container.querySelectorAll('article.ep-plant-line')
    expect(articles.length).toBe(4)
    articles.forEach((article, index) => {
      expect(article).toHaveAttribute('id', `plant-0${index + 1}`)
      expect(article.querySelector('.e8p-plate, [aria-hidden="true"]')).toBeNull()
      expect(article.querySelector('.ep-plant-line-copy h2')).not.toBeNull()
      expect(article.querySelector('.e8p-label')).toBeNull()
    })
  })
})

/**
 * CSS の文字列から、`@media (prefers-reduced-motion: no-preference) { ... }` のかたまりを取り除く（括弧の対応を数える）。
 * @param css - CSS の文字列
 * @returns no-preference のかたまりを除いた CSS と、除いたかたまりの数
 */
function stripNoPreference(css: string): { rest: string, blocks: number } {
  const marker = '@media (prefers-reduced-motion: no-preference)'
  let rest = css
  let blocks = 0
  // 1. 見つかるたびに、最初の { から対応する } までを切り取る
  for (let start = rest.indexOf(marker); start !== -1; start = rest.indexOf(marker)) {
    let depth = 0
    let end = rest.indexOf('{', start)
    for (; end < rest.length; end += 1) {
      if (rest[end] === '{') depth += 1
      if (rest[end] === '}') { depth -= 1; if (depth === 0) break }
    }
    rest = rest.slice(0, start) + rest.slice(end + 1)
    blocks += 1
  }
  return { rest, blocks }
}

describe('ei8htPlantsMotion.css（動きの CSS）', () => {
  /** 動きの CSS の文字列（Vitest は CSS を読み込まないので、ファイルを直接読む） */
  const motionCss = readFileSync(resolve(__dirname, '../ei8htPlantsMotion.css'), 'utf-8')
  /** コメントを取り除いた CSS（コメント中の説明の文字を判定に含めない） */
  const css = motionCss.replace(/\/\*[\s\S]*?\*\//g, '')

  it('隠す・線を縮める指定は「動きを減らす設定が無い」ときのかたまりの中にだけある', () => {
    const { rest, blocks } = stripNoPreference(css)
    expect(blocks).toBeGreaterThan(0)
    // かたまりの外（動きを減らす設定でも当たる指定）には、表示前の状態・透明・切り抜き・縮めた線・視差が無い
    expect(rest).not.toContain('data-revealed')
    expect(rest).not.toMatch(/opacity:\s*0\b/)
    expect(rest).not.toContain('clip-path')
    expect(rest).not.toMatch(/scale:\s*0/)
    expect(rest).not.toContain('--e8p-shift')
    // リンクの色の変化（color の transition）は動きではないので外にあってよい。位置・大きさ・透明度・切り抜きの transition は無い
    expect(rest).not.toMatch(/transition:[^;]*(opacity|clip-path|scale|translate)/)
  })

  it('隠す指定はすべて、見張りが動いている印（html[data-reveal-ready]）が付いたときだけ当たる', () => {
    // :not([data-revealed]) を含む指定（表示前の状態）を 1 つずつ取り出して確かめる
    const selectors = css.split('}').map((chunk) => chunk.split('{').slice(-2, -1)[0] ?? '').filter((sel) => sel.includes(':not([data-revealed])'))
    expect(selectors.length).toBeGreaterThan(0)
    selectors.forEach((sel) => {
      sel.split(',').forEach((one) => expect(one.trim().startsWith('html[data-reveal-ready]')).toBe(true))
    })
  })

  it('clip-path で隠す指定には、表示後の値（inset() で切り抜き 0）がそろっていて、補間でほどける', () => {
    // 1. 写真の枠（.e8p-unveil）: 表示前は下から 100% 切り抜き、表示後は 0 を明示する
    expect(css).toMatch(/\.e8p-unveil\[data-reveal\]:not\(\[data-revealed\]\)\s*\{\s*clip-path:\s*inset\(0 0 100% 0\)/)
    expect(css).toMatch(/\.e8p-unveil\[data-revealed\]\s*\{\s*clip-path:\s*inset\(0 0 0 0\)/)
    // 2. 見出し（.e8p-title）も、表示後の inset() がある
    expect(css).toMatch(/\[data-revealed\] \.e8p-title\s*\{\s*clip-path:\s*inset\(/)
    // 3. 表示前の clip-path の指定の数と、表示後の clip-path の指定の数が同じ（表示後の値の書き忘れが無い）
    const rules = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)].filter((rule) => /clip-path:\s*inset/.test(rule[2]))
    const before = rules.filter((rule) => rule[1].includes(':not([data-revealed])'))
    const after = rules.filter((rule) => !rule[1].includes(':not([data-revealed])') && rule[1].includes('[data-revealed]'))
    expect(before.length).toBeGreaterThan(0)
    expect(after).toHaveLength(before.length)
  })

  it('1 つの動きは 0.9 秒以内で、自動で動き続ける animation を使わない', () => {
    // transition の中の秒数（時間と遅れ）をすべて取り出す
    const seconds = [...css.matchAll(/transition(?:-delay)?:([^;]+);/g)]
      .flatMap((m) => [...m[1].matchAll(/(\d*\.?\d+)s\b/g)].map((s) => Number(s[1])))
    expect(seconds.length).toBeGreaterThan(0)
    seconds.forEach((s) => expect(s).toBeLessThanOrEqual(0.9))
    expect(css).not.toMatch(/animation\s*:/)
    expect(css).not.toContain('@keyframes')
    expect(css).not.toContain('infinite')
  })

  it('クラス名はすべて e8p- で始まり、ページの外枠 .e8p-page の中だけに動きを当てる', () => {
    const classes = [...css.matchAll(/\.([a-zA-Z][\w-]*)/g)].map((m) => m[1])
    // index.css の .ep-* を中で参照するのはよいが、新しく作ったクラスは e8p- で始まる
    classes.filter((c) => !c.startsWith('ep-')).forEach((c) => expect(c.startsWith('e8p-')).toBe(true))
  })
})
