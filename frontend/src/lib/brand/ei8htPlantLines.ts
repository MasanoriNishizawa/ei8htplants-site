/**
 * ei8ht plants が扱う植物のライン（種類）の一覧。
 * 植物のページ（/ei8htplants/plants）で使う。
 */
export interface Ei8htPlantLine {
  /** ページ内リンクの行き先に使う id（/ei8htplants/plants#plant-01 など。画面には出さない） */
  id: string
  /** 英語の名前（英語表示のときの名前と、植物のページの見出しに添える英語名） */
  nameEn: string
  /** 日本語の名前 */
  nameJa: string
  /** 日本語の説明文 */
  copyJa: string
  /** 英語の説明文 */
  copyEn: string
}

/** 植物のラインの一覧（並び順のとおりに表示する） */
export const EI8HT_PLANT_LINES: readonly Ei8htPlantLine[] = [
  {
    id: 'plant-01', nameEn: 'Agave', nameJa: 'アガベ',
    copyJa: '肉厚の葉が、中心から外へ重なるように広がって育つ植物です。葉の縁のトゲや葉先の形は品種ごとに違い、同じ品種でも、日の当たり方や風の通り方で、ぎゅっと締まった姿にも、ゆったり開いた姿にもなります。日当たりと風通しのよい場所に置き、水は土がしっかり乾いてから与えれば十分です。一株ずつ形が違うので、実物を見て選んでいただくのがいちばんです。',
    copyEn: 'Thick leaves grow outward from the center in overlapping layers. The spines along the edges and the shape of the tips differ from one variety to the next, and even within the same variety, light and airflow decide whether a plant grows tight and compact or loose and open. Give it plenty of sun and fresh air, and water only after the soil has dried out completely. No two plants look the same, so choosing one in person is the best way to find yours.',
  },
  {
    id: 'plant-02', nameEn: 'Caudex', nameJa: '塊根植物',
    copyJa: '幹や根を太らせて、そこに水や養分を蓄える植物です。ふくらんだ幹の形は、何年もかけてできあがったもの。夏に葉を広げて冬は葉を落として休む種類もあれば、その逆の種類もあり、季節によって水やりの仕方が変わります。葉が落ちても枯れたわけではありません。次に芽が動き出す時期を待つのも、塊根植物を育てる楽しみです。',
    copyEn: 'These plants swell their trunks and roots to store water and nutrients, and that rounded form takes years to develop. Some grow leaves in summer and rest bare through winter; others do the opposite, so watering changes with the season. Dropping leaves does not mean the plant has died. Waiting for the next new growth to appear is part of the pleasure of growing them.',
  },
  {
    id: 'plant-03', nameEn: 'Shrubs', nameJa: '灌木・樹木',
    copyJa: '枝の伸び方や葉の付き方で、鉢の中に小さな木の景色をつくる植物です。剪定や置き場所しだいで枝ぶりが変わるので、育てながら少しずつ自分好みの形に整えていけます。室内で育てるなら、明るい窓辺がおすすめです。季節ごとに新しい葉が出て、去年とは少し違う姿になっていくのも、木ならではの楽しみです。',
    copyEn: 'The way branches grow and leaves gather creates a small landscape of a tree within the pot. Pruning and placement shape the branches, so you can guide the plant toward the form you like as it grows. Indoors, a bright window is the best spot. Each season brings new leaves, and the tree slowly becomes a little different from how it looked the year before.',
  },
  {
    id: 'plant-04', nameEn: 'Succulents', nameJa: '多肉植物',
    copyJa: '葉や茎に水を蓄える植物です。丸い葉、とがった葉、白い粉をまとった葉など、小さな鉢の中でも形や色の違いがはっきり出ます。水やりの回数が少なくて済むので、はじめて植物を育てる方にも向いています。秋から冬にかけて葉が色づく種類もあり、いくつか並べて違いを見比べるのもおすすめです。',
    copyEn: 'These plants store water in their leaves and stems. Round leaves, pointed leaves, leaves dusted with white powder: even in a small pot, the differences in shape and color are easy to see. They need watering less often, which makes them a good choice if you are new to growing plants. Some varieties change color from autumn into winter, and lining up a few side by side is a nice way to compare them.',
  },
]
