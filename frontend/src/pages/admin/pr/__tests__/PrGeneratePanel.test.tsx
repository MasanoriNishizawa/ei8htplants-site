/**
 * 「もう一案つくる」（PrGeneratePanel.tsx）のテスト。API は MSW のモックで受ける
 *
 * 確かめること:
 * 1. 実行中の「作成中です」と二重押しの防止
 * 2. 送る内容（ブランド・記事も作る）と、429・503・409・502 などの文言
 * 3. 通信エラーで「もう一度送る」が出て、再送は同じ request_id。条件を変えると新しい request_id
 * 4. 成功後に結果が出て、一覧が取り直される
 * 5. 鍵の未設定・残り 0 回のときは押せない
 */
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { http, HttpResponse } from 'msw'
import { server } from '../../../../mocks/node'
import AdminPr from '../Pr'
import PrGeneratePanel from '../PrGeneratePanel'
import { makeInfo } from './prTestUtils'

// 認証を省略して、api の通信が MSW まで届くようにする
vi.mock('../../../../lib/devAuth', () => ({ SKIP_ADMIN_AUTH: true, DEV_SKIP_AUTH_TOKEN: 'test-token' }))

/** 成功の応答の本文 */
const okBody = { status: 'succeeded', run_id: 'r1', target_date: '2026-01-01', proposals_saved: 2, discarded_count: 1, discard_reasons: {}, brand_results: {} }

/**
 * パネルだけを描画する
 * @param over - 渡す状態（既定は鍵あり・残り 3 回）
 * @returns onGenerated のモック
 */
function renderPanel(over: Parameters<typeof makeInfo>[0] = {}) {
  const onGenerated = vi.fn()
  render(<PrGeneratePanel info={makeInfo(over)} onGenerated={onGenerated} />)
  return { onGenerated }
}

/**
 * 生成の API を上書きして、受け取った本文を記録する
 * @param status - 返すステータス
 * @param body - 返す本文
 * @returns 受け取った本文の配列
 */
function mockGenerate(status: number, body: unknown) {
  /** 受け取った本文の記録 */
  const received: Record<string, unknown>[] = []
  server.use(http.post('/api/pr/generate', async ({ request }) => {
    received.push((await request.json()) as Record<string, unknown>)
    return HttpResponse.json(body as never, { status })
  }))
  return received
}

describe('実行中', () => {
  it('実行中は「作成中です」が出て、ボタンとチェックが押せず、二重に押しても 1 回しか送らない', async () => {
    /** 生成の完了を待たせる仕掛け */
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => { release = r })
    /** 送られた回数 */
    let calls = 0
    server.use(http.post('/api/pr/generate', async () => {
      calls += 1
      await gate
      return HttpResponse.json(okBody)
    }))
    renderPanel()
    const button = screen.getByRole('button', { name: 'もう一案つくる' })
    fireEvent.click(button)
    expect(await screen.findByText('作成中です（数十秒かかります）')).toBeInTheDocument()
    expect(button).toBeDisabled()
    expect(screen.getByRole('checkbox', { name: '記事も作る' })).toBeDisabled()
    fireEvent.click(button)
    release()
    await screen.findByText(/作成しました。保存 2 件、条件に合わず捨てたもの 1 件/)
    expect(calls).toBe(1)
    expect(screen.queryByText('作成中です（数十秒かかります）')).not.toBeInTheDocument()
  })
})

describe('送る内容と結果', () => {
  it('何も選ばなければ request_id だけを送る（ブランドは全部、記事なし）', async () => {
    const received = mockGenerate(200, okBody)
    const { onGenerated } = renderPanel()
    fireEvent.click(screen.getByRole('button', { name: 'もう一案つくる' }))
    await screen.findByText(/作成しました/)
    expect(Object.keys(received[0])).toEqual(['request_id'])
    expect(typeof received[0].request_id).toBe('string')
    expect(onGenerated).toHaveBeenCalledTimes(1)
  })

  it('ブランドと「記事も作る」を選ぶと、brands と include_article: true を送る', async () => {
    const received = mockGenerate(200, okBody)
    renderPanel()
    fireEvent.click(screen.getByRole('checkbox', { name: 'HUE by ei8ht plants' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Habitat Oides' }))
    fireEvent.click(screen.getByRole('checkbox', { name: '記事も作る' }))
    fireEvent.click(screen.getByRole('button', { name: 'もう一案つくる' }))
    await screen.findByText(/作成しました/)
    expect(received[0]).toMatchObject({ brands: ['hue', 'habitat-oides'], include_article: true })
  })

  it('「記事だけ作る」を選ぶと articles_only: true を送り、include_article は送らない', async () => {
    const received = mockGenerate(200, okBody)
    renderPanel()
    fireEvent.click(screen.getByRole('checkbox', { name: '記事も作る' }))
    fireEvent.click(screen.getByRole('checkbox', { name: '記事だけ作る' }))
    fireEvent.click(screen.getByRole('button', { name: 'もう一案つくる' }))
    await screen.findByText(/作成しました/)
    expect(received[0]).toMatchObject({ articles_only: true })
    expect(received[0]).not.toHaveProperty('include_article')
  })

  it('「記事だけ作る」を選ぶと「記事も作る」は外れて押せない。戻すと押せる', () => {
    renderPanel()
    const also = screen.getByRole('checkbox', { name: '記事も作る' })
    const only = screen.getByRole('checkbox', { name: '記事だけ作る' })
    fireEvent.click(also)
    expect(also).toBeChecked()
    fireEvent.click(only)
    expect(only).toBeChecked()
    expect(also).not.toBeChecked()
    expect(also).toBeDisabled()
    fireEvent.click(only)
    expect(also).not.toBeDisabled()
  })

  it('選んだブランドをもう一度押すと外れる', async () => {
    const received = mockGenerate(200, okBody)
    renderPanel()
    const hue = screen.getByRole('checkbox', { name: 'HUE by ei8ht plants' })
    fireEvent.click(hue)
    fireEvent.click(hue)
    fireEvent.click(screen.getByRole('button', { name: 'もう一案つくる' }))
    await screen.findByText(/作成しました/)
    expect(received[0]).not.toHaveProperty('brands')
  })

  it('一部だけ成功したときは「一部のブランドだけ作れました。」、重複のときは受け付け済みの案内を出す', async () => {
    mockGenerate(200, { ...okBody, status: 'partial' })
    renderPanel()
    fireEvent.click(screen.getByRole('button', { name: 'もう一案つくる' }))
    expect(await screen.findByText(/一部のブランドだけ作れました。保存 2 件/)).toBeInTheDocument()
    mockGenerate(200, { ...okBody, status: 'duplicate' })
    fireEvent.click(screen.getByRole('button', { name: 'もう一案つくる' }))
    expect(await screen.findByText('同じ操作はすでに受け付け済みです。一覧を確かめてください。')).toBeInTheDocument()
  })

  it('新しく押すたびに、別の request_id で送る', async () => {
    const received = mockGenerate(200, okBody)
    renderPanel()
    fireEvent.click(screen.getByRole('button', { name: 'もう一案つくる' }))
    await waitFor(() => expect(received).toHaveLength(1))
    await screen.findByText(/作成しました/)
    fireEvent.click(screen.getByRole('button', { name: 'もう一案つくる' }))
    await waitFor(() => expect(received).toHaveLength(2))
    expect(received[0].request_id).not.toBe(received[1].request_id)
  })
})

describe('失敗の文言', () => {
  it.each([
    [429, '今日の手動生成の上限に達しました'],
    [503, '広報用の鍵が設定されていないか、設定を読めませんでした'],
    [409, '実行中です。しばらくしてから確かめてください'],
    [502, 'どのブランドの案も作れませんでした。しばらくしてからもう一度お試しください'],
    [401, 'ログインの期限が切れました。ログインし直してください'],
    [400, '作れるブランドがありません。ブランドの選択を確かめてください'],
    [422, '作成できませんでした。入力を確かめてください'],
    [500, '作成に失敗しました。しばらくしてからもう一度お試しください'],
  ])('ステータス %i のとき、「%s」を出し、「もう一度送る」は出さない', async (status, message) => {
    mockGenerate(status, { detail: 'x' })
    const { onGenerated } = renderPanel()
    fireEvent.click(screen.getByRole('button', { name: 'もう一案つくる' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(message)
    expect(screen.queryByRole('button', { name: 'もう一度送る' })).not.toBeInTheDocument()
    // 失敗しても、一覧と状態は取り直す（残り回数などが変わっているかもしれない）
    expect(onGenerated).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'もう一案つくる' })).toBeEnabled()
  })
})

describe('通信エラーと再送', () => {
  it('通信が切れると「もう一度送る」が出て、押すと同じ request_id で送り直し、成功すると消える', async () => {
    /** 受け取った request_id */
    const ids: unknown[] = []
    /** 何回目の呼び出しか */
    let n = 0
    server.use(http.post('/api/pr/generate', async ({ request }) => {
      ids.push(((await request.json()) as { request_id: string }).request_id)
      n += 1
      return n === 1 ? HttpResponse.error() : HttpResponse.json(okBody)
    }))
    const { onGenerated } = renderPanel()
    fireEvent.click(screen.getByRole('button', { name: 'もう一案つくる' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('通信が切れて、結果を確かめられませんでした')
    // 通信エラーのときは一覧を取り直さない（結果が分からないため）
    expect(onGenerated).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'もう一度送る' }))
    await screen.findByText(/作成しました/)
    expect(ids).toHaveLength(2)
    expect(ids[0]).toBe(ids[1])
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(onGenerated).toHaveBeenCalledTimes(1)
  })

  it('通信が切れたあと、条件（ブランド）を変えると「もう一度送る」は消え、新しく押すと別の request_id になる', async () => {
    /** 受け取った本文 */
    const bodies: Record<string, unknown>[] = []
    server.use(http.post('/api/pr/generate', async ({ request }) => {
      bodies.push((await request.json()) as Record<string, unknown>)
      return bodies.length === 1 ? HttpResponse.error() : HttpResponse.json(okBody)
    }))
    renderPanel()
    fireEvent.click(screen.getByRole('button', { name: 'もう一案つくる' }))
    await screen.findByRole('button', { name: 'もう一度送る' })
    fireEvent.click(screen.getByRole('checkbox', { name: 'HUE by ei8ht plants' }))
    expect(screen.queryByRole('button', { name: 'もう一度送る' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'もう一案つくる' }))
    await screen.findByText(/作成しました/)
    expect(bodies[1].request_id).not.toBe(bodies[0].request_id)
    expect(bodies[1]).toMatchObject({ brands: ['hue'] })
  })

  it('確定した失敗（429 など）のあとに押すと、新しい request_id で送る', async () => {
    /** 受け取った request_id */
    const ids: string[] = []
    server.use(http.post('/api/pr/generate', async ({ request }) => {
      ids.push(((await request.json()) as { request_id: string }).request_id)
      return ids.length === 1 ? HttpResponse.json({ detail: 'x' }, { status: 429 }) : HttpResponse.json(okBody)
    }))
    renderPanel()
    fireEvent.click(screen.getByRole('button', { name: 'もう一案つくる' }))
    await screen.findByRole('alert')
    fireEvent.click(screen.getByRole('button', { name: 'もう一案つくる' }))
    await screen.findByText(/作成しました/)
    expect(ids[0]).not.toBe(ids[1])
  })
})

describe('今回書いてほしい内容（direction）', () => {
  it('入力すると、前後の空白を除いた direction を送る', async () => {
    const received = mockGenerate(200, okBody)
    renderPanel()
    fireEvent.change(screen.getByLabelText('今回書いてほしい内容（任意）'), { target: { value: '  冬の管理を初心者向けに\n ' } })
    fireEvent.click(screen.getByRole('button', { name: 'もう一案つくる' }))
    await screen.findByText(/作成しました/)
    expect(received[0]).toMatchObject({ direction: '冬の管理を初心者向けに' })
  })

  it('空、または空白だけなら direction を送らない', async () => {
    const received = mockGenerate(200, okBody)
    renderPanel()
    fireEvent.change(screen.getByLabelText('今回書いてほしい内容（任意）'), { target: { value: '   ' } })
    fireEvent.click(screen.getByRole('button', { name: 'もう一案つくる' }))
    await screen.findByText(/作成しました/)
    expect(received[0]).not.toHaveProperty('direction')
    expect(Object.keys(received[0])).toEqual(['request_id'])
  })

  it('通信が切れたあとに入力を変えると「もう一度送る」は消え、新しい内容・新しい request_id で送る', async () => {
    /** 受け取った本文 */
    const bodies: Record<string, unknown>[] = []
    server.use(http.post('/api/pr/generate', async ({ request }) => {
      bodies.push((await request.json()) as Record<string, unknown>)
      return bodies.length === 1 ? HttpResponse.error() : HttpResponse.json(okBody)
    }))
    renderPanel()
    const box = screen.getByLabelText('今回書いてほしい内容（任意）')
    fireEvent.change(box, { target: { value: '最初の内容' } })
    fireEvent.click(screen.getByRole('button', { name: 'もう一案つくる' }))
    await screen.findByRole('button', { name: 'もう一度送る' })
    fireEvent.change(box, { target: { value: '書き直した内容' } })
    expect(screen.queryByRole('button', { name: 'もう一度送る' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'もう一案つくる' }))
    await screen.findByText(/作成しました/)
    expect(bodies[0]).toMatchObject({ direction: '最初の内容' })
    expect(bodies[1]).toMatchObject({ direction: '書き直した内容' })
    expect(bodies[1].request_id).not.toBe(bodies[0].request_id)
  })

  it('通信が切れたあとに入力を変えなければ、再送は同じ direction・同じ request_id', async () => {
    /** 受け取った本文 */
    const bodies: Record<string, unknown>[] = []
    server.use(http.post('/api/pr/generate', async ({ request }) => {
      bodies.push((await request.json()) as Record<string, unknown>)
      return bodies.length === 1 ? HttpResponse.error() : HttpResponse.json(okBody)
    }))
    renderPanel()
    fireEvent.change(screen.getByLabelText('今回書いてほしい内容（任意）'), { target: { value: '内容' } })
    fireEvent.click(screen.getByRole('button', { name: 'もう一案つくる' }))
    fireEvent.click(await screen.findByRole('button', { name: 'もう一度送る' }))
    await screen.findByText(/作成しました/)
    expect(bodies[1]).toEqual(bodies[0])
  })

  it('文字数（今の文字数 / 500 文字）が表示され、入力で変わる。上限は 500 文字', () => {
    renderPanel()
    expect(screen.getByText(/0 \/ 500 文字/)).toBeInTheDocument()
    const box = screen.getByLabelText('今回書いてほしい内容（任意）')
    fireEvent.change(box, { target: { value: 'あいうえお' } })
    expect(screen.getByText(/5 \/ 500 文字/)).toBeInTheDocument()
    expect(box).toHaveAttribute('maxlength', '500')
  })
})

describe('押せない状態', () => {
  it('鍵が未設定だと押せず、残り回数の表示も出さない', () => {
    renderPanel({ configured: false })
    expect(screen.getByRole('button', { name: 'もう一案つくる' })).toBeDisabled()
    expect(screen.queryByText(/今日の残り/)).not.toBeInTheDocument()
  })

  it('今日の残りが 0 回だと押せず、「今日の残り 0 回」が出る', () => {
    renderPanel({ manual_remaining_today: 0 })
    expect(screen.getByRole('button', { name: 'もう一案つくる' })).toBeDisabled()
    expect(screen.getByText('今日の残り 0 回')).toBeInTheDocument()
  })

  it('状態がまだ読めていない（null）ときは押せる', () => {
    render(<PrGeneratePanel info={null} onGenerated={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'もう一案つくる' })).toBeEnabled()
  })
})

describe('ページに組み込んだとき', () => {
  it('成功すると、一覧が取り直されて新しい案（追加の案）が出て、履歴にも手動の実行が増える', async () => {
    render(<MemoryRouter><AdminPr /></MemoryRouter>)
    await screen.findByText('週末の鉢のご案内')
    expect(screen.queryByText('追加の案')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'もう一案つくる' }))
    expect(await screen.findByText('追加の案')).toBeInTheDocument()
    expect(screen.getByText(/作成しました。保存 1 件/)).toBeInTheDocument()
    expect(screen.getAllByRole('article')).toHaveLength(4)
    fireEvent.click(screen.getByRole('tab', { name: '実行の履歴' }))
    expect(await screen.findByText('手動')).toBeInTheDocument()
  })
})
