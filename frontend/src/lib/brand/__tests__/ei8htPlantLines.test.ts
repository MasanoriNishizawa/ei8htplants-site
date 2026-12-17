/**
 * lib/brand/ei8htPlantLines.ts（ei8ht plants の植物 4 種類のデータ）のテスト
 * ブランドトップと植物のページが同じ一覧を使うので、数・並び・id・文言の欠けがないことを確かめる
 */
import { describe, it, expect } from 'vitest'
import { EI8HT_PLANT_LINES } from '../ei8htPlantLines'

describe('EI8HT_PLANT_LINES', () => {
  it('種類は 4 つで、Agave・Caudiciforms・Shrubs・Succulents の順に並ぶ', () => {
    expect(EI8HT_PLANT_LINES.map((l) => l.nameEn)).toEqual(['Agave', 'Caudiciforms', 'Shrubs', 'Succulents'])
    expect(EI8HT_PLANT_LINES.map((l) => l.nameJa)).toEqual(['アガベ', '塊根植物', '灌木・樹木', '多肉植物'])
  })

  it('id は plant-01〜plant-04 で重ならない', () => {
    const ids = EI8HT_PLANT_LINES.map((l) => l.id)
    expect(ids).toEqual(['plant-01', 'plant-02', 'plant-03', 'plant-04'])
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('どの種類も、日本語・英語の説明文と飾りの 1 文字が空ではない', () => {
    EI8HT_PLANT_LINES.forEach((l) => {
      expect(l.copyJa.trim()).not.toBe('')
      expect(l.copyEn.trim()).not.toBe('')
      expect([...l.mark]).toHaveLength(1)
    })
  })

  it('飾りの文字は種類ごとに違う', () => {
    const marks = EI8HT_PLANT_LINES.map((l) => l.mark)
    expect(new Set(marks).size).toBe(marks.length)
  })
})
