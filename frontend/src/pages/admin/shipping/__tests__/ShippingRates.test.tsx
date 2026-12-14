/**
 * 管理画面の送料設定（pages/admin/shipping/ShippingRates.tsx）のテスト
 * - 47 都道府県が地域の見出し付きで表示される
 * - 値を変えると保存でき、空・小数・100001 はその行にエラーが出て保存ボタンが無効になる
 * - 保存で PUT が 47 件の本文で呼ばれ「保存しました」が出る
 * - 422・500 のエラーが日本語で出る・読み込み失敗で再読み込みできる
 * - 未保存の変更があると移動時に確認が出る
 * - 「地域をまとめて同じ金額にする」で window.prompt の値が地域の行に入る
 * api はモックにして本番には接続しない
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import ShippingRates from '../ShippingRates'
import { UnsavedChangesProvider, useConfirmLeave, UNSAVED_LEAVE_MESSAGE } from '../../layout/UnsavedChanges'
import { api, ApiError } from '../../../../lib/api/api'

// api.shipping だけをモックする（ApiError などの実装はそのまま）
vi.mock('../../../../lib/api/api', async (importActual) => {
  const actual = await importActual<typeof import('../../../../lib/api/api')>()
  return { ...actual, api: { shipping: { listRates: vi.fn(), saveRates: vi.fn() } } }
})

/** 47 都道府県（北から順） */
const PREFS = [
  '北海道', '青森県', '岩手県', '宮城県', '秋田県', '山形県', '福島県',
  '茨城県', '栃木県', '群馬県', '埼玉県', '千葉県', '東京都', '神奈川県',
  '新潟県', '富山県', '石川県', '福井県', '山梨県', '長野県', '岐阜県', '静岡県', '愛知県',
  '三重県', '滋賀県', '京都府', '大阪府', '兵庫県', '奈良県', '和歌山県',
  '鳥取県', '島根県', '岡山県', '広島県', '山口県',
  '徳島県', '香川県', '愛媛県', '高知県',
  '福岡県', '佐賀県', '長崎県', '熊本県', '大分県', '宮崎県', '鹿児島県', '沖縄県',
]
/** 全国 1000 円の送料表 */
const RATES = PREFS.map((prefecture) => ({ prefecture, fee: 1000 }))

/**
 * 都道府県の入力欄を取り出す
 * @param pref - 都道府県名
 * @returns 入力欄
 */
const input = (pref: string) => screen.getByLabelText(pref) as HTMLInputElement
/** 保存ボタン */
const saveButton = () => screen.getByRole('button', { name: '保存' })

/** 移動の確認（useConfirmLeave）を試すボタン。結果を画面に出す */
function LeaveButton() {
  const confirmLeave = useConfirmLeave()
  return <button onClick={() => document.title = String(confirmLeave())}>移動</button>
}

/** 読み込みが終わるまで待って描画する */
async function renderLoaded() {
  render(<UnsavedChangesProvider><ShippingRates /><LeaveButton /></UnsavedChangesProvider>)
  await screen.findByLabelText('北海道')
}

describe('管理画面の送料設定', () => {
  beforeEach(() => {
    vi.mocked(api.shipping.listRates).mockReset()
    vi.mocked(api.shipping.saveRates).mockReset()
    vi.mocked(api.shipping.listRates).mockResolvedValue({ rates: RATES, version: 'v1' })
    document.title = ''
  })
  afterEach(() => { vi.restoreAllMocks() })

  it('47 都道府県が地域の見出し付きで表示され、保存ボタンは変更前は押せる状態で誤りの表示は無い', async () => {
    await renderLoaded()
    for (const name of ['北海道', '東北', '関東', '中部', '近畿', '中国', '四国', '九州沖縄']) {
      expect(screen.getByRole('heading', { name })).toBeInTheDocument()
    }
    expect(screen.getAllByRole('textbox')).toHaveLength(47)
    expect(input('東京都')).toHaveValue('1000')
    expect(input('沖縄県')).toHaveValue('1000')
    expect(screen.queryByText('入力に誤りがあるため保存できません')).not.toBeInTheDocument()
  })

  it('値を変えて保存すると、PUT が 47 件の本文（数値）で呼ばれ「保存しました」が出る', async () => {
    vi.mocked(api.shipping.saveRates).mockResolvedValue({ rates: RATES.map((r) => (r.prefecture === '東京都' ? { ...r, fee: 1500 } : r)), version: 'v2' })
    await renderLoaded()
    fireEvent.change(input('東京都'), { target: { value: '1500' } })
    fireEvent.click(saveButton())
    expect(await screen.findByRole('status')).toHaveTextContent('保存しました')
    expect(api.shipping.saveRates).toHaveBeenCalledTimes(1)
    const body = vi.mocked(api.shipping.saveRates).mock.calls[0][0]
    expect(body.rates).toHaveLength(47)
    expect(new Set(body.rates.map((r) => r.prefecture)).size).toBe(47)
    expect(body.rates.find((r) => r.prefecture === '東京都')).toEqual({ prefecture: '東京都', fee: 1500 })
    expect(body.rates.every((r) => typeof r.fee === 'number')).toBe(true)
    expect(input('東京都')).toHaveValue('1500')
  })

  it('境界値の 0 と 100000 は保存できる', async () => {
    vi.mocked(api.shipping.saveRates).mockResolvedValue({ rates: RATES, version: 'v1' })
    await renderLoaded()
    fireEvent.change(input('北海道'), { target: { value: '0' } })
    fireEvent.change(input('沖縄県'), { target: { value: '100000' } })
    expect(saveButton()).toBeEnabled()
    fireEvent.click(saveButton())
    await waitFor(() => expect(api.shipping.saveRates).toHaveBeenCalledTimes(1))
    const rates = vi.mocked(api.shipping.saveRates).mock.calls[0][0].rates
    expect(rates.find((r) => r.prefecture === '北海道')?.fee).toBe(0)
    expect(rates.find((r) => r.prefecture === '沖縄県')?.fee).toBe(100000)
  })

  it.each([
    ['空', '', '送料を入力してください'],
    ['小数', '1000.5', '0 以上の整数で入力してください'],
    ['負数', '-1', '0 以上の整数で入力してください'],
    ['文字', 'abc', '0 以上の整数で入力してください'],
    ['100001', '100001', '100,000 円以下で入力してください'],
  ])('%s を入れるとその行にエラーが出て、保存ボタンが無効になり PUT されない', async (_label, value, message) => {
    await renderLoaded()
    fireEvent.change(input('東京都'), { target: { value } })
    expect(screen.getByText(message)).toBeInTheDocument()
    expect(input('東京都')).toHaveAttribute('aria-invalid', 'true')
    expect(input('大阪府')).not.toHaveAttribute('aria-invalid')
    expect(screen.getByText('入力に誤りがあるため保存できません')).toBeInTheDocument()
    expect(saveButton()).toBeDisabled()
    fireEvent.click(saveButton())
    expect(api.shipping.saveRates).not.toHaveBeenCalled()
    // 直すとエラーが消えて保存できる
    fireEvent.change(input('東京都'), { target: { value: '1200' } })
    expect(saveButton()).toBeEnabled()
  })

  it('422 で失敗すると、サーバーの日本語の理由が出て、入力は残る', async () => {
    vi.mocked(api.shipping.saveRates).mockRejectedValue(new ApiError(422, '422', '東京都 の送料は 0 以上 100000 以下の整数で指定してください'))
    await renderLoaded()
    fireEvent.change(input('東京都'), { target: { value: '1500' } })
    fireEvent.click(saveButton())
    expect(await screen.findByRole('alert')).toHaveTextContent('保存できませんでした（東京都 の送料は 0 以上 100000 以下の整数で指定してください）')
    expect(input('東京都')).toHaveValue('1500')
    expect(saveButton()).toBeEnabled()
  })

  it('500 で失敗すると「送料を保存できませんでした」が出る', async () => {
    vi.mocked(api.shipping.saveRates).mockRejectedValue(new ApiError(500, '500 Internal Server Error', '送料を保存できませんでした'))
    await renderLoaded()
    fireEvent.change(input('東京都'), { target: { value: '1500' } })
    fireEvent.click(saveButton())
    expect(await screen.findByRole('alert')).toHaveTextContent('保存できませんでした（送料を保存できませんでした）')
  })

  it('読み込みに失敗すると文言と再読み込みボタンが出て、押すと表が出る', async () => {
    vi.mocked(api.shipping.listRates).mockRejectedValueOnce(new ApiError(500, '500 Internal Server Error', null))
    render(<ShippingRates />)
    expect(await screen.findByRole('alert')).toHaveTextContent('送料の読み込みに失敗しました')
    expect(screen.queryByLabelText('北海道')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '再読み込み' }))
    expect(await screen.findByLabelText('北海道')).toHaveValue('1000')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('未保存の変更があると移動の確認が出て、保存したあとは出ない', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    vi.mocked(api.shipping.saveRates).mockResolvedValue({ rates: RATES.map((r) => (r.prefecture === '東京都' ? { ...r, fee: 1500 } : r)), version: 'v2' })
    await renderLoaded()
    // 変更なし: 確認なし
    fireEvent.click(screen.getByRole('button', { name: '移動' }))
    expect(confirmSpy).not.toHaveBeenCalled()
    // 変更あり: 確認が出て、キャンセルなら移動しない
    fireEvent.change(input('東京都'), { target: { value: '1500' } })
    fireEvent.click(screen.getByRole('button', { name: '移動' }))
    expect(confirmSpy).toHaveBeenCalledWith(UNSAVED_LEAVE_MESSAGE)
    expect(document.title).toBe('false')
    // 保存したあとは確認なし
    confirmSpy.mockClear()
    fireEvent.click(saveButton())
    await screen.findByText('保存しました')
    fireEvent.click(screen.getByRole('button', { name: '移動' }))
    expect(confirmSpy).not.toHaveBeenCalled()
  })

  it('値を元に戻すと未保存ではなくなり、移動の確認が出ない', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    await renderLoaded()
    fireEvent.change(input('東京都'), { target: { value: '1500' } })
    fireEvent.change(input('東京都'), { target: { value: '1000' } })
    fireEvent.click(screen.getByRole('button', { name: '移動' }))
    expect(confirmSpy).not.toHaveBeenCalled()
  })

  it('「地域をまとめて同じ金額にする」で prompt の金額が地域の全行だけに入る', async () => {
    const promptSpy = vi.spyOn(window, 'prompt').mockReturnValue('1300')
    await renderLoaded()
    fireEvent.click(screen.getByRole('button', { name: '東北をまとめて同じ金額にする' }))
    expect(promptSpy).toHaveBeenCalledTimes(1)
    for (const p of ['青森県', '岩手県', '宮城県', '秋田県', '山形県', '福島県']) expect(input(p)).toHaveValue('1300')
    expect(input('東京都')).toHaveValue('1000')
    expect(input('北海道')).toHaveValue('1000')
    // 北海道は 1 件だけの地域なので一括ボタンは無い
    expect(screen.queryByRole('button', { name: '北海道をまとめて同じ金額にする' })).not.toBeInTheDocument()
    expect(saveButton()).toBeEnabled()
  })

  it('prompt をキャンセルすると変わらず、不正な金額なら alert を出して変わらない', async () => {
    const promptSpy = vi.spyOn(window, 'prompt').mockReturnValue(null)
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {})
    await renderLoaded()
    const section = screen.getByRole('heading', { name: '関東' }).closest('section') as HTMLElement
    fireEvent.click(within(section).getByRole('button', { name: /まとめて/ }))
    expect(input('東京都')).toHaveValue('1000')
    expect(alertSpy).not.toHaveBeenCalled()
    promptSpy.mockReturnValue('100001')
    fireEvent.click(within(section).getByRole('button', { name: /まとめて/ }))
    expect(alertSpy).toHaveBeenCalledWith('100,000 円以下で入力してください')
    expect(input('東京都')).toHaveValue('1000')
  })

  it('PUT の本文に GET で受け取った version が入り、成功後に返ってきた version で次の保存ができる', async () => {
    vi.mocked(api.shipping.listRates).mockResolvedValue({ rates: RATES, version: 'v1' })
    vi.mocked(api.shipping.saveRates)
      .mockResolvedValueOnce({ rates: RATES.map((r) => (r.prefecture === '東京都' ? { ...r, fee: 1500 } : r)), version: 'v2' })
      .mockResolvedValueOnce({ rates: RATES.map((r) => (r.prefecture === '東京都' ? { ...r, fee: 1600 } : r)), version: 'v3' })
    await renderLoaded()
    fireEvent.change(input('東京都'), { target: { value: '1500' } })
    fireEvent.click(saveButton())
    await screen.findByText('保存しました')
    expect(vi.mocked(api.shipping.saveRates).mock.calls[0][0].version).toBe('v1')
    // 2 回目は保存で返ってきた版を使う（読み直しは不要）
    fireEvent.change(input('東京都'), { target: { value: '1600' } })
    fireEvent.click(saveButton())
    await waitFor(() => expect(api.shipping.saveRates).toHaveBeenCalledTimes(2))
    expect(vi.mocked(api.shipping.saveRates).mock.calls[1][0].version).toBe('v2')
    expect(api.shipping.listRates).toHaveBeenCalledTimes(1)
  })

  it('保存が 409 で失敗すると detail と再読み込みボタンが出て、押すと最新を読み直して入力が置き換わる', async () => {
    const detail = '他の画面で送料が変更されています。再読み込みしてから、もう一度変更してください。'
    vi.mocked(api.shipping.saveRates).mockRejectedValue(new ApiError(409, '409', detail))
    await renderLoaded()
    fireEvent.change(input('東京都'), { target: { value: '1500' } })
    fireEvent.click(saveButton())
    expect(await screen.findByRole('alert')).toHaveTextContent(detail)
    const reload = screen.getByRole('button', { name: '再読み込み' })
    // 最新（他の画面で東京都が 1800 円に変更済み）を読み直す
    vi.mocked(api.shipping.listRates).mockResolvedValue({ rates: RATES.map((r) => (r.prefecture === '東京都' ? { ...r, fee: 1800 } : r)), version: 'v9' })
    fireEvent.click(reload)
    await waitFor(() => expect(input('東京都')).toHaveValue('1800'))
    expect(api.shipping.listRates).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('button', { name: '再読み込み' })).not.toBeInTheDocument()
  })

  it('他のエラー（500）では再読み込みボタンは出ない', async () => {
    vi.mocked(api.shipping.saveRates).mockRejectedValue(new ApiError(500, '500', '送料を保存できませんでした'))
    await renderLoaded()
    fireEvent.change(input('東京都'), { target: { value: '1500' } })
    fireEvent.click(saveButton())
    await screen.findByRole('alert')
    expect(screen.queryByRole('button', { name: '再読み込み' })).not.toBeInTheDocument()
  })

  it('保存中は個別の金額欄・一括ボタン・保存ボタンが無効になり、終わると戻る', async () => {
    let finish: (v: { rates: typeof RATES; version: string }) => void = () => {}
    vi.mocked(api.shipping.saveRates).mockReturnValue(new Promise((resolve) => { finish = resolve }))
    await renderLoaded()
    fireEvent.change(input('東京都'), { target: { value: '1500' } })
    fireEvent.click(saveButton())
    await waitFor(() => expect(input('大阪府')).toBeDisabled())
    expect(input('東京都')).toBeDisabled()
    expect(screen.getByRole('button', { name: '東北をまとめて同じ金額にする' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '保存中...' })).toBeDisabled()
    finish({ rates: RATES, version: 'v2' })
    await waitFor(() => expect(input('大阪府')).toBeEnabled())
  })

  it('読み込みが 503 のときはエラーと再読み込みボタンが出て、表は出ない', async () => {
    vi.mocked(api.shipping.listRates).mockRejectedValueOnce(new ApiError(503, '503', '送料を読み込めませんでした。時間をおいて、もう一度お試しください。'))
    render(<ShippingRates />)
    expect(await screen.findByRole('alert')).toHaveTextContent('送料を読み込めませんでした。時間をおいて、もう一度お試しください。')
    expect(screen.queryByLabelText('北海道')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '再読み込み' })).toBeInTheDocument()
  })
})
