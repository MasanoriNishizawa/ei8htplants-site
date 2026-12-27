/**
 * 管理画面の商品管理（Products.tsx）の「絞り込み」と「公開・非公開の一括設定」のテスト（FE-GL-01〜）
 * - 在庫・カテゴリーの絞り込み、件数の表示、該当なしの案内、「すべて」に戻す
 * - チェックで選ぶ・帯の表示・確認・成功と失敗・絞り込みで消えた商品は対象外・200 件超は実行できない
 * api はモックで、本番には接続しない
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react'
import AdminProducts from '../Products'
import { api, type Product } from '../../../../lib/api/api'

vi.mock('../../../../lib/api/api', async (importActual) => {
  const actual = await importActual<typeof import('../../../../lib/api/api')>()
  return {
    ...actual,
    api: { products: { list: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn(), bulkPublish: vi.fn() } },
  }
})

/**
 * テスト用の商品を作る
 * @param id - 商品 ID
 * @param name - 商品名
 * @param stock - 在庫数
 * @param category - カテゴリー
 * @param published - 公開中か
 * @returns 商品
 */
function mk(id: string, name: string, stock: number, category: Product['category'], published: boolean): Product {
  return {
    id, name, description: null, price: 1000, stock, image_urls: [], tags: [], is_published: published,
    display_order: 1, category, brands: ['ei8htplants'], created_at: '2026-01-01T00:00:00Z', shipping_size: 60,
  }
}

/** 在庫あり・アガベ・公開 */
const P1 = mk('p1', '赤の鉢', 5, 'アガベ', true)
/** 在庫なし・アガベ・非公開 */
const P2 = mk('p2', '青の鉢', 0, 'アガベ', false)
/** 在庫あり・鉢・公開 */
const P3 = mk('p3', '緑の鉢', 2, '鉢', true)
/** 在庫なし・未設定・非公開 */
const P4 = mk('p4', '黄の鉢', 0, null, false)
/** 全商品 */
const ALL = [P1, P2, P3, P4]

/** 商品名の行が表示されているか */
const shown = (name: string) => screen.queryByText(name) !== null

/**
 * 画面を描画し、一覧が出るまで待つ
 * @param products - 一覧に出す商品
 */
async function setup(products: Product[] = ALL) {
  vi.mocked(api.products.list).mockResolvedValue(products)
  render(<AdminProducts />)
  await screen.findByText(products[0].name)
}

/** 商品のチェックを押す */
const check = (name: string) => fireEvent.click(screen.getByRole('checkbox', { name: `「${name}」を選ぶ` }))

let confirmSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  vi.mocked(api.products.list).mockReset()
  vi.mocked(api.products.bulkPublish).mockReset()
  confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
})
afterEach(() => { confirmSpy.mockRestore() })

describe('商品管理の絞り込み', () => {
  it('初期はどちらも「すべて」で全商品が出て、件数の表示は出ない', async () => {
    await setup()
    expect(screen.getByLabelText('在庫')).toHaveValue('all')
    expect(screen.getByLabelText('カテゴリー')).toHaveValue('all')
    ALL.forEach((p) => expect(shown(p.name)).toBe(true))
    expect(screen.queryByText(/件（全/)).toBeNull()
  })

  it('在庫ありで絞ると在庫のある商品だけが出て、「N 件（全 M 件）」が出る', async () => {
    await setup()
    fireEvent.change(screen.getByLabelText('在庫'), { target: { value: 'in' } })
    expect(shown('赤の鉢') && shown('緑の鉢')).toBe(true)
    expect(shown('青の鉢') || shown('黄の鉢')).toBe(false)
    expect(screen.getByText('2 件（全 4 件）')).toBeInTheDocument()
  })

  it('在庫なしで絞ると在庫 0 の商品だけが出る', async () => {
    await setup()
    fireEvent.change(screen.getByLabelText('在庫'), { target: { value: 'out' } })
    expect(shown('青の鉢') && shown('黄の鉢')).toBe(true)
    expect(shown('赤の鉢') || shown('緑の鉢')).toBe(false)
    expect(screen.getByText('2 件（全 4 件）')).toBeInTheDocument()
  })

  it('カテゴリーで絞ると、そのカテゴリーの商品だけが出る', async () => {
    await setup()
    fireEvent.change(screen.getByLabelText('カテゴリー'), { target: { value: 'アガベ' } })
    expect(shown('赤の鉢') && shown('青の鉢')).toBe(true)
    expect(shown('緑の鉢') || shown('黄の鉢')).toBe(false)
    expect(screen.getByText('2 件（全 4 件）')).toBeInTheDocument()
  })

  it('カテゴリーの「未設定」で絞ると、カテゴリーが無い商品だけが出る', async () => {
    await setup()
    fireEvent.change(screen.getByLabelText('カテゴリー'), { target: { value: 'none' } })
    expect(shown('黄の鉢')).toBe(true)
    expect(shown('赤の鉢') || shown('青の鉢') || shown('緑の鉢')).toBe(false)
    expect(screen.getByText('1 件（全 4 件）')).toBeInTheDocument()
  })

  it('在庫とカテゴリーを両方選ぶと、両方に合う商品だけが出る', async () => {
    await setup()
    fireEvent.change(screen.getByLabelText('在庫'), { target: { value: 'out' } })
    fireEvent.change(screen.getByLabelText('カテゴリー'), { target: { value: 'アガベ' } })
    expect(shown('青の鉢')).toBe(true)
    expect(shown('赤の鉢') || shown('緑の鉢') || shown('黄の鉢')).toBe(false)
    expect(screen.getByText('1 件（全 4 件）')).toBeInTheDocument()
  })

  it('該当する商品が無いときは「該当する商品がありません。」を出し、「商品がありません。」は出さない', async () => {
    await setup()
    fireEvent.change(screen.getByLabelText('在庫'), { target: { value: 'in' } })
    fireEvent.change(screen.getByLabelText('カテゴリー'), { target: { value: 'none' } })
    expect(screen.getByText('該当する商品がありません。')).toBeInTheDocument()
    expect(screen.queryByText('商品がありません。')).toBeNull()
    expect(screen.getByText('0 件（全 4 件）')).toBeInTheDocument()
  })

  it('「すべて」に戻すと全商品が出て、件数の表示が消える', async () => {
    await setup()
    fireEvent.change(screen.getByLabelText('在庫'), { target: { value: 'in' } })
    fireEvent.change(screen.getByLabelText('在庫'), { target: { value: 'all' } })
    ALL.forEach((p) => expect(shown(p.name)).toBe(true))
    expect(screen.queryByText(/件（全/)).toBeNull()
  })

  it('商品が 1 件も無い（絞り込みなし）ときは「商品がありません。」を出す', async () => {
    vi.mocked(api.products.list).mockResolvedValue([])
    render(<AdminProducts />)
    expect(await screen.findByText('商品がありません。')).toBeInTheDocument()
    expect(screen.queryByText('該当する商品がありません。')).toBeNull()
  })

  it('一覧の読み込みに失敗したときは、エラーを出して空一覧の案内は出さない', async () => {
    vi.mocked(api.products.list).mockRejectedValue(new Error('boom'))
    render(<AdminProducts />)
    expect(await screen.findByRole('alert')).toHaveTextContent('商品の読み込みに失敗しました')
    expect(screen.queryByText('商品がありません。')).toBeNull()
    expect(screen.queryByText('該当する商品がありません。')).toBeNull()
  })
})

describe('商品の公開・非公開の一括設定', () => {
  it('何も選んでいないときは帯が出ない。チェックすると「N 件を選んでいます」の帯が出る', async () => {
    await setup()
    expect(screen.queryByText(/件を選んでいます/)).toBeNull()
    check('赤の鉢')
    expect(screen.getByText('1 件を選んでいます')).toBeInTheDocument()
    check('青の鉢')
    expect(screen.getByText('2 件を選んでいます')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '公開にする' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '非公開にする' })).toBeEnabled()
  })

  it('チェックを外して 0 件に戻すと帯が消える', async () => {
    await setup()
    check('赤の鉢')
    check('赤の鉢')
    expect(screen.queryByText(/件を選んでいます/)).toBeNull()
  })

  it('「選択を解除」で選択がすべて外れ、帯が消える', async () => {
    await setup()
    check('赤の鉢')
    check('青の鉢')
    fireEvent.click(screen.getByRole('button', { name: '選択を解除' }))
    expect(screen.queryByText(/件を選んでいます/)).toBeNull()
    expect(screen.getByRole('checkbox', { name: '「赤の鉢」を選ぶ' })).not.toBeChecked()
  })

  it('見出しのチェックで表示中の商品をすべて選び、もう一度押すと外れる', async () => {
    await setup()
    const all = screen.getByRole('checkbox', { name: '表示中の商品をすべて選ぶ' })
    fireEvent.click(all)
    expect(screen.getByText('4 件を選んでいます')).toBeInTheDocument()
    expect(all).toBeChecked()
    fireEvent.click(all)
    expect(screen.queryByText(/件を選んでいます/)).toBeNull()
  })

  it('確認で取り消すと API を呼ばず、選択もそのまま残る', async () => {
    confirmSpy.mockReturnValue(false)
    await setup()
    check('青の鉢')
    fireEvent.click(screen.getByRole('button', { name: '公開にする' }))
    expect(confirmSpy).toHaveBeenCalledTimes(1)
    expect(confirmSpy.mock.calls[0][0]).toContain('1 件')
    expect(api.products.bulkPublish).not.toHaveBeenCalled()
    expect(screen.getByText('1 件を選んでいます')).toBeInTheDocument()
  })

  it('「公開にする」: 確認して選んだ ID だけを送り、一覧の状態と成功の文言が更新され、選択が解除される', async () => {
    vi.mocked(api.products.bulkPublish).mockResolvedValue({ products: [{ ...P2, is_published: true }, { ...P4, is_published: true }], missing_ids: [] })
    await setup()
    check('青の鉢')
    check('黄の鉢')
    fireEvent.click(screen.getByRole('button', { name: '公開にする' }))
    await waitFor(() => expect(api.products.bulkPublish).toHaveBeenCalledTimes(1))
    expect(vi.mocked(api.products.bulkPublish).mock.calls[0]).toEqual([['p2', 'p4'], true])
    expect(await screen.findByRole('status')).toHaveTextContent('2 件を公開にしました')
    // 一覧の状態が公開中になる
    expect(screen.getByRole('button', { name: /「青の鉢」の公開状態を切り替える（いまは公開中）/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /「黄の鉢」の公開状態を切り替える（いまは公開中）/ })).toBeInTheDocument()
    // 選択が解除される
    expect(screen.queryByText(/件を選んでいます/)).toBeNull()
    expect(screen.getByRole('checkbox', { name: '「青の鉢」を選ぶ' })).not.toBeChecked()
  })

  it('「非公開にする」: false を送り、一覧が非公開になり、文言が出る', async () => {
    vi.mocked(api.products.bulkPublish).mockResolvedValue({ products: [{ ...P1, is_published: false }], missing_ids: [] })
    await setup()
    check('赤の鉢')
    fireEvent.click(screen.getByRole('button', { name: '非公開にする' }))
    await waitFor(() => expect(api.products.bulkPublish).toHaveBeenCalledWith(['p1'], false))
    expect(await screen.findByRole('status')).toHaveTextContent('1 件を非公開にしました')
    expect(screen.getByRole('button', { name: /「赤の鉢」の公開状態を切り替える（いまは非公開）/ })).toBeInTheDocument()
    // 選んでいなかった商品は変わらない
    expect(screen.getByRole('button', { name: /「緑の鉢」の公開状態を切り替える（いまは公開中）/ })).toBeInTheDocument()
  })

  it('絞り込みで見えなくなった商品は選択から外れ、API に送られない', async () => {
    vi.mocked(api.products.bulkPublish).mockResolvedValue({ products: [{ ...P1, is_published: false }], missing_ids: [] })
    await setup()
    // 1. 在庫ありの赤と、在庫なしの青を選ぶ
    check('赤の鉢')
    check('青の鉢')
    expect(screen.getByText('2 件を選んでいます')).toBeInTheDocument()
    // 2. 在庫ありで絞ると、青は見えなくなり、選択も 1 件になる
    fireEvent.change(screen.getByLabelText('在庫'), { target: { value: 'in' } })
    await waitFor(() => expect(screen.getByText('1 件を選んでいます')).toBeInTheDocument())
    // 3. 実行しても、送るのは見えている赤だけ
    fireEvent.click(screen.getByRole('button', { name: '非公開にする' }))
    await waitFor(() => expect(api.products.bulkPublish).toHaveBeenCalledWith(['p1'], false))
    // 4. 絞り込みを戻しても、青は選ばれていない
    fireEvent.change(screen.getByLabelText('在庫'), { target: { value: 'all' } })
    expect(screen.getByRole('checkbox', { name: '「青の鉢」を選ぶ' })).not.toBeChecked()
  })

  it('絞り込み中の見出しのチェックは、表示中の商品だけを選ぶ', async () => {
    await setup()
    fireEvent.change(screen.getByLabelText('在庫'), { target: { value: 'out' } })
    fireEvent.click(screen.getByRole('checkbox', { name: '表示中の商品をすべて選ぶ' }))
    expect(screen.getByText('2 件を選んでいます')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '公開にする' }))
    await waitFor(() => expect(api.products.bulkPublish).toHaveBeenCalled())
    expect(vi.mocked(api.products.bulkPublish).mock.calls[0][0].sort()).toEqual(['p2', 'p4'])
  })

  it('見つからなかった ID があるときは、成功の文言にその件数が入り、一覧を読み直す', async () => {
    vi.mocked(api.products.bulkPublish).mockResolvedValue({ products: [{ ...P2, is_published: true }], missing_ids: ['p4'] })
    await setup()
    check('青の鉢')
    check('黄の鉢')
    vi.mocked(api.products.list).mockClear()
    fireEvent.click(screen.getByRole('button', { name: '公開にする' }))
    const status = await screen.findByRole('status')
    expect(status).toHaveTextContent('1 件を公開にしました')
    expect(status).toHaveTextContent('1 件は見つかりませんでした')
    await waitFor(() => expect(api.products.list).toHaveBeenCalledTimes(1))
  })

  it('失敗したときはエラーを出し、成功の文言は出さず、一覧を読み直し、選択は残る', async () => {
    vi.mocked(api.products.bulkPublish).mockRejectedValue(new Error('boom'))
    await setup()
    check('青の鉢')
    vi.mocked(api.products.list).mockClear()
    fireEvent.click(screen.getByRole('button', { name: '公開にする' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('公開状態の一括設定に失敗しました')
    expect(screen.queryByRole('status')).toBeNull()
    await waitFor(() => expect(api.products.list).toHaveBeenCalledTimes(1))
    // 一覧の状態は変わらず（青は非公開のまま）、選択は残る
    expect(screen.getByRole('button', { name: /「青の鉢」の公開状態を切り替える（いまは非公開）/ })).toBeInTheDocument()
    expect(screen.getByText('1 件を選んでいます')).toBeInTheDocument()
  })

  it('201 件を選ぶと案内が出てボタンが無効になり、押しても API は呼ばれない', async () => {
    const many = Array.from({ length: 201 }, (_, i) => mk(`m${i}`, `商品${i}`, 1, null, true))
    await setup(many)
    fireEvent.click(screen.getByRole('checkbox', { name: '表示中の商品をすべて選ぶ' }))
    expect(screen.getByText('201 件を選んでいます')).toBeInTheDocument()
    expect(screen.getByText(/一度に変えられるのは 200 件までです/)).toBeInTheDocument()
    const pub = screen.getByRole('button', { name: '公開にする' })
    const unpub = screen.getByRole('button', { name: '非公開にする' })
    expect(pub).toBeDisabled()
    expect(unpub).toBeDisabled()
    fireEvent.click(pub)
    expect(confirmSpy).not.toHaveBeenCalled()
    expect(api.products.bulkPublish).not.toHaveBeenCalled()
    // 200 行超の描画と getByRole の検索は重く、機械が混んでいると既定の 15 秒を超えることがあるため、この 2 件だけ 60 秒にする
  }, 60000)

  it('ちょうど 200 件ならボタンは有効で、案内は出ない', async () => {
    const many = Array.from({ length: 200 }, (_, i) => mk(`m${i}`, `商品${i}`, 1, null, true))
    await setup(many)
    fireEvent.click(screen.getByRole('checkbox', { name: '表示中の商品をすべて選ぶ' }))
    expect(screen.getByText('200 件を選んでいます')).toBeInTheDocument()
    expect(screen.queryByText(/一度に変えられるのは/)).toBeNull()
    expect(screen.getByRole('button', { name: '公開にする' })).toBeEnabled()
    // 上のテストと同じ理由で 60 秒にする
  }, 60000)

  it('送信中は帯のボタンと行のチェックが無効になる（二重送信を防ぐ）', async () => {
    let resolve!: (v: { products: Product[]; missing_ids: string[] }) => void
    vi.mocked(api.products.bulkPublish).mockReturnValue(new Promise((r) => { resolve = r }))
    await setup()
    check('青の鉢')
    fireEvent.click(screen.getByRole('button', { name: '公開にする' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '公開にする' })).toBeDisabled())
    expect(screen.getByRole('button', { name: '非公開にする' })).toBeDisabled()
    expect(screen.getByRole('checkbox', { name: '「赤の鉢」を選ぶ' })).toBeDisabled()
    resolve({ products: [{ ...P2, is_published: true }], missing_ids: [] })
    expect(await screen.findByRole('status')).toBeInTheDocument()
    expect(api.products.bulkPublish).toHaveBeenCalledTimes(1)
  })

  it('一覧の行のチェック欄は表の中にある（行ごとに 1 つ）', async () => {
    await setup()
    const rows = screen.getAllByRole('row')
    // 見出し行 + 4 商品
    expect(rows).toHaveLength(5)
    expect(within(rows[1]).getByRole('checkbox', { name: '「赤の鉢」を選ぶ' })).toBeInTheDocument()
  })
})
