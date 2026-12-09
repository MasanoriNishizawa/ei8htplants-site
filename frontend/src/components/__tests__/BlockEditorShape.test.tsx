/**
 * components/BlockEditor.tsx の画像の「切り抜き」ラジオのテスト
 * enableImageShape のときだけ、画像があるときに出ること、既定が「今のサイズ」であること、選ぶと onChange に shape が渡ることを確かめる
 */
import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import BlockEditor from '../BlockEditor'
import type { Block } from '../../lib/blocks'

describe('BlockEditor の切り抜き', () => {
  it('画像があるブロックには、今のサイズ・正方形のラジオが出て、shape 未指定は「今のサイズ」が選ばれている', () => {
    render(<BlockEditor enableImageShape blocks={[{ type: 'image', url: '/a.jpg' }]} onChange={vi.fn()} />)
    expect(screen.getByRole('radio', { name: '今のサイズ' })).toBeChecked()
    expect(screen.getByRole('radio', { name: '正方形' })).not.toBeChecked()
  })

  it('shape が square の画像では「正方形」が選ばれている', () => {
    render(<BlockEditor enableImageShape blocks={[{ type: 'image', url: '/a.jpg', shape: 'square' }]} onChange={vi.fn()} />)
    expect(screen.getByRole('radio', { name: '正方形' })).toBeChecked()
  })

  it('「正方形」を選ぶと、そのブロックの shape が square になって onChange に渡り、url は変わらない', async () => {
    const onChange = vi.fn()
    render(<BlockEditor enableImageShape blocks={[{ type: 'image', url: '/a.jpg' }]} onChange={onChange} />)
    await userEvent.click(screen.getByRole('radio', { name: '正方形' }))
    const next = onChange.mock.calls[onChange.mock.calls.length - 1][0] as Block[]
    expect(next).toEqual([{ type: 'image', url: '/a.jpg', shape: 'square' }])
  })

  it('画像が 2 枚あるとき、切り抜きは 1 枚ごとに選べる（もう片方は変わらない）', async () => {
    const onChange = vi.fn()
    render(<BlockEditor enableImageShape blocks={[{ type: 'image', url: '/a.jpg', shape: 'square' }, { type: 'image', url: '/b.jpg' }]} onChange={onChange} />)
    // 2 枚目の「正方形」を選ぶ
    await userEvent.click(screen.getAllByRole('radio', { name: '正方形' })[1])
    expect(onChange.mock.calls[onChange.mock.calls.length - 1][0]).toEqual([
      { type: 'image', url: '/a.jpg', shape: 'square' },
      { type: 'image', url: '/b.jpg', shape: 'square' },
    ])
  })

  it('画像がまだ無い（url が空）ブロックには、切り抜きのラジオは出ない', () => {
    render(<BlockEditor enableImageShape blocks={[{ type: 'image', url: '' }]} onChange={vi.fn()} />)
    expect(screen.queryByRole('radio', { name: '正方形' })).toBeNull()
  })

  it('enableImageShape を渡さない（記事編集など既定）と、画像があっても切り抜きのラジオは出ない', () => {
    render(<BlockEditor blocks={[{ type: 'image', url: '/a.jpg', shape: 'square' }]} onChange={vi.fn()} />)
    expect(screen.queryByRole('radio', { name: '正方形' })).toBeNull()
    expect(screen.queryByRole('radio', { name: '今のサイズ' })).toBeNull()
  })
})
