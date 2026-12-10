/**
 * frontend/index.html の viewport 設定のテスト
 * - interactive-widget=resizes-content を含む（キーボードが出ると見える範囲が縮む）
 * - maximum-scale・user-scalable=no を含まない（ピンチ拡大を禁止しない。アクセシビリティ）
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

/** index.html の viewport メタタグの content 値 */
const viewport = (() => {
  const html = readFileSync(resolve(__dirname, '../../../index.html'), 'utf-8')
  return html.match(/<meta\s+name="viewport"\s+content="([^"]*)"/)?.[1] ?? ''
})()

describe('index.html の viewport', () => {
  it('interactive-widget=resizes-content が含まれる', () => {
    expect(viewport).toContain('interactive-widget=resizes-content')
  })
  it('width=device-width が含まれる', () => {
    expect(viewport).toContain('width=device-width')
  })
  it('maximum-scale・user-scalable=no が含まれない（拡大を禁止しない）', () => {
    expect(viewport).not.toContain('maximum-scale')
    expect(viewport).not.toMatch(/user-scalable\s*=\s*(no|0)/)
  })
})
