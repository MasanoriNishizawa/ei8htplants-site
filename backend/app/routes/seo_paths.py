"""SEO で使う旧 URL（旧公式ページ・旧ブランドページ・/official）のパス正規化処理。"""

# 旧公式サイトでルート直下に公開していたページ群。
# これらの完全一致パスと配下だけを /official 以下へ移す。
_OFFICIAL_ROOT_PATHS = frozenset({
    'brands',
    'events',
    'shop',
    'journal',
    'order',
    'gallery',
    'concept',
    'contact',
    'stockists',
    'collaborations',
    'media',
    'legal',
    'privacy',
    'chat',
    'reserve',
    'cancel',
    'checkout',
})


# ei8ht plants のブランドページ配下へ移したページ（旧 URL は /about・/plants）。
# キー: 旧パスの先頭セグメント、値: 新しい階層（/ei8htplants/ 以下）。
_BRAND_MOVED_PATHS = {
    'about': '/ei8htplants/about',
    'plants': '/ei8htplants/plants',
}


def normalize_legacy_path(path: str) -> str:
    """旧 URL を現行の ei8htplants.com の階層に正規化する（ブランド専用ドメインでは使わない）。

    現行の構成:
        /                    会社の公式ホーム
        /ei8htplants         ei8ht plants のブランドページ（/about・/plants は配下の /ei8htplants/about・/ei8htplants/plants）
        /official/...        events・shop・journal などの公式ページ

    Args:
        path: リクエストの URL パス。先頭・末尾の slash は省略や重複を許容する。

    Returns:
        slash 始まりで末尾 slash のない正規化済みパス。
        /official は公式ホームの / に、旧 /about・/plants は /ei8htplants 配下に、
        旧ルート直下の公式ページ（/events など）は /official 以下にそろえる。
    """
    # 1. 先頭と末尾の slash を除き、空パスをルートとして扱う。
    # 変数の内容: normalized: slash の重複表記を整理した内部パス。
    normalized = path.strip('/')
    if not normalized:
        return '/'

    # 2. /official の完全一致は公式ホーム（/）に統一する（/official/xxx はそのまま残す）。
    if normalized == 'official':
        return '/'

    # 3. 旧 /about・/plants（完全一致）を /ei8htplants 配下へ移す。
    if normalized in _BRAND_MOVED_PATHS:
        return _BRAND_MOVED_PATHS[normalized]

    # 4. 旧公式ページの先頭セグメントだけを確認し、対象ページと配下に official を付ける。
    # 変数の内容: first_segment: URL パスの先頭にあるページ識別子。
    first_segment = normalized.split('/', 1)[0]
    if first_segment in _OFFICIAL_ROOT_PATHS:
        return f'/official/{normalized}'

    # 5. 対象外のパス（/ei8htplants など）は、先頭 slash を付けるだけで既存の階層を保つ。
    return f'/{normalized}'
