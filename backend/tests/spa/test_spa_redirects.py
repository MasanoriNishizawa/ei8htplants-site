"""SPA の旧ブランド URL と管理画面転送先を解決する純関数のテスト。"""

import os
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from app import main as app_main
from app.routes import seo
from app.spa.redirects import SHOP_REDIRECT_STATUS, resolve_shop_redirect, resolve_spa_redirect


# BRAND_DOMAINS: 各ブランドの旧URL転送で期待する正式名と転送先URLの対応。
BRAND_DOMAINS = {
    'habitatoides.com': ('Habitat Oides', 'https://habitatoides.com'),
    'www.habitatoides.com': ('Habitat Oides', 'https://habitatoides.com'),
    'huebyei8htplants.com': ('HUE by ei8ht plants', 'https://huebyei8htplants.com'),
    'www.huebyei8htplants.com': ('HUE by ei8ht plants', 'https://huebyei8htplants.com'),
}
# SITE_ORIGIN: 公式サイトの標準オリジン。ブランド外の転送先検証に使う。
SITE_ORIGIN = 'https://ei8htplants.com'


class TestResolveSpaRedirect:
    """ブランド管理画面と移転済み URL の転送先解決を確認する。"""

    @pytest.mark.parametrize(
        'host',
        [
            'habitatoides.com',
            'www.habitatoides.com',
            'huebyei8htplants.com',
            'www.huebyei8htplants.com',
        ],
    )
    def test_ブランドhostの管理画面はqueryを保持して公式サイトへ転送する(self, host):
        """ブランド host と www host の admin を公式サイトへ転送し、query を保持する。

        Args:
            self: テストクラスのインスタンス。
            host: 本番許可リストにあるブランド host。

        Returns:
            なし。
        """
        # 1. ブランド host の管理画面トップを query 付きで解決する。
        # 変数の内容: destination: リダイレクト先として解決された URL。
        destination = resolve_spa_redirect(
            host, 'admin', 'next=%2Fadmin%2Fevents', SITE_ORIGIN, BRAND_DOMAINS
        )

        # 2. www を含む全ブランド host が同じ公式サイトのパスへ転送され、query も保たれることを確認する。
        assert destination == 'https://ei8htplants.com/admin?next=%2Fadmin%2Fevents'

    @pytest.mark.parametrize(
        'host',
        [
            'habitatoides.com',
            'www.habitatoides.com',
            'huebyei8htplants.com',
            'www.huebyei8htplants.com',
        ],
    )
    def test_ブランドhostのadmin配下もqueryを保持して転送する(self, host):
        """ブランド host と www host の admin 配下も公式サイトへ転送する。

        Args:
            self: テストクラスのインスタンス。
            host: 本番許可リストにあるブランド host。

        Returns:
            なし。
        """
        # 1. ブランド host の admin 配下を query 付きで解決する。
        # 変数の内容: destination: リダイレクト先として解決された URL。
        destination = resolve_spa_redirect(
            host, 'admin/events/42', 'tab=photos', SITE_ORIGIN, BRAND_DOMAINS
        )

        # 2. 配下のパスと query を維持した公式サイト URL を確認する。
        assert destination == 'https://ei8htplants.com/admin/events/42?tab=photos'

    def test_ブランドhost以外やhostの大文字表記はadminでも転送しない(self):
        """通常 host と未正規化の大文字 host はブランド admin 転送対象外にする。

        Args:
            self: テストクラスのインスタンス。

        Returns:
            なし。
        """
        # 1. 通常 host と大文字 host を同じブランド辞書でそれぞれ解決する。
        # 変数の内容: regular_host: 通常の公開サイトのホスト名。
        regular_host = resolve_spa_redirect(
            'ei8htplants.com', 'admin', '', SITE_ORIGIN, BRAND_DOMAINS
        )
        # 変数の内容: uppercase_host: 大文字を含むテスト用ホスト名。
        uppercase_host = resolve_spa_redirect(
            'HABITATOIDES.COM', 'admin', '', SITE_ORIGIN, BRAND_DOMAINS
        )

        # 2. host の正規化は呼び出し側の責務なので、どちらも転送しないことを確認する。
        assert regular_host is None
        assert uppercase_host is None

    @pytest.mark.parametrize(
        ('host', 'path', 'expected'),
        [
            ('ei8htplants.com', 'habitatoides', 'https://habitatoides.com/'),
            ('ei8htplants.com', 'habitatoides/workshop', 'https://habitatoides.com/workshop'),
            ('ei8htplants.com', 'hue', 'https://huebyei8htplants.com/'),
            ('ei8htplants.com', 'collaborations', 'https://habitatoides.com/collaborations'),
            ('www.ei8htplants.com', 'habitatoides', 'https://habitatoides.com/'),
            ('www.ei8htplants.com', 'habitatoides/workshop', 'https://habitatoides.com/workshop'),
            ('www.ei8htplants.com', 'hue', 'https://huebyei8htplants.com/'),
            ('www.ei8htplants.com', 'collaborations', 'https://habitatoides.com/collaborations'),
            ('habitatoides.com', 'hue', 'https://huebyei8htplants.com/'),
            ('www.habitatoides.com', 'hue', 'https://huebyei8htplants.com/'),
            ('huebyei8htplants.com', 'habitatoides', 'https://habitatoides.com/'),
            ('www.huebyei8htplants.com', 'habitatoides', 'https://habitatoides.com/'),
        ],
    )
    def test_旧ブランドURLは現行対応表に従いqueryを保持して転送する(
        self, host, path, expected
    ):
        """現行の旧 URL 対応表にある全経路で転送先と query 保持を確認する。

        Args:
            self: テストクラスのインスタンス。
            host: 旧 URL を受け付ける host。
            path: 対応表に登録された旧 URL のパス。
            expected: 対応表が定める転送先 URL。

        Returns:
            なし。
        """
        # 1. 現行の移転先と query を指定して旧 URL の転送先を解決する。
        # 変数の内容: destination: リダイレクト先として解決された URL。
        destination = resolve_spa_redirect(
            host, path, 'source=legacy&page=2', SITE_ORIGIN, BRAND_DOMAINS
        )

        # 2. 対応表の転送先に query がそのまま付加されることを確認する。
        assert destination == f'{expected}?source=legacy&page=2'

    def test_対応表にないhostやpathは転送先なしを返す(self):
        """旧 URL 対応表にもブランド admin にも該当しない場合は転送しない。

        Args:
            self: テストクラスのインスタンス。

        Returns:
            なし。
        """
        # 1. 未登録 host と登録 host の未登録 path をそれぞれ解決する。
        # 変数の内容: unknown_host: 登録されていないテスト用ホスト名。
        unknown_host = resolve_spa_redirect(
            'unknown.example.com', 'habitatoides', '', SITE_ORIGIN, BRAND_DOMAINS
        )
        # 変数の内容: unknown_path: 転送先が存在しないテスト用パス。
        unknown_path = resolve_spa_redirect(
            'ei8htplants.com', 'habitatoides/about', '', SITE_ORIGIN, BRAND_DOMAINS
        )

        # 2. いずれも対象外として None が返ることを確認する。
        assert unknown_host is None
        assert unknown_path is None


class TestOfficialHostRedirect:
    """ei8htplants.com の /official・/about・/plants の転送を確認する。"""

    @pytest.mark.parametrize('host', ['ei8htplants.com', 'www.ei8htplants.com'])
    @pytest.mark.parametrize('path,expected', [
        ('official', 'https://ei8htplants.com/'),
        ('about', 'https://ei8htplants.com/ei8htplants/about'),
        ('plants', 'https://ei8htplants.com/ei8htplants/plants'),
    ])
    def test_公式サイトの旧URLを新しいURLへ転送する(self, host, path, expected):
        """公式サイトの host で旧 URL が新 URL になる。

        Args:
            host: 公式サイトの host。
            path: 旧 URL のパス。
            expected: 期待する転送先。

        Returns:
            なし。
        """
        # 1. query なしでの転送先を確認する。
        assert resolve_spa_redirect(host, path, '', SITE_ORIGIN, BRAND_DOMAINS) == expected

    def test_queryを保つ(self):
        """転送でクエリ文字列を保つ。

        Returns:
            なし。
        """
        # 1. /official?utm=x は /?utm=x へ転送される。
        assert resolve_spa_redirect(
            'ei8htplants.com', 'official', 'utm=x', SITE_ORIGIN, BRAND_DOMAINS
        ) == 'https://ei8htplants.com/?utm=x'

    @pytest.mark.parametrize('host', [
        'habitatoides.com', 'www.habitatoides.com', 'huebyei8htplants.com', 'www.huebyei8htplants.com',
    ])
    @pytest.mark.parametrize('path', ['official', 'about', 'plants'])
    def test_ブランドのドメインは転送しない(self, host, path):
        """ブランド専用ドメインの /about などは転送しない。

        Args:
            host: ブランド専用ドメイン。
            path: 公式サイトでは転送対象のパス。

        Returns:
            なし。
        """
        # 1. ブランドのドメインでは対象外として None が返る。
        assert resolve_spa_redirect(host, path, '', SITE_ORIGIN, BRAND_DOMAINS) is None

    @pytest.mark.parametrize('path', ['official/events', 'ei8htplants', 'ei8htplants/about', 'about/team', ''])
    def test_新しいURLや配下は転送しない(self, path):
        """新しい URL・/official 配下・類似パスは転送しない。

        Args:
            path: 転送対象外のパス。

        Returns:
            なし。
        """
        # 1. 公式サイトの host でも None が返る。
        assert resolve_spa_redirect('ei8htplants.com', path, '', SITE_ORIGIN, BRAND_DOMAINS) is None


# UUID: 商品 ID として正しい形の例。
PRODUCT_UUID = '123e4567-e89b-42d3-a456-426614174000'


class TestResolveShopRedirect:
    """旧ブランド別ショップの URL から公式ショップへの転送先を解決する純関数を確認する。"""

    @pytest.mark.parametrize('host', ['ei8htplants.com', 'www.ei8htplants.com'])
    @pytest.mark.parametrize('path,brand', [
        ('ei8htplants/shop', 'ei8htplants'),
        ('habitatoides/shop', 'habitat-oides'),
        ('hue/shop', 'hue'),
    ])
    def test_公式hostの一覧は転送先をwwwなしの公式オリジンで返す(self, host, path, brand):
        """3 ブランドの一覧は brand を付けた公式ショップの一覧へ転送する（www からでも www なし）。

        Args:
            host: 公式サイトの host。
            path: 旧ショップの一覧のパス。
            brand: 期待する brand の値（habitatoides だけ habitat-oides）。

        Returns:
            なし。
        """
        # 1. 一覧を解決し、brand のつづりの違いと転送先のオリジンを確認する。
        assert resolve_shop_redirect(host, path, '', SITE_ORIGIN) == f'https://ei8htplants.com/official/shop?brand={brand}'

    def test_一覧は元のbrandを全部捨て固定のbrandを先頭に残りを元の文字列のまま付ける(self):
        """brand の符号化違いも捨て、_gl・utm_*・空の値は壊さず元の順で残す。

        Returns:
            なし。
        """
        # 1. 値の違う brand・bran%64 を含むクエリを解決する。
        destination = resolve_shop_redirect(
            'ei8htplants.com', 'hue/shop',
            'brand=ei8htplants&utm_source=ig&sort=newest&bran%64=x&fav=&_gl=1*ab%2Bc*_ga*MTI.', SITE_ORIGIN,
        )
        # 2. 固定の brand=hue が先頭で、残りは順番も文字もそのまま。
        assert destination == 'https://ei8htplants.com/official/shop?brand=hue&utm_source=ig&sort=newest&fav=&_gl=1*ab%2Bc*_ga*MTI.'

    def test_一覧の空の区切りは捨て_検索語の符号はそのまま(self):
        """「&&」と末尾の「&」を捨て、q の符号化は変えない。

        Returns:
            なし。
        """
        # 1. 空の区切りを含むクエリを解決する。
        assert resolve_shop_redirect(
            'ei8htplants.com', 'hue/shop', 'instock=1&&q=%E9%89%A2+a&', SITE_ORIGIN,
        ) == 'https://ei8htplants.com/official/shop?brand=hue&instock=1&q=%E9%89%A2+a'

    @pytest.mark.parametrize('path,query,expected', [
        ('hue/shop/cart', '', '/official/cart'),
        ('ei8htplants/shop/cart', 'a=1', '/official/cart?a=1'),
        ('habitatoides/shop/checkout', '_gl=1*x', '/official/checkout?_gl=1*x'),
        (f'hue/shop/{PRODUCT_UUID}', '', f'/official/shop/{PRODUCT_UUID}'),
        (f'habitatoides/shop/{PRODUCT_UUID}', 'utm_source=x&brand=hue', f'/official/shop/{PRODUCT_UUID}?utm_source=x&brand=hue'),
    ])
    def test_カート_購入手続き_商品はクエリをそのまま引き継ぎbrandを足さない(self, path, query, expected):
        """一覧以外の転送先はクエリを元のまま付け、brand を足さない（商品の brand も元のまま）。

        Args:
            path: 旧ショップのパス。
            query: 元のクエリ。
            expected: 期待する転送先のパス部分。

        Returns:
            なし。
        """
        # 1. 解決して、公式オリジンと固定のパスだけで作られていることを確認する。
        assert resolve_shop_redirect('ei8htplants.com', path, query, SITE_ORIGIN) == f'https://ei8htplants.com{expected}'

    @pytest.mark.parametrize('host,path,query,expected', [
        ('habitatoides.com', 'shop', '', '/official/shop?brand=habitat-oides'),
        ('www.huebyei8htplants.com', 'shop', 'brand=x&sort=newest', '/official/shop?brand=hue&sort=newest'),
        ('habitatoides.com', 'shop/cart', '', '/official/cart'),
        ('www.huebyei8htplants.com', 'shop/checkout', 'a=1', '/official/checkout?a=1'),
        ('www.huebyei8htplants.com', f'shop/{PRODUCT_UUID}', 'a=1', f'/official/shop/{PRODUCT_UUID}?a=1'),
    ])
    def test_独立ドメインの_shopは公式サイトの同じ画面へ転送する(self, host, path, query, expected):
        """独立ドメインでは /shop… が対象で、brand はそのドメインのブランドになる。

        Args:
            host: 独立ドメインの host。
            path: /shop から始まるパス。
            query: 元のクエリ。
            expected: 期待する転送先のパス部分。

        Returns:
            なし。
        """
        # 1. 解決して、転送先が公式オリジン（別ドメイン）になることを確認する。
        assert resolve_shop_redirect(host, path, query, SITE_ORIGIN) == f'https://ei8htplants.com{expected}'

    @pytest.mark.parametrize('host,path', [
        ('ei8htplants.com', 'hue/shop/order/complete'),
        ('habitatoides.com', 'shop/order/complete'),
        ('ei8htplants.com', 'hue/shop/order'),
        ('ei8htplants.com', 'hue/shop/cart/x'),
        ('ei8htplants.com', 'hue/shop/not-uuid'),
        ('ei8htplants.com', f'hue/shop/{PRODUCT_UUID}\n'),
        ('habitatoides.com', 'hue/shop'),
        ('habitatoides.com', 'ei8htplants/shop'),
        ('huebyei8htplants.com', 'habitatoides/shop'),
        ('example.com', 'hue/shop'),
        ('', 'hue/shop'),
        ('ei8htplants.com', 'shop'),
        ('ei8htplants.com', 'official/shop'),
        ('ei8htplants.com', 'hue/shop-x'),
        ('ei8htplants.com', 'x/hue/shop'),
    ])
    def test_対象外は転送先なしを返す(self, host, path):
        """注文完了・UUID でない商品 ID・末尾の改行・host に合わない path・許可外の host は転送しない。

        Args:
            host: 検証する host。
            path: 検証するパス。

        Returns:
            なし。
        """
        # 1. 対象外は None。
        assert resolve_shop_redirect(host, path, '', SITE_ORIGIN) is None

    def test_転送先はsite_originと固定のパスだけで作る(self):
        """クエリに URL 風の文字列が入っていても、転送先のオリジンは引数の site_origin のまま。

        Returns:
            なし。
        """
        # 1. 外部 URL を含むクエリを解決する。
        destination = resolve_shop_redirect('ei8htplants.com', 'hue/shop/cart', 'next=https://evil.example/', SITE_ORIGIN)
        # 2. オリジンは固定で、クエリは値として後ろに付くだけ。
        assert destination.startswith('https://ei8htplants.com/official/cart?')

    def test_転送のステータスは302(self):
        """段階 2 では一時的な転送（302）で始める。

        Returns:
            なし。
        """
        # 1. 定数を確認する。
        assert SHOP_REDIRECT_STATUS == 302


# HAS_DIST: serve_spa は frontend/dist があるときだけ登録されるため、無い環境では HTTP の確認を飛ばす。
HAS_DIST = os.path.isfile(os.path.join(app_main.DIST, 'index.html'))


@pytest.mark.skipif(not HAS_DIST, reason='frontend/dist/index.html が無い')
class TestShopRedirectHttp:
    """serve_spa が旧ブランド別ショップの URL を 302 で公式ショップへ転送することを、本番の Host を付けて確認する。"""

    # NO_STORE: 転送応答に付く Cache-Control。
    NO_STORE = 'no-store, no-cache, must-revalidate'

    @staticmethod
    def _get(path, host='ei8htplants.com', headers=None):
        """転送を追わずに GET する。

        Args:
            path: クエリを含むリクエストパス。
            host: Host ヘッダー。
            headers: 追加のヘッダー。

        Returns:
            応答。
        """
        # 1. DB・外部に出ないよう seo の supabase を差し替えて要求する。
        with patch.object(seo, 'supabase', MagicMock()), patch.object(seo, 'admin_supabase', MagicMock()):
            return TestClient(app_main.app).get(path, headers={'host': host, **(headers or {})}, follow_redirects=False)

    @pytest.mark.parametrize('host,path,location', [
        ('ei8htplants.com', '/ei8htplants/shop', 'https://ei8htplants.com/official/shop?brand=ei8htplants'),
        ('ei8htplants.com', '/habitatoides/shop/', 'https://ei8htplants.com/official/shop?brand=habitat-oides'),
        ('www.ei8htplants.com', '/hue/shop', 'https://ei8htplants.com/official/shop?brand=hue'),
        ('ei8htplants.com', '/hue/shop?brand=hue', 'https://ei8htplants.com/official/shop?brand=hue'),
        (
            'ei8htplants.com',
            '/hue/shop?brand=ei8htplants&utm_source=ig&sort=newest&bran%64=x&fav=&_gl=1*ab%2Bc*_ga*MTI.',
            'https://ei8htplants.com/official/shop?brand=hue&utm_source=ig&sort=newest&fav=&_gl=1*ab%2Bc*_ga*MTI.',
        ),
        ('ei8htplants.com', '/hue/shop?instock=1&q=%E9%89%A2+a', 'https://ei8htplants.com/official/shop?brand=hue&instock=1&q=%E9%89%A2+a'),
        ('ei8htplants.com', '/ei8htplants/shop/cart', 'https://ei8htplants.com/official/cart'),
        ('ei8htplants.com', '/hue/shop/cart/?a=1', 'https://ei8htplants.com/official/cart?a=1'),
        ('ei8htplants.com', '/habitatoides/shop/checkout?_gl=1*x', 'https://ei8htplants.com/official/checkout?_gl=1*x'),
        ('ei8htplants.com', f'/hue/shop/{PRODUCT_UUID}', f'https://ei8htplants.com/official/shop/{PRODUCT_UUID}'),
        (
            'ei8htplants.com', f'/habitatoides/shop/{PRODUCT_UUID}/?utm_source=x&brand=hue',
            f'https://ei8htplants.com/official/shop/{PRODUCT_UUID}?utm_source=x&brand=hue',
        ),
        ('habitatoides.com', '/shop', 'https://ei8htplants.com/official/shop?brand=habitat-oides'),
        ('www.huebyei8htplants.com', '/shop/?brand=x&sort=newest', 'https://ei8htplants.com/official/shop?brand=hue&sort=newest'),
        ('habitatoides.com', '/shop/cart', 'https://ei8htplants.com/official/cart'),
        ('www.huebyei8htplants.com', '/shop/checkout?a=1', 'https://ei8htplants.com/official/checkout?a=1'),
        ('www.huebyei8htplants.com', f'/shop/{PRODUCT_UUID}?a=1', f'https://ei8htplants.com/official/shop/{PRODUCT_UUID}?a=1'),
    ])
    def test_旧ショップのURLは302で公式ショップへ転送し_キャッシュさせない(self, host, path, location):
        """ステータス 302・転送先・Cache-Control を確認する。

        Args:
            host: 本番の Host。
            path: 旧 URL。
            location: 期待する転送先。

        Returns:
            なし。
        """
        # 1. 要求する。
        resp = self._get(path, host)
        # 2. 302・転送先・キャッシュさせないヘッダーを確認する。
        assert resp.status_code == 302
        assert resp.headers['location'] == location
        assert resp.headers['cache-control'] == self.NO_STORE

    @pytest.mark.parametrize('host,path', [
        ('ei8htplants.com', '/hue/shop/order/complete'),
        ('habitatoides.com', '/shop/order/complete'),
        ('ei8htplants.com', '/hue/shop/order'),
        ('ei8htplants.com', '/hue/shop/cart/x'),
        ('ei8htplants.com', '/hue/shop/not-uuid'),
        ('ei8htplants.com', f'/hue/shop/{PRODUCT_UUID}%0A'),
        ('habitatoides.com', '/hue/shop'),
        ('habitatoides.com', '/ei8htplants/shop'),
        ('example.com', '/hue/shop'),
        ('ei8htplants.com', '/shop'),
        ('ei8htplants.com', '/official/shop'),
    ])
    def test_転送しない旧URLと対象外は200の画面を返す(self, host, path):
        """注文完了・不正な ID・独立ドメインの他ブランドの path・許可外の Host などは転送しない。

        Args:
            host: Host。
            path: パス。

        Returns:
            なし。
        """
        # 1. 要求する。
        resp = self._get(path, host)
        # 2. 転送せずに画面（HTML）を返す。
        assert resp.status_code == 200
        assert 'location' not in resp.headers

    def test_偽のX_Forwarded_Hostを付けても転送先は変わらない(self):
        """転送先は固定のオリジンで、リクエストのヘッダーから作らない。

        Returns:
            なし。
        """
        # 1. 偽の X-Forwarded-Host・Origin を付けて要求する。
        resp = self._get('/hue/shop/cart', headers={'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'http', 'origin': 'https://evil.example'})
        # 2. 転送先は固定のまま。
        assert resp.status_code == 302
        assert resp.headers['location'] == 'https://ei8htplants.com/official/cart'

    def test_偽のX_Forwarded_Hostでは許可外のHostを転送対象にできない(self):
        """Host が許可外なら、X-Forwarded-Host に公式ドメインを入れても転送しない。

        Returns:
            なし。
        """
        # 1. 許可外の Host に公式ドメインの X-Forwarded-Host を付ける。
        resp = self._get('/hue/shop', host='example.com', headers={'x-forwarded-host': 'ei8htplants.com'})
        # 2. 転送されない。
        assert resp.status_code == 200

    @pytest.mark.parametrize('host,path,location', [
        ('ei8htplants.com', '/hue', 'https://huebyei8htplants.com/'),
        ('ei8htplants.com', '/habitatoides/workshop', 'https://habitatoides.com/workshop'),
        ('ei8htplants.com', '/about', 'https://ei8htplants.com/ei8htplants/about'),
        ('habitatoides.com', '/admin', 'https://ei8htplants.com/admin'),
        ('www.huebyei8htplants.com', '/admin/events', 'https://ei8htplants.com/admin/events'),
    ])
    def test_既存の301転送は変わらない(self, host, path, location):
        """旧ブランド URL・公式の旧 URL・独立ドメインの管理画面は今までどおり 301。

        Args:
            host: Host。
            path: パス。
            location: 期待する転送先。

        Returns:
            なし。
        """
        # 1. 要求する。
        resp = self._get(path, host)
        # 2. 301 のまま。
        assert resp.status_code == 301
        assert resp.headers['location'] == location
