/**
 * テスト用の偽の LockManager（Web Locks API の最小限の再現）。
 * - 同じ名前のロックは排他で、先に request した順に 1 つずつ取る
 * - callback が返す Promise が終わるとロックを手放し、次の待ちに渡す
 * - signal が中止されると、待っている request は AbortError で失敗する（取ったあとの中止は影響しない）
 * - holdExternally で「別のタブがロックを持っている」状態を作れる
 */

/** 偽の LockManager と、別のタブの代わりにロックを持つ操作 */
export interface FakeLockManager {
  /** navigator.locks に入れる LockManager（request だけ実装） */
  manager: LockManager
  /**
   * 別のタブがロックを持った状態にする（取れるまで待つ）
   * @param name - ロックの名前
   * @returns 取れたら解決する Promise と、手放す関数
   */
  holdExternally: (name: string) => { acquired: Promise<void>; release: () => void }
  /** request が呼ばれた回数 */
  requestCount: () => number
}

/** 待っている request 1 件 */
interface Waiter {
  /** 取れたとき呼ぶ */
  grant: () => void
}

/**
 * 偽の LockManager を作る
 * @returns 偽の LockManager と操作
 */
export function createFakeLockManager(): FakeLockManager {
  /** 名前ごとの、いま持たれているか */
  const held = new Set<string>()
  /** 名前ごとの待ち行列 */
  const queues = new Map<string, Waiter[]>()
  /** request の呼び出し回数 */
  let requests = 0

  /**
   * ロックを手放し、待ちがあれば次に渡す
   * @param name - ロックの名前
   * @returns 戻り値なし
   */
  const releaseLock = (name: string): void => {
    held.delete(name)
    const next = queues.get(name)?.shift()
    if (next) next.grant()
  }

  /**
   * LockManager.request の再現（引数は (name, options, callback) か (name, callback)）
   * @param name - ロックの名前
   * @param a - options か callback
   * @param b - callback（options があるとき）
   * @returns callback の戻り値
   */
  const request = (name: string, a: unknown, b?: unknown): Promise<unknown> => {
    requests += 1
    const options = (typeof a === 'function' ? {} : a) as { signal?: AbortSignal }
    const callback = (typeof a === 'function' ? a : b) as (lock: unknown) => Promise<unknown> | unknown
    return new Promise((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(new DOMException('aborted', 'AbortError'))
        return
      }
      /** 取れたときの処理 */
      const run = () => {
        held.add(name)
        Promise.resolve()
          .then(() => callback({ name, mode: 'exclusive' }))
          .then(resolve, reject)
          .finally(() => releaseLock(name))
      }
      if (!held.has(name)) { run(); return }
      /** 待ち行列に入る */
      const waiter: Waiter = { grant: run }
      const q = queues.get(name) ?? []
      q.push(waiter)
      queues.set(name, q)
      options.signal?.addEventListener('abort', () => {
        const list = queues.get(name) ?? []
        const i = list.indexOf(waiter)
        if (i >= 0) {
          list.splice(i, 1)
          reject(new DOMException('aborted', 'AbortError'))
        }
      })
    })
  }

  return {
    manager: { request, query: async () => ({ held: [], pending: [] }) } as unknown as LockManager,
    holdExternally: (name) => {
      let release: () => void = () => {}
      const acquired = new Promise<void>((ok) => {
        void request(name, () => new Promise<void>((done) => { release = done; ok() }))
      })
      return { acquired, release: () => release() }
    },
    requestCount: () => requests,
  }
}

/**
 * navigator.locks に偽の LockManager を入れる（テスト後は removeNavigatorLocks で外す）
 * @param manager - 入れる LockManager
 * @returns 戻り値なし
 */
export function installNavigatorLocks(manager: LockManager): void {
  Object.defineProperty(navigator, 'locks', { value: manager, configurable: true, writable: true })
}

/**
 * navigator.locks を取り除く（Web Locks が無いブラウザの状態に戻す）
 * @returns 戻り値なし
 */
export function removeNavigatorLocks(): void {
  Reflect.deleteProperty(navigator, 'locks')
}
