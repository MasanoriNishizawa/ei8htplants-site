/**
 * 会員規約ページ（pages/MemberTerms.tsx）のテスト
 * - 日英の見出し・12 か条・制定日・さいたま地方裁判所・プライバシーポリシーへのリンク
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import MemberTerms from '../MemberTerms'
import { LangProvider, useLang } from '../../lib/lang/lang'

/**
 * テスト用に言語を切り替えるボタン
 * @returns 表示言語を切り替えるボタン
 */
function LangToggle() {
  const { toggle } = useLang()
  return <button onClick={toggle}>言語切替</button>
}

/**
 * 会員規約を描画する
 * @returns render の結果
 */
function renderPage() {
  return render(
    <LangProvider>
      <MemoryRouter>
        <LangToggle />
        <MemberTerms />
      </MemoryRouter>
    </LangProvider>
  )
}

beforeEach(() => {
  // どのテストも日本語から始める
  localStorage.setItem('site-lang', 'ja')
})

describe('MemberTerms ページ', () => {
  it('FE-MB-LG-10 見出し「会員規約」と、第1条から第12条までの 12 か条を順に表示する', () => {
    renderPage()
    expect(screen.getByRole('heading', { level: 1, name: '会員規約' })).toBeInTheDocument()
    const titles = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent ?? '')
    expect(titles).toHaveLength(12)
    // 「第N条」の N が 1〜12 の連番
    expect(titles.map((x) => Number(/^第(\d+)条/.exec(x)?.[1]))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
    expect(titles[5]).toBe('第6条（退会）')
    expect(titles[11]).toBe('第12条（準拠法・裁判所）')
  })

  it('FE-MB-LG-11 第12条の裁判所は、さいたま地方裁判所である', () => {
    renderPage()
    expect(screen.getByText(/さいたま地方裁判所を第一審の専属的な合意管轄の裁判所とします/)).toBeInTheDocument()
  })

  it('FE-MB-LG-12 第6条はプライバシーポリシーの「9. 会員の退会と情報の扱い」を指し、プライバシーポリシーへリンクする', () => {
    renderPage()
    expect(screen.getByText(/プライバシーポリシーの「9\. 会員の退会と情報の扱い」のとおり消え/)).toBeInTheDocument()
    // 第6条・第10条の 2 か所。どちらも同じタブで開く（サイト内リンク）
    const links = screen.getAllByRole('link', { name: 'プライバシーポリシー' })
    expect(links).toHaveLength(2)
    for (const a of links) {
      expect(a).toHaveAttribute('href', '/official/privacy')
      expect(a).not.toHaveAttribute('target')
    }
  })

  it('FE-MB-LG-13 制定日と運営者を表示する（日本語）', () => {
    renderPage()
    expect(screen.getByText(/制定日：2026年12月21日\s改定日：2026年12月23日/)).toBeInTheDocument()
    expect(screen.getByText(/ei8ht plants（運営責任者：西澤 政徳）/)).toBeInTheDocument()
  })

  it('第9条は購入時の付与・送料の扱い・期限・キャンセル・退会・会場の条件を示す', () => {
    renderPage()
    const section = screen.getByRole('heading', { name: '第9条（ポイントについて）' }).closest('section')!
    const text = within(section)
    // 開始前の予定ではなく、現在の条件として書く
    expect(text.queryByText(/ポイント制度は始まっていません/)).toBeNull()
    expect(text.getByText(/ご購入が確定したとき/)).toHaveTextContent('送料は対象外')
    expect(text.getByText(/ご購入が確定したとき/)).toHaveTextContent('運営が定める率')
    expect(text.getByText(/100ポイントから100ポイント単位/)).toHaveTextContent('送料には使えません')
    expect(text.getByText(/最後にご購入された日から1年/)).toHaveTextContent('返却では、期限は延びません')
    expect(text.getByText(/キャンセルしたとき/)).toHaveTextContent('使われたポイントはお返しします')
    expect(text.getByText(/キャンセルしたとき/)).toHaveTextContent('残高がマイナス')
    expect(text.getByText(/退会すると、ポイントは失効し/)).toBeInTheDocument()
    expect(text.getByText(/現金に換えたり/)).toBeInTheDocument()
    expect(text.getByText(/今後、会場でも使えるようにする場合は、お知らせします/)).toBeInTheDocument()
  })

  it('英語の第9条も購入時の付与・送料・期限・キャンセル・退会・会場を示す', () => {
    renderPage()
    fireEvent.click(screen.getByText('言語切替'))
    const section = screen.getByRole('heading', { name: 'Article 9 (Points)' }).closest('section')!
    const text = within(section)
    expect(text.queryByText(/has not started yet/)).toBeNull()
    expect(text.getByText(/granted when your purchase is confirmed/)).toHaveTextContent('shipping charges are not included')
    expect(text.getByText(/Points can be used to pay for products/)).toHaveTextContent('cannot be used for shipping charges')
    expect(text.getByText(/expire one year after the date of your most recent purchase/)).toHaveTextContent('does not extend the expiry date')
    expect(text.getByText(/When an order is cancelled/)).toHaveTextContent('points used for it are returned')
    expect(text.getByText(/When an order is cancelled/)).toHaveTextContent('balance may become negative')
    expect(text.getByText(/your points are forfeited/)).toBeInTheDocument()
    expect(text.getByText(/exchanged for cash/)).toBeInTheDocument()
    expect(text.getByText(/make points available at events in the future/)).toBeInTheDocument()
  })

  it('FE-MB-LG-14 英語に切り替えると、英語の見出し・12 か条・裁判所・制定日・リンクになる', () => {
    renderPage()
    fireEvent.click(screen.getByText('言語切替'))
    expect(screen.getByRole('heading', { level: 1, name: 'Member Terms' })).toBeInTheDocument()
    const titles = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent ?? '')
    expect(titles).toHaveLength(12)
    expect(titles[0]).toBe('Article 1 (Scope)')
    expect(titles[11]).toBe('Article 12 (Governing Law and Jurisdiction)')
    expect(screen.getByText(/the Saitama District Court shall have exclusive jurisdiction/)).toBeInTheDocument()
    expect(screen.getByText(/Established December 21, 2026; revised December 23, 2026/)).toBeInTheDocument()
    const links = screen.getAllByRole('link', { name: 'Privacy Policy' })
    expect(links).toHaveLength(2)
    for (const a of links) expect(a).toHaveAttribute('href', '/official/privacy')
  })
})
