/**
 * 管理画面の送料設定（pages/admin/shipping/ShippingRates.tsx）のテスト
 * - 発送サイズ（60〜200）のタブが並び、表示中のサイズの 47 都道府県が地域の見出し付きで表示される
 * - タブを切り替えると別のサイズの値が出て、未保存の入力はタブを行き来しても残る
 * - 変更したサイズ・誤りのあるサイズのタブに印が付く
 * - 値を変えると保存でき、空・小数・100001 はその行にエラーが出て保存ボタンが無効になる（別のサイズの誤りでも無効）
 * - 保存で PUT が 376 件（サイズ × 都道府県）と version の本文で呼ばれ「保存しました」が出る
 * - 409・422・500 のエラーが日本語で出る・読み込み失敗で再読み込みできる
 * - 未保存の変更があると（どのサイズでも）移動時に確認が出る
 * - 「地域をまとめて同じ金額にする」で window.prompt の値が、表示中のサイズの地域の行だけに入る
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
/** 発送サイズ（小さい順） */
const SIZES = [60, 80, 100, 120, 140, 160, 180, 200]

/**
 * 全サイズ × 47 都道府県（376 件）の送料表を作る
 * @param feeOf - (サイズ, 都道府県) から送料を決める関数。既定は「サイズ × 10 円」（60 サイズは 600 円、80 サイズは 800 円）
 * @returns 送料の一覧（サイズ昇順・北から順）
 */
const makeRates = (feeOf: (size: number, pref: string) => number = (size) => size * 10) =>
  SIZES.flatMap((size) => PREFS.map((prefecture) => ({ size, prefecture, fee: feeOf(size, prefecture) })))

/** 既定の送料表（60 サイズは全国 600 円、80 サイズは全国 800 円、…） */
const RATES = makeRates()

/**
 * 送料表の GET / PUT の応答の形にする
 * @param rates - 送料の一覧
 * @param version - 版
 * @returns 応答
 */
const resp = (rates: typeof RATES, version: string) => ({ sizes: SIZES, rates, version })

/**
 * 指定サイズ・都道府県の金額を変えた送料表を返す
 * @param size - 発送サイズ
 * @param pref - 都道府県名
 * @param fee - 新しい送料
 * @returns 変更後の送料表
 */
const withFee = (size: number, pref: string, fee: number) => RATES.map((r) => (r.size === size && r.prefecture === pref ? { ...r, fee } : r))

/**
 * サイズのタブを取り出す（名前は「60 サイズ」で始まる。印があると後ろに説明が付く）
 * @param size - 発送サイズ
 * @returns タブのボタン
 */
const tab = (size: number) => screen.getByRole('tab', { name: new RegExp(`^${size} サイズ`) })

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
    vi.mocked(api.shipping.listRates).mockResolvedValue(resp(RATES, 'v1'))
    document.title = ''
  })
  afterEach(() => { vi.restoreAllMocks() })

  it('8 サイズのタブが並び、60 サイズが選ばれて 47 都道府県が地域の見出し付きで表示され、誤りの表示は無い', async () => {
    await renderLoaded()
    // 1. タブ
    expect(screen.getAllByRole('tab')).toHaveLength(8)
    expect(tab(60)).toHaveAttribute('aria-selected', 'true')
    expect(tab(80)).toHaveAttribute('aria-selected', 'false')
    // 2. 表示中のサイズの 47 都道府県と地域の見出し
    for (const name of ['北海道', '東北', '関東', '中部', '近畿', '中国', '四国', '九州沖縄']) {
      expect(screen.getByRole('heading', { name })).toBeInTheDocument()
    }
    expect(screen.getAllByRole('textbox')).toHaveLength(47)
    expect(input('東京都')).toHaveValue('600')
    expect(input('沖縄県')).toHaveValue('600')
    expect(screen.queryByText(/入力に誤りがあるため保存できません/)).not.toBeInTheDocument()
    expect(screen.queryByTestId('size-tab-mark-60')).not.toBeInTheDocument()
  })

  it('一辺の長さの上限（170cm・輸送状態に定めがある荷物は 100cm）の注記が出る', async () => {
    await renderLoaded()
    expect(await screen.findByText(/一辺の長さは 170cm までです/)).toBeInTheDocument()
    expect(screen.getByText(/一辺 100cm までです/)).toBeInTheDocument()
  })

  it('タブを切り替えると、そのサイズの金額が表示される', async () => {
    await renderLoaded()
    fireEvent.click(tab(80))
    expect(tab(80)).toHaveAttribute('aria-selected', 'true')
    expect(tab(60)).toHaveAttribute('aria-selected', 'false')
    expect(input('東京都')).toHaveValue('800')
    fireEvent.click(tab(200))
    expect(input('東京都')).toHaveValue('2000')
    expect(screen.getAllByRole('textbox')).toHaveLength(47)
  })

  it('タブを切り替えても未保存の入力は残り、変更したサイズのタブにだけ印が付く', async () => {
    await renderLoaded()
    // 1. 60 サイズを変えると 60 のタブに印、他のサイズには無い
    fireEvent.change(input('東京都'), { target: { value: '1500' } })
    expect(screen.getByTestId('size-tab-mark-60')).toBeInTheDocument()
    expect(tab(60)).toHaveAccessibleName('60 サイズ（未保存の変更あり）')
    expect(screen.queryByTestId('size-tab-mark-80')).not.toBeInTheDocument()
    // 2. 別のサイズへ移っても、戻ると入力が残っている
    fireEvent.click(tab(80))
    expect(input('東京都')).toHaveValue('800')
    fireEvent.click(tab(60))
    expect(input('東京都')).toHaveValue('1500')
    // 3. 元の値に戻すと印が消える
    fireEvent.change(input('東京都'), { target: { value: '600' } })
    expect(screen.queryByTestId('size-tab-mark-60')).not.toBeInTheDocument()
    expect(tab(60)).toHaveAccessibleName('60 サイズ')
  })

  it('値を変えて保存すると、PUT が 376 件（サイズ × 都道府県）と version の本文で呼ばれ「保存しました」が出る', async () => {
    vi.mocked(api.shipping.saveRates).mockResolvedValue(resp(withFee(60, '東京都', 1500), 'v2'))
    await renderLoaded()
    fireEvent.change(input('東京都'), { target: { value: '1500' } })
    fireEvent.click(saveButton())
    expect(await screen.findByRole('status')).toHaveTextContent('保存しました')
    expect(api.shipping.saveRates).toHaveBeenCalledTimes(1)
    const body = vi.mocked(api.shipping.saveRates).mock.calls[0][0]
    expect(body.version).toBe('v1')
    expect(body.rates).toHaveLength(376)
    expect(new Set(body.rates.map((r) => `${r.size}/${r.prefecture}`)).size).toBe(376)
    expect(body.rates.find((r) => r.size === 60 && r.prefecture === '東京都')).toEqual({ size: 60, prefecture: '東京都', fee: 1500 })
    // 変えていない別サイズの同じ都道府県は元のまま
    expect(body.rates.find((r) => r.size === 80 && r.prefecture === '東京都')).toEqual({ size: 80, prefecture: '東京都', fee: 800 })
    expect(body.rates.every((r) => typeof r.fee === 'number')).toBe(true)
    expect(new Set(body.rates.map((r) => r.size))).toEqual(new Set(SIZES))
    expect(input('東京都')).toHaveValue('1500')
    // 保存したので印も消える
    expect(screen.queryByTestId('size-tab-mark-60')).not.toBeInTheDocument()
  })

  it('別のサイズのタブで変えた値も、まとめて 1 回の PUT に入る', async () => {
    vi.mocked(api.shipping.saveRates).mockResolvedValue(resp(RATES, 'v2'))
    await renderLoaded()
    fireEvent.change(input('東京都'), { target: { value: '1500' } })
    fireEvent.click(tab(200))
    fireEvent.change(input('沖縄県'), { target: { value: '9000' } })
    expect(screen.getByTestId('size-tab-mark-60')).toBeInTheDocument()
    expect(screen.getByTestId('size-tab-mark-200')).toBeInTheDocument()
    fireEvent.click(saveButton())
    await waitFor(() => expect(api.shipping.saveRates).toHaveBeenCalledTimes(1))
    const rates = vi.mocked(api.shipping.saveRates).mock.calls[0][0].rates
    expect(rates.find((r) => r.size === 60 && r.prefecture === '東京都')?.fee).toBe(1500)
    expect(rates.find((r) => r.size === 200 && r.prefecture === '沖縄県')?.fee).toBe(9000)
  })

  it('境界値の 0 と 100000 は保存できる', async () => {
    vi.mocked(api.shipping.saveRates).mockResolvedValue(resp(RATES, 'v1'))
    await renderLoaded()
    fireEvent.change(input('北海道'), { target: { value: '0' } })
    fireEvent.change(input('沖縄県'), { target: { value: '100000' } })
    expect(saveButton()).toBeEnabled()
    fireEvent.click(saveButton())
    await waitFor(() => expect(api.shipping.saveRates).toHaveBeenCalledTimes(1))
    const rates = vi.mocked(api.shipping.saveRates).mock.calls[0][0].rates
    expect(rates.find((r) => r.size === 60 && r.prefecture === '北海道')?.fee).toBe(0)
    expect(rates.find((r) => r.size === 60 && r.prefecture === '沖縄県')?.fee).toBe(100000)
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
    expect(screen.getByText('入力に誤りがあるため保存できません（60 サイズ）')).toBeInTheDocument()
    expect(saveButton()).toBeDisabled()
    fireEvent.click(saveButton())
    expect(api.shipping.saveRates).not.toHaveBeenCalled()
    // 直すとエラーが消えて保存できる
    fireEvent.change(input('東京都'), { target: { value: '1200' } })
    expect(saveButton()).toBeEnabled()
  })

  it('別のサイズの入力が誤りのときは、そのサイズのタブに赤い印が付き、ほかのサイズを見ていても保存できない', async () => {
    await renderLoaded()
    fireEvent.click(tab(100))
    fireEvent.change(input('東京都'), { target: { value: 'abc' } })
    expect(tab(100)).toHaveAccessibleName('100 サイズ（入力に誤りあり）')
    expect(screen.getByTestId('size-tab-mark-100')).toBeInTheDocument()
    expect(tab(60)).toHaveAccessibleName('60 サイズ')
    // 60 サイズへ移っても、誤りのあるサイズが示されて保存は無効のまま
    fireEvent.click(tab(60))
    expect(screen.getByText('入力に誤りがあるため保存できません（100 サイズ）')).toBeInTheDocument()
    expect(saveButton()).toBeDisabled()
    expect(input('東京都')).not.toHaveAttribute('aria-invalid')
    // 直すと保存できる
    fireEvent.click(tab(100))
    fireEvent.change(input('東京都'), { target: { value: '1650' } })
    expect(saveButton()).toBeEnabled()
    expect(tab(100)).toHaveAccessibleName('100 サイズ（未保存の変更あり）')
  })

  it('422 で失敗すると、サーバーの日本語の理由が出て、入力は残る', async () => {
    vi.mocked(api.shipping.saveRates).mockRejectedValue(new ApiError(422, '422', '60 サイズ 東京都 の送料は 0 以上 100000 以下の整数で指定してください'))
    await renderLoaded()
    fireEvent.change(input('東京都'), { target: { value: '1500' } })
    fireEvent.click(saveButton())
    expect(await screen.findByRole('alert')).toHaveTextContent('保存できませんでした（60 サイズ 東京都 の送料は 0 以上 100000 以下の整数で指定してください）')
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
    expect(screen.queryAllByRole('tab')).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: '再読み込み' }))
    expect(await screen.findByLabelText('北海道')).toHaveValue('600')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('未保存の変更があると移動の確認が出て、保存したあとは出ない', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    vi.mocked(api.shipping.saveRates).mockResolvedValue(resp(withFee(60, '東京都', 1500), 'v2'))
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

  it('表示していない別のサイズの未保存の変更でも、移動の確認が出る', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    await renderLoaded()
    fireEvent.click(tab(140))
    fireEvent.change(input('東京都'), { target: { value: '2700' } })
    fireEvent.click(tab(60))
    fireEvent.click(screen.getByRole('button', { name: '移動' }))
    expect(confirmSpy).toHaveBeenCalledWith(UNSAVED_LEAVE_MESSAGE)
  })

  it('値を元に戻すと未保存ではなくなり、移動の確認が出ない', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    await renderLoaded()
    fireEvent.change(input('東京都'), { target: { value: '1500' } })
    fireEvent.change(input('東京都'), { target: { value: '600' } })
    fireEvent.click(screen.getByRole('button', { name: '移動' }))
    expect(confirmSpy).not.toHaveBeenCalled()
  })

  it('「地域をまとめて同じ金額にする」で prompt の金額が、表示中のサイズの地域の全行だけに入る', async () => {
    const promptSpy = vi.spyOn(window, 'prompt').mockReturnValue('1300')
    await renderLoaded()
    fireEvent.click(tab(80))
    fireEvent.click(screen.getByRole('button', { name: '東北をまとめて同じ金額にする' }))
    expect(promptSpy).toHaveBeenCalledTimes(1)
    // 聞く文言に表示中のサイズが入る
    expect(promptSpy.mock.calls[0][0]).toContain('80 サイズの東北')
    for (const p of ['青森県', '岩手県', '宮城県', '秋田県', '山形県', '福島県']) expect(input(p)).toHaveValue('1300')
    expect(input('東京都')).toHaveValue('800')
    expect(input('北海道')).toHaveValue('800')
    // 北海道は 1 件だけの地域なので一括ボタンは無い
    expect(screen.queryByRole('button', { name: '北海道をまとめて同じ金額にする' })).not.toBeInTheDocument()
    expect(saveButton()).toBeEnabled()
    // 80 サイズにだけ印が付き、60 サイズの東北は変わらない
    expect(screen.getByTestId('size-tab-mark-80')).toBeInTheDocument()
    expect(screen.queryByTestId('size-tab-mark-60')).not.toBeInTheDocument()
    fireEvent.click(tab(60))
    expect(input('青森県')).toHaveValue('600')
  })

  it('prompt をキャンセルすると変わらず、不正な金額なら alert を出して変わらない', async () => {
    const promptSpy = vi.spyOn(window, 'prompt').mockReturnValue(null)
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {})
    await renderLoaded()
    const section = screen.getByRole('heading', { name: '関東' }).closest('section') as HTMLElement
    fireEvent.click(within(section).getByRole('button', { name: /まとめて/ }))
    expect(input('東京都')).toHaveValue('600')
    expect(alertSpy).not.toHaveBeenCalled()
    promptSpy.mockReturnValue('100001')
    fireEvent.click(within(section).getByRole('button', { name: /まとめて/ }))
    expect(alertSpy).toHaveBeenCalledWith('100,000 円以下で入力してください')
    expect(input('東京都')).toHaveValue('600')
  })

  it('PUT の本文に GET で受け取った version が入り、成功後に返ってきた version で次の保存ができる', async () => {
    vi.mocked(api.shipping.listRates).mockResolvedValue(resp(RATES, 'v1'))
    vi.mocked(api.shipping.saveRates)
      .mockResolvedValueOnce(resp(withFee(60, '東京都', 1500), 'v2'))
      .mockResolvedValueOnce(resp(withFee(60, '東京都', 1600), 'v3'))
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
    // 最新（他の画面で 60 サイズの東京都が 1800 円に変更済み）を読み直す
    vi.mocked(api.shipping.listRates).mockResolvedValue(resp(withFee(60, '東京都', 1800), 'v9'))
    fireEvent.click(reload)
    await waitFor(() => expect(input('東京都')).toHaveValue('1800'))
    expect(api.shipping.listRates).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('button', { name: '再読み込み' })).not.toBeInTheDocument()
    // 再読み込みで未保存の印も消える
    expect(screen.queryByTestId('size-tab-mark-60')).not.toBeInTheDocument()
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
    let finish: (v: ReturnType<typeof resp>) => void = () => {}
    vi.mocked(api.shipping.saveRates).mockReturnValue(new Promise((resolve) => { finish = resolve }))
    await renderLoaded()
    fireEvent.change(input('東京都'), { target: { value: '1500' } })
    fireEvent.click(saveButton())
    await waitFor(() => expect(input('大阪府')).toBeDisabled())
    expect(input('東京都')).toBeDisabled()
    expect(screen.getByRole('button', { name: '東北をまとめて同じ金額にする' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '保存中...' })).toBeDisabled()
    finish(resp(RATES, 'v2'))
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
