/*
 * 広報ページで使う、表示名・文字数の数え方・コピー用の文の組み立て（画面を持たない関数と定数）
 */
import type { PrBrand, PrChannel, PrProposal, PrStatus } from '../../../lib/api/api'

/** ブランドの表示名 */
export const BRAND_LABELS: Record<PrBrand, string> = {
  ei8htplants: 'ei8ht plants',
  'habitat-oides': 'Habitat Oides',
  hue: 'HUE by ei8ht plants',
}

/** ブランドの並び順（絞り込み・生成のチェックで使う） */
export const BRAND_ORDER: PrBrand[] = ['ei8htplants', 'habitat-oides', 'hue']

/** チャンネルの表示名 */
export const CHANNEL_LABELS: Record<PrChannel, string> = {
  instagram: 'Instagram',
  x: 'X',
  threads: 'Threads',
  article: '記事',
}

/** チャンネルの並び順 */
export const CHANNEL_ORDER: PrChannel[] = ['instagram', 'x', 'threads', 'article']

/** 提案の状態の表示名 */
export const STATUS_LABELS: Record<PrStatus, string> = {
  proposed: '提案中',
  adopted: '採用済み',
  rejected: '却下',
  drafted: '記事化済み',
}

/** 却下の理由の選択肢（空の値は「理由なし」） */
export const REJECT_REASONS = ['事実が違う', 'ブランドに合わない', '重複', '時期が合わない', 'その他']

/** チャンネルごとの編集の上限 */
export interface ChannelLimit {
  /** 題の最大文字数 */
  title: number
  /** 本文の最大文字数（X は重み付き） */
  body: number
  /** ハッシュタグの最大数 */
  tags: number
}

/** チャンネルごとの編集の上限（バックエンドの検証と同じ値） */
export const CHANNEL_LIMITS: Record<PrChannel, ChannelLimit> = {
  instagram: { title: 40, body: 2200, tags: 8 },
  x: { title: 40, body: 280, tags: 2 },
  threads: { title: 40, body: 500, tags: 3 },
  article: { title: 60, body: 3000, tags: 5 },
}

/** X で 1 字を 1 と数える文字のコードポイントの範囲（バックエンドの数え方と同じ） */
const X_LIGHT_RANGES: [number, number][] = [[0, 4351], [8192, 8205], [8208, 8223], [8242, 8247]]

/**
 * X の文字数で URL として数える形（1 つにつき 23。バックエンドの validate.py の _X_URL_RE と同じ）
 * ASCII の URL に使える文字だけを URL と見なし（URL の直後の日本語まで巻き込まない）、
 * 最後の 1 文字には . , : ; ! ? ' ( ) を使わない（末尾の句読点は URL に含めず 1 字と数える）
 */
const X_URL_RE = /https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]*[A-Za-z0-9\-_~/#[\]@$&*+=%]/g

/**
 * X の数え方で文字数を数える（日本語などは 1 字 2、英数字は 1、URL は 23）
 * 1. URL を数えて取り除く
 * 2. 残りを 1 字ずつ重みを付けて数える
 * @param text - 投稿の全文（ハッシュタグを含む）
 * @returns 重み付きの文字数
 */
export function xWeightedLength(text: string): number {
  // 1. URL
  /** URL の数 */
  const urls = (text.match(X_URL_RE) ?? []).length
  /** URL を除いた文 */
  const rest = text.replace(X_URL_RE, '').normalize('NFC')
  // 2. 1 字ずつ
  /** 合計 */
  let total = urls * 23
  for (const ch of rest) {
    /** 文字のコードポイント */
    const cp = ch.codePointAt(0) ?? 0
    total += X_LIGHT_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi) ? 1 : 2
  }
  return total
}

/**
 * 入力欄の文字列から、ハッシュタグの配列を作る（空白・読点・カンマ区切り。先頭の # は外す。重複は 1 つにする）
 * @param input - 入力欄の文字列（例: '#HUE 観葉植物'）
 * @returns # なしのハッシュタグの配列
 */
export function parseHashtags(input: string): string[] {
  /** 区切って # を外し、空を除いた値 */
  const tags = input.split(/[\s,、，]+/).map((t) => t.replace(/^[#＃]+/, '')).filter((t) => t !== '')
  return [...new Set(tags)]
}

/**
 * ハッシュタグの配列を、入力欄に出す文字列にする（# 付き・空白区切り）
 * @param tags - # なしのハッシュタグ
 * @returns 例: '#HUE #観葉植物'
 */
export function hashtagsToInput(tags: string[]): string {
  return tags.map((t) => `#${t}`).join(' ')
}

/**
 * 投稿の全文を作る（本文 + 空行 + # 付きのハッシュタグ。ハッシュタグが無ければ本文だけ）。
 * 文字数を数えるときと、SNS 向けにコピーするときに使う。記事は本文だけ
 * @param channel - チャンネル
 * @param body - 本文
 * @param hashtags - # なしのハッシュタグ
 * @returns 全文
 */
export function composeText(channel: PrChannel, body: string, hashtags: string[]): string {
  if (channel === 'article' || hashtags.length === 0) return body
  return `${body}\n\n${hashtagsToInput(hashtags)}`
}

/**
 * 本文の文字数（X は重み付き、それ以外は文字数。SNS はハッシュタグを含む）
 * @param channel - チャンネル
 * @param body - 本文
 * @param hashtags - # なしのハッシュタグ
 * @returns 数えた値
 */
export function countText(channel: PrChannel, body: string, hashtags: string[]): number {
  /** 数える対象の全文 */
  const full = composeText(channel, body, hashtags)
  return channel === 'x' ? xWeightedLength(full) : [...full].length
}

/**
 * 提案のコピー用の文を作る
 * @param p - 提案
 * @returns クリップボードに入れる文字列
 */
export function copyTextOf(p: Pick<PrProposal, 'channel' | 'body' | 'hashtags'>): string {
  return composeText(p.channel, p.body, p.hashtags)
}

/**
 * 実行の状態の表示名
 * @param status - 実行の状態（running / succeeded / partial / failed）
 * @returns 日本語の表示名（知らない値はそのまま）
 */
export function runStatusLabel(status: string): string {
  /** 状態の表示名の対応 */
  const labels: Record<string, string> = { running: '実行中', succeeded: '成功', partial: '一部のみ成功', failed: '失敗' }
  return labels[status] ?? status
}
