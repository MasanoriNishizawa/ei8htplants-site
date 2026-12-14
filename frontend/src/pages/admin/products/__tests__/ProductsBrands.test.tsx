/**
 * 管理画面の商品フォーム（Products.tsx）の「表示するブランド」のテスト
 * - 新規の既定は ei8ht plants だけが選ばれている
 * - ブランドを 0 件にすると保存できない（API を呼ばず、エラーを出す）
 * - 選んだブランドが API に送られる
 * api はモックで、本番には接続しない
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react'
import AdminProducts from '../Products'
import { api, type Product } from '../../../../lib/api/api'

vi.mock('../../../../lib/api/api', async (importActual) => {
  const actual = await importActual<typeof import('../../../../lib/api/api')>()
  return {
    ...actual,
    api: { products: { list: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn() } },
  }
})

/** 一覧に出す既存の商品（ブランドは 2 つ） */
const EXISTING: Product = {
  id: 'p1', name: '既存の鉢', description: null, price: 1000, stock: 1, image_urls: [], tags: [],
  is_published: true, display_order: 1, category: null, brands: ['habitat-oides', 'hue'], created_at: '2026-01-01T00:00:00Z', shipping_size: 60,
}

/** 新規作成のダイアログを開いて返す */
async function openNew() {
  render(<AdminProducts />)
  fireEvent.click(await screen.findByRole('button', { name: '+ 商品追加' }))
  return screen.getByRole('dialog')
}

describe('商品フォームのブランド選択', () => {
  beforeEach(() => {
    vi.mocked(api.products.list).mockResolvedValue([EXISTING])
    vi.mocked(api.products.create).mockReset()
    vi.mocked(api.products.update).mockReset()
  })

  it('新規作成では ei8ht plants だけがチェックされている', async () => {
    const dlg = await openNew()
    expect(within(dlg).getByRole('checkbox', { name: 'ei8ht plants' })).toBeChecked()
    expect(within(dlg).getByRole('checkbox', { name: 'Habitat Oides' })).not.toBeChecked()
    expect(within(dlg).getByRole('checkbox', { name: 'HUE' })).not.toBeChecked()
  })

  it('ブランドを 0 件にして保存すると、API は呼ばれずエラーが出てダイアログは開いたまま', async () => {
    const dlg = await openNew()
    fireEvent.change(within(dlg).getByLabelText('商品名 *'), { target: { value: '新しい鉢' } })
    fireEvent.click(within(dlg).getByRole('checkbox', { name: 'ei8ht plants' }))
    // 0 件になった時点で注意書きが出る
    expect(within(dlg).getAllByRole('alert').length).toBeGreaterThan(0)
    fireEvent.click(within(dlg).getByRole('button', { name: '保存' }))
    expect(await within(dlg).findByText('表示するブランドを 1 つ以上選んでください。')).toBeInTheDocument()
    expect(api.products.create).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('HUE と Habitat Oides を足して保存すると、brands にその 3 つ（決まった並び）が送られる', async () => {
    vi.mocked(api.products.create).mockResolvedValue({ ...EXISTING, id: 'new' })
    const dlg = await openNew()
    fireEvent.change(within(dlg).getByLabelText('商品名 *'), { target: { value: '新しい鉢' } })
    // HUE → Habitat Oides の順にチェックしても、送る並びは PRODUCT_BRANDS の順になる
    fireEvent.click(within(dlg).getByRole('checkbox', { name: 'HUE' }))
    fireEvent.click(within(dlg).getByRole('checkbox', { name: 'Habitat Oides' }))
    fireEvent.click(within(dlg).getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.products.create).toHaveBeenCalledTimes(1))
    expect(vi.mocked(api.products.create).mock.calls[0][0].brands).toEqual(['ei8htplants', 'habitat-oides', 'hue'])
  })

  it('既存の商品を編集すると、その商品のブランドがチェックされている', async () => {
    render(<AdminProducts />)
    fireEvent.click(await screen.findByRole('button', { name: /編集/ }))
    const dlg = screen.getByRole('dialog')
    expect(within(dlg).getByRole('checkbox', { name: 'ei8ht plants' })).not.toBeChecked()
    expect(within(dlg).getByRole('checkbox', { name: 'Habitat Oides' })).toBeChecked()
    expect(within(dlg).getByRole('checkbox', { name: 'HUE' })).toBeChecked()
  })
})

describe('公開状態の切り替え', () => {
  it('公開切り替えの PUT は brands を送らない（サーバーの保存済みのブランドを一覧の古い値で上書きしない）', async () => {
    // 1. 公開中の商品 1 件の一覧を出す
    vi.mocked(api.products.list).mockResolvedValue([EXISTING])
    vi.mocked(api.products.update).mockReset()
    vi.mocked(api.products.update).mockResolvedValue({ ...EXISTING, is_published: false })
    render(<AdminProducts />)
    // 2. 「公開中」ボタンを押して非公開にする
    fireEvent.click(await screen.findByRole('button', { name: /公開状態を切り替える/ }))
    await waitFor(() => expect(api.products.update).toHaveBeenCalledTimes(1))
    // 3. 送った本文は is_published が反転し、brands を含まない
    const [id, body] = vi.mocked(api.products.update).mock.calls[0]
    expect(id).toBe('p1')
    expect(body.is_published).toBe(false)
    expect(body).not.toHaveProperty('brands')
  })
})

describe('商品モーダルのスマホ向けの設定', () => {
  beforeEach(() => {
    vi.mocked(api.products.list).mockResolvedValue([EXISTING])
    document.body.style.overflow = ''
  })

  it('開くと背景・枠・ボタン行にスマホ用の className が付き、body が固定される', async () => {
    const dlg = await openNew()
    expect(dlg).toHaveClass('admin-modal-box')
    expect(dlg.parentElement).toHaveClass('admin-modal-overlay')
    expect(within(dlg).getByRole('button', { name: '保存' }).parentElement).toHaveClass('admin-modal-actions')
    expect(document.body.style.overflow).toBe('hidden')
  })

  it('閉じると body の overflow が元に戻る', async () => {
    const dlg = await openNew()
    fireEvent.click(within(dlg).getByRole('button', { name: 'キャンセル' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.body.style.overflow).toBe('')
  })
})
