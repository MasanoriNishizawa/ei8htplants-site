"""Square Sandbox（テスト環境）で、注文 API の決済の流れを手動で確かめるスクリプト。

自動テスト（pytest）には含めない手動用。Square への HTTP だけ本物の Sandbox につなぎ、
DB（Supabase）とメール（Resend）はメモリ上の偽物に差し替えるので、本番の DB・メールには一切触れない。
Sandbox に本物のカードの請求は発生しない（テスト用のカードの値だけを使う）。

確かめること（FastAPI の TestClient で POST /api/orders を呼ぶ）:
  (a) checkout_id 付きで、商品 1 点 + 送料の注文が 200 になり、order_id が返る
  (b) 同じ checkout_id で再送しても決済が二重にならず、同じ order_id が返る
  (c) Square の注文（GET /v2/orders/{id}）で、line_items と service_charges（名前「送料（60サイズ × 1個）」）が分かれ、
      total_money が合計と一致し、tenders に payment_id がある
  (d) Square の支払い（GET /v2/payments/{id}）が COMPLETED で、金額・通貨 JPY・order_id が一致する
  (e) カード拒否のテスト用ノンスで 402 になり、Square の注文が CANCELED になり、在庫が元に戻る
  (f) checkout_id なしの従来の流れも 200 になる
  (g) 複数サイズの注文（商品 A=60 サイズ × 2 個、商品 B=100 サイズ × 1 個。東京都）が 200 になり、Square の注文に
      送料の行（service_charges）が 2 行（60 サイズ 1,880 円・100 サイズ 1,530 円）で入り、合計が商品代金 + 3,410 円と一致し、
      支払いが COMPLETED で金額が一致する

使い方（backend/ ディレクトリで実行する）:
    cd backend
    # 方法 1: 環境変数をその場で渡す（値は Sandbox のものだけ。本物の値を履歴に残したくなければ .env を使う）
    SQUARE_ACCESS_TOKEN=<Sandbox のアクセストークン> SQUARE_LOCATION_ID=<Sandbox の店舗 ID> \\
        python scripts/sandbox_square_check.py
    # 方法 2: Sandbox 用の値だけを書いたファイルを読ませる（bash / zsh）
    set -a; source /path/to/sandbox.env; set +a; python scripts/sandbox_square_check.py

必要な環境変数:
    SQUARE_ACCESS_TOKEN  Sandbox のアクセストークン（空だと終了コード 3）
    SQUARE_LOCATION_ID   Sandbox の店舗（ロケーション）ID（空だと終了コード 3）
    SQUARE_ENVIRONMENT   省略可。'production' だと何もせず終了コード 2。それ以外は常に sandbox として動く

Sandbox の値の取得場所:
    Square Developer Dashboard（https://developer.squareup.com/apps）でアプリを開き、
    左上の環境の切り替えを「Sandbox」にする。
      - アクセストークン: 「Credentials」の Sandbox access token
      - 店舗 ID: 「Locations」の Sandbox の店舗の Location ID
    Sandbox のテストアカウントの国が日本（通貨 JPY）であること。別の国だと JPY の決済が通らず NG になる。

終了コード:
    0  全シナリオ OK
    1  NG のシナリオがある
    2  SQUARE_ENVIRONMENT が production（本番では実行しない）
    3  SQUARE_ACCESS_TOKEN か SQUARE_LOCATION_ID が空

安全のために行っていること:
    - 起動時に SQUARE_ENVIRONMENT が production なら即終了する
    - app を読み込む前に、環境変数を sandbox の値で上書きする（.env に production があっても環境変数が優先される）
    - Supabase の接続情報はダミーに差し替え、supabase パッケージもモックにする（DB にはつながらない）
    - Square への HTTP は Sandbox の URL にしか送れないように包む（本番 URL へ送ろうとしたら例外にする）
    - トークン・店舗 ID・応答の本文は出力しない（ステータス・金額・状態の要約だけを表示する）
"""
import os
import sys
import uuid
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import MagicMock, patch

# 変数の内容: _BACKEND_DIR: このスクリプトの 1 つ上（backend/）。app と tests を import できるように sys.path に足す。
_BACKEND_DIR = Path(__file__).resolve().parent.parent

# 変数の内容: SANDBOX_BASE: Square Sandbox の API の接続先。これ以外の URL へは送らない。
SANDBOX_BASE = 'https://connect.squareupsandbox.com'
# 変数の内容: SQUARE_API_VERSION: Square の API の版。orders.py の _SQUARE_API_VERSION と同じ値にしておく。
SQUARE_API_VERSION = '2024-01-17'
# 変数の内容: NONCE_OK / NONCE_DECLINED: Sandbox で成功・カード拒否になる決済用のテスト用ノンス（カード情報ではない）。
NONCE_OK = 'cnon:card-nonce-ok'
NONCE_DECLINED = 'cnon:card-nonce-declined'
# 変数の内容: PRODUCT_ID / PRODUCT_PRICE / PRODUCT_STOCK: 偽の DB に入れるテスト商品の ID・税込単価（円）・在庫。
PRODUCT_ID = 'sandbox-product-1'
PRODUCT_PRICE = 3000
PRODUCT_STOCK = 5
# 変数の内容: PRODUCT_SIZE: 商品の発送サイズ（60 サイズ）。
PRODUCT_SIZE = 60
# 変数の内容: PRODUCT2_ID / PRODUCT2_PRICE / PRODUCT2_SIZE: (g) 用の 2 つ目の商品（100 サイズ）の ID・税込単価（円）・発送サイズ。
PRODUCT2_ID = 'sandbox-product-2'
PRODUCT2_PRICE = 2000
PRODUCT2_SIZE = 100


class _SandboxOnlyHttp:
    """requests の代わりに orders.py へ渡す入れ物。Sandbox の URL にしか送らず、呼び出しを記録する。"""

    def __init__(self, real_http: object) -> None:
        """本物の requests モジュールを包む。

        Args:
            real_http: 本物の requests モジュール

        Returns:
            なし。
        """
        # 1. 状態を持つ
        # 変数の内容: _real: 本物の requests、calls: (メソッド, パス) の記録、
        #   created_order_ids: 注文の作成（POST /v2/orders）の応答から拾った Square の注文 ID。
        self._real = real_http
        self.calls: list[tuple[str, str]] = []
        self.created_order_ids: list[str] = []

    def _send(self, method: str, url: str, **kwargs: object) -> object:
        """Sandbox の URL であることを確かめてから送る。

        Args:
            method: 'get' / 'post' / 'put' / 'delete'
            url: 送り先の URL
            kwargs: requests にそのまま渡す引数

        Returns:
            requests の応答

        Raises:
            RuntimeError: 送り先が Sandbox の URL でないとき（送らない）
        """
        # 1. Sandbox 以外へは絶対に送らない
        if not url.startswith(SANDBOX_BASE + '/'):
            raise RuntimeError('Sandbox 以外の URL への送信を止めました')
        # 2. 呼び出しを記録して送る
        path = url[len(SANDBOX_BASE):]
        self.calls.append((method.upper(), path))
        res = getattr(self._real, method)(url, **kwargs)
        # 3. 注文の作成なら、Square の注文 ID を覚える（カード拒否のあと注文の状態を調べるため）
        if method == 'post' and path == '/v2/orders':
            try:
                oid = res.json().get('order', {}).get('id')
                if isinstance(oid, str):
                    self.created_order_ids.append(oid)
            except Exception:  # 応答が読めなくても流れは止めない（ID が取れないだけ）
                pass
        return res

    def get(self, url: str, **kwargs: object) -> object:
        """GET を送る。"""
        return self._send('get', url, **kwargs)

    def post(self, url: str, **kwargs: object) -> object:
        """POST を送る。"""
        return self._send('post', url, **kwargs)

    def put(self, url: str, **kwargs: object) -> object:
        """PUT を送る。"""
        return self._send('put', url, **kwargs)

    def delete(self, url: str, **kwargs: object) -> object:
        """DELETE を送る。"""
        return self._send('delete', url, **kwargs)


def _build_memory_db(attempts_module: object) -> MagicMock:
    """admin_supabase の代わりになる、メモリ上の偽の DB を作る。

    tests/orders/_attempts_fake.py の FakeAttempts（checkout_attempts 表と attempt_* の DB 関数の再現）を土台に、
    products・orders・order_items の読み書きと decrement_stock / increment_stock を足す。

    Args:
        attempts_module: tests.orders._attempts_fake モジュール（FakeAttempts と _Rpc を持つ）

    Returns:
        table() と rpc() を持つモック。`.attempts` に FakeAttempts、`.plain_orders` に従来経路で保存した注文の一覧を持つ
    """
    # 1. 状態を持つ
    # 変数の内容: fake: checkout_attempts の再現（在庫 stock も持つ）、plain_orders: 従来経路で insert された注文の行。
    fake = attempts_module.FakeAttempts()
    fake.stock = {PRODUCT_ID: PRODUCT_STOCK, PRODUCT2_ID: PRODUCT_STOCK}
    plain_orders: list[dict] = []
    plain_items: list[dict] = []

    class _Query:
        """products / orders / order_items 用の簡単なクエリビルダー（select・insert・in_・eq・limit・execute）。"""

        def __init__(self, name: str) -> None:
            """クエリを作る。

            Args:
                name: 表の名前

            Returns:
                なし。
            """
            # 変数の内容: _name: 表の名前、_op: 'select' か 'insert'、_payload: insert の値、
            #   _eq: eq の条件（列名 → 値）、_in: in_ の条件（列名 → 値の一覧）。
            self._name, self._op, self._payload = name, 'select', None
            self._eq: dict = {}
            self._in: dict = {}

        def select(self, *_cols: str) -> '_Query':
            """読み取りを指定する（列の指定は無視する）。"""
            self._op = 'select'
            return self

        def insert(self, payload: object) -> '_Query':
            """挿入を指定する。"""
            self._op, self._payload = 'insert', payload
            return self

        def eq(self, key: str, value: object) -> '_Query':
            """「列 = 値」の条件を足す。"""
            self._eq[key] = value
            return self

        def in_(self, key: str, values: list) -> '_Query':
            """「列が値のどれか」の条件を足す。"""
            self._in[key] = list(values)
            return self

        def limit(self, _n: int) -> '_Query':
            """件数の指定（無視する）。"""
            return self

        def execute(self) -> MagicMock:
            """実行して data を持つ応答を返す。

            Returns:
                data を持つモック
            """
            # 1. 表ごとに処理する
            if self._name == 'products':
                # 列の指定（id, shipping_size など）は無視して全列を返す。商品は 2 つ（60 サイズと 100 サイズ）
                rows = [
                    {'id': PRODUCT_ID, 'name': 'Sandbox 確認用の商品', 'price': PRODUCT_PRICE,
                     'stock': fake.stock.get(PRODUCT_ID, 0), 'is_published': True, 'shipping_size': PRODUCT_SIZE},
                    {'id': PRODUCT2_ID, 'name': 'Sandbox 確認用の商品 2', 'price': PRODUCT2_PRICE,
                     'stock': fake.stock.get(PRODUCT2_ID, 0), 'is_published': True, 'shipping_size': PRODUCT2_SIZE},
                ]
                return MagicMock(data=[r for r in rows if r['id'] in self._in.get('id', [r['id']])])
            if self._name == 'orders':
                if self._op == 'insert':
                    row = {'id': f'plain-order-{len(plain_orders) + 1}', **self._payload}
                    plain_orders.append(row)
                    return MagicMock(data=[row])
                # 完了済みの購入の再送で、checkout_id から保存済みの注文を探す（FakeAttempts が保存したもの）
                cid = self._eq.get('checkout_id')
                if cid in fake.orders:
                    return MagicMock(data=[{'id': fake.orders[cid], 'prefecture': '東京都'}])
                return MagicMock(data=[])
            if self._name == 'order_items':
                if self._op == 'insert':
                    plain_items.extend(self._payload)
                    return MagicMock(data=list(self._payload))
                # 保存済みの注文の明細（FakeAttempts.orders と saved は同じ順番で追加される）
                oid = self._eq.get('order_id')
                for saved_oid, (_order, items) in zip(fake.orders.values(), fake.saved):
                    if saved_oid == oid:
                        return MagicMock(data=[{'product_id': i['product_id'], 'quantity': i['quantity']} for i in items])
                return MagicMock(data=[])
            return MagicMock(data=[])

    def table(name: str) -> object:
        """表の名前で振り分ける。

        Args:
            name: 表の名前

        Returns:
            checkout_attempts ならメモリの表、それ以外は簡単なクエリビルダー
        """
        # 1. checkout_attempts だけ FakeAttempts に任せる
        if name == 'checkout_attempts':
            return fake.table()
        return _Query(name)

    def rpc(name: str, params: dict | None = None) -> object:
        """DB 関数の名前で振り分ける。

        Args:
            name: 関数名
            params: 引数

        Returns:
            execute() で結果を返す応答
        """
        # 1. attempt_* は FakeAttempts に任せる
        params = params or {}
        if name.startswith('attempt_'):
            return fake.rpc(name, params)
        # 2. 従来経路の在庫の確保と戻し
        pid, qty = params.get('p_product_id'), params.get('p_quantity', 0)
        if name == 'decrement_stock':
            ok = fake.stock.get(pid, 0) >= qty
            if ok:
                fake.stock[pid] -= qty
            return attempts_module._Rpc(ok)
        if name == 'increment_stock':
            fake.stock[pid] = fake.stock.get(pid, 0) + qty
            return attempts_module._Rpc(True)
        return attempts_module._Rpc(None)

    # 3. モックにまとめて返す
    sb = MagicMock()
    sb.table.side_effect = table
    sb.rpc.side_effect = rpc
    sb.attempts = fake
    sb.plain_orders = plain_orders
    return sb


def _square_get(requests_mod: object, path: str, token: str) -> tuple[int, dict]:
    """Sandbox の Square API を GET で照会する（結果の確認用。orders.py を通さない）。

    Args:
        requests_mod: requests モジュール
        path: '/v2/orders/xxx' のようなパス
        token: Sandbox のアクセストークン（出力しない）

    Returns:
        (HTTP ステータス, 応答の辞書。読めなければ空の辞書)
    """
    # 1. Sandbox の URL に認証つきで GET する
    res = requests_mod.get(
        SANDBOX_BASE + path,
        headers={'Authorization': f'Bearer {token}', 'Square-Version': SQUARE_API_VERSION},
        timeout=30,
    )
    try:
        data = res.json()
    except Exception:
        data = {}
    return res.status_code, data if isinstance(data, dict) else {}


def main() -> int:
    """前提を確かめ、Sandbox で各シナリオを実行して結果を表示する。

    手順: 1. 本番・未設定の確認。2. 環境を sandbox とダミーで固めて app を読み込む。3. シナリオ (a)〜(f) を実行する。
    4. 結果を表示して終了コードを返す。

    Returns:
        終了コード（0: 全部 OK、1: NG あり、2: 本番、3: 値が未設定）
    """
    # 1. 本番では実行しない。トークンと店舗 ID が無ければ終わる（値は表示しない）
    if os.environ.get('SQUARE_ENVIRONMENT', '').strip().lower() == 'production':
        print('本番では実行しません。')
        return 2
    token = os.environ.get('SQUARE_ACCESS_TOKEN', '').strip()
    location = os.environ.get('SQUARE_LOCATION_ID', '').strip()
    if not token or not location:
        print('Sandbox 用の値を設定してください（SQUARE_ACCESS_TOKEN と SQUARE_LOCATION_ID）。')
        return 3

    # 2. app を読み込む前に環境を固める。config.py の load_dotenv は既にある環境変数を上書きしないので、
    #    ここでセットした値が .env より優先される。Supabase・Resend の値はダミー・空にして、実在の値を使わせない
    os.environ['SQUARE_ENVIRONMENT'] = 'sandbox'
    os.environ['NEXT_PUBLIC_SUPABASE_URL'] = 'https://dummy.invalid'
    os.environ['NEXT_PUBLIC_SUPABASE_ANON_KEY'] = 'dummy-anon-key'
    os.environ['SUPABASE_SERVICE_ROLE_KEY'] = 'dummy-service-role-key'
    for name in ('RESEND_API_KEY', 'HABITAT_RESEND_API_KEY', 'CONTACT_TO_EMAIL'):
        os.environ[name] = ''
    # supabase パッケージ自体をモックにして、create_client がネットワークにつながらないようにする
    sys.modules['supabase'] = MagicMock()
    sys.path.insert(0, str(_BACKEND_DIR))

    import requests
    from fastapi.testclient import TestClient

    from app import rate_limit
    from app.main import app
    from app.routes import orders
    from app.routes.shipping import build_default_rates
    from tests.orders import _attempts_fake

    # 3. 接続先が Sandbox であることを確かめる。違えば（config の読み方が変わった場合など）Sandbox の URL に差し替える
    if orders._SQUARE_BASE != SANDBOX_BASE:
        orders._SQUARE_BASE = SANDBOX_BASE
    if orders._SQUARE_BASE != SANDBOX_BASE or orders.SQUARE_ENVIRONMENT == 'production':
        print('接続先を Sandbox にできませんでした。中止します。')
        return 2

    # 変数の内容: rates: コード内の既定の送料表（空の表のとき注文が使う値）、fee60 / fee100: 東京都の 60・100 サイズの送料（円）。
    rates = build_default_rates()
    fee60 = rates[60]['東京都']
    fee100 = rates[100]['東京都']
    # 変数の内容: expected_total: 商品 1 点（60 サイズ）+ 東京都の送料の合計（円）。
    expected_total = PRODUCT_PRICE + fee60
    # 変数の内容: results: (シナリオ名, 合否, 理由) のリスト。
    results: list[tuple[str, bool, str]] = []
    # 変数の内容: guarded_http: Sandbox にしか送らない requests の入れ物。
    guarded_http = _SandboxOnlyHttp(requests)

    def order_body(checkout_id: str | None, nonce: str, items: list[dict] | None = None) -> dict:
        """注文 API に送る入力を作る。

        Args:
            checkout_id: 購入ごとの UUID（None なら付けない）
            nonce: Sandbox のテスト用ノンス
            items: カートの中身（None なら商品 1 点を 1 個）

        Returns:
            POST /api/orders の JSON
        """
        # 1. 固定のお届け先と商品 1 点
        body = {
            'customer_name': 'Sandbox 確認', 'customer_email': 'sandbox-check@example.com',
            'customer_phone': '090-0000-0000', 'postal_code': '100-0001', 'prefecture': '東京都',
            'city': '千代田区', 'address_line1': '千代田1-1-1', 'address_line2': None, 'note': None,
            'items': items or [{'product_id': PRODUCT_ID, 'quantity': 1}], 'source_id': nonce,
        }
        if checkout_id:
            body['checkout_id'] = checkout_id
        return body

    def record(name: str, ok: bool, reason: str = '') -> None:
        """結果を記録して 1 行表示する。

        Args:
            name: シナリオ名
            ok: 合否
            reason: NG の理由、または OK の補足（秘密を含めない要約）

        Returns:
            なし。
        """
        # 1. 記録と表示
        results.append((name, ok, reason))
        print(f'[{"OK" if ok else "NG"}] {name}' + (f'（{reason}）' if reason else ''))

    def check(name: str, func: object) -> None:
        """シナリオを実行し、例外は NG として記録する（例外の本文は出さず、型の名前だけ表示する）。

        Args:
            name: シナリオ名
            func: 引数なしで (合否, 理由) を返す関数

        Returns:
            なし。
        """
        # 1. 実行して記録。想定外の例外は NG
        try:
            ok, reason = func()
        except Exception as e:
            ok, reason = False, f'想定外の例外: {type(e).__name__}'
        record(name, ok, reason)

    def post_order(sb: MagicMock, payload: dict):
        """DB・メールを偽物にして POST /api/orders を呼ぶ（Square への通信だけ Sandbox）。

        Args:
            sb: メモリ上の偽の DB
            payload: 注文の入力

        Returns:
            応答
        """
        # 1. 回数制限を毎回消す。DB・Square 接続・メールを差し替える
        rate_limit.reset_all()
        with ExitStack() as stack:
            stack.enter_context(patch('app.routes.orders.admin_supabase', sb))
            # 2. 送料表の読み込みも偽物にする（本物の DB につながないため。空の表＝コード内の既定の送料を使う）
            shipping_sb = MagicMock()
            shipping_sb.table.return_value.select.return_value.range.return_value.execute.return_value.data = []
            stack.enter_context(patch('app.routes.shipping.admin_supabase', shipping_sb))
            stack.enter_context(patch('app.routes.orders.http', guarded_http))
            stack.enter_context(patch('app.mail.resend', MagicMock()))
            stack.enter_context(patch('app.routes.orders.RESEND_API_KEY', ''))
            stack.enter_context(patch('app.routes.orders.CONTACT_TO_EMAIL', ''))
            return TestClient(app, raise_server_exceptions=False).post('/api/orders', json=payload)

    # ------------------------------------------------------------------
    # (a)〜(d): 成功の流れ（同じ DB・同じ checkout_id を使う）
    # ------------------------------------------------------------------
    sb1 = _build_memory_db(_attempts_fake)
    cid1 = str(uuid.uuid4())
    # 変数の内容: state: シナリオ間で受け渡す値（最初の応答・Square の注文 ID・支払い ID）。
    state: dict = {}

    def scenario_a() -> tuple[bool, str]:
        """(a) checkout_id 付きの注文が 200 で、order_id が返る。"""
        # 1. 注文して応答を確かめる
        resp = post_order(sb1, order_body(cid1, NONCE_OK))
        state['first'] = resp
        if resp.status_code != 200:
            return False, f'HTTP {resp.status_code}（200 のはず）'
        oid = resp.json().get('order_id')
        if not oid:
            return False, 'order_id が返らない'
        # 2. 後続のシナリオで使う Square の注文 ID と支払い ID を、記録した試行から取る
        row = sb1.attempts.rows.get(cid1, {})
        state['sq_order_id'] = row.get('square_order_id')
        state['sq_payment_id'] = row.get('square_payment_id')
        return True, f'HTTP 200・order_id あり・合計 {expected_total} 円'

    def scenario_b() -> tuple[bool, str]:
        """(b) 同じ checkout_id の再送で決済が二重にならず、同じ order_id が返る。"""
        # 1. (a) が成功していなければ確かめられない
        first = state.get('first')
        if first is None or first.status_code != 200:
            return False, '(a) が成功していないため確認できない'
        # 2. 再送し、その間に Square へ決済（POST /v2/payments）を送っていないことも確かめる
        before = len(guarded_http.calls)
        resp = post_order(sb1, order_body(cid1, NONCE_OK))
        sent = guarded_http.calls[before:]
        if resp.status_code != 200:
            return False, f'HTTP {resp.status_code}（200 のはず）'
        if resp.json().get('order_id') != first.json().get('order_id'):
            return False, 'order_id が最初と違う'
        if ('POST', '/v2/payments') in sent:
            return False, '再送で決済（POST /v2/payments）をもう一度送ってしまった'
        return True, f'同じ order_id・決済の再送なし（Square への送信 {len(sent)} 回）'

    def scenario_c() -> tuple[bool, str]:
        """(c) Square の注文で、商品明細と送料が分かれ、合計が一致し、tenders に payment_id がある。"""
        # 1. Square の注文を取得する
        oid = state.get('sq_order_id')
        if not oid:
            return False, 'Square の注文 ID が記録されていない'
        status, data = _square_get(requests, f'/v2/orders/{oid}', token)
        order = data.get('order') or {}
        if status != 200 or not order:
            return False, f'注文の取得に失敗（HTTP {status}）'
        # 2. 明細・送料・合計・支払いを確かめる
        lines = order.get('line_items') or []
        charges = order.get('service_charges') or []
        total = (order.get('total_money') or {}).get('amount')
        tenders = order.get('tenders') or []
        problems = []
        if len(lines) != 1:
            problems.append(f'line_items が {len(lines)} 件（1 件のはず）')
        shipping = [c for c in charges if c.get('name') == '送料（60サイズ × 1個）']
        if len(shipping) != 1:
            problems.append('service_charges に「送料（60サイズ × 1個）」が 1 件ない')
        elif (shipping[0].get('amount_money') or {}).get('amount') != fee60:
            problems.append('送料の金額が違う')
        if total != expected_total:
            problems.append(f'total_money が {total}（{expected_total} のはず）')
        if not any(t.get('payment_id') for t in tenders):
            problems.append('tenders に payment_id がない')
        if len(tenders) != 1:
            problems.append(f'tenders が {len(tenders)} 件（二重決済の疑い。1 件のはず）')
        if problems:
            return False, '、'.join(problems)
        return True, f'state={order.get("state")}・line_items 1 件・送料 {fee60} 円・total {total} 円・tenders 1 件'

    def scenario_d() -> tuple[bool, str]:
        """(d) Square の支払いが COMPLETED で、金額・通貨・order_id が一致する。"""
        # 1. 支払い ID は、(c) の注文の tenders から取る（記録した試行の値とも一致するか見る）
        oid = state.get('sq_order_id')
        if not oid:
            return False, 'Square の注文 ID が記録されていない'
        _, odata = _square_get(requests, f'/v2/orders/{oid}', token)
        tenders = (odata.get('order') or {}).get('tenders') or []
        pid = next((t.get('payment_id') for t in tenders if t.get('payment_id')), None) or state.get('sq_payment_id')
        if not pid:
            return False, '支払い ID が見つからない'
        # 2. 支払いを取得して確かめる
        status, data = _square_get(requests, f'/v2/payments/{pid}', token)
        pay = data.get('payment') or {}
        if status != 200 or not pay:
            return False, f'支払いの取得に失敗（HTTP {status}）'
        money = pay.get('amount_money') or {}
        problems = []
        if pay.get('status') != 'COMPLETED':
            problems.append(f'status={pay.get("status")}（COMPLETED のはず）')
        if money.get('amount') != expected_total:
            problems.append(f'金額 {money.get("amount")}（{expected_total} のはず）')
        if money.get('currency') != 'JPY':
            problems.append(f'通貨 {money.get("currency")}（JPY のはず）')
        if pay.get('order_id') != oid:
            problems.append('支払いの order_id が注文と一致しない')
        if problems:
            return False, '、'.join(problems)
        return True, f'status=COMPLETED・{money.get("amount")} {money.get("currency")}・order_id 一致'

    check('(a) checkout_id 付きの注文が成功する', scenario_a)
    check('(b) 同じ checkout_id の再送で二重決済にならない', scenario_b)
    check('(c) Square の注文の明細・送料・合計・tenders', scenario_c)
    check('(d) Square の支払いの状態・金額・通貨・order_id', scenario_d)

    # ------------------------------------------------------------------
    # (e): カード拒否（別の DB・別の checkout_id）
    # ------------------------------------------------------------------
    def scenario_e() -> tuple[bool, str]:
        """(e) カード拒否で 402 になり、Square の注文が CANCELED になり、在庫が元に戻る。"""
        # 1. 拒否のノンスで注文する
        sb = _build_memory_db(_attempts_fake)
        cid = str(uuid.uuid4())
        before_ids = len(guarded_http.created_order_ids)
        resp = post_order(sb, order_body(cid, NONCE_DECLINED))
        problems = []
        if resp.status_code != 402:
            problems.append(f'HTTP {resp.status_code}（402 のはず）')
        # 2. 在庫が元に戻っているか
        if sb.attempts.stock.get(PRODUCT_ID) != PRODUCT_STOCK:
            problems.append(f'在庫が {sb.attempts.stock.get(PRODUCT_ID)}（{PRODUCT_STOCK} に戻るはず）')
        # 3. Square の注文が CANCELED か（記録した試行の ID か、作成時に拾った ID で調べる）
        new_ids = guarded_http.created_order_ids[before_ids:]
        oid = sb.attempts.rows.get(cid, {}).get('square_order_id') or (new_ids[-1] if new_ids else None)
        sq_state = None
        if not oid:
            problems.append('Square の注文 ID が分からない')
        else:
            status, data = _square_get(requests, f'/v2/orders/{oid}', token)
            sq_state = (data.get('order') or {}).get('state')
            if sq_state != 'CANCELED':
                problems.append(f'Square の注文の state={sq_state}（CANCELED のはず。HTTP {status}）')
        if problems:
            return False, '、'.join(problems)
        return True, f'HTTP 402・Square の注文 CANCELED・在庫 {PRODUCT_STOCK} に復元'

    check('(e) カード拒否で 402・注文取り消し・在庫復元', scenario_e)

    # ------------------------------------------------------------------
    # (f): checkout_id なしの従来の流れ
    # ------------------------------------------------------------------
    def scenario_f() -> tuple[bool, str]:
        """(f) checkout_id なしの従来の流れが 200 になる。"""
        # 1. checkout_id を付けずに注文する
        sb = _build_memory_db(_attempts_fake)
        resp = post_order(sb, order_body(None, NONCE_OK))
        if resp.status_code != 200:
            return False, f'HTTP {resp.status_code}（200 のはず）'
        if not resp.json().get('order_id'):
            return False, 'order_id が返らない'
        # 2. 在庫が 1 減っているか
        if sb.attempts.stock.get(PRODUCT_ID) != PRODUCT_STOCK - 1:
            return False, f'在庫が {sb.attempts.stock.get(PRODUCT_ID)}（{PRODUCT_STOCK - 1} のはず）'
        return True, f'HTTP 200・order_id あり・在庫 {PRODUCT_STOCK - 1}'

    check('(f) checkout_id なしの従来の流れ', scenario_f)

    # ------------------------------------------------------------------
    # (g): 複数サイズの注文（送料の行がサイズごとに 2 行になる）
    # ------------------------------------------------------------------
    def scenario_g() -> tuple[bool, str]:
        """(g) 60 サイズ × 2 個と 100 サイズ × 1 個の注文で、送料の行が 2 行になり、合計・支払いが一致する。"""
        # 1. 2 つの商品で注文する（東京都。送料は 60 サイズ 2 個 + 100 サイズ 1 個）
        sb = _build_memory_db(_attempts_fake)
        cid = str(uuid.uuid4())
        items = [{'product_id': PRODUCT_ID, 'quantity': 2}, {'product_id': PRODUCT2_ID, 'quantity': 1}]
        want60, want100 = fee60 * 2, fee100
        want_total = PRODUCT_PRICE * 2 + PRODUCT2_PRICE + want60 + want100
        resp = post_order(sb, order_body(cid, NONCE_OK, items))
        if resp.status_code != 200:
            return False, f'HTTP {resp.status_code}（200 のはず）'
        # 2. Square の注文を取得する
        oid = sb.attempts.rows.get(cid, {}).get('square_order_id')
        if not oid:
            return False, 'Square の注文 ID が記録されていない'
        status, data = _square_get(requests, f'/v2/orders/{oid}', token)
        order = data.get('order') or {}
        if status != 200 or not order:
            return False, f'注文の取得に失敗（HTTP {status}）'
        # 3. 送料の行・合計・支払いを確かめる
        charges = {c.get('name'): (c.get('amount_money') or {}).get('amount') for c in (order.get('service_charges') or [])}
        want_charges = {'送料（60サイズ × 2個）': want60, '送料（100サイズ × 1個）': want100}
        problems = []
        if charges != want_charges:
            problems.append(f'service_charges が {charges}（{want_charges} のはず）')
        total = (order.get('total_money') or {}).get('amount')
        if total != want_total:
            problems.append(f'total_money が {total}（{want_total} のはず）')
        tenders = order.get('tenders') or []
        pid = next((t.get('payment_id') for t in tenders if t.get('payment_id')), None)
        if not pid:
            problems.append('tenders に payment_id がない')
        else:
            pstatus, pdata = _square_get(requests, f'/v2/payments/{pid}', token)
            pay = pdata.get('payment') or {}
            if pstatus != 200 or pay.get('status') != 'COMPLETED':
                problems.append(f'支払いが COMPLETED でない（HTTP {pstatus}・status={pay.get("status")}）')
            elif (pay.get('amount_money') or {}).get('amount') != want_total:
                problems.append(f'支払いの金額が {(pay.get("amount_money") or {}).get("amount")}（{want_total} のはず）')
        if problems:
            return False, '、'.join(problems)
        return True, f'送料の行 2 行（{want60} 円・{want100} 円）・total {total} 円・支払い COMPLETED'

    check('(g) 複数サイズの注文で送料の行がサイズごとに入る', scenario_g)

    # 4. 全体の合否を表示して終了コードを返す
    ng_count = sum(1 for _, ok, _ in results if not ok)
    print('-' * 40)
    if ng_count == 0:
        print(f'全体: 合格（{len(results)} 件すべて OK）。終了コード 0')
        return 0
    print(f'全体: 不合格（{ng_count} 件が NG / 全 {len(results)} 件）。終了コード 1')
    return 1


if __name__ == '__main__':
    sys.exit(main())
