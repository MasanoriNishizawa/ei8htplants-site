"""SPA の旧ブランド URL と管理画面転送先を解決する純関数のテスト。"""

import pytest

from app.spa.redirects import resolve_spa_redirect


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
