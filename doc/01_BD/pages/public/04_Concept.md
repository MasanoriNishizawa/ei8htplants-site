# PG-04 — Concept

## 概要

ショップのフィロソフィーと3つのSpecialized Linesを紹介する静的ページ。外部APIへのアクセスはなく、各ブランドページへの導線を提供する。

## URL / ルート

`/official/concept`

## 実装ファイル

`frontend/src/pages/Concept.tsx`

## 使用機能（FT紐付け）

なし（静的コンテンツ）

## 画面レイアウト

```
┌────────────────────────────────────┐
│ ページヘッダー（"CONCEPT"）        │
├────────────────────────────────────┤
│ Philosophy セクション              │
│  ・フィロソフィーテキスト          │
│   「植物は、育てるものであり、     │
│    飾るもの。...」                 │
├────────────────────────────────────┤
│ Specialized Lines セクション       │
│  ┌────────┐┌────────┐┌────────┐    │
│  │ei8ht   ││Habitat ││HUE     │    │
│  │plants  ││ Oides  ││        │    │
│  └────────┘└────────┘└────────┘    │
│  各カードは対応ブランドページへ    │
│  のリンク（hover: 上に移動）       │
└────────────────────────────────────┘
```

## 3ブランドの位置づけ（2026-12-06 追加）

- ei8ht plants：植物の提供
- Habitat Oides：仕立て上げた作品の提供と、自分で仕立てる楽しさの提案（ワークショップ）
- HUE by ei8ht plants：暮らしへの植物の提案（暮らしに植物を添えるお手伝い。植物を陶器の鉢に仕立てた一鉢。ビザールプランツも含む）

各カードの説明文もこの位置づけに合わせている（Habitat Oides は「作品と、自分で仕立てるワークショップ」、HUE は「暮らしに植物を添える一鉢」）。

## Specialized Lines カード

| ブランド | リンク先 | サブタイトル |
|---|---|---|
| ei8ht plants | `https://ei8htplants.com/ei8htplants` | Bizarre Plants（2026-12-06 から。それまでは `https://ei8htplants.com/`） |
| Habitat Oides | `https://habitatoides.com/` | Habitat Style Materials & Plants |
| HUE by ei8ht plants | `https://huebyei8htplants.com/` | Plants for Everyday Life（2026-12-06 から。それまでは Color Plants Selection） |

- カードはリンクで囲み、各ブランドのドメインへ移動する（ei8ht plants のカードは既存ドメイン内）
- hover時に `translateY(-5px)` で浮き上がるアニメーション
- 「詳しく見る →」テキスト表示

## CSS クラス

- `.brand-line-grid`：3カラムグリッド（`index.css`）

*最終更新: 2026-12-06（3ブランドの位置づけを追記。Habitat Oides・HUE のカードの説明文と HUE のサブタイトルを書き換えた）／2026-12-06（Specialized Lines の ei8ht plants カードのリンク先を、ブランドページの `/ei8htplants` にした）／2026-10-26（ブランドカードのドメイン別リンク先を反映）／2026-10-23（画面図の罫線をそろえた）*
