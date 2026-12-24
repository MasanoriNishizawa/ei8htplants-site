/**
 * pages/ShippingTable.tsx（公開ページ「送料表」）のテスト
 * - 都道府県 47 行 × サイズ 8 列の表と、送料の金額（税込）が出る
 * - 表の外枠が横スクロールになっていて、左端の列（都道府県）は固定
 * - 表の下にサイズの目安（3 辺の合計・重さ）が出る
 * - 読み込みに失敗すると案内と再読み込みボタンが出て、押すと表が出る
 * - 英語表示
 * api はモックにして本番には接続しない
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, within, configure } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import ShippingTable from '../ShippingTable'
import { LangProvider } from '../../lib/lang/lang'
import { api, ApiError } from '../../lib/api/api'

vi.mock('../../lib/api/api', async (importActual) => {
  const actual = await importActual<typeof import('../../lib/api/api')>()
  return { ...actual, api: { shipping: { getTable: vi.fn() } } }
})

// 全テストをまとめて流して負荷が高いときでも、表の表示（47 行 × 8 列）を待つ findBy が先に時間切れにならないよう、待ち時間を 1 秒から 5 秒に延ばす
configure({ asyncUtilTimeout: 5000 })

/** 47 都道府県（北から順） */
const PREFS = [
  '北海道', '青森県', '岩手県', '宮城県', '秋田県', '山形県', '福島県',
  '茨城県', '栃木県', '群馬県', '埼玉県', '千葉県', '東京都', '神奈川県', '山梨県', '長野県', '新潟県',
  '富山県', '石川県', '福井県', '静岡県', '愛知県', '三重県', '岐阜県',
  '大阪府', '京都府', '兵庫県', '奈良県', '和歌山県', '滋賀県',
  '鳥取県', '島根県', '岡山県', '広島県', '山口県', '香川県', '徳島県', '愛媛県', '高知県',
  '福岡県', '佐賀県', '長崎県', '熊本県', '大分県', '宮崎県', '鹿児島県', '沖縄県',
]
/** 発送サイズ */
const SIZES = [60, 80, 100, 120, 140, 160, 180, 200]

/** 送料表の応答（金額は「サイズ × 10 + 都道府県の行番号」。東京都の 60 サイズは 600 + 12 = 612 円） */
const TABLE = {
  sizes: SIZES,
  rates: SIZES.flatMap((size) => PREFS.map((prefecture, i) => ({ size, prefecture, fee: size * 10 + i }))),
  size_info: SIZES.map((size) => ({ size, max_edge_cm: size, max_kg: size === 60 ? 2 : size === 200 ? 30 : 5 })),
}

/**
 * 送料表のページを描画する
 * @returns render の結果
 */
function renderPage() {
  return render(
    <LangProvider>
      <MemoryRouter>
        <ShippingTable />
      </MemoryRouter>
    </LangProvider>,
  )
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('site-lang', 'ja')
  vi.mocked(api.shipping.getTable).mockReset()
  vi.mocked(api.shipping.getTable).mockResolvedValue(TABLE)
})

describe('ShippingTable（日本語）', () => {
  it('見出し「送料表」と、8 サイズの列見出し・47 都道府県の行が出る', async () => {
    renderPage()
    expect(await screen.findByRole('heading', { name: '送料表' })).toBeInTheDocument()
    const table = await screen.findByRole('table')
    // 1. 列見出し（都道府県 + 8 サイズ）
    const headers = within(table).getAllByRole('columnheader').map((h) => h.textContent)
    expect(headers).toEqual(['都道府県', ...SIZES.map((s) => `${s} サイズ`)])
    // 2. 行見出し（都道府県）が北から順に 47 行
    const rowHeaders = within(table).getAllByRole('rowheader').map((h) => h.textContent)
    expect(rowHeaders).toEqual(PREFS)
    // 3. 本体の行は 47 行で、どの行も 8 つの金額
    const bodyRows = within(table).getAllByRole('row').slice(1)
    expect(bodyRows).toHaveLength(47)
    expect(bodyRows.every((r) => within(r).getAllByRole('cell').length === 8)).toBe(true)
  })

  it('金額は税込の円表示で、東京都の 60 サイズ・200 サイズが正しい列に入る', async () => {
    renderPage()
    const tokyo = (await screen.findByRole('rowheader', { name: '東京都' })).closest('tr') as HTMLElement
    const cells = within(tokyo).getAllByRole('cell').map((c) => c.textContent)
    expect(cells[0]).toBe('¥612')
    expect(cells[7]).toBe('¥2,012')
    expect(screen.getByText('金額は税込・円です（1 個あたり）')).toBeInTheDocument()
  })

  it('表の外枠は横スクロールで、都道府県の列は左に固定される', async () => {
    renderPage()
    const table = await screen.findByRole('table')
    expect(table.parentElement).toHaveStyle({ overflowX: 'auto' })
    expect(screen.getByRole('rowheader', { name: '北海道' })).toHaveStyle({ position: 'sticky', left: '0px' })
  })

  it('表の下に、サイズごとの 3 辺の合計と重さの目安が出る', async () => {
    renderPage()
    expect(await screen.findByText('60 サイズ: 3 辺の合計 60cm 以内・2kg 以内')).toBeInTheDocument()
    expect(screen.getByText('200 サイズ: 3 辺の合計 200cm 以内・30kg 以内')).toBeInTheDocument()
    expect(screen.getAllByText(/3 辺の合計/)).toHaveLength(8)
  })

  it('表の下に、一辺の長さの上限（170cm・輸送状態に定めがある荷物は 100cm）の注記が出る', async () => {
    renderPage()
    expect(await screen.findByText(/一辺の長さは 170cm までです/)).toBeInTheDocument()
    expect(screen.getByText(/一辺 100cm までです/)).toBeInTheDocument()
  })

  it('取得中は表が出ず、読み込みの案内になる', async () => {
    vi.mocked(api.shipping.getTable).mockReturnValue(new Promise(() => {}))
    renderPage()
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('読み込みに失敗すると案内と再読み込みボタンが出て、押すと表が出る', async () => {
    vi.mocked(api.shipping.getTable).mockRejectedValueOnce(new ApiError(503, '503', '送料を確認できませんでした。'))
    renderPage()
    expect(await screen.findByRole('alert')).toHaveTextContent('読み込めませんでした')
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '再読み込み' }))
    expect(await screen.findByRole('table')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(api.shipping.getTable).toHaveBeenCalledTimes(2)
  })
})

describe('ShippingTable（英語）', () => {
  it('英語では見出し・列見出し・説明・サイズの目安が英語になる', async () => {
    localStorage.setItem('site-lang', 'en')
    renderPage()
    expect(await screen.findByRole('heading', { name: 'Shipping Rates' })).toBeInTheDocument()
    const headers = within(screen.getByRole('table')).getAllByRole('columnheader').map((h) => h.textContent)
    expect(headers).toEqual(['Prefecture', ...SIZES.map((s) => `Size ${s}`)])
    expect(screen.getByText('Amounts are in yen, tax included (per item)')).toBeInTheDocument()
    expect(screen.getByText('Size 60: total of 3 sides within 60cm, within 2kg')).toBeInTheDocument()
    expect(screen.getByText(/Each side must be 170cm or less/)).toBeInTheDocument()
    expect(screen.getByText(/each side must be 100cm or less/)).toBeInTheDocument()
  })
})
