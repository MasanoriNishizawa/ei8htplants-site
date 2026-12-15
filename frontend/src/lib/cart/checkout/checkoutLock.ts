/**
 * 購入手続きの重要な区間を、同じブラウザのタブ間で 1 つずつしか動かさないためのロック（Web Locks API）。
 *
 * 購入 ID（localStorage の ei8ht-checkout-id）と完了した購入の記録（ei8ht-completed-checkouts）は別タブと共有しており、
 * 「読む → 判断する → 書く・消す」がタブ間で不可分でないと、次のようなことが起きる。
 * - 別タブが保存した別の購入の ID を、こちらが上書き・削除してしまい、その購入の決済結果を確かめる ID を失う
 * - 別タブが同じ購入 ID で決済に進んでいる間に、こちらに遅れて届いた失敗の応答でその ID を消してしまう
 * そこで「送信の直前の再確認 → 購入 ID の決定 → 注文 API の応答 → 応答の処理」と「前回の注文の確認」を、
 * このロックの中で行う（ロックはタブを閉じると自動で解放される）。
 *
 * navigator.locks が無いブラウザ（古い Safari など）では、ロックを取らずにそのまま処理を動かす（以前と同じ動き）。
 */

/** 購入手続きのロックの名前（同じオリジンのすべてのタブで共通） */
export const CHECKOUT_LOCK_NAME = 'ei8ht-checkout'
/** ロックを待つ時間の上限（ミリ秒）。超えたら待つのをやめ、CheckoutLockTimeoutError で失敗させる */
export const CHECKOUT_LOCK_TIMEOUT_MS = 60_000
/** ロックをすぐに取れなかったとき、「別のタブで手続き中」の案内を出すまでの時間（ミリ秒。空いているときに一瞬だけ出るのを防ぐ） */
export const CHECKOUT_LOCK_NOTICE_DELAY_MS = 200

/** ロックを待つ時間の上限を超えたことを表すエラー（購入 ID には触らずに止める合図） */
export class CheckoutLockTimeoutError extends Error {
  /**
   * エラーを作る
   * @returns 作ったエラー
   */
  constructor() {
    super('checkout lock timeout')
    this.name = 'CheckoutLockTimeoutError'
  }
}

/** 呼び出し側の中止（画面を離れたなど）で、ロックを待つのをやめたことを表すエラー（何も表示せずに止める合図） */
export class CheckoutLockAbortedError extends Error {
  /**
   * エラーを作る
   * @returns 作ったエラー
   */
  constructor() {
    super('checkout lock aborted')
    this.name = 'CheckoutLockAbortedError'
  }
}

/** withCheckoutLock の設定 */
export interface CheckoutLockOptions {
  /** ロックを待つ時間の上限（ミリ秒。省略時は CHECKOUT_LOCK_TIMEOUT_MS） */
  timeoutMs?: number
  /** 案内を出すまでの時間（ミリ秒。省略時は CHECKOUT_LOCK_NOTICE_DELAY_MS） */
  noticeDelayMs?: number
  /** この時間までにロックを取れなかった（別のタブが手続き中の）ときに 1 回だけ呼ぶ処理（案内の表示・ボタンの無効化など） */
  onWaiting?: () => void
  /** 呼び出し側の中止の合図（画面を離れたときなど。ロックを取る前に中止されたら CheckoutLockAbortedError。取ったあとは影響しない） */
  signal?: AbortSignal
}

/**
 * このブラウザで使える Web Locks の LockManager を返す。
 * 1. navigator が無い環境（サーバー側など）では null
 * 2. navigator.locks が無い・request が関数でないブラウザ（古い Safari・テスト環境の jsdom など）では null
 * @returns 使える LockManager。使えなければ null
 */
export function getCheckoutLockManager(): LockManager | null {
  // 1. navigator の有無
  if (typeof navigator === 'undefined') return null
  // 2. Web Locks の有無（型の上では必ずあるが、実際には無いブラウザがあるので「無いかもしれない」ものとして読む）
  /** このブラウザの LockManager（無ければ undefined） */
  const locks: LockManager | undefined = (navigator as { locks?: LockManager }).locks
  return locks && typeof locks.request === 'function' ? locks : null
}

/**
 * 購入手続きのロック（CHECKOUT_LOCK_NAME、排他）を取ってから fn を動かし、fn が終わるまでロックを持ち続ける。
 * 別のタブがロックを持っているときは、空くまで待つ（ifAvailable は使わない）。
 * 1. Web Locks が使えないブラウザでは、ロックなしで fn をそのまま動かす
 * 2. 呼び出し側がすでに中止していれば、待たずに CheckoutLockAbortedError
 * 3. 待つ時間の上限のタイマーと、「手続き中」の案内のタイマーを仕掛け、呼び出し側の中止もロックの要求の中止につなぐ
 * 4. ロックを要求する。取れたらタイマーと中止のつなぎを外してから fn を動かす（取ったあとの中止・時間切れは fn に影響しない）
 * 5. ロックを取る前に時間切れになったら CheckoutLockTimeoutError、呼び出し側の中止なら CheckoutLockAbortedError。
 *    fn の中で起きたエラーはそのまま投げ直す
 * @param fn - ロックの中で動かす処理
 * @param opts - 待つ時間の上限・案内を出すまでの時間・案内の処理・中止の合図
 * @returns fn の戻り値
 */
export async function withCheckoutLock<T>(fn: () => Promise<T>, opts: CheckoutLockOptions = {}): Promise<T> {
  // 1. Web Locks が無ければ、ロックなしで今までどおりに動かす
  /** このブラウザの LockManager（無ければ null） */
  const locks = getCheckoutLockManager()
  if (!locks) return fn()
  // 2. すでに中止されていれば待たない
  if (opts.signal?.aborted) throw new CheckoutLockAbortedError()
  // 3. タイマーと中止のつなぎ
  /** ロックの要求を中止するためのコントローラー（時間切れ・呼び出し側の中止のどちらでも abort する） */
  const controller = new AbortController()
  /** ロックを取れたか（取れたあとは時間切れ・案内・中止を無視する） */
  let granted = false
  /** 待つ時間の上限を超えたか（失敗の理由を見分けるため） */
  let timedOut = false
  /** 待つ時間の上限のタイマー */
  const timeoutTimer = setTimeout(() => {
    if (granted) return
    timedOut = true
    controller.abort()
  }, opts.timeoutMs ?? CHECKOUT_LOCK_TIMEOUT_MS)
  /** 「手続き中」の案内を出すタイマー（案内の処理が無ければ仕掛けない） */
  const noticeTimer = opts.onWaiting
    ? setTimeout(() => { if (!granted) opts.onWaiting?.() }, opts.noticeDelayMs ?? CHECKOUT_LOCK_NOTICE_DELAY_MS)
    : null
  /** 呼び出し側の中止を、ロックの要求の中止につなぐ処理 */
  const onExternalAbort = () => { if (!granted) controller.abort() }
  opts.signal?.addEventListener('abort', onExternalAbort)
  /** タイマーと中止のつなぎを外す（何度呼んでもよい） */
  const cleanup = () => {
    clearTimeout(timeoutTimer)
    if (noticeTimer !== null) clearTimeout(noticeTimer)
    opts.signal?.removeEventListener('abort', onExternalAbort)
  }
  try {
    // 4. ロックを要求し、取れたら fn を動かす（fn の Promise が終わるまでロックを持つ）
    return await locks.request(CHECKOUT_LOCK_NAME, { mode: 'exclusive', signal: controller.signal }, async () => {
      granted = true
      cleanup()
      return fn()
    })
  } catch (err: unknown) {
    // 5. ロックを取る前の失敗は理由に合わせたエラーにする（取れたあとの失敗は fn のエラーなのでそのまま）
    if (!granted) {
      if (timedOut) throw new CheckoutLockTimeoutError()
      if (controller.signal.aborted) throw new CheckoutLockAbortedError()
    }
    throw err
  } finally {
    cleanup()
  }
}
