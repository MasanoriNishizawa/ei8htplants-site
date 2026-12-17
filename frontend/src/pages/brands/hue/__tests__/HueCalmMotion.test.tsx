/**
 * HUE のトップ（Hue.tsx）と読みものページ（HueEditorialPage.tsx）の、穏やかな動き（useHueCalmMotion）と表示のテスト
 *
 * 確かめること:
 * 1. OS の「動きを減らす」設定のときは、動きを止める印（hue-calm-still）を付け、ふわっと出す要素を最初から全部見せる
 * 2. 管理画面のプレビューの編集モードでも、動きを止めて全部見せる（最初の描画から hue-calm-still が付く）
 * 3. IntersectionObserver の無い環境でも、全部見せる
 * 4. 動かすときは、画面に入るまで見せず（is-inview なし）、画面に入った要素だけ is-inview にする。画面を離れると印を外す
 * 5. 写真の棚は 6 区画（e2e が探す .hue-photo-grid .hue-photo-shape）で、写真が無い区画は釉薬の面だけ（アイコン・線画を置かない）
 * 6. 編集モードの枠（本体）は、管理画面の枠の一覧（PAGE_IMAGE_BRANDS.hue）と同じキーだけ出る
 * 7. 英語表示では日本語の文字が出ず、葉の色を主役にした書き方（葉の色・オーナメント）が無い
 * 8. 装飾のアイコンが無い（絵は最初の画面の一鉢の絵だけ）。場面・読みものの写真の alt は、隣の文と重ねず空にする
 * 9. 場面は、幅と高さの条件（HUE_SCENES_FLOW_QUERY）を満たすときだけルートに hue-scenes-flow を付けて横へ送り、
 *    進み具合は固定表示の上端（ヘッダーの下）と固定枠の実際の高さで計算する（貼り付きが外れるときに 100%）。
 *    条件を満たさない・matchMedia が無いときは、クラスを付けず横にも送らない
 * 10. 「動きを減らす」設定を途中で変えると、監視の開始・解除・予約フレームの取り消し・表示状態の切り替えを行い、
 *     画面を離れるときに設定変更の見張りも外す
 * 11. hueMotion.css で、位置が動く hover・focus-visible は「動きを許可していて、止めていない」ときだけに当たる
 *
 * api はモックにして本番には接続しない。matchMedia・IntersectionObserver・requestAnimationFrame はテストごとに差し替える。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, render, cleanup } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import type { ReactElement } from 'react'
import { api } from '../../../../lib/api/api'
import { PageImageEditContext, type PageImageEditValue } from '../../../../lib/pageImages/pageImageEdit'
import { PAGE_IMAGE_BRANDS } from '../../../../lib/pageImages/pageImageSlots'
import { LangCtx } from '../../../../lib/lang/langContext'
import Hue from '../Hue'
import HueEditorialPage from '../HueEditorialPage'
import { HUE_REDUCE_QUERY, HUE_SCENES_FLOW_CLASS, HUE_SCENES_FLOW_QUERY } from '../useHueCalmMotion'

// サイト画像の 1 件取得だけをモックする（hue-color-01 と 02 だけ写真がある状態）
vi.mock('../../../../lib/api/api', async (importActual) => {
  const actual = await importActual<typeof import('../../../../lib/api/api')>()
  return { ...actual, api: { siteAssets: { get: vi.fn(), list: vi.fn(), save: vi.fn() } } }
})

/** テストの中で作った IntersectionObserver の控え（callback と、observe された要素） */
interface FakeObserver {
  /** 画面に入ったことを知らせる関数（テストから呼ぶ） */
  callback: IntersectionObserverCallback
  /** observe された要素（unobserve されたものも残す。最初に見張った要素の一覧として使う） */
  observed: Element[]
  /** disconnect が呼ばれたか */
  disconnected: boolean
}

/** 作られた IntersectionObserver の一覧 */
let observers: FakeObserver[] = []
/** テスト前の window.IntersectionObserver（あとで戻す） */
const originalObserver = (window as { IntersectionObserver?: typeof IntersectionObserver }).IntersectionObserver
/** テスト前の window.matchMedia（あとで戻す） */
const originalMatchMedia = window.matchMedia

/**
 * IntersectionObserver を、作られたものを observers に控える偽物にする。
 * @returns なし
 */
function installFakeObserver() {
  /**
   * 偽の IntersectionObserver。本物のように画面との重なりを計算はせず、受け取った callback と observe された要素を
   * observers に控えるだけにする。画面に入ったことは、テストから控えの callback を直接呼んで知らせる。
   */
  class FakeIntersectionObserver {
    // この偽物の控え（observers の 1 件と同じもの）
    private record: FakeObserver
    /**
     * 偽物を作り、callback を控えて observers に加える。
     * @param callback - 画面に入ったときに呼ぶ関数（テストから呼ぶ）
     */
    constructor(callback: IntersectionObserverCallback) {
      this.record = { callback, observed: [], disconnected: false }
      observers.push(this.record)
    }
    /**
     * 要素を見張りに加える（控えの observed に足すだけ）。
     * @param element - 見張る要素
     * @returns なし
     */
    observe(element: Element) { this.record.observed.push(element) }
    /**
     * 要素の見張りをやめる（テストでは確かめないので何もしない）。
     * @returns なし
     */
    unobserve() {}
    /**
     * すべての見張りをやめる（控えに「やめた」と記録する。後片付けを確かめるのに使う）。
     * @returns なし
     */
    disconnect() { this.record.disconnected = true }
    /**
     * まだ知らせていない重なりの記録を返す（偽物は記録を持たないので、いつも空）。
     * @returns 空の配列
     */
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

/** 偽の matchMedia の状態（テストの途中で書き換え、change を知らせられる） */
interface FakeMediaState {
  /** 「動きを減らす」設定にしているか */
  reduced: boolean
  /** 場面を横に流す条件（幅 900px 以上かつ高さ 640px 以上）を満たすか */
  flow: boolean
  /** 「動きを減らす」設定の変更を受け取る関数（useHueCalmMotion が addEventListener で登録する） */
  listeners: Array<() => void>
}

/** 今の偽の matchMedia の状態 */
let media: FakeMediaState = { reduced: false, flow: false, listeners: [] }

/**
 * matchMedia を偽物にする。「動きを減らす」と「場面を横に流す条件」の問い合わせにだけ、状態に合わせて答える（ほかは false）。
 * matches は問い合わせのたびに状態を読むので、テストの途中で media を書き換えると答えも変わる。
 * @param next - 「動きを減らす」設定か・横に流す条件を満たすか（省略した項目は false）
 * @returns なし
 */
function installMatchMedia(next: { reduced?: boolean; flow?: boolean } = {}) {
  media = { reduced: next.reduced ?? false, flow: next.flow ?? false, listeners: [] }
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      get matches() {
        if (query === HUE_REDUCE_QUERY) return media.reduced
        if (query === HUE_SCENES_FLOW_QUERY) return media.flow
        return false
      },
      media: query,
      onchange: null,
      addEventListener: (_type: string, cb: () => void) => { media.listeners.push(cb) },
      removeEventListener: (_type: string, cb: () => void) => { media.listeners = media.listeners.filter((l) => l !== cb) },
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  })
}

/**
 * 「動きを減らす」設定を書き換え、登録された change の受け取り手に知らせる。
 * @param reduced - 新しい設定
 * @returns なし
 */
function changeReduced(reduced: boolean) {
  media.reduced = reduced
  act(() => { media.listeners.forEach((listener) => listener()) })
}

/** requestAnimationFrame の予約（テストから flushFrames で実行する） */
let frames: FrameRequestCallback[] = []

/**
 * requestAnimationFrame・cancelAnimationFrame を、予約を frames に控える偽物にする。
 * @returns cancelAnimationFrame の呼び出しを数える spy
 */
function installFrames() {
  frames = []
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { frames.push(cb); return frames.length })
  // 予約の取り消し（呼ばれたことを確かめられるよう spy にする）
  const cancel = vi.fn(() => { frames = [] })
  vi.stubGlobal('cancelAnimationFrame', cancel)
  return cancel
}

/**
 * 予約された描画の処理をすべて実行する。
 * @returns なし
 */
function flushFrames() {
  const queued = frames
  frames = []
  act(() => { queued.forEach((cb) => cb(0)) })
}

/**
 * 要素の読み取り専用の大きさ（offsetHeight・scrollWidth・clientWidth）を、テスト用の値に差し替える（jsdom はレイアウトをしないため）。
 * @param el - 差し替える要素
 * @param name - 差し替える項目の名前
 * @param value - 返す値（px）
 * @returns なし
 */
function setSize(el: Element, name: 'offsetHeight' | 'scrollWidth' | 'clientWidth', value: number) {
  Object.defineProperty(el, name, { configurable: true, value })
}

/**
 * 要素の画面上の上端（getBoundingClientRect().top）を差し替える。
 * @param el - 差し替える要素
 * @param top - 画面の上端から要素の上端までの距離（px）
 * @returns なし
 */
function placeTop(el: Element, top: number) {
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({ top, bottom: top + 100, height: 100, left: 0, right: 100, width: 100, x: 0, y: top, toJSON: () => ({}) } as DOMRect)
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
  // 1. 言語・編集モード・ルーターで包む
  const wrapped = (
    <LangCtx.Provider value={{ lang: options.lang ?? 'ja', toggle: () => {} }}>
      <MemoryRouter>
        {options.edit ? <PageImageEditContext.Provider value={EDIT_VALUE}>{ui}</PageImageEditContext.Provider> : ui}
      </MemoryRouter>
    </LangCtx.Provider>
  )
  const result = render(wrapped)
  // 2. 写真の取得（Promise）を反映させる
  await act(async () => { await Promise.resolve() })
  await act(async () => { await Promise.resolve() })
  return result
}

/**
 * ルート要素（.hue-calm）と、ふわっと出す要素の一覧を返す。
 * @param container - 描画した要素
 * @returns ルート要素と、data-hue-calm の要素
 */
function motionParts(container: HTMLElement) {
  const root = container.querySelector<HTMLElement>('.hue-calm')
  if (!root) throw new Error('.hue-calm が見つからない')
  return { root, items: Array.from(root.querySelectorAll<HTMLElement>('[data-hue-calm]')) }
}

describe('HUE のページの穏やかな動き', () => {
  beforeEach(() => {
    observers = []
    // hue-color-01・02 だけ写真があり、ほかは未登録（空文字）
    vi.mocked(api.siteAssets.get).mockReset()
    vi.mocked(api.siteAssets.get).mockImplementation(async (key: string) => ({ key, url: ['hue-color-01', 'hue-color-02'].includes(key) ? `/${key}.jpg` : '' }))
    installFakeObserver()
    installMatchMedia()
  })

  afterEach(() => {
    cleanup()
    // 差し替えた IntersectionObserver・matchMedia を戻す
    if (originalObserver) Object.defineProperty(window, 'IntersectionObserver', { configurable: true, writable: true, value: originalObserver })
    else removeObserver()
    Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: originalMatchMedia })
    // 差し替えた requestAnimationFrame と、大きさの差し替え（spy）を戻す
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('「動きを減らす」設定のときは、トップのすべての要素を最初から見せ、見張りもしない', async () => {
    installMatchMedia({ reduced: true })
    const { container } = await renderPage(<Hue />)
    const { root, items } = motionParts(container)
    expect(root).toHaveClass('hue-calm-ready', 'hue-calm-still')
    expect(items.length).toBeGreaterThan(10)
    items.forEach((item) => expect(item).toHaveClass('is-inview'))
    expect(observers).toHaveLength(0)
  })

  it('編集モードでは、最初の描画から動きを止め、すべての要素を見せる（トップ・読みもの）', async () => {
    const top = await renderPage(<Hue />, { edit: true })
    const topParts = motionParts(top.container)
    expect(topParts.root).toHaveClass('hue-calm-still')
    topParts.items.forEach((item) => expect(item).toHaveClass('is-inview'))
    top.unmount()

    const about = await renderPage(<HueEditorialPage page="about" />, { edit: true })
    const aboutParts = motionParts(about.container)
    expect(aboutParts.root).toHaveClass('hue-calm-still')
    aboutParts.items.forEach((item) => expect(item).toHaveClass('is-inview'))
    expect(observers).toHaveLength(0)
  })

  it('IntersectionObserver の無い環境でも、すべての要素を見せる', async () => {
    removeObserver()
    const { container } = await renderPage(<HueEditorialPage page="choose" />)
    const { root, items } = motionParts(container)
    expect(root).toHaveClass('hue-calm-still')
    expect(items.length).toBeGreaterThan(3)
    items.forEach((item) => expect(item).toHaveClass('is-inview'))
  })

  it('動かすときは、画面に入った要素だけを見せ、画面を離れると見張りと印を外す', async () => {
    const { container, unmount } = await renderPage(<Hue />)
    const { root, items } = motionParts(container)
    // 1. 動かす準備の印だけが付き、まだ何も見せていない
    expect(root).toHaveClass('hue-calm-ready')
    expect(root).not.toHaveClass('hue-calm-still')
    items.forEach((item) => expect(item).not.toHaveClass('is-inview'))
    expect(observers).toHaveLength(1)
    expect(observers[0].observed).toHaveLength(items.length)
    // 2. 最初の要素だけ画面に入ったと知らせると、その要素だけ is-inview になる
    act(() => {
      observers[0].callback([{ isIntersecting: true, target: items[0] } as unknown as IntersectionObserverEntry], {} as IntersectionObserver)
    })
    expect(items[0]).toHaveClass('is-inview')
    expect(items[1]).not.toHaveClass('is-inview')
    // 3. 画面を離れると、見張りをやめて印を外す
    unmount()
    expect(observers[0].disconnected).toBe(true)
    expect(root).not.toHaveClass('hue-calm-ready')
  })

  it('写真の棚は 6 区画で、写真の無い区画は釉薬の面だけ（中に何も置かない）', async () => {
    installMatchMedia({ reduced: true })
    const { container } = await renderPage(<Hue />)
    const shapes = container.querySelectorAll('.hue-photo-grid .hue-photo-shape')
    expect(shapes).toHaveLength(6)
    expect(container.querySelectorAll('.hue-photo-grid img')).toHaveLength(2)
    // 写真の無い 4 区画は data-empty の印だけで、線画（svg）を置かない
    const empty = container.querySelectorAll('.hue-photo-grid [data-empty="true"]')
    expect(empty).toHaveLength(4)
    empty.forEach((frame) => expect(frame.querySelector('svg')).toBeNull())
    // 最初の画面は色の円ではなく、一鉢の絵
    expect(container.querySelector('.hue-intro .hue-potart')).not.toBeNull()
    expect(container.querySelector('.hue-art-disc')).toBeNull()
  })

  it('装飾のアイコンが無い: トップの絵は最初の画面の一鉢の絵だけ、読みものページには絵が無い', async () => {
    installMatchMedia({ reduced: true })
    const top = await renderPage(<Hue />)
    // 1. トップの svg は最初の画面の一鉢の絵（.hue-potart）1 つだけ。一鉢ができるまでの 3 段の線画・写真の無い枠の鉢の線画は無い
    const svgs = Array.from(top.container.querySelectorAll('svg'))
    expect(svgs).toHaveLength(1)
    expect(svgs[0]).toHaveClass('hue-potart')
    expect(svgs[0].closest('.hue-intro-art')).not.toBeNull()
    expect(top.container.querySelector('.hue-craft svg, .hue-craft-icon, .hue-potmark')).toBeNull()
    top.unmount()
    // 2. 読みものページには svg が 1 つも無い（写真の無い枠も面だけ）
    for (const page of ['about', 'choose', 'living'] as const) {
      const view = await renderPage(<HueEditorialPage page={page} />)
      expect(view.container.querySelectorAll('svg')).toHaveLength(0)
      view.unmount()
    }
  })

  it('場面と読みものの写真の alt は空にして、隣のラベル・見出しと同じ文を読み上げない', async () => {
    installMatchMedia({ reduced: true })
    // 6 枚すべてに写真がある状態にする
    vi.mocked(api.siteAssets.get).mockImplementation(async (key: string) => ({ key, url: `/${key}.jpg` }))
    const top = await renderPage(<Hue />)
    // 1. 場面の写真 3 枚は alt="" （同じ写真は上の棚で説明付きで読み上げる）
    const sceneImages = Array.from(top.container.querySelectorAll('.hue-scene-frame img'))
    expect(sceneImages).toHaveLength(3)
    sceneImages.forEach((img) => expect(img).toHaveAttribute('alt', ''))
    // 2. 棚の写真には説明の alt を残す
    top.container.querySelectorAll('.hue-photo-grid img').forEach((img) => expect(img.getAttribute('alt')).toMatch(/HUE by ei8ht plants の一鉢 \d/))
    top.unmount()
    // 3. 読みものの話の写真は alt=""、見出しの写真は説明の alt を残す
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
    // 画面に出た本体の枠のキー
    const shown = Array.from(container.querySelectorAll('[data-testid^="editable-slot-"]'))
      .map((element) => element.getAttribute('data-testid')!.replace('editable-slot-', ''))
      .sort()
    // 管理画面でこのページに並ぶ枠のキー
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

  it('横に流す条件を満たすときだけ hue-scenes-flow を付け、固定表示の上端と固定枠の実際の高さで進み具合を計算する', async () => {
    installFrames()
    installMatchMedia({ flow: true })
    const { container } = await renderPage(<Hue />)
    const { root } = motionParts(container)
    // 1. 条件を満たすので、最初の計算でルートに横並びのクラスが付く
    expect(root).toHaveClass(HUE_SCENES_FLOW_CLASS)
    // 2. 場面の区画・固定枠・列の大きさを決める（固定枠の高さ 600px・区画 1800px → 横に送る縦の距離 1200px。列 3000px・見える幅 1000px → 横に 2000px 送る）
    const scenes = container.querySelector<HTMLElement>('.hue-scenes')!
    const pin = container.querySelector<HTMLElement>('.hue-scenes-pin')!
    const track = container.querySelector<HTMLElement>('.hue-scenes-track')!
    const counter = container.querySelector<HTMLElement>('.hue-scenes-counter')!
    const bar = container.querySelector<HTMLElement>('.hue-scenes-progress > span')!
    setSize(pin, 'offsetHeight', 600)
    setSize(scenes, 'offsetHeight', 1800)
    setSize(track, 'scrollWidth', 3000)
    setSize(pin, 'clientWidth', 1000)
    // 固定表示の上端（ヘッダーの高さ）。CSS の top を読んで使う
    pin.style.top = '100px'
    // 3. 区画の上端がヘッダーの下（100px）に来たとき: 進み具合 0（固定が始まる位置）
    placeTop(scenes, 100)
    act(() => { window.dispatchEvent(new Event('scroll')) })
    flushFrames()
    expect(track.style.transform).toBe('translate3d(0px, 0, 0)')
    expect(counter.textContent).toBe('01 / 03')
    // 4. 半分（600px）進んだとき: 横に 1000px・2 番目の場面
    placeTop(scenes, 100 - 600)
    act(() => { window.dispatchEvent(new Event('scroll')) })
    flushFrames()
    expect(track.style.transform).toBe('translate3d(-1000px, 0, 0)')
    expect(bar.style.transform).toBe('scaleX(0.5)')
    expect(counter.textContent).toBe('02 / 03')
    // 5. 固定が外れる位置（区画の下端が固定枠の下端に来る: 上端 = 100 - 1200）で、ちょうど最後まで（100%）送り切る
    placeTop(scenes, 100 - 1200)
    act(() => { window.dispatchEvent(new Event('scroll')) })
    flushFrames()
    expect(track.style.transform).toBe('translate3d(-2000px, 0, 0)')
    expect(counter.textContent).toBe('03 / 03')
    // 6. 高さが足りなくなった（横向きのスマホなど）ら、クラスを外して縦に戻し、横の位置・線・番号も戻す
    media.flow = false
    act(() => { window.dispatchEvent(new Event('resize')) })
    flushFrames()
    expect(root).not.toHaveClass(HUE_SCENES_FLOW_CLASS)
    expect(track.style.transform).toBe('')
    expect(bar.style.transform).toBe('scaleX(0)')
    expect(counter.textContent).toBe('01 / 03')
  })

  it('横に流す条件を満たさないとき・matchMedia が無いときは、hue-scenes-flow を付けず横にも送らない', async () => {
    installFrames()
    // 1. 条件を満たさない（幅 899.5px・高さ 360px など）
    const narrow = await renderPage(<Hue />)
    expect(motionParts(narrow.container).root).not.toHaveClass(HUE_SCENES_FLOW_CLASS)
    expect(narrow.container.querySelector<HTMLElement>('.hue-scenes-track')!.style.transform).toBe('')
    narrow.unmount()
    // 2. matchMedia が無い環境（IntersectionObserver はあるので動きは付くが、場面は縦のまま）
    Reflect.deleteProperty(window, 'matchMedia')
    const noMedia = await renderPage(<Hue />)
    const { root } = motionParts(noMedia.container)
    expect(root).not.toHaveClass('hue-calm-still')
    expect(root).not.toHaveClass(HUE_SCENES_FLOW_CLASS)
  })

  it('「動きを減らす」設定を途中で変えると、監視・予約フレーム・表示状態を切り替え、画面を離れると見張りを外す', async () => {
    const cancel = installFrames()
    installMatchMedia({ flow: true })
    const { container, unmount } = await renderPage(<Hue />)
    const { root, items } = motionParts(container)
    // 1. 動かす状態で始まる（監視 1 つ・設定変更の見張り 1 つ・横並びのクラス）
    expect(observers).toHaveLength(1)
    expect(media.listeners).toHaveLength(1)
    expect(root).toHaveClass(HUE_SCENES_FLOW_CLASS)
    // スクロールして描画フレームを予約しておく
    act(() => { window.dispatchEvent(new Event('scroll')) })
    expect(frames).toHaveLength(1)
    // 2. 「動きを減らす」に変える → 監視をやめ、予約を取り消し、止めた状態で全部見せ、横並びもやめる
    changeReduced(true)
    expect(observers[0].disconnected).toBe(true)
    expect(cancel).toHaveBeenCalled()
    expect(root).toHaveClass('hue-calm-still')
    expect(root).not.toHaveClass(HUE_SCENES_FLOW_CLASS)
    items.forEach((item) => expect(item).toHaveClass('is-inview'))
    // スクロールしても予約しない（スクロールの処理を外した）
    act(() => { window.dispatchEvent(new Event('scroll')) })
    expect(frames).toHaveLength(0)
    // 3. 元に戻す → 監視を作り直し、止めた印を外し、横並びのクラスを付け直す（一度見せた要素は隠し直さない）
    changeReduced(false)
    expect(observers).toHaveLength(2)
    expect(root).not.toHaveClass('hue-calm-still')
    expect(root).toHaveClass('hue-calm-ready', HUE_SCENES_FLOW_CLASS)
    items.forEach((item) => expect(item).toHaveClass('is-inview'))
    // 4. 画面を離れると、設定変更の見張り・監視・付けたクラスを外す
    unmount()
    expect(media.listeners).toHaveLength(0)
    expect(observers[1].disconnected).toBe(true)
    expect(root).not.toHaveClass('hue-calm-ready')
    expect(root).not.toHaveClass(HUE_SCENES_FLOW_CLASS)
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

  it('場面の横並び・貼り付け（sticky・flex）は .hue-scenes-flow の指定だけにあり、幅の media query では切り替えない', () => {
    // 1. sticky と、場面の列の横並び（display: flex）を指定しているのは .hue-scenes-flow から始まる指定だけ
    const rules = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)]
    const flowRules = rules.filter((rule) => /position:\s*sticky/.test(rule[2]) || (/hue-scenes-track/.test(rule[1]) && /display:\s*flex/.test(rule[2])))
    // 貼り付け（sticky）と横並び（flex）の 2 つ以上が見つかる（空振りで通らないように）
    expect(flowRules.length).toBeGreaterThanOrEqual(2)
    flowRules.forEach((rule) => expect(rule[1].trim().startsWith('.hue-scenes-flow')).toBe(true))
    // 2. 以前の「899px 以下で縦並び」の打ち消し（transform: none !important）は残っていない
    expect(css).not.toMatch(/hue-scenes-track[^{]*\{[^}]*transform:\s*none\s*!important/)
  })

  it('アイコンの指定（一鉢ができるまでの線画・写真の無い枠の鉢の線画）が残っていない', () => {
    expect(css).not.toContain('hue-craft-icon')
    expect(css).not.toContain('hue-potmark')
  })
})
