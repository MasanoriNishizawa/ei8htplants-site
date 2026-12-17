/**
 * ei8ht plants が扱う植物のライン（種類）の一覧。
 * ブランドトップ（/ei8htplants）の一覧と、植物のページ（/ei8htplants/plants）の両方で使い、
 * 2 つのページで種類の数・名前が食い違わないようにする。
 */
export interface Ei8htPlantLine {
  /** ページ内リンクの行き先に使う id（/ei8htplants/plants#plant-01 など。画面には出さない） */
  id: string
  /** 英語の名前（英語表示のときの名前と、植物のページの大きな見出し） */
  nameEn: string
  /** 日本語の名前 */
  nameJa: string
  /** 日本語の説明文 */
  copyJa: string
  /** 英語の説明文 */
  copyEn: string
  /** 植物のページの飾りの図に大きく置く 1 文字（飾りなので読み上げない） */
  mark: string
}

/** 植物のラインの一覧（並び順のとおりに表示する） */
export const EI8HT_PLANT_LINES: readonly Ei8htPlantLine[] = [
  { id: 'plant-01', nameEn: 'Agave', nameJa: 'アガベ', copyJa: '鋸歯や葉先がつくる力強いシルエット。育つ環境によって変わる表情も魅力です。', copyEn: 'Sculptural rosettes and defined edges, with forms shaped by their growing conditions.', mark: 'A' },
  { id: 'plant-02', nameEn: 'Caudiciforms', nameJa: '塊根植物', copyJa: '幹や根に蓄えられた時間を楽しむ植物。芽吹きや休眠を通じて季節を感じます。', copyEn: 'Plants that hold time in their trunks and roots, revealing the seasons through growth and dormancy.', mark: 'C' },
  { id: 'plant-03', nameEn: 'Shrubs', nameJa: '灌木・樹木', copyJa: '枝ぶりや葉の重なりに、自然の景色を感じるライン。', copyEn: 'Branching forms and layered leaves that carry a sense of landscape.', mark: 'S' },
  { id: 'plant-04', nameEn: 'Succulents', nameJa: '多肉植物', copyJa: '小さな姿に詰まった多彩なフォルム。はじめての一株に向く植物も揃えています。', copyEn: 'A wide range of compact forms, including plants that are easy to start with.', mark: '∞' },
]
