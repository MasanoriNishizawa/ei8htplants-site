/**
 * 広報ページの文字まわりの関数（prText.ts）のテスト
 *
 * 確かめること:
 * 1. xWeightedLength: 日本語は 1 字 2、英数字は 1、URL は 23、280 と 281 の境目
 * 2. parseHashtags: # と全角の＃の除去・重複の除去・読点や空白での区切り
 * 3. composeText / copyTextOf: SNS は本文 + 空行 + #タグ、記事は本文だけ、タグなしは本文だけ
 * 4. countText・runStatusLabel・hashtagsToInput
 */
import { describe, it, expect } from 'vitest'
import {
  composeText, copyTextOf, countText, hashtagsToInput, parseHashtags, runStatusLabel, xWeightedLength,
} from '../prText'

describe('xWeightedLength（X の重み付きの文字数）', () => {
  it('空の文字列は 0 になる', () => {
    expect(xWeightedLength('')).toBe(0)
  })

  it('英数字と記号は 1 字を 1 と数える', () => {
    expect(xWeightedLength('abcABC123!?')).toBe(11)
  })

  it('日本語（ひらがな・カタカナ・漢字）は 1 字を 2 と数える', () => {
    expect(xWeightedLength('あいうえお')).toBe(10)
    expect(xWeightedLength('カタカナ')).toBe(8)
    expect(xWeightedLength('観葉植物')).toBe(8)
  })

  it('日本語と英数字が混ざると、それぞれの重みの合計になる', () => {
    // 'HUE' 3 + 'の' 2 + '鉢' 2 = 7
    expect(xWeightedLength('HUEの鉢')).toBe(7)
  })

  it('URL は長さによらず 1 つにつき 23 と数える', () => {
    expect(xWeightedLength('https://example.com/a')).toBe(23)
    expect(xWeightedLength('https://example.com/' + 'a'.repeat(200))).toBe(23)
    expect(xWeightedLength('http://a.b')).toBe(23)
  })

  it('URL の前後の文字は別に数え、URL が 2 つなら 46 になる', () => {
    // 'み' 2 + URL 23 = 25（URL は空白までなので、続く文字は URL に含まれる）
    expect(xWeightedLength('みhttps://example.com/xab')).toBe(25)
    // URL のあとに空白と 'ab' を置くと 2 字分が加わる
    expect(xWeightedLength('https://example.com/x ab')).toBe(23 + 1 + 2)
    expect(xWeightedLength('https://a.example/1 https://b.example/2')).toBe(23 + 1 + 23)
  })

  it('日本語 140 字ちょうど（280）は 280、141 字（282）は上限を超える', () => {
    expect(xWeightedLength('あ'.repeat(140))).toBe(280)
    expect(xWeightedLength('あ'.repeat(141))).toBe(282)
  })

  it('280 と 281 の境目: 英数字 280 字は 280、281 字は 281', () => {
    expect(xWeightedLength('a'.repeat(280))).toBe(280)
    expect(xWeightedLength('a'.repeat(281))).toBe(281)
    // 日本語 139 字（278）+ 英数字 2 字 = 280 / 3 字 = 281
    expect(xWeightedLength('あ'.repeat(139) + 'ab')).toBe(280)
    expect(xWeightedLength('あ'.repeat(139) + 'abc')).toBe(281)
  })

  it('濁点が分かれた文字（NFD）も 1 字にまとめて数える', () => {
    // 'ガ' を「カ + 濁点」に分けた形。NFC にそろえるので 1 字（2）になる
    expect(xWeightedLength('ガ')).toBe(2)
  })
})

describe('parseHashtags（ハッシュタグの入力欄の読み取り）', () => {
  it('先頭の # を外し、空白で区切って配列にする', () => {
    expect(parseHashtags('#HUE #観葉植物')).toEqual(['HUE', '観葉植物'])
  })

  it('全角の＃も外す', () => {
    expect(parseHashtags('＃HUE ＃観葉植物')).toEqual(['HUE', '観葉植物'])
  })

  it('読点・全角読点・カンマ・改行でも区切る', () => {
    expect(parseHashtags('a、b，c,d\ne')).toEqual(['a', 'b', 'c', 'd', 'e'])
  })

  it('重複は 1 つにまとめ、先に出た順を保つ', () => {
    expect(parseHashtags('#a #b #a b')).toEqual(['a', 'b'])
  })

  it('空の文字列・空白だけ・# だけは空の配列になる', () => {
    expect(parseHashtags('')).toEqual([])
    expect(parseHashtags('   ')).toEqual([])
    expect(parseHashtags('# ＃')).toEqual([])
  })

  it('# が複数付いていても全部外す。途中の # は残す', () => {
    expect(parseHashtags('##a')).toEqual(['a'])
    expect(parseHashtags('a#b')).toEqual(['a#b'])
  })
})

describe('hashtagsToInput', () => {
  it('# を付けて空白でつなぐ。空配列は空の文字列', () => {
    expect(hashtagsToInput(['HUE', '観葉植物'])).toBe('#HUE #観葉植物')
    expect(hashtagsToInput([])).toBe('')
  })
})

describe('composeText / copyTextOf（コピー用の全文）', () => {
  it('SNS は 本文 + 空行 + #タグ になる', () => {
    expect(composeText('instagram', '本文です', ['HUE', '鉢'])).toBe('本文です\n\n#HUE #鉢')
    expect(composeText('x', '本文', ['a'])).toBe('本文\n\n#a')
    expect(composeText('threads', '本文', ['a'])).toBe('本文\n\n#a')
  })

  it('記事はハッシュタグがあっても本文だけになる', () => {
    expect(composeText('article', '記事の本文', ['a', 'b'])).toBe('記事の本文')
  })

  it('SNS でもタグが無ければ本文だけ（末尾に空行を足さない）', () => {
    expect(composeText('instagram', '本文', [])).toBe('本文')
  })

  it('copyTextOf は提案のチャンネル・本文・タグから同じ形を作る', () => {
    expect(copyTextOf({ channel: 'x', body: '本文', hashtags: ['a'] })).toBe('本文\n\n#a')
    expect(copyTextOf({ channel: 'article', body: '本文', hashtags: ['a'] })).toBe('本文')
    expect(copyTextOf({ channel: 'threads', body: '本文', hashtags: [] })).toBe('本文')
  })
})

describe('countText（編集中の文字数）', () => {
  it('X は本文とタグを含めた重み付きで数える', () => {
    // 本文 'あ' 2 + 空行 2 + '#a' 2 = 6
    expect(countText('x', 'あ', ['a'])).toBe(6)
  })

  it('X 以外は文字数で数える（日本語も 1 字は 1）', () => {
    expect(countText('threads', 'あいう', [])).toBe(3)
    expect(countText('instagram', 'あ', ['a'])).toBe('あ\n\n#a'.length)
  })

  it('絵文字のようなサロゲートペアは 1 字と数える', () => {
    expect(countText('instagram', '🌱', [])).toBe(1)
  })

  it('記事はタグを数えない', () => {
    expect(countText('article', 'abc', ['x', 'y'])).toBe(3)
  })
})

describe('runStatusLabel', () => {
  it('実行の状態を日本語にする。知らない値はそのまま返す', () => {
    expect(runStatusLabel('running')).toBe('実行中')
    expect(runStatusLabel('succeeded')).toBe('成功')
    expect(runStatusLabel('partial')).toBe('一部のみ成功')
    expect(runStatusLabel('failed')).toBe('失敗')
    expect(runStatusLabel('unknown')).toBe('unknown')
  })
})

describe('xWeightedLength（URL の範囲の境界値。バックエンドと同じ数え方）', () => {
  it('URL の直後に日本語が続くと、URL は 23・日本語は 1 字 2 で数える', () => {
    // URL 23 + 「。詳細は店頭で。」8 字 × 2 = 16
    expect(xWeightedLength('https://example.com/a。詳細は店頭で。')).toBe(39)
  })

  it('URL の末尾のピリオドは URL に含めず 1 字と数える', () => {
    // URL 23 + '.' 1
    expect(xWeightedLength('https://example.com/a.')).toBe(24)
  })

  it('URL の末尾の , : ; ! ? \' ( ) も URL に含めず 1 字ずつ数える', () => {
    for (const tail of [',', ':', ';', '!', '?', "'", ')']) {
      expect(xWeightedLength(`https://example.com/a${tail}`)).toBe(24)
    }
  })

  it('URL が 2 つあれば 23 × 2 になる', () => {
    expect(xWeightedLength('https://a.com/x https://b.com/y')).toBe(23 + 1 + 23)
  })
})
