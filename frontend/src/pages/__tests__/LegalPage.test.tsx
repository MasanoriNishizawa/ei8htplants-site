/**
 * pages/LegalPage.tsx（特定商取引法に基づく表記）の送料の範囲の表示テスト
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

describe('LegalPage の送料の範囲', () => {
  it('日本語では「¥1,200〜¥1,800」を表示し、古い範囲は出さない', () => {
    localStorage.setItem('site-lang', 'ja')
    renderPage()
    expect(screen.getByText(/送料：お届け先の都道府県により異なります（¥1,200〜¥1,800）/)).toBeInTheDocument()
    expect(document.body.textContent).not.toContain('¥2,114')
  })

  it('英語では「¥1,200–¥1,800」を表示し、古い範囲は出さない', () => {
    localStorage.setItem('site-lang', 'en')
    renderPage()
    expect(screen.getByText(/Shipping: varies by destination prefecture \(¥1,200–¥1,800\)/)).toBeInTheDocument()
    expect(document.body.textContent).not.toContain('¥2,114')
  })
})
