# PG-08 — ei8ht plants

## 概要

ei8ht plants ブランドページ。アガベ専門ラインのコンセプトとオンラインストアへの導線を提供する。2026-12-06 から、ei8htplants.com の `/` は会社の公式ホームになり、このブランドページは `/ei8htplants` 配下に移った。

## URL / ルート

- `/ei8htplants` — ブランドページのトップ（ei8htplants.com。2026-12-06 から。それまでは `/`）
- `/ei8htplants/about` — Our Story
- `/ei8htplants/plants` — 植物のライン
- 古い URL の `/about`・`/plants` は、`/ei8htplants/about`・`/ei8htplants/plants` へ自動で転送される（サーバーが 301 で転送し、画面側でも同じ転送をする。`?` 以降と `#` 以降は引き継ぐ）。`/` は公式ホームの [PG-01](01_Home.md) になった

## 実装ファイル

`frontend/src/pages/brands/ei8htplants/Ei8htPlants.tsx`（トップ）、`Ei8htPlantsAbout.tsx`、`Ei8htPlantsPlants.tsx`

## 使用機能（FT紐付け）

| 機能ID | 機能名 | 用途 |
|---|---|---|
| [FT-27](../../features/16_ブランド別ドメインとサイト表示.md) | ブランド別ドメインとサイト表示 | `/ei8htplants` 配下をブランドページ、`/` を公式ホーム、そのほかの公式ページを `/official` 配下に分離 |

## ページ構成

| パス | ページ | 主な内容 |
|---|---|---|
| `/ei8htplants` | ブランドページのトップ | ブランドの世界観・代表ビジュアル・ブランド内外への導線 |
| `/ei8htplants/about` | Our Story | ブランド紹介、考え方、育てる・選ぶ・暮らすのアプローチ |
| `/ei8htplants/plants` | Plants | アガベ、塊根植物、灌木・樹木、多肉植物のライン紹介 |

## 画面レイアウト

```
┌─────────────────────────────────┐
│ ブランド専用ヘッダー             │
│  Home / Our Story / Plants       │
│  Habitat Oides / HUE / Shop      │
│  Official Site / 言語切替        │
├─────────────────────────────────┤
│ /ei8htplants — ブランドトップ    │
├─────────────────────────────────┤
│ /ei8htplants/about — ストーリー  │
├─────────────────────────────────┤
│ /ei8htplants/plants — 植物ライン │
└─────────────────────────────────┘
```

## 画像の差し替え（2026-11-02 追加。2026-11-05 に About を追加）

ブランドトップ（`/ei8htplants`）と About（`/ei8htplants/about`）の次の画像は、管理画面の [PG-A24 ページ画像の編集](../admin/24_PageEditor.md)（「ei8ht plants」のタブ。「編集するページ」でトップページか About を選ぶ）で差し替えられる。植物のライン（`/ei8htplants/plants`）には差し替えられる画像がない。

| 枠の名前 | キー | 場所 | 推奨サイズ（管理画面に出る説明） | プロジェクト内の画像 |
|---|---|---|---|---|
| メインの写真 | `ei8ht-hero` | ヒーローの写真（PC では画面の左半分、スマホでは横長に切り抜く） | 縦長〜正方形に近い 1600×1800px 程度（JPEG / WebP） | `/img/ei8htPlants/ei8htplants_hero.jpg` |
| ロゴ（文字） | `ei8ht-wordmark` | トップページの見出しの上と、About の本文の下の文字のロゴ（同じ枠なので、変えると両方のページで変わる） | 背景を透過した横長の PNG / WebP。高さ 96px 程度（表示は高さ 48px まで） | `/img/text-logo-ei8htplants.png`（今までの文字のロゴ。`lib/brand/brands.ts` の `TEXT_LOGO`） |
| About のメインの写真 | `ei8ht-about-hero` | About の一番上の右側（スマホでは文章の下）。枠いっぱいに切り抜く（2026-11-05 追加） | 横長 1600×1100px 程度（JPEG / WebP） | `/img/ei8htPlants/ei8htplants_hero.jpg`（今までの写真） |

- 出る画像は、管理画面で保存した画像 → プロジェクト内の画像の順で決まる。管理画面で何も保存していなければ、今までと同じ写真・ロゴが出る
- ページを開くと、3枠の保存済みの画像を1回でまとめて読む（`GET /api/site-assets?prefix=ei8ht-`）。読み込めなかったときは、プロジェクト内の画像を出す
- 写真の説明（代替テキスト）は今までどおり（トップページは「手のオブジェに載る小さなアガベ」、About は「手の形をしたオブジェに載る植物」）、ロゴは「ei8ht plants」のまま
- 実装: `frontend/src/lib/pageImages/pageImageSlots.ts`（枠の一覧）・`frontend/src/lib/pageImages/usePageImageAssets.ts`（画像の読み込み）

## CSS クラス

- ブランド用スタイル：`frontend/src/index.css` の `.ep-*` 系クラス

## 画面遷移

| 操作 | 遷移先 |
|---|---|
| Home / ロゴ | `/ei8htplants` |
| Our Story | `/ei8htplants/about` |
| Plants | `/ei8htplants/plants` |
| Shop | `/official/shop` |
| Official Site | `/`（公式ホーム。2026-12-06 から。それまでは `/official`） |
| 他ブランド | 各ブランドの専用ドメイン（新しいタブ） |

*最終更新: 2026-12-06（フォルダ構成の整理（ファイルの移動のみ。動作は変えていない）。ファイルの場所の記載を新しいパスに更新）／2026-12-06（植物のページの URL を直した）／2026-12-06（URL の入れ替え: ブランドページを `/ei8htplants` 配下に移し、旧 `/about`・`/plants` の転送、Official Site のリンク先を `/` にした。ページのタイトル（ブラウザのタブの題名）は、日本語表示でも「Our Story」「Plants」にそろえた。トップは題名なし）／2026-11-05（About のメインの写真と本文の下の文字ロゴも、管理画面「ページ画像の編集」で差し替えられるようにした）／2026-11-02（トップページのメインの写真とロゴを、管理画面「ページ画像の編集」で差し替えられるようにした）／2026-10-27（ブランドトップを `/` に移し、複数ページと公式サイト `/official` を反映）*
