"""広報部エージェントのテストで使う、Supabase と Gemini の代わり（本番・外部には接続しない）。

FakeDB は、表ごとに決めた行をそのまま返す（絞り込みはしない）。DB が非公開の行を返してきても、
アプリ側の判定で除かれることを確かめるため、わざと絞り込まない。
呼ばれた表・操作・DB 関数（rpc）はすべて記録するので、「書き込みをしていない」ことも確かめられる。
"""
import json
from contextlib import contextmanager
from types import SimpleNamespace
from typing import Any, Callable, Iterator, Optional
from unittest.mock import patch

# 書き込みの操作の名前（これが記録に無ければ、表への書き込みはしていない）
WRITE_OPS = {'insert', 'update', 'upsert', 'delete'}


class FakeQuery:
    """supabase の問い合わせの代わり。どのメソッドを呼んでも自分を返し、execute で行を返す。"""

    def __init__(self, db: 'FakeDB', table: str) -> None:
        """問い合わせを作る。

        Args:
            db: 元の FakeDB
            table: 表の名前

        Returns:
            なし。
        """
        # 1. 表の名前と、呼ばれた操作の記録
        self.db = db
        self.table = table
        self.ops: list[tuple[str, tuple, dict]] = []

    def __getattr__(self, name: str) -> Callable[..., 'FakeQuery']:
        """select・eq・order などの呼び出しを記録して自分を返す。

        Args:
            name: メソッド名

        Returns:
            記録して自分を返す関数
        """
        def call(*args: Any, **kwargs: Any) -> 'FakeQuery':
            """呼び出しを記録する。

            Args:
                *args・**kwargs: 引数

            Returns:
                自分
            """
            # 1. 記録する
            self.ops.append((name, args, kwargs))
            return self

        return call

    def op_names(self) -> list[str]:
        """呼ばれた操作の名前の一覧を返す。

        Returns:
            名前の一覧
        """
        # 1. 名前だけ取り出す
        return [o[0] for o in self.ops]

    def arg_of(self, name: str) -> Optional[tuple]:
        """最初に呼ばれたその操作の引数を返す。

        Args:
            name: 操作の名前

        Returns:
            引数（呼ばれていなければ None）
        """
        # 1. 探す
        for o in self.ops:
            if o[0] == name:
                return o[1]
        return None

    def execute(self) -> SimpleNamespace:
        """問い合わせを実行したことにして、決めた行を返す。

        Returns:
            data・count を持つ応答
        """
        # 1. 記録し、表ごとの応答を作る
        self.db.executed.append(self)
        # 変数の内容: handler: 表ごとの応答（関数なら問い合わせを渡して呼ぶ）。
        handler = self.db.tables.get(self.table, [])
        data = handler(self) if callable(handler) else handler
        if isinstance(data, Exception):
            raise data
        # 変数の内容: count: 件数（count='exact' の問い合わせ用）。
        count = self.db.counts.get(self.table, len(data) if isinstance(data, list) else 0)
        return SimpleNamespace(data=data, count=count)


class FakeDB:
    """supabase のクライアントの代わり。"""

    def __init__(self, tables: Optional[dict] = None, rpc: Optional[Callable[[str, dict], Any]] = None,
                 counts: Optional[dict] = None) -> None:
        """クライアントを作る。

        Args:
            tables: 表の名前 → 返す行の配列（または問い合わせを受け取って返す関数・例外）
            rpc: DB 関数の名前と引数を受け取って戻り値を返す関数
            counts: 表の名前 → count='exact' で返す件数

        Returns:
            なし。
        """
        # 1. 応答の決めごとと記録
        self.tables = tables or {}
        self.rpc_handler = rpc or (lambda name, params: None)
        self.counts = counts or {}
        self.executed: list[FakeQuery] = []
        self.rpcs: list[tuple[str, dict]] = []

    def table(self, name: str) -> FakeQuery:
        """表の問い合わせを作る。

        Args:
            name: 表の名前

        Returns:
            FakeQuery
        """
        # 1. 新しい問い合わせ
        return FakeQuery(self, name)

    def rpc(self, name: str, params: dict) -> SimpleNamespace:
        """DB 関数の呼び出しを記録し、決めた戻り値を返す。

        Args:
            name: 関数名
            params: 引数

        Returns:
            execute() で data を返すもの
        """
        # 1. 記録して、戻り値を作る（JSON にできることも確かめる）
        json.dumps(params)
        self.rpcs.append((name, params))

        def execute() -> SimpleNamespace:
            """戻り値を返す（例外なら投げる）。

            Returns:
                data を持つ応答
            """
            # 1. 決めた戻り値
            result = self.rpc_handler(name, params)
            if isinstance(result, Exception):
                raise result
            return SimpleNamespace(data=result)

        return SimpleNamespace(execute=execute)

    def writes(self) -> list[FakeQuery]:
        """書き込みをした問い合わせの一覧を返す。

        Returns:
            insert・update・upsert・delete を含む問い合わせ
        """
        # 1. 書き込みの操作を含むもの
        return [q for q in self.executed if WRITE_OPS & set(q.op_names())]

    def queries(self, table: str) -> list[FakeQuery]:
        """その表への問い合わせの一覧を返す。

        Args:
            table: 表の名前

        Returns:
            問い合わせの一覧
        """
        # 1. 表の名前で絞る
        return [q for q in self.executed if q.table == table]


@contextmanager
def use_db(db: FakeDB) -> Iterator[FakeDB]:
    """広報のモジュールが使う admin_supabase を FakeDB に差し替える。

    Args:
        db: 差し替える FakeDB

    Yields:
        同じ FakeDB

    Returns:
        なし。
    """
    # 1. materials・runner・routes の 3 か所を差し替える
    with patch('app.services.pr.materials.admin_supabase', db), \
            patch('app.services.pr.runner.admin_supabase', db), \
            patch('app.routes.pr.admin_supabase', db):
        yield db


# ---------------------------------------------------------------------------
# 材料の行（テスト用）
# ---------------------------------------------------------------------------

# 公開中のイベント（ei8ht plants と HUE が出店）
EVENT_PUBLIC = {
    'id': 'ev-1', 'slug': 'winter-market', 'name': '冬のマーケット', 'start_date': '2026-12-20', 'end_date': '2026-12-21',
    'location': '代々木公園', 'brands': ['ei8ht plants', 'HUE by ei8ht plants'], 'has_workshop': False, 'is_published': True,
}
# 非公開のイベント（is_published が false）
EVENT_PRIVATE = {**EVENT_PUBLIC, 'id': 'ev-2', 'slug': 'secret', 'name': '非公開の催し', 'is_published': False}
# 公開の値が NULL のイベント（公開扱いにしてはいけない）
EVENT_NULL = {**EVENT_PUBLIC, 'id': 'ev-3', 'slug': 'null', 'name': '公開が不明の催し', 'is_published': None}
# 終わったイベント
EVENT_PAST = {**EVENT_PUBLIC, 'id': 'ev-4', 'slug': 'past', 'name': '終わった催し', 'start_date': '2026-11-01', 'end_date': '2026-11-02'}
# 公開中で在庫のある商品（ei8ht plants）
PRODUCT_PUBLIC = {'id': 'pr-1', 'name': 'アガベ チタノタ', 'category': 'agave', 'brands': ['ei8htplants'], 'price': 8800, 'stock': 2, 'is_published': True}
# HUE の商品
PRODUCT_HUE = {'id': 'pr-2', 'name': '陶器鉢の一鉢', 'category': 'pot', 'brands': ['hue'], 'price': 5500, 'stock': 1, 'is_published': True}
# 公開の値が NULL の商品
PRODUCT_NULL = {**PRODUCT_PUBLIC, 'id': 'pr-3', 'name': '公開が不明の商品', 'is_published': None}
# 公開中の記事
ARTICLE_PUBLIC = {'id': 'ar-1', 'title': '冬の管理について', 'tags': ['冬'], 'is_published': True, 'published_at': '2026-12-01T00:00:00+00:00'}
# 取扱店（HUE は短い表記）
STOCKIST = {'id': 'st-1', 'name': 'グリーンショップ', 'area': '東京', 'brands': ['HUE', 'ei8ht plants'], 'url': 'https://example.com/shop'}


def material_tables(**extra: Any) -> dict:
    """材料の表の既定の応答を作る。

    Args:
        **extra: 上書きする表

    Returns:
        表の名前 → 行
    """
    # 1. 既定の行と上書き
    return {
        'events': [EVENT_PUBLIC],
        'products': [PRODUCT_PUBLIC, PRODUCT_HUE],
        'articles': [ARTICLE_PUBLIC],
        'stockists': [STOCKIST],
        'pr_proposals': [],
        'pr_settings': [{'monthly_call_limit': 200, 'manual_daily_limit': 5, 'enabled_brands': ['ei8htplants', 'habitat-oides', 'hue']}],
        **extra,
    }


def sns_items(brand: str = 'ei8htplants', event_ref: str = 'E1') -> list[dict]:
    """検査に通る SNS の 3 件（Instagram・X・Threads）を作る。

    Args:
        brand: ブランドのキー（HUE なら「暮らし」「陶器の鉢」を入れる）
        event_ref: 差し込みに使うイベントの記号

    Returns:
        案の配列
    """
    # 1. HUE は主題の語を入れる
    # 変数の内容: theme: 本文に足す主題の文。
    theme = '陶器の鉢に仕立てた一鉢で、暮らしに植物を添えてみませんか。' if brand == 'hue' else '株それぞれの佇まいを間近でご覧ください。'
    return [
        {
            'channel': 'instagram', 'title': '冬の出店のお知らせ',
            'body': f'{{{{event:{event_ref}:name}}}}に出店します。日程は{{{{event:{event_ref}:date}}}}、会場は{{{{event:{event_ref}:location}}}}です。{theme}',
            'blocks': [], 'hashtags': ['植物のある暮らし', '冬のマーケット', '観葉植物'],
            'rationale': '週末に出店があるため。', 'image_idea': '出店ブースの写真。', 'topic_key': 'Winter Market!', 'source_refs': [event_ref],
        },
        {
            'channel': 'x', 'title': '出店の告知',
            'body': f'{{{{event:{event_ref}:date}}}}は{{{{event:{event_ref}:name}}}}でお待ちしています。{theme}',
            'blocks': [], 'hashtags': ['植物'], 'rationale': '告知。', 'image_idea': '', 'topic_key': 'winter-market-x', 'source_refs': [],
        },
        {
            'channel': 'threads', 'title': '冬の植物',
            'body': f'冬の澄んだ空気の中で植物を眺める時間が好きです。{theme}',
            'blocks': [], 'hashtags': [], 'rationale': '季節の話題。', 'image_idea': '窓辺の写真。', 'topic_key': 'winter-mood', 'source_refs': [],
        },
    ]


def article_item(brand: str = 'ei8htplants') -> dict:
    """検査に通る記事の案（見出しと段落。本文は 600 文字以上）を作る。

    Args:
        brand: ブランドのキー

    Returns:
        案
    """
    # 1. 段落を繰り返して下限を超える長さにする
    # 変数の内容: para: 段落の文。
    para = ('冬は植物の動きがゆっくりになる季節です。株の姿をじっくり眺めて、置き場所や日当たりを見直してみる時間にしてはいかがでしょうか。'
            '暮らしの中で植物と向き合う時間は、季節の移ろいを感じさせてくれます。') * 4
    return {
        'channel': 'article', 'title': '冬の植物との過ごし方', 'body': '',
        'blocks': [
            {'type': 'heading', 'value': '冬の植物を眺める'},
            {'type': 'text', 'value': para},
            {'type': 'heading', 'value': '陶器の鉢と暮らし'},
            {'type': 'text', 'value': para},
        ],
        'hashtags': ['冬', '植物'], 'rationale': '季節の記事。', 'image_idea': '冬の窓辺。', 'topic_key': 'winter-article', 'source_refs': [],
    }


def gemini_text(items: list[dict]) -> str:
    """Gemini の応答の本文（JSON）を作る。

    Args:
        items: 案の配列

    Returns:
        JSON の文字列
    """
    # 1. {'proposals': [...]} にする
    return json.dumps({'proposals': items}, ensure_ascii=False)
