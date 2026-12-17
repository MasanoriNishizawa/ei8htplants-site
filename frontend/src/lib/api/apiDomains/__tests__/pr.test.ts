/**
 * 広報の API 操作（apiDomains/pr.ts）のテスト
 *
 * 確かめること:
 * 1. 提案の一覧: 値のある条件だけをクエリにする（条件なしなら ? を付けない）
 * 2. 各操作の HTTP メソッドとパス（id は URL エンコードされる）
 * 3. 却下: 理由がないときは空のオブジェクト {} を送る
 * 認証付きの共通関数は vi.fn に差し替えるので、通信は発生しない
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createPrApi } from '../pr'

/** 差し替えた認証付きリクエスト（呼ばれた引数を見る） */
const authRequest = vi.fn()
/** テスト対象の API 操作 */
const pr = createPrApi(authRequest as unknown as Parameters<typeof createPrApi>[0])

beforeEach(() => {
  authRequest.mockReset()
  authRequest.mockResolvedValue({})
})

describe('listProposals（提案の一覧）', () => {
  it('条件を渡さないと、クエリなしの /pr/proposals を GET する', async () => {
    await pr.listProposals()
    expect(authRequest).toHaveBeenCalledWith('/pr/proposals')
  })

  it('空のオブジェクトでもクエリは付かない', async () => {
    await pr.listProposals({})
    expect(authRequest).toHaveBeenCalledWith('/pr/proposals')
  })

  it('値のある条件だけをクエリにする', async () => {
    await pr.listProposals({ status: 'proposed', brand: 'hue', channel: 'x', date: '2026-12-17' })
    expect(authRequest).toHaveBeenCalledWith('/pr/proposals?status=proposed&brand=hue&channel=x&date=2026-12-17')
  })

  it('一部の条件だけでも、その条件だけを送る', async () => {
    await pr.listProposals({ channel: 'article' })
    expect(authRequest).toHaveBeenCalledWith('/pr/proposals?channel=article')
  })

  it('空文字の条件（すべて）は送らない', async () => {
    await pr.listProposals({ status: '' as never, brand: undefined, date: '' })
    expect(authRequest).toHaveBeenCalledWith('/pr/proposals')
  })
})

describe('各操作のメソッドとパス', () => {
  it('editProposal は PATCH で、変える項目を JSON にして送る', async () => {
    await pr.editProposal('p1', { title: '題', hashtags: ['a'] })
    expect(authRequest).toHaveBeenCalledWith('/pr/proposals/p1', {
      method: 'PATCH', body: JSON.stringify({ title: '題', hashtags: ['a'] }),
    })
  })

  it('id は URL エンコードして使う', async () => {
    await pr.adoptProposal('a/b c')
    expect(authRequest).toHaveBeenCalledWith('/pr/proposals/a%2Fb%20c/adopt', { method: 'POST' })
  })

  it('adoptProposal は POST /adopt', async () => {
    await pr.adoptProposal('p1')
    expect(authRequest).toHaveBeenCalledWith('/pr/proposals/p1/adopt', { method: 'POST' })
  })

  it('makeArticle は POST /make-article', async () => {
    await pr.makeArticle('p1')
    expect(authRequest).toHaveBeenCalledWith('/pr/proposals/p1/make-article', { method: 'POST' })
  })

  it('generate は POST /pr/generate で request_id などを JSON で送る', async () => {
    await pr.generate({ request_id: 'r1', brands: ['hue'], include_article: true })
    expect(authRequest).toHaveBeenCalledWith('/pr/generate', {
      method: 'POST', body: JSON.stringify({ request_id: 'r1', brands: ['hue'], include_article: true }),
    })
  })

  it('generate は articles_only をそのまま JSON で送る', async () => {
    await pr.generate({ request_id: 'r2', articles_only: true })
    expect(authRequest).toHaveBeenCalledWith('/pr/generate', {
      method: 'POST', body: JSON.stringify({ request_id: 'r2', articles_only: true }),
    })
  })

  it('listRuns は GET /pr/runs、status は GET /pr/status（オプションなし）', async () => {
    await pr.listRuns()
    await pr.status()
    expect(authRequest).toHaveBeenNthCalledWith(1, '/pr/runs')
    expect(authRequest).toHaveBeenNthCalledWith(2, '/pr/status')
  })
})

describe('rejectProposal（却下）', () => {
  it('理由があれば { reason } を POST /reject に送る', async () => {
    await pr.rejectProposal('p1', '重複')
    expect(authRequest).toHaveBeenCalledWith('/pr/proposals/p1/reject', { method: 'POST', body: JSON.stringify({ reason: '重複' }) })
  })

  it('理由が無ければ空のオブジェクト {} を送る', async () => {
    await pr.rejectProposal('p1')
    expect(authRequest).toHaveBeenCalledWith('/pr/proposals/p1/reject', { method: 'POST', body: '{}' })
  })

  it('理由が空文字でも {} を送る', async () => {
    await pr.rejectProposal('p1', '')
    expect(authRequest).toHaveBeenCalledWith('/pr/proposals/p1/reject', { method: 'POST', body: '{}' })
  })
})
