// 送料のモックの API（都道府県の一覧・送料表・都道府県ごとの送料・管理画面の送料設定）を担当する
import { http, HttpResponse } from 'msw'
import { MOCK_INITIAL_FEES, MOCK_PREFECTURE_NAMES, MOCK_SHIPPING_SIZES, mockShippingRates, mockShippingVersion, saveMockShipping } from '../state'

/**
 * モックの送料の一覧から、サイズ・都道府県の送料を引く
 * @param size - 発送サイズ
 * @param prefecture - 都道府県名
 * @returns 送料（無ければ undefined）
 */
export function mockFeeOf(size: number, prefecture: string): number | undefined {
  return mockShippingRates.find((r) => r.size === size && r.prefecture === prefecture)?.fee
}

/** 送料のハンドラー */
export const shippingHandlers = [
  // 送料: 選べる都道府県の一覧
  http.get('/api/shipping/prefectures', () => {
    return HttpResponse.json(['東京都', '大阪府', '愛知県', '神奈川県', '埼玉県'])
  }),

  // 送料（旧）: 60 サイズの送料（互換のため残す。画面では使わない）
  http.get('/api/shipping/rate', ({ request }) => {
    /** 問い合わせられた都道府県 */
    const prefecture = new URL(request.url).searchParams.get('prefecture') ?? ''
    return HttpResponse.json({ fee: mockFeeOf(60, prefecture) ?? MOCK_INITIAL_FEES[60] })
  }),

  // 送料表（公開ページ用）: 全サイズ × 47 都道府県の送料とサイズの目安
  http.get('/api/shipping/table', () => {
    return HttpResponse.json({
      sizes: MOCK_SHIPPING_SIZES,
      rates: mockShippingRates,
      size_info: [[60, 2], [80, 5], [100, 10], [120, 15], [140, 20], [160, 25], [180, 30], [200, 30]].map(([size, maxKg]) => ({ size, max_edge_cm: size, max_kg: maxKg })),
    })
  }),

  // 送料: 都道府県の全サイズの送料（未対応の都道府県は 400）
  http.get('/api/shipping/fees', ({ request }) => {
    /** 問い合わせられた都道府県 */
    const prefecture = new URL(request.url).searchParams.get('prefecture') ?? ''
    if (!MOCK_PREFECTURE_NAMES.includes(prefecture)) {
      return HttpResponse.json({ detail: '未対応の都道府県です' }, { status: 400 })
    }
    /** サイズ（文字列）→ 送料の表 */
    const fees: Record<string, number> = {}
    for (const size of MOCK_SHIPPING_SIZES) fees[String(size)] = mockFeeOf(size, prefecture) ?? MOCK_INITIAL_FEES[size]
    return HttpResponse.json({ prefecture, fees })
  }),

  // 送料設定（管理画面）: 全サイズ × 47 都道府県の送料の取得
  http.get('/api/shipping/rates', () => {
    return HttpResponse.json({ sizes: MOCK_SHIPPING_SIZES, rates: mockShippingRates, version: mockShippingVersion })
  }),

  // 送料設定（管理画面）: 376 件すべての保存（過不足・重複・金額が不正なら 422、版が古ければ 409。保存後の一覧と新しい版を返す）
  http.put('/api/shipping/rates', async ({ request }) => {
    /** 画面から送られた送料の一覧 */
    const body = (await request.json()) as { rates?: { size: number; prefecture: string; fee: number }[]; version?: string }
    /** 保存しようとしている一覧 */
    const rates = body.rates ?? []
    // 1. 件数・金額の検証
    if (rates.length !== MOCK_SHIPPING_SIZES.length * 47 || rates.some((r) => !Number.isInteger(r.fee) || r.fee < 0 || r.fee > 100000)) {
      return HttpResponse.json({ detail: '送料は全サイズ・47 都道府県すべてを 0 円以上 100000 円以下の整数で指定してください' }, { status: 422 })
    }
    // 2. サイズと都道府県の組の重複・過不足の検証
    /** 送られた（サイズ, 都道府県）の組の集合 */
    const keys = new Set(rates.map((r) => `${r.size}/${r.prefecture}`))
    if (keys.size !== rates.length) {
      return HttpResponse.json({ detail: 'サイズと都道府県の組が重複しています' }, { status: 422 })
    }
    if (MOCK_SHIPPING_SIZES.some((s) => MOCK_PREFECTURE_NAMES.some((n) => !keys.has(`${s}/${n}`)))) {
      return HttpResponse.json({ detail: '全サイズ・47 都道府県すべてを過不足なく指定してください' }, { status: 422 })
    }
    // 3. 版の検証（古ければ 409）
    if (body.version !== mockShippingVersion) {
      return HttpResponse.json({ detail: '他の画面で送料が変更されています。再読み込みしてから、もう一度変更してください。' }, { status: 409 })
    }
    // 4. 保存して版を進める
    saveMockShipping(rates, `v${Number(mockShippingVersion.slice(1)) + 1}`)
    return HttpResponse.json({ rates: mockShippingRates, version: mockShippingVersion })
  }),
]
