import { describe, it, expect, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import PrivacyPolicy, { GA_OPTOUT_URL, GOOGLE_PARTNER_URL } from '../PrivacyPolicy'
import Footer from '../../components/layout/Footer'
import { LangProvider, useLang } from '../../lib/lang/lang'

/**
 *  テスト用に言語を切り替えるボタン
 * @returns 表示言語を切り替えるテスト用ボタン
 */
function LangToggle() {
  const { toggle } = useLang()
  return <button onClick={toggle}>言語切替</button>
}

/**
 * プライバシーポリシーのページを描画する
 * @returns render の結果
 */
function renderPage() {
  return render(
    <LangProvider>
      <MemoryRouter>
        <LangToggle />
        <PrivacyPolicy />
      </MemoryRouter>
    </LangProvider>
  )
}

beforeEach(() => {
  // どのテストも日本語から始める（前のテストで英語に切り替えた設定が残らないようにする）
  localStorage.setItem('site-lang', 'ja')
})

describe('PrivacyPolicy ページ', () => {
  it('見出しと、Google アナリティクスの利用・オプトアウトの案内を表示する', () => {
    renderPage()
    expect(screen.getByRole('heading', { level: 1, name: 'プライバシーポリシー' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /アクセス解析ツール（Google アナリティクス）/ })).toBeInTheDocument()
    const optout = screen.getByRole('link', { name: 'Google アナリティクス オプトアウト アドオン' })
    expect(optout).toHaveAttribute('href', GA_OPTOUT_URL)
    expect(optout).toHaveAttribute('target', '_blank')
    expect(optout).toHaveAttribute('rel', 'noopener noreferrer')
    expect(screen.getByRole('link', { name: /Google による使用/ })).toHaveAttribute('href', GOOGLE_PARTNER_URL)
  })

  it('取得する情報・委託先・お問い合わせ窓口を表示する', () => {
    renderPage()
    expect(screen.getByText(/クレジットカード情報は決済代行会社（Square）が直接受け取り/)).toBeInTheDocument()
    expect(screen.getByText(/・Resend/)).toBeInTheDocument()
    expect(screen.getByText('メールアドレス：info@ei8htplants.com')).toBeInTheDocument()
    // サイト内リンクは同じタブで開く
    expect(screen.getByRole('link', { name: 'お問い合わせフォーム' })).not.toHaveAttribute('target')
  })

  it('全11節を表示する', () => {
    renderPage()
    expect(screen.getAllByRole('heading', { level: 2 })).toHaveLength(11)
  })

  it('FE-MB-LG-01 節の番号は 1〜11 の順に並び、旧 9・10 は 10・11 に繰り上がっている', () => {
    renderPage()
    const titles = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent ?? '')
    // 各見出しの先頭の番号が 1〜11 の連番
    expect(titles.map((x) => Number.parseInt(x, 10))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
    expect(titles[8]).toBe('9. 会員の退会と情報の扱い')
    expect(titles[9]).toBe('10. プライバシーポリシーの変更')
    expect(titles[10]).toBe('11. お問い合わせ窓口')
  })

  it('FE-MB-LG-02 英語でも節の番号は 1〜11 の順で、9 が会員の退会、10・11 が変更・窓口', () => {
    renderPage()
    fireEvent.click(screen.getByText('言語切替'))
    const titles = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent ?? '')
    expect(titles.map((x) => Number.parseInt(x, 10))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
    expect(titles[8]).toBe('9. Member Withdrawal and Handling of Information')
    expect(titles[9]).toBe('10. Changes to This Policy')
    expect(titles[10]).toBe('11. Contact')
  })

  it('FE-MB-LG-03 会員の情報（取得・利用目的・委託先）を日本語で書いている', () => {
    renderPage()
    expect(screen.getByText(/会員登録：メールアドレス、パスワード（暗号化された形で保存され/)).toBeInTheDocument()
    expect(screen.getByText(/会員としてのご注文：/)).toBeInTheDocument()
    expect(screen.getByText(/会員証：会員証の QR コードを表示するたびに作る一時的な番号（5 分で無効/)).toBeInTheDocument()
    expect(screen.getByText(/会員サービスの提供（ログイン、会員ページの表示/)).toBeInTheDocument()
    // Supabase の行に会員のログインの管理が入っている
    expect(screen.getByText('・Supabase（データベース・画像の保管、会員のログインの管理）')).toBeInTheDocument()
  })

  it('FE-MB-LG-04 第 9 項に退会の扱いと注文記録の 7 年の保管を書いている（日本語）', () => {
    renderPage()
    expect(screen.getByText(/退会すると、お名前・フリガナ・電話番号・住所を消し、ログイン用のアカウントも削除します/)).toBeInTheDocument()
    expect(screen.getByText(/会員との結びつきは外します。注文の記録は 7 年間保管し、その後に削除します/)).toBeInTheDocument()
  })

  it('FE-MB-LG-05 第 6 項にログイン状態のブラウザ保存と、/member を Google アナリティクスに送らないことを書いている（日本語）', () => {
    renderPage()
    expect(screen.getByText(/会員としてログインしている間、ログイン状態を保つための情報をお使いのブラウザ（ローカルストレージ）に保存します。ログアウトすると削除されます/)).toBeInTheDocument()
    expect(screen.getByText(/会員のページ（\/member 以下）の閲覧は、Google アナリティクスには送りません/)).toBeInTheDocument()
  })

  it('FE-MB-LG-06 英語でも、会員の情報・退会と 7 年・ログイン状態の保存・/member を送らないことを書いている', () => {
    renderPage()
    fireEvent.click(screen.getByText('言語切替'))
    expect(screen.getByText(/Member registration: email address, password \(stored in an encrypted form/)).toBeInTheDocument()
    expect(screen.getByText(/Member card: a temporary number/)).toBeInTheDocument()
    expect(screen.getByText('- Supabase (database and image storage, and management of member login)')).toBeInTheDocument()
    expect(screen.getByText(/Order records are kept for 7 years and then deleted/)).toBeInTheDocument()
    expect(screen.getByText(/information used to keep you logged in is stored in your browser \(local storage\)/)).toBeInTheDocument()
    expect(screen.getByText(/Views of member pages \(under \/member\) are not sent to Google Analytics/)).toBeInTheDocument()
  })

  it('第 5 項にショップの購入の流れとお気に入りの付け外しの計測、第 6 項にセッションストレージの印を書いている（日本語）', () => {
    renderPage()
    expect(screen.getByText(/商品の閲覧・カートへの追加・購入手続きの開始・購入の完了・お気に入りの追加と解除を、個人を特定しない形で計測/)).toBeInTheDocument()
    expect(screen.getByText(/お名前・メールアドレス・住所・注文番号は Google に送りません/)).toBeInTheDocument()
    expect(screen.getByText(/ブラウザ（セッションストレージ）に保存します/)).toBeInTheDocument()
  })

  it('日付は「2026年10月16日 制定・2026年12月23日 改定」と表示する', () => {
    renderPage()
    expect(screen.getByText('2026年10月16日 制定・2026年12月23日 改定')).toBeInTheDocument()
  })

  it('英語でも、ショップの計測・セッションストレージの印・改定日を書いている', () => {
    renderPage()
    fireEvent.click(screen.getByText('言語切替'))
    expect(screen.getByText(/product views, additions to the cart, the start of checkout, completed purchases, and adding or removing favorites/)).toBeInTheDocument()
    expect(screen.getByText(/never sent to Google/)).toBeInTheDocument()
    expect(screen.getByText(/\(session storage\) during checkout/)).toBeInTheDocument()
    expect(screen.getByText('Established October 16, 2026 / Revised December 23, 2026')).toBeInTheDocument()
  })

  it('英語に切り替えると英語の本文になる', () => {
    renderPage()
    fireEvent.click(screen.getByText('言語切替'))
    expect(screen.getByRole('heading', { level: 1, name: 'Privacy Policy' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Google Analytics Opt-out Browser Add-on' })).toHaveAttribute('href', GA_OPTOUT_URL)
  })
})

describe('Footer — プライバシーポリシーのリンク', () => {
  it.each(['/', '/events', '/shop'])('%s でもリンクを表示する', (path) => {
    render(
      <LangProvider>
        <MemoryRouter initialEntries={[path]}>
          <Footer />
        </MemoryRouter>
      </LangProvider>
    )
    expect(screen.getByRole('link', { name: 'プライバシーポリシー' })).toHaveAttribute('href', '/official/privacy')
  })
})
