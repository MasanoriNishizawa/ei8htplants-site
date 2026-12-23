/** 認証不要の JSON API 呼び出し（パスとオプションを渡して、応答の JSON を T として受け取る）の型 */
export type JsonRequest = <T>(path: string, options?: RequestInit) => Promise<T>

/** 認証付き（管理者などのログイン情報を付けて送る）JSON API 呼び出しの型 */
export type AuthJsonRequest = <T>(path: string, options?: RequestInit) => Promise<T>

/** 共通の HTTP エラー変換を介さない、生の fetch 関数の型（キャンセル・チャットなどの API で使う） */
export type RawFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
