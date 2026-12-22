import { ApiError } from '../../api/api'
import { isPriceChangedError, shippingFeeChangedFee } from './orderErrorMessage'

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
  /**
   * 識別子を作った人のログイン状態（'guest' か会員のユーザー ID）。会員機能が無いときに作ったもの・古い版で保存したものには無い（持ち主は「不明」）。
   * 会員が切り替わったあとに、前の人の未解決の識別子で別の人の注文を送らないために使う
   */
  owner?: string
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
 * @param delivery - お届け方法
 * @param eventId - 受け取りイベントの ID
 * @param pointsToUse - 使うポイント（0 なら署名に入れない）
 * @returns 比較用の文字列
 */
export function makeSignature(lines: CheckoutLine[], prefecture: string, delivery = 'standard', eventId = '', pointsToUse = 0): string {
  const sorted = lines.map((l) => `${l.product_id}:${l.quantity}`).sort()
  // ポイントを使うときだけ、使用ポイントも署名に入れる（同じ購入 ID で使用ポイントを変えると、サーバーは別内容として 409 にするため、
  // 変えたときは別の購入として扱い、前回の送信の確認を先に出す。使わないときは従来と同じ署名）
  if (pointsToUse > 0) return JSON.stringify([sorted, prefecture, delivery, eventId, pointsToUse])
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
 * 3 で別タブが保存した別の購入の ID を上書きしうるので、購入画面ではこの関数を購入手続きのロック
 * （checkoutLock.ts の withCheckoutLock）の中でだけ呼ぶ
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
 * 未解決の購入を上書きせず、今回の購入 ID を永続化して確認する。
 * 購入ロックの中で呼ぶ。保存先が読めない・書けないときは決済を始めない。
 * 新しく保存するときは、作った人のログイン状態（owner）も一緒に保存する（既に保存中の ID を返すときは書き換えない）。
 * @param signature - 今回の購入内容
 * @param preferredId - この画面で既に送った同じ購入の ID
 * @param owner - 作った人のログイン状態（'guest' か会員のユーザー ID。会員機能が無ければ省略し、持ち主は「不明」になる）
 * @returns 保存した ID。別の購入が残る場合や保存を確認できない場合は null
 */
export function reserveCheckoutId(signature: string, preferredId?: string, owner?: string): string | null {
  try {
    const raw = localStorage.getItem(CHECKOUT_ID_STORAGE_KEY)
    if (raw !== null) {
      const stored: unknown = JSON.parse(raw)
      if (!stored || typeof stored !== 'object') return null
      const entry = stored as Partial<StoredCheckoutId>
      if (entry.signature !== signature || typeof entry.id !== 'string' || !entry.id || (preferredId && preferredId !== entry.id)) return null
      return entry.id
    }
    const id = preferredId ?? generateUuid()
    const value = JSON.stringify((owner !== undefined ? { signature, id, owner } : { signature, id }) satisfies StoredCheckoutId)
    localStorage.setItem(CHECKOUT_ID_STORAGE_KEY, value)
    if (localStorage.getItem(CHECKOUT_ID_STORAGE_KEY) !== value) return null
    memory = owner !== undefined ? { signature, id, owner } : { signature, id }
    storageFailed = false
    return id
  } catch {
    return null
  }
}

/**
 * 指定した購入 ID と署名を、この端末の保存先（localStorage と、書けないとき用の記憶）にそのまま保存する（新しい ID は作らない）。
 * 購入画面で、この画面で送信済みの購入 ID を押し直しで使い回すとき、別のタブが保存を消していたら、送る前に保存し直すために使う
 * （保存し直さないと、応答を受け取れずに画面を閉じたとき、その購入の決済結果を確かめる ID が端末に残らない）。
 * 別のタブが保存した別の購入の ID を上書きしうるので、購入画面ではロック（checkoutLock.ts の withCheckoutLock）の中で、
 * 保存が空のことを確かめてから呼ぶ
 * 1. 記憶に入れる
 * 2. localStorage に書く（書けなければ、以降は記憶を正とする）
 * @param signature - その購入 ID を作ったときの署名（makeSignature の値）
 * @param id - 保存する購入 ID
 * @param owner - その購入 ID を作った人のログイン状態（省略・null なら保存しない =「不明」）
 * @returns 戻り値なし
 */
export function saveCheckoutId(signature: string, id: string, owner?: string | null): void {
  // 1. 記憶に入れる
  memory = owner ? { signature, id, owner } : { signature, id }
  // 2. localStorage に書く
  try {
    localStorage.setItem(CHECKOUT_ID_STORAGE_KEY, JSON.stringify(memory satisfies StoredCheckoutId))
    storageFailed = false
  } catch {
    storageFailed = true
  }
}

/**
 * この端末に保存済みの購入 ID を、新しく作らずに読む（カートの中身・都道府県は問わない）。
 * 送料が読めず注文できないときに、前回の注文の状況を確認する（POST /orders/recover）ために使う。
 * 1. localStorage を読み、壊れていない ID があればそれを返す
 * 2. 読めない・保存に失敗している環境では、モジュール内の記憶があればその ID を返す
 * 3. どちらにも無ければ null（新しい ID は作らない・保存もしない）
 * @returns 保存済みの購入 ID。無ければ null
 */
export function peekCheckoutId(): string | null {
  // 1. ID と署名をまとめて読み、ID だけを返す（読み方は peekCheckoutEntry と同じ）
  return peekCheckoutEntry()?.id ?? null
}

/** peekCheckoutEntry が返す、保存済みの購入 ID とその署名・持ち主 */
export interface CheckoutEntry {
  /** 購入 ID（UUID） */
  id: string
  /** その ID を作ったときのカート・都道府県・お届け方法・イベントの署名（保存されていない・壊れているときは null） */
  signature: string | null
  /** その ID を作った人のログイン状態（'guest' か会員のユーザー ID。保存されていない古い中身・会員機能が無いときに作ったものは項目ごと無い =「不明」） */
  owner?: string
}

/**
 * この端末に保存済みの購入 ID と、その ID と一緒に保存した署名を、新しく作らずに読む。
 * 前回の注文の確認（POST /orders/recover）で、確認した ID がどのカートの購入だったかを知るために使う
 * （署名のカート部分と今のカートが一致するときだけカートを空にする）。
 * 1. localStorage を読み、壊れていない ID があれば ID と署名（文字列でなければ null）と持ち主（保存されているときだけ）を返す
 * 2. 読めない・保存に失敗している環境では、モジュール内の記憶があればそれを返す
 * 3. どちらにも無ければ null（新しい ID は作らない・保存もしない）
 * @returns 保存済みの購入 ID と署名。無ければ null
 */
export function peekCheckoutEntry(): CheckoutEntry | null {
  // 1. localStorage から読む
  let readFailed = false
  try {
    const raw = localStorage.getItem(CHECKOUT_ID_STORAGE_KEY)
    if (raw) {
      const stored = JSON.parse(raw) as Partial<StoredCheckoutId> | null
      if (stored && typeof stored.id === 'string' && stored.id) {
        return {
          id: stored.id,
          signature: typeof stored.signature === 'string' ? stored.signature : null,
          // 持ち主は保存されているときだけ入れる（無ければ「不明」として項目ごと付けない）
          ...(typeof stored.owner === 'string' && stored.owner ? { owner: stored.owner } : {}),
        }
      }
    }
  } catch {
    readFailed = true
  }
  // 2. 保存先が使えないときだけ、記憶した値を使う
  if ((readFailed || storageFailed) && memory) return { id: memory.id, signature: memory.signature, ...(memory.owner ? { owner: memory.owner } : {}) }
  // 3. 保存済みの ID は無い
  return null
}

/**
 * 未解決の購入 ID の持ち主と、今のログイン状態から、通常の送信を止めて先に前回の注文を確かめるべきかを決める。
 * - 持ち主が分かっていて、今のログイン状態と違う → 止める（前の人の購入 ID で、今の人の注文を送らない）
 * - 持ち主が不明（古い保存の中身など）で、今が会員 → 止める（だれの購入か分からないので、会員の注文に使わない）
 * - 持ち主が不明で、今がゲスト → 止めない（これまでの、ゲストが同じ端末で送り直す使い方を変えない）
 * - 持ち主と今が同じ → 止めない
 * 止めたときも購入 ID は捨てない（確かめずに捨てると、前の注文が決済済みのときに二重決済になりうるため）
 * @param owner - 購入 ID の持ち主（'guest' か会員のユーザー ID。不明なら undefined）
 * @param current - 今のログイン状態（'guest' か会員のユーザー ID）
 * @param guestIdentity - ゲストを表す値（'guest'）
 * @returns 止めるなら true
 */
export function checkoutOwnerMismatch(owner: string | undefined, current: string, guestIdentity: string): boolean {
  // 1. 持ち主が不明なら、今が会員のときだけ止める
  if (owner === undefined) return current !== guestIdentity
  // 2. 分かっていれば、違うときだけ止める
  return owner !== current
}

/**
 * カートの中身（商品 ID と数量）だけを表す文字列を作る（並び順に左右されない。都道府県・お届け方法は含めない）。
 * makeSignature の先頭の要素と同じ形なので、signatureCartPart の結果とそのまま比べられる
 * @param lines - 商品 ID と数量の一覧
 * @returns 比較用の文字列
 */
export function cartLinesKey(lines: CheckoutLine[]): string {
  // 1. 「商品 ID:数量」を並べ替えて JSON にする（makeSignature と同じ作り方）
  return JSON.stringify(lines.map((l) => `${l.product_id}:${l.quantity}`).sort())
}

/**
 * makeSignature で作った署名から、カートの中身の部分だけを取り出す（cartLinesKey と同じ形の文字列）。
 * 1. JSON として読み、配列でなければ null
 * 2. 先頭の要素が文字列の配列でなければ null（古い形式・壊れた値・テスト用の仮の値など）
 * 3. 先頭の要素を JSON にして返す（makeSignature の時点で並べ替え済み）
 * @param signature - makeSignature で作った署名
 * @returns カート部分の文字列。取り出せなければ null
 */
export function signatureCartPart(signature: string): string | null {
  try {
    // 1. JSON として読む
    const parsed: unknown = JSON.parse(signature)
    if (!Array.isArray(parsed)) return null
    // 2. 先頭の要素（「商品 ID:数量」の並び）を確かめる
    const head: unknown = parsed[0]
    if (!Array.isArray(head) || !head.every((v) => typeof v === 'string')) return null
    // 3. カート部分を返す
    return JSON.stringify(head)
  } catch {
    return null
  }
}

/** 完了した購入の記録を localStorage に保存するキー（別タブと共有する） */
export const COMPLETED_CHECKOUTS_STORAGE_KEY = 'ei8ht-completed-checkouts'
/** 完了した購入の記録を残す時間（ミリ秒。24 時間を過ぎた記録は読み込み時・書き込み時に捨てる） */
export const COMPLETED_CHECKOUT_TTL_MS = 24 * 60 * 60 * 1000
/** 完了した購入の記録を残す件数（新しい順にこの件数まで。古いものは捨てる） */
export const COMPLETED_CHECKOUT_MAX = 10

/** 完了した購入の記録 1 件（同じ内容の購入を二重に決済しないよう、注文の送信前に照らし合わせる） */
export interface CompletedCheckout {
  /** 完了した購入の購入 ID */
  id: string
  /** その購入のカート・都道府県・お届け方法・イベントの署名（makeSignature の値） */
  signature: string
  /** 完了した注文の ID */
  orderId: string
  /** 完了がわかった時刻（Date.now() のミリ秒） */
  completedAt: number
  /**
   * その注文をした人のログイン状態（'guest' か会員のユーザー ID。持ち主が分からない購入 ID の注文なら UNKNOWN_CHECKOUT_OWNER）。
   * 古い版で保存した記録・会員機能が無いときの記録には無い（今までどおり、だれにでも再注文の確認を出す）。
   * 有るときは、同じ持ち主が同じ内容で注文しようとしたときだけ再注文の確認を出す（別の人には注文番号も確認も出さない）
   */
  owner?: string
}

/**
 * 完了の記録の持ち主のうち、「だれの注文か分からない」を表す値（会員のユーザー ID・'guest' のどれとも一致しない）。
 * 持ち主が保存されていない古い購入 ID の注文を、会員が確かめたときに使う（だれにも、その注文番号や再注文の確認を出さない）
 */
export const UNKNOWN_CHECKOUT_OWNER = 'unknown-owner'

/** 完了した購入の記録を localStorage に書けなかったとき用の、この画面の間だけの記憶（保存できているときは使わない） */
let completedMemory: CompletedCheckout[] = []
/** 直近の完了記録の保存が失敗したか（true の間だけ completedMemory を正とする） */
let completedStorageFailed = false

/**
 * 値が完了した購入の記録 1 件として使える形かを確かめる（localStorage は別タブ・古い版・手での書き換えで
 * 壊れた値が入りうるので、読んだ値をそのまま CompletedCheckout として扱わない）
 * 1. オブジェクトでなければ（null・文字列・数値など）使えない
 * 2. 各項目を「型が分からない値」として読めるようにする
 * 3. 購入 ID と注文 ID は空でない文字列、署名は文字列、完了時刻は有限の数値であることを確かめる
 * @param v - localStorage から読んだ値
 * @returns 使える形なら true
 */
function isCompletedCheckout(v: unknown): v is CompletedCheckout {
  // 1. オブジェクトか
  if (typeof v !== 'object' || v === null) return false
  // 2. 保存値を検証するための部分型。CompletedCheckout と同じ項目名を持つが、どの項目も無いかもしれず、
  //    値の型もまだ分からない（unknown）ものとして読む（ここで CompletedCheckout と決めつけると検証の意味がなくなる）
  /** 検証中の保存値（項目名だけ CompletedCheckout に合わせ、値はすべて unknown） */
  const r = v as Partial<Record<keyof CompletedCheckout, unknown>>
  // 3. 各項目の型と中身を確かめる
  return typeof r.id === 'string' && r.id !== '' &&
    typeof r.signature === 'string' &&
    typeof r.orderId === 'string' && r.orderId !== '' &&
    typeof r.completedAt === 'number' && Number.isFinite(r.completedAt) &&
    (r.owner === undefined || typeof r.owner === 'string')
}

/**
 * 完了した購入の記録を、期限内のものだけ新しい順に読む。
 * 1. 保存に失敗している環境では、モジュール内の記憶を使う
 * 2. それ以外は localStorage を読み、形が正しい記録だけを残す（読めない・壊れているときは記憶を使う）
 * 3. 24 時間を過ぎた記録を捨て、新しい順に並べて最大件数までにする
 * @param now - 今の時刻（ミリ秒）
 * @returns 期限内の記録（新しい順）
 */
function readCompletedCheckouts(now: number): CompletedCheckout[] {
  /** 期限の判定と並べ替えの前の記録 */
  let list: CompletedCheckout[]
  if (completedStorageFailed) {
    // 1. 保存できていない間は記憶が正
    list = completedMemory
  } else {
    try {
      // 2. localStorage から読む
      const raw = localStorage.getItem(COMPLETED_CHECKOUTS_STORAGE_KEY)
      const parsed: unknown = raw ? JSON.parse(raw) : []
      list = Array.isArray(parsed) ? parsed.filter(isCompletedCheckout) : []
    } catch {
      list = completedMemory
    }
  }
  // 3. 期限内のものを新しい順に
  return list
    .filter((r) => now - r.completedAt >= 0 && now - r.completedAt < COMPLETED_CHECKOUT_TTL_MS)
    .sort((a, b) => b.completedAt - a.completedAt)
    .slice(0, COMPLETED_CHECKOUT_MAX)
}

/**
 * 完了した購入を記録する（通常の注文の成功時と、前回の注文の確認で完了がわかったときに呼ぶ）。
 * 別タブに同じカート・配送条件が残っていても、注文の送信前にこの記録と照らし合わせて確認を出せるようにする
 * 1. 期限内の記録を読み、同じ購入 ID の古い記録を除く
 * 2. 新しい記録を先頭に足し、最大件数までにする
 * 3. 記憶と localStorage に保存する（保存に失敗したら、以降は記憶を正とする）
 * @param id - 完了した購入の購入 ID
 * @param signature - その購入の署名（makeSignature の値）
 * @param orderId - 完了した注文の ID
 * @param now - 完了がわかった時刻（ミリ秒。省略時は今）
 * @param owner - その注文をした人のログイン状態（'guest'・会員のユーザー ID・UNKNOWN_CHECKOUT_OWNER。会員機能が無ければ省略）
 * @returns 戻り値なし
 */
export function recordCompletedCheckout(id: string, signature: string, orderId: string, now: number = Date.now(), owner?: string): void {
  // 1. 既存の記録（同じ ID は差し替える）
  const rest = readCompletedCheckouts(now).filter((r) => r.id !== id)
  // 2. 新しい記録を先頭に
  /** 保存する記録の一覧（新しい順・最大件数まで） */
  const next: CompletedCheckout[] = [{ id, signature, orderId, completedAt: now, ...(owner !== undefined ? { owner } : {}) }, ...rest].slice(0, COMPLETED_CHECKOUT_MAX)
  // 3. 保存する
  completedMemory = next
  try {
    localStorage.setItem(COMPLETED_CHECKOUTS_STORAGE_KEY, JSON.stringify(next))
    completedStorageFailed = false
  } catch {
    completedStorageFailed = true
  }
}

/**
 * 指定した署名と同じ内容で、直近（24 時間以内）に完了した購入があれば返す。
 * 注文の送信前に呼び、同じ内容の注文が完了していれば、すぐには送らず利用者に確認する
 * 1. 期限内の記録を新しい順に読む
 * 2. 署名が一致する最初（最新）の記録を返す
 * @param signature - 今のカート・都道府県・お届け方法・イベントの署名
 * @param now - 今の時刻（ミリ秒。省略時は今）
 * @returns 一致した記録。無ければ null
 */
export function findCompletedCheckout(signature: string, now: number = Date.now()): CompletedCheckout | null {
  // 1〜2. 最新の一致を探す
  return readCompletedCheckouts(now).find((r) => r.signature === signature) ?? null
}

/**
 * 指定した署名と同じ内容で、直近（24 時間以内）に完了した購入の記録をすべて返す（新しい順）。
 * 「もう一度注文する」の承認は完了の記録 1 件ごとに結び付けるため、同じ内容の記録が複数あるとき
 * （別タブで同じ内容の別の注文が完了したときなど）に、まだ承認していない記録が残っていないかを確かめるのに使う
 * 1. 期限内の記録を新しい順に読む
 * 2. 署名が一致する記録だけを残す
 * @param signature - 今のカート・都道府県・お届け方法・イベントの署名
 * @param now - 今の時刻（ミリ秒。省略時は今）
 * @returns 一致した記録の一覧（新しい順。無ければ空の配列）
 */
export function findCompletedCheckouts(signature: string, now: number = Date.now()): CompletedCheckout[] {
  // 1〜2. 一致する記録をすべて返す
  return readCompletedCheckouts(now).filter((r) => r.signature === signature)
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
 * 保存中の識別子が指定した ID と一致するときだけ捨てる（一致しなければ何もしない）。
 * 前回の注文の確認（POST /orders/recover）の応答が遅れて届いたときに、その間に別のタブや同じタブの
 * 新しい購入が保存した別の ID を消してしまわないようにするために使う
 * （消すと、その購入の応答を受け取れずに開き直したとき新しい ID で送られ、二重決済になりうる）。
 * 読む（peek）と消す（reset）は別の操作なので、その間に別のタブが別の ID を保存すると消してしまう。
 * そのため購入画面では、この関数を購入手続きのロック（checkoutLock.ts の withCheckoutLock）の中でだけ呼ぶ
 * （ロックの中では、ほかのタブは購入 ID を書き換えない）。
 * 1. 保存中の ID を新しく作らずに読む（peekCheckoutId。保存先が使えないときは記憶した値）
 * 2. 指定した ID と違う・保存が無いときは何もしない
 * 3. 一致したときだけ resetCheckoutId で保存と記憶を捨てる
 * @param id - 確認が済んだ購入 ID
 * @returns 捨てたら true、一致せず残したら false
 */
export function resetCheckoutIdIf(id: string): boolean {
  // 1. 保存中の ID を読む
  /** いまこの端末に保存されている購入 ID（無ければ null） */
  const current = peekCheckoutId()
  // 2. 別の ID・保存なしなら触らない
  if (current !== id) return false
  // 3. 一致したので捨てる
  resetCheckoutId()
  return true
}

/**
 * 注文の失敗で識別子を作り直すべきかを返す。
 * サーバーが「決済していない」と確定できる応答（HTTP 400〜499 のうち 401・403・408・425・429 を除く）なら true。
 * 408・425・429・5xx（502 を含む）・通信失敗は決済の状況が不明なので false（同じ値で押し直せるようにする）。
 * 送料変更の 409（detail.code が shipping_fee_changed）も false。決済は走っていないが、別タブが同じ識別子で
 * 試行を作っている間にこちらが別の識別子で押し直すと二重に進む恐れがあるため、識別子は捨てない。
 * 価格変更の 409（detail.code が price_changed）も同じ理由で false。
 * 401・403 も false（会員機能の決定 1）。注文 API は会員のトークンが無効でもゲストとして通す作りだが、
 * 認証の失敗の応答が決済のあとに返る経路が将来できても、識別子を捨てて新しい冪等キーで二重に決済しないよう念のため保つ。
 * @param err - 注文 API が投げたエラー
 * @returns 作り直すなら true
 */
export function shouldResetCheckoutId(err: unknown): boolean {
  // 1. 送料変更・価格変更の 409 は識別子を保つ
  if (shippingFeeChangedFee(err) !== null || isPriceChangedError(err)) return false
  // 2. 決済していないと確定できる 4xx だけ作り直す（408・425・429 と、認証の 401・403 は保つ）
  return err instanceof ApiError && err.status >= 400 && err.status < 500 && ![401, 403, 408, 425, 429].includes(err.status)
}
