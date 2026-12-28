/**
 * Habitat Oides のワークショップのページ（pages/brands/habitat-oides/HabitatOidesWorkshop.tsx）の参加費の表示のテスト
 * 日本語表示は「1,000円」、英語表示は「¥1,000」になる（lib/constants の WS_FEE_YEN）
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import HabitatOidesWorkshop from '../HabitatOidesWorkshop'
import { LangProvider } from '../../../../lib/lang/lang'

/**
 * ページを描画する
 * @returns render の結果
 */
function renderPage() {
  return render(
    <LangProvider>
      <MemoryRouter>
        <HabitatOidesWorkshop />
      </MemoryRouter>
    </LangProvider>,
  )
}

describe('HabitatOidesWorkshop の参加費', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('日本語表示では「1,000円」', () => {
    localStorage.setItem('site-lang', 'ja')
    renderPage()
    expect(screen.getByText('1,000円')).toBeInTheDocument()
  })

  it('英語表示では「¥1,000」で、「1,000円」は出ない', () => {
    localStorage.setItem('site-lang', 'en')
    renderPage()
    expect(screen.getByText('¥1,000')).toBeInTheDocument()
    expect(screen.queryByText('1,000円')).toBeNull()
  })
})

describe('HabitatOidesWorkshop の開催イベントへのリンク', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('ワークショップ開催のイベントだけに絞った一覧（?workshop=1）へ向かう', () => {
    localStorage.setItem('site-lang', 'ja')
    renderPage()
    const link = screen.getByRole('link', { name: '開催イベントを見る' })
    expect(link.getAttribute('href')).toContain('/official/events?workshop=1')
  })
})

describe('HabitatOidesWorkshop の「← Habitat Oides」の戻りリンク', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('サブナビにも画面の左上にも、「Habitat Oides」へ戻るリンクは出ない（専用ドメインのヘッダーがあるため）', () => {
    localStorage.setItem('site-lang', 'ja')
    renderPage()
    expect(screen.queryByRole('link', { name: /Habitat Oides/i })).toBeNull()
    // サブナビのセクションへのリンクは残る
    expect(screen.getByRole('link', { name: '概要' })).toBeInTheDocument()
  })
})
