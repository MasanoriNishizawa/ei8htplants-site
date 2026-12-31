"""
routes/seo/__init__.py（SPA の index.html へのメタ情報の埋め込み・robots.txt・sitemap.xml）のテスト。

- DB は seo モジュールの supabase / admin_supabase をパッチして差し替える
  （app.db.supabase へのパッチはローカル参照のため効かない）
- seo は 60 秒のメモリキャッシュを持つので、各テストの前後で seo.clear_cache() を呼ぶ
- serve_spa は frontend/dist/index.html を読むため、dist が無い環境ではその部分を skip する
"""
import html
import json
import os
import re
from unittest.mock import MagicMock, patch
from urllib.parse import unquote

import pytest
from fastapi.testclient import TestClient

from app import main as app_main
from app.main import app
from app.routes import seo
from app.routes.seo import robots as seo_robots
from app.routes.seo.page_data import SeoDataDeps, fetch_article, fetch_event, fetch_product
from app.routes.seo.paths import normalize_legacy_path


# ---------------------------------------------------------------------------
# テスト用データ
# ---------------------------------------------------------------------------

# イベントの UUID
EVENT_ID = '11111111-1111-1111-1111-111111111111'
# 記事の UUID
ARTICLE_ID = '22222222-2222-2222-2222-222222222222'
# 商品の UUID
PRODUCT_ID = '33333333-3333-3333-3333-333333333333'
# DB に無い UUID
MISSING_ID = '99999999-9999-9999-9999-999999999999'

# HTML・script を壊しうる文字を含むイベント名
DANGEROUS_NAME = 'Plant <Market> "2026" & \'x\'</script>'


class TestNormalizeLegacyPath:
    """旧URLパスを正規化する純関数の境界を確認する。"""

    @pytest.mark.parametrize('path,expected', [
        ('', '/'),
        ('/', '/'),
        ('///', '/'),
        ('events', '/official/events'),
        ('/events/', '/official/events'),
        ('//official/events///', '/official/events'),
    ])
    def test_先頭末尾のslashを正規化する(self, path, expected):
        """先頭・末尾のslashを整理し、常にslash始まりのパスを返す。

        Args:
            path: 正規化する入力パス。
            expected: 期待する正規化後のパス。

        Returns:
            なし。
        """
        # 1. パスの区切り文字だけを正規化し、期待値と比較する。
        assert normalize_legacy_path(path) == expected

    @pytest.mark.parametrize('path', ['/official', 'official/', '//official///'])
    def test_officialの完全一致は公式ホームのルートへ変換する(self, path):
        """/official の表記ゆれを公式ホーム（/）へ統一する。

        Args:
            path: 変換対象のパス。

        Returns:
            なし。
        """
        # 1. /official は公式ホームの正規 URL（/）にそろえる。
        assert normalize_legacy_path(path) == '/'

    @pytest.mark.parametrize('path,expected', [
        ('/ei8htplants', '/ei8htplants'),
        ('ei8htplants/', '/ei8htplants'),
        ('/about', '/ei8htplants/about'),
        ('about/', '/ei8htplants/about'),
        ('/plants', '/ei8htplants/plants'),
        ('/ei8htplants/about', '/ei8htplants/about'),
        ('/ei8htplants/plants', '/ei8htplants/plants'),
    ])
    def test_ei8htplantsブランドページの階層にそろえる(self, path, expected):
        """旧 /about・/plants を /ei8htplants 配下へ移し、/ei8htplants 自体は保つ。

        Args:
            path: 変換対象のパス。
            expected: 期待する正規化後のパス。

        Returns:
            なし。
        """
        # 1. ブランドページの階層に統一されることを確認する。
        assert normalize_legacy_path(path) == expected

    @pytest.mark.parametrize('path,expected', [
        ('/brands', '/official/brands'),
        ('/brands/our-brands', '/official/brands/our-brands'),
        ('/events', '/official/events'),
        ('/events/plant-market', '/official/events/plant-market'),
        ('/shop/item', '/official/shop/item'),
        ('/journal/story', '/official/journal/story'),
        ('/order/complete', '/official/order/complete'),
        ('/gallery', '/official/gallery'),
        ('/concept', '/official/concept'),
        ('/contact', '/official/contact'),
        ('/stockists', '/official/stockists'),
        ('/collaborations', '/official/collaborations'),
        ('/media', '/official/media'),
        ('/legal', '/official/legal'),
        ('/privacy', '/official/privacy'),
        ('/chat', '/official/chat'),
        ('/reserve', '/official/reserve'),
        ('/cancel', '/official/cancel'),
        ('/checkout', '/official/checkout'),
    ])
    def test_旧公式サイトのルート群にofficialを付ける(self, path, expected):
        """旧公式サイトのルート群だけにofficial階層を付ける。

        Args:
            path: 変換対象の旧公式サイトパス。
            expected: 期待する新しい公式サイトパス。

        Returns:
            なし。
        """
        # 1. 旧公式サイトURLを新しい公式サイト階層へ移し、既存の下位パスも保つ。
        assert normalize_legacy_path(path) == expected

    @pytest.mark.parametrize('path', [
        '/events-extra',
        '/events-extra/plant-market',
        '/brands-old',
        '/ei8htplants-extra',
        '/about/team',
        '/plants-extra',
        '/official-extra',
        '/official/events',
        '/official/events/plant-market',
    ])
    def test_類似pathとofficial配下を誤変換しない(self, path):
        """旧ルートに似たパスや既にofficial配下のパスを再変換しない。

        Args:
            path: 変換境界を確認する入力パス。

        Returns:
            なし。
        """
        # 1. 完全なルート境界だけを旧URLと認識し、他のパスは正規化のみ行う。
        # 変数の内容: expected: テストで期待する URL。
        expected = '/' + path.strip('/')
        assert normalize_legacy_path(path) == expected


def _event(**over) -> dict:
    """テスト用のイベント行を返し、指定された項目を上書きする。

    Args:
        over: イベント行に追加または上書きするフィールド。

    Returns:
        イベント情報をまとめた辞書。
    """
    # 1. 既定のイベント項目を作り、呼び出し元の値で必要な項目を上書きする。
    # 変数の内容: ev: テスト用イベントレコード。
    ev = {
        'id': EVENT_ID,
        'slug': 'plant-market',
        'name': 'Plant Market 2026',
        'start_date': '2026-11-03',
        'end_date': '2026-11-04',
        'time': '10:00〜17:00',
        'location': '代々木公園',
        'address': '東京都渋谷区',
        'page_content': {'hero': {'tagline': '植物の市'}},
        'daily_times': {'2026-11-04': '11:00〜16:00'},
    }
    ev.update(over)
    return ev


def _article(**over) -> dict:
    """テスト用の公開済み記事レコードを返す。

    Args:
        over: 記事レコードに追加または上書きするフィールド。

    Returns:
        記事情報をまとめた辞書。
    """
    # 1. 既定の記事項目を作り、呼び出し元の値で必要な項目を上書きする。
    # 変数の内容: a: テスト対象のレコード。
    a = {
        'id': ARTICLE_ID,
        'title': '記事A',
        'content': json.dumps([
            {'type': 'text', 'value': '本文です\n次の行'},
            {'type': 'image', 'url': 'https://cdn.example.com/hero.png'},
        ]),
        'image_urls': [],
        'published_at': '2026-01-02T00:00:00+00:00',
        'created_at': '2026-01-01T00:00:00+00:00',
    }
    a.update(over)
    return a


def _product(**over) -> dict:
    """テスト用の公開商品レコードを返す。

    Args:
        over: 商品レコードに追加または上書きするフィールド。

    Returns:
        商品情報をまとめた辞書。
    """
    # 1. 既定の商品項目を作り、呼び出し元の値で必要な項目を上書きする。
    # 変数の内容: p: テストデータの公開商品レコード。
    p = {
        'id': PRODUCT_ID,
        'name': 'アガベ',
        'description': '## 見出し\n説明文',
        'image_urls': ['https://cdn.example.com/p.jpg'],
        'created_at': '2026-02-01T00:00:00+00:00',
    }
    p.update(over)
    return p


class FakeDB:
    """supabase クライアントの代わり。table(...).select().eq().limit().order().execute() の連鎖を受ける。

    tables: テーブル名 → 行のリスト。eq の条件で行を絞り込む。
    errors: 例外を投げるテーブル名の集合。
    calls:  execute された (テーブル名, 条件) の記録（キャッシュの確認に使う）。
    """

    def __init__(self, tables=None, errors=None):
        """指定されたテーブルデータ・例外条件を保持するテスト用 Supabase モックを初期化する。

        引数:
            tables: テーブル名をキー、返却する行一覧を値とする辞書。
            errors: テストで例外を発生させるテーブル名の集合。

        戻り値:
            なし。インスタンスにテスト用データと例外条件を設定する。"""
        # 1. 指定されたテーブルデータ・例外条件を保持するテスト用 Supabase モックを初期化する。
        # 変数の内容: self.calls: モックの呼び出し履歴、self.errors: テスト用の例外一覧、self.tables: DB モックが返すテーブル別データ。
        self.tables = tables or {}
        self.errors = set(errors or [])
        self.calls = []

    def table(self, name):
        """指定したテーブル名に対応するクエリモックを返す。

        引数:
            name: FakeDB から取得するテーブル名。

        戻り値:
            指定されたテーブル名に対応するクエリモックを返す。"""
        # 1. 指定したテーブル名に対応するクエリモックを返す。
        return _FakeQuery(self, name)


class _FakeQuery:
    """FakeDB のクエリ1回分。"""

    def __init__(self, db, name):
        """指定されたテーブルデータ・例外条件を保持するテスト用 Supabase モックを初期化する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。
            name: このクエリモックが参照するテーブル名。

        戻り値:
            なし。クエリモックが参照する DB とテーブル名を保持する。"""
        # 1. 指定されたテーブルデータ・例外条件を保持するテスト用 Supabase モックを初期化する。
        # 変数の内容: self.db: このクエリが参照する DB モック、self.filters: DB モックへ渡す絞り込み条件、self.name: DB モックのテーブル名。
        self.db = db
        self.name = name
        self.filters = {}

    def select(self, *a, **k):
        """select の引数を受け取り、クエリモック自身を返す。

        Args:
            *a: 選択対象の列など、クエリに渡された位置引数。
            **k: クエリに渡されたキーワード引数。

        Returns:
            クエリモック自身。
        """
        # 1. select の引数を受け取り、クエリモック自身を返す。
        return self

    def eq(self, key, value):
        """テーブル行の絞り込み条件を記録し、連鎖呼び出し用に自身を返す。

        引数:
            key: 読み書き対象の設定キー。
            value: 設定キーに保存する値。

        戻り値:
            eq 条件を記録してクエリモック自身を返す。"""
        # 1. テーブル行の絞り込み条件を記録し、連鎖呼び出し用に自身を返す。
        self.filters[key] = value
        return self

    def limit(self, *a, **k):
        """取得件数の引数を受け取り、クエリモック自身を返す。

        Args:
            *a: limit 件数など、クエリに渡された位置引数。
            **k: クエリに渡されたキーワード引数。

        Returns:
            クエリモック自身。
        """
        # 1. 取得件数の引数を受け取り、クエリモック自身を返す。
        return self

    def order(self, *a, **k):
        """並び順の引数を受け取り、クエリモック自身を返す。

        Args:
            *a: 並び替え対象など、クエリに渡された位置引数。
            **k: 昇順・降順などのキーワード引数。

        Returns:
            クエリモック自身。
        """
        # 1. 並び順の引数を受け取り、クエリモック自身を返す。
        return self

    def execute(self):
        """設定したエラーまたは結果を返すクエリ実行関数を作る。

        戻り値:
            設定した PostgREST 例外またはデータを含む応答を返す。"""
        # 1. 呼び出しを記録し、エラー条件と絞り込み条件を反映した応答を作る。
        self.db.calls.append((self.name, dict(self.filters)))
        if self.name in self.db.errors:
            raise RuntimeError(f'{self.name} の読み取りに失敗')
        # 変数の内容: res: DB クエリの実行結果、rows: DB から取得した行の一覧。
        rows = [
            # 変数の内容: r: 走査中の DB 行または応答値。
            r for r in self.db.tables.get(self.name, [])
            # 変数の内容: k: 辞書キーまたは項目名、v: 辞書またはモデル項目の値。
            if all(r.get(k) == v for k, v in self.filters.items())
        ]
        res = MagicMock()
        # 変数の内容: res.data: モックのクエリ応答に含めるデータ。
        # 変数の内容: r: 走査中の DB 行または応答値。
        res.data = [dict(r) for r in rows]
        return res


def _default_db(**over) -> FakeDB:
    """イベント・画像・記事・商品が1件ずつ入った FakeDB を返す。

    Args:
        over: FakeDB の初期データを上書きするテーブル別設定。

    Returns:
        テスト用データを格納した FakeDB。
    """
    # 1. テーブル別の既定データを用意し、呼び出し元の指定で上書きする。
    # 変数の内容: tables: テスト用テーブルデータ。
    tables = {
        'events': [_event()],
        'event_images': [
            {'event_id': EVENT_ID, 'url': 'https://cdn.example.com/a.jpg'},
            {'event_id': EVENT_ID, 'url': 'blob:http://x/1'},
            {'event_id': EVENT_ID, 'url': '/img/b.jpg'},
        ],
        # 公開済みの記事と、非公開の記事
        'articles': [
            {**_article(), 'is_published': True},
            {**_article(id='44444444-4444-4444-4444-444444444444', title='下書き'), 'is_published': False},
        ],
        'products': [
            {**_product(), 'is_published': True},
            {**_product(id='55555555-5555-5555-5555-555555555555', name='非公開商品'), 'is_published': False},
        ],
    }
    tables.update(over)
    return FakeDB(tables)


@pytest.fixture(autouse=True)
def _clear_seo_cache():
    """各テストの前後でメモリキャッシュを空にする。

    Returns:
        なし。
    """
    # 1. 各テストの前後でメモリキャッシュを空にする。
    seo.clear_cache()
    yield
    seo.clear_cache()


@pytest.fixture(autouse=True)
def _never_real_db():
    """どのテストでも seo の DB クライアントを空の FakeDB に差し替えておく（本番へ読み取りが飛ばないようにする保険）。

    db フィクスチャや各テストの patch はこの内側でさらに差し替える。

    Returns:
        なし。
    """
    # 1. どのテストでも seo の DB クライアントを空の FakeDB に差し替えておく（本番へ読み取りが飛ばないようにする保険）。
    # 変数の内容: empty: 空の応答または一覧。
    empty = FakeDB()
    with patch.object(seo, 'supabase', empty), patch.object(seo, 'admin_supabase', empty):
        yield


@pytest.fixture
def db():
    """seo の supabase / admin_supabase を FakeDB に差し替える。

    Returns:
        なし。
    """
    # 1. seo の supabase / admin_supabase を FakeDB に差し替える。
    # 変数の内容: fake: テスト用の代替オブジェクト。
    fake = _default_db()
    with patch.object(seo, 'supabase', fake), patch.object(seo, 'admin_supabase', fake):
        yield fake


# serve_spa は dist があるときだけ登録される
HAS_DIST = os.path.isfile(os.path.join(app_main.DIST, 'index.html'))
# needs_dist: 配信HTMLが必要なテストをdist未生成時にスキップするマーカー。
needs_dist = pytest.mark.skipif(not HAS_DIST, reason='frontend/dist/index.html が無い')


def _head(text: str) -> str:
    """HTML の <head> 部分を返す。

    Args:
        text: 検証対象のテキスト。

    Returns:
        str を返す。
    """
    # 1. HTML の <head> 部分を返す。
    return text.split('</head>')[0]


def _meta(head: str, attr: str, name: str):
    """<meta {attr}="{name}" content="..."> の content（エスケープを戻した値）を返す。無ければ None。

    Args:
        head: 検証対象の HTML head 要素。
        attr: 検証対象の HTML 属性名。
        name: meta タグの name 属性値。

    Returns:
        指定した属性名と値に一致する meta タグの content を返し、見つからない場合は None を返す。
    """
    # 1. 指定属性に一致するmetaタグを探し、content値をHTMLデコードして返す。
    # 変数の内容: m: 正規表現の一致結果。該当タグがない場合は None。
    m = re.search(rf'<meta {attr}="{re.escape(name)}" content="([^"]*)"', head)
    return html.unescape(m.group(1)) if m else None


def _title(head: str) -> str:
    """<title> の中身（エスケープを戻した値）を返す。

    Args:
        head: 検証対象の HTML head 要素。

    Returns:
        str を返す。
    """
    # 1. title要素を1件だけ抽出し、HTMLデコードしてページタイトルを返す。
    # 変数の内容: titles: 抽出したページタイトルの一覧。
    titles = re.findall(r'<title>(.*?)</title>', head, flags=re.S)
    assert len(titles) == 1, f'<title> が1つではない: {titles}'
    return html.unescape(titles[0])


def _canonical(head: str):
    """canonical リンクの URL を抽出し、無ければ None を返す。

    引数:
        head: 検証対象の HTML head 要素。

    戻り値:
        head 内の canonical link の URL を返す。"""
    # 1. canonical リンクの URL を抽出し、無ければ None を返す。
    # 変数の内容: m: canonical link の正規表現検索結果。
    m = re.search(r'<link rel="canonical" href="([^"]*)"', head)
    return html.unescape(m.group(1)) if m else None


def _json_ld(head: str) -> list:
    """<script type="application/ld+json"> の中身を JSON として読んだリストを返す。

    Args:
        head: 検証対象の HTML head 要素。

    Returns:
        list を返す。
    """
    # 1. <script type="application/ld+json"> の中身を JSON として読んだリストを返す。
    # 変数の内容: s: script タグ内から抽出した JSON 文字列。
    return [json.loads(s) for s in re.findall(r'<script type="application/ld\+json">(.*?)</script>', head, flags=re.S)]


# ---------------------------------------------------------------------------
# SPA の index.html へのメタ情報の埋め込み（GET /{path}）
# ---------------------------------------------------------------------------

class TestBrandDomainMeta:
    """ブランド専用ドメインのメタ情報選択を純関数で固定する。"""

    @pytest.mark.parametrize('site_name,origin,path,title,description,image,canonical', [
        ('Habitat Oides', 'https://habitatoides.com', '/', 'Habitat Oides', '植物の生息環境を再現したハビタットスタイルの作品と、自分で仕立てるワークショップをご提案するラインです。', '/img/habitatOides/habitat_oides_hero.jpg', '/'),
        ('Habitat Oides', 'https://habitatoides.com', '/workshop', 'Habitat Style Workshop | Habitat Oides', 'ハビタットスタイルのワークショップ。植物の生息環境を意識したレイアウトを自分の手で制作できます。', '/img/habitatOides/habitat_oides_workshop_main.jpg', '/workshop'),
        ('Habitat Oides', 'https://habitatoides.com', '/collaborations', 'Collaborations | Habitat Oides', 'Habitat Oides のコラボレーション作品・活動記録。', '/img/habitatOides/habitat_oides_hero.jpg', '/collaborations'),
        ('Habitat Oides', 'https://habitatoides.com', '/habitatoides', 'Habitat Oides', '植物の生息環境を再現したハビタットスタイルの作品と、自分で仕立てるワークショップをご提案するラインです。', '/img/habitatOides/habitat_oides_hero.jpg', '/'),
        ('Habitat Oides', 'https://habitatoides.com', '/habitatoides/workshop', 'Habitat Style Workshop | Habitat Oides', 'ハビタットスタイルのワークショップ。植物の生息環境を意識したレイアウトを自分の手で制作できます。', '/img/habitatOides/habitat_oides_workshop_main.jpg', '/workshop'),
        ('HUE by ei8ht plants', 'https://huebyei8htplants.com', '/', 'HUE by ei8ht plants', 'HUE は、植物を陶器の鉢に仕立てて、暮らしに植物を添えるお手伝いをするラインです。', '/img/logo-hue.png', '/'),
        ('HUE by ei8ht plants', 'https://huebyei8htplants.com', '/hue', 'HUE by ei8ht plants', 'HUE は、植物を陶器の鉢に仕立てて、暮らしに植物を添えるお手伝いをするラインです。', '/img/logo-hue.png', '/'),
        ('HUE by ei8ht plants', 'https://huebyei8htplants.com', '/about', 'HUEについて | HUE by ei8ht plants', '植物を、部屋に置くものとしてだけでなく、日々を一緒に過ごす存在として。HUEは、植物を陶器の鉢に仕立て、暮らしに植物を添えるお手伝いをします。', '/img/logo-hue.png', '/about'),
        ('HUE by ei8ht plants', 'https://huebyei8htplants.com', '/choose', '一鉢の選び方 | HUE by ei8ht plants', '名前や育て方を調べる前に、まずは心に留まった一鉢を見つける。植物と鉢の組み合わせを眺めて、好きなものから選べます。', '/img/logo-hue.png', '/choose'),
        ('HUE by ei8ht plants', 'https://huebyei8htplants.com', '/living', '植物のある部屋 | HUE by ei8ht plants', '植物を迎えると、目に入る景色や部屋で過ごす時間が少し変わります。飾り方に決まりはありません。好きなものと並べながら、自分の居場所をつくっていきます。', '/img/logo-hue.png', '/living'),
    ])
    def test_公開パスと別名パスのタイトル説明画像とcanonicalを返す(
        self, site_name, origin, path, title, description, image, canonical,
    ):
        """各公開パスのブランド情報と別名パスの正規URLを確認する。

        Args:
            site_name: ブランド識別名。
            origin: ブランド専用ドメインの origin。
            path: 公開パスまたは互換用の別名パス。
            title: 期待するページタイトル。
            description: 期待するページ説明。
            image: 期待する画像パス。
            canonical: 期待する canonical パス。

        Returns:
            なし。
        """
        # 1. ブランドと対象パスから PageMeta を生成する。
        # 変数の内容: meta: 生成されたページメタ情報。
        meta = seo._brand_domain_meta(path, site_name, origin)
        # 2. 表示情報、絶対URL、公開状態が仕様どおりか確認する。
        assert meta.title == title
        assert meta.description == description
        assert meta.image == f'{origin}{image}'
        assert meta.url == f'{origin}{canonical}'
        assert meta.canonical is True
        assert meta.noindex is False
        assert meta.has_own_image is True
        assert meta.site_name == site_name

    @pytest.mark.parametrize('site_name,origin,image', [
        ('Habitat Oides', 'https://habitatoides.com', '/img/logo-habitatoides.png'),
        ('HUE by ei8ht plants', 'https://huebyei8htplants.com', '/img/logo-hue.png'),
    ])
    def test_未公開パスはnoindexでcanonicalを付けない(self, site_name, origin, image):
        """未公開パスはブランドの既定値を使い検索対象から外す。

        Args:
            site_name: ブランド識別名。
            origin: ブランド専用ドメインの origin。
            image: ブランドごとの既定ロゴパス。

        Returns:
            なし。
        """
        # 1. 公開一覧にないパスのメタ情報を生成する。
        # 変数の内容: meta: 生成されたページメタ情報。
        meta = seo._brand_domain_meta('/private', site_name, origin)
        # 2. noindex、canonical 無効、既定説明、ブランド情報を確認する。
        assert meta.title == site_name
        assert meta.description == seo.DEFAULT_DESCRIPTION
        assert meta.image == f'{origin}{image}'
        assert meta.url == f'{origin}/private'
        assert meta.noindex is True
        assert meta.canonical is False
        assert meta.has_own_image is False
        assert meta.site_name == site_name

    @pytest.mark.parametrize('hostname,site_name,origin', [
        ('habitatoides.com', 'Habitat Oides', 'https://habitatoides.com'),
        ('www.habitatoides.com', 'Habitat Oides', 'https://habitatoides.com'),
        ('habitatoides.com.evil.example', seo.SITE_NAME, seo.SITE_ORIGIN),
    ])
    def test_完全一致するホストだけからブランドを選ぶ(self, hostname, site_name, origin):
        """ブランドホストの完全一致と偽装ホストの除外を確認する。

        Args:
            hostname: メタ情報選択に渡すホスト名。
            site_name: 期待するサイト名。
            origin: 期待する canonical の origin。

        Returns:
            なし。
        """
        # 1. ホスト名を指定してトップページのメタ情報を選択する。
        # 変数の内容: meta: 生成されたページメタ情報。
        meta = seo.build_page_meta('/', hostname=hostname)
        # 2. 選択されたブランド名と canonical origin を比較する。
        assert meta.site_name == site_name
        assert meta.url == f'{origin}/'

    def test_ブランドホストは既知のイベントURLより先にブランドページとして判定する(self, db):
        """ブランド専用ホストではイベントURLのDB情報よりブランド公開パス判定を優先する。

        Args:
            db: イベント詳細が取得可能な状態にした FakeDB。

        Returns:
            なし。
        """
        # 1. 本体サイトならイベント詳細になるパスをブランド専用ホストで判定する。
        # 変数の内容: meta: 生成されたページメタ情報。
        meta = seo.build_page_meta('/official/events/plant-market', hostname='habitatoides.com')
        # 2. ブランドの未公開パスとして扱い、イベントDBへ問い合わせていないことを確かめる。
        assert meta.site_name == 'Habitat Oides'
        assert meta.title == 'Habitat Oides'
        assert meta.noindex is True
        assert meta.canonical is False
        assert db.calls == []


@needs_dist
class TestServeSpaMeta:
    """パスごとに <head> の title・説明文・canonical・OGP・twitter・JSON-LD が入る。"""

    def test_トップページを開くとサイト名のタイトルとOrganizationの構造化データが入る(self, db):
        """トップページを開くとサイト名のタイトルとOrganizationの構造化データが入ることを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。

        戻り値:
            なし。"""
        # 変数の内容: resp: API から返されたレスポンス。
        # 1. GET / を行い、HTML応答を取得する。
        resp = TestClient(app).get('/')
        # 2. HTTPステータス、HTTPレスポンスヘッダー、ページタイトル、説明文、canonical URL、OGP URL、OGP画像、OGPサイト名、OGPの言語、OGPの種別、Twitterカード、robots設定、JSON-LDのURL、JSON-LDのロゴ を応答から確認する。
        assert resp.status_code == 200
        assert resp.headers['content-type'].startswith('text/html')
        # 変数の内容: head: 解析対象の HTML head 部分。
        head = _head(resp.text)
        assert _title(head) == 'ei8ht plants'
        assert _meta(head, 'name', 'description') == seo.DEFAULT_DESCRIPTION
        assert _canonical(head) == 'https://ei8htplants.com/'
        assert _meta(head, 'property', 'og:url') == 'https://ei8htplants.com/'
        assert _meta(head, 'property', 'og:image') == seo.DEFAULT_OG_IMAGE
        assert _meta(head, 'property', 'og:site_name') == 'ei8ht plants'
        assert _meta(head, 'property', 'og:locale') == 'ja_JP'
        assert _meta(head, 'property', 'og:type') == 'website'
        # 既定のロゴなので summary
        assert _meta(head, 'name', 'twitter:card') == 'summary'
        assert _meta(head, 'name', 'robots') is None
        # 変数の内容: lds: HTML から抽出した JSON-LD の一覧。
        lds = _json_ld(head)
        assert len(lds) == 1
        assert lds[0]['@type'] == 'Organization'
        assert lds[0]['url'] == 'https://ei8htplants.com/'
        assert lds[0]['logo'] == seo.LOGO_URL

    @pytest.mark.parametrize('host,path,title,canonical,site_name', [
        ('habitatoides.com', '/', 'Habitat Oides', 'https://habitatoides.com/', 'Habitat Oides'),
        ('habitatoides.com', '/workshop', 'Habitat Style Workshop | Habitat Oides', 'https://habitatoides.com/workshop', 'Habitat Oides'),
        ('habitatoides.com', '/collaborations', 'Collaborations | Habitat Oides', 'https://habitatoides.com/collaborations', 'Habitat Oides'),
        ('huebyei8htplants.com', '/', 'HUE by ei8ht plants', 'https://huebyei8htplants.com/', 'HUE by ei8ht plants'),
    ])
    def test_ブランド専用ドメインのトップと公開ページに専用SEO情報が入る(
        self, db, host, path, title, canonical, site_name,
    ):
        """ブランド専用ドメインのトップと公開ページに専用SEO情報が入ることを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。
            host: 接続元として設定するホスト名。
            path: 検証対象のファイルパスまたは URL パス。
            title: ページまたは記事のタイトル。
            canonical: 検証する canonical URL。
            site_name: サイト識別名。

        戻り値:
            なし。"""
        # 変数の内容: head: 解析対象の HTML head 部分、resp: API から返されたレスポンス。
        # 1. 各テストケースのパスとホスト名を使ってページを要求する。
        resp = TestClient(app).get(path, headers={'host': host})
        # 2. HTTPステータス、ページタイトル、canonical URL、OGP URL、OGPサイト名、robots設定 を応答から確認する。
        assert resp.status_code == 200
        head = _head(resp.text)
        assert _title(head) == title
        assert _canonical(head) == canonical
        assert _meta(head, 'property', 'og:url') == canonical
        assert _meta(head, 'property', 'og:site_name') == site_name
        assert _meta(head, 'name', 'robots') is None

    @pytest.mark.parametrize('host,site_name,image', [
        ('habitatoides.com', 'Habitat Oides', 'https://habitatoides.com/img/logo-habitatoides.png'),
        ('huebyei8htplants.com', 'HUE by ei8ht plants', 'https://huebyei8htplants.com/img/logo-hue.png'),
    ])
    def test_ブランド専用ドメインの未公開パスはnoindexでcanonicalなし(self, db, host, site_name, image):
        """未公開のブランドページでnoindexとcanonical URLの省略をHTML出力まで確認する。

        Args:
            db: テスト対象が使う Supabase クライアントのモック。
            host: リクエストに設定するブランド専用ホスト名。
            site_name: 期待するブランド名。
            image: 期待するブランド既定のOGP画像URL。

        Returns:
            なし。
        """
        # 1. 公開カタログにないURLをブランド専用ホストで開く。
        # 変数の内容: response: テスト対象が返した応答オブジェクト。
        response = TestClient(app).get('/private', headers={'host': host})
        assert response.status_code == 200
        # 2. 生成されたHTMLでブランド名、既定画像、noindex、canonical URLの省略を確認する。
        # 変数の内容: head: 応答 HTML から取り出した head 要素。
        head = _head(response.text)
        assert _title(head) == site_name
        assert _meta(head, 'property', 'og:site_name') == site_name
        assert _meta(head, 'property', 'og:image') == image
        assert _meta(head, 'name', 'robots') == 'noindex'
        assert _canonical(head) is None

    @pytest.mark.parametrize('path,title,desc,canonical', [
        ('/', 'ei8ht plants', seo.DEFAULT_DESCRIPTION, 'https://ei8htplants.com/'),
        ('/ei8htplants', 'ei8ht plants', 'アガベ・塊根植物・灌木などビザールプランツを専門に扱うラインです。', 'https://ei8htplants.com/ei8htplants'),
        ('/ei8htplants/about', 'Our Story | ei8ht plants', '個性的な植物を育て、一株ごとの魅力を届けるei8ht plantsの考え方をご紹介します。', 'https://ei8htplants.com/ei8htplants/about'),
        ('/ei8htplants/plants', 'Plants | ei8ht plants', 'アガベ、塊根植物、灌木、多肉植物。ei8ht plantsが扱うビザールプランツをご紹介します。', 'https://ei8htplants.com/ei8htplants/plants'),
        # 旧 URL は新しい URL の内容になり、canonical は新しい URL を指す
        ('/official', 'ei8ht plants', seo.DEFAULT_DESCRIPTION, 'https://ei8htplants.com/'),
        ('/about', 'Our Story | ei8ht plants', '個性的な植物を育て、一株ごとの魅力を届けるei8ht plantsの考え方をご紹介します。', 'https://ei8htplants.com/ei8htplants/about'),
        ('/plants', 'Plants | ei8ht plants', 'アガベ、塊根植物、灌木、多肉植物。ei8ht plantsが扱うビザールプランツをご紹介します。', 'https://ei8htplants.com/ei8htplants/plants'),
        ('/official/brands', 'Our Brands | ei8ht plants', '植物との向き合い方から生まれた、ei8ht plants の3つのブランドをご紹介します。', 'https://ei8htplants.com/official/brands'),
        ('/official/events', 'Events | ei8ht plants', 'ei8ht plants のイベント・出展情報。ワークショップ予約も受け付けています。', 'https://ei8htplants.com/official/events'),
        ('/official/gallery', 'Gallery | ei8ht plants', 'ei8ht plants、Habitat Oides、HUE の植物ギャラリー。', 'https://ei8htplants.com/official/gallery'),
        ('/official/contact', 'Contact | ei8ht plants', 'ei8ht plants へのお問い合わせはこちらから。', 'https://ei8htplants.com/official/contact'),
        ('/official/chat', 'AI コンシェルジュ | ei8ht plants', '植物の育て方・管理のご相談や、ワークショップ・予約に関するご質問にAIがお答えします。', 'https://ei8htplants.com/official/chat'),
        ('/official/privacy', 'プライバシーポリシー | ei8ht plants', 'ei8ht plants のプライバシーポリシー（個人情報の取り扱い・アクセス解析について）', 'https://ei8htplants.com/official/privacy'),
    ])
    def test_固定ページを開くと決まったタイトルと説明が入る(self, db, path, title, desc, canonical):
        """固定ページを開くと決まったタイトルと説明が入ることを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。
            path: 検証対象のファイルパスまたは URL パス。
            title: ページまたは記事のタイトル。
            desc: 説明文。
            canonical: 検証する canonical URL。

        戻り値:
            なし。"""
        # 変数の内容: head: 解析対象の HTML head 部分。
        # 1. 各テストケースで指定されたパスを要求する。
        head = _head(TestClient(app).get(path).text)
        # 2. ページタイトル、OGPタイトル、Twitterタイトル、説明文、OGPの説明文、Twitterの説明文、canonical URL、robots設定、JSON-LD を応答から確認する。
        assert _title(head) == title
        assert _meta(head, 'property', 'og:title') == title
        assert _meta(head, 'name', 'twitter:title') == title
        assert _meta(head, 'name', 'description') == desc
        assert _meta(head, 'property', 'og:description') == desc
        assert _meta(head, 'name', 'twitter:description') == desc
        assert _canonical(head) == canonical
        assert _meta(head, 'name', 'robots') is None
        # トップでは Organization の JSON-LD を出し、その他の固定ページには付けない
        if path in {'/', '/official'}:  # 公式ホーム（/official は / と同じ内容）
            assert len(_json_ld(head)) == 1
        else:
            assert _json_ld(head) == []

    def test_チャットのタイトルはサイト名が二重にならない(self, db):
        """チャットのタイトルはサイト名が二重にならないことを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。

        戻り値:
            なし。"""
        # 変数の内容: head: 解析対象の HTML head 部分。
        # 1. GET /chat を行い、HTML応答を取得する。
        head = _head(TestClient(app).get('/chat').text)
        assert _title(head) == 'AI コンシェルジュ | ei8ht plants'
        assert _title(head).count('ei8ht plants') == 1

    def test_末尾スラッシュ付きでも同じ固定ページの値になりcanonicalはスラッシュなし(self, db):
        """末尾スラッシュ付きでも同じ固定ページの値になりcanonicalはスラッシュなしことを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。

        戻り値:
            なし。"""
        # 変数の内容: head: 解析対象の HTML head 部分。
        # 1. GET /official/gallery/ を行い、HTML応答を取得する。
        head = _head(TestClient(app).get('/official/gallery/').text)
        # 2. ページタイトル、canonical URL を応答から確認する。
        assert _title(head) == 'Gallery | ei8ht plants'
        assert _canonical(head) == 'https://ei8htplants.com/official/gallery'

    def test_固有画像のある固定ページはtwitter_cardがsummary_large_imageになる(self, db):
        """固有画像のある固定ページはtwitter cardがsummary large imageになることを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。

        戻り値:
            なし。"""
        # 変数の内容: head: 解析対象の HTML head 部分。
        # 1. GET /habitatoides を行い、HTML応答を取得する。
        head = _head(TestClient(app).get('/habitatoides').text)
        # 2. OGP画像、Twitter画像、Twitterカード を応答から確認する。
        assert _meta(head, 'property', 'og:image') == 'https://ei8htplants.com/img/habitatOides/habitat_oides_hero.jpg'
        assert _meta(head, 'name', 'twitter:image') == 'https://ei8htplants.com/img/habitatOides/habitat_oides_hero.jpg'
        assert _meta(head, 'name', 'twitter:card') == 'summary_large_image'

    def test_events_page_pastを開くとタイトルがPast_Eventsになる(self, db):
        """events page pastを開くとタイトルがPast Eventsになることを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。

        戻り値:
            なし。"""
        # 変数の内容: head: 解析対象の HTML head 部分。
        # 1. GET /events?page=past を行い、イベントHTMLを取得する。
        head = _head(TestClient(app).get('/events?page=past').text)
        assert _title(head) == 'Past Events | ei8ht plants'

    def test_イベントをslugで開くとイベント名と説明と画像と構造化データが入る(self, db):
        """イベントをslugで開くとイベント名と説明と画像と構造化データが入ることを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。

        戻り値:
            なし。"""
        # 変数の内容: head: 解析対象の HTML head 部分、resp: API から返されたレスポンス。
        # 1. GET /events/plant-market を行い、イベントHTMLを取得する。
        resp = TestClient(app).get('/events/plant-market')
        # 2. HTTPステータス、ページタイトル、説明文、OGP画像、Twitterカード、canonical URL、JSON-LDの名称、JSON-LDの開始日時、JSON-LDの終了日時、JSON-LDの開催状態、JSON-LDの参加形式、JSON-LDの開催場所、JSON-LDの画像、JSON-LDのURL、JSON-LDの説明文、JSON-LDの主催者 を応答から確認する。
        assert resp.status_code == 200
        head = _head(resp.text)
        assert _title(head) == 'Plant Market 2026 | ei8ht plants'
        assert _meta(head, 'name', 'description') == '植物の市'
        # blob: は除外され、1枚目の絶対 URL が使われる
        assert _meta(head, 'property', 'og:image') == 'https://cdn.example.com/a.jpg'
        assert _meta(head, 'name', 'twitter:card') == 'summary_large_image'
        assert _canonical(head) == 'https://ei8htplants.com/official/events/plant-market'
        # 変数の内容: ld: JSON-LD の構造化データ、lds: HTML から抽出した JSON-LD の一覧。
        lds = _json_ld(head)
        assert len(lds) == 1
        ld = lds[0]
        assert ld['@context'] == 'https://schema.org'
        assert ld['@type'] == 'Event'
        assert ld['name'] == 'Plant Market 2026'
        # 開始日は time の最初の時刻、終了日は daily_times の値の2つ目の時刻
        assert ld['startDate'] == '2026-11-03T10:00:00+09:00'
        assert ld['endDate'] == '2026-11-04T16:00:00+09:00'
        assert ld['eventStatus'] == 'https://schema.org/EventScheduled'
        assert ld['eventAttendanceMode'] == 'https://schema.org/OfflineEventAttendanceMode'
        assert ld['location'] == {
            '@type': 'Place', 'name': '代々木公園',
            'address': {'@type': 'PostalAddress', 'streetAddress': '東京都渋谷区', 'addressCountry': 'JP'},
        }
        # "/img/b.jpg" はサイトの絶対 URL になる。blob: は入らない
        assert ld['image'] == ['https://cdn.example.com/a.jpg', 'https://ei8htplants.com/img/b.jpg']
        assert ld['url'] == 'https://ei8htplants.com/official/events/plant-market'
        assert ld['description'] == '植物の市'
        assert ld['organizer']['@type'] == 'Organization'

    def test_slugのあるイベントをUUIDで開くとcanonicalとog_urlとJSON_LDのurlがslugのURLになる(self, db):
        """slugのあるイベントをUUIDで開くとcanonicalとog urlとJSON LDのurlがslugのURLになることを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。

        戻り値:
            なし。"""
        # 変数の内容: head: 解析対象の HTML head 部分。
        # 1. 各テストケースで指定されたパスを要求する。
        head = _head(TestClient(app).get(f'/events/{EVENT_ID}').text)
        # 2. ページタイトル、canonical URL、OGP URL、JSON-LDのURL、robots設定 を応答から確認する。
        assert _title(head) == 'Plant Market 2026 | ei8ht plants'
        assert _canonical(head) == 'https://ei8htplants.com/official/events/plant-market'
        assert _meta(head, 'property', 'og:url') == 'https://ei8htplants.com/official/events/plant-market'
        # 変数の内容: ld: JSON-LD の構造化データ。
        ld = _json_ld(head)[0]
        assert ld['@type'] == 'Event'
        assert ld['url'] == 'https://ei8htplants.com/official/events/plant-market'
        assert _meta(head, 'name', 'robots') is None

    def test_slugの無いイベントをUUIDで開くとcanonicalはUUIDのURLのまま(self):
        """slugの無いイベントをUUIDで開くとcanonicalはUUIDのURLのままことを確認する。

        戻り値:
            なし。"""
        # 変数の内容: fake: テスト用の代替オブジェクト。
        fake = _default_db(events=[_event(slug=None)])
        with patch.object(seo, 'supabase', fake), patch.object(seo, 'admin_supabase', fake):
            # 変数の内容: head: 解析対象の HTML head 部分。
            # 1. 各テストケースで指定されたパスを要求する。
            head = _head(TestClient(app).get(f'/events/{EVENT_ID}').text)
        # 2. canonical URL、OGP URL、JSON-LD、JSON-LDのURL を応答から確認する。
        assert _canonical(head) == f'https://ei8htplants.com/official/events/{EVENT_ID}'
        assert _meta(head, 'property', 'og:url') == f'https://ei8htplants.com/official/events/{EVENT_ID}'
        assert _json_ld(head)[0]['url'] == f'https://ei8htplants.com/official/events/{EVENT_ID}'

    def test_日本語のslugのイベントはcanonicalでパーセントエンコードされる(self):
        """日本語のslugのイベントはcanonicalでパーセントエンコードされることを確認する。

        戻り値:
            なし。"""
        # 変数の内容: fake: テスト用の代替オブジェクト。
        fake = _default_db(events=[_event(slug='植物')])
        with patch.object(seo, 'supabase', fake), patch.object(seo, 'admin_supabase', fake):
            # 変数の内容: head: 解析対象の HTML head 部分。
            # 1. GET /events/植物 を行い、イベントHTMLを取得する。
            head = _head(TestClient(app).get('/events/植物').text)
        # 2. ページタイトル、canonical URL、OGP URL を応答から確認する。
        assert _title(head) == 'Plant Market 2026 | ei8ht plants'
        assert _canonical(head) == 'https://ei8htplants.com/official/events/%E6%A4%8D%E7%89%A9'
        assert _meta(head, 'property', 'og:url') == 'https://ei8htplants.com/official/events/%E6%A4%8D%E7%89%A9'

    def test_時刻のないイベントは構造化データの日付が日付だけになる(self):
        """時刻のないイベントは構造化データの日付が日付だけになることを確認する。

        戻り値:
            なし。"""
        # 変数の内容: fake: テスト用の代替オブジェクト。
        fake = _default_db(events=[_event(time=None, daily_times=None, end_date=None)])
        with patch.object(seo, 'supabase', fake), patch.object(seo, 'admin_supabase', fake):
            # 変数の内容: head: 解析対象の HTML head 部分。
            # 1. GET /events/plant-market を行い、イベントHTMLを取得する。
            head = _head(TestClient(app).get('/events/plant-market').text)
        # 変数の内容: ld: JSON-LD の構造化データ。
        ld = _json_ld(head)[0]
        # 2. JSON-LDの開始日時、JSON-LDの終了日時 を応答から確認する。
        assert ld['startDate'] == '2026-11-03'
        assert ld['endDate'] == '2026-11-03'

    def test_住所の無いイベントは構造化データを出さないがメタ情報は入る(self):
        """住所の無いイベントは構造化データを出さないがメタ情報は入ることを確認する。

        戻り値:
            なし。"""
        # 変数の内容: fake: テスト用の代替オブジェクト。
        fake = _default_db(events=[_event(address=None, page_content={'hero': {'tagline': '植物の市'}})])
        with patch.object(seo, 'supabase', fake), patch.object(seo, 'admin_supabase', fake):
            # 変数の内容: head: 解析対象の HTML head 部分。
            # 1. GET /events/plant-market を行い、イベントHTMLを取得する。
            head = _head(TestClient(app).get('/events/plant-market').text)
        # 2. JSON-LD、ページタイトル、canonical URL、robots設定 を応答から確認する。
        assert _json_ld(head) == []
        assert _title(head) == 'Plant Market 2026 | ei8ht plants'
        assert _canonical(head) == 'https://ei8htplants.com/official/events/plant-market'
        assert _meta(head, 'name', 'robots') is None

    def test_eventsのaddressが無くても会場ページの住所があれば構造化データを出す(self):
        """eventsのaddressが無くても会場ページの住所があれば構造化データを出すことを確認する。

        戻り値:
            なし。"""
        # 変数の内容: fake: テスト用の代替オブジェクト。
        fake = _default_db(events=[_event(address='  ', page_content={'venue': {'address': '大阪府大阪市'}})])
        with patch.object(seo, 'supabase', fake), patch.object(seo, 'admin_supabase', fake):
            # 変数の内容: head: 解析対象の HTML head 部分。
            # 1. GET /events/plant-market を行い、イベントHTMLを取得する。
            head = _head(TestClient(app).get('/events/plant-market').text)
        # 変数の内容: ld: JSON-LD の構造化データ。
        ld = _json_ld(head)[0]
        # 2. JSON-LDの開催場所 を応答から確認する。
        assert ld['location']['address']['streetAddress'] == '大阪府大阪市'

    @pytest.mark.parametrize('time_value,daily,expected_start,expected_end', [
        # 開始・終了の両方の時刻が分かる → 両方とも日時
        ('10:00〜17:00', None, '2026-11-03T10:00:00+09:00', '2026-11-04T17:00:00+09:00'),
        # 開始時刻だけ分かる → 両方とも日付だけ
        ('10:00〜', None, '2026-11-03', '2026-11-04'),
        # 終了日の時刻が開始時刻だけ → 両方とも日付だけ
        ('10:00〜17:00', {'2026-11-04': '11:00'}, '2026-11-03', '2026-11-04'),
        # 開始日は時刻なし・終了日だけ時間帯あり → 両方とも日付だけ
        ('', {'2026-11-04': '11:00〜16:00'}, '2026-11-03', '2026-11-04'),
        # 時刻の表記が無い → 両方とも日付だけ
        ('終日', None, '2026-11-03', '2026-11-04'),
    ])
    def test_構造化データの開始と終了は同じ形式になる(self, time_value, daily, expected_start, expected_end):
        """構造化データの開始と終了は同じ形式になることを確認する。

        引数:
            time_value: 検証対象の時刻。
            daily: 日別の集計値。
            expected_start: 期待する開始日時。
            expected_end: 期待する終了日時。

        戻り値:
            なし。"""
        # 変数の内容: fake: テスト用の代替オブジェクト。
        fake = _default_db(events=[_event(time=time_value, daily_times=daily)])
        with patch.object(seo, 'supabase', fake), patch.object(seo, 'admin_supabase', fake):
            # 変数の内容: head: 解析対象の HTML head 部分。
            # 1. GET /events/plant-market を行い、イベントHTMLを取得する。
            head = _head(TestClient(app).get('/events/plant-market').text)
        # 変数の内容: ld: JSON-LD の構造化データ。
        ld = _json_ld(head)[0]
        # 2. JSON-LDの開始日時、JSON-LDの終了日時 を応答から確認する。
        assert ld['startDate'] == expected_start
        assert ld['endDate'] == expected_end
        # 片方だけ日時になることはない
        assert ('T' in ld['startDate']) == ('T' in ld['endDate'])

    def test_説明の無いイベントは開催日と会場が説明になる(self):
        """説明の無いイベントは開催日と会場が説明になることを確認する。

        戻り値:
            なし。"""
        # 変数の内容: fake: テスト用の代替オブジェクト。
        fake = _default_db(events=[_event(page_content=None)], event_images=[])
        with patch.object(seo, 'supabase', fake), patch.object(seo, 'admin_supabase', fake):
            # 変数の内容: head: 解析対象の HTML head 部分。
            # 1. GET /events/plant-market を行い、イベントHTMLを取得する。
            head = _head(TestClient(app).get('/events/plant-market').text)
        # 2. 説明文、OGP画像、Twitterカード、JSON-LD、JSON-LDの画像 を応答から確認する。
        assert _meta(head, 'name', 'description') == '2026年11月3日〜4日 / 代々木公園'
        # 画像が無いときは既定のロゴと summary
        assert _meta(head, 'property', 'og:image') == seo.DEFAULT_OG_IMAGE
        assert _meta(head, 'name', 'twitter:card') == 'summary'
        assert _json_ld(head)[0]['image'] == [seo.DEFAULT_OG_IMAGE]

    def test_長いイベント説明は120文字で切られて末尾に省略記号が付く(self):
        """長いイベント説明は120文字で切られて末尾に省略記号が付くことを確認する。

        戻り値:
            なし。"""
        # 変数の内容: fake: テスト用の代替オブジェクト、long: 上限超過を確認する長文。
        long = 'あ' * 300
        fake = _default_db(events=[_event(page_content={'concept': long})])
        with patch.object(seo, 'supabase', fake), patch.object(seo, 'admin_supabase', fake):
            # 変数の内容: head: 解析対象の HTML head 部分。
            # 1. GET /events/plant-market を行い、イベントHTMLを取得する。
            head = _head(TestClient(app).get('/events/plant-market').text)
        # 変数の内容: desc: ページ説明文。
        desc = _meta(head, 'name', 'description')
        assert len(desc) == 120
        assert desc.endswith('…')

    @pytest.mark.parametrize('path', ['/events/nope', f'/events/{MISSING_ID}', '/events/%3Cscript%3E'])
    def test_存在しないイベントは既定値で200を返しnoindexでcanonicalなし構造化データなし(self, db, path):
        """存在しないイベントは既定値で200を返しnoindexでcanonicalなし構造化データなしことを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。
            path: 検証対象のファイルパスまたは URL パス。

        戻り値:
            なし。"""
        # 変数の内容: head: 解析対象の HTML head 部分、resp: API から返されたレスポンス。
        # 1. 各テストケースで指定されたパスを要求する。
        resp = TestClient(app).get(path)
        # 2. HTTPステータス、ページタイトル、説明文、JSON-LD、robots設定、canonical URL、OGP URL を応答から確認する。
        assert resp.status_code == 200
        head = _head(resp.text)
        assert _title(head) == 'ei8ht plants'
        assert _meta(head, 'name', 'description') == seo.DEFAULT_DESCRIPTION
        assert _json_ld(head) == []
        # ソフト 404 対策: noindex を入れ、canonical は入れない（og:url は残る）
        assert _meta(head, 'name', 'robots') == 'noindex'
        assert _canonical(head) is None
        assert _meta(head, 'property', 'og:url', ).startswith('https://ei8htplants.com/official/events/')

    def test_UUIDでないイベントキーはidでの検索をしない(self, db):
        """UUIDでないイベントキーはidでの検索をしないことを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。

        戻り値:
            なし。"""
        # 1. GET /events/nope を行い、イベントHTMLを取得する。
        TestClient(app).get('/events/nope')
        # 変数の内容: event_calls: イベントテーブルの DB 呼び出し記録。
        # 変数の内容: c: 呼び出し履歴から取り出すモック呼び出し。
        event_calls = [c for c in db.calls if c[0] == 'events']
        # 2. DBの検索条件、呼び出し回数 を応答から確認する。
        assert event_calls == [('events', {'slug': 'nope'})]

    def test_公開済みの記事を開くと記事名とJournalのタイトルと本文の冒頭と画像が入る(self, db):
        """公開済みの記事を開くと記事名とJournalのタイトルと本文の冒頭と画像が入ることを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。

        戻り値:
            なし。"""
        # 変数の内容: head: 解析対象の HTML head 部分。
        # 1. 各テストケースで指定されたパスを要求する。
        head = _head(TestClient(app).get(f'/journal/{ARTICLE_ID}').text)
        # 2. ページタイトル、説明文、OGP画像、canonical URL、JSON-LD を応答から確認する。
        assert _title(head) == '記事A | Journal | ei8ht plants'
        assert _meta(head, 'name', 'description') == '本文です 次の行'
        assert _meta(head, 'property', 'og:image') == 'https://cdn.example.com/hero.png'
        assert _canonical(head) == f'https://ei8htplants.com/official/journal/{ARTICLE_ID}'
        assert _json_ld(head) == []

    @pytest.mark.parametrize('path', [
        '/journal/44444444-4444-4444-4444-444444444444',  # 非公開
        f'/journal/{MISSING_ID}',  # 存在しない
        '/journal/not-a-uuid',  # 不正な ID
    ])
    def test_非公開や存在しない記事は既定値で200を返しnoindexでcanonicalなし(self, db, path):
        """非公開や存在しない記事は既定値で200を返しnoindexでcanonicalなしことを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。
            path: 検証対象のファイルパスまたは URL パス。

        戻り値:
            なし。"""
        # 変数の内容: head: 解析対象の HTML head 部分、resp: API から返されたレスポンス。
        # 1. 各テストケースで指定されたパスを要求する。
        resp = TestClient(app).get(path)
        # 2. HTTPステータス、ページタイトル、robots設定、canonical URL、HTML本文 を応答から確認する。
        assert resp.status_code == 200
        head = _head(resp.text)
        assert _title(head) == 'ei8ht plants'
        assert _meta(head, 'name', 'robots') == 'noindex'
        assert _canonical(head) is None
        assert '下書き' not in resp.text

    def test_不正な記事IDではDBを読まない(self, db):
        """不正な記事IDではDBを読まないことを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。

        戻り値:
            なし。"""
        # 1. GET /journal/not-a-uuid を行い、記事HTMLを取得する。
        TestClient(app).get('/journal/not-a-uuid')
        # 2. DBの検索条件、呼び出し回数 を応答から確認する。
        # 変数の内容: c: 呼び出し履歴から取り出すモック呼び出し。
        assert [c for c in db.calls if c[0] == 'articles'] == []

    def test_公開中の商品を開くと商品名とShopのタイトルと説明と画像が入る(self, db):
        """公開中の商品を開くと商品名とShopのタイトルと説明と画像が入ることを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。

        戻り値:
            なし。"""
        # 変数の内容: head: 解析対象の HTML head 部分。
        # 1. 各テストケースで指定されたパスを要求する。
        head = _head(TestClient(app).get(f'/shop/{PRODUCT_ID}').text)
        # 2. ページタイトル、説明文、OGP画像 を応答から確認する。
        assert _title(head) == 'アガベ | Shop | ei8ht plants'
        # 古いテキスト形式（## 見出し）も読める
        assert _meta(head, 'name', 'description') == '見出し 説明文'
        assert _meta(head, 'property', 'og:image') == 'https://cdn.example.com/p.jpg'

    @pytest.mark.parametrize('path', [
        '/shop/55555555-5555-5555-5555-555555555555',  # 非公開
        f'/shop/{MISSING_ID}',
        '/shop/not-uuid',
    ])
    def test_非公開や存在しない商品は既定値で200を返しnoindexでcanonicalなし(self, db, path):
        """非公開や存在しない商品は既定値で200を返しnoindexでcanonicalなしことを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。
            path: 検証対象のファイルパスまたは URL パス。

        戻り値:
            なし。"""
        # 変数の内容: head: 解析対象の HTML head 部分、resp: API から返されたレスポンス。
        # 1. 各テストケースで指定されたパスを要求する。
        resp = TestClient(app).get(path)
        # 2. HTTPステータス、ページタイトル、robots設定、canonical URL、HTML本文 を応答から確認する。
        assert resp.status_code == 200
        head = _head(resp.text)
        assert _title(head) == 'ei8ht plants'
        assert _meta(head, 'name', 'robots') == 'noindex'
        assert _canonical(head) is None
        assert '非公開商品' not in resp.text

    @pytest.mark.parametrize('path', [
        '/admin', '/admin/events', '/admin/events/abc/edit',
        '/cancel', '/cancel/xyz', '/checkout', '/order/complete',
    ])
    def test_管理画面や手続きのページにはnoindexが入る(self, db, path):
        """管理画面や手続きのページにはnoindexが入ることを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。
            path: 検証対象のファイルパスまたは URL パス。

        戻り値:
            なし。"""
        # 変数の内容: head: 解析対象の HTML head 部分、resp: API から返されたレスポンス。
        # 1. 各テストケースで指定されたパスを要求する。
        resp = TestClient(app).get(path)
        # 2. HTTPステータス、robots設定 を応答から確認する。
        assert resp.status_code == 200
        head = _head(resp.text)
        assert _meta(head, 'name', 'robots') == 'noindex'

    @pytest.mark.parametrize('path', ['/admin', '/admin/events', '/admin/events/abc/edit'])
    def test_管理画面にはcanonicalが入らない(self, db, path):
        """管理画面にはcanonicalが入らないことを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。
            path: 検証対象のファイルパスまたは URL パス。

        戻り値:
            なし。"""
        # 変数の内容: head: 解析対象の HTML head 部分。
        # 1. 各テストケースで指定されたパスを要求する。
        head = _head(TestClient(app).get(path).text)
        # 2. canonical URL を応答から確認する。
        assert _canonical(head) is None

    @pytest.mark.parametrize('path', ['/official/cancel', '/official/checkout', '/official/order/complete', '/official/cart'])
    def test_現行の手続き画面はnoindexで正規URLのcanonicalが入る(self, db, path):
        """現行の手続き画面はnoindexで正規URLのcanonicalが入ることを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。
            path: 検証対象のファイルパスまたは URL パス。

        戻り値:
            なし。"""
        # 変数の内容: head: 解析対象の HTML head 部分。
        # 1. 各テストケースで指定されたパスを要求する。
        head = _head(TestClient(app).get(path).text)
        # 2. robots設定、canonical URL を応答から確認する。
        assert _meta(head, 'name', 'robots') == 'noindex'
        assert _canonical(head) == f'https://ei8htplants.com{path}'


    @pytest.mark.parametrize('path', ['/ei8htplants/shop/cart', '/habitatoides/shop/cart', '/hue/shop/cart'])
    def test_ブランド別ショップのカートはnoindexになる(self, db, path):
        """旧ブランド別ショップのカートのページが noindex になることを確認する（canonical は静的な一覧に無いので見ない）。

        旧カートは公式のカートへ 302 で転送するが、転送しない host（許可外）で開いた場合の noindex を残している。
        robots.txt では Disallow にしない（検索エンジンが転送に気づけるように）。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。
            path: 検証対象の URL パス。

        戻り値:
            なし。"""
        # 1. パスを要求し、robots が noindex であることを確かめる
        head = _head(TestClient(app).get(path).text)
        assert _meta(head, 'name', 'robots') == 'noindex'

    @pytest.mark.parametrize('path', ['/administrator', '/orders-info', '/cancellation', '/checkouts', '/admins/x'])
    def test_接頭辞が似ているだけのパスは除外対象と判定されない(self, path):
        # 不明なパスはどのみちソフト 404 として noindex になるので、判定の関数そのもので確かめる
        """接頭辞が似ているだけのパスは除外対象と判定されないことを確認する。

        引数:
            path: 検証対象のファイルパスまたは URL パス。

        戻り値:
            なし。"""
        # 1. 判定対象のパス をnoindex判定関数へ渡す。
        assert seo._is_noindex(path) is False

    @pytest.mark.parametrize('path', ['/admin', '/admin/x', '/cancel', '/cancel/abc', '/checkout', '/order', '/order/complete'])
    def test_除外対象のパスと配下は除外対象と判定される(self, path):
        """除外対象のパスと配下は除外対象と判定されることを確認する。

        引数:
            path: 検証対象のファイルパスまたは URL パス。

        戻り値:
            なし。"""
        # 1. 判定対象のパス をnoindex判定関数へ渡す。
        assert seo._is_noindex(path) is True

    def test_不明なパスは既定のタイトルと説明で200を返しnoindexでcanonicalなし(self, db):
        """不明なパスは既定のタイトルと説明で200を返しnoindexでcanonicalなしことを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。

        戻り値:
            なし。"""
        # 変数の内容: head: 解析対象の HTML head 部分、resp: API から返されたレスポンス。
        # 1. GET /unknown/page/here を行い、HTML応答を取得する。
        resp = TestClient(app).get('/unknown/page/here')
        # 2. HTTPステータス、ページタイトル、説明文、robots設定、canonical URL、OGP URL を応答から確認する。
        assert resp.status_code == 200
        head = _head(resp.text)
        assert _title(head) == 'ei8ht plants'
        assert _meta(head, 'name', 'description') == seo.DEFAULT_DESCRIPTION
        assert _meta(head, 'name', 'robots') == 'noindex'
        assert _canonical(head) is None
        assert _meta(head, 'property', 'og:url') == 'https://ei8htplants.com/unknown/page/here'

    def test_元のindex_htmlのtitleは置き換えられて1つだけになる(self, db):
        """元のindex htmlのtitleは置き換えられて1つだけになることを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。

        戻り値:
            なし。"""
        # 変数の内容: text: 生成または解析する本文。
        # 1. GET /events を行い、イベントHTMLを取得する。
        text = TestClient(app).get('/events').text
        # 2. HTML本文 を応答から確認する。
        assert text.count('<title>') == 1
        # 元の index.html の script などは残る
        assert '<div id="root">' in text

    def test_イベント名や説明に含まれる記号はHTMLエスケープされる(self):
        """イベント名や説明に含まれる記号はHTMLエスケープされることを確認する。

        戻り値:
            なし。"""
        # 変数の内容: fake: テスト用の代替オブジェクト。
        fake = _default_db(events=[_event(
            name=DANGEROUS_NAME,
            page_content={'hero': {'tagline': '植物の市 </script><script>alert(1)</script>'}},
        )])
        with patch.object(seo, 'supabase', fake), patch.object(seo, 'admin_supabase', fake):
            # 変数の内容: text: 生成または解析する本文。
            # 1. GET /events/plant-market を行い、イベントHTMLを取得する。
            text = TestClient(app).get('/events/plant-market').text
        # 変数の内容: head: 解析対象の HTML head 部分。
        head = _head(text)
        # 生の値はどこにも出ない
        # 2. OGPタイトル、説明文 を応答から確認する。
        assert '<Market>' not in head
        assert '<script>alert(1)' not in head
        assert 'alert(1)</script>' not in head
        # title はエスケープされた形で入る
        assert '<title>Plant &lt;Market&gt; &quot;2026&quot; &amp; &#x27;x&#x27;&lt;/script&gt; | ei8ht plants</title>' in head
        # 属性値の中にエスケープされていない " が無い（属性が途中で閉じない）
        assert _meta(head, 'property', 'og:title') == f'{DANGEROUS_NAME} | ei8ht plants'
        assert _meta(head, 'name', 'description').startswith('植物の市 </script>')

    def test_構造化データはscriptを閉じる文字列を含まず読み戻すと元の値になる(self):
        """構造化データはscriptを閉じる文字列を含まず読み戻すと元の値になることを確認する。

        戻り値:
            なし。"""
        # 変数の内容: fake: テスト用の代替オブジェクト。
        fake = _default_db(events=[_event(
            name=DANGEROUS_NAME + '\u2028\u2029<!--',
            page_content={'hero': {'tagline': '</script><script>alert(1)</script>'}},
        )])
        with patch.object(seo, 'supabase', fake), patch.object(seo, 'admin_supabase', fake):
            # 変数の内容: head: 解析対象の HTML head 部分。
            # 1. GET /events/plant-market を行い、イベントHTMLを取得する。
            head = _head(TestClient(app).get('/events/plant-market').text)
        # 変数の内容: body: リクエスト本文、raw: エスケープ前または加工前の値。
        raw = re.findall(r'<script type="application/ld\+json">(.*?)</script>', head, flags=re.S)
        # 2. JSON-LDの名称、JSON-LDの説明文 を応答から確認する。
        assert len(raw) == 1
        body = raw[0]
        # < > & と U+2028/2029 は生で入らない
        # 変数の内容: ch: 検査対象の文字。
        for ch in ('<', '>', '&', '\u2028', '\u2029'):
            assert ch not in body
        assert '\\u003c' in body and '\\u003e' in body and '\\u0026' in body
        assert '\\u2028' in body and '\\u2029' in body
        # 変数の内容: ld: JSON-LD の構造化データ。
        ld = json.loads(body)
        assert ld['name'] == DANGEROUS_NAME + '\u2028\u2029<!--'
        assert ld['description'].startswith('</script><script>alert(1)')

    def test_日本語を含む存在しないパスはog_urlでパーセントエンコードされる(self, db):
        """日本語を含む存在しないパスはog urlでパーセントエンコードされることを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。

        戻り値:
            なし。"""
        # 変数の内容: head: 解析対象の HTML head 部分。
        # 1. GET /events/植物 を行い、イベントHTMLを取得する。
        head = _head(TestClient(app).get('/events/植物').text)
        # 2. OGP URL、canonical URL を応答から確認する。
        assert _meta(head, 'property', 'og:url') == 'https://ei8htplants.com/official/events/%E6%A4%8D%E7%89%A9'
        assert _canonical(head) is None

    def test_HTMLにはキャッシュ制御とセキュリティヘッダーが付く(self, db):
        """HTMLにはキャッシュ制御とセキュリティヘッダーが付くことを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。

        戻り値:
            なし。"""
        # 変数の内容: resp: API から返されたレスポンス。
        # 1. GET /events/plant-market を行い、イベントHTMLを取得する。
        resp = TestClient(app).get('/events/plant-market')
        # 2. キャッシュ制御ヘッダー、キャッシュ有効期限とDB再読込、HTTPレスポンスヘッダー を応答から確認する。
        assert resp.headers['cache-control'] == 'public, s-maxage=60, max-age=0, must-revalidate'
        assert resp.headers['x-frame-options'] == 'SAMEORIGIN'
        assert resp.headers['x-content-type-options'] == 'nosniff'
        assert resp.headers['strict-transport-security'] == 'max-age=31536000'

    def test_distにある静的ファイルはそのまま返す(self, db):
        """distにある静的ファイルはそのまま返すことを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。

        戻り値:
            なし。"""
        # 変数の内容: resp: API から返されたレスポンス。
        # 1. GET /manifest.webmanifest を行い、「distにある静的ファイルはそのまま返す」に該当するdist応答を取得する。
        resp = TestClient(app).get('/manifest.webmanifest')
        # 2. HTTPステータス、HTML本文、DBの検索条件、呼び出し回数 を応答から確認する。
        assert resp.status_code == 200
        assert '<title>' not in resp.text
        assert db.calls == []

    def test_DBの読み取りで例外が出たら既定値のメタ情報で200を返す(self):
        """DBの読み取りで例外が出たら既定値のメタ情報で200を返すことを確認する。

        戻り値:
            なし。"""
        # 変数の内容: fake: テスト用の代替オブジェクト。
        fake = FakeDB(errors={'events', 'articles', 'products'})
        with patch.object(seo, 'supabase', fake), patch.object(seo, 'admin_supabase', fake):
            # 変数の内容: client: テスト対象の API クライアント。
            client = TestClient(app)
            # 変数の内容: path: 現在処理するファイルまたは URL パス。
            for path in ('/events/plant-market', f'/journal/{ARTICLE_ID}', f'/shop/{PRODUCT_ID}'):
                # 変数の内容: head: 解析対象の HTML head 部分、resp: API から返されたレスポンス。
                # 1. 各テストケースで指定されたパスを要求する。
                resp = client.get(path)
                # 2. HTTPステータス、ページタイトル、説明文、robots設定、canonical URL を応答から確認する。
                assert resp.status_code == 200
                head = _head(resp.text)
                assert _title(head) == 'ei8ht plants'
                assert _meta(head, 'name', 'description') == seo.DEFAULT_DESCRIPTION
                # 一時的な失敗なので noindex は付けず、canonical は入れる
                assert _meta(head, 'name', 'robots') is None
                assert _canonical(head) == f'https://ei8htplants.com/official{path}'

    def test_埋め込み処理で例外が出たらindex_htmlをそのまま返す(self, db):
        """埋め込み処理で例外が出たらindex htmlをそのまま返すことを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。

        戻り値:
            なし。"""
        # 変数の内容: f: 開いたHTMLファイルを読み書きするファイルオブジェクト。
        with open(app_main.INDEX_HTML, encoding='utf-8') as f:
            # 変数の内容: original: 変更前の元データ。
            original = f.read()
        with patch.object(seo, 'render_spa_index', side_effect=RuntimeError('boom')):
            # 変数の内容: resp: API から返されたレスポンス。
            # 1. GET /events/plant-market を行い、イベントHTMLを取得する。
            resp = TestClient(app).get('/events/plant-market')
        # 2. HTTPステータス、HTML本文、HTTPレスポンスヘッダー を応答から確認する。
        assert resp.status_code == 200
        assert resp.text == original
        assert resp.headers['content-type'].startswith('text/html')


# ---------------------------------------------------------------------------
# メモリキャッシュ
# ---------------------------------------------------------------------------

@needs_dist
class TestLegacyStructuredDataConstants:
    """seo.py に残す互換定数の差し替えが関数ラッパーへ反映される。"""

    @pytest.mark.parametrize('limit,expected', [
        (1, '…'),
        (2, 'あ…'),
        (5, 'あいうえ…'),
        (10, 'あいうえおかきくけ…'),
    ])
    def test_DESCRIPTION_MAX_LENを差し替えるとイベント説明の長さに反映される(
        self, monkeypatch, limit, expected,
    ):
        """DESCRIPTION MAX LENを差し替えるとイベント説明の長さに反映されることを確認する。

        引数:
            monkeypatch: 環境変数や属性を一時差し替えする pytest フィクスチャ。
            limit: 取得件数または許容上限。
            expected: 検証する期待値。

        戻り値:
            なし。"""
        # 1. DESCRIPTION_MAX_LEN をテスト用の値へ差し替えて境界条件を作る。
        monkeypatch.setattr(seo, 'DESCRIPTION_MAX_LEN', limit)
        # 変数の内容: event: 処理対象のイベント。
        event = {'page_content': {'hero': {'tagline': 'あいうえおかきくけこさしすせそ'}}}
        assert seo._event_description(event) == expected

    @pytest.mark.parametrize('max_images,expected_count', [
        (0, 1),
        (1, 1),
        (3, 3),
        (7, 7),
    ])
    def test_EVENT_JSONLD_MAX_IMAGESを差し替えると画像の上限に反映される(
        self, monkeypatch, max_images, expected_count,
    ):
        """EVENT JSONLD MAX IMAGESを差し替えると画像の上限に反映されることを確認する。

        引数:
            monkeypatch: 環境変数や属性を一時差し替えする pytest フィクスチャ。
            max_images: 許可する画像の最大数。
            expected_count: 期待する件数。

        戻り値:
            なし。"""
        # 1. EVENT_JSONLD_MAX_IMAGES をテスト用の値へ差し替えて境界条件を作る。
        monkeypatch.setattr(seo, 'EVENT_JSONLD_MAX_IMAGES', max_images)
        # 変数の内容: event: 処理対象のイベント、images: 対象画像の一覧、ld: JSON-LD の構造化データ、meta: ページの title・説明文・画像などの SEO 情報。
        # 変数の内容: index: テストデータ生成に使う連番。
        images = [f'https://cdn.example.com/{index}.jpg' for index in range(7)]
        event = _event(image_urls=images)
        meta = seo.PageMeta(
            title='Plant Market | ei8ht plants',
            description='イベント説明',
            image=images[0],
            url='https://ei8htplants.com/official/events/plant-market',
        )
        ld = seo._event_json_ld(event, meta)
        # 2. JSON-LDの画像 を応答から確認する。
        assert ld is not None
        assert len(ld['image']) == expected_count
        if max_images == 0:
            assert ld['image'] == [seo.DEFAULT_OG_IMAGE]

    @pytest.mark.parametrize('pattern,time_text,expected_start,expected_end', [
        (r'(\d{2})h(\d{2})', '09h15〜17h30', '2026-11-03T09:15:00+09:00', '2026-11-04T17:30:00+09:00'),
        (r'(\d{1,2})時(\d{2})分', '9時05分〜17時10分', '2026-11-03T09:05:00+09:00', '2026-11-04T17:10:00+09:00'),
        (r'(\d{2})\.(\d{2})', '09.20〜16.40', '2026-11-03T09:20:00+09:00', '2026-11-04T16:40:00+09:00'),
        (r'(\d{2})_(\d{2})', '10_00〜18_15', '2026-11-03T10:00:00+09:00', '2026-11-04T18:15:00+09:00'),
        (r'(\d{2})-(\d{2})', '09-30〜17-00', '2026-11-03T09:30:00+09:00', '2026-11-04T17:00:00+09:00'),
    ])
    def test_TIME_REを差し替えるとEventの開始終了時刻に反映される(
        self, monkeypatch, pattern, time_text, expected_start, expected_end,
    ):
        """TIME REを差し替えるとEventの開始終了時刻に反映されることを確認する。

        引数:
            monkeypatch: 環境変数や属性を一時差し替えする pytest フィクスチャ。
            pattern: 検証に使う正規表現パターン。
            time_text: 時刻を表す文字列。
            expected_start: 期待する開始日時。
            expected_end: 期待する終了日時。

        戻り値:
            なし。"""
        # 1. _TIME_RE をテスト用の値へ差し替えて境界条件を作る。
        monkeypatch.setattr(seo, '_TIME_RE', re.compile(pattern))
        # 変数の内容: event: 処理対象のイベント、ld: JSON-LD の構造化データ、meta: ページの title・説明文・画像などの SEO 情報。
        event = _event(time=time_text, daily_times=None)
        meta = seo.PageMeta(
            title='Plant Market | ei8ht plants',
            description='イベント説明',
            image=seo.DEFAULT_OG_IMAGE,
            url='https://ei8htplants.com/official/events/plant-market',
        )
        ld = seo._event_json_ld(event, meta)
        # 2. JSON-LDの開始日時、JSON-LDの終了日時 を応答から確認する。
        assert ld is not None
        assert ld['startDate'] == expected_start
        assert ld['endDate'] == expected_end


class TestSeoCache:
    """イベント・記事・商品の読み取りは 60 秒キャッシュされる。"""

    def test_同じイベントを2回開いてもDBは1回しか読まない(self, db):
        """同じイベントを2回開いてもDBは1回しか読まないことを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。

        戻り値:
            なし。"""
        # 変数の内容: client: API 応答を取得する TestClient、n: Supabase モックの呼び出し回数。
        client = TestClient(app)
        # 1. GET /events/plant-market を行い、イベントHTMLを取得する。
        client.get('/events/plant-market')
        n = len(db.calls)
        # 2. DBの検索条件、呼び出し回数、キャッシュ有効期限とDB再読込 を応答から確認する。
        assert n > 0
        client.get('/events/plant-market')
        assert len(db.calls) == n

    def test_存在しないイベントも覚えておき2回目はDBを読まない(self, db):
        """存在しないイベントも覚えておき2回目はDBを読まないことを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。

        戻り値:
            なし。"""
        # 変数の内容: client: API 応答を取得する TestClient、n: Supabase モックの呼び出し回数。
        client = TestClient(app)
        # 1. GET /events/nope を行い、イベントHTMLを取得する。
        client.get('/events/nope')
        n = len(db.calls)
        client.get('/events/nope')
        # 2. DBの検索条件、呼び出し回数、キャッシュ有効期限とDB再読込 を応答から確認する。
        assert len(db.calls) == n

    def test_clear_cacheを呼ぶとDBの最新の値を読み直す(self, db):
        """clear cacheを呼ぶとDBの最新の値を読み直すことを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。

        戻り値:
            なし。"""
        # 変数の内容: client: テスト対象の API クライアント。
        client = TestClient(app)
        # 1. GET /events/plant-market を行い、イベントHTMLを取得する。
        client.get('/events/plant-market')
        db.tables['events'] = [_event(name='名前を変更')]
        # キャッシュ中は古い名前のまま
        assert _title(_head(client.get('/events/plant-market').text)) == 'Plant Market 2026 | ei8ht plants'
        seo.clear_cache()
        assert _title(_head(client.get('/events/plant-market').text)) == '名前を変更 | ei8ht plants'

    def test_期限の60秒を過ぎるとDBを読み直す(self, db):
        """期限の60秒を過ぎるとDBを読み直すことを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。

        戻り値:
            なし。"""
        # 変数の内容: client: テスト対象の API クライアント。
        client = TestClient(app)
        with patch.object(seo.time, 'monotonic', return_value=1000.0):
            # 1. 各テストケースで指定されたパスを要求する。
            client.get(f'/journal/{ARTICLE_ID}')
        # 変数の内容: n: Supabase モックの呼び出し回数。
        n = len(db.calls)
        with patch.object(seo.time, 'monotonic', return_value=1059.0):
            client.get(f'/journal/{ARTICLE_ID}')
        # 2. DBの検索条件、呼び出し回数、キャッシュ有効期限とDB再読込 を応答から確認する。
        assert len(db.calls) == n
        with patch.object(seo.time, 'monotonic', return_value=1061.0):
            client.get(f'/journal/{ARTICLE_ID}')
        assert len(db.calls) == n + 1

    def test_キャッシュの件数は上限を超えない(self):
        """キャッシュの件数は上限を超えないことを確認する。

        戻り値:
            なし。"""
        # 変数の内容: cache: 対象キャッシュの値。
        # 1. TTLと件数上限を指定して独立したキャッシュを作る。
        cache = seo._TTLCache(ttl=60, max_entries=3)
        # 変数の内容: i: 現在処理する一覧要素の番号。
        for i in range(10):
            cache.set(i, i)
        # 2. キャッシュ有効期限とDB再読込 を応答から確認する。
        assert len(cache._data) <= 3
        # 最後に入れたものは残る
        assert cache.get(9) == (True, 9)
        assert cache.get(0) == (False, None)

    def test_Noneの値も見つかったものとして返す(self):
        """Noneの値も見つかったものとして返すことを確認する。

        戻り値:
            なし。"""
        # 変数の内容: cache: 対象キャッシュの値。
        # 1. TTLと件数上限を指定して独立したキャッシュを作る。
        cache = seo._TTLCache(ttl=60, max_entries=10)
        cache.set('k', None)
        # 2. キャッシュ有効期限とDB再読込 を応答から確認する。
        assert cache.get('k') == (True, None)
        assert cache.get('other') == (False, None)


class _FetchCache:
    """SEOデータ取得関数へ注入する、最小の辞書キャッシュ。"""

    def __init__(self):
        """空のキャッシュを作る。

        Returns:
            なし。
        """
        # 1. 空のキャッシュを作る。
        # 変数の内容: self.values: キーとキャッシュ値を対応付ける辞書。
        self.values = {}

    def get(self, key):
        """指定キーの有無と値をキャッシュ契約の形式で返す。

        Args:
            key: キャッシュから探すキー。

        Returns:
            キーの有無と値の組。
        """
        # 1. Noneを含む保存値と未登録を区別して返す。
        return (True, self.values[key]) if key in self.values else (False, None)

    def set(self, key, value):
        """指定キーと値を保存する。

        Args:
            key: キャッシュへ保存するキー。
            value: キーに対応付ける値。

        Returns:
            なし。
        """
        # 1. 呼び出し側が指定した値をそのまま保存する。
        self.values[key] = value


class _QueryRecordingDB(FakeDB):
    """クエリ列・上限・並び順まで記録するSEO単体テスト用DB。"""

    def __init__(self, tables=None, errors=None):
        """既存FakeDBの行データにクエリ詳細の記録領域を加える。

        Args:
            tables: テーブル名ごとのテスト行。
            errors: execute時に例外を出すテーブル名。

        Returns:
            なし。
        """
        # 1. 既存のDB応答と呼び出し履歴を初期化する。
        super().__init__(tables=tables, errors=errors)
        # 変数の内容: self.query_details: 各クエリの列・件数上限・順序を保持する一覧。
        self.query_details = []

    def table(self, name):
        """記録機能付きのクエリを指定テーブル向けに作る。

        Args:
            name: 参照するテーブル名。

        Returns:
            クエリ条件を記録するテスト用クエリ。
        """
        # 1. 記録機能付きのクエリを指定テーブル向けに作る。
        return _QueryRecordingQuery(self, name)


class _QueryRecordingQuery(_FakeQuery):
    """select・limit・orderの条件と、order適用結果を再現するクエリ。"""

    def __init__(self, db, name):
        """通常のFakeQuery条件に列・上限・順序の記録値を加える。

        Args:
            db: 呼び出し履歴を保持するFakeDB。
            name: 参照するテーブル名。

        Returns:
            なし。
        """
        # 1. 既存の絞り込み条件を初期化する。
        super().__init__(db, name)
        # 変数の内容: self.selected_columns: selectで指定された列、self.limit_count: 最大取得件数、self.order_column: 並び替え列。
        self.selected_columns = None
        self.limit_count = None
        self.order_column = None

    def select(self, *args, **kwargs):
        """select列を記録してクエリ連鎖を続ける。

        Args:
            *args: 選択する列などの位置引数。
            **kwargs: selectへ渡されたキーワード引数。

        Returns:
            クエリモック自身。
        """
        # 1. 今回のSEOクエリが要求した列を保存する。
        self.selected_columns = args[0] if args else None
        return self

    def limit(self, *args, **kwargs):
        """取得上限を記録してクエリ連鎖を続ける。

        Args:
            *args: 最大取得件数。
            **kwargs: limitへ渡されたキーワード引数。

        Returns:
            クエリモック自身。
        """
        # 1. 指定された取得上限を保存する。
        self.limit_count = args[0] if args else kwargs.get('count')
        return self

    def order(self, *args, **kwargs):
        """並び替え列を記録してクエリ連鎖を続ける。

        Args:
            *args: 並び替え列。
            **kwargs: 昇順・降順などの並び替え指定。

        Returns:
            クエリモック自身。
        """
        # 1. 並び替え列を保存する。
        self.order_column = args[0] if args else None
        return self

    def execute(self):
        """クエリ条件を記録し、指定されたorderを反映した行を返す。

        Returns:
            絞り込みと並び替えを適用したFakeDB形式の応答。
        """
        # 1. テーブル名と絞り込み条件の履歴、および選択列等の詳細を保存する。
        self.db.calls.append((self.name, dict(self.filters)))
        self.db.query_details.append({
            'table': self.name,
            'select': self.selected_columns,
            'limit': self.limit_count,
            'order': self.order_column,
            'filters': dict(self.filters),
        })
        if self.name in self.db.errors:
            raise RuntimeError(f'{self.name} の読み取りに失敗')

        # 2. テーブル行を絞り込み、指定された列の順に並べて応答へ入れる。
        # 変数の内容: rows: DB 応答として扱うレコード一覧。
        rows = [
            # 変数の内容: row: テスト対象の DB 行。
            row for row in self.db.tables.get(self.name, [])
            # 変数の内容: key: 検索・比較に使う辞書キー、value: 検証・変換対象の値。
            if all(row.get(key) == value for key, value in self.filters.items())
        ]
        if self.order_column is not None:
            rows.sort(key=lambda row: row.get(self.order_column))
        # 変数の内容: response: テスト対象が返した応答オブジェクト。
        response = MagicMock()
        # 変数の内容: row: テスト対象の DB 行。
        response.data = [dict(row) for row in rows]
        return response


def _page_data_deps(
    public_db=None,
    admin_db=None,
    cache=None,
    rows=None,
    absolute_url=None,
    uuid_pattern=None,
):
    """新しいSEOデータ関数向けにテスト依存を組み立てる。

    Args:
        public_db: イベント読み取りに使うテスト用公開DB。
        admin_db: 記事・商品読み取りに使うテスト用管理DB。
        cache: テスト専用キャッシュ。省略時は空の辞書キャッシュ。
        rows: execute結果から行を取り出すテスト用関数。
        absolute_url: 画像URLを変換するテスト用関数。
        uuid_pattern: ID判定に使う正規表現。省略時はSEOの既定値。

    Returns:
        SEOデータ取得関数へ渡す依存オブジェクト。
    """
    # 1. 新しいSEOデータ関数向けにテスト依存を組み立てる。
    # 変数の内容: deps: DB・行変換・URL変換・ID判定を注入する依存一式。
    deps = SeoDataDeps(
        cache=cache if cache is not None else _FetchCache(),
        public_db=public_db if public_db is not None else FakeDB(),
        admin_db=admin_db if admin_db is not None else FakeDB(),
        rows=rows if rows is not None else seo._rows,
        absolute_url=absolute_url if absolute_url is not None else seo._absolute_url,
        uuid_pattern=uuid_pattern if uuid_pattern is not None else seo._UUID_RE,
    )
    return deps


class TestSeoPageDataFetch:
    """公開契約のデータ取得関数を注入依存だけで直接確認する。"""

    def test_イベントをslugで取得し画像URLを変換して結果をキャッシュする(self):
        """slug検索のイベント情報・公開画像変換・キャッシュ利用を確かめる。

        Returns:
            なし。
        """
        # 1. slugと画像行を持つ公開DB、および独立した管理DBを用意する。
        # 変数の内容: public_db: 公開用 DB のテストダブル。
        public_db = _QueryRecordingDB({
            'events': [_event()],
            'event_images': [
                {'event_id': EVENT_ID, 'display_order': 2, 'url': 'https://cdn.example.com/hero.jpg'},
                {'event_id': EVENT_ID, 'display_order': 1, 'url': '/img/detail.jpg'},
                {'event_id': EVENT_ID, 'display_order': 3, 'url': 'blob:http://localhost/hidden'},
            ],
        })
        # 変数の内容: admin_db: 管理用 DB のテストダブル。
        admin_db = FakeDB()
        # 変数の内容: rows: DB 応答として扱うレコード一覧。
        rows = MagicMock(side_effect=seo._rows)
        # 変数の内容: absolute_url: サイト内リンクを絶対 URL に変換した値。
        absolute_url = MagicMock(side_effect=seo._absolute_url)
        # 変数の内容: deps: ページデータ取得に渡す依存関係の集合。
        deps = _page_data_deps(
            public_db=public_db,
            admin_db=admin_db,
            rows=rows,
            absolute_url=absolute_url,
        )

        # 2. イベントを2回取得し、返却値とキャッシュヒットを確認する。
        # 変数の内容: first: 最初の取得で返された値。
        first = fetch_event('plant-market', deps)
        # 変数の内容: calls_after_first: 最初の取得後に記録した DB 呼び出し回数。
        calls_after_first = list(public_db.calls)
        # 変数の内容: second: 2 回目の取得で返された値。
        second = fetch_event('plant-market', deps)

        assert first == second
        assert first['id'] == EVENT_ID
        assert first['image_urls'] == [
            f'{seo.SITE_ORIGIN}/img/detail.jpg',
            'https://cdn.example.com/hero.jpg',
        ]
        # 変数の内容: call: モックが記録した呼び出し。
        assert [call[0] for call in calls_after_first] == ['events', 'event_images']
        assert public_db.calls == calls_after_first
        assert admin_db.calls == []
        assert rows.call_count == 2
        assert absolute_url.call_count == 3
        assert public_db.query_details == [
            {
                'table': 'events',
                'select': 'id, slug, name, start_date, end_date, time, location, address, page_content, daily_times, is_published',
                'limit': 1,
                'order': None,
                'filters': {'slug': 'plant-market'},
            },
            {
                'table': 'event_images',
                'select': 'url',
                'limit': None,
                'order': 'display_order',
                'filters': {'event_id': EVENT_ID},
            },
        ]

    def test_イベントはslug検索後にUUIDならid検索へ進む(self):
        """slugが無いUUIDは同じ公開DBでid検索されることを確かめる。

        Returns:
            なし。
        """
        # 1. slugが異なるUUIDイベントを公開DBに用意する。
        # 変数の内容: event_id: テスト対象イベントの識別子。
        event_id = 'event-42'
        # 変数の内容: public_db: 公開用 DB のテストダブル。
        public_db = _QueryRecordingDB({
            'events': [_event(id=event_id, slug='other-event')],
            'event_images': [],
        })
        # 変数の内容: deps: ページデータ取得に渡す依存関係の集合。
        deps = _page_data_deps(
            public_db=public_db,
            uuid_pattern=re.compile(r'event-[0-9]+'),
        )

        # 2. UUIDを渡し、slug検索後にid検索が実行されることを確認する。
        # 変数の内容: event: テスト対象のイベントレコード。
        event = fetch_event(event_id, deps)

        assert event['id'] == event_id
        assert public_db.calls == [
            ('events', {'slug': event_id}),
            ('events', {'id': event_id}),
            ('event_images', {'event_id': event_id}),
        ]
        assert public_db.query_details == [
            {
                'table': 'events',
                'select': 'id, slug, name, start_date, end_date, time, location, address, page_content, daily_times, is_published',
                'limit': 1,
                'order': None,
                'filters': {'slug': event_id},
            },
            {
                'table': 'events',
                'select': 'id, slug, name, start_date, end_date, time, location, address, page_content, daily_times, is_published',
                'limit': 1,
                'order': None,
                'filters': {'id': event_id},
            },
            {
                'table': 'event_images',
                'select': 'url',
                'limit': None,
                'order': 'display_order',
                'filters': {'event_id': event_id},
            },
        ]

    def test_不正なイベントキーはslugだけを検索してNoneをキャッシュする(self):
        """UUID形式でないキーはid検索せず、見つからない結果を再利用する。

        Returns:
            なし。
        """
        # 1. イベントがない公開DBと独立したキャッシュを用意する。
        # 変数の内容: public_db: 公開用 DB のテストダブル。
        public_db = FakeDB({'events': []})
        # 変数の内容: deps: ページデータ取得に渡す依存関係の集合。
        deps = _page_data_deps(public_db=public_db)

        # 2. 不正キーを繰り返し渡し、slugのみの検索とNoneのキャッシュを確かめる。
        assert fetch_event('not-a-uuid', deps) is None
        # 変数の内容: calls_after_first: 最初の取得後に記録した DB 呼び出し回数。
        calls_after_first = list(public_db.calls)
        assert fetch_event('not-a-uuid', deps) is None

        assert calls_after_first == [('events', {'slug': 'not-a-uuid'})]
        assert public_db.calls == calls_after_first

    def test_記事は公開条件を付けて管理DBから取得し結果をキャッシュする(self):
        """記事は管理DBで公開済みに限定され、2回目はDBを読まない。

        Returns:
            なし。
        """
        # 1. 公開記事と非公開記事を管理DBへ置き、公開DBを分けて用意する。
        # 変数の内容: admin_db: 管理用 DB のテストダブル。
        admin_db = _QueryRecordingDB({'articles': [
            {**_article(), 'is_published': True},
            {**_article(id=MISSING_ID), 'is_published': False},
        ]})
        # 変数の内容: public_db: 公開用 DB のテストダブル。
        public_db = FakeDB()
        # 変数の内容: deps: ページデータ取得に渡す依存関係の集合。
        deps = _page_data_deps(public_db=public_db, admin_db=admin_db)

        # 2. 公開記事を2回取得し、公開条件・返却値・キャッシュを確認する。
        # 変数の内容: article: 記事テーブルから取得した記事レコード。
        article = fetch_article(ARTICLE_ID, deps)
        # 変数の内容: calls_after_first: 最初の取得後に記録した DB 呼び出し回数。
        calls_after_first = list(admin_db.calls)
        # 変数の内容: cached_article: キャッシュから取得した記事レコード。
        cached_article = fetch_article(ARTICLE_ID, deps)

        assert article == cached_article
        assert article['id'] == ARTICLE_ID
        assert calls_after_first == [('articles', {'id': ARTICLE_ID, 'is_published': True})]
        assert admin_db.calls == calls_after_first
        assert public_db.calls == []
        assert admin_db.query_details == [{
            'table': 'articles',
            'select': 'id, title, content, image_urls, published_at, created_at',
            'limit': 1,
            'order': None,
            'filters': {'id': ARTICLE_ID, 'is_published': True},
        }]

    @pytest.mark.parametrize('fetcher,table_name', [
        (fetch_article, 'articles'),
        (fetch_product, 'products'),
    ])
    def test_記事と商品はUUIDでないIDをDBへ送らない(self, fetcher, table_name):
        """記事と商品はUUID形式でないIDを受け付けずDBを呼ばない。

        Args:
            fetcher: 対象の記事または商品の取得関数。
            table_name: DB呼び出しが発生しないことを確かめるテーブル名。

        Returns:
            なし。
        """
        # 1. 対象データがない管理DBと公開DBを分けて依存へ注入する。
        # 変数の内容: admin_db: 管理用 DB のテストダブル。
        admin_db = FakeDB()
        # 変数の内容: public_db: 公開用 DB のテストダブル。
        public_db = FakeDB()
        # 変数の内容: deps: ページデータ取得に渡す依存関係の集合。
        deps = _page_data_deps(public_db=public_db, admin_db=admin_db)

        # 2. 不正IDがNoneになり、どちらのDBにも検索が発生しないことを確認する。
        assert fetcher('not-a-uuid', deps) is None
        # 変数の内容: call: モックが記録した呼び出し。
        assert all(call[0] != table_name for call in admin_db.calls)
        assert admin_db.calls == []
        assert public_db.calls == []

    def test_商品が存在しない結果も管理DBへ再問い合わせしない(self):
        """有効なUUIDの商品が無い場合、Noneをキャッシュして再利用する。

        Returns:
            なし。
        """
        # 1. 商品行のない管理DBと専用キャッシュを依存へ注入する。
        # 変数の内容: admin_db: 管理用 DB のテストダブル。
        admin_db = _QueryRecordingDB({'products': []})
        # 変数の内容: deps: ページデータ取得に渡す依存関係の集合。
        deps = _page_data_deps(admin_db=admin_db)

        # 2. 同じ商品IDを2回取得し、Noneと1回だけの問い合わせを確認する。
        assert fetch_product(PRODUCT_ID, deps) is None
        # 変数の内容: calls_after_first: 最初の取得後に記録した DB 呼び出し回数。
        calls_after_first = list(admin_db.calls)
        assert fetch_product(PRODUCT_ID, deps) is None

        assert calls_after_first == [('products', {'id': PRODUCT_ID, 'is_published': True})]
        assert admin_db.calls == calls_after_first
        assert admin_db.query_details == [{
            'table': 'products',
            'select': 'id, name, description, image_urls, created_at',
            'limit': 1,
            'order': None,
            'filters': {'id': PRODUCT_ID, 'is_published': True},
        }]

    def test_公開中の商品を管理DBから取得し結果をキャッシュする(self):
        """商品を管理DBの公開条件で読み、取得値をキャッシュする。

        Returns:
            なし。
        """
        # 1. 公開商品と非公開商品を管理DBへ置き、公開DBを分けて用意する。
        # 変数の内容: admin_db: 管理用 DB のテストダブル。
        admin_db = _QueryRecordingDB({'products': [
            {**_product(), 'is_published': True},
            {**_product(id=MISSING_ID), 'is_published': False},
        ]})
        # 変数の内容: public_db: 公開用 DB のテストダブル。
        public_db = FakeDB()
        # 変数の内容: deps: ページデータ取得に渡す依存関係の集合。
        deps = _page_data_deps(public_db=public_db, admin_db=admin_db)

        # 2. 公開商品を2回取得し、公開条件・返却値・キャッシュを確かめる。
        # 変数の内容: product: 商品テーブルから取得した商品レコード。
        product = fetch_product(PRODUCT_ID, deps)
        # 変数の内容: calls_after_first: 最初の取得後に記録した DB 呼び出し回数。
        calls_after_first = list(admin_db.calls)
        # 変数の内容: cached_product: キャッシュから取得した商品レコード。
        cached_product = fetch_product(PRODUCT_ID, deps)

        assert product == cached_product
        assert product['id'] == PRODUCT_ID
        assert calls_after_first == [('products', {'id': PRODUCT_ID, 'is_published': True})]
        assert admin_db.calls == calls_after_first
        assert public_db.calls == []
        assert admin_db.query_details == [{
            'table': 'products',
            'select': 'id, name, description, image_urls, created_at',
            'limit': 1,
            'order': None,
            'filters': {'id': PRODUCT_ID, 'is_published': True},
        }]


# ---------------------------------------------------------------------------
# 埋め込みの部品（dist が無くても動く）
# ---------------------------------------------------------------------------

class TestSeoHelpers:
    """inject_head・_json_for_script の単体の動き。"""

    def test_titleが無いindex_htmlではhead閉じタグの前に入れる(self):
        """titleが無いindex htmlではhead閉じタグの前に入れることを確認する。

        戻り値:
            なし。"""
        # 変数の内容: meta: ページの title・説明文・画像などの SEO 情報、out: 組み立てた出力内容。
        # 1. タイトルのないHTML headに追加するメタタグを生成する。
        meta = seo._make_meta('/gallery', 'Gallery', None, None)
        out = seo.inject_head('<html><head><meta charset="utf-8"></head><body></body></html>', meta)
        assert '<title>Gallery | ei8ht plants</title>' in out
        assert out.index('<title>') < out.index('</head>')

    def test_置き換え文字列のバックスラッシュが正規表現として解釈されない(self):
        """置き換え文字列のバックスラッシュが正規表現として解釈されないことを確認する。

        戻り値:
            なし。"""
        # 変数の内容: meta: ページの title・説明文・画像などの SEO 情報、out: 組み立てた出力内容。
        # 1. タイトルのないHTML headに追加するメタタグを生成する。
        meta = seo._make_meta('/x', 'a\\1\\g<0>', None, None)
        out = seo.inject_head('<head><title>old</title></head>', meta)
        assert '<title>a\\1\\g&lt;0&gt; | ei8ht plants</title>' in out
        assert 'old' not in out

    def test_json_for_scriptは危険な文字をすべてエスケープする(self):
        """json for scriptは危険な文字をすべてエスケープすることを確認する。

        戻り値:
            なし。"""
        # 変数の内容: s: 現在処理する行または文字列。
        # 1. script終了タグとHTML記号を含む入力をJSON-LD用に変換する。
        s = seo._json_for_script({'v': '</script><!-- & \u2028\u2029'})
        # 2. script境界タグとHTML記号がエスケープされ、JSONとして復元できることを確認する。
        assert s == '{"v":"\\u003c/script\\u003e\\u003c!-- \\u0026 \\u2028\\u2029"}'
        assert json.loads(s) == {'v': '</script><!-- & \u2028\u2029'}


# ---------------------------------------------------------------------------
# robots.txt
# ---------------------------------------------------------------------------

class TestRobotsTxt:
    """GET /robots.txt"""

    def test_robots_txtはtext_plainで管理画面などをDisallowしSitemap行を含む(self):
        """robots txtはtext plainで管理画面などをDisallowしSitemap行を含むことを確認する。

        戻り値:
            なし。"""
        # 変数の内容: resp: API から返されたレスポンス。
        # 1. GET /robots.txt を行い、robots設定を取得する。
        resp = TestClient(app).get('/robots.txt')
        # 2. HTTPステータス、HTTPレスポンスヘッダー、サイトマップURL、最終更新日 を応答から確認する。
        assert resp.status_code == 200
        assert resp.headers['content-type'].startswith('text/plain')
        # 変数の内容: lines: 本文や応答に使う行の一覧。
        lines = resp.text.splitlines()
        assert 'User-agent: *' in lines
        assert 'Allow: /' in lines
        # 変数の内容: p: robots.txt で拒否対象として検証する URL パス。
        for p in ('/admin', '/cancel', '/checkout', '/order'):
            assert f'Disallow: {p}' in lines
        assert 'Sitemap: https://ei8htplants.com/sitemap.xml' in lines

    def test_robots_txtはapiをDisallowしない(self):
        """robots txtはapiをDisallowしないことを確認する。

        戻り値:
            なし。"""
        # 変数の内容: disallows: robots.txt から抽出した除外パス一覧、text: 生成または解析する本文。
        # 1. GET /robots.txt を行い、robots設定を取得する。
        text = TestClient(app).get('/robots.txt').text
        # 2. Disallow一覧に /api がなく、定義済みの拒否パスだけが含まれることを確認する。
        assert 'Disallow: /api' not in text
        # 変数の内容: l: 走査中の本文行。
        disallows = [l for l in text.splitlines() if l.startswith('Disallow:')]
        # 変数の内容: path: 検証対象の URL パス。
        assert disallows == [f'Disallow: {path}' for path in seo.ROBOTS_DISALLOW]

    def test_robots_txtは公式のカート系を除外し旧ブランド店のカートは除外しない(self):
        """robots txt の Disallow を文字列で直接確かめる（ROBOTS_DISALLOW 自体との比較では、中身が変わっても通ってしまうため）。

        戻り値:
            なし。"""
        # 1. GET /robots.txt を行い、Disallow の行を取り出す。
        text = TestClient(app).get('/robots.txt').text
        disallows = [l for l in text.splitlines() if l.startswith('Disallow:')]
        # 2. 公式のカート・購入手続き・注文は除外に残る。
        for path in ('/official/cart', '/official/checkout', '/official/order'):
            assert f'Disallow: {path}' in disallows
        # 3. 旧ブランド店のカートは転送を読ませるため除外しない（独立した行としても、接頭辞としても無い）。
        for path in ('/ei8htplants/shop/cart', '/habitatoides/shop/cart', '/hue/shop/cart'):
            assert f'Disallow: {path}' not in disallows
            assert path not in text
        # 4. HTML の noindex の対象には旧カートが残る。
        for path in ('/ei8htplants/shop/cart', '/habitatoides/shop/cart', '/hue/shop/cart'):
            assert any(path.startswith(prefix) for prefix in seo.NOINDEX_PREFIXES)

    def test_robots_txtはindex_htmlではない(self):
        """robots txtはindex htmlではないことを確認する。

        戻り値:
            なし。"""
        # 変数の内容: text: 生成または解析する本文。
        # 1. GET /robots.txt を行い、robots設定を取得する。
        text = TestClient(app).get('/robots.txt').text
        assert '<html' not in text.lower()

    @pytest.mark.parametrize('host,origin', [
        ('habitatoides.com', 'https://habitatoides.com'),
        ('www.habitatoides.com', 'https://habitatoides.com'),
        ('huebyei8htplants.com', 'https://huebyei8htplants.com'),
        ('www.huebyei8htplants.com', 'https://huebyei8htplants.com'),
    ])
    def test_ブランドドメインのrobotsは同じブランドのsitemapを案内する(self, host, origin):
        """ブランドドメインのrobotsは同じブランドのsitemapを案内することを確認する。

        引数:
            host: 接続元として設定するホスト名。
            origin: リクエスト元または生成 URL の origin。

        戻り値:
            なし。"""
        # 変数の内容: resp: API から返されたレスポンス。
        # 1. robots.txt を要求し、テストケースのホスト名を Host ヘッダーに設定する。
        resp = TestClient(app).get('/robots.txt', headers={'host': host})
        # 2. HTTPステータス、サイトマップURL、最終更新日、HTML本文 を応答から確認する。
        assert resp.status_code == 200
        assert f'Sitemap: {origin}/sitemap.xml' in resp.text.splitlines()


class TestRobotsTxtPureFunctions:
    """robots.txt のホスト解決と本文生成を行う純関数。"""

    @pytest.mark.parametrize('hostname,origin', [
        ('habitatoides.com', 'https://habitatoides.com'),
        ('www.habitatoides.com', 'https://habitatoides.com'),
        ('huebyei8htplants.com', 'https://huebyei8htplants.com'),
        ('www.huebyei8htplants.com', 'https://huebyei8htplants.com'),
        ('WWW.HABITATOIDES.COM:443', 'https://habitatoides.com'),
    ])
    def test_許可されたブランドホストはwwwの有無にかかわらず正規sitemapを案内する(self, hostname, origin):
        """許可されたブランドのホスト名から対応する正規 Sitemap URL を選ぶことを確認する。

        引数:
            hostname: robots.txt の Sitemap 選択に使う Host 名。
            origin: 期待するブランドの正規 origin。

        戻り値:
            なし。
        """
        # 変数の内容: text: pure function が生成する robots.txt 本文。
        # 1. 許可ホストと公開元URLをrobots.txt生成関数に渡す。
        text = seo_robots.build_robots_txt(
            hostname, seo.ROBOTS_DISALLOW, seo.BRAND_DOMAINS, seo.SITE_ORIGIN,
        )
        # 2. サイトマップURL、最終更新日 を応答から確認する。
        assert f'Sitemap: {origin}/sitemap.xml' in text.splitlines()

    @pytest.mark.parametrize('hostname', [
        'unknown.example',
        'www.habitatoides.com.attacker.example',
        'habitatoides.com:garbage',
        'habitatoides.com:443.attacker.example',
        'habitatoides.com:65536',
        '',
    ])
    def test_未知のホストは本体サイトのsitemapへfallbackする(self, hostname):
        """許可リストにないホストを Sitemap URL に使わないことを確認する。

        引数:
            hostname: 許可リストにない Host 名。

        戻り値:
            なし。
        """
        # 変数の内容: text: pure function が生成する robots.txt 本文。
        # 1. 許可ホストと公開元URLをrobots.txt生成関数に渡す。
        text = seo_robots.build_robots_txt(
            hostname, seo.ROBOTS_DISALLOW, seo.BRAND_DOMAINS, seo.SITE_ORIGIN,
        )
        # 2. サイトマップURL、最終更新日 を応答から確認する。
        assert f'Sitemap: {seo.SITE_ORIGIN}/sitemap.xml' in text.splitlines()
        assert 'Sitemap: https://habitatoides.com/sitemap.xml' not in text.splitlines()

    def test_本文はdirectiveの順序と完全なDisallow一覧を保ちapiを除外せず末尾改行を付ける(self):
        """robots.txt 本文の directive、拒否対象、API の扱い、末尾改行を確認する。

        戻り値:
            なし。
        """
        # 変数の内容: origin: Sitemap の案内先に使う正規 origin。
        origin = 'https://habitatoides.com'
        # 変数の内容: expected_lines: 生成本文に含める行を仕様順に並べた一覧。
        expected_lines = [
            'User-agent: *',
            'Allow: /',
            # 変数の内容: path: 検証対象の URL パス。
            *[f'Disallow: {path}' for path in seo.ROBOTS_DISALLOW],
            '',
            f'Sitemap: {origin}/sitemap.xml',
        ]

        # 1. 先頭から サイトマップ指示行までの設定項目 と順番を確認する。
        # 2. 末尾改行と /api を拒否対象に含めない仕様を確認する。
        # 変数の内容: text: 読み込んだマイグレーション SQL 本文。
        text = seo_robots.build_robots_txt(
            'www.habitatoides.com', seo.ROBOTS_DISALLOW, seo.BRAND_DOMAINS, seo.SITE_ORIGIN,
        )
        assert text == '\n'.join(expected_lines) + '\n'
        # 変数の内容: line: マイグレーションまたは応答の一行。
        assert [line for line in text.splitlines() if line.startswith('Disallow:')] == [
            # 変数の内容: path: 検証対象の URL パス。
            f'Disallow: {path}' for path in seo.ROBOTS_DISALLOW
        ]
        assert 'Disallow: /api' not in text.splitlines()
        assert text.splitlines()[0:2] == ['User-agent: *', 'Allow: /']


# ---------------------------------------------------------------------------
# sitemap.xml
# ---------------------------------------------------------------------------

def _locs(xml: str) -> list:
    """サイトマップ XML から loc 要素の値を抽出する。

    引数:
        xml: 解析対象の sitemap XML。

    戻り値:
        サイトマップ XML に含まれる loc URL の一覧を返す。"""
    # 1. サイトマップ XML から loc 要素の値を抽出する。
    return re.findall(r'<loc>(.*?)</loc>', xml)


class TestSitemapXml:
    """GET /sitemap.xml"""

    def test_sitemapは固定ページとイベントと公開記事と公開商品を含む(self, db):
        """sitemapは固定ページとイベントと公開記事と公開商品を含むことを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。

        戻り値:
            なし。"""
        # 変数の内容: resp: API から返されたレスポンス。
        # 1. GET /sitemap.xml を行い、XMLを取得する。
        resp = TestClient(app).get('/sitemap.xml')
        # 2. HTTPステータス、HTTPレスポンスヘッダー、サイトマップURL、最終更新日 を応答から確認する。
        assert resp.status_code == 200
        assert resp.headers['content-type'].startswith('application/xml')
        # 変数の内容: xml: 生成した sitemap XML。
        xml = resp.text
        assert xml.startswith('<?xml version="1.0" encoding="UTF-8"?>')
        assert '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' in xml
        # 変数の内容: locs: サイトマップから抽出した URL 一覧。
        locs = _locs(xml)
        # 変数の内容: p: sitemap に含める固定ページの URL パス。
        for p in seo.SITEMAP_STATIC_PATHS:
            assert f'https://ei8htplants.com{p}' in locs
        # ブランド専用ドメインへ転送する旧URLは載せず、現在のブランド階層を掲載する。
        assert all(f'https://ei8htplants.com{p}' not in locs for p in ('/habitatoides', '/habitatoides/workshop', '/hue'))
        assert all(f'https://ei8htplants.com{p}' in locs for p in ('/', '/ei8htplants', '/ei8htplants/about', '/ei8htplants/plants', '/official/brands'))
        # 旧 URL（/about・/plants・/official）は転送元なので載せない
        assert all(f'https://ei8htplants.com{p}' not in locs for p in ('/about', '/plants', '/official'))
        # 公開ページ以外・予約は入らない
        for p in ('/admin', '/cancel', '/checkout', '/reserve', '/order/complete'):
            assert f'https://ei8htplants.com{p}' not in locs
        assert 'https://ei8htplants.com/official/events/plant-market' in locs
        assert f'https://ei8htplants.com/official/journal/{ARTICLE_ID}' in locs
        assert f'https://ei8htplants.com/official/shop/{PRODUCT_ID}' in locs
        # 非公開は入らない
        assert 'https://ei8htplants.com/official/journal/44444444-4444-4444-4444-444444444444' not in locs
        assert 'https://ei8htplants.com/official/shop/55555555-5555-5555-5555-555555555555' not in locs

    def test_記事と商品にはlastmodの日付が付く(self, db):
        """記事と商品には最終更新日の日付が付くことを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。

        戻り値:
            なし。"""
        # 変数の内容: xml: 生成した sitemap XML。
        # 1. GET /sitemap.xml を行い、XMLを取得する。
        xml = TestClient(app).get('/sitemap.xml').text
        # 2. サイトマップURL、最終更新日 を応答から確認する。
        assert f'<loc>https://ei8htplants.com/official/journal/{ARTICLE_ID}</loc><lastmod>2026-01-02</lastmod>' in xml
        assert f'<loc>https://ei8htplants.com/official/shop/{PRODUCT_ID}</loc><lastmod>2026-02-01</lastmod>' in xml

    def test_slugの無いイベントはidのURLになる(self):
        """slugの無いイベントはidのURLになることを確認する。

        戻り値:
            なし。"""
        # 変数の内容: fake: テスト用の代替オブジェクト。
        fake = _default_db(events=[_event(slug=None)])
        with patch.object(seo, 'supabase', fake), patch.object(seo, 'admin_supabase', fake):
            # 変数の内容: locs: サイトマップから抽出した URL 一覧。
            # 1. GET /sitemap.xml を行い、XMLを取得する。
            locs = _locs(TestClient(app).get('/sitemap.xml').text)
        # 2. サイトマップURL、最終更新日 を応答から確認する。
        assert f'https://ei8htplants.com/official/events/{EVENT_ID}' in locs

    def test_URLに入る記号はXMLエスケープされる(self):
        """URLに入る記号はXMLエスケープされることを確認する。

        戻り値:
            なし。"""
        # 変数の内容: fake: テスト用の代替オブジェクト。
        fake = _default_db(events=[_event(slug='a&b')])
        with patch.object(seo, 'supabase', fake), patch.object(seo, 'admin_supabase', fake):
            # 変数の内容: xml: 生成した sitemap XML。
            # 1. GET /sitemap.xml を行い、XMLを取得する。
            xml = TestClient(app).get('/sitemap.xml').text
        # 2. サイトマップURL、最終更新日 を応答から確認する。
        assert '<loc>https://ei8htplants.com/official/events/a%26b</loc>' in xml or \
            '<loc>https://ei8htplants.com/official/events/a&amp;b</loc>' in xml
        assert 'a&b' not in xml

    def test_sitemapは60秒キャッシュされ2回目はDBを読まない(self, db):
        """sitemapは60秒キャッシュされ2回目はDBを読まないことを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。

        戻り値:
            なし。"""
        # 変数の内容: client: API 応答を取得する TestClient、n: Supabase モックの呼び出し回数。
        client = TestClient(app)
        # 1. GET /sitemap.xml を行い、XMLを取得する。
        client.get('/sitemap.xml')
        n = len(db.calls)
        client.get('/sitemap.xml')
        # 2. DBの検索条件、呼び出し回数、キャッシュ有効期限とDB再読込 を応答から確認する。
        assert len(db.calls) == n

    def test_一部の読み取りに失敗しても読めた分を返しキャッシュしない(self):
        """一部の読み取りに失敗しても読めた分を返しキャッシュしないことを確認する。

        戻り値:
            なし。"""
        # 変数の内容: fake: テスト用の代替オブジェクト。
        fake = _default_db()
        # 変数の内容: fake.errors: テスト用の例外一覧。
        fake.errors = {'articles'}
        with patch.object(seo, 'supabase', fake), patch.object(seo, 'admin_supabase', fake):
            # 変数の内容: client: テスト対象の API クライアント、locs: サイトマップから抽出した URL 一覧、resp: API から返されたレスポンス。
            client = TestClient(app)
            # 1. GET /sitemap.xml を行い、XMLを取得する。
            resp = client.get('/sitemap.xml')
            # 2. HTTPステータス、サイトマップURL、最終更新日 を応答から確認する。
            assert resp.status_code == 200
            locs = _locs(resp.text)
            assert 'https://ei8htplants.com/official/events/plant-market' in locs
            assert f'https://ei8htplants.com/official/shop/{PRODUCT_ID}' in locs
            # 変数の内容: l: 走査中の本文行。
            assert not any('/official/journal/' in l for l in locs)
            # キャッシュされていないので、失敗が直ると次で記事も入る
            fake.errors = set()
            # 変数の内容: locs2: 別応答から抽出した sitemap URL 一覧。
            locs2 = _locs(client.get('/sitemap.xml').text)
            assert f'https://ei8htplants.com/official/journal/{ARTICLE_ID}' in locs2

    def test_全部の読み取りに失敗しても固定ページだけで返す(self):
        """全部の読み取りに失敗しても固定ページだけで返すことを確認する。

        戻り値:
            なし。"""
        # 変数の内容: fake: テスト用の代替オブジェクト。
        fake = FakeDB(errors={'events', 'articles', 'products'})
        with patch.object(seo, 'supabase', fake), patch.object(seo, 'admin_supabase', fake):
            # 変数の内容: resp: API から返されたレスポンス。
            # 1. GET /sitemap.xml を行い、XMLを取得する。
            resp = TestClient(app).get('/sitemap.xml')
        # 2. HTTPステータス、サイトマップURL、最終更新日、HTML本文 を応答から確認する。
        assert resp.status_code == 200
        assert len(_locs(resp.text)) == len(seo.SITEMAP_STATIC_PATHS)

    @pytest.mark.parametrize('host,origin,paths', [
        ('habitatoides.com', 'https://habitatoides.com', ('/', '/workshop', '/collaborations')),
        ('huebyei8htplants.com', 'https://huebyei8htplants.com', ('/', '/about', '/choose', '/living')),
    ])
    def test_ブランド専用サイトのsitemapは自ブランドの公開URLだけを含む(self, host, origin, paths):
        """ブランド専用サイトのsitemapは自ブランドの公開URLだけを含むことを確認する。

        引数:
            host: 接続元として設定するホスト名。
            origin: リクエスト元または生成 URL の origin。
            paths: 検証対象のファイルパス一覧。

        戻り値:
            なし。"""
        # 変数の内容: locs: サイトマップから抽出した URL 一覧、resp: API から返されたレスポンス。
        # 1. sitemap.xml を要求し、テストケースのホスト名を Host ヘッダーに設定してXMLを取得する。
        resp = TestClient(app).get('/sitemap.xml', headers={'host': host})
        # 2. HTTPステータス、サイトマップURL、最終更新日 を応答から確認する。
        assert resp.status_code == 200
        locs = _locs(resp.text)
        # 変数の内容: path: 検証対象の URL パス。
        assert locs == [f'{origin}{path}' for path in paths]
        # 変数の内容: loc: sitemap に含まれる URL。
        assert all(not loc.startswith('https://ei8htplants.com/') for loc in locs)

    @pytest.mark.parametrize('path,title', [
        ('/about', 'HUEについて | HUE by ei8ht plants'),
        ('/choose', '一鉢の選び方 | HUE by ei8ht plants'),
        ('/living', '植物のある部屋 | HUE by ei8ht plants'),
    ])
    def test_HUEの各編集ページに正規canonicalと個別メタ情報を返す(self, db, path, title):
        """HUEの各編集ページに正規canonicalと個別メタ情報を返すことを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。
            path: 検証対象のファイルパスまたは URL パス。
            title: ページまたは記事のタイトル。

        戻り値:
            なし。"""
        # 変数の内容: head: 解析対象の HTML head 部分、resp: API から返されたレスポンス。
        # 1. 対象パスを HUE by ei8ht plants のホスト名で要求する。
        resp = TestClient(app).get(path, headers={'host': 'huebyei8htplants.com'})
        # 2. HTTPステータス、ページタイトル、canonical URL、OGP URL、robots設定 を応答から確認する。
        assert resp.status_code == 200
        head = _head(resp.text)
        assert _title(head) == title
        assert _canonical(head) == f'https://huebyei8htplants.com{path}'
        assert _meta(head, 'property', 'og:url') == f'https://huebyei8htplants.com{path}'
        assert _meta(head, 'name', 'robots') is None


@needs_dist
class TestLegacyBrandRedirects:
    """既存ドメインのブランド旧URLを正規ドメインへ転送する。"""

    @pytest.mark.parametrize('path,destination', [
        ('/habitatoides', 'https://habitatoides.com/'),
        ('/habitatoides/workshop', 'https://habitatoides.com/workshop'),
        ('/collaborations', 'https://habitatoides.com/collaborations'),
        ('/hue', 'https://huebyei8htplants.com/'),
    ])
    def test_旧ブランドURLは専用ドメインへ301転送する(self, path, destination):
        """旧ブランドURLは専用ドメインへ301転送することを確認する。

        引数:
            path: 検証対象のファイルパスまたは URL パス。
            destination: ファイルの保存先。

        戻り値:
            なし。"""
        # 変数の内容: resp: API から返されたレスポンス。
        # 1. 対象パスを ei8ht plants のホスト名で要求する。
        resp = TestClient(app).get(path, headers={'host': 'ei8htplants.com'}, follow_redirects=False)
        # 2. HTTPステータス、JSON-LDの開催場所、リダイレクト先URL を応答から確認する。
        assert resp.status_code == 301
        assert resp.headers['location'] == destination

    def test_旧ブランドURLのクエリ文字列を転送先へ引き継ぐ(self):
        """旧ブランドURLのクエリ文字列を転送先へ引き継ぐことを確認する。

        戻り値:
            なし。"""
        # 変数の内容: resp: API から返されたレスポンス。
        # 1. GET /habitatoides/workshop?source=legacy&lang=en を行い、HTML応答を取得する。 www.ei8htplants.com を Host ヘッダーに設定する。
        resp = TestClient(app).get(
            '/habitatoides/workshop?source=legacy&lang=en',
            headers={'host': 'www.ei8htplants.com'}, follow_redirects=False,
        )
        # 2. HTTPステータス、JSON-LDの開催場所、リダイレクト先URL を応答から確認する。
        assert resp.status_code == 301
        assert resp.headers['location'] == 'https://habitatoides.com/workshop?source=legacy&lang=en'

    def test_独立ブランド以外の既存URLは転送しない(self):
        """独立ブランド以外の既存URLは転送しないことを確認する。

        戻り値:
            なし。"""
        # 変数の内容: resp: API から返されたレスポンス。
        # 1. GET /events を行い、イベントHTMLを取得する。 ei8htplants.com を Host ヘッダーに設定する。
        resp = TestClient(app).get('/events', headers={'host': 'ei8htplants.com'}, follow_redirects=False)
        assert resp.status_code == 200

    @pytest.mark.parametrize('host', [
        'habitatoides.com', 'www.habitatoides.com',
        'huebyei8htplants.com', 'www.huebyei8htplants.com',
    ])
    @pytest.mark.parametrize('path', ['/admin', '/admin/site-images'])
    def test_ブランドドメインから管理画面を本体ドメインへ転送する(self, host, path):
        """ブランドドメインから管理画面を本体ドメインへ転送することを確認する。

        引数:
            host: 接続元として設定するホスト名。
            path: 検証対象のファイルパスまたは URL パス。

        戻り値:
            なし。"""
        # 変数の内容: resp: API から返されたレスポンス。
        # 1. 各テストケースのパスとホスト名を使ってページを要求する。
        resp = TestClient(app).get(
            f'{path}?from=brand', headers={'host': host}, follow_redirects=False,
        )
        # 2. HTTPステータス、JSON-LDの開催場所、リダイレクト先URL、キャッシュ制御ヘッダー、キャッシュ有効期限とDB再読込 を応答から確認する。
        assert resp.status_code == 301
        assert resp.headers['location'] == f'https://ei8htplants.com{path}?from=brand'
        assert 'no-store' in resp.headers['cache-control']

    @pytest.mark.parametrize('host', ['habitatoides.com', 'www.habitatoides.com'])
    def test_HabitatドメインのhueパスはHUE専用ドメインへ301転送する(self, host):
        """HabitatドメインのhueパスはHUE専用ドメインへ301転送することを確認する。

        引数:
            host: 接続元として設定するホスト名。

        戻り値:
            なし。"""
        # 変数の内容: resp: API から返されたレスポンス。
        # 1. GET /hue?from=habitat を行い、HTML応答を取得する。 テストケースで指定されたホスト名を Host ヘッダーに設定する。
        resp = TestClient(app).get('/hue?from=habitat', headers={'host': host}, follow_redirects=False)
        # 2. HTTPステータス、JSON-LDの開催場所、リダイレクト先URL を応答から確認する。
        assert resp.status_code == 301
        assert resp.headers['location'] == 'https://huebyei8htplants.com/?from=habitat'

    @pytest.mark.parametrize('host', ['habitatoides.com', 'huebyei8htplants.com'])
    def test_ブランドドメインの旧PWA登録スクリプトは解除用に差し替わりキャッシュしない(self, host):
        """ブランドドメインの旧PWA登録スクリプトは解除用に差し替わりキャッシュしないことを確認する。

        引数:
            host: 接続元として設定するホスト名。

        戻り値:
            なし。"""
        # 変数の内容: resp: API から返されたレスポンス。
        # 1. GET /registerSW.js を行い、「ブランドドメインの旧PWA登録スクリプトは解除用に差し替わりキャッシュしない」を確かめる旧PWAスクリプトを取得する。 テストケースで指定されたホスト名を Host ヘッダーに設定する。
        resp = TestClient(app).get('/registerSW.js', headers={'host': host})
        # 2. HTTPステータス、HTTPレスポンスヘッダー、HTML本文、キャッシュ有効期限とDB再読込 を応答から確認する。
        assert resp.status_code == 200
        assert resp.headers['content-type'].startswith('application/javascript')
        assert 'serviceWorker.register(\'/sw.js\'' in resp.text
        assert 'no-store' in resp.headers.get('cache-control', '')

    @pytest.mark.parametrize('host', ['habitatoides.com', 'huebyei8htplants.com'])
    def test_ブランドドメインの旧ServiceWorkerはキャッシュ削除と自身の登録解除を行う(self, host):
        """ブランドドメインの旧ServiceWorkerはキャッシュ削除と自身の登録解除を行うことを確認する。

        引数:
            host: 接続元として設定するホスト名。

        戻り値:
            なし。"""
        # 変数の内容: resp: API から返されたレスポンス。
        # 1. GET /sw.js を行い、「ブランドドメインの旧ServiceWorkerはキャッシュ削除と自身の登録解除を行う」を確かめる旧PWAスクリプトを取得する。 テストケースで指定されたホスト名を Host ヘッダーに設定する。
        resp = TestClient(app).get('/sw.js', headers={'host': host})
        # 2. HTTPステータス、HTTPレスポンスヘッダー、HTML本文、キャッシュ有効期限とDB再読込 を応答から確認する。
        assert resp.status_code == 200
        assert resp.headers['content-type'].startswith('application/javascript')
        assert 'caches.keys()' in resp.text
        assert 'caches.delete(key)' in resp.text
        assert 'registration.unregister()' in resp.text
        assert 'client.navigate(client.url)' in resp.text
        assert 'no-store' in resp.headers.get('cache-control', '')

    @pytest.mark.parametrize('host', ['habitatoides.com', 'huebyei8htplants.com'])
    def test_ブランドトップHTMLはPWAを登録せず既存登録とキャッシュを解除する(self, db, host):
        """ブランドトップHTMLはPWAを登録せず既存登録とキャッシュを解除することを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。
            host: 接続元として設定するホスト名。

        戻り値:
            なし。"""
        # 変数の内容: resp: API から返されたレスポンス。
        # 1. GET / を行い、HTML応答を取得する。 テストケースで指定されたホスト名を Host ヘッダーに設定する。
        resp = TestClient(app).get('/', headers={'host': host})
        # 2. HTTPステータス、キャッシュ有効期限とDB再読込、HTML本文 を応答から確認する。
        assert resp.status_code == 200
        assert 'no-store' in resp.headers.get('cache-control', '')
        assert not re.search(r'<link\s+rel="manifest"', resp.text, flags=re.I)
        assert 'vite-plugin-pwa:register-sw' not in resp.text
        assert 'getRegistrations()' in resp.text
        assert 'items.map(function(item){return item.unregister()})' in resp.text
        assert 'caches.delete(key)' in resp.text

    @pytest.mark.parametrize('host,expected_title', [
        ('habitatoides.com', 'Habitat Oides'),
        ('huebyei8htplants.com', 'HUE by ei8ht plants'),
    ])
    def test_ブランド専用ドメインのappleタイトルは自ブランド名になる(self, db, host, expected_title):
        """ブランド専用ドメインではApple向けホーム画面タイトルを自ブランド名にする。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。
            host: 接続元として設定するブランド専用ホスト名。
            expected_title: apple-mobile-web-app-title に表示するブランド名。

        戻り値:
            なし。"""
        # 変数の内容: resp: ブランド専用ドメインでトップページを開いたレスポンス。
        # 1. GET / を行い、HTML応答を取得する。 テストケースで指定されたホスト名を Host ヘッダーに設定する。
        resp = TestClient(app).get('/', headers={'host': host})
        # 2. HTTPステータス、Apple用タイトル、HTML本文 を応答から確認する。
        assert resp.status_code == 200
        assert _meta(_head(resp.text), 'name', 'apple-mobile-web-app-title') == expected_title

    def test_本体ドメインのトップHTMLはPWA要素とAppleタイトルを維持し後始末scriptを加えない(self, db):
        """本体ドメインでは既存のPWA要素とAppleタイトルを保ち、ブランド用後始末を加えない。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。

        戻り値:
            なし。"""
        # 変数の内容: resp: ei8htplants.com でトップページを開いたレスポンス。
        # 1. GET / を行い、HTML応答を取得する。 ei8htplants.com を Host ヘッダーに設定する。
        resp = TestClient(app).get('/', headers={'host': 'ei8htplants.com'})
        # 2. HTTPステータス、Apple用タイトル、HTML本文、キャッシュ有効期限とDB再読込 を応答から確認する。
        assert resp.status_code == 200
        # 変数の内容: head: レスポンスHTMLから切り出したhead要素。
        head = _head(resp.text)
        assert _meta(head, 'name', 'apple-mobile-web-app-title') == 'ei8ht Admin'
        assert re.search(r'<link\s+rel="manifest"\s+href="/manifest\.webmanifest"\s*/?>', head)
        assert re.search(r'<script\s+id="vite-plugin-pwa:register-sw"\s+src="/registerSW\.js"\s*>', head)
        assert 'getRegistrations()' not in resp.text
        assert 'caches.delete(key)' not in resp.text


# ---------------------------------------------------------------------------
# ei8htplants.com の URL の入れ替え（2026-12-06）を、サーバーの入口（serve_spa）まで通して確かめる
# ---------------------------------------------------------------------------

# 公式サイトの Host（本体ドメインと www）
OFFICIAL_HOSTS = ['ei8htplants.com', 'www.ei8htplants.com']
# ブランド専用ドメインの Host（本体ドメインではないので、/official などは転送しない）
BRAND_HOSTS = ['habitatoides.com', 'www.habitatoides.com', 'huebyei8htplants.com', 'www.huebyei8htplants.com']


@needs_dist
class TestOfficialUrlSwapThroughServeSpa:
    """/（公式ホーム）・/ei8htplants（ブランドページ）の入れ替えを、補助関数ではなく HTTP の入口で確かめる。

    resolve_spa_redirect の戻り値だけを確かめるテスト（tests/spa/test_spa_redirects.py）や、既定のテスト用 Host で HTML を取るテストでは、
    serve_spa（main.py）の 301 が動かなくなっても通ってしまう。ここでは TestClient に Host を指定して入口を通す。
    """

    @pytest.mark.parametrize('host', OFFICIAL_HOSTS)
    @pytest.mark.parametrize('path,destination', [
        ('/official', 'https://ei8htplants.com/'),
        ('/about', 'https://ei8htplants.com/ei8htplants/about'),
        ('/plants', 'https://ei8htplants.com/ei8htplants/plants'),
    ])
    def test_公式サイトの旧URLは新しいURLへ301転送しキャッシュしない(self, host, path, destination):
        """/official・/about・/plants が 301 で新しい URL へ転送され、転送の応答はキャッシュされないことを確認する。

        引数:
            host: 公式サイトの Host。
            path: 旧 URL のパス。
            destination: 期待する転送先。

        戻り値:
            なし。"""
        # 1. 公式サイトの Host で旧 URL を要求する（転送には従わない）。
        resp = TestClient(app).get(path, headers={'host': host}, follow_redirects=False)
        # 2. 301 と転送先、キャッシュしない指定を確認する。
        assert resp.status_code == 301
        assert resp.headers['location'] == destination
        assert 'no-store' in resp.headers['cache-control']

    @pytest.mark.parametrize('host', OFFICIAL_HOSTS)
    @pytest.mark.parametrize('path,destination', [
        ('/official?utm_source=mail&ref=a', 'https://ei8htplants.com/?utm_source=mail&ref=a'),
        ('/about?lang=en', 'https://ei8htplants.com/ei8htplants/about?lang=en'),
        ('/plants?x=1&y=2', 'https://ei8htplants.com/ei8htplants/plants?x=1&y=2'),
    ])
    def test_転送でクエリ文字列を保つ(self, host, path, destination):
        """転送先にもクエリ文字列がそのまま付くことを確認する。

        引数:
            host: 公式サイトの Host。
            path: クエリつきの旧 URL。
            destination: 期待する転送先。

        戻り値:
            なし。"""
        # 1. クエリつきの旧 URL を要求し、2. 転送先にクエリが付くことを確認する。
        resp = TestClient(app).get(path, headers={'host': host}, follow_redirects=False)
        assert resp.status_code == 301
        assert resp.headers['location'] == destination

    def test_Hostの大文字とポート番号があっても公式サイトとして転送する(self):
        """Host が大文字・ポート番号つきでも公式サイトと同じに扱われることを確認する。

        戻り値:
            なし。"""
        # 1. 大文字とポート番号つきの Host で /official を要求する。
        resp = TestClient(app).get('/official', headers={'host': 'EI8HTPLANTS.COM:443'}, follow_redirects=False)
        # 2. 公式サイトの転送になる。
        assert resp.status_code == 301
        assert resp.headers['location'] == 'https://ei8htplants.com/'

    @pytest.mark.parametrize('host', OFFICIAL_HOSTS)
    @pytest.mark.parametrize('path,title', [
        ('/', 'ei8ht plants'),
        ('/ei8htplants/about', 'Our Story | ei8ht plants'),
        ('/ei8htplants/plants', 'Plants | ei8ht plants'),
    ])
    def test_転送先を開くと200で_canonicalとog_urlが新しいURL(self, db, host, path, title):
        """転送先の新しい URL がそのまま 200 で開き、canonical・og:url がその URL を指すことを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。
            host: 公式サイトの Host。
            path: 転送先のパス。
            title: 期待するタイトル。

        戻り値:
            なし。"""
        # 1. 新しい URL を要求する（www でも canonical は本体ドメイン）。
        resp = TestClient(app).get(path, headers={'host': host}, follow_redirects=False)
        # 2. 転送されず 200 で、canonical・og:url が新しい URL になる。
        assert resp.status_code == 200
        assert 'location' not in resp.headers
        head = _head(resp.text)
        assert _title(head) == title
        assert _canonical(head) == f'https://ei8htplants.com{path}'
        assert _meta(head, 'property', 'og:url') == f'https://ei8htplants.com{path}'

    @pytest.mark.parametrize('host', OFFICIAL_HOSTS)
    @pytest.mark.parametrize('path', [
        '/official/events',
        '/official/cancel?id=abc123',
        '/official/reserve?event_id=ev-1',
        '/official/brands',
        '/ei8htplants',
    ])
    def test_公式サイト配下とブランドページは転送しない(self, db, host, path):
        """/official/…（予約メールのキャンセルのリンクを含む）と /ei8htplants は転送せず、200 で開くことを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。
            host: 公式サイトの Host。
            path: 転送しないパス（クエリつきを含む）。

        戻り値:
            なし。"""
        # 1. 対象のパスを要求する（転送には従わない）。
        resp = TestClient(app).get(path, headers={'host': host}, follow_redirects=False)
        # 2. 転送の応答ではなく、HTML が返る。
        assert resp.status_code == 200
        assert 'location' not in resp.headers

    def test_キャンセルのリンクは転送されず_canonicalも_official_cancelのまま(self, db):
        """予約メールのキャンセルのリンク（/official/cancel?id=…）が、転送されず・canonical が /official/cancel のままであることを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。

        戻り値:
            なし。"""
        # 1. メールのリンクと同じ形（クエリに id）で要求する。
        resp = TestClient(app).get('/official/cancel?id=abc123', headers={'host': 'ei8htplants.com'}, follow_redirects=False)
        # 2. 200 で、canonical はクエリなしの /official/cancel。
        assert resp.status_code == 200
        assert _canonical(_head(resp.text)) == 'https://ei8htplants.com/official/cancel'

    @pytest.mark.parametrize('host', BRAND_HOSTS)
    @pytest.mark.parametrize('path', ['/official', '/about', '/plants'])
    def test_ブランドのドメインでは_official_about_plantsを公式サイトへ転送しない(self, db, host, path):
        """habitatoides.com・huebyei8htplants.com（www を含む）では、公式サイトの旧 URL の転送が動かないことを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。
            host: ブランド専用ドメインの Host。
            path: 公式サイトでは転送対象のパス。

        戻り値:
            なし。"""
        # 1. ブランド専用ドメインで要求する（転送には従わない）。
        resp = TestClient(app).get(path, headers={'host': host}, follow_redirects=False)
        # 2. ei8htplants.com への転送（301）にはならない。
        assert resp.status_code != 301
        assert 'ei8htplants.com' not in resp.headers.get('location', '')

    @pytest.mark.parametrize('host', OFFICIAL_HOSTS)
    def test_公式ホームは_officialへ転送しない_転送のループが無い(self, db, host):
        """/ が /official へ転送されず、旧 URL からたどると 1 回の転送で / に着いて止まる（ループしない）ことを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。
            host: 公式サイトの Host。

        戻り値:
            なし。"""
        client = TestClient(app)
        # 1. / はそのまま 200 で、転送しない。
        top = client.get('/', headers={'host': host}, follow_redirects=False)
        assert top.status_code == 200
        assert 'location' not in top.headers
        # 2. /official から転送先までたどる（転送の履歴は 1 回だけ）。
        followed = client.get('/official', headers={'host': host}, follow_redirects=True)
        assert followed.status_code == 200
        assert len(followed.history) == 1
        assert followed.url.path == '/'
        # 3. /about・/plants も 1 回の転送で新しい URL に着く。
        for old, new in [('/about', '/ei8htplants/about'), ('/plants', '/ei8htplants/plants')]:
            moved = client.get(old, headers={'host': host}, follow_redirects=True)
            assert moved.status_code == 200
            assert len(moved.history) == 1
            assert moved.url.path == new


# ---------------------------------------------------------------------------
# serve_spa のパストラバーサル対策（main.py）
# ---------------------------------------------------------------------------

@needs_dist
class TestServeSpaPathTraversal:
    """dist の外を指すパスでは、外のファイルの中身を返さず SPA の index.html を返す。"""

    @pytest.mark.parametrize('raw_path', [
        '/..%2F.env',
        '/..%2F..%2F.env',
        '/..%2F..%2Fbackend%2F.env',
        '/..%2F..%2Fbackend%2Fapp%2Fmain.py',
        '/..%2Fpackage.json',
        '/%2Fetc%2Fpasswd',
        '/%2Fetc%2Fhosts',
        '/foo%2F..%2F..%2F..%2Fbackend%2Frequirements.txt',
    ])
    def test_distの外を指すパスではSPAのindex_htmlを返し外のファイルの中身を返さない(self, db, raw_path):
        # 1. パスがそのまま serve_spa に届いたことを確かめるため、render_spa_index に渡ったパスを記録する
        """distの外を指すパスではSPAのindex htmlを返し外のファイルの中身を返さないことを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。
            raw_path: クエリ文字列を含まない元の URL パス。

        戻り値:
            なし。"""
        # 変数の内容: original: 変更前の元データ、seen: 既に確認済みの項目集合。
        seen = []
        original = seo.render_spa_index

        def spy(index_path, path, query=None):
            """呼び出しを記録して元の関数を実行するスパイを作る。

            引数:
                index_path: SPA の index.html のパス。
                path: 検証対象のファイルパスまたは URL パス。
                query: 検索クエリ文字列。

            戻り値:
                指定属性の呼び出しを記録する spy を作成する。"""
            # 1. 呼び出しを記録して元の関数を実行するスパイを作る。
            seen.append(path)
            return original(index_path, path, query)

        with patch.object(seo, 'render_spa_index', side_effect=spy):
            # 変数の内容: resp: API から返されたレスポンス。
            resp = TestClient(app).get(raw_path)
        # 2. SPA の index.html（メタ情報入り）が返る
        assert resp.status_code == 200
        assert resp.headers['content-type'].startswith('text/html')
        assert '<div id="root">' in resp.text
        # パーセントエンコードが戻された形（例 '../.env'）で serve_spa に届いている
        assert seen == [unquote(raw_path[1:])]
        # 3. 外のファイルの中身が混ざっていない
        # 変数の内容: marker: 応答に含まれてはいけない文字列。
        for marker in ('root:', 'SUPABASE', 'FastAPI', 'fastapi', '"dependencies"', 'localhost'):
            assert marker not in resp.text

    @pytest.mark.parametrize('raw_path,outside', [
        ('/..%2F..%2Fbackend%2Fapp%2Fmain.py', '../../backend/app/main.py'),
        ('/foo%2F..%2F..%2F..%2Fbackend%2Frequirements.txt', '../../backend/requirements.txt'),
    ])
    def test_distの外に実在するファイルを指しても中身は返らない(self, db, raw_path, outside):
        # 1. 対策が無ければ返ってしまうファイルが実在することを先に確かめる（テストが空振りしないように）
        """distの外に実在するファイルを指しても中身は返らないことを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。
            raw_path: クエリ文字列を含まない元の URL パス。
            outside: 対象ディレクトリ外を示すパス。

        戻り値:
            なし。"""
        # 変数の内容: target: DIST外にあるファイルを指すパス。
        target = os.path.join(app_main.DIST, outside)
        assert os.path.isfile(target)
        # 変数の内容: f: 対象ファイルをバイナリ読み込みするファイルオブジェクト。
        with open(target, 'rb') as f:
            # 変数の内容: secret: ログに出てはいけない秘密テスト値。
            secret = f.read()
        # 2. 返るのは SPA の index.html で、そのファイルの中身ではない
        # 変数の内容: resp: API から返されたレスポンス。
        resp = TestClient(app).get(raw_path)
        assert resp.status_code == 200
        assert '<div id="root">' in resp.text
        assert resp.content != secret
        assert secret[:200] not in resp.content

    def test_distの中を指す相対パスなら正規の静的ファイルを返す(self, db):
        """dist/foo/../manifest.webmanifest のように dist の中で完結するパスはそのまま返す。

        Args:
            db: テスト対象が使う Supabase クライアントのモック。

        Returns:
            なし。
        """
        # 変数の内容: resp: API から返されたレスポンス。
        # 1. GET /nothing%2F..%2Fmanifest.webmanifest を行い、「dist/foo/../manifest.webmanifest のように dist の中で完結するパスはそのまま返す」に該当するdist応答を取得する。
        resp = TestClient(app).get('/nothing%2F..%2Fmanifest.webmanifest')
        # 2. HTTPステータス、HTML本文 を応答から確認する。
        assert resp.status_code == 200
        assert '<div id="root">' not in resp.text

    @pytest.mark.parametrize('path', ['/manifest.webmanifest', '/registerSW.js', '/sw.js'])
    def test_dist直下の静的ファイルはそのまま返す(self, db, path):
        """dist直下の静的ファイルはそのまま返すことを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。
            path: 検証対象のファイルパスまたは URL パス。

        戻り値:
            なし。"""
        # 変数の内容: resp: API から返されたレスポンス。
        # 1. 各テストケースで指定されたパスを要求する。
        resp = TestClient(app).get(path)
        # 2. HTTPステータス、HTML本文 を応答から確認する。
        assert resp.status_code == 200
        assert '<div id="root">' not in resp.text
        # 変数の内容: f: 開いたHTMLファイルを読み書きするファイルオブジェクト。
        with open(os.path.join(app_main.DIST, path.lstrip('/')), 'rb') as f:
            assert resp.content == f.read()

    def test_distそのものを指すパスはindex_htmlのメタ情報入りを返す(self, db):
        """distそのものを指すパスはindex htmlのメタ情報入りを返すことを確認する。

        引数:
            db: テスト対象が使う Supabase クライアントのモック。

        戻り値:
            なし。"""
        # 変数の内容: resp: API から返されたレスポンス。
        # 1. GET /. を行い、「distそのものを指すパスはindex htmlのメタ情報入りを返す」に該当するdist応答を取得する。
        resp = TestClient(app).get('/.')
        # 2. HTTPステータス、HTML本文 を応答から確認する。
        assert resp.status_code == 200
        assert '<div id="root">' in resp.text
