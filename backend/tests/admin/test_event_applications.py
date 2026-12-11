"""
応募一覧（event_applications）と、イベントの公開／非公開のテスト。
対象: backend/app/routes/event_applications.py、events.py（is_published）、reserve.py・cron.py・chat.py・seo の非公開除外
テスト概要:
  - 応募の一覧・作成・更新・削除、認証なしは 401
  - 出店（accept）: イベントが非公開で 1 件できる・管理情報へ出店料とブースサイズを引き継ぐ・二重押しは 409・失敗時は取り消す
  - 落選（reject）と応募中に戻す（reopen）
  - 非公開のイベントが公開 API（一覧・詳細・時間枠・予約・リマインド）に出ない。管理者には出る
Supabase は本番に接続せず、メモリ上の簡易フェイクで代替する。
"""
import logging
import uuid
from contextlib import ExitStack
from unittest.mock import patch

from fastapi.testclient import TestClient

from app.main import app
from app.routes import cron
from app.routes.seo.sitemap import build_sitemap
from app.utils.event_visibility import only_published
from tests._helpers import as_admin, not_found_error


class _Result:
    """execute() の戻り値の代わり。data だけを持つ。"""

    def __init__(self, data):
        """結果を作る。

        Args:
            data: 応答の data

        Returns:
            なし。
        """
        # 1. data を保持する。
        self.data = data


class _Query:
    """Supabase のクエリビルダーの代わり（select・insert・update・delete・upsert と、絞り込み・並べ替えに対応）。"""

    def __init__(self, db, name):
        """クエリを作る。

        Args:
            db: フェイク DB（テーブル名 → 行のリスト）
            name: テーブル名

        Returns:
            なし。
        """
        # 1. 状態を初期化する。
        self.db = db
        self.name = name
        self.op = 'select'
        self.payload = None
        self.filters = []
        self.order_key = None
        self.order_desc = False
        self.range_ = None
        self.is_single = False
        self.on_conflict = None

    def select(self, *_a, **_k):
        """select を指定する。

        Returns:
            自分自身
        """
        # 1. 操作は select のまま。
        self.op = 'select'
        return self

    def insert(self, row):
        """insert を指定する。

        Args:
            row: 追加する行

        Returns:
            自分自身
        """
        # 1. 操作と内容を記録する。
        self.op, self.payload = 'insert', row
        return self

    def update(self, row):
        """update を指定する。

        Args:
            row: 更新する列

        Returns:
            自分自身
        """
        # 1. 操作と内容を記録する。
        self.op, self.payload = 'update', row
        return self

    def delete(self):
        """delete を指定する。

        Returns:
            自分自身
        """
        # 1. 操作を記録する。
        self.op = 'delete'
        return self

    def upsert(self, row, on_conflict=None):
        """upsert を指定する。

        Args:
            row: 追加・上書きする行
            on_conflict: 重複を見る列

        Returns:
            自分自身
        """
        # 1. 操作と内容を記録する。
        self.op, self.payload, self.on_conflict = 'upsert', row, on_conflict
        return self

    def eq(self, key, value):
        """等しい行に絞る。

        Returns:
            自分自身
        """
        # 1. 条件を足す。
        self.filters.append(lambda r: r.get(key) == value)
        return self

    def neq(self, key, value):
        """等しくない行に絞る。

        Returns:
            自分自身
        """
        # 1. 条件を足す。
        self.filters.append(lambda r: r.get(key) != value)
        return self

    def lte(self, key, value):
        """以下の行に絞る。

        Returns:
            自分自身
        """
        # 1. 条件を足す。
        self.filters.append(lambda r: r.get(key) is not None and r.get(key) <= value)
        return self

    def in_(self, key, values):
        """値の一覧に含まれる行に絞る。

        Returns:
            自分自身
        """
        # 1. 条件を足す。
        self.filters.append(lambda r: r.get(key) in values)
        return self

    def is_(self, key, value):
        """null の行に絞る（value が 'null' のとき）。

        Returns:
            自分自身
        """
        # 1. 条件を足す。
        self.filters.append(lambda r: r.get(key) is None)
        return self

    def order(self, key, desc=False):
        """並べ替えを指定する。

        Returns:
            自分自身
        """
        # 1. 並べ替えを記録する。
        self.order_key, self.order_desc = key, desc
        return self

    def range(self, start, end):
        """取り出す範囲を指定する。

        Returns:
            自分自身
        """
        # 1. 範囲を記録する。
        self.range_ = (start, end)
        return self

    def limit(self, _n):
        """件数の上限（フェイクでは無視する）。

        Returns:
            自分自身
        """
        # 1. 何もしない。
        return self

    def single(self):
        """1 件だけ返す指定にする。

        Returns:
            自分自身
        """
        # 1. 単一行モードにする。
        self.is_single = True
        return self

    def execute(self):
        """記録した操作を実行する。

        Returns:
            _Result

        Raises:
            PostgrestError: single() で 0 件のとき（PGRST116）
        """
        # 1. 対象のテーブルと一致する行を求める。
        rows = self.db.tables.setdefault(self.name, [])
        hit = [r for r in rows if all(f(r) for f in self.filters)]
        if self.name in self.db.fail_on and self.op in self.db.fail_on[self.name]:
            raise RuntimeError('fake failure')
        # 2. 操作ごとに処理する。
        if self.op == 'insert':
            row = {'id': str(uuid.uuid4()), **self.payload}
            if self.name == 'event_applications':
                row.setdefault('status', 'applied')
                row.setdefault('event_id', None)
            rows.append(row)
            return _Result([dict(row)])
        if self.op == 'upsert':
            key = self.on_conflict
            for r in rows:
                if key and r.get(key) == self.payload.get(key):
                    r.update(self.payload)
                    return _Result([dict(r)])
            rows.append(dict(self.payload))
            return _Result([dict(self.payload)])
        if self.op == 'update':
            for r in hit:
                r.update(self.payload)
            return _Result([dict(r) for r in hit])
        if self.op == 'delete':
            for r in hit:
                rows.remove(r)
            return _Result([dict(r) for r in hit])
        # 3. select: 並べ替え・範囲・単一行を反映する。
        if self.order_key:
            hit = sorted(hit, key=lambda r: str(r.get(self.order_key)), reverse=self.order_desc)
        if self.range_:
            hit = hit[self.range_[0]:self.range_[1] + 1]
        if self.is_single:
            if len(hit) != 1:
                raise not_found_error()
            return _Result(dict(hit[0]))
        return _Result([dict(r) for r in hit])


class FakeDb:
    """テーブル名 → 行のリストを持つ、Supabase クライアントの代わり。"""

    def __init__(self):
        """空の DB を作る。

        Returns:
            なし。
        """
        # 1. テーブルと、失敗させる操作の指定（テーブル名 → 操作の集合）を用意する。
        self.tables = {}
        self.fail_on = {}

    def table(self, name):
        """テーブルのクエリを始める。

        Args:
            name: テーブル名

        Returns:
            _Query
        """
        # 1. クエリを作って返す。
        return _Query(self, name)


# --- テスト用データ ---

# 公開イベントと非公開イベント（2099 年の将来のイベント）
PUBLIC_EVENT = {'id': '11111111-1111-4111-8111-111111111111', 'slug': 'pub', 'name': '公開イベント', 'start_date': '2099-12-30',
                'end_date': None, 'location': '会場A', 'is_published': True, 'has_workshop': False}
PRIVATE_EVENT = {'id': '22222222-2222-4222-8222-222222222222', 'slug': 'priv', 'name': '非公開イベント', 'start_date': '2099-12-31',
                 'end_date': None, 'location': '会場B', 'is_published': False, 'has_workshop': False}

# 応募の入力例
APP_BODY = {
    'name': '春の植物祭', 'start_date': '2099-04-01', 'end_date': '2099-04-02', 'time': '10:00〜17:00',
    'location': '大阪ドーム', 'address': '大阪府大阪市', 'booth_fee': 12000, 'booth_size': '3m×3m',
    'brands': ['ei8ht plants'], 'official_url': 'https://example.com', 'apply_deadline': '2099-02-01',
    'result_date': '2099-03-01', 'notes': 'メモ',
}


def _client_db():
    """テストクライアントとフェイク DB を作り、events.py・event_applications.py の DB を差し替える ExitStack を返す。

    Returns:
        (TestClient, FakeDb, ExitStack)。ExitStack は呼び出し側が close する
    """
    # 1. フェイク DB を公開用・管理用の両方に差し替える。
    db = FakeDb()
    stack = ExitStack()
    for mod in ('app.routes.event_applications', 'app.routes.events'):
        stack.enter_context(patch(f'{mod}.admin_supabase', db))
    stack.enter_context(patch('app.routes.events.supabase', db))
    return TestClient(app), db, stack


def _create(client, body=None):
    """応募を 1 件作って行を返す。

    Args:
        client: テストクライアント
        body: 入力（省略で APP_BODY）

    Returns:
        作成された応募の行
    """
    # 1. POST して作成結果を返す。
    resp = client.post('/api/event-applications', json=body or APP_BODY)
    assert resp.status_code == 200, resp.text
    return resp.json()


class TestAuth:
    """認証なしは 401。"""

    def test_認証なしは全エンドポイントで401(self):
        """トークンが無いと一覧・作成・更新・削除・出店・落選・戻すが 401 になること。

        Returns:
            なし。
        """
        # 1. 認証を差し替えずに呼ぶ。
        client = TestClient(app)
        aid = '33333333-3333-4333-8333-333333333333'
        calls = [
            client.get('/api/event-applications'), client.post('/api/event-applications', json=APP_BODY),
            client.put(f'/api/event-applications/{aid}', json=APP_BODY), client.delete(f'/api/event-applications/{aid}'),
            client.post(f'/api/event-applications/{aid}/accept'), client.post(f'/api/event-applications/{aid}/reject'),
            client.post(f'/api/event-applications/{aid}/reopen'),
        ]
        # 2. すべて 401。
        assert [c.status_code for c in calls] == [401] * 7


class TestCrud:
    """応募の一覧・作成・更新・削除。"""

    def test_作成すると応募中で一覧に出て開始日の新しい順に並ぶ(self):
        """作成した応募が status=applied で返り、一覧は開始日の新しい順・status で絞り込めること。

        Returns:
            なし。
        """
        client, db, stack = _client_db()
        with stack, as_admin():
            # 1. 開始日の違う 2 件を作る。
            old = _create(client, {**APP_BODY, 'name': '古い', 'start_date': '2099-01-01'})
            new = _create(client, {**APP_BODY, 'name': '新しい', 'start_date': '2099-06-01', 'end_date': ''})
            assert old['status'] == 'applied' and new['end_date'] is None
            # 2. 新しい順に並ぶ。
            assert [a['name'] for a in client.get('/api/event-applications').json()] == ['新しい', '古い']
            # 3. status で絞れる。不正な値は 400。
            client.post(f"/api/event-applications/{old['id']}/reject")
            assert [a['name'] for a in client.get('/api/event-applications?status=rejected').json()] == ['古い']
            assert client.get('/api/event-applications?status=zzz').status_code == 400

    def test_更新と削除(self):
        """PUT で内容が変わり、DELETE で消え、存在しない・UUID でない ID は 404 になること。

        Returns:
            なし。
        """
        client, db, stack = _client_db()
        with stack, as_admin():
            created = _create(client)
            # 1. 更新する。
            resp = client.put(f"/api/event-applications/{created['id']}", json={**APP_BODY, 'name': '改名'})
            assert resp.status_code == 200 and resp.json()['name'] == '改名'
            # 2. 存在しない ID・UUID でない ID は 404。
            missing = '44444444-4444-4444-8444-444444444444'
            assert client.put(f'/api/event-applications/{missing}', json=APP_BODY).status_code == 404
            assert client.put('/api/event-applications/abc', json=APP_BODY).status_code == 404
            assert client.delete('/api/event-applications/abc').status_code == 404
            # 3. 削除する。
            assert client.delete(f"/api/event-applications/{created['id']}").json() == {'ok': True}
            assert client.get('/api/event-applications').json() == []

    def test_必須項目が無いと422(self):
        """name・start_date・location が無いと 422 になること。

        Returns:
            なし。
        """
        client, db, stack = _client_db()
        with stack, as_admin():
            # 1. location を欠いた入力。
            body = {k: v for k, v in APP_BODY.items() if k != 'location'}
            assert client.post('/api/event-applications', json=body).status_code == 422


class TestAccept:
    """出店（accept）。"""

    def test_出店するとイベントが非公開で1件でき管理情報を引き継ぐ(self):
        """events に is_published=false で作られ、出店料とブースサイズが管理情報に入り、応募が accepted になること。

        Returns:
            なし。
        """
        client, db, stack = _client_db()
        with stack, as_admin():
            created = _create(client)
            # 1. 出店する。
            resp = client.post(f"/api/event-applications/{created['id']}/accept")
            assert resp.status_code == 200, resp.text
            body = resp.json()
            # 2. イベントが 1 件、非公開で、応募の内容を引き継いでいる。
            assert len(db.tables['events']) == 1
            ev = db.tables['events'][0]
            assert ev['id'] == body['event_id'] and ev['is_published'] is False
            assert (ev['name'], ev['start_date'], ev['end_date'], ev['time'], ev['location'], ev['address'], ev['brands'], ev['official_url']) == (
                '春の植物祭', '2099-04-01', '2099-04-02', '10:00〜17:00', '大阪ドーム', '大阪府大阪市', ['ei8ht plants'], 'https://example.com')
            # 3. 管理情報に出店料・ブースサイズが入る。
            info = db.tables['event_admin_info'][0]
            assert info['event_id'] == ev['id'] and info['info']['booth_fee'] == 12000 and info['info']['booth_size'] == '3m×3m'
            # 4. 応募は accepted でイベントと結び付く。
            assert body['application']['status'] == 'accepted' and body['application']['event_id'] == ev['id']

    def test_二重押しは409でイベントは1件のまま(self):
        """2 回目の出店は 409 になり、events が増えないこと。

        Returns:
            なし。
        """
        client, db, stack = _client_db()
        with stack, as_admin():
            created = _create(client)
            assert client.post(f"/api/event-applications/{created['id']}/accept").status_code == 200
            # 1. 2 回目。
            assert client.post(f"/api/event-applications/{created['id']}/accept").status_code == 409
            assert len(db.tables['events']) == 1

    def test_落選の応募は出店できない(self):
        """落選の応募を出店しようとすると 409 になること。

        Returns:
            なし。
        """
        client, db, stack = _client_db()
        with stack, as_admin():
            created = _create(client)
            client.post(f"/api/event-applications/{created['id']}/reject")
            assert client.post(f"/api/event-applications/{created['id']}/accept").status_code == 409
            assert db.tables.get('events', []) == []

    def test_途中で失敗したらイベントを消して応募中に戻す(self):
        """管理情報の保存に失敗したとき、作ったイベントが消え、応募が applied に戻り、500 になること。

        Returns:
            なし。
        """
        client, db, stack = _client_db()
        with stack, as_admin():
            created = _create(client)
            db.fail_on = {'event_admin_info': {'upsert'}}
            # 1. 失敗する。
            resp = client.post(f"/api/event-applications/{created['id']}/accept")
            assert resp.status_code == 500
            # 2. イベントは残らず、応募は応募中に戻る。
            assert db.tables['events'] == []
            row = db.tables['event_applications'][0]
            assert row['status'] == 'applied' and row['event_id'] is None
            # 3. 原因が直れば、もう一度出店できる。
            db.fail_on = {}
            assert client.post(f"/api/event-applications/{created['id']}/accept").status_code == 200

    def test_存在しない応募は404(self):
        """存在しない ID・UUID でない ID の出店は 404 になること。

        Returns:
            なし。
        """
        client, db, stack = _client_db()
        with stack, as_admin():
            assert client.post('/api/event-applications/44444444-4444-4444-8444-444444444444/accept').status_code == 404
            assert client.post('/api/event-applications/abc/accept').status_code == 404


class TestRejectReopen:
    """落選（reject）と応募中に戻す（reopen）。"""

    def test_落選にして戻せる(self):
        """reject で rejected、reopen で applied に戻り、状態が合わない操作は 409 になること。

        Returns:
            なし。
        """
        client, db, stack = _client_db()
        with stack, as_admin():
            created = _create(client)
            url = f"/api/event-applications/{created['id']}"
            # 1. 応募中でないと戻せない。
            assert client.post(f'{url}/reopen').status_code == 409
            # 2. 落選にする。もう一度は 409。
            assert client.post(f'{url}/reject').json()['status'] == 'rejected'
            assert client.post(f'{url}/reject').status_code == 409
            # 3. 応募中に戻す。
            assert client.post(f'{url}/reopen').json()['status'] == 'applied'

    def test_出店確定した応募は落選にできない(self):
        """accepted の応募への reject は 409 になること。

        Returns:
            なし。
        """
        client, db, stack = _client_db()
        with stack, as_admin():
            created = _create(client)
            client.post(f"/api/event-applications/{created['id']}/accept")
            assert client.post(f"/api/event-applications/{created['id']}/reject").status_code == 409


class TestPublished:
    """非公開イベントが公開 API に出ない。"""

    def _setup(self):
        """公開・非公開のイベントを入れたフェイク DB で、クライアントを返す。

        Returns:
            (TestClient, FakeDb, ExitStack)
        """
        # 1. 2 件のイベントを入れる。
        client, db, stack = _client_db()
        db.tables['events'] = [dict(PUBLIC_EVENT), dict(PRIVATE_EVENT)]
        return client, db, stack

    def test_一覧は公開だけ_管理者は全件(self):
        """認証なしの GET /api/events は公開のみ、管理者は両方返ること。

        Returns:
            なし。
        """
        client, db, stack = self._setup()
        with stack:
            # 1. 認証なし。
            assert [e['slug'] for e in client.get('/api/events').json()] == ['pub']
            # 2. 管理者。
            with as_admin():
                assert sorted(e['slug'] for e in client.get('/api/events').json()) == ['priv', 'pub']

    def test_詳細は非公開だと404_管理者は見える(self):
        """slug でも UUID でも、非公開のイベントは認証なしだと 404 になること。

        Returns:
            なし。
        """
        client, db, stack = self._setup()
        with stack:
            assert client.get('/api/events/pub').status_code == 200
            assert client.get('/api/events/priv').status_code == 404
            assert client.get(f"/api/events/{PRIVATE_EVENT['id']}").status_code == 404
            with as_admin():
                assert client.get('/api/events/priv').status_code == 200

    def test_時間枠は非公開だと空(self):
        """非公開イベントの時間枠が認証なしだと空で、管理者には返ること。

        Returns:
            なし。
        """
        client, db, stack = self._setup()
        db.tables['ws_sessions'] = [{'id': 's1', 'event_id': PRIVATE_EVENT['id'], 'time_label': '10:00', 'max_participants': 5,
                                     'display_order': 0, 'session_date': None}]
        with stack:
            url = f"/api/events/{PRIVATE_EVENT['id']}/sessions"
            assert client.get(url).json() == []
            with as_admin():
                assert len(client.get(url).json()) == 1

    def test_非公開イベントには予約できない(self):
        """POST /api/reserve が非公開イベントでは 404 になること。

        Returns:
            なし。
        """
        client, db, stack = self._setup()
        with stack, patch('app.routes.reserve.supabase', db):
            resp = client.post('/api/reserve', json={'event_id': PRIVATE_EVENT['id'], 'name': 'テスト', 'email': 'a@example.com'})
            assert resp.status_code == 404

    def test_sitemapとリマインドとチャットは非公開を除く(self):
        """sitemap・前日リマインド・チャットの案内に非公開イベントが入らないこと。

        Returns:
            なし。
        """
        client, db, stack = self._setup()
        # 1. リマインド: 両方のイベントに明日の予約があっても、公開側だけが対象になる。
        tomorrow = '2099-12-30'
        db.tables['events'][0]['start_date'] = tomorrow
        db.tables['events'][1]['start_date'] = tomorrow
        db.tables['workshop_reservations'] = [
            {'id': 'r1', 'event_id': PUBLIC_EVENT['id'], 'email': 'a@example.com', 'status': 'confirmed', 'reminder_sent_at': None},
            {'id': 'r2', 'event_id': PRIVATE_EVENT['id'], 'email': 'b@example.com', 'status': 'confirmed', 'reminder_sent_at': None},
        ]
        with stack, patch('app.routes.cron.admin_supabase', db):
            targets = cron._find_reminder_targets(tomorrow)
            assert [t[0]['id'] for t in targets] == ['r1']
        # 2. sitemap: 非公開イベントの URL が入らない。
        xml, ok = build_sitemap(
            None, 'https://example.com', static_paths=(), make_url=lambda path, *a, **k: path,
            rows=lambda res: res.data, as_string=lambda v: v or '', public_client=db, admin_client=db,
            logger=logging.getLogger('test'), summarize_error=str,
        )
        assert ok and '/official/events/pub' in xml and '/official/events/priv' not in xml
        # 3. チャット: 案内文に非公開イベントの名前が出ない（admin 関数を直接呼べないため、絞り込み部品を確かめる）。
        assert [e['slug'] for e in only_published(db.tables['events'])] == ['pub']
