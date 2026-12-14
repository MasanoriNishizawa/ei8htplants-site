/**
 * pages/LegalPage.tsx（特定商取引法に基づく表記）の送料の説明の表示テスト
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import LegalPage from '../LegalPage'
import { LangProvider } from '../../lib/lang/lang'

/**
 * 特定商取引法のページを描画する
 * @returns render の結果
 */
function renderPage() {
  return render(
    <LangProvider>
      <MemoryRouter>
        <LegalPage />
      </MemoryRouter>
    </LangProvider>
  )
}

beforeEach(() => {
  localStorage.clear()
})

describe('LegalPage の送料の説明', () => {
  it('日本語では発送サイズと都道府県で異なると書き、金額の範囲や古い金額は出さない', () => {
    localStorage.setItem('site-lang', 'ja')
    renderPage()
    expect(screen.getByText(/送料：商品ごとの発送サイズ（60〜200 サイズ）とお届け先の都道府県により異なります/)).toBeInTheDocument()
    expect(document.body.textContent).not.toContain('¥1,200〜¥1,800')
    expect(document.body.textContent).not.toContain('¥2,114')
  })

  it('英語では package size と destination prefecture で異なると書き、金額の範囲や古い金額は出さない', () => {
    localStorage.setItem('site-lang', 'en')
    renderPage()
    expect(screen.getByText(/Shipping: varies by each item's package size \(sizes 60 to 200\) and the destination prefecture/)).toBeInTheDocument()
    expect(document.body.textContent).not.toContain('¥1,200–¥1,800')
    expect(document.body.textContent).not.toContain('¥2,114')
  })
})

describe('LegalPage の送料表へのリンク', () => {
  it('日本語では「送料表を見る」が /official/shipping へのリンクになる', () => {
    localStorage.setItem('site-lang', 'ja')
    renderPage()
    expect(screen.getByRole('link', { name: '送料表を見る' })).toHaveAttribute('href', '/official/shipping')
  })

  it('英語では「View shipping rates」が /official/shipping へのリンクになる', () => {
    localStorage.setItem('site-lang', 'en')
    renderPage()
    expect(screen.getByRole('link', { name: 'View shipping rates' })).toHaveAttribute('href', '/official/shipping')
  })
})
