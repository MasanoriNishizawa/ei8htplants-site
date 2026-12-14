"""オンラインショップの注文の API。

公開: 注文の作成（在庫の確保 → Square の決済 → 注文の保存 → メール）
管理者: 注文一覧・注文の詳細・ステータスの変更（発送にしたら発送のお知らせメール）

お金が動く処理なので、各段階で失敗したときの戻し方を決めている。
- 在庫の確保に失敗: 確保した分を戻して 409
- 決済が失敗した・Square につながらなかった: 確保した在庫を戻して 402 / 502
- 決済の応答を待つ間に時間切れ: 決済されている可能性があるので在庫は戻さず、管理者に CRITICAL の通知をして 502
- 決済後に注文の保存に失敗: 管理者に CRITICAL の通知をして 500
"""
import logging
import uuid
from typing import Literal, Optional

import requests as http
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, EmailStr, Field, field_validator
from requests.exceptions import ConnectTimeout, RequestException, Timeout

from ..auth import require_auth
from ..config import (
    CONTACT_TO_EMAIL,
    NO_REPLY_NOTE,
    RESEND_API_KEY,
    SENDER,
    SITE_ORIGIN,
    SQUARE_ACCESS_TOKEN,
    SQUARE_ENVIRONMENT,
    SQUARE_LOCATION_ID,
)
from ..db import admin_supabase
from ..db_utils import execute_or_404, fetch_one_or_404, first_or_404
from ..mail import send_mail
from ..rate_limit import client_ip, order_limiter
from ..utils.errors import error_summary
from ..utils.formatting import fmt_yen
from .shipping import RATES

# 変数の内容: logger: モジュール名を使って記録するロガー、router: この API 群のルーター。
logger = logging.getLogger(__name__)

# main.py から登録する、このモジュールの FastAPI エンドポイントをまとめるルーター。
router = APIRouter(prefix='/orders', tags=['orders'])

# Square の API の接続先（SQUARE_ENVIRONMENT が 'production' なら本番、それ以外はテスト環境）
_SQUARE_BASE = (
    'https://connect.squareup.com'
    if SQUARE_ENVIRONMENT == 'production'
    else 'https://connect.squareupsandbox.com'
)
# 使う Square の API の版（日付）
_SQUARE_API_VERSION = '2024-01-17'
# Square の決済 API の応答を待つ秒数
_SQUARE_TIMEOUT_SECONDS = 30

# 1 つの商品を一度に買える最大の数
MAX_QUANTITY_PER_ITEM = 99
# 1 回の注文に入れられる商品の種類の最大数
MAX_ITEMS_PER_ORDER = 50
# 注文のステータス。paid=支払済・shipped=発送済・delivered=配達完了・cancelled=キャンセル
OrderStatus = Literal['paid', 'shipped', 'delivered', 'cancelled']

# 配送会社ごとの追跡ページの URL（{} に追跡番号が入る）。None は追跡ページが無いもの
_CARRIER_TRACKING_URL = {
    'ヤマト運輸': 'https://jizen.kuronekoyamato.co.jp/jizen/servlet/crjz.b.CRJZ00?id={}',
    '佐川急便': 'https://k2k.sagawa-exp.co.jp/p/web/okurijosearch.do?okurijoNo={}',
    '日本郵便（ゆうパック）': 'https://trackings.post.japanpost.jp/services/srv/search/direct?searchNum={}&locale=ja',
    'その他': None,
}


class CartItem(BaseModel):
    """カートの 1 行（商品と数）。"""

    # 商品の ID
    product_id: str = Field(max_length=64)
    # 買う数（1〜MAX_QUANTITY_PER_ITEM）
    quantity: int = Field(gt=0, le=MAX_QUANTITY_PER_ITEM)


class OrderBody(BaseModel):
    """注文の入力（購入者・お届け先・カート・Square のカードのトークン）。"""

    # 購入者の名前
    customer_name: str = Field(min_length=1, max_length=100)
    # 購入者のメールアドレス（注文確認・発送のお知らせの宛先）
    customer_email: EmailStr
    # 電話番号（任意）
    customer_phone: Optional[str] = Field(default=None, max_length=30)
    # 郵便番号
    postal_code: str = Field(min_length=1, max_length=10)
    # 都道府県（送料の表 RATES にあるもの）
    prefecture: str = Field(min_length=1, max_length=10)
    # 市区町村
    city: str = Field(min_length=1, max_length=100)
    # 番地
    address_line1: str = Field(min_length=1, max_length=200)
    # 建物名・部屋番号（任意）
    address_line2: Optional[str] = Field(default=None, max_length=200)
    # 備考（任意）
    note: Optional[str] = Field(default=None, max_length=2000)
    # カートの中身（1〜MAX_ITEMS_PER_ORDER 行）
    items: list[CartItem] = Field(min_length=1, max_length=MAX_ITEMS_PER_ORDER)
    # Square の Web Payments SDK が発行したカードのトークン
    source_id: str = Field(min_length=1, max_length=512)
    # 購入画面が 1 回の購入ごとに作る UUID 文字列（任意）。同じ購入の押し直しで二重請求にしないための印。
    # 付いていなければ従来どおり（毎回新しいキーで決済する）。形式が不正なら 422
    checkout_id: Optional[str] = Field(default=None, max_length=64)

    @field_validator('checkout_id')
    @classmethod
    def _normalize_checkout_id(cls, v: Optional[str]) -> Optional[str]:
        """checkout_id を UUID として検証し、小文字ハイフン区切りの正規形にそろえる。

        Args:
            v: 入力された checkout_id（None なら未指定）

        Returns:
            正規形の UUID 文字列。未指定なら None

        Raises:
            ValueError: UUID として読めないとき（422 になる）
        """
        # 1. 未指定はそのまま通す
        if v is None:
            return None
        # 2. UUID として読めなければ不正（大文字・波括弧つきなどの表記ゆれは正規形にそろえる）
        try:
            return str(uuid.UUID(v))
        except (ValueError, AttributeError, TypeError):
            raise ValueError('checkout_id の形式が不正です')


class OrderStatusPatch(BaseModel):
    """管理画面から注文のステータスを変えるときの入力。"""

    # 新しいステータス
    status: OrderStatus
    # 配送会社（発送にするときだけ使う）
    carrier: Optional[str] = Field(default=None, max_length=50)
    # 追跡番号（発送にするときだけ使う）
    tracking_number: Optional[str] = Field(default=None, max_length=100)


class _PaymentUncertain(Exception):
    """決済されたかどうかを確定できないことを表す（お金が動いたかもしれない）。

    発生条件: 送信後の時間切れ・接続切断・5xx・応答の破損（JSON として読めない）・成功応答なのに支払い ID が不正・
    同じキーでの再送の接続失敗（ConnectTimeout）・先行する不明な試行のあとの未確定な 4xx 応答
    （PAYMENT_METHOD_ERROR 以外、または本文が読めないもの）。
    再送の有無は問わない（初回の 2xx で支払い ID が不正な場合は再送していない）。
    """


# 変数の内容: _IDEMPOTENCY_NAMESPACE: checkout_id から Square の idempotency_key を決定的に作るための固定の名前空間。
_IDEMPOTENCY_NAMESPACE = uuid.UUID('6f1c2b7e-3a54-4c1d-9b0e-2d8a5e7f4c10')


def _idem_key(checkout_id: Optional[str], purpose: str) -> str:
    """Square に渡す idempotency_key を作る。

    checkout_id があれば、(checkout_id, 用途) から uuid5 で決定的に作る。同じ購入の再送では同じキーになり、
    Square が元の結果を返すので二重にならない。用途（注文作成・決済・取り消し）ごとに別の値になる。
    checkout_id が無いときは従来どおり毎回新しい uuid4。

    Args:
        checkout_id: 購入ごとの UUID 文字列（None なら従来どおり）
        purpose: 用途を表す文字列（'order'・'payment'・'cancel'）

    Returns:
        idempotency_key の文字列
    """
    # 1. checkout_id が無ければ毎回新しいキー
    if not checkout_id:
        return str(uuid.uuid4())
    # 2. 有れば checkout_id と用途から決定的に作る
    return str(uuid.uuid5(_IDEMPOTENCY_NAMESPACE, f'{checkout_id}:{purpose}'))


def _has_error_code(data: object, code: str) -> bool:
    """Square の応答 JSON の errors の中に、指定のコードがあるかを返す。

    Args:
        data: 応答の JSON（辞書以外なら False）
        code: 探すエラーコード

    Returns:
        あれば True
    """
    # 1. errors が配列でなければ無い扱い
    errors = data.get('errors') if isinstance(data, dict) else None
    if not isinstance(errors, list):
        return False
    return any(isinstance(e, dict) and e.get('code') == code for e in errors)


def _is_unique_violation(e: BaseException) -> bool:
    """DB の例外が UNIQUE 制約違反（PostgreSQL の 23505）かを返す。

    Args:
        e: 保存時に起きた例外

    Returns:
        UNIQUE 違反なら True
    """
    # 1. postgrest の APIError は code に SQLSTATE が入る。念のため本文の duplicate key も見る
    return getattr(e, 'code', None) == '23505' or 'duplicate key' in str(e).lower()


def _find_order_by_checkout_id(checkout_id: str) -> Optional[dict]:
    """checkout_id が一致する保存済みの注文を探す。

    Args:
        checkout_id: 正規形の UUID 文字列

    Returns:
        注文の行（id を含む）。無ければ None
    """
    # 1. checkout_id で 1 件だけ引く
    rows = admin_supabase.table('orders').select('id').eq('checkout_id', checkout_id).limit(1).execute().data
    return rows[0] if rows else None


def _existing_order_response(existing: dict, body: 'OrderBody') -> dict:
    """保存済みの同じ checkout_id の注文について、明細が揃っていれば成功応答を返す。

    注文本体だけ保存されて明細（order_items）が無い状態は、成功扱いにすると明細の無い注文を見逃すので、
    管理者に CRITICAL で知らせて 500 にする。

    Args:
        existing: 既存の注文の行（id を含む）
        body: 今回の注文の入力（通知の宛名に使う）

    Returns:
        {'order_id': 既存の注文 ID}

    Raises:
        HTTPException(500): 明細が 1 件も無い、または明細の確認に失敗した場合
    """
    # 1. 明細を 1 件だけ引いて有無を確かめる（確認の失敗も「揃っていない」扱い）
    try:
        items = admin_supabase.table('order_items').select('id').eq('order_id', existing['id']).limit(1).execute().data
    except Exception as e:
        logger.error('既存の注文の明細の確認に失敗しました: %s', error_summary(e))
        items = None
    # 2. 明細があれば成功応答
    if items:
        return {'order_id': existing['id']}
    # 3. 無ければ管理者に知らせて 500
    logger.critical('同じ checkout_id の注文に明細がありません（注文 ID: %s）', existing['id'])
    _notify_admin_critical(
        '注文の明細欠落',
        '同じ購入の再送で、保存済みの注文に明細（order_items）が無いことを確認しました。成功扱いにしていません。\n\n'
        f'注文 ID: {existing["id"]}\n'
        f'顧客: {body.customer_name} <{body.customer_email}>\n\n'
        'Square の決済と注文の内容を確認し、手動で明細を補ってください。',
    )
    raise HTTPException(500, '注文の確認中にエラーが発生しました。お支払い済みの可能性があります。お問い合わせページよりご連絡ください。')


def _order_no(order_id: str) -> str:
    """注文 ID（UUID）から、メールや画面に出す短い注文番号を作る。

    Args:
        order_id: 注文の UUID

    Returns:
        UUID の最初の区切りを大文字にしたもの（例 '1A2B3C4D'）
    """
    # 1. 注文 ID（UUID）から、メールや画面に出す短い注文番号を作る。
    return order_id.split('-')[0].upper()


# Square の注文の商品名の最大文字数（Square の上限は 512）
_SQUARE_NAME_MAX = 512


def _is_card_declined(data: object) -> bool:
    """Square のエラー応答が、カード拒否など支払い方法の失敗（未決済と確定できるもの）か判定する。

    Args:
        data: 応答の JSON

    Returns:
        errors の先頭の category が PAYMENT_METHOD_ERROR なら True。それ以外は False
    """
    # 1. errors が空でないリストで、先頭が辞書であることを確かめる
    errors = data.get('errors') if isinstance(data, dict) else None
    if not isinstance(errors, list) or not errors or not isinstance(errors[0], dict):
        return False
    # 2. 先頭の category が支払い方法の失敗か
    return errors[0].get('category') == 'PAYMENT_METHOD_ERROR'


def _square_post(path: str, payload: dict, timeout_uncertain: bool, method: str = 'POST') -> tuple:
    """Square API へ送り、応答と JSON を返す。通信まわりの例外をここで分類し、結果不明のときは 1 回だけ再送する。

    再送は「送ったあとに結果が分からない」失敗（ReadTimeout などの Timeout・接続切断・応答が JSON として読めない）
    だけで、同じ payload（同じ idempotency_key）をそのまま送る。Square は同じキーなら元の結果を返すので二重にならない。
    接続を作れなかった失敗（ConnectTimeout）は送っていないので再送せずすぐ失敗にする。

    Args:
        path: Square のパス（例 '/v2/orders'）
        payload: 送る JSON（再送でも同じものを使う）
        timeout_uncertain: True なら、再送しても結果が分からないとき _PaymentUncertain にする（決済 API 用）。
            False なら 502 にする（まだ課金していない注文 API・取り消し用）。
        method: HTTP メソッド（'POST' か 'PUT'）。既定は 'POST'

    Returns:
        (応答オブジェクト, 応答 JSON) のタプル

    Raises:
        HTTPException(502): つながらない・結果不明のまま再送も失敗（timeout_uncertain=False）の場合
        _PaymentUncertain: 再送しても結果が分からない（timeout_uncertain=True）
    """
    # 変数の内容: _SEND_ATTEMPTS: 送る回数の上限（最初の 1 回 + 結果不明のときの再送 1 回）。
    _SEND_ATTEMPTS = 2
    # 変数の内容: last_error: 直近の「結果不明」の例外（先行する不明な試行があるかの目印。None なら無い）。
    last_error: Exception | None = None
    for attempt in range(_SEND_ATTEMPTS):
        # 1. Square に送る（認証ヘッダー・API バージョン・タイムアウトは共通の定数を使う）
        try:
            # 変数の内容: res: Square の応答。
            res = getattr(http, method.lower())(
                f'{_SQUARE_BASE}{path}',
                json=payload,
                headers={
                    'Authorization': f'Bearer {SQUARE_ACCESS_TOKEN}',
                    'Content-Type': 'application/json',
                    'Square-Version': _SQUARE_API_VERSION,
                },
                timeout=_SQUARE_TIMEOUT_SECONDS,
            )
        # 2. 例外の種類ごとに扱いを分ける
        # 変数の内容: e: except で捕捉した処理例外。
        except ConnectTimeout as e:
            # つながる前の時間切れなので、この試行は送っていない。再送しない。
            # ただし先行する試行が結果不明だった場合は、その試行が通っているかもしれないので不明のまま
            if last_error is not None and timeout_uncertain:
                logger.error('Square への再送が接続の時間切れになりました。先行する試行の結果は不明のままです (%s): %s', path, error_summary(e))
                raise _PaymentUncertain() from last_error
            logger.error('Square への接続が時間切れになりました (%s): %s', path, error_summary(e))
            raise HTTPException(502, '決済サービスにつながりませんでした。時間をおいて再度お試しください。')
        except RequestException as e:
            # 送ったあとに結果が分からない（時間切れ・接続切断）。同じキーで再送する
            last_error = e
            logger.error(
                'Square API の結果が分かりません (%s, %s 回目/%s): %s',
                path, attempt + 1, _SEND_ATTEMPTS, error_summary(e),
            )
            continue
        # 3. HTTP ステータスと本文の解析を分けて扱う（モックなどで数値でなければ 0 = 不明扱い）
        # 変数の内容: status: HTTP ステータス、data: 応答の JSON（読めなければ None）。
        status = res.status_code if isinstance(res.status_code, int) else 0
        try:
            data = res.json()
        except ValueError:
            data = None
            parsed = False
        else:
            parsed = True
        # 3-1. 5xx は Square 側の障害で、処理されたかどうか確定できない。結果不明として再送する
        if status >= 500:
            last_error = RuntimeError(f'Square returned {status}')
            logger.error('Square API が 5xx を返しました (%s, status=%s, %s 回目/%s)', path, status, attempt + 1, _SEND_ATTEMPTS)
            continue
        # 3-2. 本文が JSON として読めないとき
        if not parsed:
            if 400 <= status < 500 and last_error is None:
                # 4xx は Square が処理せず拒否したと確定できる（本文は読めなくてよい）。呼び出し側で固定文言の失敗にする
                return res, None
            # 2xx で本文が壊れている、または先行する不明な試行がある 4xx は、結果不明
            last_error = ValueError('Square response is not JSON')
            logger.error('Square API の応答が JSON として読めません (%s, status=%s, %s 回目/%s)', path, status, attempt + 1, _SEND_ATTEMPTS)
            continue
        # 3-3. 先行する不明な試行があるときの 4xx は、カード拒否（PAYMENT_METHOD_ERROR）と分かるものだけ確定失敗にする。
        #      429 などそれ以外は、先行試行が通っているかもしれないので不明のまま（再送は使い切るので最後は不明になる）
        if timeout_uncertain and last_error is not None and 400 <= status < 500 and not _is_card_declined(data):
            last_error = ValueError(f'Square returned undecided {status} after unknown attempt')
            logger.error('先行する不明な試行のあとの 4xx が確定失敗と判定できません (%s, status=%s)', path, status)
            continue
        return res, data
    # 3. 再送しても結果が分からない
    if timeout_uncertain:
        # お金が動いたかもしれないので、呼び出し側で在庫を戻さず管理者に知らせる
        raise _PaymentUncertain() from last_error
    raise HTTPException(502, '決済サービスでエラーが発生しました。時間をおいて再度お試しください。')


def _cancel_square_order(order_id: str, version: object, idempotency_key: Optional[str] = None) -> None:
    """決済しなかった Square の注文を取り消す（できたらする処理。失敗しても例外を出さない）。

    決済が確定的に失敗してお金が動いていないと分かっているときだけ呼ぶ。
    決済結果が不明（_PaymentUncertain）のときは呼ばない。

    Args:
        order_id: 取り消す Square の注文 ID
        version: 注文作成の応答に入っていた order.version（整数でなければ取り消しをやめる）
        idempotency_key: 取り消し用のキー（省略時は毎回新しい uuid4）

    Returns:
        なし。失敗はログ（ステータスとエラーコードのみ）に残すだけ。
    """
    # 1. version が無いと取り消せないので、何もせずログだけ残す
    if not isinstance(version, int) or isinstance(version, bool):
        logger.error('Square の注文の version が分からないため取り消せません')
        return
    # 2. 取り消しの PUT を送る（結果不明時の再送は _square_post に任せる）
    try:
        res, data = _square_post(
            f'/v2/orders/{order_id}',
            {
                'idempotency_key': idempotency_key or str(uuid.uuid4()),
                'order': {'location_id': SQUARE_LOCATION_ID, 'version': version, 'state': 'CANCELED'},
            },
            timeout_uncertain=False,
            method='PUT',
        )
        # 3. 失敗の応答はステータスとコードだけをログに残す
        if not res.ok or not isinstance(data, dict) or 'errors' in data:
            errs = data.get('errors') if isinstance(data, dict) else None
            codes = [e.get('code') for e in errs if isinstance(e, dict)] if isinstance(errs, list) else []
            logger.error('Square の注文の取り消しに失敗しました（status=%s, codes=%s）', res.status_code, codes)
    # 変数の内容: e: 取り消し中の例外（本来のエラーを優先するため握りつぶさず記録だけする）。
    except Exception as e:
        logger.error('Square の注文の取り消しで例外が起きました: %s', error_summary(e))


def _create_square_order(lines: list[tuple[str, int, int]], shipping_fee: int, total: int,
                         checkout_id: Optional[str] = None) -> tuple[str, Optional[int]]:
    """Square の注文 API で、商品明細と送料を分けた注文を作り、注文 ID と version を返す。

    Args:
        lines: 商品明細のリスト。各要素は (商品名, 税込単価（円）, 数量)
        shipping_fee: 送料（円）。0 のときは送料の行を付けない
        total: サーバー側で計算した合計額（円）。Square の合計と一致しなければ失敗にする
        checkout_id: 購入ごとの UUID（あれば注文作成・取り消しのキーを決定的にする）

    Returns:
        (Square の注文 ID, 注文の version) のタプル。version が応答に無ければ None

    Raises:
        HTTPException(502): 注文 API の失敗・時間切れ・接続エラー・応答の不正・金額の不一致
            （いずれもまだ決済していない。注文を作れていた場合は取り消しを試みる）
    """
    # 1. 商品明細を作る（税込価格なので taxes は付けない。商品名は Square の上限で切る）
    # 変数の内容: line_items: Square に渡す商品明細、order: Square に渡す注文本体。
    line_items = [
        {
            'name': (name or '商品')[:_SQUARE_NAME_MAX],
            'quantity': str(quantity),
            'base_price_money': {'amount': price, 'currency': 'JPY'},
        }
        for name, price, quantity in lines
    ]
    order: dict = {'location_id': SQUARE_LOCATION_ID, 'line_items': line_items}
    # 2. 送料があれば別の行（サービス料）にする。applied_money は Square が計算するので送らない
    if shipping_fee > 0:
        order['service_charges'] = [{
            'name': '送料',
            'amount_money': {'amount': shipping_fee, 'currency': 'JPY'},
            'calculation_phase': 'TOTAL_PHASE',
        }]
    # 3. 注文を作る（idempotency_key はここで 1 回だけ作り、結果不明のときの再送でも同じものを使う。
    #    時間切れもまだ課金していないので最終的に失敗なら 502）
    res, data = _square_post(
        '/v2/orders',
        {'idempotency_key': _idem_key(checkout_id, 'order'), 'order': order},
        timeout_uncertain=False,
    )
    # 4. 失敗の応答・形の違う応答は 502（Square の詳細は利用者に見せずログに残す）
    if not res.ok or not isinstance(data, dict) or 'errors' in data:
        # 変数の内容: codes: Square のエラーコード一覧（個人情報を含む detail は記録しない）。
        errs = data.get('errors') if isinstance(data, dict) else None
        codes = [e.get('code') for e in errs if isinstance(e, dict)] if isinstance(errs, list) else []
        logger.error('Square の注文 API が失敗を返しました（status=%s, codes=%s）', res.status_code, codes)
        # IDEMPOTENCY_KEY_REUSED は先の注文が別内容で作られている印。取り消しはせず（注文 ID が無い）502 にする
        raise HTTPException(502, '決済サービスでエラーが発生しました。時間をおいて再度お試しください。')
    # 4-1. 取り消しに必要な注文 ID と version を先に取り出す（合計額が読めなくても取り消せるように）
    # 変数の内容: order_obj: 応答の order、order_id: Square の注文 ID、version: 取り消しに使う注文の版。
    order_obj = data.get('order')
    order_id = order_obj.get('id') if isinstance(order_obj, dict) else None
    version = order_obj.get('version') if isinstance(order_obj, dict) else None
    has_order_id = isinstance(order_id, str) and bool(order_id.strip())
    try:
        # 変数の内容: square_total: Square が計算した合計額、square_currency: その通貨。
        square_total = order_obj['total_money']['amount']
        square_currency = order_obj['total_money'].get('currency')
    except (KeyError, TypeError, AttributeError) as e:
        logger.error('Square の注文 API の応答の形が想定と違います: %s', error_summary(e))
        # 作られてしまった注文は、ID と version が取れていれば取り消す
        if has_order_id:
            _cancel_square_order(order_id, version, _idem_key(checkout_id, 'cancel'))
        raise HTTPException(502, '決済サービスでエラーが発生しました。時間をおいて再度お試しください。')
    # 4-2. 決済前の検証: 注文 ID は空でない文字列、通貨は JPY、金額は整数（bool は除く）
    if (
        not has_order_id
        or square_currency != 'JPY'
        or not isinstance(square_total, int) or isinstance(square_total, bool)
    ):
        logger.error('Square の注文 API の応答の内容が不正です（通貨=%s）。決済を中止します', square_currency)
        # 注文 ID が読めるときだけ、作られてしまった注文を取り消す
        if has_order_id:
            _cancel_square_order(order_id, version, _idem_key(checkout_id, 'cancel'))
        raise HTTPException(502, '決済サービスでエラーが発生しました。時間をおいて再度お試しください。')
    # 5. 合計がサーバー側の計算と違えば決済せず、作った注文を取り消す
    if square_total != total:
        logger.error('Square の注文の合計額が一致しません（サーバー計算 %s、Square %s）。決済を中止します', total, square_total)
        _cancel_square_order(order_id, version, _idem_key(checkout_id, 'cancel'))
        raise HTTPException(502, '決済サービスでエラーが発生しました。時間をおいて再度お試しください。')
    return order_id, version


def _charge_square(source_id: str, amount_yen: int, order_id: str, checkout_id: Optional[str] = None) -> str:
    """Square API で、作成済みの注文を指定して決済を実行し、支払いIDを返す。

    Args:
        source_id: Squareが発行した支払いソースID（カードトークンなど）
        amount_yen: 決済金額（日本円）。注文の合計額と同じ値
        order_id: _create_square_order が返した Square の注文 ID
        checkout_id: 購入ごとの UUID（あれば決済のキーを決定的にする）

    Returns:
        Square が発行した支払いID（payment_id）

    Raises:
        HTTPException(402): Square API が決済の失敗を返した場合
        HTTPException(502): Square に接続できなかった場合（送っていないので決済はされていない）
        _PaymentUncertain: 送信後に結果が分からず、同じキーで再送しても分からない場合、または IDEMPOTENCY_KEY_REUSED の場合
            （応答の破損・接続切断・時間切れ。決済された可能性がある）
    """
    # 1. Square に決済を頼む。idempotency_key はこの呼び出しで 1 回だけ作り、
    #    _square_post が結果不明のときに同じキーで最大 1 回だけ再送する
    res, data = _square_post(
        '/v2/payments',
        {
            'idempotency_key': _idem_key(checkout_id, 'payment'),
            'source_id': source_id,
            'order_id': order_id,
            'amount_money': {'amount': amount_yen, 'currency': 'JPY'},
            'location_id': SQUARE_LOCATION_ID,
        },
        timeout_uncertain=True,
    )
    # 2. 確定失敗の判定は HTTP ステータス（4xx）で行う。Square の説明を 402 で返す（カードの拒否など、利用者向けの文言）。
    #    本文が読めない（data が None）ときは固定文言。2xx は errors キーがあっても 4xx ではないので次へ進む
    # 変数の内容: status: HTTP ステータス（数値でなければ 0）。
    status = res.status_code if isinstance(res.status_code, int) else 0
    if 400 <= status < 500:
        # 2-1. 同じキーで別の内容の決済が送られたことを示すコードは、先の決済でお金が動いたかもしれないので結果不明にする
        if _has_error_code(data, 'IDEMPOTENCY_KEY_REUSED'):
            logger.error('Square の決済が IDEMPOTENCY_KEY_REUSED を返しました。先の決済の結果が不明です')
            raise _PaymentUncertain()
        # 変数の内容: detail: 利用者へ返すエラー説明、errors: 発生したエラーの一覧。
        errors = data.get('errors', []) if isinstance(data, dict) else []
        first = errors[0] if isinstance(errors, list) and errors and isinstance(errors[0], dict) else {}
        detail = first.get('detail', '決済に失敗しました')
        raise HTTPException(402, detail)
    # 2-2. 2xx 以外（3xx など）で成功とも拒否とも確定できないものは結果不明
    if not res.ok:
        raise _PaymentUncertain()
    # 3. 成功応答なのに支払い ID が読めないときは、決済されたかもしれないので結果不明にする
    try:
        payment_id = data['payment']['id']
    except (KeyError, TypeError) as e:
        raise _PaymentUncertain() from e
    # 支払い ID が null・空文字・文字列以外のときも、決済済みかもしれないので結果不明にする
    if not isinstance(payment_id, str) or not payment_id.strip():
        raise _PaymentUncertain()
    return payment_id


def _rollback_stock(reserved: list[tuple[str, int]]) -> None:
    """在庫確保のロールバックを行い、確保した分の在庫を元に戻す。

    個々のロールバック失敗は CRITICAL ログを出力して処理を継続する。
    RPC が明示的に False を返した場合も、在庫を戻せなかった失敗として記録する。

    Args:
        reserved: ロールバック対象の (product_id, quantity) タプルのリスト

    Returns:
        なし。
    """
    # 1. 確保済み在庫を商品ごとに戻し、個別の失敗は記録して残りの復旧を続ける。
    # 変数の内容: pid: 在庫を戻す商品 ID、qty: その商品について元に戻す数量。
    for pid, qty in reserved:
        try:
            # 変数の内容: result: 在庫加算 RPC の実行結果。
            result = admin_supabase.rpc('increment_stock', {
                'p_product_id': pid,
                'p_quantity': qty,
            }).execute()
            # 2. RPC が明示的に False を返した場合は記録し、次の商品への補償を続ける。
            if result.data is False:
                logger.critical('在庫の戻しに失敗しました（商品 %s・数 %s）: increment_stock が False を返しました', pid, qty)
        # 変数の内容: e: except で捕捉した処理例外。
        except Exception as e:
            logger.critical('在庫の戻しに失敗しました（商品 %s・数 %s）: %s', pid, qty, error_summary(e))


def _notify_admin_critical(subject: str, text: str) -> None:
    """お金に関わる異常（課金済みなのに注文が無いなど）を管理者にメールで知らせる。

    RESEND_API_KEY または CONTACT_TO_EMAIL が未設定の場合は送らない（ログには呼び出し元で残す）。

    Args:
        subject: 件名（先頭に [ei8ht plants] CRITICAL: を付ける）
        text: 本文

    Returns:
        なし。
    """
    # 1. 通知先と送信キーがそろう場合だけ管理者へ送り、失敗は重大ログに記録する。
    if not (RESEND_API_KEY and CONTACT_TO_EMAIL):
        return
    try:
        send_mail(RESEND_API_KEY, {
            'from': SENDER,
            'to': [CONTACT_TO_EMAIL],
            'subject': f'[ei8ht plants] CRITICAL: {subject}',
            'text': text,
        })
    # 変数の内容: e: except で捕捉した処理例外。
    except Exception as e:
        logger.critical('CRITICAL の管理者通知の送信に失敗しました: %s', error_summary(e))


def _send_confirmation(order: dict, body: OrderBody, product_map: dict, payment_id: str) -> None:
    """購入者に注文確認メールを送信する。メール送信失敗は注文成立を妨げない。

    RESEND_API_KEY が未設定の場合は何もしない。テキストのメールなので HTML のエスケープは要らない。

    Args:
        order: 作成された注文レコード（id・subtotal・shipping_fee・total を含む）
        body: 注文リクエストボディ（顧客情報・商品リスト・配送先など）
        product_map: product_id をキーとする商品情報の辞書
        payment_id: Square が発行した支払いID

    Returns:
        なし。
    """
    if not RESEND_API_KEY:
        return
    try:
        # 1. 注文番号・商品の行・お届け先を作る
        # 変数の内容: order_no: 注文の照合番号、items_lines: メールに載せる商品明細、item: 明細にする注文商品、address_parts: 配送先住所の構成要素。
        order_no = _order_no(order['id'])
        items_lines = '\n'.join(
            f'  {product_map[item.product_id]["name"]} × {item.quantity}  '
            f'{fmt_yen(product_map[item.product_id]["price"] * item.quantity)}'
            for item in body.items
            if item.product_id in product_map
        )
        # 変数の内容: address_parts: 郵便番号・住所・建物名を順番に並べる配送先住所の要素。
        address_parts = [
            f'〒{body.postal_code}',
            f'{body.prefecture}{body.city}{body.address_line1}',
        ]
        if body.address_line2:
            address_parts.append(body.address_line2)
        # 変数の内容: address_text: 配送先住所をまとめた表示文字列、text: 生成または解析する本文。
        address_text = '\n'.join(address_parts)
        # 2. 本文を組み立てて送る
        text = (
            f'{body.customer_name} 様\n\n'
            'この度はei8ht plantsにてご注文いただきありがとうございます。\n'
            '以下の内容でご注文を承りました。\n\n'
            '─────────────────\n'
            f'【注文番号】  {order_no}\n'
            f'【取引番号】  {payment_id}\n\n'
            '【ご注文内容】\n'
            f'{items_lines}\n\n'
            f'  小計    {fmt_yen(order["subtotal"])}\n'
            f'  送料    {fmt_yen(order["shipping_fee"])}\n'
            f'  合計    {fmt_yen(order["total"])}（税込）\n\n'
            '【お届け先】\n'
            f'{address_text}\n'
            '─────────────────\n\n'
            '■ キャンセルについて\n'
            '決済完了後のキャンセル・返品はお承りしておりません。\n'
            '商品の不良・破損があった場合のみ、到着後7日以内にお問い合わせください。\n\n'
            '■ お問い合わせ\n'
            f'{SITE_ORIGIN}/official/contact\n'
            + NO_REPLY_NOTE
        )
        send_mail(RESEND_API_KEY, {
            'from': SENDER,
            'to': [body.customer_email],
            'subject': f'ご注文ありがとうございます（注文番号: {order_no}）| ei8ht plants',
            'text': text,
        })
    # 変数の内容: e: except で捕捉した処理例外。
    except Exception as e:
        logger.error('注文確認メールの送信に失敗しました: %s', error_summary(e))


def _notify_admin(order: dict, body: OrderBody, product_map: dict) -> None:
    """管理者に新規注文の通知メールを送信する。

    RESEND_API_KEY または CONTACT_TO_EMAIL が未設定の場合は何もしない。

    Args:
        order: 作成された注文レコード
        body: 注文リクエストボディ（顧客情報・商品リストなど）
        product_map: product_id をキーとする商品情報の辞書

    Returns:
        なし。
    """
    if not RESEND_API_KEY or not CONTACT_TO_EMAIL:
        return
    try:
        # 1. 注文番号と商品明細を含む管理者向けメールを組み立てて送る。
        # 変数の内容: order_no: 注文の照合番号、items_lines: 管理者メールに載せる商品明細、item: 明細にする注文商品。
        order_no = _order_no(order['id'])
        items_lines = '\n'.join(
            f'  {product_map[item.product_id]["name"]} × {item.quantity}'
            for item in body.items
            if item.product_id in product_map
        )
        # 変数の内容: text: 注文番号・顧客・配送先・商品をまとめた管理者向け通知本文。
        text = (
            f'新しい注文が入りました。\n\n'
            f'注文番号: {order_no}\n'
            f'合計: {fmt_yen(order["total"])}\n\n'
            f'お客様: {body.customer_name}（{body.customer_email}）\n'
            f'お届け先: {body.prefecture}{body.city}{body.address_line1}\n\n'
            f'【商品】\n{items_lines}\n\n'
            f'管理画面で確認してください: {SITE_ORIGIN}/admin'
        )
        # 2. 通知メールを送信し、失敗時は秘密情報を含めずエラーを記録する。
        send_mail(RESEND_API_KEY, {
            'from': SENDER,
            'to': [CONTACT_TO_EMAIL],
            'subject': f'[ei8ht plants] 新規注文 {order_no}',
            'text': text,
        })
    # 変数の内容: e: except で捕捉した処理例外。
    except Exception as e:
        logger.error('新規注文の管理者通知の送信に失敗しました: %s', error_summary(e))


def _load_products(body: OrderBody) -> dict[str, dict]:
    """カートの商品を読み、買えるか（存在・公開中・在庫）を確かめる。

    Args:
        body: 注文の入力

    Returns:
        product_id → 商品の行（id・name・price・stock・is_published）の dict

    Raises:
        HTTPException(404): 存在しない商品がある場合
        HTTPException(400): 非公開の商品がある場合
        HTTPException(409): 在庫が足りない商品がある場合（足りない商品をすべて並べる）
    """
    # 1. 商品をまとめて読む
    # 変数の内容: product_ids: 注文行の商品 ID、rows: DB から読んだ商品行、product_map: ID で商品行を引ける辞書。
    # 変数の内容: item: 商品 ID を取り出す注文商品。
    product_ids = [item.product_id for item in body.items]
    # UUID の形でない商品 ID が混ざると DB が 22P02 を返すので、存在しない商品と同じ 404 にする
    rows = execute_or_404(
        admin_supabase.table('products').select('id, name, price, stock, is_published').in_('id', product_ids),
        '商品が見つかりません',
    ).data or []
    product_map = {p['id']: p for p in rows}
    # 2. 存在しない・非公開の商品が無いか
    for item in body.items:
        # 変数の内容: p: 注文対象商品の在庫情報。
        p = product_map.get(item.product_id)
        if not p:
            raise HTTPException(404, '商品が見つかりません')
        if not p['is_published']:
            raise HTTPException(400, f'この商品は現在購入できません: {p["name"]}')
    # 3. 在庫が足りるか（全商品を一括確認し、不足商品を全て列挙）
    # 変数の内容: insufficient: 注文数が在庫を上回っている商品の名前。
    # 変数の内容: item: 在庫数を注文数と比較する注文商品。
    insufficient = [
        product_map[item.product_id]['name']
        for item in body.items
        if product_map.get(item.product_id, {}).get('stock', 0) < item.quantity
    ]
    if insufficient:
        raise HTTPException(409, '在庫が不足しています: ' + '、'.join(insufficient))
    return product_map


def _reserve_stock(body: OrderBody, product_map: dict[str, dict]) -> list[tuple[str, int]]:
    """在庫を DB の関数（decrement_stock）で 1 行ずつ確保する。途中で失敗したら確保した分を戻す。

    Args:
        body: 注文の入力
        product_map: product_id → 商品の行

    Returns:
        確保した (product_id, 数) のリスト（決済に失敗したときに戻すため）

    Raises:
        HTTPException(409): 他の注文と競合して在庫が足りなくなった場合
    """
    # 変数の内容: reserved: 確保済み在庫の一覧。
    reserved: list[tuple[str, int]] = []
    try:
        # 1. 商品ごとに DB 関数で在庫を減らし、確保済みの数量を記録する。
        # 変数の内容: item: 在庫を確保する注文商品。
        for item in body.items:
            # 変数の内容: ok: 処理の成功可否。
            ok = admin_supabase.rpc('decrement_stock', {
                'p_product_id': item.product_id,
                'p_quantity': item.quantity,
            }).execute().data
            if not ok:
                # 変数の内容: p: 注文対象商品の在庫情報。
                p = product_map[item.product_id]
                raise HTTPException(409, f'在庫が不足しています: {p["name"]}（他の注文と競合しました）')
            reserved.append((item.product_id, item.quantity))
    # 2. 途中で失敗したら、確保済みの在庫を戻して元の例外を送出する。
    except Exception:
        _rollback_stock(reserved)
        raise
    # 3. 成功時は決済失敗時に戻すための確保一覧を返す。
    return reserved


def _save_order(body: OrderBody, product_map: dict[str, dict], subtotal: int, shipping_fee: int, payment_id: str) -> dict:
    """支払い済みの注文と注文明細を保存する。

    Args:
        body: 注文の入力
        product_map: product_id → 商品の行
        subtotal: 商品の合計（円）
        shipping_fee: 送料（円）
        payment_id: Square の支払い ID（body.checkout_id があれば一緒に保存する）

    Returns:
        保存した注文の行

    Raises:
        Exception: 保存に失敗した場合（呼び出し元で CRITICAL として扱う）
    """
    # 1. 支払い済み注文の本体を保存し、生成された注文 ID を受け取る。
    # 変数の内容: order: DB に新規登録した注文レコード。
    # 変数の内容: row: 挿入する注文の列。checkout_id は指定があるときだけ含める（029 の適用前でも古い画面の注文が通るように）。
    row = {
        'customer_name': body.customer_name,
        'customer_email': body.customer_email,
        'customer_phone': body.customer_phone,
        'postal_code': body.postal_code,
        'prefecture': body.prefecture,
        'city': body.city,
        'address_line1': body.address_line1,
        'address_line2': body.address_line2,
        'note': body.note,
        'subtotal': subtotal,
        'shipping_fee': shipping_fee,
        'total': subtotal + shipping_fee,
        'status': 'paid',
        'square_payment_id': payment_id,
    }
    if body.checkout_id:
        # 購入ごとの UUID（UNIQUE なので同じ購入の二重保存は DB が拒否する）
        row['checkout_id'] = body.checkout_id
    order = admin_supabase.table('orders').insert(row).execute().data[0]
    # 2. 注文 ID と商品情報を対応付けた注文明細をまとめて保存する。
    # 変数の内容: item: 注文明細へ変換する注文内の商品 ID と数量。
    admin_supabase.table('order_items').insert([
        {
            'order_id': order['id'],
            'product_id': item.product_id,
            'product_name': product_map[item.product_id]['name'],
            'price': product_map[item.product_id]['price'],
            'quantity': item.quantity,
        }
        for item in body.items
    ]).execute()
    return order


@router.post('')
def create_order(body: OrderBody, request: Request) -> dict:
    """注文を作成する。在庫確保→Square決済→DB保存の順で処理し、各段階でロールバックを持つ。

    在庫は RPC によりアトミックに確保し、決済失敗時に返却する。
    DB書き込み失敗時は課金済みであることを管理者にメール通知する。

    Args:
        body: 注文情報（顧客情報・配送先・商品リスト・Squareトークンなど）
        request: 回数制限に使う送り元の IP を読むためのリクエスト

    Returns:
        {"order_id": "<uuid>"} の辞書

    Raises:
        HTTPException(400): 未対応の都道府県、または購入不可商品の場合
        HTTPException(402): Square 決済が失敗した場合
        HTTPException(404): 商品が存在しない場合
        HTTPException(409): 在庫不足または在庫競合の場合
        HTTPException(429): 同じ IP から短時間に送りすぎた場合
        HTTPException(500): Square 未設定、またはDB書き込み失敗の場合
        HTTPException(502): Square につながらない・応答が読めない・時間切れの場合
    """
    # 1. 回数制限と設定の確認
    order_limiter.check(client_ip(request))
    if not SQUARE_ACCESS_TOKEN:
        raise HTTPException(500, 'Square が設定されていません')
    # 変数の内容: shipping_fee: 注文に適用する送料。
    shipping_fee = RATES.get(body.prefecture)
    if shipping_fee is None:
        raise HTTPException(400, f'未対応の都道府県です: {body.prefecture}')
    # 1-1. 同じ checkout_id の注文が保存済みなら、決済も在庫確保もせず、その注文の成功応答を返す（押し直し対策）
    if body.checkout_id:
        # 変数の内容: existing: 保存済みの同じ購入の注文（無ければ None）。
        existing = _find_order_by_checkout_id(body.checkout_id)
        if existing:
            return _existing_order_response(existing, body)

    # 2. 商品の確認と在庫の確保
    # 変数の内容: product_map: 注文対象の商品情報、reserved: 決済失敗時に戻す在庫、subtotal: 商品小計、item: 小計へ加える注文商品、total: 送料を含む決済額。
    product_map = _load_products(body)
    reserved = _reserve_stock(body, product_map)
    subtotal = sum(product_map[item.product_id]['price'] * item.quantity for item in body.items)
    total = subtotal + shipping_fee

    # 3. Square 決済（失敗したら在庫を戻す。時間切れのときは決済された可能性があるので戻さない）
    # 変数の内容: square_order_id: 先に作った Square の注文 ID（作成前の失敗では None）。
    square_order_id = None
    try:
        # 変数の内容: payment_id: 決済サービスが返した支払い ID、square_order_id: 先に作った Square の注文 ID。
        # 3-1. 商品明細と送料を分けた注文を先に作る（失敗は未決済なので下の except で在庫を戻す）
        square_order_id, square_order_version = _create_square_order(
            [(product_map[i.product_id]['name'], product_map[i.product_id]['price'], i.quantity) for i in body.items],
            shipping_fee,
            total,
            body.checkout_id,
        )
        # 3-2. その注文を指定して決済する
        # 3-3. 決済が確定的に失敗した（402 など。お金は動いていない）ときは、作った注文を取り消してから元のエラーを返す。
        #      _PaymentUncertain は HTTPException ではないのでここでは取り消さない
        try:
            payment_id = _charge_square(body.source_id, total, square_order_id, body.checkout_id)
        except HTTPException:
            _cancel_square_order(square_order_id, square_order_version, _idem_key(body.checkout_id, 'cancel'))
            raise
    except _PaymentUncertain:
        logger.critical('決済結果不明（Square 注文 ID: %s、金額 %s）。決済されたか確認が必要です', square_order_id, total)
        _notify_admin_critical(
            '決済結果不明',
            'Square の決済の結果を確認できませんでした（時間切れ・接続切断・5xx・応答の破損・支払い ID の不正など。再送した場合は再送でも不明でした）。'
            '決済されている可能性があります。\n'
            '在庫は確保したまま（戻していません）、Square の注文も取り消していません。\n\n'
            f'Square 注文 ID: {square_order_id}\n'
            f'お客様: {body.customer_name} <{body.customer_email}>\n'
            f'金額: {fmt_yen(total)}\n\n'
            'Squareダッシュボードで決済の有無を確認し、決済されていれば手動で注文を処理、'
            'されていなければ在庫を戻してください。',
        )
        raise HTTPException(
            502,
            '決済の結果を確認できませんでした。二重のお支払いを防ぐため、再度ご注文される前にお問い合わせページよりご連絡ください。',
        )
    except Exception:
        _rollback_stock(reserved)
        raise

    # 4. 注文の保存（失敗したら課金済みなので管理者に知らせる）
    try:
        # 変数の内容: order: 決済後に DB へ保存した注文レコード。
        order = _save_order(body, product_map, subtotal, shipping_fee, payment_id)
    # 変数の内容: e: except で捕捉した処理例外。
    except Exception as e:
        # 4-1. checkout_id の UNIQUE 違反は、同時に同じ購入が 2 回送られた印。決済のキーが同じなので二重請求にはならない。
        #      この要求で確保した在庫を戻し、先に保存された注文の成功応答を返す
        if body.checkout_id and _is_unique_violation(e):
            logger.error('同じ checkout_id の注文が先に保存されていました。在庫を戻して既存の注文を返します')
            _rollback_stock(reserved)
            try:
                existing = _find_order_by_checkout_id(body.checkout_id)
            except Exception as e2:
                logger.error('既存の注文の取得に失敗しました: %s', error_summary(e2))
                existing = None
            if existing:
                return _existing_order_response(existing, body)
        logger.critical('決済は成功したが注文の保存に失敗しました（Square Payment ID: %s）: %s', payment_id, error_summary(e))
        _notify_admin_critical(
            '課金済み注文レコード作成失敗',
            f'課金が完了しましたが注文レコードの作成に失敗しました。\n\n'
            f'Square Payment ID: {payment_id}\n'
            f'顧客: {body.customer_name} <{body.customer_email}>\n'
            f'金額: {fmt_yen(total)}\n\n'
            f'Squareダッシュボードで確認し、手動で注文を処理してください。\n'
            f'エラー: {error_summary(e)}',
        )
        raise HTTPException(500, '注文処理中にエラーが発生しました。お支払いは完了しています。お問い合わせページよりご連絡ください。')

    # 5. 購入確認メールと管理者通知（失敗しても注文は成立）
    _send_confirmation(order, body, product_map, payment_id)
    _notify_admin(order, body, product_map)
    return {'order_id': order['id']}


@router.get('')
def list_orders(_=Depends(require_auth)) -> list[dict]:
    """全注文を新着順で返す（管理者のみ）。

    Returns:
        注文の行のリスト

    Args:
        _: 認証依存として注入される値（この関数では使用しません）。
    """
    # 1. 全注文を新着順で返す（管理者のみ）。
    return admin_supabase.table('orders').select('*').order('created_at', desc=True).execute().data


@router.get('/{order_id}')
def get_order(order_id: str, _=Depends(require_auth)) -> dict:
    """注文情報と注文明細を結合して返す（管理者のみ）。

    Args:
        order_id: 注文の ID
        _: 認証確認のために注入される値（この関数内では使用しません）。

    Returns:
        注文の行に 'items'（注文明細のリスト）を加えた dict

    Raises:
        HTTPException(404): 注文が存在しない場合
    """
    # 1. 指定 ID の注文本体を取得し、存在しなければ 404 にする。
    # 変数の内容: order: 検索で取得した注文レコード、items: 注文 ID に紐づく注文明細一覧。
    order = fetch_one_or_404(admin_supabase.table('orders').select('*').eq('id', order_id))
    # 2. 注文 ID に紐づく明細を取得し、注文本体へ付けて返す。
    items = admin_supabase.table('order_items').select('*').eq('order_id', order_id).execute().data
    return {**order, 'items': items}


def _send_shipping_notification(order: dict) -> None:
    """発送完了メールを購入者に送信する。配送会社と追跡番号が設定されていれば追跡URLも付記する。

    RESEND_API_KEY が未設定の場合は何もしない。

    Args:
        order: 注文レコード（customer_name・customer_email・carrier・tracking_number などを含む）

    Returns:
        なし。
    """
    if not RESEND_API_KEY:
        return
    try:
        # 1. お届け先と配送情報の行を作る
        # 変数の内容: order_no: 配送通知に記載する注文番号、address: 配送先の表示文字列。
        order_no = _order_no(order['id'])
        address = f"〒{order['postal_code']} {order['prefecture']}{order['city']}{order['address_line1']}"
        if order.get('address_line2'):
            address += f" {order['address_line2']}"
        # 変数の内容: carrier: 発送に使う配送会社、tracking_lines: 追跡情報のメール本文行、tracking_number: 配送会社の追跡番号。
        tracking_lines = ''
        carrier = order.get('carrier')
        tracking_number = order.get('tracking_number')
        if carrier or tracking_number:
            tracking_lines += '\n【配送情報】\n'
            if carrier:
                tracking_lines += f'  配送会社: {carrier}\n'
            if tracking_number:
                tracking_lines += f'  お問い合わせ番号: {tracking_number}\n'
                # 変数の内容: url_template: 配送会社の追跡 URL テンプレート。
                url_template = _CARRIER_TRACKING_URL.get(carrier or '')
                if url_template:
                    tracking_lines += f'  追跡URL: {url_template.format(tracking_number)}\n'
        # 2. 本文を組み立てて送る
        # 変数の内容: text: 配送先・追跡情報を含む発送通知の本文。
        text = (
            f"{order['customer_name']} 様\n\n"
            'ご注文の商品を発送いたしました。\n\n'
            '─────────────────\n'
            f'【注文番号】  {order_no}\n'
            f'【お届け先】\n{address}\n'
            f'【合計金額】  {fmt_yen(order["total"])}（税込・送料込）'
            f'{tracking_lines}'
            '─────────────────\n\n'
            '商品のお届けまでしばらくお待ちください。\n'
            'ご不明な点は下記よりお問い合わせください。\n\n'
            '■ お問い合わせ\n'
            f'{SITE_ORIGIN}/official/contact\n'
            + NO_REPLY_NOTE
        )
        send_mail(RESEND_API_KEY, {
            'from': SENDER,
            'to': [order['customer_email']],
            'subject': f'発送のお知らせ（注文番号: {order_no}）| ei8ht plants',
            'text': text,
        })
    # 変数の内容: e: except で捕捉した処理例外。
    except Exception as e:
        logger.error('発送のお知らせメールの送信に失敗しました: %s', error_summary(e))


@router.patch('/{order_id}')
def update_order_status(order_id: str, body: OrderStatusPatch, _=Depends(require_auth)) -> dict:
    """注文ステータスを更新し、shipped に変更した場合は発送通知メールを送信する（管理者のみ）。

    Args:
        order_id: 更新対象の注文ID
        body: 新しいステータス、および配送会社・追跡番号（shipped の場合のみ使用）
        _: 認証確認のために注入される値（この関数内では使用しません）。

    Returns:
        更新後の注文レコード

    Raises:
        HTTPException(404): 注文が存在しない場合
    """
    # 1. ステータスと、発送時だけ使う配送情報を更新内容にまとめる。
    # 変数の内容: patch: 注文行へ保存するステータス・配送会社・追跡番号。
    patch: dict = {'status': body.status}
    if body.status == 'shipped':
        if body.carrier is not None:
            patch['carrier'] = body.carrier
        if body.tracking_number is not None:
            patch['tracking_number'] = body.tracking_number
    # 2. 対象注文を更新し、存在しない ID は 404 にする。
    # 変数の内容: updated: 更新後の注文行。
    updated = first_or_404(execute_or_404(admin_supabase.table('orders').update(patch).eq('id', order_id)))
    # 3. 発送済みへの変更なら通知メールを送り、更新後の行を返す。
    if body.status == 'shipped':
        _send_shipping_notification(updated)
    return updated
