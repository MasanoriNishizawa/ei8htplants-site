"""FastAPI のルーター登録順と prefix を確認するテスト。"""

from app import router_registry
from app.routes import (
    admin,
    articles,
    chat,
    chat_logs,
    chat_qa,
    collaborations,
    contact,
    cron,
    docs,
    event_applications,
    events,
    gallery,
    image_thumb,
    media_appearances,
    members,
    orders,
    pot_artists,
    pr,
    price_calc_entries,
    products,
    reserve,
    restock,
    seo,
    shipping,
    site_assets,
    stockists,
    upload,
    venue_points,
)


# 定数の内容: API_PREFIX_ROUTER_CALLS: `/api` prefix で登録する28個の実 router object と登録順
#   （2026-12-21 に会員の members.router・管理者の会員の members.admin_router を pr の後ろに追加）。
API_PREFIX_ROUTER_CALLS = (
    (events.router, '/api'),
    (gallery.router, '/api'),
    (stockists.router, '/api'),
    (contact.router, '/api'),
    (reserve.router, '/api'),
    (collaborations.router, '/api'),
    (site_assets.router, '/api'),
    (upload.router, '/api'),
    (products.router, '/api'),
    (shipping.router, '/api'),
    (orders.router, '/api'),
    (articles.router, '/api'),
    (pot_artists.router, '/api'),
    (price_calc_entries.router, '/api'),
    (media_appearances.router, '/api'),
    (docs.router, '/api'),
    (chat.router, '/api'),
    (chat_qa.router, '/api'),
    (chat_logs.router, '/api'),
    (cron.router, '/api'),
    (restock.router, '/api'),
    (event_applications.router, '/api'),
    (admin.router, '/api'),
    (pr.router, '/api'),
    (members.router, '/api'),
    (members.admin_router, '/api'),
    # 2026-12-23 に管理者のポイントの設定の members.points_admin_router を追加（ポイント機能 段階 2-2）。
    (members.points_admin_router, '/api'),
    # 2026-12-23 に会場でのポイントの付与の venue_points.router を追加（ポイント機能 段階 2-3）。
    (venue_points.router, '/api'),
)


class RecordingRouterApp:
    """include_router の引数を記録し、登録内容をテスト可能にする仮アプリ。"""

    def __init__(self):
        """登録呼び出しの記録先を初期化する。

        Args:
            self: テスト用アプリのインスタンス。

        Returns:
            なし。
        """
        # 1. 登録呼び出しの記録先を初期化する。
        # 変数の内容: calls: 登録された router object と prefix を順番に保持する一覧。
        self.calls = []

    def include_router(self, router, prefix=None):
        """ルーターと prefix を呼び出し順のまま記録する。

        Args:
            self: テスト用アプリのインスタンス。
            router: 登録対象の実 FastAPI router object。
            prefix: 登録時に指定された URL prefix。指定がなければ None。

        Returns:
            なし。
        """
        # 1. 呼び出し順と指定 prefix を保つため、組として記録する。
        self.calls.append((router, prefix))


class TestRouterRegistry:
    """router_registry が既存の登録順と prefix を保つことを確認する。"""

    def test_apiルーターを指定順にapi_prefixで登録する(self):
        """28個の実 router object が現在の順序で `/api` 登録されることを確認する。

        Args:
            self: テストクラスのインスタンス。

        Returns:
            なし。
        """
        # 変数の内容: app: 登録された router object と prefix を記録する仮アプリ。
        app = RecordingRouterApp()

        # 1. router_registry に登録を依頼する。
        router_registry.register_routers(app)

        # 2. 先行する28個の API router の object identity と prefix を順番ごと確認する。
        assert app.calls[:len(API_PREFIX_ROUTER_CALLS)] == list(API_PREFIX_ROUTER_CALLS)

    def test_seo_routerを最後にprefixなしで登録する(self):
        """30個目の SEO router が実 object のまま prefix なしで最後に登録されることを確認する。

        Args:
            self: テストクラスのインスタンス。

        Returns:
            なし。
        """
        # 変数の内容: app: 登録された router object と prefix を記録する仮アプリ。
        app = RecordingRouterApp()

        # 1. router_registry に登録を依頼する。
        router_registry.register_routers(app)

        # 2. 登録数と、SEO router が prefix なしの最後であることを確認する。
        #    その 1 つ前は、縮小画像の image_thumb.router（prefix なし）。
        assert len(app.calls) == 30
        assert app.calls[-2] == (image_thumb.router, None)
        assert app.calls[-1] == (seo.router, None)

    def test_会員のルーター2つがprの直後にapi_prefixで登録され_URLが分かれる(self):
        """会員の router と管理者の会員の router が、実 object のまま pr の直後・SEO の直前に `/api` で登録され（その間に管理者のポイントの設定の router と会場でのポイントの付与の router がこの順で入る）、
        それぞれの prefix が `/members`・`/admin/members` であることを確認する（件数だけでは順番や取り違えを見逃すため）。

        Args:
            self: テストクラスのインスタンス。

        Returns:
            なし。
        """
        # 変数の内容: app: 登録された router object と prefix を記録する仮アプリ。
        app = RecordingRouterApp()

        # 1. router_registry に登録を依頼する。
        router_registry.register_routers(app)

        # 2. 登録された router を並びで取り出し、pr の直後に会員の 2 つ、最後に縮小画像と SEO があることを確かめる。
        # 変数の内容: routers: 登録順の router object の一覧。
        routers = [r for r, _ in app.calls]
        index = routers.index(pr.router)
        assert routers[index + 1] is members.router
        assert routers[index + 2] is members.admin_router
        assert routers[index + 3] is members.points_admin_router
        assert routers[index + 4] is venue_points.router
        assert routers[index + 5] is image_thumb.router
        assert routers[index + 6] is seo.router
        assert all(app.calls[index + n][1] == '/api' for n in (1, 2, 3, 4))
        assert venue_points.router.prefix == '/admin/venue-points'

        # 3. 会員の router と管理者の会員の router は別の object で、URL の prefix が分かれている。
        assert members.router is not members.admin_router
        assert members.router.prefix == '/members'
        assert members.admin_router.prefix == '/admin/members'
        # 4. 同じ router を二重に登録していない。
        assert len(routers) == len({id(r) for r in routers})
