/** トップページの「ショップの新着」が、売り切れを後ろへ回してから 6 件を選ぶことのテスト */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { api } from '../../../lib/api/api'
import { LangProvider } from '../../../lib/lang/lang'
import { MOCK_PRODUCTS } from '../../../mocks/data'
import Home from '../Home'

describe('トップページの商品の並び', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    // jsdom には matchMedia が無いので、PC の幅として用意する
    window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })
    localStorage.setItem('site-lang', 'ja')
    vi.spyOn(api.events, 'list').mockResolvedValue([])
    vi.spyOn(api.articles, 'list').mockResolvedValue([])
    vi.spyOn(api.siteAssets, 'list').mockResolvedValue([])
  })

  it('先頭の売り切れを後ろへ回し、在庫のある商品を先に 6 件まで出す', async () => {
    // 1. 売り切れ 2 件 → 在庫あり 5 件 の順で返す
    const stocks = [0, 0, 1, 1, 1, 1, 1]
    vi.spyOn(api.products, 'list').mockResolvedValue(
      stocks.map((stock, i) => ({ ...MOCK_PRODUCTS[0], id: `p${i}`, name: `商品${i}`, stock })))
    render(<LangProvider><MemoryRouter><Home /></MemoryRouter></LangProvider>)
    // 2. 在庫あり 5 件のあとに、売り切れの 1 件目だけが入る
    await screen.findByText('商品2')
    const ids = Array.from(document.querySelectorAll('.home-shop-card')).map((a) => a.getAttribute('href')?.split('/').pop())
    expect(ids).toEqual(['p2', 'p3', 'p4', 'p5', 'p6', 'p0'])
  })
})
