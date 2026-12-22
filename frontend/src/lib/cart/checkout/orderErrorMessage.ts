import { ApiError } from '../../api/api'

/** useT() が返す翻訳関数（日本語と英語の文を受け取り、今の言語の方を返す） */
type Translate = (ja: string, en: string) => string

/**
 * 注文の 409 が「送料が変わった」ものなら、サーバーの最新の送料を取り出す。
 * detail が辞書 {code: 'shipping_fee_changed', shipping_fee: 数値} の形のときだけ値を返す（決済はされていない）。
 * @param err - catch で受け取った値
 * @returns 送料が変わった 409 ならサーバーの送料（円）、それ以外は null
 */
export function shippingFeeChangedFee(err: unknown): number | null {
  // 1. 409 の ApiError 以外は対象外
  if (!(err instanceof ApiError) || err.status !== 409) return null
  // 2. detail が辞書で、code が送料変更のものだけを対象にする
  const d = err.detail
  if (typeof d !== 'object' || d === null) return null
  const { code, shipping_fee: fee } = d as { code?: unknown; shipping_fee?: unknown }
  if (code !== 'shipping_fee_changed' || typeof fee !== 'number') return null
  // 3. 最新の送料を返す
  return fee
}

/**
 * 注文の 409 が「商品の価格が変わった」もの（detail が辞書 {code: 'price_changed', ...}）かを返す。
 * 画面の小計（expected_subtotal）とサーバーの小計が違い、決済の前に止まったことを表す（決済はされていない）。
 * 送料も違っていた場合もサーバーは price_changed を返すので、送料変更の 409 より先に判定してよい。
 * 1. 409 の ApiError 以外は対象外
 * 2. detail が辞書で code が price_changed のときだけ true
 * @param err - catch で受け取った値
 * @returns 価格変更の 409 なら true
 */
export function isPriceChangedError(err: unknown): boolean {
  // 1. 409 の ApiError 以外は対象外
  if (!(err instanceof ApiError) || err.status !== 409) return false
  // 2. detail が辞書で、code が価格変更のものだけを対象にする
  const d = err.detail
  if (typeof d !== 'object' || d === null) return false
  return (d as { code?: unknown }).code === 'price_changed'
}

/** 注文の 409・503 の detail（辞書）から読み取る、ポイント関係の項目 */
export interface PointsErrorDetail {
  /** 識別子（points_changed・total_changed・points_over_limit・points_insufficient・points_member_required・points_disabled・points_unavailable など） */
  code: string
  /** points_over_limit に付く、使える上限 */
  max_points?: number
  /** points_member_required に付く、時間をおけば直る障害か */
  retryable?: boolean
}

/**
 * 注文 API のエラーの detail が辞書 {code, ...} のとき、その中身を返す。
 * 1. ApiError でない・detail が辞書でない・code が文字列でないときは null
 * 2. code と、あれば max_points（数値）・retryable（真偽値）だけを取り出す
 * @param err - catch で受け取った値
 * @returns code などを持つ辞書。読めなければ null
 */
export function orderErrorDetail(err: unknown): PointsErrorDetail | null {
  // 1. 辞書の detail を持つ ApiError だけを対象にする
  if (!(err instanceof ApiError)) return null
  const d = err.detail
  if (typeof d !== 'object' || d === null) return null
  const { code, max_points: max, retryable } = d as { code?: unknown; max_points?: unknown; retryable?: unknown }
  if (typeof code !== 'string') return null
  // 2. 使う項目だけを取り出す
  return {
    code,
    ...(typeof max === 'number' ? { max_points: max } : {}),
    ...(typeof retryable === 'boolean' ? { retryable } : {}),
  }
}

/** 409 のうち、金額（ポイント・合計）を読み直して再確認してもらうべき code。決済はされていない */
export const POINTS_RECONFIRM_CODES: readonly string[] = ['points_changed', 'total_changed', 'points_over_limit', 'points_insufficient']

/**
 * 注文の失敗が、ポイントの残高・設定を読み直して再確認してもらうべき 409 かを返す
 * （points_changed・total_changed・points_over_limit・points_insufficient・points_disabled）。
 * @param err - catch で受け取った値
 * @returns 該当すれば true
 */
export function isPointsReconfirmError(err: unknown): boolean {
  // 1. 409 の辞書 detail だけを対象にする
  if (!(err instanceof ApiError) || err.status !== 409) return false
  const code = orderErrorDetail(err)?.code
  // 2. 再確認の対象か
  return code !== undefined && (POINTS_RECONFIRM_CODES.includes(code) || code === 'points_disabled')
}

/**
 * 注文の 409 が「支払い合計が変わった」もの（detail.code が total_changed）かを返す。
 * サーバーの小計・送料が画面と違ったことを表すので、商品と送料を取り直して合計を直す（決済はされていない）
 * @param err - catch で受け取った値
 * @returns 合計が変わった 409 なら true
 */
export function isTotalChangedError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 409 && orderErrorDetail(err)?.code === 'total_changed'
}

/**
 * 前回の注文の確認（POST /orders/recover）の 404 が「確認できる注文が無い」もの（detail.code が no_pending_order）かを返す。
 * 1. 404 の ApiError 以外は対象外
 * 2. detail が辞書で code が no_pending_order のときだけ true
 * @param err - catch で受け取った値
 * @returns 確認できる注文が無い 404 なら true
 */
export function isNoPendingOrderError(err: unknown): boolean {
  // 1. 404 の ApiError 以外は対象外
  if (!(err instanceof ApiError) || err.status !== 404) return false
  // 2. detail が辞書で、code が no_pending_order のものだけを対象にする
  const d = err.detail
  if (typeof d !== 'object' || d === null) return false
  return (d as { code?: unknown }).code === 'no_pending_order'
}

/**
 * 前回の注文の確認（POST /orders/recover）の 503 が「いまは確認できない」もの（detail.code が recover_unavailable）かを返す。
 * サーバー側で確認の仕組みが一時的に使えないことを表す（注文が無いと確定したわけではないので、購入 ID は保持する）。
 * 1. 503 の ApiError 以外は対象外
 * 2. detail が辞書で code が recover_unavailable のときだけ true
 * @param err - catch で受け取った値
 * @returns いまは確認できない 503 なら true
 */
export function isRecoverUnavailableError(err: unknown): boolean {
  // 1. 503 の ApiError 以外は対象外
  if (!(err instanceof ApiError) || err.status !== 503) return false
  // 2. detail が辞書で、code が recover_unavailable のものだけを対象にする
  const d = err.detail
  if (typeof d !== 'object' || d === null) return false
  return (d as { code?: unknown }).code === 'recover_unavailable'
}

/**
 * 前回の注文の確認（POST /orders/recover）に失敗したときに画面へ出す文言を作る。
 * 1. 確認できる注文が無い 404（no_pending_order）は専用の文言を返す
 * 2. いまは確認できない 503（recover_unavailable）は、時間をおいての再試行を促す文言を返す
 * 3. それ以外（429・502・5xx・通信失敗など）は注文の送信と同じ分類（orderErrorMessage）を使う
 * @param err - catch で受け取った値
 * @param t - 現在の表示言語に合わせる翻訳関数
 * @returns 画面に表示する文言
 */
export function recoverErrorMessage(err: unknown, t: Translate): string {
  // 1. 確認できる注文が無い
  if (isNoPendingOrderError(err)) {
    return t(
      '確認できる注文はありません。送料の読み込みが戻ってから、もう一度ご注文ください。',
      'There is no order to check. Please place your order again once the shipping fee can be loaded.',
    )
  }
  // 2. いまは確認できない（サーバー側の確認の仕組みが一時的に使えない）
  if (isRecoverUnavailableError(err)) {
    return t(
      'いまは注文の状況を確認できません。時間をおいてもう一度お試しください。',
      'We cannot check the status of your order right now. Please try again later.',
    )
  }
  // 3. 既存の分類
  return orderErrorMessage(err, t)
}

/**
 * 注文の送信に失敗したときに画面へ出す文言を作る。
 * ApiError の message は開発向けの形式なので表示せず、ステータスと detail から案内文を選ぶ。
 * 1. 429・422 は専用の文言を返す
 * 2. 402 は Square の説明があれば案内に添える
 * 3. 500・502 は detail の内容で決済状態に応じた案内を返す
 * 4. 409・404・400 は detail を優先し、それ以外は共通文を返す
 *    （409 のうち価格が変わったもの・送料が変わったものは detail が辞書なので、それぞれ専用の文言にする。価格の変更を優先する）
 * @param err - catch で受け取った値
 * @param t - 現在の表示言語に合わせる翻訳関数
 * @returns 画面に表示する注文エラー文
 */
export function orderErrorMessage(err: unknown, t: Translate): string {
  // ステータスを判定できない通信エラーなどに使う共通の失敗文
  const fallback = t('注文処理に失敗しました。もう一度お試しください。', 'Order failed. Please try again.')
  // 1. ApiError 以外は詳細を分類できないため共通文を返す
  if (!(err instanceof ApiError)) return fallback

  // サーバーの説明は文字列だけを使い、422 の項目別配列は表示しない
  const detail = typeof err.detail === 'string' ? err.detail : ''
  /**
   * サーバー detail があれば優先し、なければ日本語の案内文を用いて翻訳する。
   * @param ja - 日本語表示で detail がない場合に使う案内文
   * @param en - 英語表示に使う案内文
   * @returns 現在の表示言語に合わせた案内文
   */
  const fromDetail = (ja: string, en: string): string => t(detail || ja, en)

  // 2. 回数制限・入力チェックは専用の案内文を返す
  if (err.status === 429) {
    return t('送信回数の上限に達しました。しばらく待ってからもう一度お試しください。', 'You have reached the submission limit. Please wait a while and try again.')
  }
  if (err.status === 422) {
    return t(
      '入力内容を確かめてください。お名前・メールアドレス・電話番号・ご住所・備考に誤りや長すぎる項目がないかご確認ください。',
      'Please check your entries. Make sure your name, email, phone number, address and notes are correct and not too long.',
    )
  }

  // 3. カードの決済失敗では、既定文と重複しない Square の説明だけを補足する
  if (err.status === 402) {
    /** 共通の日本語エラーに添える Square の説明（既定文と重複する場合は空） */
    const note = detail && detail !== '決済に失敗しました' ? `（${detail}）` : ''
    return t(
      `カードの決済ができませんでした。カード情報をご確認いただくか、別のカードをお試しください。${note}`,
      `Your card could not be charged. Please check your card details or try another card.${note ? ` (${detail})` : ''}`,
    )
  }

  // 4. サーバー・決済サービスの失敗は決済状態の説明を取り違えないよう detail を確認する
  if (err.status === 500) {
    // 支払い済みの場合は再注文を促さず問い合わせを案内する
    if (detail.includes('お支払いは完了')) {
      return fromDetail('', 'An error occurred while processing your order, but your payment has been completed. Please contact us via the contact page.')
    }
    return t('ただいまご注文を受け付けられません。時間をおいて再度お試しください。', 'We cannot accept orders right now. Please try again later.')
  }
  if (err.status === 502) {
    // 決済結果を確認できない場合は、二重払い防止のため問い合わせを案内する
    if (detail.includes('確認できませんでした')) {
      return fromDetail('', 'We could not confirm the payment result. To avoid a double charge, please contact us via the contact page before ordering again.')
    }
    return fromDetail('決済サービスでエラーが発生しました。時間をおいて再度お試しください。', 'A payment service error occurred. Please try again later.')
  }

  // 5. 購入できない商品・在庫不足などはステータス別の案内を返す
  if (err.status === 409) {
    // 商品の価格が変わった 409（detail が辞書）は、決済前なので最新の価格の確認と押し直しを促す
    // （送料も変わっていてもサーバーは price_changed を返すので、送料変更より先に見る）
    if (isPriceChangedError(err)) {
      return t(
        '商品の価格が変わりました。最新の価格をご確認のうえ、もう一度お試しください。',
        'The price of an item has changed. Please check the latest price and try again.',
      )
    }
    // 送料が変わった 409（detail が辞書）は、決済前なので買い直しを促す
    /** サーバーの最新の送料（送料変更の 409 でなければ null） */
    const newFee = shippingFeeChangedFee(err)
    if (newFee !== null) {
      /** 表示用の送料（3 桁区切り） */
      const yen = newFee.toLocaleString()
      return t(
        `送料が変更されました（新しい送料: ${yen}円）。合計金額をご確認のうえ、もう一度購入ボタンを押してください。`,
        `The shipping fee has changed (new fee: ${yen} yen). Please check the total and press the purchase button again.`,
      )
    }
    // ポイント関係の 409（detail が辞書。決済はされていない）
    /** ポイント関係の detail（該当しなければ null） */
    const pd = orderErrorDetail(err)
    if (pd) {
      switch (pd.code) {
        case 'points_changed':
          return t('ご利用ポイントが最新の内容と変わりました。金額をご確認のうえ、もう一度購入ボタンを押してください。', 'The points to use no longer match the latest data. Please check the amounts and press the purchase button again.')
        case 'total_changed':
          return t('お支払い金額が変わりました。金額をご確認のうえ、もう一度購入ボタンを押してください。', 'The payment amount has changed. Please check the amounts and press the purchase button again.')
        case 'points_over_limit':
          return t(
            `ご利用いただけるポイントの上限を超えています${pd.max_points !== undefined ? `（上限 ${pd.max_points.toLocaleString()} ポイント）` : ''}。ポイントを見直して、もう一度お試しください。`,
            `The points exceed the usable limit${pd.max_points !== undefined ? ` (limit: ${pd.max_points.toLocaleString()} points)` : ''}. Please adjust the points and try again.`,
          )
        case 'points_insufficient':
          return t('ポイントの残高が足りません。使うポイントを見直して、もう一度お試しください。', 'Your points balance is not enough. Please adjust the points to use and try again.')
        case 'points_member_required':
          return pd.retryable
            ? t('会員の確認が一時的にできませんでした。時間をおいてもう一度お試しください。', 'We could not verify your membership right now. Please try again after a while.')
            : t('ポイントを使うには、会員としてログインしている必要があります。ログインし直してください。', 'You need to be logged in as a member to use points. Please log in again.')
        case 'points_disabled':
          return t('いまはポイントを使えません。ポイントを使わずに、金額をご確認のうえもう一度お試しください。', 'Points cannot be used right now. Please check the amounts and try again without using points.')
        case 'member_unavailable':
          return t('会員の情報を確認できませんでした。ログインし直してください。', 'We could not confirm your member information. Please log in again.')
        case 'invalid_points':
          return t('使うポイントの指定が正しくありません。100 ポイント単位で入力してください。', 'The points to use are not valid. Please enter them in units of 100.')
        default:
          break
      }
    }
    return fromDetail('在庫が不足しています。カートの数量をご確認ください。', 'Some items are out of stock. Please check the quantities in your cart.')
  }
  // ポイントの設定・残高を読めなかった 503（決済はされていない。時間をおいて再度）
  if (err.status === 503 && orderErrorDetail(err)?.code === 'points_unavailable') {
    return t('ポイントの情報を読み込めませんでした。時間をおいてもう一度お試しください。', 'We could not load your points information. Please try again after a while.')
  }
  if (err.status === 404) {
    return fromDetail('商品が見つかりません。カートの内容をご確認ください。', 'An item in your cart could not be found. Please check your cart.')
  }
  if (err.status === 400) {
    return fromDetail('ご注文の内容に購入できない商品やお届け先が含まれています。', 'Your order contains an item or shipping address that cannot be accepted.')
  }
  return fallback
}
