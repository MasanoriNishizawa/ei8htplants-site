/**
 * 公開サイトの 404 ページ（pages/NotFound.tsx）のテスト
 * - 存在しない URL を開くと、公開サイトのレイアウト（ヘッダー）の中に「お探しのページは見つかりませんでした。」とトップへ戻るリンクが出る
 * - 戻り先（2026-12-06 変更）: /ei8htplants 配下（/ei8htplants/zzz）は ei8ht plants のブランドホーム（/ei8htplants・ブランドのヘッダー）、
 *   それ以外（/official 配下を含む）は会社の公式ホーム（/・通常のヘッダー）
 * - 検索エンジンに登録させない noindex が付く
 * - 英語表示に切り替えると英語の案内になる
 * ルートの組み方は App.tsx（Layout の中の path="*"）と同じにする
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import Layout from '../../components/layout/Layout'
import NotFound from '../NotFound'
import { LangProvider } from '../../lib/lang/lang'

/**
 * 公開サイトのレイアウトの中で、指定した URL を開く
 * @param path - 開く URL
 * @returns render の結果
 */
function renderAt(path: string) {
  return render(
    <LangProvider>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route element={<Layout />}>
            <Route path="/" element={<div>公式サイトHOME</div>} />
            <Route path="/ei8htplants" element={<div>ei8ht plants ブランドホーム</div>} />
            <Route path="*" element={<NotFound />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </LangProvider>,
  )
}

describe('公開サイトの NotFound', () => {
  beforeEach(() => {
    // どのテストも日本語の表示から始める
    localStorage.setItem('site-lang', 'ja')
  })

  it('存在しない URL を開くと、ヘッダーのあるレイアウトの中に 404 と「お探しのページは見つかりませんでした。」の見出しが出る', () => {
    renderAt('/no-such-page')
    expect(screen.getByRole('banner')).toBeInTheDocument()
    expect(screen.getByText('404')).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: 'お探しのページは見つかりませんでした。' })).toBeInTheDocument()
  })

  it('「トップページへ」のリンクが / を指し、押すと会社の公式HOMEに切り替わる', async () => {
    renderAt('/events/aaa/bbb')
    const link = screen.getByRole('link', { name: 'トップページへ' })
    expect(link).toHaveAttribute('href', '/')
    // link.click() は React の act の外で画面の更新を予約するだけなので、負荷が高いと findBy の既定の 1 秒に
    // 間に合わないことがあった。fireEvent.click は act の中で押すため、移動先の描画まで終えてから次へ進む
    fireEvent.click(link)
    expect(await screen.findByText('公式サイトHOME')).toBeInTheDocument()
  })

  it('公式サイト配下（/official/…）の404からも、戻り先は公式HOME（/）', async () => {
    renderAt('/official/no-such-page')
    const link = screen.getByRole('link', { name: 'トップページへ' })
    expect(link).toHaveAttribute('href', '/')
    fireEvent.click(link)
    expect(await screen.findByText('公式サイトHOME')).toBeInTheDocument()
  })

  it('/ei8htplants 配下（/ei8htplants/zzz）の404からは ei8ht plants ブランドホーム（/ei8htplants）へ戻れ、ヘッダーもブランド用', async () => {
    renderAt('/ei8htplants/zzz')
    // ブランドのヘッダー（navigation「ei8ht plants」。PC 用とスマホのメニュー用の 2 つ）の中に 404 が出る
    expect(screen.getAllByRole('navigation', { name: 'ei8ht plants' }).length).toBeGreaterThan(0)
    expect(screen.getByRole('heading', { level: 1, name: 'お探しのページは見つかりませんでした。' })).toBeInTheDocument()
    const link = screen.getByRole('link', { name: 'トップページへ' })
    expect(link).toHaveAttribute('href', '/ei8htplants')
    fireEvent.click(link)
    expect(await screen.findByText('ei8ht plants ブランドホーム')).toBeInTheDocument()
  })

  it('/ei8htplants そのもの・/ei8htplants と似た名前（/ei8htplantsx）の404では、ブランドではなく公式HOMEへ戻る', () => {
    // /ei8htplants は専用のルートがあるので 404 にならない。/ei8htplantsx は配下ではないので公式ヘッダー・戻り先は /
    renderAt('/ei8htplantsx')
    expect(screen.queryByRole('navigation', { name: 'ei8ht plants' })).toBeNull()
    expect(screen.getByRole('link', { name: 'トップページへ' })).toHaveAttribute('href', '/')
  })

  it('検索エンジンに登録させない noindex の meta が付く', () => {
    renderAt('/no-such-page')
    expect(document.querySelector('meta[name="robots"][content="noindex"]')).not.toBeNull()
  })

  it('英語表示のときは「This page could not be found.」と「Back to home」になる', () => {
    localStorage.setItem('site-lang', 'en')
    renderAt('/no-such-page')
    expect(screen.getByRole('heading', { level: 1, name: 'This page could not be found.' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Back to home' })).toHaveAttribute('href', '/')
    // 公式サイトの 404 では会社の公式ホーム（/）を指す
  })
})
