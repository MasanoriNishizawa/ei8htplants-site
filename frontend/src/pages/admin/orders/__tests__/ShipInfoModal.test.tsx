/**
 * ShipInfoModal（発送情報の入力モーダル）の追跡番号の複数口の欄のテスト
 * - 「番号を追加」で欄が増える・10 個で押せなくなる・2 つ目以降は削除できる
 */
import { describe, it, expect, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { ShipInfoModal } from '../ShipInfoModal'

/**
 * モーダルを描画する
 * @param numbers - 追跡番号の欄の値
 * @returns 欄の変更通知のモック
 */
function setup(numbers: string[]) {
  const onChange = vi.fn()
  render(<ShipInfoModal carrier="ヤマト運輸" trackingNumbers={numbers} error="" updating={false} onClose={vi.fn()} onCarrierChange={vi.fn()} onTrackingNumbersChange={onChange} onConfirm={vi.fn()} />)
  return onChange
}

describe('ShipInfoModal の追跡番号', () => {
  it('欄の数だけ「お問い合わせ番号 n」が並び、最初だけ（任意）が付く', () => {
    setup(['', ''])
    expect(screen.getByLabelText('お問い合わせ番号 1（任意）')).toBeInTheDocument()
    expect(screen.getByLabelText('お問い合わせ番号 2')).toBeInTheDocument()
  })

  it('「番号を追加」を押すと、空欄を 1 つ足した配列を通知する', () => {
    const onChange = setup(['A'])
    fireEvent.click(screen.getByRole('button', { name: '番号を追加' }))
    expect(onChange).toHaveBeenCalledWith(['A', ''])
  })

  it('10 個あると「番号を追加」が押せず「10 件までです」が出る', () => {
    const onChange = setup(Array(10).fill('x'))
    expect(screen.getByRole('button', { name: '番号を追加' })).toBeDisabled()
    expect(screen.getByText('10 件までです')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '番号を追加' }))
    expect(onChange).not.toHaveBeenCalled()
  })

  it('9 個ならまだ追加でき、「10 件までです」は出ない', () => {
    setup(Array(9).fill('x'))
    expect(screen.getByRole('button', { name: '番号を追加' })).toBeEnabled()
    expect(screen.queryByText('10 件までです')).toBeNull()
  })

  it('1 つ目には削除ボタンが無く、2 つ目以降は「n個目の番号を削除」でその欄だけ消える', () => {
    const onChange = setup(['A', 'B', 'C'])
    expect(screen.queryByRole('button', { name: '1個目の番号を削除' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '2個目の番号を削除' }))
    expect(onChange).toHaveBeenCalledWith(['A', 'C'])
  })

  it('入力すると、その欄だけ書き換えた配列を通知する', () => {
    const onChange = setup(['A', 'B'])
    fireEvent.change(screen.getByLabelText('お問い合わせ番号 2'), { target: { value: 'Z' } })
    expect(onChange).toHaveBeenCalledWith(['A', 'Z'])
  })
})
