# PG-01 — 公式サイト Home

## 概要

公式サイトのトップページ。ブランド紹介、イベント、商品、ジャーナル、Instagram への案内を載せる（2026-12-17 に構成を整理した。Our Approach の節とギャラリーの流れる写真は外した。ギャラリーはフッターの More 列から開く）。ei8ht plants ブランドのトップページとは別で、このページは `/` に、ei8ht plants のブランドページは `/ei8htplants` に配置する（2026-12-06 に入れ替えた。それまでは、このページが `/official`、ブランドトップが `/` だった）。

## URL / ルート

`/`（ei8htplants.com の一番上のアドレス）

- 古い URL の `/official` は `/` へ自動で転送される（サーバーが 301 で転送し、画面側でも同じ転送をする。`?` 以降と `#` 以降は引き継ぐ）
- 公式サイトのそのほかのページ（イベント・ショップ・ジャーナル・予約など）は、今までどおり `/official/...` 配下

## 実装ファイル

`frontend/src/pages/home/Home.tsx`

## 使用機能（FT紐付け）

| 機能ID | 機能名 | 用途 |
|---|---|---|
| [FT-02](../../features/02_APIクライアント.md) | APIクライアント | イベント・商品・記事の取得 |
| [FT-03](../../features/03_イベント表示.md) | イベント表示 | `EventPreview`（`horizontal`）で直近イベント1件を表示（2026-10-20 訂正。以前は `EventCard` と書いていたが、現在 `EventCard` はどの画面からも使われていない） |

## 画面レイアウト

```
┌─────────────────────────────────┐
│ 公式サイトヘッダー（6 項目のナビ）│
├─────────────────────────────────┤
│ ヒーロー                        │
│  ・大きな写真 ＋ ロゴ            │
│  ・キャッチ 1 つ                 │
│  ・「ブランドを見る」ボタン      │
│  ・「ショップへ」下線リンク      │
├─────────────────────────────────┤
│ 私たちのブランド（3ブランド）    │
├─────────────────────────────────┤
│ 次のイベント（イベントある場合） │
│  ・EventPreview（horizontal）   │
│  ・「イベント一覧」リンク        │
├─────────────────────────────────┤
│ ショップの新着（最大4件）        │
├─────────────────────────────────┤
│ ジャーナル（新着記事 最大3件）   │
├─────────────────────────────────┤
│ Instagram をフォロー            │
│  ・3ブランドのInstagramリンク   │
└─────────────────────────────────┘
```

## データ取得

| データ | API | 条件 |
|---|---|---|
| 直近イベント | `api.events.list(false)` | 開催予定のみ開始日時順に並べ先頭1件を表示 |
| 新着商品 | `api.products.list()` | 先頭4件を表示 |
| 新着記事 | `api.articles.list()` | 先頭3件を表示 |

- マウント時に3種類（イベント・商品・記事）を取得する。ギャラリーの画像は、ホームでは取得しない（2026-12-17 まではここにも出していた）
- エラー時は該当セクションを表示しない

## 状態管理

| state | 型 | 説明 |
|---|---|---|
| `nextEvent` | `Event \| null` | 直近イベント（nullの場合セクション非表示） |
| `products` | `Product[]` | 新着商品（最大4件） |
| `articles` | `Article[]` | 新着記事（最大3件） |
| `activeCard` | `number` | ブランドカードの展開位置 |
| `loaded` | `boolean` | ヒーローの表示状態（管理画面のプレビューでは最初から true） |
| `isMobile` | `boolean` | ブランドカードの画面幅判定 |

## 画面遷移

| 操作 | 遷移先 |
|---|---|
| ヒーローの「ブランドを見る」・私たちのブランドの「すべてのブランド」 | `/official/brands` |
| ヒーローの「ショップへ」 | `/official/shop` |
| 「イベント一覧」・「記事一覧」・「すべての商品」 | `/official/events`・`/official/journal`・`/official/shop` |
| 公式ナビ（Brands・Events・Shop・Stockists・Concept・Contact） | `/official/brands`・`/official/events`・`/official/shop`・`/official/stockists`・`/official/concept`・`/official/contact` |
| フッターの More 列（Gallery・Collaborations・Media・Journal） | `/official/gallery`・`/official/collaborations`・`/official/media`・`/official/journal` |
| Instagram ロゴクリック | 各ブランドのInstagram（外部リンク）。並びは ei8ht plants・Habitat Oides・HUE の順 |
| EventPreview の予約ボタン | `/official/reserve?event_id={id}` |

ei8ht plants ブランド用ヘッダーの `Official Site` から `/` に移動できる。Habitat Oides・HUE の各ヘッダーの `Official Site` は `https://ei8htplants.com/` を開く。公式サイトのヘッダーのロゴ（ナビに Home は無いので、ホームへはロゴから戻る）、フッターの Home、ショップのヘッダーのロゴ、注文完了画面のリンクも `/` へ行く。公式サイト側のブランドリンクからはブランド固有ページへ移動する。

## 写真の差し替え（2026-11-05 追加）

このページと Our Brands（`/official/brands`）の次の写真は、管理画面の [PG-A24 ページ画像の編集](../admin/24_PageEditor.md)（「公式サイト」のタブ。「編集するページ」でトップページか Our Brands を選ぶ）で差し替えられる。

| 枠の名前 | キー | 出る場所 | プロジェクト内の画像 |
|---|---|---|---|
| 公式トップのメインの写真 | `official-hero` | このページの一番上に、画面いっぱいに広げて出す写真（端が切れることがある） | `/img/ei8htPlants/ei8htplants_hero.jpg`（今までの写真） |
| ブランド紹介の写真（ei8ht plants） | `official-brand-ei8ht` | このページの OUR BRANDS の帯のカードと、Our Brands のカード | `/img/ei8htPlants/ei8htplants_hero.jpg`（今までの写真） |
| ブランド紹介の写真（Habitat Oides） | `official-brand-habitat` | 同上 | `/img/habitatOides/habitat_oides_workshop_main.jpg`（今までの写真） |
| ブランド紹介の写真（HUE） | `official-brand-hue` | 同上 | なし |

- 出る写真は、管理画面で保存した写真 → プロジェクト内の画像の順で決まる。何も保存していなければ、今までと同じ見た目になる
- ブランド紹介の写真3枚は、このページと Our Brands で同じ枠を使う。変えると両方のページで変わる
- HUE の写真を保存していないとき: このページの帯では今までどおり HUE のロゴを大きく出す。Our Brands では今までどおり HUE の色の写真 01（`hue-color-01`）を出す（Our Brands の HUE のカードは「ブランド紹介の写真（HUE）→ 色の写真 01」の順）
- ページを開くと、4枠の保存済みの画像を1回でまとめて読む（`GET /api/site-assets?prefix=official-`）。読み込めなかったときは、プロジェクト内の画像を出す
- 商品・記事・イベント・ギャラリーの写真は、それぞれの管理画面で登録した写真なので、この方法では変えない
- 管理画面のプレビューの中では、ヒーローの出方の動き・写真のゆっくりした拡大・帯のカードが広がる動き・「ふわっと表示」（下の「表示の動き」）を止める。帯は、選んでいるブランドの写真のカードを広げる（選んでいないときは先頭のカード）

## 見た目と動き（2026-12-17）

- **ヒーロー**: 写真の上にロゴ・キャッチ 1 つ（日本語「育て、仕立て、ともに暮らす。」／英語 "Grow it. Style it. Live with it."）・ボタンを置く。ボタンは 2 種類だけ（塗りの角ボタン「ブランドを見る」`.site-btn`、下線リンク「ショップへ →」`.site-link`）。英語の飾りラベル・番号・スクロール案内は置かない
- **各セクションの見出し**: 日本語表示は「私たちのブランド」「次のイベント」「ショップの新着」「ジャーナル」「Instagram をフォロー」。英語表示は "Our brands"・"Next event"・"New in the shop"・"Journal"・"Follow us on Instagram"。日本語の見出しに斜体は掛けない
- **3 ブランドの説明文**: ブランドの一言（英語）は大文字をやめた書き方に変えた（例: "Bizarre plants"）。HUE の説明は「陶器の鉢に仕立てた、育てやすい植物。そのまま暮らしに迎えられます。」（英語 "Easy-to-grow plants set in ceramic pots, ready to bring home."）
- **表示の動き**: 見出しとカードは、画面に入ったとき 0.55 秒でふわっと表示する（`useReveal`）。ヒーローの写真は 20 秒かけて 1.00 倍から 1.05 倍にゆっくり拡大して止まる。OS の「動きを減らす」設定（prefers-reduced-motion）では、どの動きも止めて最初から表示する。管理画面のプレビューでも隠さない
- **配色**: エクリュ（生成り）#f8f7f3 の地、補足の文字は #6b6b63（公式サイト側の共通の配色 `.site-theme`。[画面遷移図](../../02_画面遷移図.md)参照）
- **Our Brands（`/official/brands`）**: 見出しは「3つのブランド」（英語 "Our three brands"）、ブランドカードの上の見出しは「それぞれの、植物との暮らし。」（英語 "Different ways to live with plants."）。右の円は飾り（読み上げない）。英語の小さなラベル・番号は付けない
- 使わなくなった部品: `HomeApproachSection.tsx`・`HomeGallerySection.tsx` は、ホームから呼ばなくなったあと、2026-12-23 にファイルを削除した

*最終更新: 2026-12-17（ホームの構成を整理: Our Approach・ギャラリーの流れる写真・スクロール案内を外し、ヒーローをキャッチ 1 つとボタン 2 種類に。見出しを日英に。ふわっと表示の動きを追加）／2026-12-06（フォルダ構成の整理（ファイルの移動のみ。動作は変えていない）。ファイルの場所の記載を新しいパスに更新）／2026-12-06（Instagram のロゴの並びを ei8ht plants・Habitat Oides・HUE の順にした／URL の入れ替え: このページを `/official` から `/` に移し、旧 `/official` は `/` へ転送。ヘッダー・フッター・ブランドヘッダーの「Official Site」の行き先を `/` にした）／2026-11-05（メインの写真とブランド紹介の写真を、管理画面「ページ画像の編集」で差し替えられるようにした）*
