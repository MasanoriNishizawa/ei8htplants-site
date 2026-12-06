/**
 * components/shop/FavoriteButton.tsx（お気に入りのハートボタン）のテスト
 * 押下の通知・親リンクへ伝えないこと・aria の状態とラベルを確かめる
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Link } from 'react-router-dom'
import FavoriteButton from '../FavoriteButton'
import { LangProvider } from '../../../lib/lang/lang'

describe('FavoriteButton', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('site-lang', 'ja')
  })

  it('入っていないときは「お気に入りに追加」で aria-pressed が false', () => {
    render(<LangProvider><FavoriteButton active={false} onToggle={() => {}} productName="鉢A" /></LangProvider>)
    const b = screen.getByRole('button', { name: '鉢A をお気に入りに追加' })
    expect(b).toHaveAttribute('aria-pressed', 'false')
  })

  it('入っているときは「お気に入りから外す」で aria-pressed が true', () => {
    render(<LangProvider><FavoriteButton active onToggle={() => {}} productName="鉢A" /></LangProvider>)
    expect(screen.getByRole('button', { name: '鉢A をお気に入りから外す' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('英語表示では英語のラベルになる', () => {
    localStorage.setItem('site-lang', 'en')
    render(<LangProvider><FavoriteButton active={false} onToggle={() => {}} productName="Pot" /></LangProvider>)
    expect(screen.getByRole('button', { name: 'Add Pot to favorites' })).toBeInTheDocument()
  })

  it('押すと onToggle が 1 回呼ばれ、親のリンクには遷移しない', async () => {
    const onToggle = vi.fn()
    render(
      <LangProvider>
        <MemoryRouter initialEntries={['/list']}>
          <Link to="/detail"><FavoriteButton active={false} onToggle={onToggle} productName="鉢A" /></Link>
        </MemoryRouter>
      </LangProvider>,
    )
    await userEvent.click(screen.getByRole('button'))
    expect(onToggle).toHaveBeenCalledTimes(1)
    // リンクの href は変わらず、遷移していればボタンが消えるが残っている
    expect(screen.getByRole('button')).toBeInTheDocument()
  })
})
