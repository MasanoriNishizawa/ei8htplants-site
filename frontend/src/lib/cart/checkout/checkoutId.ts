import { ApiError } from '../../api/api'
import { shippingFeeChangedFee } from './orderErrorMessage'

/** 識別子を localStorage に保存するキー */
export const CHECKOUT_ID_STORAGE_KEY = 'ei8ht-checkout-id'

/** 注文に含める商品 1 行（商品 ID と数量） */
export interface CheckoutLine {
  /** 商品 ID */
  product_id: string
  /** 数量 */
  quantity: number
}

/** localStorage に保存する内容 */
interface StoredCheckoutId {
  /** 識別子を作ったときのカートの中身と都道府県を表す文字列 */
  signature: string
  /** 識別子（UUID） */
  id: string
}

/**
 * UUID を作る。crypto.randomUUID が無い環境では crypto.getRandomValues、
 * それも無ければ Math.random による v4 形式の UUID を作る。
 * @returns UUID 文字列
 */
export function generateUuid(): string {
  // 1. 標準の randomUUID を優先する
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  // 2. 代替: 16 バイトの乱数から v4 形式を組み立てる
  const bytes = new Uint8Array(16)
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256)
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * カートの中身と都道府県から、同じ購入かどうかを見分ける文字列を作る（並び順に左右されない）。
 * @param lines - 商品 ID と数量の一覧
 * @param prefecture - 都道府県
 * @returns 比較用の文字列
 */
export function makeSignature(lines: CheckoutLine[], prefecture: string, delivery = 'standard', eventId = ''): string {
  const sorted = lines.map((l) => `${l.product_id}:${l.quantity}`).sort()
  return delivery === 'standard' ? JSON.stringify([sorted, prefecture]) : JSON.stringify([sorted, prefecture, delivery, eventId])
}

/** 保存先に書けなかったとき用の、この画面の間だけの記憶（保存できているときは使わない） */
let memory: StoredCheckoutId | null = null
/** 直近の保存が失敗したか（true の間だけ memory を正とする。保存できているときは localStorage を正とする） */
let storageFailed = false

/**
 * 購入手続きの識別子を返す。
 * 1. localStorage（別タブと共有）を読み、カートの中身と都道府県が同じならその値を返す
 * 2. 読めない・保存に失敗している環境では、モジュール内の記憶が同じ中身ならその値を返す
 * 3. 無い・違う・壊れているときは新しく作り、記憶と localStorage に保存して返す
 * @param lines - 商品 ID と数量の一覧
 * @param prefecture - 都道府県
 * @returns checkout_id（UUID）
 */
export function getCheckoutId(lines: CheckoutLine[], prefecture: string, delivery = 'standard', eventId = ''): string {
  const signature = makeSignature(lines, prefecture, delivery, eventId)
  // 1. localStorage から読む
  let readFailed = false
  try {
    const raw = localStorage.getItem(CHECKOUT_ID_STORAGE_KEY)
    if (raw) {
      const stored = JSON.parse(raw) as Partial<StoredCheckoutId> | null
      if (stored && stored.signature === signature && typeof stored.id === 'string' && stored.id) {
        memory = { signature, id: stored.id }
        return stored.id
      }
    }
  } catch {
    readFailed = true
  }
  // 2. 保存先が使えないときだけ、記憶した値を使う
  if ((readFailed || storageFailed) && memory && memory.signature === signature) return memory.id
  // 3. 新しく作る
  const id = generateUuid()
  memory = { signature, id }
  try {
    localStorage.setItem(CHECKOUT_ID_STORAGE_KEY, JSON.stringify({ signature, id } satisfies StoredCheckoutId))
    storageFailed = false
  } catch {
    storageFailed = true
  }
  return id
}

/**
 * 保存している識別子と記憶を捨てる（次の getCheckoutId で新しい値になる）。
 * @returns 戻り値なし
 */
export function resetCheckoutId(): void {
  memory = null
  storageFailed = false
  try {
    localStorage.removeItem(CHECKOUT_ID_STORAGE_KEY)
  } catch {
    // 何もしない
  }
}

/**
 * 注文の失敗で識別子を作り直すべきかを返す。
 * サーバーが「決済していない」と確定できる応答（HTTP 400〜499 のうち 408・425・429 を除く）なら true。
 * 408・425・429・5xx（502 を含む）・通信失敗は決済の状況が不明なので false（同じ値で押し直せるようにする）。
 * 送料変更の 409（detail.code が shipping_fee_changed）も false。決済は走っていないが、別タブが同じ識別子で
 * 試行を作っている間にこちらが別の識別子で押し直すと二重に進む恐れがあるため、識別子は捨てない。
 * @param err - 注文 API が投げたエラー
 * @returns 作り直すなら true
 */
export function shouldResetCheckoutId(err: unknown): boolean {
  // 送料変更の 409 は識別子を保つ
  if (shippingFeeChangedFee(err) !== null) return false
  return err instanceof ApiError && err.status >= 400 && err.status < 500 && ![408, 425, 429].includes(err.status)
}
