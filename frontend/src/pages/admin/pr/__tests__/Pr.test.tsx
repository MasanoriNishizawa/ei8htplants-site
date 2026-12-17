/**
 * 管理画面「広報」（Pr.tsx と PrProposalCard.tsx）の画面テスト。API は MSW のモック（src/mocks/handlers.ts）で受ける
 *
 * 確かめること:
 * 1. 一覧: 既定の絞り込みで 3 件・注意書き・状態の帯・空表示・API 失敗と再読み込み
 * 2. 状態の帯: 鍵の未設定・今日の提案が作れなかった・状態の読み込み失敗
 * 3. 絞り込みを変えると、その条件で取り直される
 * 4. カード: コピー・編集（X の 280 超で保存不可・保存の成功と 422）・採用・却下の理由・記事の下書き化
 * 5. 実行の履歴タブ
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, within, fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { http, HttpResponse } from 'msw'
import { server } from '../../../../mocks/node'
import AdminPr from '../Pr'
import { todayJst } from '../../../../lib/localDate'
import { makeInfo, makeRun } from './prTestUtils'

// 認証を省略して、api の通信が MSW まで届くようにする（本物のログインは使わない）
vi.mock('../../../../lib/devAuth', () => ({ SKIP_ADMIN_AUTH: true, DEV_SKIP_AUTH_TOKEN: 'test-token' }))

/**
 * 広報ページを描画して、最初の一覧が出るまで待つ
 * @returns 戻り値なし
 */
async function renderPr() {
  render(<MemoryRouter><AdminPr /></MemoryRouter>)
  await screen.findByText('週末の鉢のご案内')
}

/**
 * 題でカード（article 要素）を探す
 * @param title - カードの題
 * @returns カードの要素
 */
function cardOf(title: string): HTMLElement {
  return screen.getByRole('heading', { name: title }).closest('article') as HTMLElement
}

beforeEach(() => {
  // コピーのテストで差し替える。ここでは既定の空の実装を入れておく
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn().mockResolvedValue(undefined) }, configurable: true })
})

describe('一覧', () => {
  it('既定の絞り込み（提案中・今日）で、モックの 3 件がブランド・チャンネルつきで並ぶ', async () => {
    await renderPr()
    expect(screen.getByRole('heading', { name: '広報' })).toBeInTheDocument()
    expect(screen.getAllByRole('article')).toHaveLength(3)
    expect(screen.getByText('今週のひとこと')).toBeInTheDocument()
    expect(screen.getByText('植物の置き場所の話')).toBeInTheDocument()
    const card = within(cardOf('週末の鉢のご案内'))
    expect(card.getByText('HUE by ei8ht plants')).toBeInTheDocument()
    expect(card.getByText('Instagram')).toBeInTheDocument()
    expect(card.getByText('提案中')).toBeInTheDocument()
    expect(card.getByText('#HUE #観葉植物')).toBeInTheDocument()
    expect(card.getByText('根拠: 週末の来店が増える時期のため')).toBeInTheDocument()
    expect(card.getByText('画像の案: 窓辺に置いた鉢の写真')).toBeInTheDocument()
  })

  it('注意書きと、状態の帯（今日の提案の件数・今月の呼び出し・手動生成の残り・直近の実行）が出る', async () => {
    await renderPr()
    expect(screen.getByText('AI が作った案です。価格・日付・事実を確認してから使ってください。')).toBeInTheDocument()
    expect(await screen.findByText('今日の提案: 3 件')).toBeInTheDocument()
    expect(screen.getByText('今月の AI 呼び出し: 3 / 100 回')).toBeInTheDocument()
    expect(screen.getByText('今日の手動生成の残り: 3 回')).toBeInTheDocument()
    expect(screen.getByText('直近の実行: まだありません')).toBeInTheDocument()
    expect(screen.queryByText('広報用の鍵が設定されていません')).not.toBeInTheDocument()
  })

  it('条件に合う案がないと「この条件の案はありません。」を出す', async () => {
    server.use(http.get('/api/pr/proposals', () => HttpResponse.json([])))
    render(<MemoryRouter><AdminPr /></MemoryRouter>)
    expect(await screen.findByText('この条件の案はありません。')).toBeInTheDocument()
    expect(screen.queryByRole('article')).not.toBeInTheDocument()
  })

  it('一覧の API が 500 で失敗すると、エラーと「再読み込み」が出て、押すと取り直せる', async () => {
    server.use(http.get('/api/pr/proposals', () => HttpResponse.json({ detail: 'boom' }, { status: 500 }), { once: true }))
    render(<MemoryRouter><AdminPr /></MemoryRouter>)
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('提案の読み込みに失敗しました')
    // 取り直すときは既定のハンドラ（成功）に戻す
    server.resetHandlers()
    fireEvent.click(within(alert).getByRole('button', { name: '再読み込み' }))
    expect(await screen.findByText('週末の鉢のご案内')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})

describe('状態の帯', () => {
  it('鍵が未設定だと赤い帯の文言が出て、「もう一案つくる」が押せない', async () => {
    server.use(http.get('/api/pr/status', () => HttpResponse.json(makeInfo({ configured: false }))))
    await renderPr()
    expect(await screen.findByText('広報用の鍵が設定されていません')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'もう一案つくる' })).toBeDisabled()
  })

  it('今日の実行が失敗で、今日の提案が 1 件もないと「今日の提案は作れませんでした」が出る', async () => {
    server.use(
      http.get('/api/pr/status', () => HttpResponse.json(makeInfo({
        has_proposals_today: false, proposals_today: 0, latest_run: makeRun({ status: 'failed', error_summary: 'x' }),
      }))),
      http.get('/api/pr/proposals', () => HttpResponse.json([])),
    )
    render(<MemoryRouter><AdminPr /></MemoryRouter>)
    expect(await screen.findByText('今日の提案は作れませんでした')).toBeInTheDocument()
    expect(screen.getByText('今日の提案: まだありません')).toBeInTheDocument()
    expect(screen.getByText(/直近の実行: .*（失敗）/)).toBeInTheDocument()
  })

  it('失敗した実行でも、今日の提案がすでにあれば失敗の帯は出さない', async () => {
    server.use(http.get('/api/pr/status', () => HttpResponse.json(makeInfo({ latest_run: makeRun({ status: 'failed' }) }))))
    await renderPr()
    expect(await screen.findByText('今日の提案: 3 件')).toBeInTheDocument()
    expect(screen.queryByText('今日の提案は作れませんでした')).not.toBeInTheDocument()
  })

  it('状態の API が失敗しても一覧は使え、「状態を読み込めませんでした。」だけが出る', async () => {
    server.use(http.get('/api/pr/status', () => HttpResponse.json({ detail: 'x' }, { status: 500 })))
    await renderPr()
    expect(await screen.findByText('状態を読み込めませんでした。')).toBeInTheDocument()
    expect(screen.queryByText(/今月の AI 呼び出し/)).not.toBeInTheDocument()
  })
})

describe('絞り込み', () => {
  it('チャンネルを変えると、その条件で取り直して該当の案だけになる', async () => {
    await renderPr()
    fireEvent.change(screen.getByLabelText('チャンネル'), { target: { value: 'x' } })
    await waitFor(() => expect(screen.getAllByRole('article')).toHaveLength(1))
    expect(screen.getByText('今週のひとこと')).toBeInTheDocument()
  })

  it('古い絞り込みの応答が後から返っても、最新の条件の一覧を上書きしない', async () => {
    /** 最初の取得（チャンネル指定なし）の応答を遅らせるための解除関数 */
    let releaseFirst: () => void = () => {}
    /** 最初の取得を止めておく Promise */
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
    server.use(http.get('/api/pr/proposals', async ({ request }) => {
      // チャンネル指定なしの取得だけ遅らせる。指定ありは X の 1 件を即座に返す
      if (!new URL(request.url).searchParams.get('channel')) {
        await firstGate
        return HttpResponse.json([
          { id: 'old-1', brand: 'hue', channel: 'instagram', status: 'proposed', title: '古い条件の案', body: 'a', hashtags: [], rationale: '', image_idea: '', target_date: todayJst(), article_id: null },
        ])
      }
      return HttpResponse.json([
        { id: 'new-1', brand: 'hue', channel: 'x', status: 'proposed', title: '新しい条件の案', body: 'b', hashtags: [], rationale: '', image_idea: '', target_date: todayJst(), article_id: null },
      ])
    }))
    render(<MemoryRouter><AdminPr /></MemoryRouter>)
    fireEvent.change(screen.getByLabelText('チャンネル'), { target: { value: 'x' } })
    expect(await screen.findByText('新しい条件の案')).toBeInTheDocument()
    // 古い取得を今になって返す
    releaseFirst()
    await new Promise((r) => setTimeout(r, 50))
    expect(screen.getByText('新しい条件の案')).toBeInTheDocument()
    expect(screen.queryByText('古い条件の案')).not.toBeInTheDocument()
  })

  it('取り直すときに、状態・ブランド・チャンネル・日付のうち値のあるものだけをクエリに付ける', async () => {
    /** 受け取ったクエリの記録 */
    const queries: string[] = []
    server.use(http.get('/api/pr/proposals', ({ request }) => {
      queries.push(new URL(request.url).search)
      return HttpResponse.json([])
    }))
    render(<MemoryRouter><AdminPr /></MemoryRouter>)
    await screen.findByText('この条件の案はありません。')
    // 1. 最初は状態（提案中）と今日の日付
    expect(queries[0]).toMatch(/^\?status=proposed&date=\d{4}-\d{2}-\d{2}$/)
    // 2. 状態を「すべて」、ブランドを選ぶ
    fireEvent.change(screen.getByLabelText('状態'), { target: { value: '' } })
    fireEvent.change(screen.getByLabelText('ブランド'), { target: { value: 'hue' } })
    await waitFor(() => expect(queries[queries.length - 1]).toMatch(/^\?brand=hue&date=/))
    expect(queries[queries.length - 1]).not.toContain('status=')
    // 3. 日付を消す
    fireEvent.change(screen.getByLabelText('日付'), { target: { value: '' } })
    await waitFor(() => expect(queries[queries.length - 1]).toBe('?brand=hue'))
  })

  it('状態を「却下」に変えると、提案中の案は消えて空表示になる', async () => {
    await renderPr()
    fireEvent.change(screen.getByLabelText('状態'), { target: { value: 'rejected' } })
    expect(await screen.findByText('この条件の案はありません。')).toBeInTheDocument()
  })
})

describe('カードの操作: コピー', () => {
  it('SNS は「本文 + 空行 + #タグ」をクリップボードに入れ、「コピーしました」が出る', async () => {
    await renderPr()
    fireEvent.click(within(cardOf('週末の鉢のご案内')).getByRole('button', { name: '本文をコピー' }))
    expect(await screen.findByText('コピーしました')).toBeInTheDocument()
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('陶器の鉢に入った小さな植物が届きました。\n\n#HUE #観葉植物')
  })

  it('タグがない案は本文だけ、記事も本文だけをコピーする', async () => {
    await renderPr()
    fireEvent.click(within(cardOf('今週のひとこと')).getByRole('button', { name: '本文をコピー' }))
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith('育てやすい植物をそろえています。'))
    fireEvent.click(within(cardOf('植物の置き場所の話')).getByRole('button', { name: '本文をコピー' }))
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith('## 光の入り方\n\n窓からの距離で光の量は大きく変わります。'))
  })

  it('クリップボードに書けないと、エラーの文言が出る', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) }, configurable: true })
    await renderPr()
    fireEvent.click(within(cardOf('週末の鉢のご案内')).getByRole('button', { name: '本文をコピー' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('コピーできませんでした')
  })
})

describe('カードの操作: 編集', () => {
  /**
   * X の案の編集を始めて、題・本文・タグの入力欄を返す
   * @returns 題・本文・タグの入力欄と、カードの検索
   */
  async function startEditX() {
    await renderPr()
    const card = cardOf('今週のひとこと')
    fireEvent.click(within(card).getByRole('button', { name: '編集' }))
    const [title, body, tags] = within(card).getAllByRole('textbox')
    return { card: within(card), title, body, tags }
  }

  it('編集を押すと今の内容が入力欄に入り、文字数（本文 32 / 280）が出る', async () => {
    const { card, title, body, tags } = await startEditX()
    expect(title).toHaveValue('今週のひとこと')
    expect(body).toHaveValue('育てやすい植物をそろえています。')
    expect(tags).toHaveValue('')
    expect(card.getByText(/本文（32 \/ 280/)).toBeInTheDocument()
    expect(card.getByText(/ハッシュタグ（0 \/ 2 個/)).toBeInTheDocument()
  })

  it('X の本文が 281 以上になると警告が出て保存できない。280 ちょうどなら保存できる', async () => {
    const { card, body } = await startEditX()
    fireEvent.change(body, { target: { value: 'あ'.repeat(141) } })
    expect(card.getByText(/本文が長すぎます（280/)).toBeInTheDocument()
    expect(card.getByRole('button', { name: '保存' })).toBeDisabled()
    fireEvent.change(body, { target: { value: 'あ'.repeat(140) } })
    expect(card.queryByText(/本文が長すぎます/)).not.toBeInTheDocument()
    expect(card.getByRole('button', { name: '保存' })).toBeEnabled()
  })

  it('ハッシュタグも文字数に含める（本文 138 字 + 「#a」で 280 を超える）', async () => {
    const { card, body, tags } = await startEditX()
    // 本文 276 + 空行 2 + '#a' 2 = 280 でちょうど
    fireEvent.change(body, { target: { value: 'あ'.repeat(138) } })
    fireEvent.change(tags, { target: { value: '#a' } })
    expect(card.getByRole('button', { name: '保存' })).toBeEnabled()
    fireEvent.change(tags, { target: { value: '#ab' } })
    expect(card.getByRole('button', { name: '保存' })).toBeDisabled()
  })

  it('ハッシュタグが上限（X は 2 個）を超えるか、題・本文が空だと保存できない', async () => {
    const { card, title, body, tags } = await startEditX()
    fireEvent.change(tags, { target: { value: '#a #b #c' } })
    expect(card.getByText('ハッシュタグは 2 個までです')).toBeInTheDocument()
    expect(card.getByRole('button', { name: '保存' })).toBeDisabled()
    fireEvent.change(tags, { target: { value: '#a #b' } })
    expect(card.getByRole('button', { name: '保存' })).toBeEnabled()
    fireEvent.change(title, { target: { value: '  ' } })
    expect(card.getByText('題と本文を入れてください')).toBeInTheDocument()
    expect(card.getByRole('button', { name: '保存' })).toBeDisabled()
    fireEvent.change(title, { target: { value: '題' } })
    fireEvent.change(body, { target: { value: '' } })
    expect(card.getByRole('button', { name: '保存' })).toBeDisabled()
  })

  it('保存すると変えた項目だけを PATCH で送り、画面が更新されて「編集した」の印が付く', async () => {
    /** 受け取った PATCH の本文 */
    let sent: unknown = null
    server.use(http.patch('/api/pr/proposals/:id', async ({ request }) => {
      sent = await request.json()
      return HttpResponse.json({
        id: 'mock-pr-2', target_date: '2026-01-01', channel: 'x', brand: 'ei8htplants', title: '新しい題', body: '育てやすい植物をそろえています。',
        hashtags: ['a'], rationale: '', source_refs: [], image_idea: '', topic_key: '', status: 'proposed', reject_reason: null,
        edited: true, article_id: null, run_id: 'r', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
      })
    }))
    const { title, tags } = await startEditX()
    fireEvent.change(title, { target: { value: '新しい題' } })
    fireEvent.change(tags, { target: { value: '＃a' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(await screen.findByRole('heading', { name: '新しい題' })).toBeInTheDocument()
    expect(sent).toEqual({ title: '新しい題', hashtags: ['a'] })
    const card = within(cardOf('新しい題'))
    expect(card.getByText('編集した')).toBeInTheDocument()
    expect(card.getByText('#a')).toBeInTheDocument()
  })

  it('何も変えずに保存すると、通信せずに編集を閉じる', async () => {
    /** PATCH の呼び出し回数 */
    let calls = 0
    server.use(http.patch('/api/pr/proposals/:id', () => { calls += 1; return HttpResponse.json({}) }))
    const { card } = await startEditX()
    fireEvent.click(card.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(card.queryByRole('button', { name: '保存' })).not.toBeInTheDocument())
    expect(calls).toBe(0)
  })

  it('保存が 422 で弾かれると、項目名つきの日本語のエラーが出て、編集は開いたまま', async () => {
    server.use(http.patch('/api/pr/proposals/:id', () => HttpResponse.json(
      { detail: [{ loc: ['body', 'title'], msg: 'x', type: 'string_too_long' }] }, { status: 422 })))
    const { card, title } = await startEditX()
    fireEvent.change(title, { target: { value: '変更' } })
    fireEvent.click(card.getByRole('button', { name: '保存' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('保存に失敗しました（入力内容を確認してください: タイトル: 長すぎます）')
    expect(card.getByRole('button', { name: '保存' })).toBeInTheDocument()
    expect(title).toHaveValue('変更')
  })

  it('キャンセルは、変更がなければそのまま閉じ、変更があれば確認して、取りやめれば開いたまま', async () => {
    const { card, body } = await startEditX()
    fireEvent.click(card.getByRole('button', { name: 'キャンセル' }))
    expect(card.queryByRole('button', { name: '保存' })).not.toBeInTheDocument()
    fireEvent.click(card.getByRole('button', { name: '編集' }))
    fireEvent.change(screen.getAllByRole('textbox')[1], { target: { value: '変更' } })
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    fireEvent.click(card.getByRole('button', { name: 'キャンセル' }))
    expect(confirmSpy).toHaveBeenCalled()
    expect(card.getByRole('button', { name: '保存' })).toBeInTheDocument()
    confirmSpy.mockReturnValue(true)
    fireEvent.click(card.getByRole('button', { name: 'キャンセル' }))
    expect(card.queryByRole('button', { name: '保存' })).not.toBeInTheDocument()
    expect(body).not.toBeInTheDocument()
  })
})

describe('カードの操作: 採用・却下', () => {
  it('採用すると POST /adopt が送られ、状態が「採用済み」に変わって、採用ボタンが消える', async () => {
    await renderPr()
    fireEvent.click(within(cardOf('週末の鉢のご案内')).getByRole('button', { name: '採用（投稿した）' }))
    await waitFor(() => expect(within(cardOf('週末の鉢のご案内')).getByText('採用済み')).toBeInTheDocument())
    expect(within(cardOf('週末の鉢のご案内')).queryByRole('button', { name: '採用（投稿した）' })).not.toBeInTheDocument()
  })

  it('採用が失敗すると「採用に失敗しました」が出て、状態は変わらない', async () => {
    server.use(http.post('/api/pr/proposals/:id/adopt', () => HttpResponse.json({ detail: '採用できない' }, { status: 409 })))
    await renderPr()
    fireEvent.click(within(cardOf('週末の鉢のご案内')).getByRole('button', { name: '採用（投稿した）' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('採用に失敗しました')
    expect(within(cardOf('週末の鉢のご案内')).getByText('提案中')).toBeInTheDocument()
  })

  it('却下を押すと理由の選択が出て、選んだ理由が reason で送られ、状態が「却下」になり理由が表示される', async () => {
    /** 受け取った却下の本文 */
    let sent: unknown = null
    server.use(http.post('/api/pr/proposals/:id/reject', async ({ params, request }) => {
      sent = await request.json()
      return HttpResponse.json({
        id: params.id, target_date: '2026-01-01', channel: 'instagram', brand: 'hue', title: '週末の鉢のご案内', body: '本文', hashtags: [],
        rationale: '', source_refs: [], image_idea: '', topic_key: '', status: 'rejected', reject_reason: (sent as { reason: string }).reason,
        edited: false, article_id: null, run_id: 'r', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
      })
    }))
    await renderPr()
    const card = within(cardOf('週末の鉢のご案内'))
    fireEvent.click(card.getByRole('button', { name: '却下' }))
    fireEvent.change(card.getByRole('combobox'), { target: { value: '重複' } })
    fireEvent.click(card.getByRole('button', { name: '却下する' }))
    await waitFor(() => expect(within(cardOf('週末の鉢のご案内')).getByText('却下')).toBeInTheDocument())
    expect(sent).toEqual({ reason: '重複' })
    expect(within(cardOf('週末の鉢のご案内')).getByText('却下の理由: 重複')).toBeInTheDocument()
    // 却下したあとは「編集」ボタンも出ない
    expect(within(cardOf('週末の鉢のご案内')).queryByRole('button', { name: '編集' })).not.toBeInTheDocument()
  })

  it('理由を選ばずに却下すると、空のオブジェクト {} が送られる', async () => {
    /** 受け取った却下の本文 */
    let sent: unknown = null
    server.use(http.post('/api/pr/proposals/:id/reject', async ({ request }) => {
      sent = await request.json()
      return HttpResponse.json({ detail: 'x' }, { status: 500 })
    }))
    await renderPr()
    const card = within(cardOf('今週のひとこと'))
    fireEvent.click(card.getByRole('button', { name: '却下' }))
    fireEvent.click(card.getByRole('button', { name: '却下する' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('却下に失敗しました')
    expect(sent).toEqual({})
  })
})

describe('カードの操作: 記事の下書き化', () => {
  it('記事の案にだけ「記事の下書きにする」が出る', async () => {
    await renderPr()
    expect(within(cardOf('植物の置き場所の話')).getByRole('button', { name: '記事の下書きにする' })).toBeInTheDocument()
    expect(within(cardOf('今週のひとこと')).queryByRole('button', { name: '記事の下書きにする' })).not.toBeInTheDocument()
  })

  it('押すと下書きができ、「記事管理で開く」のリンクと案内が出て、状態が「記事化済み」になる', async () => {
    await renderPr()
    fireEvent.click(within(cardOf('植物の置き場所の話')).getByRole('button', { name: '記事の下書きにする' }))
    expect(await screen.findByText('記事管理に下書きを作りました')).toBeInTheDocument()
    const card = within(cardOf('植物の置き場所の話'))
    expect(card.getByRole('link', { name: '記事管理で開く' })).toHaveAttribute('href', '/admin/articles')
    expect(card.getByText('記事化済み')).toBeInTheDocument()
    expect(card.queryByRole('button', { name: '記事の下書きにする' })).not.toBeInTheDocument()
    // 記事化済みの案は編集できない
    expect(card.queryByRole('button', { name: '編集' })).not.toBeInTheDocument()
  })

  it('すでに作成済み（created が false）なら「すでに下書きを作成済みです」を出す', async () => {
    server.use(http.post('/api/pr/proposals/:id/make-article', () => HttpResponse.json({ article_id: 'a-1', created: false })))
    await renderPr()
    fireEvent.click(within(cardOf('植物の置き場所の話')).getByRole('button', { name: '記事の下書きにする' }))
    expect(await screen.findByText('すでに下書きを作成済みです')).toBeInTheDocument()
    expect(screen.queryByText('記事管理に下書きを作りました')).not.toBeInTheDocument()
  })

  it('失敗すると「記事の下書き化に失敗しました」が出る', async () => {
    server.use(http.post('/api/pr/proposals/:id/make-article', () => HttpResponse.json({ detail: '本文が空です' }, { status: 400 })))
    await renderPr()
    fireEvent.click(within(cardOf('植物の置き場所の話')).getByRole('button', { name: '記事の下書きにする' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('記事の下書き化に失敗しました')
  })
})

describe('実行の履歴タブ', () => {
  it('履歴がなければ案内が出る', async () => {
    await renderPr()
    fireEvent.click(screen.getByRole('tab', { name: '実行の履歴' }))
    expect(await screen.findByText('実行の履歴はまだありません。')).toBeInTheDocument()
  })

  it('履歴があれば表になり、API が失敗すると再読み込みつきのエラーが出る', async () => {
    server.use(http.get('/api/pr/runs', () => HttpResponse.json([makeRun({ kind: 'manual' })])))
    await renderPr()
    fireEvent.click(screen.getByRole('tab', { name: '実行の履歴' }))
    expect(await screen.findByRole('table')).toBeInTheDocument()
    expect(screen.getByText('手動')).toBeInTheDocument()
    // 提案のタブに戻ってからもう一度開き、今度は失敗させる
    fireEvent.click(screen.getByRole('tab', { name: '提案' }))
    server.use(http.get('/api/pr/runs', () => HttpResponse.json({ detail: 'x' }, { status: 500 })))
    fireEvent.click(screen.getByRole('tab', { name: '実行の履歴' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('履歴の読み込みに失敗しました')
    expect(within(alert).getByRole('button', { name: '再読み込み' })).toBeInTheDocument()
  })
})
