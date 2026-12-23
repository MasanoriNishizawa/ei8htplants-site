/** withRetry の設定 */
export interface WithRetryOptions<T> {
  /** やり直す前に待つ時間（ミリ秒）の並び。配列の長さがやり直しの回数 */
  delaysMs: readonly number[]
  /** 失敗がやり直す価値のある一時的なものか（false なら、そのまま投げる） */
  isTransient: (err: unknown) => boolean
  /**
   * 失敗を別の処理で引き取るとき（やり直さずに代わりの結果を返したいとき）に、その Promise を返す。
   * 引き取らない（やり直しの判定へ進む）ときは undefined を返す
   */
  recover?: (err: unknown) => Promise<T> | undefined
}

/**
 * 読み込み関数を、一時的な失敗なら待ってやり直して実行する（画面を開いた直後に、サーバーの一時的な不調を見せないため）
 * 1. 実行して成功すれば結果を返す
 * 2. 失敗したら、recover が引き取れるならその結果を返す
 * 3. 一時的な失敗なら、待ち時間を置いてやり直す
 * 4. 一時的でない失敗・回数を使い切ったときは、そのまま投げる
 * @param fn - 読み込みの関数
 * @param options - 待ち時間・一時的な失敗の判定・引き取り処理
 * @returns 読み込んだ結果
 */
export async function withRetry<T>(fn: () => Promise<T>, options: WithRetryOptions<T>): Promise<T> {
  /** やり直した回数 */
  let attempt = 0
  for (;;) {
    try {
      // 1. 実行
      return await fn()
    } catch (err) {
      // 2. 引き取れる失敗ならその結果を返す
      const recovered = options.recover?.(err)
      if (recovered) return recovered
      // 4. やり直さない失敗は、そのまま投げる
      if (!options.isTransient(err) || attempt >= options.delaysMs.length) throw err
      // 3. 待ってやり直す
      await new Promise<void>((resolve) => setTimeout(resolve, options.delaysMs[attempt]))
      attempt += 1
    }
  }
}
