// Vitest の全テストの前に読み込む準備ファイル（vitest.config.ts の setupFiles）。
// toBeInTheDocument などの判定を使えるようにし、API を MSW のモックで受ける
import '@testing-library/jest-dom/vitest'
import { beforeAll, afterEach, afterAll } from 'vitest'
import { configure } from '@testing-library/react'
import { server } from '../mocks/node'
// 保存（PUT）でメモリに持ったモックの値をテストごとに初期状態へ戻す
import { resetSavedMockData } from '../mocks/handlers'

// findBy・waitFor の待ち時間を、既定の 1 秒から 5 秒に延ばす。
// 全テストをまとめて流してマシンの負荷が高いとき、重い画面（購入画面・送料表など）の表示待ちが先に時間切れになって、
// 毎回別のテストが落ちる（単独で流すと通る）ことがあったため。表示が速いテストの所要時間は変わらない
configure({ asyncUtilTimeout: 5000 })

// 全テストの前にモックを起動する。モックの無い通信は警告だけ出す（テストは止めない）
beforeAll(() => server.listen({ onUnhandledRequest: 'warn' }))
afterEach(() => {
  // 1. テスト内で上書きしたハンドラを戻す
  server.resetHandlers()
  // 2. 保存された管理情報・収支を消す
  resetSavedMockData()
})
// 全テストのあとにモックを止める
afterAll(() => server.close())
