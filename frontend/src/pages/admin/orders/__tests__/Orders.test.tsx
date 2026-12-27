/**
 * 管理画面の注文管理（pages/admin/orders/Orders.tsx）の主要な表示・操作・失敗のテスト
 * - 注文一覧の読み込み成功・失敗・0 件
 * - 注文詳細の取得成功・失敗
 * - ステータス変更と発送情報の保存、失敗時の表示保持、処理中の二重送信防止
 * api.orders はモックにして本番には接続しない
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { api, ApiError, type Order, type OrderDetail } from '../../../../lib/api/api'
import AdminOrders from '../Orders'

// 注文管理で使うAPIだけを置き換え、ApiErrorなどの共有実装はそのまま使う
vi.mock('../../../../lib/api/api', async (importActual) => {
  const actual = await importActual<typeof import('../../../../lib/api/api')>()
  return {
    ...actual,
    api: {
      orders: {
        list: vi.fn(),
        get: vi.fn(),
        updateStatus: vi.fn(),
        notifyCodShipping: vi.fn(),
      },
    },
  }
})

/** 注文一覧に表示する支払済み注文 */
const ORDER: Order = {
  id: 'order-1', customer_name: '山田 花子', customer_email: 'hanako@example.com', customer_phone: '090-1234-5678',
  postal_code: '150-0001', prefecture: '東京都', city: '渋谷区', address_line1: '神宮前1-1-1', address_line2: null,
  note: null, subtotal: 3800, shipping_fee: 800, total: 4600, status: 'paid', square_payment_id: 'sq-pay-1',
  carrier: null, tracking_number: null, created_at: '2026-10-28T03:00:00Z',
}

/** 明細・配送情報を含む注文詳細 */
const DETAIL: OrderDetail = {
  ...ORDER,
  items: [{ id: 'item-1', order_id: ORDER.id, product_id: 'product-1', product_name: '植木鉢 S', price: 3800, quantity: 1 }],
}

/** 発送完了後にAPIが返す一覧用注文 */
const SHIPPED_ORDER: Order = {
  ...ORDER, status: 'shipped', carrier: 'ヤマト運輸', tracking_number: '1234-5678',
}

/**
 * 注文管理画面を描画し、一覧データの読み込み完了まで待つ。
 * @returns 画面の描画と読み込みが完了したときに解決する Promise<void>
 */
async function renderOrders() {
  render(<AdminOrders />)
  await screen.findByRole('heading', { name: '注文管理' })
  await waitFor(() => expect(api.orders.list).toHaveBeenCalledTimes(1))
}

/**
 * 一覧に出ている注文のステータス選択欄を取得する。
 * @returns 注文の状態を選ぶ HTMLSelectElement
 */
const orderStatusSelect = () => screen.getByRole('combobox', { name: '山田 花子 様の注文のステータス' })

/**
 * 注文詳細モーダルを開く。
 * @returns 注文詳細ダイアログ要素を取得する Promise
 */
async function openOrderDetail() {
  await renderOrders()
  fireEvent.click(await screen.findByRole('button', { name: '詳細' }))
  return screen.findByRole('dialog', { name: '注文詳細' })
}

/**
 * 一覧から発送情報の入力モーダルを開く。
 * @returns 発送情報ダイアログ要素を取得する Promise
 */
async function openShippingModal() {
  await renderOrders()
  fireEvent.change(orderStatusSelect(), { target: { value: 'shipped' } })
  return screen.findByRole('dialog', { name: '発送情報の入力' })
}

beforeEach(() => {
  vi.mocked(api.orders.list).mockReset().mockResolvedValue([ORDER])
  vi.mocked(api.orders.get).mockReset().mockResolvedValue(DETAIL)
  vi.mocked(api.orders.updateStatus).mockReset()
})

describe('管理画面の注文一覧', () => {
  it('一覧の取得に成功すると注文の名前・都道府県・合計・状態を表示する', async () => {
    await renderOrders()

    expect(screen.getByText('山田 花子')).toBeInTheDocument()
    expect(screen.getByText('東京都')).toBeInTheDocument()
    expect(screen.getByText('¥4,600')).toBeInTheDocument()
    expect(orderStatusSelect()).toHaveValue('paid')
  })

  it('イベント受け取りで住所が空の注文は、都道府県の列に「イベント受け取り（住所なし）」と出る', async () => {
    vi.mocked(api.orders.list).mockResolvedValue([{ ...ORDER, delivery_method: 'event', postal_code: '', prefecture: '', city: '', address_line1: '' }])
    await renderOrders()
    expect(screen.getByText('イベント受け取り（住所なし）')).toBeInTheDocument()
  })

  it('イベント受け取りでも住所がある注文は、都道府県をそのまま出す', async () => {
    vi.mocked(api.orders.list).mockResolvedValue([{ ...ORDER, delivery_method: 'event' }])
    await renderOrders()
    expect(screen.getByText('東京都')).toBeInTheDocument()
    expect(screen.queryByText('イベント受け取り（住所なし）')).toBeNull()
  })

  it('一覧が0件なら「注文がありません。」を表示する', async () => {
    vi.mocked(api.orders.list).mockResolvedValue([])
    render(<AdminOrders />)

    expect(await screen.findByText('注文がありません。')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('一覧の取得に失敗するとエラーを表示する', async () => {
    vi.mocked(api.orders.list).mockRejectedValue(new ApiError(500, '500 Internal Server Error', null))
    render(<AdminOrders />)

    expect(await screen.findByRole('alert')).toHaveTextContent('注文の読み込みに失敗しました（500 Internal Server Error）')
    // 既知の問題: 読み込み失敗時にも0件表示が併記される。現行UIは変えず、エラー表示を回帰確認する。
    expect(screen.getByText('注文がありません。')).toBeInTheDocument()
    expect(screen.queryByText('読み込み中...')).toBeNull()
  })
})

/** 引換番号の検索用: イベント受け取り（新 6 文字）・イベント受け取り（古い 16 文字）・通常発送の 3 件 */
const EVENT_ORDER: Order = { ...ORDER, id: 'order-ev', customer_name: '鈴木 一郎', delivery_method: 'event', pickup_code: 'K7M2QX' }
const OLD_EVENT_ORDER: Order = { ...ORDER, id: 'order-old', customer_name: '佐藤 次郎', delivery_method: 'event', pickup_code: 'ABCD1234EFGH5678' }
const SHIP_ORDER: Order = { ...ORDER, id: 'order-ship', customer_name: '山田 花子', delivery_method: 'standard', pickup_code: null }

describe('管理画面の注文一覧: 引換番号で探す', () => {
  beforeEach(() => {
    vi.mocked(api.orders.list).mockResolvedValue([EVENT_ORDER, OLD_EVENT_ORDER, SHIP_ORDER])
  })

  it('FE-ADO-19: 入力がないときは全件が出て、件数は出ない', async () => {
    await renderOrders()
    expect(screen.getByText('鈴木 一郎')).toBeInTheDocument()
    expect(screen.getByText('佐藤 次郎')).toBeInTheDocument()
    expect(screen.getByText('山田 花子')).toBeInTheDocument()
    expect(screen.queryByText(/^\d+ 件$/)).toBeNull()
  })

  it('FE-ADO-20: 番号を入力すると該当の注文だけが出て、件数が出る', async () => {
    await renderOrders()
    fireEvent.change(screen.getByLabelText('引換番号で探す'), { target: { value: 'K7M2QX' } })
    expect(screen.getByText('鈴木 一郎')).toBeInTheDocument()
    expect(screen.queryByText('佐藤 次郎')).toBeNull()
    expect(screen.queryByText('山田 花子')).toBeNull()
    expect(screen.getByText('1 件')).toBeInTheDocument()
  })

  it('FE-ADO-21: 小文字・途中の空白があっても合い、古い 16 文字の番号にも部分一致する', async () => {
    await renderOrders()
    const input = screen.getByLabelText('引換番号で探す')
    fireEvent.change(input, { target: { value: ' k7 m2 ' } })
    expect(screen.getByText('鈴木 一郎')).toBeInTheDocument()
    fireEvent.change(input, { target: { value: 'efgh56' } })
    expect(screen.getByText('佐藤 次郎')).toBeInTheDocument()
    expect(screen.queryByText('鈴木 一郎')).toBeNull()
  })

  it('FE-ADO-22: 該当がないときは「該当する注文がありません。」と 0 件が出る', async () => {
    await renderOrders()
    fireEvent.change(screen.getByLabelText('引換番号で探す'), { target: { value: 'ZZZZZZ' } })
    expect(screen.getByText('該当する注文がありません。')).toBeInTheDocument()
    expect(screen.queryByText('注文がありません。')).toBeNull()
    expect(screen.getByText('0 件')).toBeInTheDocument()
  })

  it('FE-ADO-23: 入力を消すと全件に戻り、件数も消える', async () => {
    await renderOrders()
    const input = screen.getByLabelText('引換番号で探す')
    fireEvent.change(input, { target: { value: 'ZZZZZZ' } })
    fireEvent.change(input, { target: { value: '' } })
    expect(screen.getByText('鈴木 一郎')).toBeInTheDocument()
    expect(screen.getByText('佐藤 次郎')).toBeInTheDocument()
    expect(screen.getByText('山田 花子')).toBeInTheDocument()
    expect(screen.queryByText(/^\d+ 件$/)).toBeNull()
    expect(screen.queryByText('該当する注文がありません。')).toBeNull()
  })

  it('FE-ADO-24: 注文が 0 件で検索していないときは、従来どおり「注文がありません。」が出る', async () => {
    vi.mocked(api.orders.list).mockResolvedValue([])
    render(<AdminOrders />)
    expect(await screen.findByText('注文がありません。')).toBeInTheDocument()
    expect(screen.queryByText('該当する注文がありません。')).toBeNull()
  })

  it('FE-ADO-25: 「引換番号」の列に、イベント受け取りの注文だけ番号が出て、通常発送は空欄になる', async () => {
    await renderOrders()
    expect(screen.getByRole('columnheader', { name: '引換番号' })).toBeInTheDocument()
    const cell = (name: string) => screen.getByText(name).closest('tr')!.querySelector('td[data-label="引換番号"]')!
    expect(cell('鈴木 一郎')).toHaveTextContent('K7M2QX')
    expect(cell('佐藤 次郎')).toHaveTextContent('ABCD1234EFGH5678')
    expect(cell('山田 花子').textContent).toBe('')
  })

  it('FE-ADO-26: 絞り込んだ状態でも、詳細モーダルが開き該当の注文を取得する', async () => {
    vi.mocked(api.orders.get).mockResolvedValue({ ...EVENT_ORDER, items: [] } as OrderDetail)
    await renderOrders()
    fireEvent.change(screen.getByLabelText('引換番号で探す'), { target: { value: 'k7m2qx' } })
    // 詳細: 絞り込み後の 1 件だけに「詳細」ボタンがある
    fireEvent.click(await screen.findByRole('button', { name: '詳細' }))
    await screen.findByRole('dialog', { name: '注文詳細' })
    expect(api.orders.get).toHaveBeenCalledWith('order-ev')
  })
})

describe('管理画面の注文詳細', () => {
  it('詳細の取得に成功すると顧客情報・注文内容・金額を表示し、閉じると一覧に戻る', async () => {
    const dialog = await openOrderDetail()

    expect(api.orders.get).toHaveBeenCalledWith(ORDER.id)
    expect(within(await dialog).getByText('hanako@example.com')).toBeInTheDocument()
    expect(screen.getByText('植木鉢 S × 1')).toBeInTheDocument()
    expect(screen.getByText('小計: ¥3,800')).toBeInTheDocument()
    expect(screen.getByText('送料: ¥800')).toBeInTheDocument()
    expect(screen.getByText('合計: ¥4,600')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '閉じる' }))
    expect(screen.queryByRole('dialog', { name: '注文詳細' })).toBeNull()
  })

  it('詳細の取得に失敗するとエラーを表示し、誤った詳細モーダルを開かない', async () => {
    vi.mocked(api.orders.get).mockRejectedValue(new ApiError(500, '詳細を取得できません', null))
    await renderOrders()
    fireEvent.click(screen.getByRole('button', { name: '詳細' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('注文の詳細の取得に失敗しました（詳細を取得できません）')
    expect(screen.queryByRole('dialog', { name: '注文詳細' })).toBeNull()
  })
})

describe('管理画面の注文ステータス変更', () => {
  it('ステータス更新に成功すると一覧と開いている詳細の両方へ反映する', async () => {
    vi.mocked(api.orders.updateStatus).mockResolvedValue({ ...ORDER, status: 'delivered' })
    const dialog = await openOrderDetail()
    fireEvent.click(within(await dialog).getByRole('button', { name: '配達完了' }))

    await waitFor(() => expect(api.orders.updateStatus).toHaveBeenCalledWith(ORDER.id, 'delivered'))
    await waitFor(() => expect(orderStatusSelect()).toHaveValue('delivered'))
    expect(within(await screen.findByRole('dialog', { name: '注文詳細' })).getByRole('button', { name: '配達完了' })).toBeDisabled()
  })

  it('ステータス更新に失敗すると元の状態を保ち、理由と再操作できる状態を表示する', async () => {
    vi.mocked(api.orders.updateStatus).mockRejectedValue(new ApiError(409, '状態を変更できません', null))
    const dialog = await openOrderDetail()
    fireEvent.click(within(await dialog).getByRole('button', { name: '配達完了' }))

    // 詳細には「日付の記録」の読み込み失敗など、ほかの alert も出うるので、文言で探す
    expect(await screen.findByText('ステータスの変更に失敗しました。元の状態のままです（状態を変更できません）')).toBeInTheDocument()
    expect(orderStatusSelect()).toHaveValue('paid')
    expect(within(await screen.findByRole('dialog', { name: '注文詳細' })).getByRole('button', { name: '配達完了' })).toBeEnabled()
  })
})

describe('管理画面の発送情報', () => {
  it('キャンセルすると発送APIを呼ばず、注文の状態を変更しない', async () => {
    const dialog = await openShippingModal()
    fireEvent.click(within(await dialog).getByRole('button', { name: 'キャンセル' }))

    expect(screen.queryByRole('dialog', { name: '発送情報の入力' })).toBeNull()
    expect(api.orders.updateStatus).not.toHaveBeenCalled()
    expect(orderStatusSelect()).toHaveValue('paid')
  })

  it('追跡番号を入力すると配送会社・番号を送信し、一覧の注文を発送済みに更新する', async () => {
    vi.mocked(api.orders.updateStatus).mockResolvedValue(SHIPPED_ORDER)
    const dialog = await openShippingModal()
    fireEvent.change(within(await dialog).getByLabelText('配送会社'), { target: { value: '佐川急便' } })
    fireEvent.change(within(await dialog).getByLabelText('お問い合わせ番号 1（任意）'), { target: { value: '1234-5678' } })
    fireEvent.click(within(await dialog).getByRole('button', { name: '発送済みにする' }))

    await waitFor(() => expect(api.orders.updateStatus).toHaveBeenCalledWith(ORDER.id, 'shipped', '佐川急便', ['1234-5678']))
    await waitFor(() => expect(orderStatusSelect()).toHaveValue('shipped'))
    expect(screen.queryByRole('dialog', { name: '発送情報の入力' })).toBeNull()
  })

  it('追跡番号が空なら任意値を省略して発送を確定する', async () => {
    vi.mocked(api.orders.updateStatus).mockResolvedValue(SHIPPED_ORDER)
    const dialog = await openShippingModal()
    fireEvent.click(within(await dialog).getByRole('button', { name: '発送済みにする' }))

    await waitFor(() => expect(api.orders.updateStatus).toHaveBeenCalledWith(ORDER.id, 'shipped', 'ヤマト運輸', undefined))
    await waitFor(() => expect(orderStatusSelect()).toHaveValue('shipped'))
  })

  it('発送に失敗するとモーダルと入力を保ち、再試行できる', async () => {
    vi.mocked(api.orders.updateStatus)
      .mockRejectedValueOnce(new ApiError(500, '発送通知を送信できません', null))
      .mockResolvedValueOnce(SHIPPED_ORDER)
    const dialog = await openShippingModal()
    fireEvent.change(within(await dialog).getByLabelText('配送会社'), { target: { value: '日本郵便（ゆうパック）' } })
    fireEvent.change(within(await dialog).getByLabelText('お問い合わせ番号 1（任意）'), { target: { value: 'JP-001' } })
    // 1. 初回の失敗後も入力を保ち、再送信できる状態であることを確認する。
    fireEvent.click(within(await dialog).getByRole('button', { name: '発送済みにする' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('発送済みへの変更に失敗しました（発送通知を送信できません）')
    expect(screen.getByRole('dialog', { name: '発送情報の入力' })).toBeInTheDocument()
    expect(screen.getByLabelText('配送会社')).toHaveValue('日本郵便（ゆうパック）')
    expect(screen.getByLabelText('お問い合わせ番号 1（任意）')).toHaveValue('JP-001')
    expect(screen.getByRole('button', { name: '発送済みにする' })).toBeEnabled()

    // 2. 同じ内容で再試行し、成功後にモーダルが閉じることを確認する。
    fireEvent.click(screen.getByRole('button', { name: '発送済みにする' }))
    await waitFor(() => expect(api.orders.updateStatus).toHaveBeenCalledTimes(2))
    expect(api.orders.updateStatus).toHaveBeenLastCalledWith(ORDER.id, 'shipped', '日本郵便（ゆうパック）', ['JP-001'])
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '発送情報の入力' })).toBeNull())
  })

  it('番号を追加して複数口を入力すると、空欄を除いた番号の配列を送る', async () => {
    vi.mocked(api.orders.updateStatus).mockResolvedValue(SHIPPED_ORDER)
    const dialog = await openShippingModal()
    fireEvent.change(within(await dialog).getByLabelText('お問い合わせ番号 1（任意）'), { target: { value: ' A-1 ' } })
    fireEvent.click(within(await dialog).getByRole('button', { name: '番号を追加' }))
    fireEvent.click(within(await dialog).getByRole('button', { name: '番号を追加' }))
    fireEvent.change(within(await dialog).getByLabelText('お問い合わせ番号 3'), { target: { value: 'C-3' } })
    // 2 つ目は空欄のまま送る
    fireEvent.click(within(await dialog).getByRole('button', { name: '発送済みにする' }))
    await waitFor(() => expect(api.orders.updateStatus).toHaveBeenCalledWith(ORDER.id, 'shipped', 'ヤマト運輸', ['A-1', 'C-3']))
  })

  it('サーバーが 422（追跡番号は 10 件まで）を返すと、その文言を画面に出す', async () => {
    vi.mocked(api.orders.updateStatus).mockRejectedValueOnce(
      new ApiError(422, 'x', [{ msg: 'Value error, 追跡番号は 10 件までです' }]),
    )
    const dialog = await openShippingModal()
    fireEvent.change(within(await dialog).getByLabelText('お問い合わせ番号 1（任意）'), { target: { value: 'A' } })
    fireEvent.click(within(await dialog).getByRole('button', { name: '発送済みにする' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('追跡番号は 10 件までです')
  })

  it('発送処理中は確定ボタンを無効にして二重送信しない', async () => {
    let finishUpdate: ((order: Order) => void) | undefined
    vi.mocked(api.orders.updateStatus).mockImplementationOnce(() => new Promise((resolve) => {
      finishUpdate = resolve
    }))
    const dialog = await openShippingModal()
    const submit = within(await dialog).getByRole('button', { name: '発送済みにする' })
    // 1. 非同期の発送処理を開始し、処理中表示とボタン無効化を確認する。
    fireEvent.click(submit)

    const pendingButton = screen.getByRole('button', { name: '処理中...' })
    expect(pendingButton).toBeDisabled()
    fireEvent.click(pendingButton)
    expect(api.orders.updateStatus).toHaveBeenCalledTimes(1)

    // 2. 保留中の API 応答を完了させ、成功後のモーダル終了を確認する。
    finishUpdate?.(SHIPPED_ORDER)
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '発送情報の入力' })).toBeNull())
  })
})


describe('着払い送料の通知状態', () => {
  it('送信結果が未確定なら通知済みと表示せず再送を防ぐ', async () => {
    vi.mocked(api.orders.get).mockResolvedValue({ ...DETAIL, status: 'shipped', delivery_method: 'combined', cod_notification_state: 'sending', cod_shipping_fee: 1250 })
    const dialog = await openOrderDetail()
    expect(within(dialog).getByRole('alert')).toHaveTextContent('送信結果の確認が必要')
    expect(within(dialog).queryByText(/通知済み/)).toBeNull()
    expect(within(dialog).getByRole('button', { name: '着払い送料を通知' })).toBeDisabled()
  })

  it('送信済みなら金額を表示して再送を防ぐ', async () => {
    vi.mocked(api.orders.get).mockResolvedValue({ ...DETAIL, status: 'shipped', delivery_method: 'combined', cod_notification_state: 'sent', cod_shipping_fee: 1250 })
    const dialog = await openOrderDetail()
    expect(within(dialog).getByText('通知済み: ¥1,250')).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: '着払い送料を通知' })).toBeDisabled()
  })
})

describe('URL の ?order= で注文詳細を開く（会員詳細の「注文詳細」から来たとき）', () => {
  /** 形の正しい注文 ID（UUID） */
  const UUID = 'a1b2c3d4-0000-4000-8000-000000000001'

  afterEach(() => {
    // ほかのテストに影響しないよう URL を戻す
    window.history.replaceState({}, '', '/')
  })

  it('FE-MB-ORD-01 UUID の形なら、開いたときにその注文の詳細を取得して詳細のモーダルを開く', async () => {
    window.history.replaceState({}, '', `/admin/orders?order=${UUID}`)
    render(<AdminOrders />)
    expect(await screen.findByRole('dialog', { name: '注文詳細' })).toBeInTheDocument()
    expect(api.orders.get).toHaveBeenCalledWith(UUID)
  })

  it('FE-MB-ORD-02 大文字の UUID も受け付ける', async () => {
    window.history.replaceState({}, '', `/admin/orders?order=${UUID.toUpperCase()}`)
    render(<AdminOrders />)
    await screen.findByRole('dialog', { name: '注文詳細' })
    expect(api.orders.get).toHaveBeenCalledWith(UUID.toUpperCase())
  })

  it.each([
    ['パスの区切りを含む値', '../members/me'],
    ['エンコードした区切りを含む値', '%2E%2E%2Fmembers%2Fme'],
    ['UUID でない値', 'order-1'],
    ['UUID の後ろに余分な文字', `${UUID}/x`],
    ['空', ''],
  ])('FE-MB-ORD-03 %s（%s）は受け付けず、詳細を取得しない（管理のトークンで別の API を呼ばない）', async (_label, value) => {
    window.history.replaceState({}, '', `/admin/orders?order=${value}`)
    await renderOrders()
    await act(async () => {})
    expect(api.orders.get).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog', { name: '注文詳細' })).toBeNull()
  })

  it('FE-MB-ORD-04 ?order= が無ければ詳細を開かない', async () => {
    window.history.replaceState({}, '', '/admin/orders')
    await renderOrders()
    expect(api.orders.get).not.toHaveBeenCalled()
  })
})
