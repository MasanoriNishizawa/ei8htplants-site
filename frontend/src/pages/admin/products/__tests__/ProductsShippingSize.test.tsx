/**
 * 管理画面の商品フォーム（Products.tsx）の「発送サイズ」のテスト
 * - 新規作成では 60 サイズが選ばれていて、8 サイズから選べる
 * - 選んだサイズが create に shipping_size として送られる
 * - 既存の商品を編集すると、その商品のサイズが選ばれていて、変えると update に送られる
 * - 発送サイズが無い古い商品の編集では 60 になる
 * - 公開の切り替え（一覧のボタン）では shipping_size を送らない。編集でサイズを変えなければ送らず、変えたときだけ送る（新規作成は送る）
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

/** 一覧に出す既存の商品（発送サイズは 100） */
const EXISTING: Product = {
  id: 'p1', name: '既存の鉢', description: null, price: 1000, stock: 1, image_urls: [], tags: [],
  is_published: true, display_order: 1, category: null, brands: ['ei8htplants'], created_at: '2026-01-01T00:00:00Z', shipping_size: 100,
}

/**
 * 新規作成のダイアログを開いて返す
 * @returns ダイアログの要素
 */
async function openNew() {
  render(<AdminProducts />)
  fireEvent.click(await screen.findByRole('button', { name: '+ 商品追加' }))
  return screen.getByRole('dialog')
}

/**
 * 既存商品の編集ダイアログを開いて返す
 * @returns ダイアログの要素
 */
async function openEdit() {
  render(<AdminProducts />)
  fireEvent.click(await screen.findByRole('button', { name: /編集/ }))
  return screen.getByRole('dialog')
}

describe('商品フォームの発送サイズ', () => {
  beforeEach(() => {
    vi.mocked(api.products.list).mockResolvedValue([EXISTING])
    vi.mocked(api.products.create).mockReset()
    vi.mocked(api.products.update).mockReset()
  })

  it('新規作成では 60 サイズが選ばれていて、60〜200 の 8 サイズから選べる', async () => {
    const dlg = await openNew()
    const select = within(dlg).getByLabelText('発送サイズ *') as HTMLSelectElement
    expect(select.value).toBe('60')
    expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(
      [
        '60 サイズ（3 辺合計 60cm 以内・2kg 以内）', '80 サイズ（3 辺合計 80cm 以内・5kg 以内）', '100 サイズ（3 辺合計 100cm 以内・10kg 以内）',
        '120 サイズ（3 辺合計 120cm 以内・15kg 以内）', '140 サイズ（3 辺合計 140cm 以内・20kg 以内）', '160 サイズ（3 辺合計 160cm 以内・25kg 以内）',
        '180 サイズ（3 辺合計 180cm 以内・30kg 以内）', '200 サイズ（3 辺合計 200cm 以内・30kg 以内）',
      ],
    )
  })

  it('サイズを変えずに保存すると、shipping_size: 60 が create に送られる', async () => {
    vi.mocked(api.products.create).mockResolvedValue({ ...EXISTING, id: 'new' })
    const dlg = await openNew()
    fireEvent.change(within(dlg).getByLabelText('商品名 *'), { target: { value: '新しい鉢' } })
    fireEvent.click(within(dlg).getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.products.create).toHaveBeenCalledTimes(1))
    expect(vi.mocked(api.products.create).mock.calls[0][0].shipping_size).toBe(60)
  })

  it('140 サイズを選んで保存すると、shipping_size: 140（数値）が create に送られる', async () => {
    vi.mocked(api.products.create).mockResolvedValue({ ...EXISTING, id: 'new' })
    const dlg = await openNew()
    fireEvent.change(within(dlg).getByLabelText('商品名 *'), { target: { value: '大きい鉢' } })
    fireEvent.change(within(dlg).getByLabelText('発送サイズ *'), { target: { value: '140' } })
    fireEvent.click(within(dlg).getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.products.create).toHaveBeenCalledTimes(1))
    expect(vi.mocked(api.products.create).mock.calls[0][0].shipping_size).toBe(140)
  })

  it('既存の商品を編集すると、その商品のサイズが選ばれていて、変えて保存すると update に送られる', async () => {
    vi.mocked(api.products.update).mockResolvedValue({ ...EXISTING, shipping_size: 200 })
    const dlg = await openEdit()
    const select = within(dlg).getByLabelText('発送サイズ *') as HTMLSelectElement
    expect(select.value).toBe('100')
    fireEvent.change(select, { target: { value: '200' } })
    fireEvent.click(within(dlg).getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.products.update).toHaveBeenCalledTimes(1))
    expect(vi.mocked(api.products.update).mock.calls[0][0]).toBe('p1')
    expect(vi.mocked(api.products.update).mock.calls[0][1].shipping_size).toBe(200)
  })

  it('発送サイズが無い古い商品を編集すると 60 サイズが選ばれている', async () => {
    const legacy = { ...EXISTING } as Partial<Product>
    delete legacy.shipping_size
    vi.mocked(api.products.list).mockResolvedValue([legacy as Product])
    const dlg = await openEdit()
    expect((within(dlg).getByLabelText('発送サイズ *') as HTMLSelectElement).value).toBe('60')
  })

  it('一覧の公開ボタンで切り替えるときは shipping_size を送らない（別画面で変えた値を古い値で戻さない）', async () => {
    vi.mocked(api.products.update).mockResolvedValue({ ...EXISTING, is_published: false })
    render(<AdminProducts />)
    fireEvent.click(await screen.findByRole('button', { name: /公開中/ }))
    await waitFor(() => expect(api.products.update).toHaveBeenCalledTimes(1))
    const body = vi.mocked(api.products.update).mock.calls[0][1]
    expect(body).not.toHaveProperty('shipping_size')
    expect(body.is_published).toBe(false)
  })

  it('編集でサイズを変えずに保存すると、shipping_size を update に送らない', async () => {
    vi.mocked(api.products.update).mockResolvedValue({ ...EXISTING, name: '改名' })
    const dlg = await openEdit()
    fireEvent.change(within(dlg).getByLabelText('商品名 *'), { target: { value: '改名' } })
    fireEvent.click(within(dlg).getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.products.update).toHaveBeenCalledTimes(1))
    const body = vi.mocked(api.products.update).mock.calls[0][1]
    expect(body.name).toBe('改名')
    expect(body).not.toHaveProperty('shipping_size')
  })

  it('編集でサイズを変えてから元の値に戻して保存すると、送らない', async () => {
    vi.mocked(api.products.update).mockResolvedValue(EXISTING)
    const dlg = await openEdit()
    const select = within(dlg).getByLabelText('発送サイズ *')
    fireEvent.change(select, { target: { value: '160' } })
    fireEvent.change(select, { target: { value: '100' } })
    fireEvent.click(within(dlg).getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.products.update).toHaveBeenCalledTimes(1))
    expect(vi.mocked(api.products.update).mock.calls[0][1]).not.toHaveProperty('shipping_size')
  })

  it('発送サイズが無い古い商品を、サイズを触らず保存しても shipping_size は送らない', async () => {
    const legacy = { ...EXISTING } as Partial<Product>
    delete legacy.shipping_size
    vi.mocked(api.products.list).mockResolvedValue([legacy as Product])
    vi.mocked(api.products.update).mockResolvedValue(legacy as Product)
    const dlg = await openEdit()
    fireEvent.click(within(dlg).getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.products.update).toHaveBeenCalledTimes(1))
    expect(vi.mocked(api.products.update).mock.calls[0][1]).not.toHaveProperty('shipping_size')
  })

  it('一覧の公開ボタンで切り替えるときは stock を送らない（注文で減った在庫を古い値で戻さない）', async () => {
    vi.mocked(api.products.update).mockResolvedValue({ ...EXISTING, is_published: false })
    render(<AdminProducts />)
    fireEvent.click(await screen.findByRole('button', { name: /公開中/ }))
    await waitFor(() => expect(api.products.update).toHaveBeenCalledTimes(1))
    expect(vi.mocked(api.products.update).mock.calls[0][1]).not.toHaveProperty('stock')
  })

  it('編集で在庫を変えずに保存すると stock を送らず、在庫を変えたときだけ送る', async () => {
    vi.mocked(api.products.update).mockResolvedValue({ ...EXISTING, name: '改名' })
    const dlg = await openEdit()
    fireEvent.change(within(dlg).getByLabelText('商品名 *'), { target: { value: '改名' } })
    fireEvent.click(within(dlg).getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.products.update).toHaveBeenCalledTimes(1))
    expect(vi.mocked(api.products.update).mock.calls[0][1]).not.toHaveProperty('stock')
  })

  it('編集で在庫を 1 から 7 に変えて保存すると、stock: 7 が update に送られる', async () => {
    vi.mocked(api.products.update).mockResolvedValue({ ...EXISTING, stock: 7 })
    const dlg = await openEdit()
    fireEvent.change(within(dlg).getByLabelText(/在庫/), { target: { value: '7' } })
    fireEvent.click(within(dlg).getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.products.update).toHaveBeenCalledTimes(1))
    expect(vi.mocked(api.products.update).mock.calls[0][1].stock).toBe(7)
  })

  it('編集で在庫を変えてから元の値に戻して保存すると、stock を送らない', async () => {
    vi.mocked(api.products.update).mockResolvedValue(EXISTING)
    const dlg = await openEdit()
    const stock = within(dlg).getByLabelText(/在庫/)
    fireEvent.change(stock, { target: { value: '9' } })
    fireEvent.change(stock, { target: { value: '1' } })
    fireEvent.click(within(dlg).getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.products.update).toHaveBeenCalledTimes(1))
    expect(vi.mocked(api.products.update).mock.calls[0][1]).not.toHaveProperty('stock')
  })

  it('新規作成では stock（既定 0）が create に送られる', async () => {
    vi.mocked(api.products.create).mockResolvedValue({ ...EXISTING, id: 'new' })
    const dlg = await openNew()
    fireEvent.change(within(dlg).getByLabelText('商品名 *'), { target: { value: '新しい鉢' } })
    fireEvent.click(within(dlg).getByRole('button', { name: '保存' }))
    await waitFor(() => expect(api.products.create).toHaveBeenCalledTimes(1))
    expect(vi.mocked(api.products.create).mock.calls[0][0].stock).toBe(0)
  })
})
