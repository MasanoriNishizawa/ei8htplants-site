/** 配達日・引渡日の保存、再読込と競合を確認する。 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { api, ApiError } from '../../../../lib/api/api'
import { FulfillmentDate } from '../FulfillmentDate'
vi.mock('../../../../lib/api/api', async (importActual) => {
  const actual = await importActual<typeof import('../../../../lib/api/api')>()
  return { ...actual, api: { orders: { getFulfillmentDate: vi.fn(), saveFulfillmentDate: vi.fn() } } }
})
const item = { date: '2026-01-02', revision: 1, recorded_at: '2026-01-03T00:00:00Z', recorded_by: 'admin-id', reason: '確認済み' }
beforeEach(() => {
  vi.mocked(api.orders.getFulfillmentDate).mockReset().mockResolvedValue({ current: null, history: [] })
  vi.mocked(api.orders.saveFulfillmentDate).mockReset().mockResolvedValue(item)
})
async function open() {
  render(<FulfillmentDate orderId="order-1" isEvent={false} status="delivered" />)
  fireEvent.change(await screen.findByLabelText('配送の配達日'), { target: { value: '2026-01-02' } })
}
describe('配達日・引渡日', () => {
  it('PUTの単一記録応答の後にGETし現在値と履歴を表示する', async () => {
    vi.mocked(api.orders.getFulfillmentDate).mockResolvedValueOnce({ current: null, history: [] }).mockResolvedValueOnce({ current: item, history: [item] })
    await open()
    fireEvent.change(screen.getByLabelText('記録・訂正の理由（任意、500文字まで）'), { target: { value: '確認済み' } })
    fireEvent.click(screen.getByRole('button', { name: '記録する' }))
    expect(await screen.findByText('現在の配送の配達日: 2026-01-02')).toBeInTheDocument()
    expect(screen.getByText(/理由: 確認済み/)).toBeInTheDocument()
    expect(api.orders.getFulfillmentDate).toHaveBeenCalledTimes(2)
    expect(vi.mocked(api.orders.saveFulfillmentDate).mock.calls[0][1]).toMatchObject({ date: '2026-01-02', expected_revision: 0, reason: '確認済み' })
  })
  it('結果不明なら操作IDと内容を保持し同じ内容で再試行する', async () => {
    vi.mocked(api.orders.saveFulfillmentDate).mockRejectedValueOnce(new Error('network')).mockResolvedValueOnce(item)
    await open(); fireEvent.click(screen.getByRole('button', { name: '記録する' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('保存結果を確認できません')
    expect(screen.getByLabelText('配送の配達日')).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '同じ内容で再試行' }))
    await waitFor(() => expect(api.orders.saveFulfillmentDate).toHaveBeenCalledTimes(2))
    expect(vi.mocked(api.orders.saveFulfillmentDate).mock.calls[1][1]).toEqual(vi.mocked(api.orders.saveFulfillmentDate).mock.calls[0][1])
  })
  it('409なら読み直しを要求し古い版で再送できない', async () => {
    vi.mocked(api.orders.saveFulfillmentDate).mockRejectedValue(new ApiError(409, '409', null))
    await open(); fireEvent.click(screen.getByRole('button', { name: '記録する' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('読み直して確認')
    expect(screen.queryByRole('button', { name: '記録する' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '読み直す' })).toBeEnabled()
  })
  it('配達完了前は記録できず会場注文では引渡日と表示する', async () => {
    render(<FulfillmentDate orderId="order-2" isEvent status="paid" />)
    expect(await screen.findByLabelText('会場での引渡日')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '記録する' })).toBeDisabled()
    expect(api.orders.saveFulfillmentDate).not.toHaveBeenCalled()
  })
})
