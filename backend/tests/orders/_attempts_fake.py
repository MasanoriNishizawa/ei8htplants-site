"""checkout_attempts 表と、在庫・注文保存の DB 関数（attempt_reserve_stock / attempt_reserve_v2 / attempt_release_stock /
attempt_save_order）、引換番号の確保（reserve_pickup_code。045）のモック。

attempt_reserve_v2（041）は、在庫とポイントを一緒に確保する振る舞い（理由コード・スイッチ・会員・残高）を再現する。
ポイントの口座は balances（会員 ID → 残高）、有効な会員は members、設定は point_settings に持つ。

Supabase には接続しない。メモリ上で、表の insert / select / update と、030 の DB 関数の振る舞い
（1 トランザクションで原子的に動く・二重に戻さない・保存の競合で在庫に触れない）を再現する。
本物の SQL の動作は、使い捨ての Postgres で別に確認している（migrations/030_checkout_attempts.sql）。
"""
from datetime import datetime, timezone
from unittest.mock import MagicMock


class _Query:
    """table('checkout_attempts') が返すクエリビルダーの代わり（insert / select / update と eq / limit / execute）。"""

    def __init__(self, store: 'FakeAttempts') -> None:
        """クエリを作る。

        Args:
            store: 行を持つ FakeAttempts

        Returns:
            なし。
        """
        # 1. 状態を持つ
        # 変数の内容: _store: 行の保管先、_op: 'insert'・'select'・'update' のいずれか、
        #   _payload: 挿入・更新の値、_filters: eq で足された条件（列名 → 値）。
        self._store = store
        self._op = ''
        self._payload: dict = {}
        self._filters: dict = {}
        # 変数の内容: _in_filters: in_ で足された条件（列名 → 許す値の一覧）。
        self._in_filters: dict = {}
        # 変数の内容: _null_columns: is_(列, 'null') で足された「列が NULL である」条件の列名の一覧。
        self._null_columns: list = []

    def insert(self, row: dict) -> '_Query':
        """挿入を指定する。

        Args:
            row: 挿入する行（checkout_id が主キー）

        Returns:
            自分自身（続けて execute を呼ぶ）
        """
        # 1. 操作と値を覚える
        self._op, self._payload = 'insert', row
        return self

    def select(self, *_columns: str) -> '_Query':
        """読み取りを指定する（列の指定は無視して全列を返す）。

        Args:
            _columns: 読む列名（使わない）

        Returns:
            自分自身
        """
        # 1. 操作を覚える
        self._op = 'select'
        return self

    def update(self, values: dict) -> '_Query':
        """更新を指定する。

        Args:
            values: 更新する列と値

        Returns:
            自分自身
        """
        # 1. 操作と値を覚える
        self._op, self._payload = 'update', values
        return self

    def eq(self, key: str, value: object) -> '_Query':
        """「列 = 値」の条件を足す。

        Args:
            key: 列名
            value: 一致させる値

        Returns:
            自分自身
        """
        # 1. 条件を覚える
        self._filters[key] = value
        return self

    def in_(self, key: str, values: list) -> '_Query':
        """「列が値のどれか」の条件を足す。

        Args:
            key: 列名
            values: 許す値の一覧

        Returns:
            自分自身
        """
        # 1. 条件を覚える
        self._in_filters[key] = list(values)
        return self

    def is_(self, key: str, value: str) -> '_Query':
        """「列 IS NULL」の条件を足す（PostgREST の is.null。'null' 以外の値は使わないので受け付けない）。

        Args:
            key: 列名
            value: 'null' だけ

        Returns:
            自分自身

        Raises:
            AssertionError: value が 'null' 以外のとき（テストの前提の確認）
        """
        # 1. 'null' の条件だけを覚える
        assert value == 'null'
        self._null_columns.append(key)
        return self

    def limit(self, _n: int) -> '_Query':
        """件数の指定（件数は無視する）。

        Args:
            _n: 件数（使わない）

        Returns:
            自分自身
        """
        # 1. 何もしない
        return self

    def execute(self) -> MagicMock:
        """実行して、data を持つ応答を返す。

        手順: 1. 呼び出しを記録し、失敗の指定があれば例外を投げる。2. insert は主キー重複なら 23505 を投げ、
        無ければ既定値つきで行を作る。3. update は条件に合う行だけを更新する（lose_updates が True なら 0 行）。
        4. select は条件に合う行を返す。

        Returns:
            data に行（の一覧）を持つモック

        Raises:
            Exception: fail_with の指定時、または主キーが重複したとき（code='23505'）
        """
        # 1. 呼び出しを記録し、失敗の指定があれば投げる
        st = self._store
        st.calls.append((self._op, dict(self._payload), dict(self._filters)))
        if st.fail_with is not None and (st.fail_ops is None or self._op in st.fail_ops):
            raise st.fail_with
        # 2. 挿入: 主キー重複は 23505、無ければ既定値つきで作る
        if self._op == 'insert':
            cid = self._payload['checkout_id']
            if cid in st.rows:
                err = Exception('duplicate key value violates unique constraint')
                err.code = '23505'
                raise err
            now = datetime.now(timezone.utc).isoformat()
            st.rows[cid] = {'square_order_id': None, 'square_payment_id': None, 'order_id': None, 'snapshot': None,
                            'stock_state': 'none', 'created_at': now, 'updated_at': now, **self._payload}
            return MagicMock(data=[dict(st.rows[cid])])
        # 3. 条件に合う行を探す
        matched = [
            r for r in st.rows.values()
            if all(r.get(k) == v for k, v in self._filters.items())
            and all(r.get(k) in vs for k, vs in self._in_filters.items())
            and all(r.get(k) is None for k in self._null_columns)
        ]
        # 4. 更新: 条件に合う行だけを書き換える。競合に負けた状況は lose_updates で 0 行にして再現する
        if self._op == 'update':
            if st.lose_updates or (st.lose_columns & set(self._payload)):
                return MagicMock(data=[])
            for r in matched:
                r.update(self._payload)
            return MagicMock(data=[dict(r) for r in matched])
        # 5. 読み取り
        return MagicMock(data=[dict(r) for r in matched])


class _Rpc:
    """rpc(...) が返す、execute() で data を返すだけの応答の代わり。"""

    def __init__(self, data: object, error: Exception | None = None) -> None:
        """応答を作る。

        Args:
            data: execute().data に入れる値
            error: 指定があれば execute() で投げる例外

        Returns:
            なし。
        """
        # 1. 値と例外を覚える
        self._data, self._error = data, error

    def execute(self) -> MagicMock:
        """結果を返す（例外の指定があれば投げる）。

        Returns:
            data を持つモック
        """
        # 1. 例外の指定があれば投げ、無ければ data を返す
        if self._error is not None:
            raise self._error
        return MagicMock(data=self._data)


class FakeAttempts:
    """checkout_attempts の行・商品の在庫・保存した注文をメモリに持つ。DB 関数の振る舞いもここで再現する。"""

    def __init__(self) -> None:
        """空の表と、商品 product-1 の在庫 5 を作る。

        Returns:
            なし。
        """
        # 1. 状態の初期化
        # 変数の内容: rows: checkout_id → 行、calls: (操作, 値, 条件) の記録、
        #   fail_with: 表の操作で投げる例外（None なら成功）、fail_ops: その例外を投げる操作の集合（None なら全部）、
        #   lose_updates: True の間、update は条件に合う行が無かった（競合に負けた）ものとして 0 行を返す、
        #   rpc_errors: DB 関数名 → 呼び出しで投げる例外、stock: 商品 ID → 在庫数、
        #   orders: checkout_id → 保存済みの注文 ID、saved: attempt_save_order で保存した (order, items) の記録、
        #   lose_columns: ここに入れた列を含む update は 0 行（更新できなかった）として扱う、
        #   no_items_orders: 明細が無い（本体だけ保存された）既存注文の checkout_id の集合、
        #   lose_advance: True の間、attempt_advance は条件に合わなかった（競合に負けた）ものとして None を返す、
        #   before_rpc: DB 関数名 → 呼び出しの直前に実行する関数（別の要求が割り込む順序の再現に使う）。
        self.rows: dict = {}
        self.calls: list = []
        self.fail_with: Exception | None = None
        self.fail_ops: set | None = None
        self.lose_updates = False
        self.rpc_errors: dict = {}
        self.stock: dict = {'product-1': 5}
        self.orders: dict = {}
        self.saved: list = []
        self.lose_columns: set = set()
        self.no_items_orders: set = set()
        self.lose_advance = False
        self.before_rpc: dict = {}
        # 変数の内容: point_settings: ポイントの設定（enabled = スイッチ、rate_bp = 付与率。041 の初期値は OFF・100）、
        #   members: 有効な会員の ID の集合（attempt_reserve_v2 が snapshot の member_id を確かめる）、
        #   balances: 会員 ID → ポイントの残高（口座が無い会員はキーが無い）、
        #   ledger: (会員 ID, operation_key, kind, delta) の台帳の記録。
        self.point_settings: dict = {'enabled': False, 'rate_bp': 100}
        self.members: set = set()
        self.balances: dict = {}
        self.ledger: list = []
        # 変数の内容: pickup: 引換番号の確保（reserve_pickup_code）の再現。
        self.pickup = FakePickupCodes()

    def table(self) -> _Query:
        """新しいクエリを返す。

        Returns:
            checkout_attempts へのクエリ
        """
        # 1. この表を見るクエリを作る
        return _Query(self)

    def seed(self, checkout_id: str, **fields: object) -> dict:
        """行を直接入れる（updated_at を省くと今の時刻）。

        Args:
            checkout_id: 主キー
            fields: 列の値（status・snapshot・stock_state など）

        Returns:
            入れた行
        """
        # 1. 既定値に上書きして入れる
        now = datetime.now(timezone.utc).isoformat()
        row = {'checkout_id': checkout_id, 'fingerprint': '', 'attempt_no': 1, 'status': 'processing',
               'square_order_id': None, 'square_payment_id': None, 'order_id': None, 'snapshot': None,
               'stock_state': 'none', 'created_at': now, 'updated_at': now, **fields}
        self.rows[checkout_id] = row
        return row

    def statuses(self) -> list:
        """更新で書かれた status の順序を返す。

        Returns:
            status の文字列のリスト
        """
        # 1. update の値から status だけ拾う
        return [c[1]['status'] for c in self.calls if c[0] == 'update' and 'status' in c[1]]

    def rpc(self, name: str, params: dict) -> _Rpc:
        """DB 関数を呼ぶ（attempt_* だけ再現する）。

        Args:
            name: 関数名（attempt_reserve_stock・attempt_release_stock・attempt_save_order）
            params: 引数（p_checkout_id・p_attempt_no など）

        Returns:
            execute() で結果を返す応答（rpc_errors に指定があれば execute() で例外）
        """
        # 0. 割り込みの指定があれば、先に実行する（別の要求が先に進んだ状況の再現）
        if name in self.before_rpc:
            self.before_rpc[name]()
        # 1. 失敗の指定があれば、execute で投げる応答を返す
        if name in self.rpc_errors:
            return _Rpc(None, self.rpc_errors[name])
        # 2. 関数ごとの処理
        if name == 'attempt_seal_recovery':
            return _Rpc(self._seal_recovery(params))
        if name == 'attempt_reserve_stock':
            return _Rpc(self._reserve(params))
        if name == 'attempt_reserve_v2':
            return _Rpc(self._reserve_v2(params))
        if name == 'attempt_release_stock':
            return _Rpc(self._release(params))
        if name == 'attempt_advance':
            return _Rpc(self._advance(params))
        return _Rpc(self._save(params))

    def _seal_recovery(self, p: dict) -> bool:
        """復旧済み ID を封鎖し、進行中の試行とは競合させる。"""
        cid, number = p['p_checkout_id'], p['p_attempt_no']
        row = self.rows.get(cid)
        if row is None and number is None:
            self.seed(cid, fingerprint='-', status='blocked')
            return True
        if row is None:
            return False
        if row['status'] == 'blocked':
            return True
        if number is None or row['attempt_no'] != number:
            return False
        if (row['status'] == 'failed' and row['stock_state'] in ('none', 'released')) or (row['status'] in ('processing', 'uncertain') and row['stock_state'] == 'released'):
            row.update(status='blocked', fingerprint='-', snapshot=None)
            return True
        return False

    def _reserve(self, p: dict) -> bool:
        """attempt_reserve_stock の再現。条件を満たし在庫が足りるときだけ、全商品を減らして reserved にする。

        手順: 1. 行が processing・試行の番号が一致・snapshot あり・stock_state が none か確かめる。
        2. 全商品の在庫が足りるか確かめる（足りなければ何も減らさず False）。3. 減らして reserved にする。

        Args:
            p: 関数の引数

        Returns:
            確保できたら True
        """
        # 1. 行の状態の確認
        row = self.rows.get(p['p_checkout_id'])
        if not row or row['attempt_no'] != p['p_attempt_no'] or row['status'] != 'processing' \
                or row['snapshot'] is None or row['stock_state'] != 'none':
            return False
        # 2. 全商品の在庫を先に確かめる（原子的: 1 つでも足りなければ何も変えない）
        for it in p['p_items']:
            if it['quantity'] <= 0 or self.stock.get(it['product_id'], 0) < it['quantity']:
                return False
        # 3. 減らして reserved にする
        for it in p['p_items']:
            self.stock[it['product_id']] -= it['quantity']
        row['stock_state'] = 'reserved'
        return True

    def _reserve_v2(self, p: dict) -> list:
        """attempt_reserve_v2（041）の再現。snapshot の items で在庫を、snapshot の会員の口座からポイントを、一緒に確保する。

        手順: 1. 行の状態（processing・番号・snapshot・stock_state/point_state が none）。2. items と金額の確認。
        3. 率（スイッチ OFF・ゲストなら 0）。4. ポイントを使うならスイッチ・会員・残高。5. 在庫（足りなければ何も変えない）。
        6. ポイントを減らして台帳に hold。7. reserved・held にし、snapshot に率を書く。

        Args:
            p: 関数の引数（p_checkout_id・p_attempt_no・p_points_to_use）

        Returns:
            [{'ok', 'reason', 'points_used', 'point_rate_bp'}]
        """
        def no(reason: str) -> list:
            """拒否の 1 行を作る。"""
            return [{'ok': False, 'reason': reason, 'points_used': 0, 'point_rate_bp': 0}]
        # 1. 行の状態
        cid, points = p['p_checkout_id'], p.get('p_points_to_use') or 0
        row = self.rows.get(cid)
        if not row or row['attempt_no'] != p['p_attempt_no'] or row['status'] != 'processing' \
                or row['snapshot'] is None or row['stock_state'] != 'none' or row.get('point_state', 'none') != 'none':
            return no('superseded')
        # 2. items と金額
        order, items = row['snapshot'].get('order') or {}, row['snapshot'].get('items') or []
        if not items or any(it['quantity'] <= 0 for it in items):
            return no('invalid_items')
        sub, ship, total = order['subtotal'], order['shipping_fee'], order['total']
        snap_points = order.get('points_used') or 0
        # （044）合計 0 円は、送料 0・使用 = 小計（1 以上）・受け取り方法が event か combined のときだけ通す
        free_ok = (total == 0 and ship == 0 and points == sub and points > 0
                   and (order.get('delivery_method') or 'standard') in ('event', 'combined'))
        if points < 0 or points % 100 or snap_points != points or points > sub or total != sub - points + ship \
                or (total < 1 and not free_ok):
            return no('invalid_points')
        # 3. 率と会員
        member = order.get('member_id') if order.get('member_id') in self.members else None
        enabled = self.point_settings['enabled']
        rate = self.point_settings['rate_bp'] if enabled and member else 0
        # 4. ポイントを使うときの確認
        if points > 0:
            if not enabled:
                return no('points_disabled')
            if member is None:
                return no('member_unavailable')
            if member not in self.balances or self.balances[member] < points:
                return no('points_insufficient')
        # 5. 在庫（同じ商品は合計する）
        need: dict = {}
        for it in items:
            need[it['product_id']] = need.get(it['product_id'], 0) + it['quantity']
        if any(self.stock.get(pid, 0) < q for pid, q in need.items()):
            return no('out_of_stock')
        for pid, q in need.items():
            self.stock[pid] -= q
        # 6. ポイントを減らす
        if points > 0:
            self.balances[member] -= points
            self.ledger.append((member, f'hold:{cid}:{row["attempt_no"]}', 'hold', -points))
        # 7. 状態を進め、率を snapshot に書く
        row.update({'stock_state': 'reserved', 'point_state': 'held' if points else 'none', 'points_used': points,
                    'points_member_id': member if points else None})
        row['snapshot'] = {**row['snapshot'], 'order': {**order, 'point_rate_bp': rate}}
        return [{'ok': True, 'reason': 'ok', 'points_used': points, 'point_rate_bp': rate}]

    def _return_points(self, row: dict) -> None:
        """確保中（held）のポイントを口座に戻し、released にする（返却の関数の共通部分の再現）。

        Args:
            row: 試行の行
        """
        # 1. held のときだけ戻す
        if row.get('point_state') == 'held':
            member, points = row.get('points_member_id'), row.get('points_used') or 0
            if member in self.members:
                self.balances[member] = self.balances.get(member, 0) + points
                self.ledger.append((member, f'release:{row["checkout_id"]}:{row["attempt_no"]}', 'release', points))
            row.update({'point_state': 'released', 'points_member_id': None})

    def _release(self, p: dict) -> bool:
        """attempt_release_stock の再現。reserved のときだけ snapshot の商品の在庫を戻して released にする（二重に戻さない）。

        Args:
            p: 関数の引数

        Returns:
            戻したら True。戻さなかったら False
        """
        # 1. 行が無い・試行の番号が違う・reserved でないときは何もしない
        row = self.rows.get(p['p_checkout_id'])
        if not row or row['attempt_no'] != p['p_attempt_no'] or row['stock_state'] != 'reserved' or row['snapshot'] is None:
            return False
        # 1-1. （041）ポイントを確保中で決済済み（charged・completed）なら何も戻さない
        if row.get('point_state') == 'held' and row['status'] in ('charged', 'completed'):
            return False
        # 2. ポイント → 在庫の順に戻し、released にする
        self._return_points(row)
        for it in row['snapshot']['items']:
            self.stock[it['product_id']] = self.stock.get(it['product_id'], 0) + it['quantity']
        row['stock_state'] = 'released'
        row['snapshot'] = None
        return True

    def _advance(self, p: dict) -> int | None:
        """attempt_advance の再現。行ロック下の条件を確かめ、在庫を戻して次の試行（attempt_no+1・processing）にする。

        手順: 1. 行・試行の番号・status（processing / uncertain / failed）を確かめる。2. 理由ごとの条件
        （no_square_order は square_order_id が空のまま、failed は status が failed、square_canceled は呼び出し側の確認済み）。
        3. 在庫が reserved なら snapshot の数量で戻す。4. 状態を初期化して新しい番号を返す。

        Args:
            p: 関数の引数（p_checkout_id・p_attempt_no・p_reason）

        Returns:
            新しい試行の番号。条件に合わなければ None
        """
        # 1. 競合に負けた状況の指定
        row = self.rows.get(p['p_checkout_id'])
        if self.lose_advance or not row or row['attempt_no'] != p['p_attempt_no'] \
                or row['status'] not in ('processing', 'uncertain', 'failed'):
            return None
        # 2. 理由ごとの条件
        reason = p['p_reason']
        if reason == 'no_square_order':
            if row['square_order_id'] is not None or row['square_payment_id'] is not None or row['status'] == 'failed':
                return None
        elif reason == 'failed':
            if row['status'] != 'failed':
                return None
        elif reason != 'square_canceled':
            return None
        # 3. 確保中の在庫を戻す（snapshot が無ければ進めない）
        if row['stock_state'] == 'reserved':
            if row['snapshot'] is None:
                return None
            self._return_points(row)
            for it in row['snapshot']['items']:
                self.stock[it['product_id']] = self.stock.get(it['product_id'], 0) + it['quantity']
        # 4. 新しい試行にする（041: ポイントの列も初期化する）
        row.update({'attempt_no': row['attempt_no'] + 1, 'status': 'processing', 'stock_state': 'none',
                    'square_order_id': None, 'square_payment_id': None, 'snapshot': None,
                    'point_state': 'none', 'points_used': 0, 'points_member_id': None})
        return row['attempt_no']

    def _save(self, p: dict) -> list:
        """attempt_save_order の再現。reserved のときだけ新規保存し、既存の注文があれば採用する。

        手順: 1. 行の確認（無い・試行の番号違いは例外）。2. この購入の注文が既にあるか。
        3. 無ければ、在庫が reserved でないと保存せず (None, False)。reserved なら保存して created=True、sold にする。
        4. 既存の注文を採用する場合、明細が無ければ何も変えずに返す。明細があれば、在庫が reserved なら戻して released にする。
        5. completed にし、order_id を入れ、snapshot を消す。

        Args:
            p: 関数の引数

        Returns:
            [{'saved_order_id': 注文の ID（保存しなかったら None）, 'created': 新しく保存したか}]

        Raises:
            Exception: 行が無い、または試行の番号が違うとき
        """
        # 1. 行の確認
        cid = p['p_checkout_id']
        row = self.rows.get(cid)
        if not row or row['attempt_no'] != p['p_attempt_no']:
            raise Exception('attempt not found or attempt_no mismatch')
        created = False
        if cid in self.orders:
            # 2. 既に注文がある
            order_id = self.orders[cid]
        else:
            # 3. 注文が無い。在庫が reserved でなければ保存しない
            if row['stock_state'] != 'reserved':
                return [{'saved_order_id': None, 'created': False}]
            # 3-0. （041）使用数は試行の行から読み、p_order と食い違えば例外
            if (p['p_order'].get('points_used') or 0) != (row.get('points_used') or 0):
                raise Exception('points_used mismatch')
            # 3-0-1. （044）合計 0 円の新規保存は、processing・Square の注文 ID と支払い ID が空・金額が全額ポイント払いの
            #        条件に合うときだけ（合わなければ例外。何も変えない）
            snap_order = (row.get('snapshot') or {}).get('order') or {}
            order_total, snap_total = p['p_order'].get('total'), snap_order.get('total')
            if order_total == 0 or snap_total == 0:
                if row['status'] != 'processing' or row['square_order_id'] is not None \
                        or row['square_payment_id'] is not None:
                    raise Exception('free order attempt not processing')
                used = row.get('points_used') or 0
                if order_total != 0 or snap_total != 0 or p['p_order'].get('shipping_fee') != 0 or used <= 0 \
                        or used != p['p_order'].get('subtotal') \
                        or (p['p_order'].get('delivery_method') or 'standard') not in ('event', 'combined') \
                        or p['p_order'].get('square_payment_id'):
                    raise Exception('free order amounts invalid')
            order_id = f'order-saved-{len(self.orders) + 1}'
            self.orders[cid] = order_id
            self.saved.append((p['p_order'], p['p_items']))
            created = True
            row['stock_state'] = 'sold'
            if row.get('point_state') == 'held':
                row.update({'point_state': 'consumed', 'points_member_id': None})
        if not created:
            # 4. 既存の注文の明細が無ければ、何も変えない。あれば確保中の在庫を戻す
            if cid in self.no_items_orders:
                return [{'saved_order_id': order_id, 'created': False}]
            if row['stock_state'] == 'reserved' and row['snapshot'] is not None:
                self._return_points(row)
                for it in row['snapshot']['items']:
                    self.stock[it['product_id']] = self.stock.get(it['product_id'], 0) + it['quantity']
                row['stock_state'] = 'released'
        # 5. 完了にして snapshot を消す
        row.update({'status': 'completed', 'order_id': order_id, 'snapshot': None})
        return [{'saved_order_id': order_id, 'created': created}]


class FakePickupCodes:
    """DB 関数 reserve_pickup_code（045）の再現。確保した引換番号の台帳をメモリに持つ。

    本物と同じく、同じ鍵なら前と同じ番号を返し、候補がほかの鍵の番号と重なれば None を返す。
    """

    def __init__(self) -> None:
        """空の台帳を作る。

        Returns:
            なし。
        """
        # 1. 状態の初期化
        # 変数の内容: codes: 確保の鍵 → 番号、calls: 呼び出しの引数の記録（呼ばれた順）、
        #   collisions: 残りの「重なった」と返す回数（1 回ごとに減る）、error: execute() で投げる例外（None なら成功）、
        #   forced: 指定があれば、台帳を見ずにそのまま返す値を 1 つ入れたリスト（想定外の戻り値の再現）。
        self.codes: dict = {}
        self.calls: list = []
        self.collisions = 0
        self.error: Exception | None = None
        self.forced: list = []

    def rpc(self, params: dict) -> _Rpc:
        """reserve_pickup_code を呼ぶ。

        Args:
            params: 引数（p_reservation_key・p_event_id・p_code）

        Returns:
            execute().data が確保した番号（重なったら None）の応答。error の指定があれば execute() で例外
        """
        # 1. 呼び出しを記録し、失敗・想定外の戻り値・重なりの指定があればそれに従う
        self.calls.append(params)
        if self.error is not None:
            return _Rpc(None, self.error)
        if self.forced:
            return _Rpc(self.forced[0])
        key, code = params['p_reservation_key'], params['p_code']
        # 2. 同じ鍵で確保済みなら、候補に関係なく前の番号を返す
        if key in self.codes:
            return _Rpc(self.codes[key])
        # 3. 重なりの指定が残っているか、候補がほかの鍵の番号と重なれば、何も登録せず None
        if self.collisions > 0:
            self.collisions -= 1
            return _Rpc(None)
        if code in self.codes.values():
            return _Rpc(None)
        # 4. 登録して返す
        self.codes[key] = code
        return _Rpc(code)


def attach_pickup_codes(sb: MagicMock) -> FakePickupCodes:
    """checkout_attempts を使わない DB モックに、reserve_pickup_code だけメモリのものを差し込む（ほかの RPC は元のまま）。

    Args:
        sb: admin_supabase のモック

    Returns:
        FakePickupCodes（sb.pickup にも入れる）
    """
    # 1. 元の振る舞い（side_effect があればそれ、無ければ return_value）を覚えて、名前で振り分ける
    fake = FakePickupCodes()
    original_rpc = sb.rpc.side_effect
    base_rpc = sb.rpc.return_value

    def pick_rpc(name: str, params: dict | None = None):
        """reserve_pickup_code ならメモリの応答、それ以外は元のモックを返す。"""
        if name == 'reserve_pickup_code':
            return fake.rpc(params or {})
        return original_rpc(name, params) if original_rpc else base_rpc

    sb.rpc.side_effect = pick_rpc
    sb.pickup = fake
    return fake


def attach_attempts(sb: MagicMock) -> FakeAttempts:
    """admin_supabase のモックに、checkout_attempts の表と attempt_* の DB 関数だけメモリのものを差し込む。

    手順: 1. 元の table / rpc の振る舞いを覚える。2. checkout_attempts の表と attempt_* の関数だけ差し替え、
    それ以外（orders・products・decrement_stock など）は元のモックに任せる。
    引換番号の確保（reserve_pickup_code）は fake.pickup に任せる。

    Args:
        sb: 既存のモック（table の振り分けを持っていてもよい）

    Returns:
        FakeAttempts
    """
    # 1. 元の振る舞いを覚える
    fake = FakeAttempts()
    original_table = sb.table.side_effect
    base_table = sb.table.return_value
    base_rpc = sb.rpc.return_value

    def pick(name: str):
        """表の名前で振り分ける。

        Args:
            name: 表の名前

        Returns:
            checkout_attempts ならメモリのクエリ、それ以外は元のモック
        """
        # 1. checkout_attempts だけ差し替える
        if name == 'checkout_attempts':
            return fake.table()
        return original_table(name) if original_table else base_table

    def pick_rpc(name: str, params: dict | None = None):
        """DB 関数の名前で振り分ける。

        Args:
            name: 関数名
            params: 引数

        Returns:
            attempt_* と reserve_pickup_code ならメモリの応答、それ以外は元のモック
        """
        # 1. attempt_* と、引換番号の確保だけ差し替える
        if name == 'reserve_pickup_code':
            return fake.pickup.rpc(params or {})
        if name.startswith('attempt_'):
            return fake.rpc(name, params or {})
        return base_rpc

    sb.table.side_effect = pick
    sb.rpc.side_effect = pick_rpc
    return fake
