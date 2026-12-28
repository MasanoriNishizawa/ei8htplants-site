// MSW のモックの各ハンドラーで共通に使う小さな関数（現在日時・404 の応答）
import { HttpResponse } from 'msw'

/**
 * モックレコードの created_at などに使う現在日時を返す。
 * @returns 現在日時の ISO 文字列
 */
export const nowIso = () => new Date().toISOString()

/**
 * 本番と同じ FastAPI 形式の 404 応答を作る。
 * @returns detail を含む 404 応答
 */
export const notFound = () => HttpResponse.json({ detail: 'Not Found' }, { status: 404 })
