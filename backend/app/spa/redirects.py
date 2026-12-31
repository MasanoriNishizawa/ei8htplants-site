"""SPA のブランド管理画面・旧ブランド URL・旧ブランド別ショップの転送先を解決する。"""

from typing import Mapping, Optional
from urllib.parse import unquote_plus

from ..utils.ids import UUID_RE


# 変数の内容: 旧 URL を受け付ける host ごとの path と正規 URL の対応表。
_MOVED_PAGES = {
    'ei8htplants.com': {
        'habitatoides': 'https://habitatoides.com/',
        'habitatoides/workshop': 'https://habitatoides.com/workshop',
        'hue': 'https://huebyei8htplants.com/',
        'collaborations': 'https://habitatoides.com/collaborations',
    },
    'www.ei8htplants.com': {
        'habitatoides': 'https://habitatoides.com/',
        'habitatoides/workshop': 'https://habitatoides.com/workshop',
        'hue': 'https://huebyei8htplants.com/',
        'collaborations': 'https://habitatoides.com/collaborations',
    },
    'habitatoides.com': {'hue': 'https://huebyei8htplants.com/'},
    'www.habitatoides.com': {'hue': 'https://huebyei8htplants.com/'},
    'huebyei8htplants.com': {'habitatoides': 'https://habitatoides.com/'},
    'www.huebyei8htplants.com': {'habitatoides': 'https://habitatoides.com/'},
}

# 変数の内容: 会社の公式サイト（ei8htplants.com）として扱う host の集合。
#   ブランド専用ドメイン（habitatoides.com など）はここに含めない。
_OFFICIAL_HOSTS = frozenset({'ei8htplants.com', 'www.ei8htplants.com'})

# 変数の内容: 公式サイトの旧 URL（前後の slash なし）と、公式サイト内の新しい path の対応表。
#   転送先は site_origin + 値。/official は公式ホーム（/）へ、旧 /about・/plants は
#   ei8ht plants のブランドページ配下（/ei8htplants/...）へ移した。
_OFFICIAL_MOVED_PATHS = {
    'official': '/',
    'about': '/ei8htplants/about',
    'plants': '/ei8htplants/plants',
}

# 変数の内容: 旧ブランド別ショップの転送に使う HTTP ステータス。
#   302（一時的な転送）で始め、問題がないことを確かめてから 301（恒久的な転送）に上げる。
#   ステータスを変えるときは、この 1 か所だけを直す。
SHOP_REDIRECT_STATUS = 302

# 変数の内容: 公式サイト（ei8htplants.com）の旧ショップの path（前後の slash なし）と、
#   公式ショップの絞り込み（?brand=）の値の対応表。path と brand で綴りが違うもの（habitatoides）に注意する。
_OFFICIAL_SHOP_ROOTS = {
    'ei8htplants/shop': 'ei8htplants',
    'habitatoides/shop': 'habitat-oides',
    'hue/shop': 'hue',
}

# 変数の内容: 旧ショップを受け付ける host ごとの「ショップの一覧の path → brand の値」の対応表。
#   ブランド専用ドメインでは /shop がそのブランドの一覧になる。
_SHOP_ROOTS = {
    **{official_host: _OFFICIAL_SHOP_ROOTS for official_host in _OFFICIAL_HOSTS},
    'habitatoides.com': {'shop': 'habitat-oides'},
    'www.habitatoides.com': {'shop': 'habitat-oides'},
    'huebyei8htplants.com': {'shop': 'hue'},
    'www.huebyei8htplants.com': {'shop': 'hue'},
}

# 変数の内容: 公式ショップの一覧の path。商品ページはこの下に商品 ID を付ける。
_OFFICIAL_SHOP_PATH = '/official/shop'

# 変数の内容: 旧ショップの一覧より下の固定の path と、公式サイトの path の対応表。
#   order/complete（注文完了）は、画面の間で渡す注文番号などがサーバーの転送で消えるため、
#   わざと入れていない（画面側だけで転送する）。
_SHOP_FIXED_PAGES = {
    'cart': '/official/cart',
    'checkout': '/official/checkout',
}


def resolve_spa_redirect(
    host: str,
    path: str,
    query: str,
    site_origin: str,
    brand_domains: Mapping[str, tuple],
) -> Optional[str]:
    """SPA fallback のブランド管理画面または旧ブランド URL の転送先を返す。

    Host の小文字化と path の前後スラッシュ除去は呼び出し側の責務とする。
    1. ブランド host の admin と admin 配下を公式サイトへ転送する。
    2. 公式サイトの host で /official・/about・/plants を新しい URL へ転送する。
    3. 旧ブランド URL 対応表から転送先を探し、該当時は query を付けて返す。
    4. どれにも該当しない場合は None を返す。

    Args:
        host: 呼び出し側で小文字化済みのリクエスト Host。
        path: 呼び出し側で前後のスラッシュを除去済みの URL パス。
        query: URL の query 文字列（先頭の ? を含まない）。
        site_origin: 公式サイトの origin。
        brand_domains: ブランド host とブランド情報の対応表。

    Returns:
        転送先 URL。転送対象でない場合は None。
    """
    # 変数の内容: destination: 条件に一致したときに返す転送先 URL。
    destination: Optional[str] = None

    # 1. ブランド host の管理画面を公式サイトへ送り、管理画面のクエリも保持する。
    if host in brand_domains and (path == 'admin' or path.startswith('admin/')):
        destination = f'{site_origin}/{path}'
        if query:
            destination += '?' + query
        return destination

    # 2. 公式サイトの host だけ、旧 URL（/official・/about・/plants）を新しい URL へ転送する。
    #    ブランド専用ドメインの /about などは、そのブランドのページなので転送しない。
    if host in _OFFICIAL_HOSTS and path in _OFFICIAL_MOVED_PATHS:
        destination = site_origin + _OFFICIAL_MOVED_PATHS[path]
        if query:
            destination += '?' + query
        return destination

    # 3. 旧ブランド URL の対応表から、host と path の組み合わせに一致する転送先を探す。
    destination = _MOVED_PAGES.get(host, {}).get(path)
    if destination and query:
        destination += '?' + query

    # 4. 一致した URL、または転送対象がないことを示す None を返す。
    return destination


def _build_shop_list_query(query: str, brand: str) -> str:
    """旧ショップの一覧の query を、公式ショップの一覧の query に組み替える。

    残す項目は分解・再エンコードせず、元の文字列のまま使う（_gl・utm_* や値が空の項目を壊さない）。

    Args:
        query: 元の query 文字列（先頭の ? を含まない）。
        brand: 先頭に置く brand の値（固定の対応表の値）。

    Returns:
        brand=<ブランド> で始まる query 文字列（先頭の ? を含まない）。
    """
    # 1. & で区切り、中身のない区切り（&& など）と、名前が brand の項目を除く。
    #    ブラウザは bran%64 のような表記も brand と読むので、名前だけデコードして比べる。
    # 変数の内容: kept_items: そのまま引き継ぐ「名前=値」の元の文字列の一覧。
    kept_items = [
        item for item in query.split('&')
        if item and unquote_plus(item.split('=', 1)[0]) != 'brand'
    ]

    # 2. 固定の brand を先頭に置き、残りを元の順番のままつなぐ。
    return '&'.join([f'brand={brand}', *kept_items])


def resolve_shop_redirect(host: str, path: str, query: str, site_origin: str) -> Optional[str]:
    """旧ブランド別ショップの URL から、公式ショップの転送先 URL を返す。

    Host の小文字化と path の前後スラッシュ除去は呼び出し側の責務とする。
    転送先は site_origin と固定の path（と形を確かめた商品 ID）だけで作り、
    リクエストの Host や query の値をオリジン・path に使わない。
    1. host と path がショップの一覧と完全に一致すれば、brand を付けた公式ショップの一覧を返す。
    2. 一覧より下の path は、カート・購入手続き、商品 ID（UUID）の順に確かめる。
    3. どれにも該当しない場合（注文完了・UUID でない商品 ID など）は None を返す。

    Args:
        host: 呼び出し側で小文字化済みのリクエスト Host。
        path: 呼び出し側で前後のスラッシュを除去済みの URL パス。
        query: URL の query 文字列（先頭の ? を含まない）。
        site_origin: 公式サイトの origin（固定値）。

    Returns:
        転送先 URL。転送対象でない場合は None。
    """
    # 変数の内容: shop_roots: この host で受け付ける「一覧の path → brand」の表。対象外の host なら空。
    shop_roots = _SHOP_ROOTS.get(host, {})

    # 1. 一覧は、query の brand をこのブランドに置き換えて転送する。
    if path in shop_roots:
        return f'{site_origin}{_OFFICIAL_SHOP_PATH}?{_build_shop_list_query(query, shop_roots[path])}'

    # 2. 一覧より下の path を「一覧の path」と「最後の 1 区切り」に分け、前半が表にあるかを確かめる。
    # 変数の内容: root: 最後の区切りより前の path、page: 最後の区切り（cart・checkout・商品 ID）。
    root, _, page = path.rpartition('/')
    if root not in shop_roots:
        return None

    # 3. カート・購入手続きを先に確かめ、次に商品 ID を確かめる。
    #    UUID_RE.match() は末尾の改行を通すため、必ず fullmatch() で全体の一致を見る。
    # 変数の内容: destination_path: 公式サイトの転送先 path。対象外なら None。
    destination_path = _SHOP_FIXED_PAGES.get(page)
    if destination_path is None and UUID_RE.fullmatch(page):
        destination_path = f'{_OFFICIAL_SHOP_PATH}/{page}'
    if destination_path is None:
        return None

    # 4. 商品・カート・購入手続きは brand を足さず、元の query があればそのまま引き継ぐ。
    return f'{site_origin}{destination_path}' + (f'?{query}' if query else '')
