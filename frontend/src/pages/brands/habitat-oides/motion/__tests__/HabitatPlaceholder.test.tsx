/**
 * HabitatPlaceholder（写真が無い枠）のテスト
 * - お客様の画面（編集モードでない）では habitat-placeholder--edit が付かず、枠線を見せない
 * - 管理画面のプレビュー（編集モード）のときだけ habitat-placeholder--edit が付く
 */
import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import HabitatPlaceholder from '../HabitatPlaceholder'
import { PageImageEditContext } from '../../../../../lib/pageImages/pageImageEdit'

describe('HabitatPlaceholder', () => {
  it('FE-HP-01 編集モードでないとき、habitat-placeholder--edit が付かず読み上げの対象外になる', () => {
    render(<HabitatPlaceholder slotKey="habitat-object-02" className="extra" />)
    const el = screen.getByTestId('habitat-placeholder-habitat-object-02')
    expect(el).toHaveClass('habitat-placeholder', 'extra')
    expect(el).not.toHaveClass('habitat-placeholder--edit')
    expect(el).toHaveAttribute('aria-hidden', 'true')
  })

  it('FE-HP-02 編集モードのとき、habitat-placeholder--edit が付く', () => {
    render(
      <PageImageEditContext.Provider value={{ editMode: true, draftUrls: {}, selectedKey: null, onSelectSlot: () => {} }}>
        <HabitatPlaceholder slotKey="habitat-object-02" />
      </PageImageEditContext.Provider>,
    )
    expect(screen.getByTestId('habitat-placeholder-habitat-object-02')).toHaveClass('habitat-placeholder--edit')
  })
})
