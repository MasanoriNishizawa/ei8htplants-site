/**
 * 公式ホームのショップ表示を、商品順・遷移先・価格・画像状態・売切れ表示まで確認する。
 */
import { describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import HomeShopSection from '../HomeShopSection'
import { MOCK_PRODUCTS } from '../../../mocks/data'
import { formatYen } from '../../../lib/format'

describe('HomeShopSection の商品表示', () => {
  /** 商品一覧の順序・商品詳細URL・一覧URL・共通価格書式を確認する。 */
  it('商品順と各リンク先、すべての商品、在庫がある商品の円価格を表示する', () => {
    // 1. 既存の商品fixtureを使ってショップ領域を描画する。
    render(<MemoryRouter><HomeShopSection products={MOCK_PRODUCTS} /></MemoryRouter>)

    // 2. 商品カードがfixture順で並び、各詳細URLと価格が一致することを確認する。
    const heading = screen.getByRole('heading', { name: 'ショップの新着' })
    const section = heading.closest('section')
    expect(section).not.toBeNull()
    if (!section) return
    const cards = within(section).getAllByRole('link').filter((link) => link.classList.contains('home-shop-card'))
    expect(cards).toHaveLength(MOCK_PRODUCTS.length)
    MOCK_PRODUCTS.forEach((product, index) => {
      expect(cards[index]).toHaveAttribute('href', `/official/shop/${product.id}`)
      expect(within(cards[index]).getByText(product.name)).toBeInTheDocument()
      // 在庫がある商品だけ金額が出る（売り切れは出さない仕様。下の専用テストでも確かめる）
      if (product.stock > 0) expect(within(cards[index]).getByText(formatYen(product.price))).toBeInTheDocument()
    })

    // 3. 商品一覧リンクは公式ショップへ遷移することを確認する。
    expect(within(section).getByRole('link', { name: 'すべての商品' })).toHaveAttribute('href', '/official/shop')
  })

  /** 商品画像のsrc/altと、画像が無いときの正方形placeholderを確認する。 */
  it('画像URLと商品名altを使い、画像なし商品はplaceholderを表示する', () => {
    // 1. 画像付き商品と画像なし商品を準備して描画する。
    const withImage = MOCK_PRODUCTS[0]
    const withoutImage = { ...MOCK_PRODUCTS[1], id: 'p-no-image', name: 'Image-less Pot', image_urls: [] }
    render(<MemoryRouter><HomeShopSection products={[withImage, withoutImage]} /></MemoryRouter>)

    // 2. 画像のURLと代替テキストが商品データに一致することを確認する。
    const productImage = screen.getByRole('img', { name: withImage.name })
    expect(productImage).toHaveAttribute('src', withImage.image_urls[0])
    expect(productImage).toHaveAttribute('alt', withImage.name)

    // 3. 画像無しカードでは画像を描かず、既存の薄色placeholderを表示することを確認する。
    const placeholderCard = screen.getByRole('link', { name: /Image-less Pot/ })
    expect(within(placeholderCard).queryByRole('img')).not.toBeInTheDocument()
    const placeholder = placeholderCard.querySelector('div[style*="--c-placeholder"]')
    expect(placeholder).toBeInTheDocument()
  })

  /** アップロードした写真は、表示する大きさに縮めた画像で読み込むことを確認する。 */
  it('アップロードした写真は縮小画像（srcset）で読み込む', () => {
    // 1. Supabase に置いた写真を持つ商品を描画する。
    vi.stubEnv('VITE_SUPABASE_URL', 'https://abc.supabase.co')
    const name = '4df879b8-7ceb-4a99-a07b-dc1df7335839.jpg'
    const product = { ...MOCK_PRODUCTS[0], image_urls: [`https://abc.supabase.co/storage/v1/object/public/images/${name}?`] }
    render(<MemoryRouter><HomeShopSection products={[product]} /></MemoryRouter>)

    // 2. 元の写真ではなく、幅ごとの縮小画像と表示する幅が付く。
    const img = screen.getByRole('img', { name: product.name })
    expect(img).toHaveAttribute('src', `/img/thumb/960/${name}.webp`)
    expect(img.getAttribute('srcset')).toContain(`/img/thumb/480/${name}.webp 480w`)
    expect(img).toHaveAttribute('sizes')
    vi.unstubAllEnvs()
  })

  /** stock=0 の商品にだけSOLD OUT表示が出ることを確認する。 */
  it('在庫0の商品にSOLD OUTを重ね、在庫がある商品には表示しない', () => {
    // 1. 在庫あり・売切れfixtureを同じ一覧へ渡す。
    render(<MemoryRouter><HomeShopSection products={[MOCK_PRODUCTS[0], MOCK_PRODUCTS[2]]} /></MemoryRouter>)

    // 2. 在庫数が0のカードだけにSOLD OUTが表示されることを確認する。
    const availableCard = screen.getByRole('link', { name: /Habitat Style Pot S/ })
    const soldOutCard = screen.getByRole('link', { name: /Habitat Style Pot L \(Sold Out\)/ })
    expect(within(availableCard).queryByText('SOLD OUT')).not.toBeInTheDocument()
    expect(within(soldOutCard).getByText('SOLD OUT')).toBeInTheDocument()
  })

  /** 売り切れ（在庫0）の商品は公開サイトに金額を出さない仕様を確認する。 */
  it('在庫0の商品には金額を出さず、在庫がある商品には金額を出す', () => {
    // 1. 在庫あり・売切れfixtureを同じ一覧へ渡す。
    render(<MemoryRouter><HomeShopSection products={[MOCK_PRODUCTS[0], MOCK_PRODUCTS[2]]} /></MemoryRouter>)

    // 2. 在庫ありのカードには金額が出る。
    const availableCard = screen.getByRole('link', { name: /Habitat Style Pot S/ })
    expect(within(availableCard).getByText(formatYen(MOCK_PRODUCTS[0].price))).toBeInTheDocument()

    // 3. 売切れのカードには金額が出ず、SOLD OUTの表示は残る。
    const soldOutCard = screen.getByRole('link', { name: /Habitat Style Pot L \(Sold Out\)/ })
    expect(within(soldOutCard).queryByText(formatYen(MOCK_PRODUCTS[2].price))).not.toBeInTheDocument()
    expect(soldOutCard.textContent).not.toContain('9,800')
    expect(within(soldOutCard).getByText('SOLD OUT')).toBeInTheDocument()
  })
})
