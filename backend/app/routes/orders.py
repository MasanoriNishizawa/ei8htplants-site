"""オンラインショップの注文の API。

公開: 注文の作成（在庫の確保 → Square の決済 → 注文の保存 → メール）
管理者: 注文一覧・注文の詳細・ステータスの変更（発送にしたら発送のお知らせメール）・
        注文のキャンセル（専用の POST /api/orders/{id}/cancel。DB 関数 order_cancel でポイントの取り消し・返却も行う）

ポイント（041）: checkout_id 付きの注文では、会員が points_to_use で 100 ポイント単位で使える。
在庫とポイントは DB 関数 attempt_reserve_v2 で一緒に確保し、決済の確定失敗では在庫と一緒に戻す（attempt_release_stock）。
Square の注文には商品の行ごとに按分した値引きを付け、送料には掛けない。

受け取り方法（OrderBody.delivery_method）は 3 種類。
- standard: 通常の発送。送料は送料表（shipping.py）から計算する
- combined（まとめて発送）: 決済時の送料は 0 円。発送後に、確定した着払い送料を POST /api/orders/{id}/cod-shipping-notification でメールで知らせる
- event（イベント受け取り）: 決済時の送料は 0 円。公開中で終了前のイベントを受け取り場所にし、引換番号（pickup_code。6 文字）を
  DB 関数 reserve_pickup_code（045）で重ならないように確保して注文に保存する。確保できなければ、在庫・決済に進まず 503

配達日・引渡日の記録（040）: 管理者が GET・PUT /api/orders/{id}/fulfillment-date で、記録の読み出しと追記（訂正の履歴を残す）をする。
更新の競合は DB 関数 record_order_fulfillment_date が版（revision）で検出する。

お金が動く処理なので、各段階で失敗したときの戻し方を決めている。
- 在庫の確保に失敗: 確保した分を戻して 409
- 決済が失敗した・Square につながらなかった: 確保した在庫を戻して 402 / 502
- 決済の応答を待つ間に時間切れ: 決済されている可能性があるので在庫は戻さず、管理者に CRITICAL の通知をして 502
- 決済後に注文の保存に失敗: 管理者に CRITICAL の通知をして 500
"""
import hashlib
import json
import logging
import re
import secrets
import time
import uuid
from datetime import date, datetime, timezone
from typing import Callable, Literal, Optional

import requests as http
from fastapi import APIRouter, Depends, Header, HTTPException, Request
from pydantic import BaseModel, EmailStr, Field, PrivateAttr, field_validator, model_validator
from requests.exceptions import ConnectTimeout, RequestException, Timeout

from ..auth import MEMBER_STATUS_UNAVAILABLE, order_member_or_none, order_member_status, require_auth
from ..config import (
    CONTACT_TO_EMAIL,
    NO_REPLY_NOTE,
    POINT_USE_UNIT,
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
from ..utils.dates import is_past_event, now_utc_iso as _now_iso
from ..utils.event_visibility import is_event_published
from ..utils.ids import is_uuid
from ..utils.formatting import fmt_yen
from ..utils.order_format import CARRIER_TRACKING_URL, order_no as _order_no, split_tracking_numbers
from .shipping import PUBLIC_UNAVAILABLE_MESSAGE, ShippingRatesUnavailable, SIZES, get_shipping_rates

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
# 1 回の注文の送料の合計の上限（円）。expected_shipping_fee の検証に使う。
# 1 件の運賃の上限（MAX_FEE）とは別。送料は個数ぶんの合計なので、1 件の上限では足りない
# （例: 沖縄へ 200 サイズ 12 個 = 106,320 円）。入力上限から導く理論上の最大は
# 50 行 × 99 個 × 1 件の運賃の上限 100,000 円（shipping.MAX_FEE）= 4.95 億円。
# 運賃表を上限いっぱいにした正当な表示額（例: 11 商品 × 99 個 × 100,000 円 = 1.089 億円）も通るよう、余裕を持たせて 10 億円にする。
MAX_ORDER_SHIPPING = 1_000_000_000
# 商品 1 個の価格の上限（円）。products.price は PostgreSQL の INTEGER なので、その最大値（2^31 - 1）
MAX_PRODUCT_PRICE = 2_147_483_647
# 1 回の注文の商品の小計の上限（円）。expected_subtotal の検証に使う。
# 入力上限から導く理論上の最大 = 50 行（MAX_ITEMS_PER_ORDER）× 99 個（MAX_QUANTITY_PER_ITEM）× 1 個の価格の上限
# （約 10.6 兆円。JavaScript の Number で正確に扱える 2^53 未満）。正当な表示額は必ずこの範囲に入る
MAX_ORDER_SUBTOTAL = MAX_ITEMS_PER_ORDER * MAX_QUANTITY_PER_ITEM * MAX_PRODUCT_PRICE
# 注文のステータス。paid=支払済・shipped=発送済・delivered=配達完了・cancelled=キャンセル
# （cancelled は PATCH では受け付けず 400 にする。キャンセルは専用の POST /api/orders/{id}/cancel で行う）
OrderStatus = Literal['paid', 'shipped', 'delivered', 'cancelled']
# 1 回の注文で指定できる使用ポイントの上限（orders.points_used は PostgreSQL の INTEGER なので、その最大値を 100 単位に切り下げた値）。
# 実際に使える量は、これとは別に残高と、受け取り方法・送料・小計から決まる上限（_max_points_for）で決まる
MAX_POINTS_TO_USE = 2_147_483_600
# 画面で見た合計（expected_total）の上限（円）。小計の上限 + 送料の上限
MAX_ORDER_TOTAL = MAX_ORDER_SUBTOTAL + MAX_ORDER_SHIPPING
# Square のカード決済で、ポイントを使ったあとに残す最小の決済額（円）。
# Square の JPY の最小額を説明書で確かめられなかったため、安全側の 100 円にしている（DB の attempt_reserve_v2 は 1 円以上を確かめる）。
# カードの請求は「0 円（全額ポイント払い）か、この額以上」にする（044。上限の式は _max_points_for）
SQUARE_MIN_CHARGE_JPY = 100
# 送料が 0 円のとき、商品代金の全額をポイントで払える受け取り方法（044）。通常発送（standard）は含めない
FREE_ORDER_DELIVERY_METHODS = ('event', 'combined')
# 通常の発送・まとめて発送で住所の 4 列のどれかが無い・空・空白だけのときの 422 の文言（住所の値は入れない）。
# pydantic の ValueError なので、応答の msg は「Value error, 」が前に付く
_ADDRESS_REQUIRED_MESSAGE = 'お届け先の住所（郵便番号・都道府県・市区町村・番地）を入力してください'

class CartItem(BaseModel):
    """カートの 1 行（商品と数）。"""

    # 商品の ID
    product_id: str = Field(max_length=64)
    # 買う数（1〜MAX_QUANTITY_PER_ITEM）
    quantity: int = Field(gt=0, le=MAX_QUANTITY_PER_ITEM)


class OrderBody(BaseModel):
    """注文の入力（購入者・お届け先・カート・Square のカードのトークン）。

    受け取り方法（delivery_method）は 3 種類。
    - standard: 通常の発送（既定）。送料は都道府県とサイズで決まる
    - combined: まとめて発送。送料は 0 円で注文し、発送後に確定した着払い送料をメールで知らせる
    - event: イベントでの受け取り。送料は 0 円で、event_id のイベントを受け取り場所にして引換番号を発行する
    ポイント（041）は points_to_use で 100 ポイント単位に使える。使えるのはログイン中の会員が checkout_id 付きで注文するときだけで、
    残高・スイッチ・上限は DB の値でサーバーが確かめる。
    """

    # 購入者の名前
    customer_name: str = Field(min_length=1, max_length=100)
    # 購入者のメールアドレス（注文確認・発送のお知らせの宛先）
    customer_email: EmailStr
    # 電話番号（任意）
    customer_phone: Optional[str] = Field(default=None, max_length=30)
    # 住所の 4 列（postal_code・prefecture・city・address_line1）は、型の上では既定値 '' の任意項目にしている。
    # 必須かどうかは受け取り方法で決まるので、_validate_delivery（model_validator）で検証済みの delivery_method を見て決める。
    # - standard・combined: 4 列とも必須（strip したあと空なら 422。空白だけも拒否）
    # - event: 住所は任意。入力された欄は strip した値を、入力されなかった欄は '' を保存する
    #   （DB の列は NOT NULL のままなので None ではなく空文字を保存する）
    # 郵便番号（standard・combined では必須。event では任意）
    postal_code: str = Field(default='', max_length=10)
    # 都道府県（standard では送料の表にあるもの。注文の処理で検証する。event では任意で、送料の表とは照合しない）
    prefecture: str = Field(default='', max_length=10)
    # 市区町村（standard・combined では必須。event では任意）
    city: str = Field(default='', max_length=100)
    # 番地（standard・combined では必須。event では任意）
    address_line1: str = Field(default='', max_length=200)
    # 建物名・部屋番号（どの受け取り方法でも任意）
    address_line2: Optional[str] = Field(default=None, max_length=200)
    # 備考（任意）
    note: Optional[str] = Field(default=None, max_length=2000)
    # カートの中身（1〜MAX_ITEMS_PER_ORDER 行）
    items: list[CartItem] = Field(min_length=1, max_length=MAX_ITEMS_PER_ORDER)
    # Square の Web Payments SDK が発行したカードのトークン（044 から任意）。
    # 全額ポイント払い（合計 0 円）の注文では送らなくてよい（送られても使わない）。
    # 合計が 1 円以上なのに無ければ、合計と expected_total の照合のあとで 400（_SOURCE_REQUIRED_MESSAGE）。
    # 0 円かどうかはサーバーが DB の価格から決める（画面から「0 円の注文」の印は受け取らない）
    source_id: Optional[str] = Field(default=None, min_length=1, max_length=512)
    # 購入画面が 1 回の購入ごとに作る UUID 文字列（任意）。同じ購入の押し直しで二重請求にしないための印。
    # 付いていなければ従来どおり（毎回新しいキーで決済する）。形式が不正なら 422
    checkout_id: Optional[str] = Field(default=None, max_length=64)
    # 購入画面に表示した送料（円、任意）。指定があってサーバーの計算と違えば、決済の前に 409 を返す。None なら照合しない
    expected_shipping_fee: Optional[int] = Field(default=None, ge=0, le=MAX_ORDER_SHIPPING, strict=True)
    # 購入画面に表示した商品の小計（円、任意）。指定があってサーバーが DB の価格から計算した小計と違えば、
    # 在庫の確保・決済の前に 409（code=price_changed）を返す。None なら照合しない（古い画面との互換）。
    # 範囲外（負・MAX_ORDER_SUBTOTAL 超え）や整数以外は 422
    expected_subtotal: Optional[int] = Field(default=None, ge=0, le=MAX_ORDER_SUBTOTAL, strict=True)
    # 使うポイント（任意。既定 0 = 使わない）。整数（strict）・0 以上・100 の倍数・上限 MAX_POINTS_TO_USE。外れたら 422。
    # 使えるのはログイン中の会員が checkout_id 付きで注文するときだけ（checkout_id の無い従来の流れで 1 以上なら 400）。
    # 残高・機能のスイッチ・使用の上限はサーバーが DB の値で確かめ、合わなければ 409（detail.code で理由を返す）
    points_to_use: int = Field(default=0, ge=0, le=MAX_POINTS_TO_USE, multiple_of=POINT_USE_UNIT, strict=True)
    # 購入画面で見た使用ポイント（任意）。指定があってサーバーの値（= points_to_use）と違えば 409（code=points_changed）
    expected_points_used: Optional[int] = Field(default=None, ge=0, le=MAX_POINTS_TO_USE, strict=True)
    # 購入画面で見た支払いの合計（円、任意。小計 - 使用ポイント + 送料）。指定があってサーバーの計算と違えば 409（code=total_changed）
    expected_total: Optional[int] = Field(default=None, ge=0, le=MAX_ORDER_TOTAL, strict=True)

    # 受け取り方法とイベント。イベント名・番号はサーバーが確定する。
    delivery_method: Literal['standard', 'combined', 'event'] = 'standard'
    # 受け取りイベントの ID（UUID 文字列。delivery_method が 'event' のときだけ必須、それ以外は指定できない）
    event_id: Optional[str] = Field(default=None, max_length=64)
    # 受け取りイベントの名前（入力ではなくサーバーが _resolve_shipping_fee で DB から確定して入れる。未確定は None）
    _event_name: Optional[str] = PrivateAttr(default=None)
    # イベント受け取りの引換番号（入力ではなくサーバーが _reserve_pickup_code で確保して入れる。未確保は None）。
    # 045 より前の注文の snapshot から戻したときは、以前の 16 文字の番号が入ることもある（形の検査はしない）
    _pickup_code: Optional[str] = PrivateAttr(default=None)

    @model_validator(mode='after')
    def _validate_delivery(self):
        """受け取り方法とイベント指定・住所の組み合わせを検証する。

        住所が必須かどうかは、検証済みの delivery_method だけで決める（event_id の有無では決めない）。
        イベント受け取りでは住所は任意。入力された住所の 4 列は strip した値に、入力されなかった欄は '' にそろえる。
        指紋（_checkout_fingerprint）はこの検証のあとで作るので、そろえた後の（保存する）値で作られる。

        Returns:
            検証した自分自身（イベント受け取りのときは event_id を正規形の UUID にそろえ、住所の 4 列を strip したもの）

        Raises:
            ValueError: イベント受け取りで event_id が無い・UUID でない、イベント受け取り以外で event_id が指定された、
                通常の発送・まとめて発送で住所の 4 列のどれかが無い・空・空白だけの場合（422 になる）。
                エラー文に住所の値は入れない
        """
        # 1. イベント受け取りなら event_id を UUID として確かめて正規形にし、住所をサーバー側で空にする。
        if self.delivery_method == 'event':
            if not self.event_id or not is_uuid(self.event_id):
                raise ValueError('イベントを選択してください')
            self.event_id = str(uuid.UUID(self.event_id))
            # 住所は任意。入力された欄は前後の空白を除いた値を保存し、入力されなかった欄（キー無し・空・空白だけ）は ''
            # になる（4 列は NOT NULL の列なので None は入れない。型が str なので None は 422 になる）。
            # 指紋（_checkout_fingerprint）はこの検証のあとの body.prefecture で作るので、保存する値と指紋が食い違わない。
            # 建物名（address_line2）は従来どおり任意で、そのまま保存する
            self.postal_code = self.postal_code.strip()
            self.prefecture = self.prefecture.strip()
            self.city = self.city.strip()
            self.address_line1 = self.address_line1.strip()
            return self
        # 2. イベント受け取り以外で event_id があれば不正にする。
        if self.event_id is not None:
            raise ValueError('イベント受け取り以外ではイベントを指定できません')
        # 3. 通常の発送・まとめて発送は住所の 4 列が必須。strip して空（空白だけを含む）なら 422 にする。
        #    保存する値は従来どおり入力のまま（strip した値には置き換えない）
        # 変数の内容: required_address: 必須の住所の 4 列の値（検証にだけ使い、エラー文には入れない）。
        required_address = (self.postal_code, self.prefecture, self.city, self.address_line1)
        if any(not value.strip() for value in required_address):
            raise ValueError(_ADDRESS_REQUIRED_MESSAGE)
        return self

    @field_validator('postal_code', 'prefecture', 'city', 'address_line1', mode='before')
    @classmethod
    def _address_null_to_empty(cls, v: object) -> object:
        """住所の 4 列に null が送られたら '' に読み替える（4 列は NOT NULL なので None を保存に流さない）。

        必須かどうかの判定は _validate_delivery で行うので、standard・combined で null を送ると、そこで 422 になる。

        Args:
            v: 入力された値

        Returns:
            None なら ''。それ以外は入力のまま（型と長さの検証はこのあと pydantic が行う）
        """
        # 1. None だけを '' にする
        return '' if v is None else v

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
        return _normalize_uuid_text(v)


def _normalize_uuid_text(v: str) -> str:
    """checkout_id の文字列を UUID として検証し、小文字ハイフン区切りの正規形にそろえる（OrderBody・RecoverBody で共用）。

    Args:
        v: 入力された checkout_id

    Returns:
        正規形の UUID 文字列

    Raises:
        ValueError: UUID として読めないとき（Pydantic の検証で 422 になる）
    """
    # 1. UUID として読めれば正規形の文字列にし、読めなければ不正
    try:
        return str(uuid.UUID(v))
    except (ValueError, AttributeError, TypeError):
        raise ValueError('checkout_id の形式が不正です')


class RecoverBody(BaseModel):
    """前回の注文の状況を確かめる窓口（POST /api/orders/recover）の入力。"""

    # 購入画面が 1 回の購入ごとに作った UUID 文字列（必須）。形式が不正なら 422
    checkout_id: str = Field(max_length=64)

    @field_validator('checkout_id')
    @classmethod
    def _normalize_checkout_id(cls, v: str) -> str:
        """checkout_id を UUID として検証し、正規形にそろえる。

        Args:
            v: 入力された checkout_id

        Returns:
            正規形の UUID 文字列

        Raises:
            ValueError: UUID として読めないとき（422 になる）
        """
        # 1. 共通の検証に任せる
        return _normalize_uuid_text(v)


# 追跡番号 1 件に使える文字（英数字とハイフン。1〜30 文字）
_TRACKING_NUMBER_RE = re.compile(r'[0-9A-Za-z-]{1,30}')


class OrderStatusPatch(BaseModel):
    """管理画面から注文のステータスを変えるときの入力。"""

    # 新しいステータス
    status: OrderStatus
    # 配送会社（発送にするときだけ使う）
    carrier: Optional[str] = Field(default=None, max_length=50)
    # 追跡番号（発送にするときだけ使う）
    tracking_number: Optional[str] = Field(default=None, max_length=100)
    # 追跡番号のリスト（複数口。荷物ごとに 1 件。最大 10 件・1 件 30 文字まで。tracking_number より優先する）
    #   送られてくるリストの長さにも上限を付ける（空欄を除く前のリスト。巨大な入力を受け取らない）
    tracking_numbers: Optional[list[str]] = Field(default=None, max_length=50)

    @field_validator('tracking_numbers')
    @classmethod
    def _clean_tracking_numbers(cls, v: Optional[list[str]]) -> Optional[list[str]]:
        """追跡番号のリストを整える（空白を除く・空を捨てる・重複をまとめる・件数と長さを確かめる）。

        Args:
            v: 入力された番号のリスト（None 可）

        Returns:
            整えた番号のリスト（None はそのまま）

        Raises:
            ValueError: 11 件以上、または 31 文字以上の番号があるとき（422 になる）
        """
        # 1. 未指定はそのまま
        if v is None:
            return None
        # 2. 前後の空白を除き、空を捨て、重複を順番を保ってまとめる
        cleaned = list(dict.fromkeys(x.strip() for x in v if isinstance(x, str) and x.strip()))
        # 3. 件数と長さを確かめる
        if len(cleaned) > 10:
            raise ValueError('追跡番号は 10 件までです')
        if any(len(x) > 30 for x in cleaned):
            raise ValueError('追跡番号は 1 件 30 文字までです')
        # 4. 使える文字を英数字とハイフンに限る（区切りのカンマ・読点・改行や、URL を崩す空白・&・# を中に持たせない）
        if any(not _TRACKING_NUMBER_RE.fullmatch(x) for x in cleaned):
            raise ValueError('追跡番号は英数字とハイフン（-）だけで入力してください')
        return cleaned


class CodShippingNotificationBody(BaseModel):
    """発送後に確定した着払い送料（円）。"""

    # 確定した着払い送料（円。0 以上 MAX_ORDER_SHIPPING 以下の整数。文字列・小数・真偽値は 422）
    fee: int = Field(ge=0, le=MAX_ORDER_SHIPPING, strict=True)


class FulfillmentDateBody(BaseModel):
    """管理者が確認した配達日または引渡日と、更新競合の確認情報。"""

    # 配達日または引渡日（YYYY-MM-DD 形式の文字列だけ受け付ける）
    date: date
    # 画面が最後に読んだ履歴の版（0 = まだ記録なし）。DB の最新の版と違えば 409 にして上書きを防ぐ
    expected_revision: int = Field(ge=0, le=2147483646, strict=True)
    # この操作の ID（UUID）。同じ操作の再送を DB が見分けて二重に記録しない
    operation_id: uuid.UUID
    # 訂正の理由（任意。500 文字まで）
    reason: Optional[str] = Field(default=None, max_length=500)

    @field_validator('date', mode='before')
    @classmethod
    def _date_string_only(cls, value: object) -> object:
        """日付を YYYY-MM-DD 形式の文字列だけに限定する。

        Args:
            value: 入力された日付の値（Pydantic が型変換する前のもの）

        Returns:
            形式が正しければ入力の文字列そのもの

        Raises:
            ValueError: 文字列でない・10 文字でない・実在しない日付・ゼロ埋めのない表記の場合（422 になる）
        """
        # 1. 文字列で 10 文字か、日付として読めるか、読み直した表記が入力と同じか（ゼロ埋めの有無）を確かめる。
        if not isinstance(value, str) or len(value) != 10:
            raise ValueError('日付を YYYY-MM-DD 形式で入力してください')
        try:
            parsed = date.fromisoformat(value)
        except ValueError:
            raise ValueError('日付を YYYY-MM-DD 形式で入力してください') from None
        if parsed.isoformat() != value:
            raise ValueError('日付を YYYY-MM-DD 形式で入力してください')
        return value


class _PaymentUncertain(Exception):
    """決済されたかどうかを確定できないことを表す（お金が動いたかもしれない）。

    発生条件: 送信後の時間切れ・接続切断・5xx・応答の破損（JSON として読めない）・成功応答なのに支払い ID が不正・
    同じキーでの再送の接続失敗（ConnectTimeout）・先行する不明な試行のあとの未確定な 4xx 応答
    （PAYMENT_METHOD_ERROR 以外、または本文が読めないもの）。
    再送の有無は問わない（初回の 2xx で支払い ID が不正な場合は再送していない）。
    """


# 変数の内容: _IDEMPOTENCY_NAMESPACE: checkout_id から Square の idempotency_key を決定的に作るための固定の名前空間。
_IDEMPOTENCY_NAMESPACE = uuid.UUID('6f1c2b7e-3a54-4c1d-9b0e-2d8a5e7f4c10')


def _idem_key(checkout_id: Optional[str], purpose: str, attempt_no: int = 1) -> str:
    """Square に渡す idempotency_key を作る。

    checkout_id があれば、(checkout_id, 用途) から uuid5 で決定的に作る。同じ購入の再送では同じキーになり、
    Square が元の結果を返すので二重にならない。用途（注文作成・決済・取り消し）ごとに別の値になる。
    checkout_id が無いときは従来どおり毎回新しい uuid4。

    Args:
        checkout_id: 購入ごとの UUID 文字列（None なら従来どおり）
        purpose: 用途を表す文字列（'order'・'payment'・'cancel'）
        attempt_no: 何回目の試行か。2 回目以降は別のキーになる（取り消した Square の注文を再利用しないため）。
            1 回目は従来と同じ値（030 より前に作られたキーと互換）

    Returns:
        idempotency_key の文字列
    """
    # 1. checkout_id が無ければ毎回新しいキー
    if not checkout_id:
        return str(uuid.uuid4())
    # 2. 有れば checkout_id と用途（と 2 回目以降は試行の番号）から決定的に作る
    suffix = f':{attempt_no}' if attempt_no > 1 else ''
    return str(uuid.uuid5(_IDEMPOTENCY_NAMESPACE, f'{checkout_id}:{purpose}{suffix}'))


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
        注文の行（id・prefecture）。無ければ None
    """
    # 1. checkout_id で 1 件だけ引く（内容の照合に使う prefecture・受け取り方法・使用ポイントも読む。points_used は 041 の列）
    rows = admin_supabase.table('orders').select('id, prefecture, delivery_method, event_id, points_used').eq('checkout_id', checkout_id).limit(1).execute().data
    return rows[0] if rows else None


def _existing_order_response(existing: dict, body: Optional['OrderBody'], expected_fingerprint: Optional[str] = None) -> dict:
    """保存済みの同じ checkout_id の注文について、明細が揃っていれば成功応答を返す。

    注文本体だけ保存されて明細（order_items）が無い状態は、成功扱いにすると明細の無い注文を見逃すので、
    管理者に CRITICAL で知らせて 500 にする。

    Args:
        existing: 既存の注文の行（id・prefecture を含む）
        body: 今回の注文の入力（通知の宛名に使う）。前回の注文の確認窓口（recover）からは購入者が分からないので None
            （通知の顧客欄は「不明」になる）
        expected_fingerprint: 今回の購入内容の指紋。渡すと、保存済みの明細・都道府県から作った指紋と照合し、
            違えば 409（別の購入者・別の内容に注文 ID を返さない）。商品が削除されて照合できない明細があるときは照合しない

    Returns:
        {'order_id': 既存の注文 ID}

    Raises:
        HTTPException(409): expected_fingerprint を渡し、保存済みの内容と合わない場合
        HTTPException(500): 明細が 1 件も無い、または明細の確認に失敗した場合
    """
    # 1. 明細を引いて有無を確かめる（確認の失敗も「揃っていない」扱い）
    try:
        items = admin_supabase.table('order_items').select('product_id, quantity').eq('order_id', existing['id']).limit(MAX_ITEMS_PER_ORDER).execute().data
    except Exception as e:
        logger.error('既存の注文の明細の確認に失敗しました: %s', error_summary(e))
        items = None
    # 2. 明細があれば、内容の照合（指定時）をして成功応答
    if items:
        # イベント受け取りの注文は prefecture が ''（空文字）で保存されるので、真偽ではなく「None でないか」で判定する
        # （空文字で照合を飛ばすと、同じ checkout_id で内容を変えた送信に既存の注文 ID を返してしまう）
        if expected_fingerprint and existing.get('prefecture') is not None and all(i.get('product_id') for i in items):
            # 保存済みの注文の使用ポイント（041 の列。無い・数でなければ 0 = 使っていない）も指紋に入れる
            stored_points = existing.get('points_used')
            if not isinstance(stored_points, int) or isinstance(stored_points, bool):
                stored_points = 0
            stored = _points_fingerprint(
                _delivery_fingerprint(_fingerprint_of([(i['product_id'], i['quantity']) for i in items], existing['prefecture']), existing.get('delivery_method') or 'standard', existing.get('event_id')),
                stored_points,
            )
            if stored != expected_fingerprint:
                raise HTTPException(409, _MISMATCH_MESSAGE)
        return {'order_id': existing['id']}
    # 3. 無ければ管理者に知らせて 500
    logger.critical('同じ checkout_id の注文に明細がありません（注文 ID: %s）', existing['id'])
    # 変数の内容: customer: 通知に載せる顧客の表示（入力が無い確認窓口からは「不明」）。
    customer = f'{body.customer_name} <{body.customer_email}>' if body is not None else '不明（注文 ID から確認してください）'
    _notify_admin_critical(
        '注文の明細欠落',
        '同じ購入の再送で、保存済みの注文に明細（order_items）が無いことを確認しました。成功扱いにしていません。\n\n'
        f'注文 ID: {existing["id"]}\n'
        f'顧客: {customer}\n\n'
        'Square の決済と注文の内容を確認し、手動で明細を補ってください。',
    )
    raise HTTPException(500, '注文の確認中にエラーが発生しました。お支払い済みの可能性があります。お問い合わせページよりご連絡ください。')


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
    # 4. 再送しても結果が分からない
    if timeout_uncertain:
        # お金が動いたかもしれないので、呼び出し側で在庫を戻さず管理者に知らせる
        raise _PaymentUncertain() from last_error
    raise HTTPException(502, '決済サービスでエラーが発生しました。時間をおいて再度お試しください。')


def _cancel_square_order(order_id: str, version: object, idempotency_key: Optional[str] = None) -> None:
    """決済しなかった Square の注文を取り消す（できたらする処理。失敗しても例外を出さない）。

    呼ぶのは、お金が動いていないと分かっているとき: 決済前の注文の検証エラー、決済が確定的に失敗したとき、
    結果不明からの復旧で注文を取得して OPEN・支払いなしと分かったとき。
    決済結果が不明（_PaymentUncertain）のまま呼ぶことはない。
    カード拒否など決済を試したあとは、注文の version が作成時から進んでいて VERSION_MISMATCH になる。
    その場合は注文を取得し直して、最新の version で 1 回だけやり直す（やり直すのは、最新の注文が OPEN で
    version が進み、有効な支払いの tender が無く、tenders の形も正常なときだけ）。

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
    # 変数の内容: current_version: 今回の取り消しに使う version、key: 今回の取り消しのキー、
    #   attempt: 何回目の送信か（0 始まり）、latest: 取り直した最新の注文、latest_version: その version。
    current_version = version
    key = idempotency_key or str(uuid.uuid4())
    # 2. 取り消しの PUT を送る。VERSION_MISMATCH のときだけ、最新の version を取得してもう 1 回送る
    for attempt in range(2):
        try:
            res, data = _square_post(
                f'/v2/orders/{order_id}',
                {
                    'idempotency_key': key,
                    'order': {'location_id': SQUARE_LOCATION_ID, 'version': current_version, 'state': 'CANCELED'},
                },
                timeout_uncertain=False,
                method='PUT',
            )
            # 3. 成功なら終わり
            if res.ok and isinstance(data, dict) and 'errors' not in data:
                return
            # 4. 失敗の応答はステータスとコードだけをログに残す
            errs = data.get('errors') if isinstance(data, dict) else None
            codes = [e.get('code') for e in errs if isinstance(e, dict)] if isinstance(errs, list) else []
            logger.error('Square の注文の取り消しに失敗しました（status=%s, codes=%s）', res.status_code, codes)
            # 5. VERSION_MISMATCH 以外、または 2 回目の失敗ならあきらめる
            if attempt == 1 or 'VERSION_MISMATCH' not in codes:
                return
            # 6. 最新の注文から version を取り直す（OPEN でなければ取り消す必要がないのでやめる）
            latest = _fetch_square_order(order_id)
            latest_version = latest.get('version') if isinstance(latest, dict) else None
            if (
                not isinstance(latest, dict)
                or latest.get('state') != 'OPEN'
                or not isinstance(latest_version, int) or isinstance(latest_version, bool)
                or latest_version == current_version
                # 有効な支払い（失敗した tender を除く）が付いた注文は取り消さない（呼び出し元の支払い照合に任せる）
                or _live_tenders(latest) is None or _live_tenders(latest)
            ):
                return
            current_version = latest_version
            # 同じキーで中身が違うと IDEMPOTENCY_KEY_REUSED になるので、version を含めた別のキーにする
            key = str(uuid.uuid5(uuid.NAMESPACE_OID, f'{key}:v{latest_version}'))
        # 変数の内容: e: 取り消し中の例外（本来のエラーを優先するため握りつぶさず記録だけする）。
        except Exception as e:
            logger.error('Square の注文の取り消しで例外が起きました: %s', error_summary(e))
            return


def _allocate_points_discount(line_totals: list[int], points_used: int) -> list[int]:
    """使ったポイント（円）を、商品の行ごとの金額（単価 × 数量）に按分する。

    各行の割り当ては floor(points_used × 行の金額 / 小計)。足りない端数は、切り捨てで落ちた端数の大きい行から
    1 円ずつ足す（同じなら前の行から）。合計は必ず points_used になり、どの行も行の金額を超えない
    （points_used <= 小計 なので、floor の値は行の金額以下。端数を足すのは floor < 正確な値の行だけなので超えない）。

    Args:
        line_totals: 商品の行ごとの金額（円。0 以上）
        points_used: 使ったポイント（円。0 以上で、line_totals の合計以下）

    Returns:
        行ごとの値引き額（円）のリスト（line_totals と同じ長さ）

    Raises:
        ValueError: points_used が負、または小計を超える場合（呼び出し側の検証漏れ。決済しない）
    """
    # 1. 小計を出し、範囲を確かめる
    subtotal = sum(line_totals)
    if points_used < 0 or points_used > subtotal:
        raise ValueError('使用ポイントが商品の小計を超えています')
    if points_used == 0:
        return [0 for _ in line_totals]
    # 2. 比例して切り捨てた割り当てと、落ちた端数（余り）を求める
    shares = [points_used * t // subtotal for t in line_totals]
    remainders = [points_used * t % subtotal for t in line_totals]
    # 3. 足りない分を、余りの大きい行から 1 円ずつ足す（同じ余りなら前の行を先にする）
    short = points_used - sum(shares)
    order = sorted(range(len(line_totals)), key=lambda i: (-remainders[i], i))
    for i in order[:short]:
        shares[i] += 1
    return shares


def _create_square_order(lines: list[tuple[str, int, int]], shipping_breakdown: dict[int, dict], total: int,
                         checkout_id: Optional[str] = None, attempt_no: int = 1,
                         points_used: int = 0) -> tuple[str, Optional[int]]:
    """Square の注文 API で、商品明細と送料を分けた注文を作り、注文 ID と version を返す。

    ポイントを使うとき（points_used > 0）は、商品の行ごとに按分した値引き（FIXED_AMOUNT・scope=LINE_ITEM）を
    その行だけに当てる（discounts と line_items[].applied_discounts）。送料（service_charges）には値引きを掛けない。
    1 つの値引きを 1 つの行にだけ当てるので、Square 側で複数の行への配り方が問題にならない。
    値引きの合計は必ず points_used になる（_allocate_points_discount）。Square が計算した合計（値引き後）が
    total と違えば、決済せずに注文を取り消して 502 にする（照合はそのまま効く）。

    Args:
        lines: 商品明細のリスト。各要素は (商品名, 税込単価（円）, 数量)
        shipping_breakdown: 送料の内訳 {発送サイズ: {"quantity": 個数の合計, "amount": 小計（円）}}。
            サイズごとに 1 行の送料にする。小計が 0 円のサイズは行を付けない
        total: サーバー側で計算した合計額（円。小計 - 使用ポイント + 送料）。Square の合計と一致しなければ失敗にする
        checkout_id: 購入ごとの UUID（あれば注文作成・取り消しのキーを決定的にする）
        attempt_no: 何回目の試行か（キーに含める）
        points_used: 使ったポイント（円。0 なら値引きを付けない＝従来と同じ注文）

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
    # 1-1. ポイントを使うときは、行ごとに按分した値引きを、その行だけに当てる（送料には掛けない）。
    #      値引きが 0 円になる行（単価 0 円・按分が 0）は値引きを付けない。値引きの uid は注文の中で一意なら何でもよい
    if points_used > 0:
        # 変数の内容: shares: 行ごとの値引き額、discounts: Square に渡す値引きの一覧。
        shares = _allocate_points_discount([price * quantity for _name, price, quantity in lines], points_used)
        discounts: list[dict] = []
        for index, share in enumerate(shares):
            if share <= 0:
                continue
            discount_uid = f'points-{index + 1}'
            discounts.append({
                'uid': discount_uid,
                'name': 'ポイント利用',
                'type': 'FIXED_AMOUNT',
                'amount_money': {'amount': share, 'currency': 'JPY'},
                'scope': 'LINE_ITEM',
            })
            # 行には値引きの参照（discount_uid）だけを付ける（必須の項目だけにして、Square の検証で弾かれる余地を減らす）
            line_items[index]['applied_discounts'] = [{'discount_uid': discount_uid}]
        order['discounts'] = discounts
    # 2. 送料はサイズごとに別の行（サービス料）にする（例「送料（80サイズ × 2個）」）。
    #    小計が 0 円のサイズは付けない。applied_money は Square が計算するので送らない
    # 変数の内容: charges: Square に渡す送料の行のリスト。
    charges = [
        {
            'name': f'送料（{size}サイズ × {shipping_breakdown[size]["quantity"]}個）',
            'amount_money': {'amount': shipping_breakdown[size]['amount'], 'currency': 'JPY'},
            'calculation_phase': 'TOTAL_PHASE',
        }
        for size in sorted(shipping_breakdown)
        if shipping_breakdown[size]['amount'] > 0
    ]
    if charges:
        order['service_charges'] = charges
    # 3. 注文を作る（idempotency_key はここで 1 回だけ作り、結果不明のときの再送でも同じものを使う。
    #    時間切れもまだ課金していないので最終的に失敗なら 502）
    res, data = _square_post(
        '/v2/orders',
        {'idempotency_key': _idem_key(checkout_id, 'order', attempt_no), 'order': order},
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
            _cancel_square_order(order_id, version, _idem_key(checkout_id, 'cancel', attempt_no))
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
            _cancel_square_order(order_id, version, _idem_key(checkout_id, 'cancel', attempt_no))
        raise HTTPException(502, '決済サービスでエラーが発生しました。時間をおいて再度お試しください。')
    # 5. 合計がサーバー側の計算と違えば決済せず、作った注文を取り消す
    if square_total != total:
        logger.error('Square の注文の合計額が一致しません（サーバー計算 %s、Square %s）。決済を中止します', total, square_total)
        _cancel_square_order(order_id, version, _idem_key(checkout_id, 'cancel', attempt_no))
        raise HTTPException(502, '決済サービスでエラーが発生しました。時間をおいて再度お試しください。')
    return order_id, version


def _charge_square(source_id: str, amount_yen: int, order_id: str, checkout_id: Optional[str] = None,
                   attempt_no: int = 1, require_completed: bool = False) -> str:
    """Square API で、作成済みの注文を指定して決済を実行し、支払いIDを返す。

    Args:
        source_id: Squareが発行した支払いソースID（カードトークンなど）
        amount_yen: 決済金額（日本円）。注文の合計額と同じ値
        order_id: _create_square_order が返した Square の注文 ID
        checkout_id: 購入ごとの UUID（あれば決済のキーを決定的にする）
        attempt_no: 何回目の試行か（キーに含める）
        require_completed: True なら、応答の payment.status が COMPLETED のときだけ成功とする
            （APPROVED・PENDING などは入金済みとは限らないので結果不明にする。checkout_id 付きの流れで使う）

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
            'idempotency_key': _idem_key(checkout_id, 'payment', attempt_no),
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
    # 4. 入金済みの確認を求められたときは、支払いの状態が COMPLETED でなければ結果不明にする
    if require_completed and data['payment'].get('status') != 'COMPLETED':
        logger.error('Square の決済の状態が COMPLETED ではありません（status=%s）。結果不明として扱います', data['payment'].get('status'))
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
        except Exception as e:
            logger.critical('在庫の戻しに失敗しました（商品 %s・数 %s）: %s', pid, qty, error_summary(e))


def _points_note(points_used: object) -> str:
    """管理者への CRITICAL 通知に入れる「ポイント使用あり（n pt）」の行を作る。

    決済済みなのに注文を保存できない・結果不明のとき、ポイントを確保中（held）の試行は在庫と一緒に
    ポイントも口座から減らしたままなので、手作業で決着させるときに見落とさないよう本文に書く。

    Args:
        points_used: 使ったポイント（整数でない・0 以下なら使っていない扱い）

    Returns:
        使っていれば「ポイント使用あり（n pt）」と案内の行（末尾に改行）。使っていなければ空文字
    """
    # 1. 整数（bool を除く）で 1 以上のときだけ行を作る
    if not isinstance(points_used, int) or isinstance(points_used, bool) or points_used <= 0:
        return ''
    return (f'ポイント使用あり（{points_used} pt）\n'
            'ポイントの状態（確保中か戻し済みか）は checkout_attempts.point_state で確かめてください。'
            '確保中のままなら口座から減らしたままです。決着のさせ方は手順書（attempt_settle_charged_points など）を確認してください。\n')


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
    except Exception as e:
        logger.critical('CRITICAL の管理者通知の送信に失敗しました: %s', error_summary(e))


def _send_confirmation(order: dict, body: OrderBody, product_map: dict, payment_id: str) -> None:
    """購入者に注文確認メールを送信する。メール送信失敗は注文成立を妨げない。

    RESEND_API_KEY が未設定の場合は何もしない。テキストのメールなので HTML のエスケープは要らない。

    Args:
        order: 作成された注文レコード（id・subtotal・shipping_fee・total を含む）
        body: 注文リクエストボディ（顧客情報・商品リスト・配送先など）
        product_map: product_id をキーとする商品情報の辞書
        payment_id: Square が発行した支払いID。全額ポイント払い（カードの決済なし）の注文では空文字

    Returns:
        なし。
    """
    if not RESEND_API_KEY:
        return
    try:
        # 0. 取引番号の表示。カードの決済が無い（支払い ID が空）注文は「カード決済なし（ポイントで全額）」と書く（044）
        # 変数の内容: payment_text: メールの【取引番号】の欄に出す文字列。
        payment_text = payment_id or 'カード決済なし（ポイントで全額）'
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
        # イベント受け取りでは住所が任意（'' のことがある）。下の 2. で event のときは住所の文字列を本文に使わない
        address_parts = [
            f'〒{body.postal_code}',
            f'{body.prefecture}{body.city}{body.address_line1}',
        ]
        if body.address_line2:
            address_parts.append(body.address_line2)
        # 変数の内容: address_text: 配送先住所をまとめた表示文字列、text: 生成または解析する本文。
        address_text = '\n'.join(address_parts)
        # 2. 受け取り方法に応じた案内を組み立てる。
        if body.delivery_method == 'event':
            delivery_text = f'【受け取りイベント】  {body._event_name}\n【引換番号】  {body._pickup_code}\n当日は引換番号をご提示ください。\n'
        elif body.delivery_method == 'combined':
            delivery_text = f'【お届け先】\n{address_text}\n準備ができ次第、ヤマト運輸の着払いで発送し、発送後に送料をお知らせします。\n'
        else:
            delivery_text = f'【お届け先】\n{address_text}\n'
        # 3. 本文を組み立てて送る。
        text = (
            f'{body.customer_name} 様\n\n'
            'この度はei8ht plantsにてご注文いただきありがとうございます。\n'
            '以下の内容でご注文を承りました。\n\n'
            '─────────────────\n'
            f'【注文番号】  {order_no}\n'
            f'【取引番号】  {payment_text}\n\n'
            '【ご注文内容】\n'
            f'{items_lines}\n\n'
            f'  小計    {fmt_yen(order["subtotal"])}\n'
            + (f'  ポイント利用  -{fmt_yen(order["points_used"])}\n' if order.get('points_used') else '')
            + f'  送料    {fmt_yen(order["shipping_fee"])}\n'
            f'  合計    {fmt_yen(order["total"])}（税込）\n\n'
            f'{delivery_text}'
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
        # 変数の内容: delivery_line: お届け先の行。イベント受け取りで住所の 4 列がすべて空なら「なし（イベント受け取り）」、
        # 住所が入力されていれば（event でも）通常の「お届け先: …」と書く。
        has_address = any((body.postal_code, body.prefecture, body.city, body.address_line1))
        if body.delivery_method == 'event' and not has_address:
            delivery_line = 'お届け先: なし（イベント受け取り）\n\n'
        else:
            delivery_line = f'お届け先: {body.prefecture}{body.city}{body.address_line1}\n\n'
        # 変数の内容: text: 注文番号・顧客・配送先・商品をまとめた管理者向け通知本文。
        text = (
            f'新しい注文が入りました。\n\n'
            f'注文番号: {order_no}\n'
            f'合計: {fmt_yen(order["total"])}\n'
            + (f'ポイント利用: {order["points_used"]} pt\n' if order.get('points_used') else '')
            # 全額ポイント払い（合計 0 円）の注文は、カードの決済が無いことを書く（044）
            + ('支払い: ポイントのみ（カード決済なし）\n' if order.get('total') == 0 else '')
            + '\n'
            f'お客様: {body.customer_name}（{body.customer_email}）\n'
            + delivery_line
            + f'【商品】\n{items_lines}\n\n'
            f'管理画面で確認してください: {SITE_ORIGIN}/admin'
        )
        # 2. 通知メールを送信し、失敗時は秘密情報を含めずエラーを記録する。
        send_mail(RESEND_API_KEY, {
            'from': SENDER,
            'to': [CONTACT_TO_EMAIL],
            'subject': f'[ei8ht plants] 新規注文 {order_no}',
            'text': text,
        })
    except Exception as e:
        logger.error('新規注文の管理者通知の送信に失敗しました: %s', error_summary(e))


def _load_products(body: OrderBody) -> dict[str, dict]:
    """カートの商品を読み、買えるか（存在・公開中・在庫）を確かめる。

    Args:
        body: 注文の入力

    Returns:
        product_id → 商品の行（id・name・price・stock・is_published・shipping_size）の dict

    Raises:
        HTTPException(404): 存在しない商品がある場合
        HTTPException(400): 非公開の商品がある場合
        HTTPException(409): 在庫が足りない商品がある場合（足りない商品をすべて並べる）
        HTTPException(503): 商品を読み込めない場合（列が無い・接続障害など。決済を始めない）
    """
    # 1. 商品をまとめて読む（送料を計算し直すため shipping_size も読む）
    # 変数の内容: product_ids: 注文行の商品 ID、rows: DB から読んだ商品行、product_map: ID で商品行を引ける辞書。
    # 変数の内容: item: 商品 ID を取り出す注文商品。
    product_ids = [item.product_id for item in body.items]
    # UUID の形でない商品 ID が混ざると DB が 22P02 を返すので、存在しない商品と同じ 404 にする
    try:
        rows = execute_or_404(
            admin_supabase.table('products').select('id, name, price, stock, is_published, shipping_size').in_('id', product_ids),
            '商品が見つかりません',
        ).data or []
    except HTTPException:
        raise
    except Exception as e:
        # 「見つからない」以外の読み込み失敗は 500 にせず、決済を始めない 503 にする
        logger.error('商品を読み込めませんでした: %s', type(e).__name__)
        raise HTTPException(503, PUBLIC_UNAVAILABLE_MESSAGE)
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
        **_delivery_columns(body),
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


# 変数の内容: _ATTEMPT_PROCESSING_TTL_SECONDS: status='processing' をまだ処理中とみなす秒数。これを過ぎたものは結果不明（uncertain）とみなす。
_ATTEMPT_PROCESSING_TTL_SECONDS = 300
# 変数の内容: _ATTEMPT_DB_ERROR_MESSAGE: checkout_attempts・在庫の DB 関数・旧注文の照会に失敗したときの 500 の文言。
#   新しい購入では決済の前に止まるのでお金は動かない。ただし再送時の照会（_resolve_attempt）でも使うため、
#   前の試行で課金済みの可能性がある分岐でも返ることがある（そのときは状態を変えず、再送で続きから確認できる）。
_ATTEMPT_DB_ERROR_MESSAGE = '注文の受付に失敗しました。時間をおいて再度お試しください。'
# 変数の内容: _BUSY_MESSAGE: 同じ購入の処理が続いている・競合したときの 429 の文言。
_BUSY_MESSAGE = '前の処理が続いています。少し待ってからご確認ください。'
# 変数の内容: _MISMATCH_MESSAGE: 同じ checkout_id が別の購入内容（商品・数量・都道府県）に使われたときの 409 の固定文言。注文番号は含めない。
_MISMATCH_MESSAGE = 'この購入手続きは別の内容で行われています。ページを再読み込みして、もう一度最初からお試しください。'
# 変数の内容: _PAID_SAVE_ERROR_MESSAGE: 決済は成功したが注文の保存に失敗したときの 500 の文言。
_PAID_SAVE_ERROR_MESSAGE = '注文処理中にエラーが発生しました。お支払いは完了しています。お問い合わせページよりご連絡ください。'
# 変数の内容: _SQUARE_ERROR_MESSAGE: Square の処理に失敗したとき（決済の前）の 502 の文言。
_SQUARE_ERROR_MESSAGE = '決済サービスでエラーが発生しました。時間をおいて再度お試しください。'


def _fingerprint_of(pairs: list[tuple[str, int]], prefecture: str) -> str:
    """商品 ID と数量の組・都道府県から、購入内容の指紋（sha256）を作る。

    Args:
        pairs: (商品 ID, 数量) の一覧（並び順は問わない。商品 ID は小文字にそろえる）
        prefecture: 都道府県

    Returns:
        sha256 の 16 進文字列（64 文字）
    """
    # 1. 商品 ID（小文字）の順にそろえる（カートの並び順や表記ゆれが違っても同じ指紋になる）
    items = sorted((str(pid).lower(), int(qty)) for pid, qty in pairs)
    # 2. 都道府県とまとめて JSON にしてハッシュする。メールアドレスは含めない
    #    （連絡先を直した再送を別の購入として二重に決済しないため。最初に送った連絡先・お届け先で保存する）
    material = json.dumps({'items': items, 'prefecture': prefecture}, ensure_ascii=False, sort_keys=True, separators=(',', ':'))
    return hashlib.sha256(material.encode('utf-8')).hexdigest()


def _delivery_fingerprint(base: str, method: str, event_id: Optional[str]) -> str:
    """通常配送の旧指紋を保ち、他の受け取り方法とイベントを照合する。

    Args:
        base: 購入内容の指紋（_checkout_fingerprint の値）
        method: 受け取り方法（'standard'・'combined'・'event'）
        event_id: 受け取りイベントの ID（イベント受け取り以外は None）

    Returns:
        通常配送（standard）なら base そのまま（既存の注文の指紋と変わらない）。それ以外は base・受け取り方法・イベント ID を含めた sha256 の 16 進文字列
    """
    # 1. 通常配送は旧指紋のまま返し、既に保存された注文の再送と照合できるようにする。
    if method == 'standard':
        return base
    # 2. まとめて発送・イベント受け取りは、受け取り方法とイベントを含めてハッシュし、別の購入として区別する。
    value = json.dumps([base, method, event_id], ensure_ascii=False, separators=(',', ':'))
    return hashlib.sha256(value.encode('utf-8')).hexdigest()


def _checkout_fingerprint(body: 'OrderBody') -> str:
    """注文の入力から購入内容の指紋を作る（商品 ID と数量を商品 ID 順にそろえたもの + 都道府県）。

    Args:
        body: 注文の入力

    Returns:
        sha256 の 16 進文字列（64 文字）
    """
    # 1. カートの各行から (商品 ID, 数量) を取り出して指紋にする
    # 2. 使うポイントがあれば指紋に混ぜる（0 のときは従来の指紋のまま。同じ checkout_id で使用ポイントを変えると 409 になる）
    base = _delivery_fingerprint(_fingerprint_of([(item.product_id, item.quantity) for item in body.items], body.prefecture), body.delivery_method, body.event_id)
    return _points_fingerprint(base, body.points_to_use)


def _points_fingerprint(base: str, points_used: int) -> str:
    """購入内容の指紋に、使うポイントを混ぜる。0 のときは base をそのまま返す（ポイント機能より前の指紋と同じ）。

    Args:
        base: 商品・数量・都道府県・受け取り方法から作った指紋
        points_used: 使うポイント（0 なら混ぜない）

    Returns:
        sha256 の 16 進文字列（64 文字）
    """
    # 1. 使わない注文は従来の指紋のまま（既存の試行・注文と照合できるように）
    if not points_used:
        return base
    # 2. 使う注文は [base, 'points', 使用ポイント] を JSON にしてハッシュする
    value = json.dumps([base, 'points', int(points_used)], ensure_ascii=False, separators=(',', ':'))
    return hashlib.sha256(value.encode('utf-8')).hexdigest()


def _is_recent(updated_at: object) -> bool:
    """updated_at が 5 分以内（処理が続いているとみなせる）かを返す。読めない値は古い扱い。

    Args:
        updated_at: checkout_attempts.updated_at（ISO 形式の文字列）

    Returns:
        5 分以内なら True。読めない・5 分を過ぎているなら False
    """
    # 1. 文字列を時刻に直す（読めなければ古い扱い。古い扱いは照会に進むだけで安全）
    try:
        ts = datetime.fromisoformat(str(updated_at).replace('Z', '+00:00'))
    except ValueError:
        return False
    if ts.tzinfo is None:
        ts = ts.replace(tzinfo=timezone.utc)
    # 2. 現在との差が 5 分以内か
    return (datetime.now(timezone.utc) - ts).total_seconds() <= _ATTEMPT_PROCESSING_TTL_SECONDS


def _lookup_legacy_order(body: 'OrderBody', fingerprint: str) -> Optional[dict]:
    """orders.checkout_id が一致する保存済みの注文（030 より前の注文、または完了済みの注文）を照会し、あれば成功応答を返す。

    照会がエラーのときは、決済に進まず 500 にする（照会できないまま新しい決済キーを発行すると二重請求になりうる。
    030 だけ適用して 029 が無い場合もここで 500 になる）。見つかった注文は、保存済みの購入内容と今回の内容を
    照合してから返す（別の購入者に注文 ID を返さない）。

    Args:
        body: 注文の入力
        fingerprint: 今回の購入内容の指紋

    Returns:
        見つかって内容が一致すれば {'order_id': ...}。注文が無ければ None

    Raises:
        HTTPException(409): 保存済みの注文の内容が今回と違う場合
        HTTPException(500): 照会に失敗した場合、または明細が無い場合
    """
    # 1. orders を引く（失敗は決済に進まず 500）
    try:
        existing = _find_order_by_checkout_id(body.checkout_id)
    except Exception as e:
        logger.error('旧注文の照会に失敗しました: %s', error_summary(e))
        raise HTTPException(500, _ATTEMPT_DB_ERROR_MESSAGE)
    if not existing:
        return None
    # 2. 明細の有無と内容の照合をして返す
    return _existing_order_response(existing, body, fingerprint)


def _attempt_insert(checkout_id: str, fingerprint: str) -> bool:
    """checkout_attempts に新しい試行（attempt_no=1・processing）を挿入する。

    Args:
        checkout_id: 購入ごとの UUID（主キー）
        fingerprint: 購入内容の指紋

    Returns:
        挿入できたら True。主キーが重複していれば False（既存の行を読んで分岐する）

    Raises:
        HTTPException(500): 重複以外の DB エラー（表が無いなど）。決済の前なのでお金は動かない
    """
    # 1. 挿入し、主キー重複だけを False で返す
    try:
        admin_supabase.table('checkout_attempts').insert({
            'checkout_id': checkout_id,
            'fingerprint': fingerprint,
            'attempt_no': 1,
            'status': 'processing',
        }).execute()
        return True
    except Exception as e:
        if _is_unique_violation(e):
            return False
        # 2. それ以外は決済に進まず 500
        logger.error('checkout_attempts への挿入に失敗しました: %s', error_summary(e))
        raise HTTPException(500, _ATTEMPT_DB_ERROR_MESSAGE)


def _attempt_get(checkout_id: str) -> Optional[dict]:
    """checkout_attempts の行を 1 件読む。

    Args:
        checkout_id: 購入ごとの UUID

    Returns:
        行の辞書。無ければ None

    Raises:
        HTTPException(500): DB エラー（決済の前なのでお金は動かない）
    """
    # 1. 主キーで 1 件引く
    try:
        rows = admin_supabase.table('checkout_attempts').select('*').eq('checkout_id', checkout_id).limit(1).execute().data
    except Exception as e:
        logger.error('checkout_attempts の読み取りに失敗しました: %s', error_summary(e))
        raise HTTPException(500, _ATTEMPT_DB_ERROR_MESSAGE)
    return rows[0] if rows else None


def _attempt_advance(checkout_id: str, attempt_no: int, reason: str) -> Optional[int]:
    """DB 関数 attempt_advance で、次の試行に進める（在庫の返却・attempt_no+1・状態の初期化を 1 トランザクションで行う）。

    行ロック下で、試行番号・status（processing / uncertain / failed）・理由の条件を確かめるので、同時に来た要求のうち
    1 つだけが進める。理由 'no_square_order' は、Square 注文 ID が NULL のままであることも行ロック下で確かめる
    （元の要求が ID を保存した直後に、再送が別のキーで決済に進まない）。

    Args:
        checkout_id: 購入ごとの UUID
        attempt_no: 今（古い）の試行の番号
        reason: 進める理由。'no_square_order'（決済は送られていない）・'square_canceled'（Square の注文の取り消しと
            支払いなしを呼び出し側が確認済み）・'failed'（status が failed の再開）

    Returns:
        新しい試行の番号。条件に合わず進めなかった（競合に負けた・状態が変わっていた）ときは None

    Raises:
        HTTPException(500): 関数の呼び出しに失敗した場合（状態は変わっていない）
    """
    # 1. 関数を呼ぶ。失敗は 500（まだ決済に進んでいない）
    try:
        data = admin_supabase.rpc('attempt_advance', {
            'p_checkout_id': checkout_id, 'p_attempt_no': attempt_no, 'p_reason': reason,
        }).execute().data
    except Exception as e:
        logger.critical('次の試行への遷移（attempt_advance）に失敗しました: %s', error_summary(e))
        raise HTTPException(500, _ATTEMPT_DB_ERROR_MESSAGE)
    # 2. 新しい試行の番号（整数）だけを有効とする。None・その他は進めなかった
    return data if isinstance(data, int) and not isinstance(data, bool) else None


# 変数の内容: _UPDATE_OK・_UPDATE_NO_MATCH・_UPDATE_ERROR: _attempt_update_outcome の結果。
#   _UPDATE_OK: 1 行以上更新できた。
#   _UPDATE_NO_MATCH: UPDATE は成功したが、条件（試行の番号・遷移元の status・列の条件）に合う行が無く 0 行だった。
#   _UPDATE_ERROR: DB エラー（通信の失敗など）で、更新できたかどうかも分からない（ログは記録済み）。
_UPDATE_OK = 'updated'
_UPDATE_NO_MATCH = 'no_match'
_UPDATE_ERROR = 'error'


def _attempt_update_outcome(checkout_id: str, attempt_no: int, values: dict,
                            from_status: Optional[tuple] = None, null_columns: tuple = (),
                            match_in: Optional[dict] = None) -> str:
    """試行の行を条件付きで更新し、「更新できた」「条件に合わず 0 行」「DB エラー」を区別して返す。

    _attempt_update_strict（True / False だけを返す）の中身。「条件に合わない」と「DB エラー」で
    次の動きを変えたい呼び出し側（_fail_attempt の snapshot の扱いなど）は、こちらを直接使う。
    引数の意味は _attempt_update_strict と同じ。

    Args:
        checkout_id: 購入ごとの UUID
        attempt_no: 今の試行の番号（一致する行だけ更新する）
        values: 更新する列（updated_at は自動で付ける）
        from_status: 遷移元の status の一覧（None なら status は条件にしない）
        null_columns: 今の値が NULL であることを条件にする列名の一覧
        match_in: status 以外の列について「今の値が一覧のどれか」を条件にする辞書（None なら条件にしない）

    Returns:
        _UPDATE_OK（更新できた）・_UPDATE_NO_MATCH（0 行）・_UPDATE_ERROR（DB エラー。ERROR ログを記録済み）のどれか
    """
    # 1. 更新して、更新された行があるかを見る。例外は握りつぶさずログに残して _UPDATE_ERROR
    try:
        query = (
            admin_supabase.table('checkout_attempts')
            .update({**values, 'updated_at': _now_iso()})
            .eq('checkout_id', checkout_id).eq('attempt_no', attempt_no)
        )
        if from_status:
            query = query.in_('status', list(from_status))
        # 1-1. 空であるべき列の条件（PostgREST の「is.null」）を足す
        for column in null_columns:
            query = query.is_(column, 'null')
        # 1-2. status 以外の列の「値が一覧のどれか」の条件（PostgREST の「in.(...)」）を足す
        for column, allowed in (match_in or {}).items():
            query = query.in_(column, list(allowed))
        res = query.execute()
    except Exception as e:
        logger.error('checkout_attempts の必須の記録に失敗しました: %s', error_summary(e))
        return _UPDATE_ERROR
    # 2. 返ってきた行があれば更新できた。無ければ条件に合う行が無かった
    return _UPDATE_OK if res.data else _UPDATE_NO_MATCH


def _attempt_update_strict(checkout_id: str, attempt_no: int, values: dict,
                           from_status: Optional[tuple] = None, null_columns: tuple = (),
                           match_in: Optional[dict] = None) -> bool:
    """試行の行を更新し、本当に更新できたかを返す（決済の前提になる記録に使う。失敗は False）。

    条件（試行の番号・遷移元の status・空であるべき列）は 1 つの UPDATE 文の WHERE に入るので、
    同じ行を同時に更新する別の要求とは DB の行ロックで直列になる（確かめてから書くまでの間に割り込まれない）。

    Args:
        checkout_id: 購入ごとの UUID
        attempt_no: 今の試行の番号（一致する行だけ更新する）
        values: 更新する列（updated_at は自動で付ける。空の辞書なら updated_at だけを更新する＝状態の確認に使える）
        from_status: 遷移元の status の一覧。渡すと、今の status がその中にあるときだけ更新する
            （遅れて来た処理が completed などを巻き戻さないため）。None なら status は条件にしない
        null_columns: 今の値が NULL であることを条件にする列名の一覧（例: ('square_order_id',)。
            元の要求が Square の注文 ID を保存したあとの行を、recover が failed にしないために使う）。空なら条件にしない
        match_in: status 以外の列について「今の値が一覧のどれか」を条件にする辞書（列名 → 許す値の一覧。
            例: {'stock_state': ['none']}。在庫を確保していない行だけ snapshot を消すときに使う）。None なら条件にしない

    Returns:
        更新できたら True。DB エラーや 0 行（条件に合わなかった）なら False（呼び出し側が決済に進まない）。
        2 つを区別したいときは _attempt_update_outcome を使う
    """
    # 1. 更新は _attempt_update_outcome に任せ、「更新できた」だけを True にする（DB エラーのログはそちらで記録済み）
    return _attempt_update_outcome(checkout_id, attempt_no, values, from_status,
                                   null_columns=null_columns, match_in=match_in) == _UPDATE_OK


def _attempt_mark(checkout_id: Optional[str], attempt_no: int, values: dict, from_status: Optional[tuple] = None) -> None:
    """試行の途中経過を記録する（できたらする処理。失敗してもログだけで、本来のエラー処理は続ける）。

    attempt_no が一致する行だけを更新する（古い試行が新しい試行の状態を上書きしない）。

    Args:
        checkout_id: 購入ごとの UUID（None なら何もしない）
        attempt_no: 今の試行の番号
        values: 更新する列（updated_at は自動で付ける）
        from_status: 遷移元の status の一覧（今の status がその中にあるときだけ更新する）

    Returns:
        なし。
    """
    # 1. checkout_id が無い要求は記録しない。有れば更新し、失敗はログだけ
    if not checkout_id:
        return
    if not _attempt_update_strict(checkout_id, attempt_no, values, from_status):
        logger.error('checkout_attempts の状態の記録に失敗しました（%s）', values.get('status'))


class _AttemptSuperseded(HTTPException):
    """POST /api/orders の途中で、自分の試行がほかの要求に追い越された（試行の番号・status・在庫の状態が変わった）ことを表す 429。

    例: 在庫確保の前に止まっていた古い要求が再開したとき、その間に recover が failed に確定し、別タブが同じ checkout_id で
    次の試行を始めていた。この場合は在庫不足（409）ではないので、画面が共有の checkout_id を消さないよう、
    処理中と同じ 429（_BUSY_MESSAGE）で返す（画面は 429 では checkout_id を保つ）。
    HTTPException の子なので、そのまま応答になる。_create_order_with_attempts は、この例外のときは自分の試行ではない行を
    触らないよう、後始末（_fail_attempt）を呼ばない。
    """

    def __init__(self) -> None:
        """処理中と同じ 429 を作る。

        Returns:
            なし。
        """
        # 1. 既存の処理中の 429 と同じ形（detail は文字列の _BUSY_MESSAGE）にする
        super().__init__(429, _BUSY_MESSAGE)


# 変数の内容: _OUT_OF_STOCK_MESSAGE: 在庫の確保で在庫が足りなかったときの 409 の文言（従来と同じ文字列の detail。画面の表示を変えない）。
_OUT_OF_STOCK_MESSAGE = '在庫が不足しています（他の注文と競合しました）'

# 変数の内容: _RESERVE_REASON_ERRORS: attempt_reserve_v2 の拒否の理由 → 409 の detail（code と画面に出す文言）。
#   どれも DB は何も変えていない（在庫もポイントも減らしていない）。呼び出し側が試行を failed にする（確定した失敗）。
#   out_of_stock は従来どおり文字列の detail（_OUT_OF_STOCK_MESSAGE）にするので、ここには入れない。
_RESERVE_REASON_ERRORS = {
    'points_insufficient': ('points_insufficient', 'ポイントの残高が足りません。使うポイントを見直して、もう一度お試しください。'),
    'points_disabled': ('points_disabled', 'いまはポイントを使えません。ポイントを使わずにもう一度お試しください。'),
    'member_unavailable': ('member_unavailable', '会員情報を確認できないため、ポイントを使えません。ログインし直してからもう一度お試しください。'),
    'invalid_points': ('invalid_points', '使うポイントの指定が正しくありません。金額をご確認のうえ、もう一度お試しください。'),
    'invalid_items': ('invalid_items', 'ご注文の内容が正しくありません。ページを再読み込みして、もう一度お試しください。'),
}


def _reserve_attempt_stock(checkout_id: str, attempt_no: int, items: list[dict], points_to_use: int = 0) -> int:
    """DB 関数 attempt_reserve_v2 で、試行の在庫とポイントを 1 トランザクションで確保する（両方取れるか、どちらも取れないか）。

    商品と数量は DB が試行の行の snapshot から読む（items は互換のために受け取るだけで送らない）。
    呼ぶ前に snapshot の order へ points_used と合計（小計 - 使用ポイント + 送料）を保存しておくこと。
    ポイントを使わない注文（会員・ゲスト）もこの関数で確保する（ゲスト・スイッチ OFF なら付与率 0 が返る）。

    Args:
        checkout_id: 購入ごとの UUID
        attempt_no: 今の試行の番号
        items: snapshot の商品の一覧（使わない。呼び出し側の互換のため）
        points_to_use: 使うポイント（0 なら使わない）

    Returns:
        付与に使う率（point_rate_bp。0〜1000）

    Raises:
        HTTPException(409): 在庫が足りない（従来の文字列の detail）、またはポイントの確保が拒否された
            （detail は {"code": points_insufficient / points_disabled / member_unavailable / invalid_points / invalid_items,
            "message"}）。DB は何も変えていない
        _AttemptSuperseded(429): 試行がほかの要求に追い越されていた（reason=superseded。何も変えていない。画面は checkout_id を保つ）
        HTTPException(500): 関数の呼び出しに失敗した・戻り値の形が想定外（まだ決済していない）
    """
    # 1. 関数を呼ぶ（呼び出しの失敗は 500。まだ決済していない）
    try:
        data = admin_supabase.rpc('attempt_reserve_v2', {
            'p_checkout_id': checkout_id,
            'p_attempt_no': attempt_no,
            'p_points_to_use': points_to_use,
        }).execute().data
    except Exception as e:
        logger.error('在庫とポイントの確保（attempt_reserve_v2）に失敗しました: %s', error_summary(e))
        raise HTTPException(500, _ATTEMPT_DB_ERROR_MESSAGE)
    # 2. 戻り値は 1 行 (ok, reason, points_used, point_rate_bp)。リストでも辞書でも受ける
    result = data[0] if isinstance(data, list) and data else data
    if not isinstance(result, dict) or not isinstance(result.get('ok'), bool):
        logger.error('attempt_reserve_v2 の戻り値の形が想定外です: %s', type(data).__name__)
        raise HTTPException(500, _ATTEMPT_DB_ERROR_MESSAGE)
    reason = result.get('reason')
    # 3. 確保できた: 使ったポイントが頼んだ量と同じかを確かめ、付与の率を返す
    if result['ok']:
        rate = result.get('point_rate_bp')
        if result.get('points_used') != points_to_use or not isinstance(rate, int) or isinstance(rate, bool) \
                or not 0 <= rate <= 1000:
            # 確保は済んでいる（在庫・ポイントを減らした）。呼び出し側の _fail_attempt が返却して failed にする
            logger.error('attempt_reserve_v2 の確保の結果が想定と違います（checkout %s・試行 %s）', checkout_id[:8], attempt_no)
            raise HTTPException(500, _ATTEMPT_DB_ERROR_MESSAGE)
        return rate
    # 4. 追い越された（試行の番号・status・在庫やポイントの状態が変わった）: 自分の試行ではないので 429
    if reason == 'superseded':
        logger.warning('在庫の確保の前に試行がほかの要求に追い越されていました（checkout %s・試行 %s）', checkout_id[:8], attempt_no)
        raise _AttemptSuperseded()
    # 5. 在庫が足りない: 従来と同じ文字列の 409
    if reason == 'out_of_stock':
        raise HTTPException(409, _OUT_OF_STOCK_MESSAGE)
    # 6. ポイント・明細の拒否: code 付きの 409
    if reason in _RESERVE_REASON_ERRORS:
        code, message = _RESERVE_REASON_ERRORS[reason]
        raise HTTPException(409, {'code': code, 'message': message})
    # 7. 知らない理由は DB とサーバーの食い違い。決済せず 500
    logger.error('attempt_reserve_v2 が想定外の理由を返しました: %s', str(reason)[:40])
    raise HTTPException(500, _ATTEMPT_DB_ERROR_MESSAGE)


def _release_attempt_stock(checkout_id: str, attempt_no: int) -> Optional[bool]:
    """DB 関数 attempt_release_stock で、試行が確保した在庫を 1 度だけ戻す（失敗は例外にせず記録する）。

    stock_state が reserved のときだけ戻り、返却済み・販売済み・未確保のときは何もせず False なので、二重に戻らない。

    Args:
        checkout_id: 購入ごとの UUID
        attempt_no: 今の試行の番号

    Returns:
        今回戻したら True。戻さなかった（既に戻し済みなど）なら False。関数の呼び出しに失敗したら None
        （在庫が戻ったか分からない。呼び出し側は status を failed にせず、管理者に知らせる）
    """
    # 1. 関数を呼ぶ。失敗は CRITICAL ログ（在庫が戻っていない可能性。再送の照会が、返却をやり直す）
    try:
        return bool(admin_supabase.rpc('attempt_release_stock', {
            'p_checkout_id': checkout_id, 'p_attempt_no': attempt_no,
        }).execute().data)
    except Exception as e:
        logger.critical('在庫の返却（attempt_release_stock）に失敗しました: %s', error_summary(e))
        return None


# 変数の内容: _FAIL_DONE・_FAIL_RELEASE_ERROR・_FAIL_NOT_UPDATED: _fail_attempt の結果。
#   _FAIL_DONE: 在庫の返却（または返却済みの確認）のあと status を failed にできた。
#   _FAIL_RELEASE_ERROR: 在庫の返却の呼び出し自体が失敗した（在庫が戻ったか分からない。status は今のまま）。
#   _FAIL_NOT_UPDATED: status を failed にできなかった（遷移元の status・試行の番号が合わない＝別の要求が先に進めた、
#     または DB エラー）。recover はこのとき行を読み直して判定し直す。
_FAIL_DONE = 'failed'
_FAIL_RELEASE_ERROR = 'release_error'
_FAIL_NOT_UPDATED = 'not_updated'


def _fail_attempt(checkout_id: str, attempt_no: int, square_order_id: Optional[str] = None,
                  from_status: tuple = ('processing',), free_order: bool = False) -> str:
    """確定失敗（カード拒否など、お金が動いていないと分かっている）の後始末。在庫を 1 度だけ戻し、試行を failed にする。

    （041）ポイントを確保中（held）の試行は、attempt_release_stock が在庫と一緒にポイントも口座に戻す
    （status が charged・completed のときは戻さない。DB の関数の中で判定する）。

    Square の注文の取り消しは、失敗の種類ごとに呼び出し側が「試みて」いる（失敗してもログのみで続けるので、
    取り消しが完了したかはここでは確認していない。再送の照会が取り消しを確かめ直す）。
    在庫の返却の呼び出し自体が失敗したときは、status を failed にしない（stock_state は reserved のまま）。
    管理者に CRITICAL を通知し、status は今のまま残す。同じ識別子の再送が来ると、5 分後に照会が
    Square の注文の取り消しを確かめ、在庫の返却をやり直して新しい試行に進む。
    在庫を確保していない（stock_state=none、在庫確保の前の失敗）・返却済みの行は、failed にする UPDATE で snapshot
    （氏名・メール・住所）も NULL にする（返却の関数は reserved のときしか snapshot を消さないため、個人情報が残らないように）。
    snapshot を残したまま failed にするのは stock_state が reserved の行だけ（UPDATE の条件で限る）。最初の UPDATE が
    DB エラーのときは 2 回目に進まず、status を今のまま残して _FAIL_NOT_UPDATED を返す（snapshot を残した failed を作らない）。

    Args:
        checkout_id: 購入ごとの UUID
        attempt_no: 今の試行の番号
        square_order_id: Square の注文 ID（通知に載せる。作る前なら None）
        from_status: failed にしてよい遷移元の status。既定は processing だけ。recover で Square の注文が取り消し済み・
            支払いなしと確認できた試行は ('processing', 'uncertain') を渡す（charged・completed は巻き戻さない）
        free_order: 全額ポイント払い（カードの決済なし）の注文の保存失敗から呼ぶときは True（044）。
            返却の失敗の通知に「決済」「Square を確認」と書かず、カードの決済が無い注文だと分かる文面にする

    Returns:
        結果の種類（POST /api/orders の流れでは使わず、recover と全額ポイント払いの保存失敗だけが見て応答を分ける）。
        - _FAIL_DONE: status を failed にできた（在庫は今回戻した、または既に戻っていた）
        - _FAIL_RELEASE_ERROR: 在庫の返却の呼び出しが失敗した（管理者に通知済み。status は今のまま）
        - _FAIL_NOT_UPDATED: status を failed にできなかった（試行の番号・遷移元の status が合わない、または DB エラー。
          返却が DB に拒否された（False）＝試行が先に進んだ場合も、ここで 0 行になってこの結果になる）
    """
    # 1. 在庫を戻す（stock_state が reserved のときだけ。戻し済み・試行の番号が違うなら何もせず False）
    released = _release_attempt_stock(checkout_id, attempt_no)
    # 2. 返却の呼び出しが失敗したら failed にせず、管理者に知らせる（個人情報は入れない）
    #    2-1. 全額ポイント払いの注文は、カードの決済も Square の注文も無いので、それに合わせた文面にする
    if released is None and free_order:
        _notify_admin_critical(
            '在庫とポイントの返却に失敗（全額ポイント払い）',
            '全額ポイント払い（カードの決済なし）の注文を保存できず、確保した在庫とポイントの返却（attempt_release_stock）にも失敗しました。\n'
            '注文は確定していません。状態は failed にしていません（在庫とポイントは確保中のまま）。\n\n'
            f'checkout_id（先頭8文字）: {checkout_id[:8]}\n'
            f'試行の番号: {attempt_no}\n\n'
            'お客様が同じ購入手続きを再送すると、5 分後に自動で返却がやり直されます。'
            '回収されないときは、SQL Editor で attempt_release_stock(checkout_id, 試行の番号) を呼んでください'
            '（checkout_attempts の checkout_id は先頭 8 文字で検索できます）。',
        )
        return _FAIL_RELEASE_ERROR
    if released is None:
        _notify_admin_critical(
            '在庫の返却に失敗',
            '決済が確定失敗になりましたが、確保した在庫の返却（attempt_release_stock）に失敗しました。\n'
            '状態は failed にしていません（在庫は確保中のまま）。\n\n'
            f'checkout_id（先頭8文字）: {checkout_id[:8]}\n'
            f'試行の番号: {attempt_no}\n'
            f'Square 注文 ID: {square_order_id}\n\n'
            'お客様が同じ購入手続きを再送すると、5 分後に自動で返却がやり直されます。'
            '回収されないときは、Square で注文が取り消し済みで支払いが無いことを確認してから、管理画面で在庫を足さず、SQL Editor で attempt_release_stock(checkout_id, 試行の番号) を呼んでください'
            '（checkout_attempts の checkout_id は先頭 8 文字で検索できます）。',
        )
        return _FAIL_RELEASE_ERROR
    # 3. failed にする（試行の番号が一致し、from_status からのときだけ。記録に失敗しても、次の再送が在庫の戻し漏れを直す）
    #    3-1. 在庫を確保していない（none）か返却済み（released）の行は、同じ UPDATE で snapshot（氏名・メール・住所）も消す。
    #         在庫確保の前に失敗した（在庫不足・価格の変更など）試行では、返却の関数が snapshot を消さないため。
    #         stock_state を UPDATE の条件に入れるので、確保中（reserved）の行の snapshot は消さない（在庫の返却に数量が要る）
    # 変数の内容: cleared: 3-1 の UPDATE の結果（_UPDATE_OK・_UPDATE_NO_MATCH・_UPDATE_ERROR のどれか）
    cleared = _attempt_update_outcome(checkout_id, attempt_no, {'status': 'failed', 'snapshot': None}, from_status,
                                      match_in={'stock_state': ['none', 'released']})
    if cleared == _UPDATE_OK:
        return _FAIL_DONE
    #    3-2. 3-1 が DB エラーだったときは、2 回目の UPDATE に進まない。進むと、一時的なエラーのあとで 2 回目だけが成功した場合に、
    #         在庫未確保（none）の行が snapshot（氏名・メール・住所）を残したまま failed になる（画面は在庫不足で購入 ID を捨てるので、
    #         後で recover が消す保証もない）。status は今のまま（processing など）残し、ほかの「記録に失敗」と同じく
    #         _FAIL_NOT_UPDATED を返す（POST /api/orders は既存のエラー応答を続け、recover は行を読み直して判定し直す）
    if cleared == _UPDATE_ERROR:
        logger.error('checkout_attempts の状態の記録に失敗しました（failed・snapshot の消去）')
        return _FAIL_NOT_UPDATED
    #    3-3. 条件に合わなかった（在庫が確保中のまま。返却が snapshot の欠けで拒否されたなど）ときは、snapshot に触れずに failed にする。
    #         この UPDATE にも stock_state='reserved' を条件に入れ、snapshot を残して failed にするのは在庫が確保中の行だけに限る
    #         （確保中の行の snapshot は、在庫の返却に数量が要るので消さない。返却の関数が戻すときに消す）。
    #         3-1 と 3-3 の間に行が none / released に変わっていたら 0 行になり、snapshot を残したまま failed にはしない
    if _attempt_update_strict(checkout_id, attempt_no, {'status': 'failed'}, from_status,
                              match_in={'stock_state': ['reserved']}):
        return _FAIL_DONE
    # 4. 更新できなかった（別の要求が先に進めた・在庫の状態が変わった・DB エラー）。ログに残し、判断は呼び出し側に任せる
    logger.error('checkout_attempts の状態の記録に失敗しました（failed）')
    return _FAIL_NOT_UPDATED


def _square_get(path: str) -> Optional[dict]:
    """Square API に GET して、応答の JSON（辞書）を返す。失敗は None。

    Args:
        path: Square のパス（例 '/v2/orders/xxx'）

    Returns:
        応答の JSON。つながらない・2xx 以外・errors がある・JSON として読めないときは None
    """
    # 1. 取得する（失敗はログだけで None）
    try:
        res = http.get(
            f'{_SQUARE_BASE}{path}',
            headers={
                'Authorization': f'Bearer {SQUARE_ACCESS_TOKEN}',
                'Content-Type': 'application/json',
                'Square-Version': _SQUARE_API_VERSION,
            },
            timeout=_SQUARE_TIMEOUT_SECONDS,
        )
        status = res.status_code if isinstance(res.status_code, int) else 0
        if not 200 <= status < 300:
            logger.error('Square の照会が失敗しました（status=%s）', status)
            return None
        data = res.json()
    except Exception as e:
        logger.error('Square の照会で例外が起きました: %s', error_summary(e))
        return None
    # 2. 形の確認
    return data if isinstance(data, dict) and 'errors' not in data else None


def _fetch_square_order(square_order_id: str) -> Optional[dict]:
    """Square の注文を取得する（GET /v2/orders/{id}）。

    Args:
        square_order_id: Square の注文 ID

    Returns:
        応答の order（辞書）。つながらない・エラー応答・形が不明なら None
    """
    # 1. 取得して order を取り出す
    data = _square_get(f'/v2/orders/{square_order_id}')
    order = data.get('order') if data else None
    return order if isinstance(order, dict) else None


def _live_tenders(order: dict) -> Optional[list]:
    """Square の注文の tenders から、失敗した支払いを除いたものを返す。

    カード拒否のあとの注文には、card_details.status が FAILED の tender が残る（payment_id は無い）。
    これはお金が動いていない記録なので、支払いが付いているかの判断には数えない。

    Args:
        order: Square の注文（辞書）

    Returns:
        失敗（FAILED・CANCELED）・承認取消（VOIDED）以外の tender のリスト。tenders が無い（None）ときは空のリスト。
        tenders がリストでない不正な形のときは None（呼び出し側は「不明」として扱う）
    """
    # 1. tenders が無ければ空、リストでない不正な形なら None（支払いの有無が判断できない）
    tenders = order.get('tenders')
    if tenders is None:
        return []
    if not isinstance(tenders, list):
        return None
    # 2. card_details.status が FAILED / CANCELED / VOIDED（承認の取消。payment_id は付くがお金は動かない）の tender を除く（それ以外は、形が不明なものも残す）
    live = []
    for t in tenders:
        details = t.get('card_details') if isinstance(t, dict) else None
        status = details.get('status') if isinstance(details, dict) else None
        if status in ('FAILED', 'CANCELED', 'VOIDED'):
            continue
        live.append(t)
    return live


def _classify_square_order(order: dict) -> tuple[str, Optional[str]]:
    """Square の注文を 4 つに分類する。

    - 'tender': tenders に支払い ID がある（支払いが付いている。支払い ID を返す。支払い済みかは GetPayment で確かめる）
    - 'canceled': state が CANCELED で tenders が空（取り消し済みで支払いなし）
    - 'open': state が OPEN で tenders が空（まだ取り消せる・支払いなし）
    - 'unknown': それ以外（DRAFT・COMPLETED なのに tenders なし・支払い ID の無い tender など）

    Args:
        order: Square の注文（辞書）

    Returns:
        (分類, 支払い ID)。支払い ID は 'tender' のときだけ
    """
    # 1. tenders から支払い ID を探す
    state = order.get('state')
    tenders = _live_tenders(order)
    # 不正な形の tenders は、支払いの有無が分からないので不明にする（取り消しも在庫の返却もしない）
    if tenders is None:
        return 'unknown', None
    # 変数の内容: payment_id: tenders（失敗した支払いを除く）の中で最初に見つかった支払い ID（無ければ None）。
    payment_id = None
    if isinstance(tenders, list):
        for t in tenders:
            if isinstance(t, dict) and isinstance(t.get('payment_id'), str) and t['payment_id'].strip():
                payment_id = t['payment_id']
                break
    # 2. 分類する
    if payment_id:
        return 'tender', payment_id
    if tenders:
        return 'unknown', None
    if state == 'CANCELED':
        return 'canceled', None
    if state == 'OPEN':
        return 'open', None
    return 'unknown', None


def _payment_confirmed(payment_id: str, square_order_id: str, total: int) -> bool:
    """GetPayment で、支払いが確かに完了しているか（状態・金額・通貨・注文 ID・返金なし）を確かめる。

    Args:
        payment_id: 確かめる Square の支払い ID
        square_order_id: この試行の Square の注文 ID（支払いの order_id と一致が必要）
        total: snapshot の合計額（円。支払いの金額と一致が必要）

    Returns:
        すべて確認できたときだけ True。取得できない・どれかが合わないときは False
    """
    # 1. 支払いを取得する
    data = _square_get(f'/v2/payments/{payment_id}')
    payment = data.get('payment') if data else None
    if not isinstance(payment, dict):
        return False
    # 2. 状態が COMPLETED、注文 ID が一致、金額が合計と一致（bool は除く）、通貨が JPY のすべてを確かめる
    money = payment.get('amount_money')
    amount = money.get('amount') if isinstance(money, dict) else None
    currency = money.get('currency') if isinstance(money, dict) else None
    refunded = payment.get('refunded_money')
    refunded_amount = refunded.get('amount') if isinstance(refunded, dict) else 0
    # 返金済み（一部でも）の支払いは、支払い済みの注文として扱わない（返金後も status は COMPLETED のままなので別に見る）
    if refunded_amount is None or isinstance(refunded_amount, bool) or not isinstance(refunded_amount, int) or refunded_amount > 0:
        return False
    return (
        payment.get('status') == 'COMPLETED'
        and payment.get('order_id') == square_order_id
        and isinstance(amount, int) and not isinstance(amount, bool) and amount == total
        and currency == 'JPY'
    )


def _delivery_columns(body: OrderBody) -> dict:
    """注文に保存する受け取り方法と確定済みイベント情報を返す。

    Args:
        body: 注文の入力（_resolve_shipping_fee と _reserve_pickup_code を通したあとで、イベント名・引換番号が入っているもの）

    Returns:
        orders の列（delivery_method・event_id・event_name・pickup_code）の dict
    """
    # 1. 入力の受け取り方法と、サーバーが確定したイベント名・引換番号をそのまま列にする。
    return {'delivery_method': body.delivery_method, 'event_id': body.event_id,
            'event_name': body._event_name, 'pickup_code': body._pickup_code}


def _build_snapshot(body: 'OrderBody', product_map: dict, subtotal: int, shipping_fee: int, total: int) -> dict:
    """決済の前に確定する購入内容（snapshot）を作る。カード情報（source_id）は入れない。

    Args:
        body: 注文の入力
        product_map: product_id → 商品の行（name・price）
        subtotal: 商品の小計（円）
        shipping_fee: 送料（円）
        total: 合計（円）

    Returns:
        {'order': orders に保存する列, 'items': [{product_id, product_name, price, quantity}]}
    """
    # 1. 注文の列と、商品ごとの購入時点の名前・単価・数量をまとめる
    return {
        'order': {
            **_delivery_columns(body),
            'customer_name': body.customer_name,
            'customer_email': str(body.customer_email),
            'customer_phone': body.customer_phone,
            'postal_code': body.postal_code,
            'prefecture': body.prefecture,
            'city': body.city,
            'address_line1': body.address_line1,
            'address_line2': body.address_line2,
            'note': body.note,
            'subtotal': subtotal,
            'shipping_fee': shipping_fee,
            'total': total,
        },
        'items': [
            {
                'product_id': item.product_id,
                'product_name': product_map[item.product_id]['name'],
                'price': product_map[item.product_id]['price'],
                'quantity': item.quantity,
            }
            for item in body.items
        ],
    }


def _body_from_snapshot(snapshot: dict, checkout_id: str) -> tuple['OrderBody', dict]:
    """snapshot から、メール送信に使う OrderBody と商品の辞書を作り直す（再送時の入力は使わない）。

    Args:
        snapshot: _build_snapshot が作った購入内容
        checkout_id: 購入ごとの UUID

    Returns:
        (OrderBody, product_id → {'name', 'price'} の辞書)。source_id は使わないのでダミー値
    """
    # 1. 注文の列と商品の一覧から OrderBody を作る（source_id は使わないダミー）
    order = snapshot['order']
    body = OrderBody(
        **{k: order.get(k) for k in (
            'customer_name', 'customer_email', 'customer_phone', 'postal_code', 'prefecture',
            'city', 'address_line1', 'address_line2', 'note')},
        items=[{'product_id': i['product_id'], 'quantity': i['quantity']} for i in snapshot['items']],
        source_id='-',
        checkout_id=checkout_id,
        delivery_method=order.get('delivery_method') or 'standard',
        event_id=order.get('event_id'),
    )
    body._event_name = order.get('event_name')
    body._pickup_code = order.get('pickup_code')
    # 2. 購入時点の商品名・単価
    product_map = {i['product_id']: {'name': i['product_name'], 'price': i['price']} for i in snapshot['items']}
    return body, product_map


class _StockAlreadyReleased(Exception):
    """注文を保存しようとしたが、在庫が戻された後だったことを表す（_finish_attempt の中だけで使う）。"""


def _snapshot_points(snapshot: dict) -> int:
    """snapshot の order に入っている使用ポイントを返す（キーが無い・数でなければ 0）。

    Args:
        snapshot: 決済の前に確定した購入内容

    Returns:
        使用ポイント（0 以上の整数）
    """
    # 1. order.points_used を読み、整数（bool を除く）で 0 以上のときだけ採用する
    order = snapshot.get('order') if isinstance(snapshot, dict) else None
    value = order.get('points_used') if isinstance(order, dict) else None
    if not isinstance(value, int) or isinstance(value, bool) or value < 0:
        return 0
    return value


def _order_points_response(order_id: str, snapshot: dict, point_rate_bp: Optional[int]) -> dict:
    """新しく保存した注文の応答（order_id に、使用ポイント・付与ポイントの見込み・支払いの合計を足したもの）を作る。

    付与ポイントは DB の attempt_save_order と同じ式 floor((小計 - 使用ポイント) × 率 / 10000) で計算した見込み。
    率は確保のときに DB が決めた値（ゲスト・スイッチ OFF なら 0）。snapshot に会員が無ければ 0。
    保存の時点で会員が退会していた場合は DB では 0 になるので、正確な値は注文の行（orders.points_awarded）を見る。

    Args:
        order_id: 保存した注文の ID
        snapshot: 決済の前に確定した購入内容
        point_rate_bp: 付与率（確保の戻り値。None なら snapshot の order.point_rate_bp、それも無ければ 0）

    Returns:
        {'order_id', 'points_used', 'points_awarded', 'total'}
    """
    # 1. 使用ポイント・小計・合計・率を snapshot から読む
    order = snapshot.get('order') or {}
    points_used = _snapshot_points(snapshot)
    rate = point_rate_bp if point_rate_bp is not None else order.get('point_rate_bp')
    if not isinstance(rate, int) or isinstance(rate, bool) or not 0 <= rate <= 1000:
        rate = 0
    subtotal = order.get('subtotal') if isinstance(order.get('subtotal'), int) else 0
    # 2. 会員の注文のときだけ付与の見込みを計算する（端数は切り捨て）
    awarded = max(subtotal - points_used, 0) * rate // 10000 if order.get('member_id') else 0
    return {'order_id': order_id, 'points_used': points_used, 'points_awarded': awarded, 'total': order.get('total')}


def _finish_attempt(checkout_id: str, attempt_no: int, snapshot: dict, payment_id: Optional[str],
                    point_rate_bp: Optional[int] = None) -> dict:
    """支払い済みの試行の注文を、snapshot の内容で DB 関数 attempt_save_order により 1 トランザクションで保存する。

    戻り値は (注文 ID, created)。
    - created=true（今回新しく保存）: 確認メールと管理者通知を送る。
    - created=false（同じ購入の注文が既にあった）: 何も挿入されない。既存の注文に明細が無ければ（別経路が本体だけ保存して
      止まった）、試行は完了にならず、明細欠落の通知と 500 にする。明細があれば、この試行の在庫が確保中だったときは DB 関数が
      同じトランザクション内で戻して released にし（sold なら触らない）、メールは送らない。
    - 注文 ID が NULL（注文が無いのに在庫が reserved でない = 在庫が戻された後）: 何も保存せず、CRITICAL 通知と 500。
      支払い済みの注文は管理者が手動で補う。
    保存に失敗しても（DB エラー）在庫は戻さず、status は charged（または processing）のまま残す（再送で回収できる）。

    Args:
        checkout_id: 購入ごとの UUID
        attempt_no: 今の試行の番号
        snapshot: 決済の前に確定した購入内容
        payment_id: Square の支払い ID
        point_rate_bp: 確保のときに DB が決めた付与率（応答の付与ポイントの見込みに使う。None なら snapshot の値）

    Returns:
        新しく保存したとき: {'order_id', 'points_used', 'points_awarded', 'total'}（_order_points_response）。
        既存の注文を採用したとき: {'order_id': 注文 ID}（従来と同じ）

    Raises:
        HTTPException(500): 保存に失敗した場合（管理者に CRITICAL 通知。ポイントを使っていれば本文に書く）
    """
    body, product_map = _body_from_snapshot(snapshot, checkout_id)
    # 変数の内容: points_note: CRITICAL 通知に入れる「ポイント使用あり」の行（使っていなければ空）。
    points_note = _points_note(_snapshot_points(snapshot))
    order_cols = {**snapshot['order'], 'square_payment_id': payment_id}
    # 1. 注文本体・明細・完了への更新を DB 関数で一度に行う
    try:
        data = admin_supabase.rpc('attempt_save_order', {
            'p_checkout_id': checkout_id,
            'p_attempt_no': attempt_no,
            'p_order': order_cols,
            'p_items': snapshot['items'],
        }).execute().data
        # 戻り値は 1 行 (saved_order_id, created)。表形式の関数なので、リストで返ってくる場合も 1 件の辞書の場合もある
        result = data[0] if isinstance(data, list) and data else data
        order_id = result.get('saved_order_id') if isinstance(result, dict) else None
        created = bool(result.get('created')) if isinstance(result, dict) else False
        # 注文 ID が NULL: 在庫が戻された後などで、DB 関数が新規保存を拒否した
        stock_released = isinstance(result, dict) and 'saved_order_id' in result and order_id is None
        if stock_released:
            raise _StockAlreadyReleased()
        if not isinstance(order_id, str) or not order_id:
            raise ValueError('attempt_save_order が注文 ID を返しませんでした')
    except _StockAlreadyReleased:
        logger.critical('決済は成功していましたが、在庫が戻されているため注文を保存できませんでした（Square Payment ID: %s）', payment_id)
        _notify_admin_critical(
            '課金済みだが在庫が戻されている',
            '課金が完了していますが、この試行の在庫が既に戻されている（または確保されていない）ため、注文を自動では保存しませんでした。\n'
            '状態は charged のままです。\n\n'
            f'Square Payment ID: {payment_id}\n'
            f'checkout_id（先頭8文字）: {checkout_id[:8]}\n'
            f'試行の番号: {attempt_no}\n'
            f'顧客: {body.customer_name} <{body.customer_email}>\n'
            f'金額: {fmt_yen(snapshot["order"]["total"])}\n'
            f'{points_note}\n'
            f'{_pickup_note(body)}'
            'Squareダッシュボードで支払いを確認し、支払い済みなら、在庫を確認したうえで注文を手動で補ってください。'
            'なお、手動で在庫を戻す（attempt_release_stock）前には、Square で注文が取り消し済みで支払いが無いことを必ず確認してください。',
        )
        raise HTTPException(500, _PAID_SAVE_ERROR_MESSAGE)
    # 変数の内容: e: 保存の例外。在庫は戻さず status もそのまま。
    except Exception as e:
        logger.critical('決済は成功していましたが注文の保存に失敗しました（Square Payment ID: %s）: %s', payment_id, error_summary(e))
        # 1-a. DB 関数が「ポイント確保中の課金済み試行に既存の注文がある」と拒否したときは、再送しても直らないので手作業の案内にする
        if 'held points on paid attempt with existing order' in str(e):
            _notify_admin_critical(
                '課金済み注文の保存に手作業での確認が必要（ポイント確保中・既存の注文あり）',
                '課金が完了していますが、この試行にはポイントが確保中のまま既存の注文があり、自動では保存できませんでした。'
                '同じ購入を再送しても直りません。\n\n'
                f'Square Payment ID: {payment_id}\n'
                f'checkout_id（先頭8文字）: {checkout_id[:8]}\n'
                f'顧客: {body.customer_name} <{body.customer_email}>\n'
                f'金額: {fmt_yen(snapshot["order"]["total"])}\n'
                f'{points_note}\n'
                f'{_pickup_note(body)}'
                '手作業での確認が必要です。既存の注文と Square の支払いを確かめてください。'
                'SQL エディタで attempt_settle_charged_points を実行すると order_exists が返ります。\n'
                f'エラー: {error_summary(e)}',
            )
            raise HTTPException(500, _PAID_SAVE_ERROR_MESSAGE)
        # 1-b. それ以外は従来どおり（再送で自動的に保存される）
        _notify_admin_critical(
            '課金済み注文レコード作成失敗',
            f'課金が完了しましたが注文レコードの作成に失敗しました。在庫は戻していません。\n\n'
            f'Square Payment ID: {payment_id}\n'
            f'checkout_id（先頭8文字）: {checkout_id[:8]}\n'
            f'顧客: {body.customer_name} <{body.customer_email}>\n'
            f'金額: {fmt_yen(snapshot["order"]["total"])}\n'
            f'{points_note}\n'
            f'{_pickup_note(body)}'
            f'Squareダッシュボードで確認してください。同じ購入の再送で自動的に保存されます。\n'
            f'エラー: {error_summary(e)}',
        )
        raise HTTPException(500, _PAID_SAVE_ERROR_MESSAGE)
    # 2. 既存の注文を採用した場合は、その注文に明細があるかを確かめる（無ければ明細欠落の通知と 500。試行は完了にならない）
    if not created:
        _existing_order_response({'id': order_id}, body)
    # 3. 確認メールと管理者通知は、今回の呼び出しで注文を新しく保存した処理（created=true）だけが送る
    #    （並行した別の要求が先に保存していたら、その要求が送るので、重複して送らない）。失敗しても注文は成立
    if created:
        order = {'id': order_id, **{k: snapshot['order'][k] for k in ('subtotal', 'shipping_fee', 'total')},
                 'points_used': _snapshot_points(snapshot)}
        _send_confirmation(order, body, product_map, payment_id or '')
        _notify_admin(order, body, product_map)
        # 4. 新しく保存した注文の応答には、使用ポイント・付与の見込み・支払いの合計を足す（キーの追加だけ）
        return _order_points_response(order_id, snapshot, point_rate_bp)
    return {'order_id': order_id}


# 変数の内容: _FREE_ORDER_NOT_SAVED_MESSAGE: 全額ポイント払いの注文を保存できず、在庫とポイントを戻して failed にできたときの 500 の文言
#   （カードの決済は無いので「お支払いは完了しています」とは書かない）。
_FREE_ORDER_NOT_SAVED_MESSAGE = '注文は確定していません。もう一度お試しください。'
# 変数の内容: _FREE_ORDER_UNKNOWN_MESSAGE: 全額ポイント払いの注文の保存に失敗し、在庫とポイントを戻せたかを確かめられなかったときの 500 の文言
#   （別の要求が先に保存を終えていることもあるので「確定していない」とは言い切らない。同じ購入の再送で状況が分かる）。
_FREE_ORDER_UNKNOWN_MESSAGE = '注文の状況を確認できませんでした。少し待ってから、もう一度お試しください。'


def _finish_free_attempt(checkout_id: str, attempt_no: int, snapshot: dict, point_rate_bp: Optional[int] = None) -> dict:
    """全額ポイント払い（合計 0 円・カードの決済なし）の試行の注文を、DB 関数 attempt_save_order で保存する（044）。

    Square には触れない（注文も決済も作らない）。DB 関数は、試行がまだ processing で Square の注文 ID・支払い ID が空で、
    金額が全額ポイント払いの条件に合うときだけ保存し、合わなければ例外にする（recover・5 分後の再送が先に試行を片付けたときに
    注文を作らない）。試行は charged にせず processing → completed にする。

    保存できなかったとき（例外・在庫が戻された後で NULL・注文 ID が無い）は、お金は動いていないので、
    課金済みの重大通知・_PAID_SAVE_ERROR_MESSAGE は使わない。_fail_attempt で在庫とポイントを戻して failed にし、
    「注文は確定していません。もう一度お試しください。」の 500 を返す。

    Args:
        checkout_id: 購入ごとの UUID
        attempt_no: 今の試行の番号
        snapshot: 在庫・ポイントを確保したときの購入内容（order.total = 0）
        point_rate_bp: 確保のときに DB が決めた付与率（応答の付与の見込みに使う。全額ポイント払いでは見込みは 0 になる）

    Returns:
        新しく保存したとき: {'order_id', 'points_used', 'points_awarded'（0）, 'total'（0）}（_order_points_response）。
        既存の注文を採用したとき: {'order_id': 注文 ID}

    Raises:
        HTTPException(500): 保存できなかった場合（在庫とポイントを戻せたら _FREE_ORDER_NOT_SAVED_MESSAGE、
            戻せたか確かめられなければ _FREE_ORDER_UNKNOWN_MESSAGE）。既存の注文に明細が無いときは _existing_order_response の 500
    """
    body, product_map = _body_from_snapshot(snapshot, checkout_id)
    # 変数の内容: order_cols: 保存する注文の列（snapshot の order。カードの決済が無いので支払い ID は None）。
    order_cols = {**snapshot['order'], 'square_payment_id': None}
    # 1. 注文本体・明細・完了への更新を DB 関数で一度に行う
    try:
        data = admin_supabase.rpc('attempt_save_order', {
            'p_checkout_id': checkout_id,
            'p_attempt_no': attempt_no,
            'p_order': order_cols,
            'p_items': snapshot['items'],
        }).execute().data
        result = data[0] if isinstance(data, list) and data else data
        order_id = result.get('saved_order_id') if isinstance(result, dict) else None
        created = bool(result.get('created')) if isinstance(result, dict) else False
        # 注文 ID が NULL: 在庫が戻された後（recover などが先に片付けた）で、DB 関数が新規保存を拒否した
        if not isinstance(order_id, str) or not order_id:
            raise ValueError('attempt_save_order が注文 ID を返しませんでした（全額ポイント払い）')
    except Exception as e:
        # 2. 保存できなかった。お金は動いていないので、在庫とポイントを戻して failed にする（processing のときだけ）。
        #    DB 関数の 'free order attempt not processing' は、recover・再送が先に試行を片付けた印（ほとんどは返却済み）
        logger.error('全額ポイント払いの注文を保存できませんでした（checkout %s・試行 %s）: %s',
                     checkout_id[:8], attempt_no, error_summary(e))
        outcome = _fail_attempt(checkout_id, attempt_no, free_order=True)
        # 2-1. failed にできた（今回戻した、または既に戻っていた）なら「確定していない」とはっきり返す
        if outcome == _FAIL_DONE:
            raise HTTPException(500, _FREE_ORDER_NOT_SAVED_MESSAGE)
        # 2-2. failed にできなかったときは行を読み直す。同じ試行が failed で在庫も確保中でない（recover が先に failed に確定して
        #      在庫とポイントを戻した）なら、注文は確定していないと言い切れる
        if outcome == _FAIL_NOT_UPDATED:
            try:
                row = _attempt_get(checkout_id)
            except HTTPException:
                row = None
            if isinstance(row, dict) and row.get('attempt_no') == attempt_no and row.get('status') == 'failed' \
                    and row.get('stock_state') in ('none', 'released'):
                raise HTTPException(500, _FREE_ORDER_NOT_SAVED_MESSAGE)
        # 2-3. 戻したか確かめられない（返却の呼び出しの失敗・別の要求が先に進めた・応答だけ失われて保存済みの可能性）
        raise HTTPException(500, _FREE_ORDER_UNKNOWN_MESSAGE)
    # 3. 既存の注文を採用した場合は、その注文に明細があるかを確かめる（無ければ明細欠落の通知と 500）
    if not created:
        return _existing_order_response({'id': order_id}, body)
    # 4. 新しく保存したので、確認メール（取引番号は「カード決済なし（ポイントで全額）」）と管理者通知を送る。失敗しても注文は成立
    order = {'id': order_id, **{k: snapshot['order'][k] for k in ('subtotal', 'shipping_fee', 'total')},
             'points_used': _snapshot_points(snapshot)}
    _send_confirmation(order, body, product_map, '')
    _notify_admin(order, body, product_map)
    return _order_points_response(order_id, snapshot, point_rate_bp)


def _uncertain_502(checkout_id: str, attempt_no: int, status: str, square_order_id: Optional[str],
                   points_used: object = 0) -> HTTPException:
    """再送時に結果を確認できなかったときの後始末（uncertain にして管理者に通知）と、返す 502 を作る。

    Args:
        checkout_id: 購入ごとの UUID
        attempt_no: 今の試行の番号
        status: 試行の今の status
        square_order_id: Square の注文 ID（無ければ None）
        points_used: 試行で使ったポイント（通知に「ポイント使用あり」を書くため。0 なら書かない）

    Returns:
        呼び出し側が raise する HTTPException(502)
    """
    # 1. processing のままなら結果不明に直す（在庫は戻さない）
    if status == 'processing':
        _attempt_mark(checkout_id, attempt_no, {'status': 'uncertain'}, ('processing',))
    # 2. 管理者に知らせる（個人情報は入れない）
    logger.critical('決済結果不明（再送）（checkout %s・試行 %s・Square 注文 ID: %s）', checkout_id[:8], attempt_no, square_order_id)
    _notify_admin_critical(
        '決済結果不明（再送）',
        '同じ購入の再送で、Square の決済の結果を確認できませんでした。決済されている可能性があります。\n'
        '在庫は確保したまま（戻していません）、状態は結果不明のままです。新しい決済には進めていません。\n\n'
        f'checkout_id（先頭8文字）: {checkout_id[:8]}\n'
        f'試行の番号: {attempt_no}\n'
        f'Square 注文 ID: {square_order_id}\n'
        f'{_points_note(points_used)}\n'
        'Squareダッシュボードで決済の有無を確認してください。決済されていれば手動で注文を処理し、'
        'されていなければ Square の注文を取り消してください。在庫は、お客様の再送で自動的に回収されます。'
        '回収されないときは、Square で注文が取り消し済みで支払いが無いことを確認してから、管理画面で在庫を足さず、SQL Editor で attempt_release_stock(checkout_id, 試行の番号) を呼んでください'
        '（checkout_attempts の checkout_id は先頭 8 文字で検索できます）。',
    )
    return HTTPException(502, '決済の確認中です。お問い合わせください。')


def _resolve_attempt(cid: str, row: dict, allow_advance: bool = True) -> tuple[Optional[dict], int]:
    """結果不明（uncertain・charged・5 分を過ぎた processing）の試行を、Square に照会して決着させる。

    POST /api/orders の再送（allow_advance=True）と、前回の注文の確認窓口 POST /api/orders/recover
    （allow_advance=False）の両方から使う。allow_advance=False のときは、下の「新しい試行に進む」分岐の代わりに
    404（code=no_pending_order）を返し、attempt_advance を呼ばない。Square の注文が取り消し済み・支払いなしと確認できたときだけは、
    在庫を attempt_release_stock で戻して試行を failed（決済なし）に確定させる（試行の切り替えは次の POST /api/orders に任せる）。

    在庫は前の要求が確保済み（stock_state=reserved）なので、ここでは再確保しない。購入内容は今回の入力ではなく
    行の snapshot を使う。
    - 支払い済み: Square の注文の tenders の支払い ID（charged で記録済みの支払い ID も同じ）を GetPayment で確かめ
      （状態 COMPLETED・金額・通貨 JPY・注文 ID・返金なし）、すべて合えば snapshot から注文を保存して成功応答を返す。
      返金済み・状態が COMPLETED でないものは支払い済みとして扱わず、uncertain のまま 502 と管理者通知
    - 未払いの確定: Square の注文を取り消し、もう一度取得して state=CANCELED かつ tenders が空と確認できたときだけ。
      在庫を 1 度だけ戻し、attempt_no を 1 増やして新しい試行に進む
    - 確認できない（取り消し失敗・まだ OPEN・不明・照会失敗）: 新しい試行には進まず uncertain のまま 502 と管理者通知
    - Square の注文 ID が無い（charged 以外）: 決済に必要な square_order_id の保存が決済の前提なので、決済は行われていない。
      在庫を 1 度だけ戻して新しい試行に進む（502 のまま固まらない）。recover（allow_advance=False）では新しい試行には
      進めず、_fail_unlinked_attempt で「Square の注文 ID が空のまま」を条件に failed に確定させてから在庫を 1 度だけ戻し、404 にする
      （止まっていた元の要求が再開しても、failed の試行では Square の注文 ID を保存できないので決済に進まない）
    - 在庫が返却済み（stock_state=released）: 返却は未払いの確認後にしか行わないので、確認済みとして新しい試行に進む
      （recover では状態を変えずに 404）

    Args:
        cid: 購入ごとの UUID（正規形）。購入内容は今回の入力ではなく行の snapshot を使う
        row: checkout_attempts の行
        allow_advance: 未払い・未決済と確定したときに新しい試行に進めてよいか（recover からは False）

    Returns:
        (成功応答, 試行の番号)。成功応答が None なら、新しい試行（試行の番号）として通常の流れに進む
        （allow_advance=False のときは None を返さない）

    Raises:
        HTTPException(404): allow_advance=False で、復旧するもの（支払い済みの注文）が無いと確定した場合
        HTTPException(429): 競合に負けた場合
        HTTPException(500): 未払い確定後の在庫の返却に失敗した場合
        HTTPException(502): 結果を確認できない場合
        HTTPException(503): allow_advance=False で、取り消し済みの確認後、または Square の注文 ID が無い試行を
            failed にしたあとの在庫の返却の呼び出しが失敗した場合（code=recover_unavailable。在庫は確保中のまま、管理者に通知済み）
        _AttemptChanged: allow_advance=False で、取り消し済みの確認後に failed にできなかった、または Square の注文 ID が
            無い試行を failed にできなかった（元の要求が注文 ID を保存した・試行が先に進んだ・状態が変わった）場合。
            recover_order が行を読み直す
    """
    # 変数の内容: cid: 購入の UUID、attempt_no: 今の試行の番号、status: 試行の status、sq_id: Square の注文 ID（無ければ None）、
    #   snapshot: 決済の前に確定した購入内容（無ければ None）、payment_id: 分かっている支払い ID、kind: Square の注文の分類。
    attempt_no = row['attempt_no']
    status = row['status']
    sq_id = row.get('square_order_id')
    snapshot = row.get('snapshot')
    payment_id = row.get('square_payment_id')
    kind = 'unknown'
    stock_state = row.get('stock_state')
    # 1. 決済が行われていないと確定できるとき（照会せず、新しい試行へ）:
    #    ・在庫が返却済み（未払いの確認後にしか返却しない。返却のあと新しい試行に進む前に止まった）
    #    ・Square の注文 ID が無い（charged 以外。注文 ID の保存は決済の前提なので、決済は送られていない）
    #    （関数の中の行ロック下でも、Square 注文 ID が NULL のままかを確かめ直す）
    #    （charged は支払い済みの記録なので、在庫が released でも未払いとは扱わない。手動返却のあとでも支払いを確かめる）
    #    recover（allow_advance=False）は進めずに 404（復旧するものが無い）。ただし Square の注文 ID が無いまま止まった試行は、
    #    在庫が確保されたまま残らないよう、failed に確定させて在庫を返してから 404 にする（_fail_unlinked_attempt）
    if stock_state == 'released' and status != 'charged':
        return _advance_or_no_pending(cid, attempt_no, 'square_canceled', allow_advance)
    if not sq_id and status != 'charged':
        if not allow_advance:
            _fail_unlinked_attempt(cid, attempt_no, stock_state)
        return _advance_or_no_pending(cid, attempt_no, 'no_square_order', allow_advance)
    # 2. 購入内容か Square の注文 ID が無ければ照会できない
    if not isinstance(snapshot, dict) or not sq_id:
        raise _uncertain_502(cid, attempt_no, status, sq_id, row.get('points_used'))
    total = snapshot['order']['total']
    # 3. charged で支払い ID が記録済みなら、GetPayment で今も完了・金額・返金なしかを確かめてから保存する
    #    （管理者が返金したあとの再送で、返金済みの支払いを注文にしない）
    if status == 'charged' and payment_id:
        if _payment_confirmed(payment_id, sq_id, total):
            return _finish_attempt(cid, attempt_no, snapshot, payment_id), attempt_no
        raise _uncertain_502(cid, attempt_no, status, sq_id, row.get('points_used'))
    # 4. Square の注文を取得して分類する。OPEN なら取り消し、もう一度取得して確定させる
    order = _fetch_square_order(sq_id)
    if order is not None:
        kind, payment_id = _classify_square_order(order)
        if kind == 'open':
            _cancel_square_order(sq_id, order.get('version'), _idem_key(cid, 'cancel', attempt_no))
            order = _fetch_square_order(sq_id)
            kind, payment_id = _classify_square_order(order) if order is not None else ('unknown', None)
            # 取り消せていない（まだ OPEN）なら、旧決済が成立しうるので新しい試行には進まない
            if kind == 'open':
                kind = 'unknown'
    # 5. 支払いが付いている: GetPayment で完了・金額・通貨・注文 ID・返金なしがそろうときだけ支払い済み
    if kind == 'tender':
        if _payment_confirmed(payment_id, sq_id, total):
            return _finish_attempt(cid, attempt_no, snapshot, payment_id), attempt_no
        kind = 'unknown'
    # 6. 確認できない
    if kind != 'canceled':
        raise _uncertain_502(cid, attempt_no, status, sq_id, row.get('points_used'))
    # 7. 取り消し済みで支払いなしと確認できた。在庫を戻して新しい試行へ（1 つのトランザクション）
    if allow_advance:
        return _advance_to_next_attempt(cid, attempt_no, 'square_canceled')
    # 7-1. recover（allow_advance=False）は新しい試行には進めず、在庫だけを DB 関数 attempt_release_stock で 1 度だけ戻し
    #      （reserved のときだけ戻すので二重に戻らない）、試行を failed（決済なし）に確定させてから 404 にする。
    #      次に同じ checkout_id で POST /api/orders が来ると、既存どおり failed から新しい試行に進む（在庫は released なので再び戻さない）。
    #      charged は支払い済みの記録なので、ここでは在庫に触れない（巻き戻さない）
    if status in ('processing', 'uncertain'):
        outcome = _fail_attempt(cid, attempt_no, sq_id, from_status=('processing', 'uncertain'))
        # 7-2. 返却の呼び出しが失敗した（DB 障害など）: 在庫が確保中のままかもしれないので「注文は無い」とは言わず、
        #      再確認できる 503 にする（管理者への通知は _fail_attempt で済んでいる。画面に再注文を案内させない）
        if outcome == _FAIL_RELEASE_ERROR:
            raise _recover_unavailable_error()
        # 7-3. failed にできなかった（照会の間に別タブの POST /api/orders が次の試行に進めた・状態が変わった）:
        #      古い試行の結果で 404 にせず、recover_order に行を読み直させて最新の状態で判定し直す
        if outcome == _FAIL_NOT_UPDATED:
            raise _AttemptChanged()
    raise _no_pending_error()


class _AttemptChanged(Exception):
    """recover の処理中に、試行の行が別の要求によって変わった（試行の番号・status が食い違った）ことを知らせる内部の例外。

    recover_order が受け取り、行を 1 回だけ読み直して判定し直す。HTTPException ではないので、
    万一ほかの経路に漏れても成功扱いにはならない（500 になる）。
    """


# 変数の内容: _RECOVER_UNAVAILABLE_DETAIL: recover で、いまは状況を確認できない（在庫の返却の失敗・状態の食い違いが続いた）
#   ときの 503 の detail。画面は「時間をおいてもう一度」の案内にする（再注文は案内しない）。
_RECOVER_UNAVAILABLE_DETAIL = {
    'code': 'recover_unavailable',
    'message': 'いまは注文の状況を確認できません。時間をおいてもう一度お試しください。',
}


def _recover_unavailable_error() -> HTTPException:
    """前回の注文の確認窓口（recover）で、いまは状況を確認できないときの 503 を作る。

    Returns:
        detail が {"code": "recover_unavailable", "message": ...} の HTTPException(503)（raise は呼び出し側）
    """
    # 1. 共有の辞書を書き換えられないよう、写しを詰める
    return HTTPException(503, dict(_RECOVER_UNAVAILABLE_DETAIL))


# 変数の内容: _NO_PENDING_DETAIL: 前回の注文の確認窓口（recover）で、確認・復旧できる注文が無いときの 404 の detail。
_NO_PENDING_DETAIL = {'code': 'no_pending_order', 'message': '確認できる注文はありません。'}


def _no_pending_error() -> HTTPException:
    """前回の注文の確認窓口（recover）で、確認・復旧できる注文が無いときの 404 を作る。

    Returns:
        detail が {"code": "no_pending_order", "message": ...} の HTTPException(404)（raise は呼び出し側）
    """
    # 1. 共有の辞書を書き換えられないよう、写しを詰める
    return HTTPException(404, dict(_NO_PENDING_DETAIL))


def _advance_or_no_pending(cid: str, attempt_no: int, reason: str, allow_advance: bool) -> tuple[None, int]:
    """未払い・未決済と確定した試行について、新しい試行に進める（POST /api/orders）か 404 にする（recover）かを分ける。

    Args:
        cid: 購入ごとの UUID
        attempt_no: 今（古い）の試行の番号
        reason: attempt_advance に渡す理由
        allow_advance: True なら _advance_to_next_attempt で進める。False なら何も変えずに 404

    Returns:
        (None, 新しい試行の番号)（allow_advance=True のときだけ）

    Raises:
        HTTPException(404): allow_advance=False のとき（code=no_pending_order）
        HTTPException(429・500): _advance_to_next_attempt と同じ
    """
    # 1. recover からは状態を変えずに「復旧するものが無い」を返す
    if not allow_advance:
        raise _no_pending_error()
    # 2. POST /api/orders の再送は従来どおり次の試行に進める
    return _advance_to_next_attempt(cid, attempt_no, reason)


def _fail_unlinked_attempt(cid: str, attempt_no: int, stock_state: Optional[str]) -> None:
    """recover 専用。Square の注文 ID を保存する前に止まった試行を failed に確定させてから、確保した在庫を 1 度だけ戻す。

    対象は、5 分を過ぎた processing、または uncertain（Square の注文作成が時間切れなど）で、square_order_id が空のもの。
    square_order_id の保存が決済の前提なので、この試行では決済は送られていない。

    順序を「failed に確定 → 在庫の返却」にしている理由（_fail_attempt は「返却 → failed」の順）:
    返却を先にすると、返却と failed の更新の間に、止まっていた元の要求が再開して Square の注文 ID を保存し
    （status はまだ processing なので保存できてしまう）決済まで進み、在庫を戻したまま支払いが成立しうる。
    先に「試行の番号が同じ・status が processing / uncertain・square_order_id と square_payment_id が空」を条件に
    1 つの UPDATE で failed にすれば、その後の元の要求は processing を条件にした注文 ID の保存（と Square の注文を
    作る前の状態の確認）に失敗するので、Square の注文作成・決済に進まない。逆に元の要求が先に ID を保存していれば、
    ここの UPDATE が 0 行になる（_AttemptChanged で読み直し、Square への照会の経路に乗る）。

    snapshot（氏名・メール・住所）の扱い:
    - 在庫を確保していない行（stock_state=none。snapshot を保存したあと、在庫確保の前に止まった）は、failed にする
      同じ UPDATE で snapshot も NULL にする。返却の関数は reserved のときしか snapshot を消さないため、ここで消さないと
      個人情報が残る。在庫の返却は不要なので呼ばない。
    - 在庫を確保済みの行（reserved）は snapshot を残して failed にし、返却の関数（attempt_release_stock）が在庫を戻すときに
      snapshot も消す（数量を snapshot から読むため、先に消してはいけない）。
    どちらも、読んだときの stock_state を UPDATE の条件に入れる（読んでから更新するまでに、止まっていた元の要求が
    在庫を確保していたら 0 行になり、_AttemptChanged で読み直す）。

    Args:
        cid: 購入ごとの UUID
        attempt_no: 今の試行の番号
        stock_state: 判定に使った行の stock_state（'none' または 'reserved'。None なら条件にしない）

    Returns:
        なし。failed に確定し、在庫を戻した（または確保していなかった・既に戻っていた）とき正常に戻る（呼び出し側が 404 にする）

    Raises:
        _AttemptChanged: failed にできなかった（元の要求が Square の注文 ID を保存した・在庫を確保した・試行が先に進んだ・
            状態が変わった、または DB エラー）、または返却の直前に試行が先に進んだ。recover_order が行を 1 回だけ読み直して判定し直す
        HTTPException(503): failed にしたあと、在庫の返却（attempt_release_stock）の呼び出しが失敗した
            （code=recover_unavailable。status は failed・在庫は確保中のまま。管理者に CRITICAL を通知する。
            次の recover か、同じ checkout_id の POST /api/orders（attempt_advance）が返却をやり直す）
    """
    # 変数の内容: values: failed にする UPDATE の値（在庫未確保なら snapshot も消す）、
    #   match_in: 読んだときの stock_state を条件にする辞書（stock_state が分からなければ None）。
    values: dict = {'status': 'failed'}
    if stock_state == 'none':
        values['snapshot'] = None
    match_in = {'stock_state': [stock_state]} if stock_state else None
    # 1. 条件付きで failed にする（試行の番号・遷移元の status・Square の注文 ID と支払い ID が空のまま・stock_state が同じ）
    if not _attempt_update_strict(cid, attempt_no, values, ('processing', 'uncertain'),
                                  null_columns=('square_order_id', 'square_payment_id'), match_in=match_in):
        logger.warning('recover で Square の注文 ID が無い試行を failed にできませんでした（checkout %s・試行 %s）', cid[:8], attempt_no)
        raise _AttemptChanged()
    # 2. 在庫を確保していなければ、戻すものは無い（snapshot は 1 で消した）
    if stock_state == 'none':
        return
    # 3. 在庫を 1 度だけ戻す（reserved のときだけ戻り、snapshot も消える）。失敗は 503、試行が先に進んでいれば読み直し
    _release_failed_attempt_stock(cid, attempt_no)


def _release_failed_attempt_stock(cid: str, attempt_no: int) -> None:
    """recover 専用。failed に確定した試行の在庫を attempt_release_stock で 1 度だけ戻す。呼び出しの失敗は通知して 503 にする。

    failed は「お金が動いていない」と確定した状態なので、在庫を戻してよい（attempt_advance の 'failed' も同じく戻す）。
    stock_state が reserved のときだけ戻るので、二重には戻らない。

    Args:
        cid: 購入ごとの UUID
        attempt_no: 今の試行の番号

    返却の関数が false（戻さなかった）を返したときは、行を読み直す。試行の番号が変わっていれば（failed にした直後、
    返却の前に別タブの POST /api/orders が attempt_advance で次の試行に進めた）、古い試行の結果で「処理済み（404）」と
    言わず、_AttemptChanged で recover_order に最新の行で判定し直させる。試行の番号が同じなら、在庫は確保中ではなかった
    （返却済み・未確保）ので、戻すものは無い。

    Args:
        cid: 購入ごとの UUID
        attempt_no: 今の試行の番号

    Returns:
        なし（戻した・戻すものが無かった）

    Raises:
        HTTPException(503): attempt_release_stock の呼び出し、または false のあとの読み直しが失敗した場合
            （code=recover_unavailable。呼び出しの失敗は管理者に通知済み）
        _AttemptChanged: 返却が false で、読み直すと試行の番号が変わっていた（または行が無かった）場合
    """
    # 1. 返却する。True は戻した、None は呼び出しの失敗（在庫が戻ったか分からない）
    released = _release_attempt_stock(cid, attempt_no)
    if released:
        return
    if released is False:
        # 1-1. 戻さなかった。行を読み直し、試行が先に進んでいないかを確かめる（読み直しの失敗は「注文は無い」と
        #      言い切れないので 503）
        try:
            latest = _attempt_get(cid)
        except HTTPException:
            raise _recover_unavailable_error()
        if not latest or latest.get('attempt_no') != attempt_no:
            logger.warning('recover の在庫の返却の前に試行が先に進んでいました（checkout %s・試行 %s）', cid[:8], attempt_no)
            raise _AttemptChanged()
        # 1-2. 同じ試行のまま: 在庫は確保中ではなかった（返却済み・未確保）ので、戻すものは無い
        return
    # 2. 管理者に知らせて（個人情報は入れない）、再注文を案内しない 503 にする
    _notify_admin_critical(
        '在庫の返却に失敗',
        '決済していない（Square の注文 ID が無い）購入を failed に確定しましたが、確保した在庫の返却'
        '（attempt_release_stock）に失敗しました。在庫は確保中のままです。\n\n'
        f'checkout_id（先頭8文字）: {cid[:8]}\n'
        f'試行の番号: {attempt_no}\n\n'
        'お客様が前回の注文の確認（recover）か同じ購入手続きをもう一度行うと、返却が自動でやり直されます。'
        '回収されないときは、管理画面で在庫を足さず、SQL Editor で attempt_release_stock(checkout_id, 試行の番号) を呼んでください'
        '（checkout_attempts の checkout_id は先頭 8 文字で検索できます）。',
    )
    raise _recover_unavailable_error()


def _advance_to_next_attempt(cid: str, attempt_no: int, reason: str) -> tuple[None, int]:
    """未払い・未決済と確定した試行を、DB 関数 attempt_advance で次の試行に進める（在庫の返却も同じトランザクション）。

    Args:
        cid: 購入ごとの UUID
        attempt_no: 今（古い）の試行の番号
        reason: attempt_advance に渡す理由（'no_square_order'・'square_canceled'・'failed'）

    Returns:
        (None, 新しい試行の番号)

    Raises:
        HTTPException(429): 条件に合わず進めなかった場合（競合に負けた・Square 注文 ID が保存された など。再送で照会に進む）
        HTTPException(500): 関数の呼び出しに失敗した場合（状態は変わっていない）
    """
    # 1. 関数で進める。None は競合に負けた（別の要求が先に進めた、または元の要求が注文 ID を保存した）
    next_no = _attempt_advance(cid, attempt_no, reason)
    if next_no is None:
        raise HTTPException(429, _BUSY_MESSAGE)
    return None, next_no


def _begin_attempt(body: 'OrderBody', fingerprint: str,
                   precheck: Optional[Callable[[], object]] = None) -> tuple[Optional[dict], int]:
    """checkout_id 付きの注文の入口。旧注文の照会 → checkout_attempts を見て、新規・再送・結果不明を振り分ける。

    Args:
        body: 注文の入力（checkout_id があるときだけ呼ぶ）
        fingerprint: 購入内容の指紋
        precheck: 新しい購入（行がまだ無い）のとき、行を作る直前に呼ぶ検査（商品の小計・送料の照合など。失敗は例外で投げる）。
            再送・復旧の経路では呼ばない（行の snapshot が正なので、価格・送料の変更では止めない）

    Returns:
        (成功応答, 試行の番号)。成功応答が None なら通常の流れ（購入内容の確定・在庫確保から）に進む

    Raises:
        HTTPException(409): 同じ checkout_id が別の購入内容に使われた場合
        HTTPException(429): 前の処理が続いている・競合に負けた場合
        HTTPException(500): 旧注文の照会・checkout_attempts の DB エラー（決済の前）
        HTTPException(502): 結果不明の購入を確認できない場合
    """
    cid = body.checkout_id
    # 1. 旧注文（030 より前に保存された、または完了済みの注文）を照会する。エラーなら attempts の行も作らず 500
    legacy = _lookup_legacy_order(body, fingerprint)
    if legacy is not None:
        return legacy, 1
    # 2. 行がまだ無い新しい購入なら、検査（送料の照合）を済ませてから行を作って通常の流れへ
    row = _attempt_get(cid)
    if row is None:
        # 2-1. 検査（送料の照合）。失敗（409/503 など）したら、検査の間に別タブが同じ checkout_id の行を作って
        #      いないかを読み直す。行があれば検査の失敗は捨て、既存の試行（完了済み・処理中・決済済み）の判定に載せる
        #      （送料の変更で、別タブで完了済みの購入を再決済させない）。行が無ければ検査の失敗をそのまま返す
        precheck_error: Optional[HTTPException] = None
        if precheck is not None:
            try:
                precheck()
            except HTTPException as e:
                precheck_error = e
        if precheck_error is not None:
            row = _attempt_get(cid)
            if row is None:
                raise precheck_error
        elif _attempt_insert(cid, fingerprint):
            return None, 1
        else:
            # 3. 同時に別の要求が先に作っていたら、その行を読んで分岐する
            row = _attempt_get(cid)
    if not row:
        raise HTTPException(429, _BUSY_MESSAGE)
    # 3-1. 別の購入内容なら、注文番号などを一切返さず 409
    if row.get('fingerprint') != fingerprint:
        raise HTTPException(409, _MISMATCH_MESSAGE)
    # 3-2. 以降の status ごとの判定（完了済み・処理中・結果不明・失敗）は recover と共通
    return _judge_existing_attempt(cid, row, body, allow_advance=True)


def _judge_existing_attempt(cid: str, row: dict, body: Optional['OrderBody'],
                            allow_advance: bool) -> tuple[Optional[dict], int]:
    """既に行がある試行を、status ごとに振り分ける（POST /api/orders の再送と recover の共通部分）。

    指紋（購入内容）の照合は呼び出し側の役目（POST /api/orders は照合してから呼ぶ。recover は入力が
    checkout_id だけなので照合せず、行の snapshot を正とする）。

    Args:
        cid: 購入ごとの UUID（正規形）
        row: checkout_attempts の行
        body: 今回の注文の入力（明細欠落の通知の宛名に使う）。recover からは None
        allow_advance: 未決済と確定した試行を新しい試行に進めてよいか。
            True（POST /api/orders）なら進めて (None, 新しい番号) を返す。False（recover）なら進めずに 404

    Returns:
        (成功応答, 試行の番号)。成功応答が None なら新しい試行として通常の流れに進む（allow_advance=True のときだけ）

    Raises:
        HTTPException(404): allow_advance=False で、復旧するものが無い場合（code=no_pending_order）
        HTTPException(429): 前の処理が続いている・競合に負けた場合
        HTTPException(500): completed なのに注文が無い・想定外の status・DB エラーの場合
        HTTPException(502): 結果不明の購入を確認できない場合
        HTTPException(503): allow_advance=False で、在庫の返却の呼び出しが失敗した場合（code=recover_unavailable。
            failed で在庫が確保中のまま残っていた行の返却し直しの失敗も含む）
        _AttemptChanged: allow_advance=False で、処理中に行が別の要求によって変わった場合（_resolve_attempt と同じ）
    """
    status = row.get('status')
    # 1. 完了済みなら、既存の注文（明細の確認つき）を返す
    if status == 'completed':
        existing = _find_order_by_checkout_id(cid)
        if existing:
            return _existing_order_response(existing, body), row['attempt_no']
        logger.critical('checkout_attempts は completed ですが注文が見つかりません（checkout %s）', cid[:8])
        raise HTTPException(500, '注文の確認中にエラーが発生しました。お支払い済みの可能性があります。お問い合わせページよりご連絡ください。')
    # 2. 処理中（5 分以内）は待たせる。5 分を過ぎた processing は結果不明として照会する
    if status == 'processing' and _is_recent(row.get('updated_at')):
        raise HTTPException(429, _BUSY_MESSAGE)
    if status in ('processing', 'uncertain', 'charged'):
        return _resolve_attempt(cid, row, allow_advance)
    # 3. 未決済と確定済みなら、在庫の返却漏れも含めて DB 関数で、試行の番号を 1 増やして新しい試行に進む
    #    （recover は進めずに 404。復旧する支払い済みの注文は無い。ただし在庫が確保中のまま残っていれば
    #    （recover が failed に確定したあとの返却が失敗していたとき）、ここで 1 度だけ返却し直す。失敗は 503）
    if status == 'failed':
        if not allow_advance and row.get('stock_state') == 'reserved':
            _release_failed_attempt_stock(cid, row['attempt_no'])
        elif not allow_advance and row.get('snapshot') is not None:
            # 3-1. 在庫を確保していない（none）・返却済みなのに snapshot（個人情報）が残っている failed の行（この修正より前に
            #      作られた行など）は、ここで消す。stock_state を条件にするので確保中の行には触れない。
            #      できたらする処理（失敗はログだけで、応答は 404 のまま。POST /api/orders の attempt_advance でも消える）
            if not _attempt_update_strict(cid, row['attempt_no'], {'snapshot': None}, ('failed',),
                                          match_in={'stock_state': ['none', 'released']}):
                logger.warning('recover で failed の試行の snapshot を消せませんでした（checkout %s）', cid[:8])
        return _advance_or_no_pending(cid, row['attempt_no'], 'failed', allow_advance)
    # 4. 想定外の status（DB の異常。復旧の可否が分からないので recover でも 404 にせず 500）
    logger.error('checkout_attempts の status が想定外です: %s', status)
    raise HTTPException(500, _ATTEMPT_DB_ERROR_MESSAGE)


def _uncertain_charge_response(body: 'OrderBody', square_order_id: Optional[str], total: int,
                               checkout_id: Optional[str] = None, attempt_no: int = 1,
                               points_used: int = 0) -> HTTPException:
    """決済の結果不明（_PaymentUncertain）のとき、管理者に CRITICAL を通知し、返す 502 を作る。

    Args:
        body: 注文の入力
        square_order_id: 先に作った Square の注文 ID（作る前なら None）
        total: 決済額（円）
        checkout_id: 購入ごとの UUID（checkout_id 付きの流れのときだけ。在庫の案内を変える）
        attempt_no: 今の試行の番号
        points_used: 使ったポイント（通知に「ポイント使用あり（n pt）」を書く。0 なら書かない）

    Returns:
        呼び出し側が raise する HTTPException(502)
    """
    # 0. 在庫の案内: checkout_id 付きの試行の在庫は、再送で自動回収されるか attempt_release_stock で戻す
    #    （管理画面で直接足すと、試行の状態が reserved のまま残り、再送の自動回収で二重に戻る）
    if checkout_id:
        stock_guide = (
            'されていなければ、在庫はお客様の再送で自動的に回収されます。回収されないときは、Square で注文が取り消し済みで支払いが無いことを確認してから、管理画面で在庫を足さず、'
            'SQL Editor で attempt_release_stock(checkout_id, 試行の番号) を呼んでください。\n'
            f'checkout_id（先頭8文字）: {checkout_id[:8]}\n試行の番号: {attempt_no}\n'
            '（checkout_attempts の checkout_id は先頭 8 文字で検索できます）'
        )
    else:
        stock_guide = 'されていなければ在庫を戻してください。'
    # 1. ログと管理者通知（在庫は戻さず、Square の注文も取り消さない）
    logger.critical('決済結果不明（Square 注文 ID: %s、金額 %s）。決済されたか確認が必要です', square_order_id, total)
    _notify_admin_critical(
        '決済結果不明',
        'Square の決済の結果を確認できませんでした（時間切れ・接続切断・5xx・応答の破損・支払い ID の不正・支払い状態が COMPLETED でない など。再送した場合は再送でも不明でした）。'
        '決済されている可能性があります。\n'
        '在庫は確保したまま（戻していません）、Square の注文も取り消していません。\n\n'
        f'Square 注文 ID: {square_order_id}\n'
        f'お客様: {body.customer_name} <{body.customer_email}>\n'
        f'金額: {fmt_yen(total)}\n'
        f'{_pickup_note(body)}'
        f'{_points_note(points_used)}\n'
        'Squareダッシュボードで決済の有無を確認し、決済されていれば手動で注文を処理、'
        + stock_guide,
    )
    return HTTPException(
        502,
        '決済の結果を確認できませんでした。二重のお支払いを防ぐため、再度ご注文される前にお問い合わせページよりご連絡ください。',
    )


def _compute_shipping(body: 'OrderBody', rates: dict[int, dict[str, int]], size_by_product: dict[str, object]) -> tuple[int, dict[int, dict]]:
    """送料表と商品ごとの発送サイズから、送料の合計とサイズごとの内訳を計算する（読み込みはしない）。

    送料 ＝ カート内の各商品について「個数 × その商品の発送サイズの、お届け先都道府県の送料」の合計（同梱割引・上乗せなし）。

    Args:
        body: 注文の入力
        rates: 送料表 {サイズ: {都道府県名: 送料}}
        size_by_product: 商品 ID → 発送サイズ

    Returns:
        (送料の合計（円）, 内訳 {発送サイズ: {"quantity": 個数の合計, "amount": 小計（円）}}) のタプル

    Raises:
        HTTPException(404): size_by_product に無い商品がある
        HTTPException(503): 発送サイズが 8 サイズ以外（既定額で決済しない）
    """
    # 1. 個数×サイズ別の送料をサイズごとにまとめる
    # 変数の内容: breakdown: {サイズ: {"quantity": 個数合計, "amount": 小計}}。
    breakdown: dict[int, dict] = {}
    for item in body.items:
        if item.product_id not in size_by_product:
            raise HTTPException(404, '商品が見つかりません')
        size = size_by_product[item.product_id]
        if isinstance(size, bool) or not isinstance(size, int) or size not in SIZES:
            logger.error('商品の発送サイズが不正です（product_id=%s）', item.product_id)
            raise HTTPException(503, PUBLIC_UNAVAILABLE_MESSAGE)
        entry = breakdown.setdefault(size, {'quantity': 0, 'amount': 0})
        entry['quantity'] += item.quantity
        entry['amount'] += item.quantity * rates[size][body.prefecture]
    # 2. 合計を返す
    return sum(e['amount'] for e in breakdown.values()), breakdown


def _shipping_changed_error(shipping_fee: int) -> HTTPException:
    """送料が画面の表示・先に確保した値と違うときの 409 を作る。

    Args:
        shipping_fee: サーバーが今計算した送料の合計（円）

    Returns:
        detail が {"code": "shipping_fee_changed", ...} の辞書の HTTPException(409)
    """
    # 1. 画面に出す文言と、新しい送料（金額）を詰めた辞書を作る（フロントは code で 409 の種類を見分ける）
    # 2. HTTPException(409) に包んで返す（raise は呼び出し側）
    return HTTPException(409, {
        'code': 'shipping_fee_changed',
        'message': '送料が変更されました。金額をご確認のうえ、もう一度お試しください。',
        'shipping_fee': shipping_fee,
    })


def _price_changed_error(subtotal: int, shipping_fee: Optional[int]) -> HTTPException:
    """商品の小計が購入画面で見た値（expected_subtotal）と違うときの 409 を作る。

    Args:
        subtotal: サーバーが DB の価格から今計算した商品の小計（円）
        shipping_fee: サーバーが計算した送料の合計（円）。計算できていなければ None（画面は送料も取り直す）

    Returns:
        detail が {"code": "price_changed", "message", "subtotal", "shipping_fee"} の HTTPException(409)
    """
    # 1. 画面に出す文言と、新しい小計・送料を詰めた辞書を作る（フロントは code で 409 の種類を見分ける）
    # 2. HTTPException(409) に包んで返す（raise は呼び出し側）
    return HTTPException(409, {
        'code': 'price_changed',
        'message': '商品の価格が変わりました。最新の価格をご確認のうえ、もう一度お試しください。',
        'subtotal': subtotal,
        'shipping_fee': shipping_fee,
    })


def _fee_from_error(error: Optional[HTTPException]) -> Optional[int]:
    """送料の照合の 409（shipping_fee_changed）から、サーバーが計算した送料を取り出す。

    Args:
        error: 送料の計算・照合で起きた例外（無ければ None）

    Returns:
        shipping_fee_changed の 409 なら、その送料（円）。それ以外（503・400 など計算できていない）は None
    """
    # 1. detail が code 付きの辞書で、送料の変更のときだけ金額を返す
    detail = error.detail if error is not None else None
    if isinstance(detail, dict) and detail.get('code') == 'shipping_fee_changed':
        fee = detail.get('shipping_fee')
        return fee if isinstance(fee, int) and not isinstance(fee, bool) else None
    return None


def _subtotal_of(body: 'OrderBody', product_map: dict[str, dict]) -> int:
    """商品の行の価格と数量から、商品の小計（円）を計算する。

    Args:
        body: 注文の入力
        product_map: product_id → 商品の行（price を含む）

    Returns:
        小計（円）
    """
    # 1. 各行の「単価 × 数量」を足す
    return sum(product_map[item.product_id]['price'] * item.quantity for item in body.items)


def _resolve_fee_and_price(body: 'OrderBody') -> tuple[int, dict[int, dict], dict[int, dict[str, int]]]:
    """決済前の事前チェック。送料を計算・照合し（_resolve_shipping_fee）、expected_subtotal があれば商品の小計も照合する。

    商品の価格と送料の両方が画面の表示と違うときは price_changed を優先する（画面が商品と送料の両方を取り直すため）。
    送料を計算できなかった（503 など）うえで価格も違うときも price_changed にし、shipping_fee は null にする。
    expected_subtotal が無ければ従来どおり送料だけを見る（商品は読まない）。

    Args:
        body: 注文の入力

    Returns:
        _resolve_shipping_fee と同じ (送料の合計, 内訳, 使った送料表)

    Raises:
        HTTPException(409): 小計が違う（code=price_changed）、または送料が違う（code=shipping_fee_changed）
        HTTPException(400・404・503): _resolve_shipping_fee・_load_products と同じ
    """
    # 1. 送料を計算・照合する。失敗は覚えておき、価格の照合を先に済ませてから投げる（price_changed を優先するため）
    # 変数の内容: fee_result: 送料の計算結果（失敗なら None）、fee_error: 送料の計算・照合の失敗（無ければ None）。
    fee_result: Optional[tuple[int, dict[int, dict], dict[int, dict[str, int]]]] = None
    fee_error: Optional[HTTPException] = None
    try:
        fee_result = _resolve_shipping_fee(body)
    except HTTPException as e:
        fee_error = e
    # 2. 画面の小計の指定があれば、DB の価格で小計を計算して照合する
    if body.expected_subtotal is not None:
        try:
            product_map = _load_products(body)
        except HTTPException:
            # 商品を読めない・買えないときは、送料側の失敗があればそちらを優先して返す（従来の応答と同じにする）
            if fee_error is not None:
                raise fee_error
            raise
        subtotal = _subtotal_of(body, product_map)
        if subtotal != body.expected_subtotal:
            fee = fee_result[0] if fee_result is not None else _fee_from_error(fee_error)
            raise _price_changed_error(subtotal, fee)
    # 3. 価格に問題が無ければ、送料の失敗をそのまま返す
    if fee_error is not None:
        raise fee_error
    return fee_result


def _check_subtotal(body: 'OrderBody', product_map: dict[str, dict], subtotal: int,
                    rates: dict[int, dict[str, int]], shipping_fee: int) -> None:
    """商品を読み直した結果の小計を、購入画面で見た小計（expected_subtotal）と照合する。在庫確保・決済の前に呼ぶ。

    事前チェック（_resolve_fee_and_price）のあと、商品を読み直すまでの間に管理者が価格を変えた場合や、
    事前チェックを通らない経路（失敗した試行から新しい試行に進んだ場合）でも照合するために使う。

    Args:
        body: 注文の入力
        product_map: _load_products が返した商品の行（price・shipping_size を含む）
        subtotal: product_map から計算した小計（円）
        rates: 先の送料計算で使った送料表（409 に載せる送料の計算にだけ使う）
        shipping_fee: 先に照合・確保した送料の合計（円）

    Raises:
        HTTPException(409): expected_subtotal があり、小計と違う（code=price_changed）

    Returns:
        なし。
    """
    # 1. 指定が無い・一致するなら何もしない
    if body.expected_subtotal is None or body.expected_subtotal == subtotal:
        return
    # 2. 409 に載せる送料を、読み直した発送サイズで計算する（送料 0 円の受け取り方法はそのまま。計算できなければ None）
    fee: Optional[int] = shipping_fee
    if body.delivery_method == 'standard':
        try:
            fee, _ = _compute_shipping(body, rates, {k: v.get('shipping_size') for k, v in product_map.items()})
        except HTTPException:
            fee = None
    raise _price_changed_error(subtotal, fee)


# 変数の内容: _PICKUP_CODE_CHARS: イベント受け取りの引換番号に使う文字（読み間違えやすい 0・O・1・I・L を除いた英大文字 23 種と数字 8 種の 31 種）。
#   045 の表 event_pickup_codes の CHECK と同じ文字にそろえる（変えるときは両方を変える）。
_PICKUP_CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
# 変数の内容: _PICKUP_CODE_LENGTH: 引換番号の長さ（会場で管理者が目で見て注文者の名前と照らすので 6 文字。31 の 6 乗で約 8.9 億通り）。
_PICKUP_CODE_LENGTH = 6
# 変数の内容: _PICKUP_CODE_MAX_TRIES: 候補を試す最大の回数（最初の 1 回を含む。作り直すのは、ほかの注文の番号と重なったときだけ）。
_PICKUP_CODE_MAX_TRIES = 5
# 変数の内容: _PICKUP_CODE_RE: DB 関数が返した番号の形の検査（新しく確保した番号だけに使う。以前の 16 文字の番号には使わない）。
_PICKUP_CODE_RE = re.compile(f'[{_PICKUP_CODE_CHARS}]{{{_PICKUP_CODE_LENGTH}}}')
# 変数の内容: _PICKUP_CODE_UNAVAILABLE_MESSAGE: 引換番号を確保できなかったときの 503 の文言（お客様に見せる。番号は入れない）。
_PICKUP_CODE_UNAVAILABLE_MESSAGE = '注文の受付を確認できません。時間をおいてお試しください。'


def _reserve_pickup_code(event_id: Optional[str], reservation_key: str) -> str:
    """イベント受け取りの引換番号（6 文字）を、DB 関数 reserve_pickup_code（045）で重ならないように確保して返す。

    重ならないことは DB の主キーが保証する。候補はここで乱数で作るが、使うのは必ず DB が返した番号
    （同じ鍵ですでに確保済みなら、候補ではなく前の番号が返るため）。
    在庫・ポイントの確保と Square の呼び出しより前に呼ぶ。確保できなければ 503 にして、番号なし・未確保の番号では続けない。
    番号はログにもエラー文にも出さない。

    Args:
        event_id: 受け取りイベントの ID（DB には調査用の控えとして残る）
        reservation_key: 確保の鍵（UUID）。checkout_id 付きの注文は checkout_id（再送・次の試行でも同じ番号になる）、
            checkout_id の無い注文は要求ごとに 1 回だけ作った uuid4。作り直しの間も同じ鍵を使い回す

    Returns:
        確保した引換番号（_PICKUP_CODE_CHARS の文字 6 文字）

    Raises:
        HTTPException(503): DB 関数の呼び出しに失敗した・候補が最大回数とも重なった・戻り値が 6 文字の番号の形でない
    """
    # 1. 候補を乱数で作って確保を試みる。戻り値が None（候補がほかの番号と重なった）のときだけ作り直す
    for _ in range(_PICKUP_CODE_MAX_TRIES):
        # 変数の内容: candidate: 今回の候補の番号、code: DB が返した、この鍵で確保済みの番号（重なったら None）。
        candidate = ''.join(secrets.choice(_PICKUP_CODE_CHARS) for _ in range(_PICKUP_CODE_LENGTH))
        try:
            code = admin_supabase.rpc('reserve_pickup_code', {
                'p_reservation_key': reservation_key, 'p_event_id': event_id, 'p_code': candidate,
            }).execute().data
        except Exception as e:
            # 1-1. 呼び出しの失敗は 1 回で打ち切る（例外の本文には番号が入りうるので、型名とコードだけを記録する）
            logger.error('引換番号の確保（reserve_pickup_code）に失敗しました: %s', error_summary(e))
            raise HTTPException(503, _PICKUP_CODE_UNAVAILABLE_MESSAGE)
        if code is None:
            continue
        # 2. 6 文字の番号の形でなければ、DB とサーバーの食い違いなので使わない（値はログに出さない）
        if not isinstance(code, str) or not _PICKUP_CODE_RE.fullmatch(code):
            logger.error('reserve_pickup_code の戻り値の形が想定外です: %s', type(code).__name__)
            raise HTTPException(503, _PICKUP_CODE_UNAVAILABLE_MESSAGE)
        return code
    # 3. 最大回数とも重なった（現実にはほぼ起きない。DB 関数の異常の可能性がある）
    logger.error('引換番号の候補が %s 回とも重なり、確保できませんでした', _PICKUP_CODE_MAX_TRIES)
    raise HTTPException(503, _PICKUP_CODE_UNAVAILABLE_MESSAGE)


def _pickup_note(body: 'OrderBody') -> str:
    """管理者への CRITICAL 通知に入れる、イベント受け取りのイベント名と引換番号の行を作る（お客様には出さない）。

    注文が保存されていないと引換番号が管理画面に出ないので、手作業で注文を補うときのために本文に書く。

    Args:
        body: 注文の入力（イベント名・引換番号が入っているもの）

    Returns:
        イベント受け取りなら 1 行（末尾に改行）。それ以外は空文字
    """
    # 1. イベント受け取りのときだけ行を作る
    if body.delivery_method != 'event':
        return ''
    return f'受け取りイベント: {body._event_name}／引換番号: {body._pickup_code}\n'


def _resolve_shipping_fee(body: 'OrderBody') -> tuple[int, dict[int, dict], dict[int, dict[str, int]]]:
    """サーバーの送料表と商品の発送サイズから送料を計算し、購入画面で見た送料（expected_shipping_fee）と照合する。在庫・決済より前に呼ぶ。

    イベント受け取りのときは、先に受け取りイベントを DB で確かめる（読めなければ 503、非公開・終了済みなら 400）。
    確かめたら body の _event_name にイベント名を書き込む（body を変更する）。引換番号はここでは確保しない
    （行を作る前の検査でも呼ばれるので、番号を無駄に使わないため。_reserve_pickup_code を在庫確保の直前に呼ぶ）。
    まとめて発送・イベント受け取りは決済時の送料が 0 円なので、送料表を読まずに (0, {}, {}) を返す
    （expected_shipping_fee が 0 以外なら 409）。

    Args:
        body: 注文の入力（イベント受け取りのときは _event_name が書き込まれる）

    Returns:
        (送料の合計（円）, 内訳 {発送サイズ: {"quantity", "amount"}}, 使った送料表) のタプル。
        送料表は、商品を読み直したあとの再計算（_recheck_shipping）に同じ表を使うために返す

    Raises:
        HTTPException(400): 未対応の都道府県・受け付けていない（非公開または終了済みの）イベント
        HTTPException(404): 存在しない商品がある
        HTTPException(409): expected_shipping_fee があり、サーバーの送料と違う（detail は code 付きの辞書）
        HTTPException(503): イベント・送料表・商品の発送サイズを確認できない（既定額で決済しない）
    """
    # 1. イベント受け取りなら、公開中かつ終了前のイベントを決済前に確定し、イベント名を body に入れる。
    if body.delivery_method == 'event':
        try:
            rows = admin_supabase.table('events').select('*').eq('id', body.event_id).limit(1).execute().data
        except Exception as e:
            logger.error('イベント確認に失敗しました: %s', error_summary(e))
            raise HTTPException(503, 'イベントを確認できません。時間をおいてお試しください。')
        event = rows[0] if rows else None
        if not event or not is_event_published(event) or is_past_event(event):
            raise HTTPException(400, '選択されたイベントは受け付けていません。')
        body._event_name = event['name']
    # 2. まとめて発送とイベント受け取りは決済時の送料が 0 円（画面の送料が 0 円以外なら 409）。
    if body.delivery_method != 'standard':
        if body.expected_shipping_fee is not None and body.expected_shipping_fee != 0:
            raise _shipping_changed_error(0)
        return 0, {}, {}
    # 3. 送料表を読む（注文 1 回につき 1 回だけ）。障害は 503（在庫にはまだ触っていない）
    try:
        rates = get_shipping_rates()
    except ShippingRatesUnavailable:
        raise HTTPException(503, PUBLIC_UNAVAILABLE_MESSAGE)
    # 4. お届け先都道府県が表にあるか確かめる（SIZES の先頭サイズの表で判定）
    if body.prefecture not in rates[SIZES[0]]:
        raise HTTPException(400, f'未対応の都道府県です: {body.prefecture}')
    # 5. 商品ごとの発送サイズを読む。商品が無いときだけ 404、読み込みの失敗（列が無い・接続障害など）は 503
    # 変数の内容: product_ids: 注文行の商品 ID、size_map: 商品 ID → 発送サイズ。
    product_ids = [item.product_id for item in body.items]
    try:
        rows = execute_or_404(
            admin_supabase.table('products').select('id, shipping_size').in_('id', product_ids),
            '商品が見つかりません',
        ).data
        size_map: dict[str, object] = {r['id']: r['shipping_size'] for r in rows}
    except HTTPException:
        raise
    except Exception as e:
        logger.error('商品の発送サイズを読めませんでした: %s', type(e).__name__)
        raise HTTPException(503, PUBLIC_UNAVAILABLE_MESSAGE)
    # 6. 送料を計算し、画面に表示した送料と違えば 409（金額を確認してもらう）
    shipping_fee, breakdown = _compute_shipping(body, rates, size_map)
    if body.expected_shipping_fee is not None and body.expected_shipping_fee != shipping_fee:
        raise _shipping_changed_error(shipping_fee)
    return shipping_fee, breakdown, rates


def _recheck_shipping(body: 'OrderBody', product_map: dict[str, dict], rates: dict[int, dict[str, int]], expected_fee: int) -> dict[int, dict]:
    """商品を読み直した結果（product_map）の発送サイズで送料を計算し直し、先に確保した送料と違えば 409 にする。

    先に送料を計算してから商品の明細を読むまでの間に、管理者が商品の発送サイズ・価格を変えた場合に、
    古い送料と新しい価格が混ざって決済されるのを防ぐ。在庫確保・Square・決済の前に呼ぶ。

    Args:
        body: 注文の入力
        product_map: _load_products が返した商品の行（shipping_size を含む）
        rates: 先の送料計算で使った送料表
        expected_fee: 先に照合・確保した送料の合計（円）

    Returns:
        計算し直した送料の内訳（先の合計と同じ額のとき）

    Raises:
        HTTPException(409): 計算し直した送料の合計が違う（detail は shipping_fee_changed、shipping_fee は新しい合計）
        HTTPException(503): 発送サイズが 8 サイズ以外
    """
    # 1. 送料 0 円の受け取り方法は再計算しない。
    if body.delivery_method != 'standard':
        return {}
    # 2. product_map の発送サイズで計算し直す（列が無い行は None になり 503）
    fee, breakdown = _compute_shipping(body, rates, {k: v.get('shipping_size') for k, v in product_map.items()})
    # 3. 先に確保した送料と違えば決済前に 409
    if fee != expected_fee:
        raise _shipping_changed_error(fee)
    return breakdown


# 変数の内容: _ZERO_TOTAL_MESSAGE: 商品代金と送料の合計が 1 円未満のときの 400 の文言。
_ZERO_TOTAL_MESSAGE = '金額が 0 円の注文は受け付けられません。'
# 変数の内容: _POINTS_PLAIN_MESSAGE: checkout_id の無い従来の流れでポイントを使おうとしたときの 400 の文言。
_POINTS_PLAIN_MESSAGE = 'この購入手続きではポイントを使えません。ページを再読み込みしてから、もう一度お試しください。'
# 変数の内容: _POINTS_MEMBER_REQUIRED_MESSAGE・_POINTS_MEMBER_RETRY_MESSAGE: ポイントを使うのに会員を確かめられなかったときの 409 の文言
#   （前者は会員でないと確かめられたとき、後者は Auth・DB の障害で確かめられなかったとき）。
_POINTS_MEMBER_REQUIRED_MESSAGE = 'ポイントを使うには会員としてのログインが必要です。ログインし直してから、もう一度お試しください。'
_POINTS_MEMBER_RETRY_MESSAGE = 'いまは会員情報を確認できないため、ポイントを使えません。時間をおいて再度お試しください。'
# 変数の内容: _POINTS_UNAVAILABLE_DETAIL: ポイントの設定・残高を読めなかったときの 503 の detail（決済の前。お金は動いていない）。
_POINTS_UNAVAILABLE_DETAIL = {'code': 'points_unavailable', 'message': 'いまはポイントを確認できません。時間をおいて再度お試しください。'}


def _points_error(code: str, message: str, **extra: object) -> HTTPException:
    """ポイントに関わる 409 を作る（detail は {"code", "message", ...追加の値} の辞書）。

    Args:
        code: 画面が見分ける識別子（points_member_required・points_disabled など）
        message: 画面に出す日本語の文言
        extra: detail に足す値（残高・使える上限・サーバーの計算した金額など）

    Returns:
        HTTPException(409)（raise は呼び出し側）
    """
    # 1. code と文言と追加の値を 1 つの辞書にして返す
    return HTTPException(409, {'code': code, 'message': message, **extra})


def _max_points_for(subtotal: int, shipping_fee: int, delivery_method: str = 'standard') -> int:
    """この注文で使えるポイントの上限（残高を考えない）を返す。

    カードの請求は「0 円（全額ポイント払い）か SQUARE_MIN_CHARGE_JPY 円以上」にする（044 の社長の決定）。
    - 受け取り方法が event・combined で送料が 0 円のとき:
        小計が 100 の倍数なら小計（全額ポイント払いができる）。
        そうでなければ floor100(小計 - 最小の決済額)（端数と最小の決済額をカードで払う）。
    - それ以外（standard。送料がある）: 今までどおり min(小計, 合計 - 最小の決済額) を 100 単位に切り下げた値
      （送料にはポイントを充てず、カードで最小の決済額以上を必ず払う）。
    どちらも 0 未満なら 0。残高の上限は呼び出し側（_check_points・DB の attempt_reserve_v2）で別に掛かる。

    Args:
        subtotal: 商品の小計（円）
        shipping_fee: 送料（円）
        delivery_method: 受け取り方法（'standard'・'combined'・'event'。省略時は standard として扱う）

    Returns:
        使えるポイントの上限（100 の倍数。0 以上）
    """
    # 1. 送料 0 円の event・combined: 小計が 100 の倍数なら全額、そうでなければ「小計 - 最小の決済額」を 100 単位に切り下げる
    if delivery_method in FREE_ORDER_DELIVERY_METHODS and shipping_fee == 0:
        if subtotal > 0 and subtotal % POINT_USE_UNIT == 0:
            return subtotal
        return max(subtotal - SQUARE_MIN_CHARGE_JPY, 0) // POINT_USE_UNIT * POINT_USE_UNIT
    # 2. それ以外（standard など）: 小計と「合計 - 最小の決済額」の小さいほうを、100 単位に切り下げる
    limit = min(subtotal, subtotal + shipping_fee - SQUARE_MIN_CHARGE_JPY)
    return max(limit, 0) // POINT_USE_UNIT * POINT_USE_UNIT


def _read_point_settings() -> dict:
    """ポイント機能の設定（point_settings の 1 行）を読む。行が無ければ OFF・率 0 として扱う（DB 関数と同じ）。

    Returns:
        {'enabled': スイッチ（bool）, 'rate_bp': 付与率（0〜1000）}

    Raises:
        Exception: DB の障害・想定外の応答の形（呼び出し側で 503 にする。OFF と取り違えない）
    """
    # 1. id = 1 の行を読む
    rows = admin_supabase.table('point_settings').select('enabled, rate_bp').eq('id', 1).limit(1).execute().data
    if not isinstance(rows, list):
        raise ValueError('point_settings の応答の形が想定外です')
    if not rows:
        return {'enabled': False, 'rate_bp': 0}
    # 2. 値の形を確かめる（bool と 0〜1000 の整数）
    row = rows[0]
    enabled, rate = (row.get('enabled'), row.get('rate_bp')) if isinstance(row, dict) else (None, None)
    if not isinstance(enabled, bool) or not isinstance(rate, int) or isinstance(rate, bool) or not 0 <= rate <= 1000:
        raise ValueError('point_settings の値が想定外です')
    return {'enabled': enabled, 'rate_bp': rate}


def _read_point_balance(member_id: str) -> int:
    """会員の使えるポイント残高を DB 関数 point_get_balance で読む（書かない。期限切れで正の残高は 0 として返る）。

    Args:
        member_id: 会員のユーザー ID

    Returns:
        残高（口座が無ければ 0。負のときはそのまま）

    Raises:
        Exception: DB の障害・想定外の応答の形（呼び出し側で 503 にする）
    """
    # 1. 関数を呼ぶ。0 行（口座が無い）なら 0
    data = admin_supabase.rpc('point_get_balance', {'p_member_id': member_id}).execute().data
    rows = data if isinstance(data, list) else [data] if isinstance(data, dict) else None
    if rows is None:
        raise ValueError('point_get_balance の応答の形が想定外です')
    if not rows:
        return 0
    # 2. 残高が整数（bool を除く）であることを確かめる
    balance = rows[0].get('balance') if isinstance(rows[0], dict) else None
    if not isinstance(balance, int) or isinstance(balance, bool):
        raise ValueError('point_get_balance の残高が想定外です')
    return balance


def _check_points(body: 'OrderBody', member_id: Optional[str], member_status: str,
                  subtotal: int, shipping_fee: int) -> int:
    """使うポイントと画面で見た金額を、サーバーが DB から読んだ値で確かめ、支払いの合計を返す（在庫・決済の前に呼ぶ）。

    確かめる順:
    1. 画面で見た使用ポイント（expected_points_used）が points_to_use と違えば 409（points_changed）
    2. ポイントを使うとき: 会員を確かめられない → 409（points_member_required。障害なら「時間をおいて再度」の文言）、
       スイッチ OFF → 409（points_disabled）、上限超え → 409（points_over_limit。max_points 付き）、
       残高不足 → 409（points_insufficient。balance 付き）。設定・残高を読めなければ 503（points_unavailable）
    3. 合計 = 小計 - 使用ポイント + 送料。画面で見た合計（expected_total）と違えば 409（total_changed）
    残高の確保そのものは attempt_reserve_v2 が行う（ここは早めに分かりやすい理由を返すための事前の確認）。

    Args:
        body: 注文の入力
        member_id: 会員のユーザー ID（確かめられなければ None）
        member_status: 会員判定の理由（app.auth の MEMBER_STATUS_*）
        subtotal: DB の価格で計算した商品の小計（円）
        shipping_fee: 送料（円）

    Returns:
        支払いの合計（円）

    Raises:
        HTTPException(409): 上のいずれか（detail.code で理由を返す）
        HTTPException(503): ポイントの設定・残高を読めなかった場合
    """
    # 変数の内容: points: 使うポイント（0 なら使わない）。
    points = body.points_to_use
    # 1. 画面で見た使用ポイントとの照合
    if body.expected_points_used is not None and body.expected_points_used != points:
        raise _points_error('points_changed', '使うポイントの表示が変わりました。金額をご確認のうえ、もう一度お試しください。',
                            points_used=points)
    # 2. ポイントを使うときの確認
    if points > 0:
        # 2-1. 会員でなければ使えない（ゲストに切り替えて定価で決済しない）
        if member_id is None:
            message = _POINTS_MEMBER_RETRY_MESSAGE if member_status == MEMBER_STATUS_UNAVAILABLE else _POINTS_MEMBER_REQUIRED_MESSAGE
            raise _points_error('points_member_required', message, retryable=member_status == MEMBER_STATUS_UNAVAILABLE)
        # 2-2. スイッチ・上限・残高（読めなければ 503。OFF や 0 と取り違えない）
        try:
            settings = _read_point_settings()
        except Exception as e:
            logger.error('ポイントの設定を読めませんでした: %s', error_summary(e))
            raise HTTPException(503, dict(_POINTS_UNAVAILABLE_DETAIL))
        if not settings['enabled']:
            raise _points_error('points_disabled', 'いまはポイントを使えません。ポイントを使わずにもう一度お試しください。')
        max_points = _max_points_for(subtotal, shipping_fee, body.delivery_method)
        if points > max_points:
            raise _points_error('points_over_limit', f'この注文で使えるポイントは {max_points} ポイントまでです。',
                                max_points=max_points)
        try:
            balance = _read_point_balance(member_id)
        except Exception as e:
            logger.error('ポイントの残高を読めませんでした: %s', error_summary(e))
            raise HTTPException(503, dict(_POINTS_UNAVAILABLE_DETAIL))
        if balance < points:
            raise _points_error('points_insufficient', 'ポイントの残高が足りません。使うポイントを見直して、もう一度お試しください。',
                                balance=balance)
    # 3. 合計を計算し、画面で見た合計と照合する
    total = subtotal - points + shipping_fee
    if body.expected_total is not None and body.expected_total != total:
        raise _points_error('total_changed', 'お支払いの合計が変わりました。金額をご確認のうえ、もう一度お試しください。',
                            subtotal=subtotal, shipping_fee=shipping_fee, points_used=points, total=total)
    return total


# 変数の内容: _SOURCE_REQUIRED_MESSAGE: 合計が 1 円以上なのにカードのトークン（source_id）が無いときの 400 の文言（044）。
_SOURCE_REQUIRED_MESSAGE = 'カード情報を確認できませんでした。ページを再読み込みして、もう一度お試しください。'


def _is_free_order(body: 'OrderBody', member_id: Optional[str], subtotal: int, shipping_fee: int, total: int) -> bool:
    """合計から「全額ポイント払い（カードの決済なし）」の注文かを決め、カードのトークンの有無を確かめる（044）。

    _check_points（合計の計算と expected_total の照合）のあとに呼ぶ。0 円かどうかは、サーバーが DB の価格から計算した
    合計だけで決める（画面から「0 円の注文」の印は受け取らない）。
    - 合計が 1 円以上: カードのトークン（source_id）が無ければ 400。あれば False（カードで払う注文）
    - 合計が 0 円: 次をすべて満たすときだけ True（全額ポイント払い）。満たさなければ 400（_ZERO_TOTAL_MESSAGE）
        受け取り方法が event か combined・送料が 0・小計が 1 円以上・使うポイント = 小計・会員を確かめられた・
        画面で見た合計（expected_total）が 0 で送られている・画面で見た使用ポイント（expected_points_used）が送られている
        （値が points_to_use と同じことは _check_points が確かめ済み）
    - 合計が負: 400（ふつうは _check_points の上限で起きない）

    Args:
        body: 注文の入力
        member_id: 会員のユーザー ID（確かめられなければ None）
        subtotal: DB の価格で計算した商品の小計（円）
        shipping_fee: 送料（円）
        total: 支払いの合計（円。小計 - 使用ポイント + 送料）

    Returns:
        全額ポイント払いなら True、カードで払う注文なら False

    Raises:
        HTTPException(400): 0 円の条件を満たさない（_ZERO_TOTAL_MESSAGE）、または合計が 1 円以上でカードのトークンが無い
            （_SOURCE_REQUIRED_MESSAGE）
    """
    # 1. 合計が 1 円以上: カードで払う。トークンが無ければ 400（合計と expected_total の照合のあと）
    if total > 0:
        if not body.source_id:
            raise HTTPException(400, _SOURCE_REQUIRED_MESSAGE)
        return False
    # 2. 合計が 0 円: 全額ポイント払いの条件をすべて満たすときだけ通す
    if (total == 0
            and body.delivery_method in FREE_ORDER_DELIVERY_METHODS
            and shipping_fee == 0
            and subtotal > 0
            and body.points_to_use == subtotal
            and member_id is not None
            and body.expected_total == 0
            and body.expected_points_used is not None
            and body.expected_points_used == body.points_to_use):
        return True
    # 3. それ以外の 0 円以下は今までどおり断る
    raise HTTPException(400, _ZERO_TOTAL_MESSAGE)


def _create_order_with_attempts(body: 'OrderBody', authorization: Optional[str] = None) -> dict:
    """checkout_id 付きの注文の流れ。checkout_attempts を唯一の状態の源にして、在庫・決済・保存を進める。

    1. 旧注文の照会 → 試行の振り分け（_begin_attempt）。2. イベント受け取りなら引換番号を確保し（045）、購入内容を
    snapshot に確定して保存し、在庫を原子的に確保。
    3. 試行がまだ processing かを確かめてから Square の注文を作り、ID を（processing を条件に）保存して決済
    （recover が failed に確定した試行では、Square の注文作成・決済に進まない）。
    4. 決済成功（payment.status=COMPLETED）を記録し、snapshot から注文を保存。
    （044）全額ポイント払い（合計 0 円。_is_free_order が True）は、2 のあと 3・4 の Square に進まず、
    _finish_free_attempt で processing のまま注文を保存する（保存できなければ在庫とポイントを戻して failed）。

    Args:
        body: 注文の入力（checkout_id あり）。送料はこの中で（新しい購入・新しい試行のときだけ）引いて照合する
        authorization: Authorization ヘッダーの値（会員用のアクセストークン。無ければ None）。
            既存の試行・注文の復旧判定（_begin_attempt）が済み、新しい snapshot を作るときにだけ order_member_or_none で
            確かめる（どんな失敗でもゲスト扱いで、例外にならない）。有効な会員なら snapshot の order に member_id を入れる。
            member_id は購入内容の指紋に含めない。再送・復旧は snapshot の値だけを使う（再送時のログイン状態で所有者を変えない）

    Returns:
        新しく保存したとき {'order_id', 'points_used', 'points_awarded', 'total'}。
        再送で既存の注文を返すときは {'order_id'} だけ（従来と同じ）

    Raises:
        HTTPException: create_order と同じ
    """
    cid = body.checkout_id
    # 1. 旧注文の照会と試行の振り分け。成功応答が返れば、決済も在庫確保もせずそれを返す
    #    送料の照合・読み込み（409/503）は、新しい行を作る直前（_begin_attempt の precheck）か、次の試行に進んだ直後に行う。
    #    再送の復旧（支払い済みの注文の保存など）では送料を読まないので、送料表の障害・変更に影響されない
    # 変数の内容: fee_box: 送料を 1 回だけ引くための入れ物（precheck で引いた値を再利用する）。
    fee_box: list[tuple[int, dict[int, dict], dict[int, dict[str, int]]]] = []

    def _fee() -> tuple[int, dict[int, dict], dict[int, dict[str, int]]]:
        """送料（合計と内訳）を（まだなら）計算して返す。商品の小計の照合（expected_subtotal 指定時）も同時に行う（事前照合）。

        _begin_attempt の precheck（新しい行を作る直前）と、試行が決まったあとの購入内容の確定の両方から呼ばれる。
        ここでの送料表・送料の計算と事前照合のための商品の読み込みは最初の 1 回だけにする（fee_box に結果を入れて再利用する）。
        ただし、商品はこの事前照合とは別に、行を作ったあと（購入内容の確定の段階。在庫確保の前）に呼び出し側が
        _load_products で必ず読み直し、その価格で小計（_check_subtotal）と送料（_recheck_shipping）を照合し直す。
        小計指定付きの新規注文では商品を 2 回読む（事前照合で 1 回、在庫確保の前の読み直しで 1 回）。
        小計の指定が無い場合や、failed から新しい試行に進んだ（precheck を通らない）場合は、事前照合で商品を読まないので、
        商品を読むのは在庫確保の前の 1 回だけ。

        Returns:
            (送料の合計（円）, 発送サイズごとの内訳 {サイズ: {"quantity": 個数, "amount": 小計}},
             計算に使った送料表 {サイズ: {都道府県名: 送料}}) のタプル

        Raises:
            HTTPException(409): 商品の小計が違う（price_changed）・送料が違う（shipping_fee_changed）場合
            HTTPException(503): 送料表・発送サイズを確認できない場合
            HTTPException(400): 未対応の都道府県・購入できない商品などの場合
        """
        # 1. まだ計算していなければ、小計の照合と送料の計算をして入れ物に入れる（失敗は例外のまま呼び出し側へ）
        # 2. 入れ物の値（1 回目の計算結果）を返す
        if not fee_box:
            fee_box.append(_resolve_fee_and_price(body))
        return fee_box[0]

    # 変数の内容: member_box: 会員判定の結果 (ユーザー ID, 理由) を 1 回だけ求めて入れておく入れ物。
    member_box: list[tuple[Optional[str], str]] = []

    def _member() -> tuple[Optional[str], str]:
        """会員判定の結果を（まだなら）求めて返す。

        ポイントを使う注文は理由も要るので order_member_status、使わない注文は従来どおり order_member_or_none を使う
        （どちらも例外を出さない）。precheck と購入内容の確定の両方から呼ばれても、Auth を呼ぶのは 1 回だけ。

        Returns:
            (会員のユーザー ID（ゲストなら None）, 理由（app.auth の MEMBER_STATUS_*）)
        """
        # 1. まだなら判定して入れ物に入れ、入れ物の値を返す
        if not member_box:
            if body.points_to_use > 0:
                member_box.append(order_member_status(authorization))
            else:
                mid = order_member_or_none(authorization)
                member_box.append((mid, 'member' if mid else 'guest'))
        return member_box[0]

    def _precheck() -> None:
        """新しい行を作る直前の検査（_begin_attempt の precheck）。送料・小計の照合に加え、ポイントと合計を事前に確かめる。

        ポイントを使う注文は、会員を確かめられなければ（Auth の障害を含む）ここで 409 にする（行を作らない）。
        ポイントも画面の合計（expected_total）も指定が無く、カードのトークン（source_id）もあれば、従来どおり送料と小計の照合だけ
        （商品の読み込みを増やさない）。（044）トークンが無ければ、合計を出して 0 円の条件・トークンの要否もここで確かめる
        （合計が 1 円以上でトークンが無い注文の行を作らない）。

        Raises:
            HTTPException: _fee・_load_products・_check_points と同じ（409・400・404・503）

        Returns:
            なし。
        """
        # 1. 送料と小計（expected_subtotal があれば）の照合
        shipping_fee = _fee()[0]
        # 2. ポイント・合計の指定があるとき、またはカードのトークンが無いときだけ、商品を読んで小計を出し、ポイントと合計を確かめる
        if body.points_to_use > 0 or body.expected_total is not None or body.expected_points_used is not None \
                or not body.source_id:
            member_id, member_status = _member() if body.points_to_use > 0 else (None, 'guest')
            if body.points_to_use > 0 and member_id is None:
                # 2-1. 会員を確かめられない（商品を読む前に断る）
                _check_points(body, None, member_status, 0, shipping_fee)
            product_map = _load_products(body)
            subtotal = _subtotal_of(body, product_map)
            total = _check_points(body, member_id, member_status, subtotal, shipping_fee)
            # 2-2. （044）合計 0 円の条件と、合計が 1 円以上のときのカードのトークンの有無（400）
            _is_free_order(body, member_id, subtotal, shipping_fee, total)

    early, attempt_no = _begin_attempt(body, _checkout_fingerprint(body), precheck=_precheck)
    if early is not None:
        return early
    # 2. 購入内容（価格・送料・合計）を確定して snapshot に保存し、在庫を確保する。
    #    確保前に失敗したら試行を failed にして押し直しを通す（行の更新に失敗したら決済にも在庫確保にも進まない）
    try:
        # 2-1. 送料（precheck で計算済みならその値。failed から新しい試行に進んだときはここで初めて計算する）
        shipping_fee, shipping_breakdown, shipping_rates = _fee()
        # 2-2. 在庫確保の前に商品を必ず読み直す（小計指定付きの新規注文では、precheck の事前照合に続いて 2 回目の読み込み。
        #      事前照合のあとに管理者が価格・発送サイズを変えていても、ここで読んだ値で照合し、snapshot に入れる）
        product_map = _load_products(body)
        # 読み直した価格で小計を計算し、画面の小計と違えば 409（price_changed。送料の照合より先に見る）
        subtotal = _subtotal_of(body, product_map)
        _check_subtotal(body, product_map, subtotal, shipping_rates, shipping_fee)
        # 商品を読んだ時点の発送サイズで送料を計算し直す（読み込みの間の商品更新で送料が変わっていたら 409）
        shipping_breakdown = _recheck_shipping(body, product_map, shipping_rates, shipping_fee)
        # 2-3. 会員判定（既存の試行・注文の復旧判定は上の _begin_attempt で済んでいる。precheck で判定済みならその結果）。
        #      ポイントを使わない注文は従来どおり、どんな失敗でもゲスト（None）として続ける
        # 変数の内容: member_id: 有効な会員のユーザー ID（ゲストなら None）、member_status: 判定の理由。
        member_id, member_status = _member()
        # 2-4. 読み直した小計・送料と、DB のスイッチ・残高で、ポイントと合計を確かめる（違えば 409。この試行は failed にする）
        #      合計 = 小計 - 使用ポイント + 送料
        total = _check_points(body, member_id, member_status, subtotal, shipping_fee)
        # 2-4-1. （044）合計 0 円は、全額ポイント払いの条件（event・combined・送料 0・使用 = 小計・会員・expected_* あり）を
        #        すべて満たすときだけ通す（満たさなければ 400）。合計が 1 円以上でカードのトークンが無ければ 400。
        #        どちらも在庫とポイントの確保の前なので、下の except で試行を failed にするだけ（何も戻すものは無い）
        # 変数の内容: is_free: 全額ポイント払い（カードの決済なし）の注文なら True。
        is_free = _is_free_order(body, member_id, subtotal, shipping_fee, total)
        # 2-4-2. （045）イベント受け取りなら、金額・トークンの照合がすべて済んだここで引換番号を確保する（snapshot に入れるため）。
        #        鍵は checkout_id なので、失敗のあと次の試行に進んでも同じ番号になる。確保できなければ 503 で、
        #        在庫・ポイントの確保にも Square にも進まない（下の except で試行を failed にする）
        if body.delivery_method == 'event':
            body._pickup_code = _reserve_pickup_code(body.event_id, cid)
        snapshot = _build_snapshot(body, product_map, subtotal, shipping_fee, total)
        # 2-5. ポイントを使うときは snapshot の order に points_used を入れる（DB の attempt_reserve_v2 が、合計の式と
        #      引数の使用ポイントと照合する）。使わないときはキー自体を入れない（従来の snapshot と同じ形のまま）
        if body.points_to_use > 0:
            snapshot['order']['points_used'] = body.points_to_use
        # 2-6. 会員の注文なら snapshot の order に member_id を入れる。ゲストのときはキー自体を入れない。
        #      DB 側（attempt_reserve_v2・attempt_save_order）は、その時点で有効な会員かを確かめ直す
        if member_id:
            snapshot['order']['member_id'] = member_id
        if not _attempt_update_strict(cid, attempt_no, {'snapshot': snapshot}, ('processing',)):
            raise HTTPException(500, _ATTEMPT_DB_ERROR_MESSAGE)
        # 2-7. 在庫とポイントを 1 トランザクションで確保する（ポイントを使わない注文も同じ関数。付与の率が返る）
        # 変数の内容: point_rate_bp: 付与に使う率（ゲスト・スイッチ OFF なら 0）。
        point_rate_bp = _reserve_attempt_stock(cid, attempt_no, snapshot['items'], body.points_to_use)
    except _AttemptSuperseded:
        # 2-x. 試行がほかの要求に追い越されていた（在庫は減らしていない）。この行はもう自分の試行ではないので、
        #      後始末（failed への更新）はせず、そのまま 429 を返す（画面は checkout_id を保つ）
        raise
    except Exception:
        # 2-y. 在庫確保の前後の失敗: 在庫を戻し（確保していれば）、試行を failed にする。在庫を確保していなければ
        #      snapshot（氏名・メール・住所）も同じ更新で消す（_fail_attempt）
        _fail_attempt(cid, attempt_no)
        raise

    # 2-z. （044）全額ポイント払い（合計 0 円）: Square の注文も決済も作らず、そのまま保存する。
    #      保存できなければ、在庫とポイントを戻して failed にし「注文は確定していません」の 500（_finish_free_attempt）
    if is_free:
        return _finish_free_attempt(cid, attempt_no, snapshot, point_rate_bp)

    # 3. Square 決済（確定失敗なら在庫を戻して failed。結果不明なら在庫を戻さず uncertain）
    # 変数の内容: square_order_id: 先に作った Square の注文 ID（作成前の失敗では None）、payment_id: 決済の支払い ID。
    square_order_id = None
    try:
        # 3-0. Square に触れる前に、この試行がまだ processing（試行の番号も同じ）かを 1 つの UPDATE で確かめる
        #      （updated_at だけを更新する。5 分を過ぎて止まっていた要求が再開したとき、その間に recover が
        #      failed に確定させた・別の要求が次の試行に進めた試行のまま、Square の注文を作らない）。
        #      確かめてから注文 ID を保存するまでの間に状態が変わっても、下の 3-2 の保存が processing を条件にしている
        #      ので保存できず、作った注文を取り消して決済には進まない（支払いを防ぐのは 3-2 の条件）
        if not _attempt_update_strict(cid, attempt_no, {}, ('processing',)):
            logger.error('Square の注文を作る前に試行の状態が変わっていました（checkout %s・試行 %s）', cid[:8], attempt_no)
            raise HTTPException(500, _ATTEMPT_DB_ERROR_MESSAGE)
        # 3-1. 商品明細と送料を分けた注文を先に作る
        #      ポイントを使うときは、商品の行ごとに按分した値引きを付ける（送料には掛けない。合計は値引き後の total）
        square_order_id, square_order_version = _create_square_order(
            [(product_map[i.product_id]['name'], product_map[i.product_id]['price'], i.quantity) for i in body.items],
            shipping_breakdown, total, cid, attempt_no, points_used=body.points_to_use,
        )
        # 3-2. Square の注文 ID の保存を決済の前提にする（保存できなければ、結果不明時に照会できないので決済しない）
        if not _attempt_update_strict(cid, attempt_no, {'square_order_id': square_order_id}, ('processing',)):
            _cancel_square_order(square_order_id, square_order_version, _idem_key(cid, 'cancel', attempt_no))
            raise HTTPException(502, _SQUARE_ERROR_MESSAGE)
        # 3-3. 決済する。確定失敗（402 など）は作った注文を取り消してから元のエラーを返す
        try:
            payment_id = _charge_square(body.source_id, total, square_order_id, cid, attempt_no, require_completed=True)
        except HTTPException:
            _cancel_square_order(square_order_id, square_order_version, _idem_key(cid, 'cancel', attempt_no))
            raise
        # 3-4. 決済成功（COMPLETED）を記録する（記録に失敗しても、注文の保存は続ける）
        _attempt_mark(cid, attempt_no, {'status': 'charged', 'square_payment_id': payment_id}, ('processing',))
    except _PaymentUncertain:
        _attempt_mark(cid, attempt_no, {'status': 'uncertain'}, ('processing',))
        raise _uncertain_charge_response(body, square_order_id, total, cid, attempt_no, body.points_to_use)
    except Exception:
        # 確定失敗: 在庫（と確保したポイント）を 1 度だけ戻し、試行を failed にする（Square の注文の取り消しは上で試みている。完了の確認はしない）
        _fail_attempt(cid, attempt_no, square_order_id)
        raise

    # 4. 注文を snapshot の内容で保存する（失敗は status を charged のまま、在庫とポイントを戻さず 500）
    return _finish_attempt(cid, attempt_no, snapshot, payment_id, point_rate_bp)


def _create_order_plain(body: 'OrderBody', shipping_fee: int, shipping_breakdown: dict[int, dict], shipping_rates: dict[int, dict[str, int]]) -> dict:
    """checkout_id が無い注文の流れ（従来どおり。試行の記録はしない）。

    在庫確保 → Square 決済 → 注文の保存。決済が確定失敗なら在庫を戻し、結果不明なら戻さず管理者に通知する。

    Args:
        body: 注文の入力（checkout_id なし）
        shipping_fee: 送料の合計（円）
        shipping_breakdown: 先に計算した送料の内訳（商品を読み直したあと計算し直した内訳に置き換える）
        shipping_rates: 送料計算に使った送料表（商品を読み直したあとの再計算に使う）

    Returns:
        {'order_id': 注文 ID}

    Raises:
        HTTPException: create_order と同じ
    """
    # 1. 商品の確認と在庫の確保
    # 変数の内容: product_map: 注文対象の商品情報、reserved: 決済失敗時に戻す在庫、subtotal: 商品小計、item: 小計へ加える注文商品、total: 送料を含む決済額。
    product_map = _load_products(body)
    # 読み直した価格で小計を計算し、画面の小計と違えば 409（price_changed。送料の照合より先に見る）
    subtotal = _subtotal_of(body, product_map)
    _check_subtotal(body, product_map, subtotal, shipping_rates, shipping_fee)
    # 商品を読んだ時点の発送サイズで送料を計算し直す（読み込みの間の商品更新で送料が変わっていたら 409）
    shipping_breakdown = _recheck_shipping(body, product_map, shipping_rates, shipping_fee)
    total = subtotal + shipping_fee
    # 画面で見た合計（expected_total）の指定があれば照合する（この流れではポイントを使わないので 小計 + 送料）
    if body.expected_total is not None and body.expected_total != total:
        raise _points_error('total_changed', 'お支払いの合計が変わりました。金額をご確認のうえ、もう一度お試しください。',
                            subtotal=subtotal, shipping_fee=shipping_fee, points_used=0, total=total)
    # 合計が 1 円未満の注文は、在庫確保の前に断る（この流れではポイントを使えないので、全額ポイント払いも 400 のまま）
    if total < 1:
        raise HTTPException(400, _ZERO_TOTAL_MESSAGE)
    # （044）合計が 1 円以上なのにカードのトークンが無ければ、在庫確保の前に断る
    if not body.source_id:
        raise HTTPException(400, _SOURCE_REQUIRED_MESSAGE)
    # （045）イベント受け取りなら、在庫確保の前に引換番号を確保する（できなければ 503。まだ何も戻すものは無い）。
    # 鍵はこの要求で 1 回だけ作る UUID（候補の作り直しの間は _reserve_pickup_code の中で使い回す）
    if body.delivery_method == 'event':
        body._pickup_code = _reserve_pickup_code(body.event_id, str(uuid.uuid4()))
    reserved = _reserve_stock(body, product_map)

    # 2. Square 決済（失敗したら在庫を戻す。時間切れのときは決済された可能性があるので戻さない）
    # 変数の内容: square_order_id: 先に作った Square の注文 ID（作成前の失敗では None）。
    square_order_id = None
    try:
        # 2-1. 商品明細と送料を分けた注文を先に作る（失敗は未決済なので下の except で在庫を戻す）
        square_order_id, square_order_version = _create_square_order(
            [(product_map[i.product_id]['name'], product_map[i.product_id]['price'], i.quantity) for i in body.items],
            shipping_breakdown,
            total,
        )
        # 2-2. その注文を指定して決済する。確定失敗（402 など）は作った注文を取り消してから元のエラーを返す
        try:
            payment_id = _charge_square(body.source_id, total, square_order_id)
        except HTTPException:
            _cancel_square_order(square_order_id, square_order_version)
            raise
    except _PaymentUncertain:
        raise _uncertain_charge_response(body, square_order_id, total)
    except Exception:
        _rollback_stock(reserved)
        raise

    # 3. 注文の保存（失敗したら課金済みなので管理者に知らせる）
    try:
        # 変数の内容: order: 決済後に DB へ保存した注文レコード。
        order = _save_order(body, product_map, subtotal, shipping_fee, payment_id)
    except Exception as e:
        logger.critical('決済は成功したが注文の保存に失敗しました（Square Payment ID: %s）: %s', payment_id, error_summary(e))
        _notify_admin_critical(
            '課金済み注文レコード作成失敗',
            f'課金が完了しましたが注文レコードの作成に失敗しました。\n\n'
            f'Square Payment ID: {payment_id}\n'
            f'顧客: {body.customer_name} <{body.customer_email}>\n'
            f'金額: {fmt_yen(total)}\n'
            f'{_pickup_note(body)}\n'
            f'Squareダッシュボードで確認し、手動で注文を処理してください。\n'
            f'エラー: {error_summary(e)}',
        )
        raise HTTPException(500, _PAID_SAVE_ERROR_MESSAGE)

    # 4. 購入確認メールと管理者通知（失敗しても注文は成立）
    _send_confirmation(order, body, product_map, payment_id)
    _notify_admin(order, body, product_map)
    return {'order_id': order['id']}


@router.post('')
def create_order(body: OrderBody, request: Request, authorization: Optional[str] = Header(None)) -> dict:
    """注文を作成する。在庫確保→Square決済→DB保存の順で処理し、各段階でロールバックを持つ。

    checkout_id が無ければ従来の流れ（_create_order_plain）。有れば checkout_attempts に途中経過を記録する流れ
    （_create_order_with_attempts。在庫の確保・返却・注文の保存は DB 関数で原子的に行う）。

    Args:
        body: 注文情報（顧客情報・配送先・商品リスト・Squareトークンなど）
        request: 回数制限に使う送り元の IP を読むためのリクエスト
        authorization: Authorization ヘッダー（任意。ログイン中の会員のアクセストークン）。checkout_id の流れで
            新しい snapshot を作るときだけ見る。無効・未確認・管理者・障害などはすべてゲストとして続ける（401・403 は返さない）。
            checkout_id の無い従来の流れ（_create_order_plain）では使わない（会員の注文にしない）

    Returns:
        {"order_id": "<uuid>"} の辞書。checkout_id 付きの流れで新しく保存したときは、
        {"order_id", "points_used": 使ったポイント, "points_awarded": 付与ポイントの見込み, "total": 支払いの合計} を返す
        （キーの追加だけ。再送で既存の注文を返すとき・checkout_id の無い流れは {"order_id"} だけ）

    Raises:
        HTTPException(400): 未対応の都道府県、購入不可商品、または合計が 0 円の場合（ただし checkout_id 付きの流れで、
            event・combined・送料 0・使用ポイント = 小計・会員・expected_total = 0・expected_points_used ありをすべて満たす
            全額ポイント払いは除く。044）。合計が 1 円以上で source_id が無い場合（expected_total の照合のあと）。
            checkout_id の無い流れで points_to_use（または expected_points_used）が 1 以上の場合
        HTTPException(409): ポイント・合計の確認（detail.code）: points_member_required（会員を確かめられない。
            Auth の障害なら retryable=true と「時間をおいて再度」の文言）・points_disabled・points_over_limit（max_points 付き）・
            points_insufficient（balance 付き）・points_changed・total_changed（subtotal・shipping_fee・points_used・total 付き）・
            member_unavailable・invalid_points・invalid_items（DB の確保での拒否）
        HTTPException(503): ポイントの設定・残高を読めない場合（code=points_unavailable）
        HTTPException(503): 送料表を確認できない場合（決済・在庫確保の前）
        HTTPException(503): イベント受け取りの引換番号を確保できない場合（決済・在庫確保の前。045）
        HTTPException(402): Square 決済が失敗した場合
        HTTPException(404): 商品が存在しない場合
        HTTPException(409): 在庫不足・在庫競合、同じ checkout_id が別の購入内容に使われた場合、
            expected_subtotal が商品の小計と違う場合（detail は {"code": "price_changed", "message", "subtotal",
            "shipping_fee"（計算できなければ null）} の辞書。送料も違うときはこちらを優先）、
            または expected_shipping_fee が送料と違う場合（detail は {"code": "shipping_fee_changed", ...} の辞書）
        HTTPException(429): 同じ IP から短時間に送りすぎた、または同じ購入の処理が続いている・競合した場合
        HTTPException(500): Square 未設定、旧注文・checkout_attempts の DB エラー（決済の前）、または注文の保存失敗の場合。
            全額ポイント払いの保存失敗は「注文は確定していません。もう一度お試しください。」（在庫とポイントは戻して failed）
        HTTPException(502): Square につながらない・応答が読めない・時間切れ・再送時に結果を確認できない場合
    """
    # 1. 回数制限と設定の確認
    order_limiter.check(client_ip(request))
    if not SQUARE_ACCESS_TOKEN:
        raise HTTPException(500, 'Square が設定されていません')
    # 2. checkout_id の有無で流れを分ける。
    #    checkout_id なし: 送料を最初に引いて照合する（503・400・409。在庫・決済の前）。
    #    checkout_id あり: 再送の復旧を送料表の障害に巻き込まないため、新しい購入のときだけ流れの中で引く
    #    どちらも、expected_subtotal があれば商品の小計を送料より先に照合する（price_changed を優先）
    if body.checkout_id:
        return _create_order_with_attempts(body, authorization)
    # 2-1. checkout_id の無い従来の流れではポイントを使えない（試行の記録が無いと、確保したポイントを確実に戻せないため）
    if body.points_to_use > 0 or (body.expected_points_used or 0) > 0:
        raise HTTPException(400, _POINTS_PLAIN_MESSAGE)
    fee, breakdown, rates = _resolve_fee_and_price(body)
    return _create_order_plain(body, fee, breakdown, rates)


@router.post('/recover')
def recover_order(body: RecoverBody, request: Request) -> dict:
    """前回の注文（同じ checkout_id の購入）の状況を確かめ、決済済みで保存されていない注文があれば保存する。

    Square で決済が済んだのに注文の保存に失敗し、さらに送料表を読めない（503）ときでも、購入画面が復旧できるように
    するための窓口。新しい決済（Square の注文作成・支払い）は始めず、送料表も商品の価格も読まない。
    判定と復旧は checkout_attempts の行と、その snapshot（決済の前に確定した購入内容）だけで行う。
    入力が checkout_id だけなので、購入内容の照合（指紋）はしない（行の snapshot を正とする）。

    Args:
        body: {"checkout_id": UUID}
        request: 回数制限に使う送り元の IP を読むためのリクエスト

    Returns:
        {"order_id": "<uuid>"}（POST /api/orders の成功と同じ形）。次のどれか:
        - completed の試行の注文
        - 今回復旧して保存した注文（決済済みで未保存だったもの）
        - 試行の行が無く、orders.checkout_id に明細付きの注文がある旧形式（030 より前）の注文（指紋は照合しない）

    Raises:
        HTTPException(404): 復旧するもの（決済済みの未保存の注文）が無いと確定した場合
            （detail は {"code": "no_pending_order", "message": "確認できる注文はありません。"}）。次の場合がある:
            - 試行の行が無く、orders にも同じ checkout_id の注文が無い（状態は変えない）
            - failed・在庫を返却済み（released）の試行（状態は変えない。ただし failed で在庫が確保中のまま残っていれば、
              先に attempt_release_stock で 1 度だけ戻す）
            - uncertain・5 分を過ぎた processing で、Square の注文 ID が無い（決済していない）試行。
              副作用として、「試行の番号が同じ・status が processing / uncertain・Square の注文 ID と支払い ID が空のまま」を
              条件に試行を failed に確定させてから、確保していた在庫を attempt_release_stock で 1 度だけ戻す
              （止まっていた元の要求が再開しても、failed の試行では Square の注文作成・決済に進まない）
            - uncertain・5 分を過ぎた processing で、Square の注文が取り消し済み・支払いなしと確認できた試行。
              副作用として、確保していた在庫を attempt_release_stock で 1 度だけ戻し（Square の注文が OPEN なら先に取り消す）、
              試行を failed にする
            どの場合も試行の番号は変えず、新しい試行・新しい決済には進めない（次の POST /api/orders が failed から新しい試行に進む）
        HTTPException(422): checkout_id が UUID でない場合
        HTTPException(429): 同じ IP から短時間に送りすぎた（POST /api/orders と回数を共有）、
            または 5 分以内の processing（前の処理が続いている。状態は変えない）の場合。
            照会の間に別タブが新しい試行に進めた場合も、読み直した最新の行が処理中なら 429
        HTTPException(500): Square 未設定（照会が必要なとき）、checkout_attempts の DB エラー、
            completed なのに注文が無い、既存の注文（completed・旧形式）に明細が無い（管理者に通知する）、
            決済済みの注文の保存に失敗した場合
        HTTPException(502): Square で支払いを確認できない場合（POST /api/orders の再送と同じ。状態は uncertain のまま）
        HTTPException(503): いまは状況を確認できない場合（detail は {"code": "recover_unavailable", "message":
            "いまは注文の状況を確認できません。時間をおいてもう一度お試しください。"}）。次の場合がある:
            - Square の取り消しを確認したあと、在庫の返却（attempt_release_stock）の呼び出しが失敗した
              （在庫は確保中・status は今のまま。管理者に CRITICAL を通知する）
            - Square の注文 ID が無い試行を failed にしたあと、または failed で在庫が残っていた試行で、在庫の返却の呼び出しが
              失敗した（在庫は確保中・status は failed。管理者に CRITICAL を通知する。次の recover か POST /api/orders が返却をやり直す）
            - 試行の行が無く、旧形式の注文の照会（orders）に失敗した
            - 処理中に行が別の要求で変わり、読み直して判定し直しても、もう一度食い違った
    """
    # 1. 回数制限（POST /api/orders と同じ制限を共有する）
    order_limiter.check(client_ip(request))
    cid = body.checkout_id
    # 2. 404 の前に対象 ID を封鎖する。注文と競合したら最新行で一度だけ判定し直す。
    for _ in range(2):
        row = _attempt_get(cid)
        try:
            return _recover_legacy_order(cid) if row is None else _recover_judge(cid, row)
        except _AttemptChanged:
            continue
        except HTTPException as exc:
            if exc.status_code != 404 or not isinstance(exc.detail, dict) or exc.detail.get('code') != 'no_pending_order':
                raise
        # 3. 旧形式注文が存在しないことを再確認してから、同じ主キーの挿入・更新を直列化する。
        try:
            existing = _find_order_by_checkout_id(cid)
            if existing:
                return _existing_order_response(existing, None)
            sealed = admin_supabase.rpc('attempt_seal_recovery', {
                'p_checkout_id': cid, 'p_attempt_no': row['attempt_no'] if row else None,
            }).execute().data
            if not isinstance(sealed, bool):
                raise ValueError('封鎖結果の形式が不正です')
            if not sealed:
                continue
            # 4. 封鎖直前に保存された旧形式注文を見落とさない。
            existing = _find_order_by_checkout_id(cid)
            if existing:
                return _existing_order_response(existing, None)
        except HTTPException:
            raise
        except Exception as e:
            logger.error('recover の購入 ID 封鎖に失敗しました: %s', error_summary(e))
            raise _recover_unavailable_error()
        raise HTTPException(404, {'code': 'checkout_sealed', 'message': '確認できる注文はありません。新しい購入手続きでご注文ください。'})
    logger.warning('recover の対象が変更されたため確認できません（checkout %s）', cid[:8])
    raise _recover_unavailable_error()


def _recover_legacy_order(cid: str) -> dict:
    """recover で試行の行が無いとき、旧形式（030 より前）の注文を orders.checkout_id で照会して返す。

    030 より前の注文は checkout_attempts に行が無く、orders.checkout_id だけに記録がある。POST /api/orders の再送は
    その注文を返す（_lookup_legacy_order）ので、recover も同じ注文を同じ形で返す。入力が checkout_id だけなので、
    購入内容（指紋）の照合はしない（completed の行から既存の注文を返すときと同じ）。

    Args:
        cid: 購入ごとの UUID（正規形）

    Returns:
        {"order_id": "<uuid>"}（明細付きの既存の注文）

    Raises:
        HTTPException(404): 注文も無い（code=no_pending_order。状態は何も変えない）
        HTTPException(500): 注文はあるが明細が無い・明細の確認に失敗した（_existing_order_response と同じく管理者に通知する）
        HTTPException(503): orders の照会に失敗した（code=recover_unavailable。「注文は無い」と言い切れないので
            再注文を案内させない）
    """
    # 1. orders を checkout_id で引く。照会の失敗は 404 ではなく 503（時間をおいて再確認させる）
    try:
        existing = _find_order_by_checkout_id(cid)
    except Exception as e:
        logger.error('recover で旧注文の照会に失敗しました: %s', error_summary(e))
        raise _recover_unavailable_error()
    # 2. 注文が無ければ、確認できる注文は無い
    if not existing:
        raise _no_pending_error()
    # 3. 明細の有無を確かめて返す（明細が無ければ明細欠落の通知と 500。購入者は分からないので body は None）
    return _existing_order_response(existing, None)


def _recover_judge(cid: str, row: dict) -> dict:
    """recover の 1 回分の判定。Square 設定の確認と、既存の試行の判定（新しい試行には進めない）を行う。

    Args:
        cid: 購入ごとの UUID（正規形）
        row: checkout_attempts の行（最初に読んだもの、または読み直したもの）

    Returns:
        {"order_id": "<uuid>"}（完了済みの注文、または今回復旧して保存した注文）

    Raises:
        HTTPException: recover_order の Raises と同じ（404・429・500・502・503）
        _AttemptChanged: 処理中に行が別の要求で変わった場合（呼び出し側が読み直す）
    """
    # 1. Square への照会が要る状態（結果不明・決済済み・5 分を過ぎた処理中）で Square が未設定なら、POST と同じく 500
    status = row.get('status')
    if status == 'blocked':
        raise _no_pending_error()
    needs_square = status in ('uncertain', 'charged') or (status == 'processing' and not _is_recent(row.get('updated_at')))
    if needs_square and not SQUARE_ACCESS_TOKEN:
        raise HTTPException(500, 'Square が設定されていません')
    # 2. 完了済み → 既存の注文、処理中 → 429、決済済み・結果不明 → 既存の復旧、それ以外 → 404（新しい試行には進めない）
    result, _ = _judge_existing_attempt(cid, row, None, allow_advance=False)
    if result is None:
        # 3. allow_advance=False では起きない想定。念のため状態を変えずに「復旧するものが無い」扱いにする
        logger.error('recover で想定外の判定結果になりました（checkout %s）', cid[:8])
        raise _no_pending_error()
    return result


@router.get('')
def list_orders(_=Depends(require_auth)) -> list[dict]:
    """全注文を新着順で返す（管理者のみ）。

    Returns:
        注文の行のリスト

    Args:
        _: 認証依存として注入される値（この関数では使用しません）。
    """
    # 1. orders を作成日の新しい順に全件読んで返す。
    return admin_supabase.table('orders').select('*').order('created_at', desc=True).execute().data


@router.get('/{order_id}/fulfillment-date')
def get_fulfillment_date(order_id: str, _=Depends(require_auth)) -> dict:
    """管理者が記録した配達日または引渡日と、その訂正履歴を返す（040）。

    Args:
        order_id: 注文の ID（UUID 形式でなければ 404）
        _: 認証確認のために注入される値（この関数内では使用しません）

    Returns:
        'current'（最新の記録。記録が無ければ None）と 'history'（版の新しい順の記録のリスト）を持つ dict

    Raises:
        HTTPException(404): ID の形が違う・注文が存在しない場合
        HTTPException(503): 履歴を読めない・応答の形が不正な場合
    """
    if not is_uuid(order_id):
        raise HTTPException(404, '注文が見つかりません')
    # 1. 注文自体が無い場合は、履歴が空の注文とは区別する。
    fetch_one_or_404(admin_supabase.table('orders').select('id').eq('id', order_id))
    try:
        # 2. 最初に読んだ範囲を版の降順でたどる。取得中の新しい追記で行がずれないようにする。
        history = []
        before_revision = None
        while True:
            query = (admin_supabase.table('order_fulfillment_date_history')
                     .select('fulfillment_date,revision,recorded_at,recorded_by,reason')
                     .eq('order_id', order_id))
            if before_revision is not None:
                query = query.lt('revision', before_revision)
            rows = query.order('revision', desc=True).limit(500).execute().data
            if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
                raise ValueError('履歴の応答が不正です')
            for row in rows:
                revision = row.get('revision')
                if type(revision) is not int or revision < 1 or (before_revision is not None and revision >= before_revision):
                    raise ValueError('履歴の版が不正です')
                before_revision = revision
            history.extend({'date': row['fulfillment_date'], 'revision': row['revision'],
                            'recorded_at': row['recorded_at'], 'recorded_by': row['recorded_by'],
                            'reason': row['reason']} for row in rows)
            if len(rows) < 500:
                break
        return {'current': history[0] if history else None, 'history': history}
    except Exception as e:
        logger.error('配達日・引渡日の履歴を確認できませんでした: %s', error_summary(e))
        raise HTTPException(503, '履歴を確認できません。時間をおいてお試しください。') from None


@router.put('/{order_id}/fulfillment-date')
def record_fulfillment_date(order_id: str, body: FulfillmentDateBody, admin=Depends(require_auth)) -> dict:
    """管理者が確認した配達日・引渡日を、競合を検出して履歴に追加する（040）。

    Args:
        order_id: 注文の ID（UUID 形式でなければ 404）
        body: 日付・画面が読んだ版・操作の ID・理由
        admin: 認証済みの管理者の情報（操作者の ID を記録に使う）

    Returns:
        記録の結果（'date'・'revision'・'recorded_at'・'recorded_by'・'reason' を持つ dict）

    Raises:
        HTTPException(400): 日付または入力内容が不正な場合
        HTTPException(404): ID の形が違う・注文が存在しない場合
        HTTPException(409): 注文の状態または記録が変更されている場合（版の不一致・同じ操作の競合）
        HTTPException(503): 管理者の ID を確認できない・記録に失敗した場合
    """
    if not is_uuid(order_id):
        raise HTTPException(404, '注文が見つかりません')
    actor = admin.get('id') if isinstance(admin, dict) else None
    if not isinstance(actor, str) or not is_uuid(actor):
        raise HTTPException(503, '管理者情報を確認できません。')
    try:
        # 1. 注文の状態・版を DB が行ロック下で照合し、履歴を追記する。
        result = admin_supabase.rpc('record_order_fulfillment_date', {
            'p_order_id': order_id, 'p_date': body.date.isoformat(),
            'p_expected_revision': body.expected_revision, 'p_operation_id': str(body.operation_id),
            'p_actor_id': actor, 'p_reason': body.reason,
        }).execute().data
        if not isinstance(result, dict) or not all(k in result for k in ('date', 'revision', 'recorded_at', 'recorded_by', 'reason')):
            raise ValueError('記録結果が不正です')
        return result
    except Exception as e:
        code = getattr(e, 'code', None)
        if code == 'P0002':
            raise HTTPException(404, '注文が見つかりません') from None
        if code == '22023':
            raise HTTPException(400, '日付または入力内容が不正です。') from None
        if code in ('P0001', '23505', '40001'):
            raise HTTPException(409, '注文の状態または記録が変更されています。画面を更新してください。') from None
        logger.error('配達日・引渡日を記録できませんでした: %s', error_summary(e))
        raise HTTPException(503, '記録できません。時間をおいてお試しください。') from None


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


@router.post('/{order_id}/cod-shipping-notification')
def notify_cod_shipping(order_id: str, body: CodShippingNotificationBody, _=Depends(require_auth)) -> dict:
    """発送済みのまとめて発送注文について、確定した着払い送料をメールで知らせる。

    送信前に対象行を確保し、同時操作や送信結果不明時の重複送信を防ぐ。

    Args:
        order_id: 注文の ID
        body: 確定した着払い送料（fee）
        _: 認証確認のために注入される値（この関数内では使用しません）

    Returns:
        通知状態を更新した注文。送信結果不明時は手動確認が必要。

    Raises:
        HTTPException(409): まとめて発送の発送済み注文でない・通知済みまたは送信結果の確認が必要な場合
        HTTPException(503): メール送信が設定されていない場合
    """
    if not RESEND_API_KEY:
        raise HTTPException(503, 'メール送信が設定されていません。')
    order = fetch_one_or_404(admin_supabase.table('orders').select('*').eq('id', order_id))
    if order.get('delivery_method') != 'combined' or order.get('status') not in ('shipped', 'delivered'):
        raise HTTPException(409, '発送済みのまとめて発送注文のみ通知できます。')
    # 1. 条件付き更新により、この通知を一度だけ確保する。
    result = (admin_supabase.table('orders').update({'cod_notification_state': 'sending', 'cod_shipping_fee': body.fee})
              .eq('id', order_id).eq('delivery_method', 'combined').in_('status', ['shipped', 'delivered'])
              .is_('cod_notification_state', 'null').execute().data)
    if not result:
        raise HTTPException(409, '通知済み、または送信結果の確認が必要です。')
    order = result[0]
    # 2. 送信結果が不明なら sending のままにし、自動再送しない。
    try:
        email_id = send_mail(RESEND_API_KEY, {
            'from': SENDER, 'to': [order['customer_email']],
            'subject': f'着払い送料のお知らせ（注文番号: {_order_no(order_id)}）| ei8ht plants',
            'text': (f"{order['customer_name']} 様\n\nご注文の商品をヤマト運輸の着払いで発送しました。\n"
                     f"着払い送料は {fmt_yen(body.fee)} です。お受け取り時にお支払いください。\n\n"
                     f"注文番号: {_order_no(order_id)}\n\n{SITE_ORIGIN}/official/contact\n" + NO_REPLY_NOTE),
        })
        if not email_id:
            raise RuntimeError('メール送信結果の ID がありません')
        updated = (admin_supabase.table('orders').update({'cod_notification_state': 'sent',
                   'cod_shipping_notified_at': _now_iso()}).eq('id', order_id)
                   .eq('cod_notification_state', 'sending').execute().data)
        if not updated:
            raise RuntimeError('メール送信結果を保存できません')
        return updated[0]
    except Exception as e:
        logger.error('着払い送料の通知結果を確認できません: %s', error_summary(e))
        raise HTTPException(502, '送信結果を確認できません。再送せず管理者に確認してください。')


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
        # 変数の内容: carrier: 発送に使う配送会社、tracking_lines: 追跡情報のメール本文行、numbers: 追跡番号のリスト。
        tracking_lines = ''
        carrier = order.get('carrier')
        numbers = split_tracking_numbers(order.get('tracking_number'))
        if carrier or numbers:
            tracking_lines += '\n【配送情報】\n'
            if carrier:
                tracking_lines += f'  配送会社: {carrier}\n'
            if numbers:
                # 1 件は従来の書き方、複数は個口の数と連番で並べる
                if len(numbers) == 1:
                    tracking_lines += f'  お問い合わせ番号: {numbers[0]}\n'
                else:
                    tracking_lines += f'  お問い合わせ番号（{len(numbers)} 個口）:\n'
                    for i, num in enumerate(numbers, 1):
                        tracking_lines += f'    {i}. {num}\n'
                # 変数の内容: url_template: 配送会社の追跡 URL テンプレート。
                url_template = CARRIER_TRACKING_URL.get(carrier or '')
                if url_template and '{}' in url_template:
                    # 番号を入れた結果ページへ直接行ける配送会社（佐川急便・日本郵便）。番号ごとに並べる
                    for num in numbers:
                        if len(numbers) == 1:
                            tracking_lines += f'  追跡URL: {url_template.format(num)}\n'
                        else:
                            tracking_lines += f'  追跡URL（{num}）: {url_template.format(num)}\n'
                elif url_template:
                    # 番号を入力して探す検索ページだけの配送会社（ヤマト運輸）。URL と案内は 1 回だけ
                    note = (
                        '（上のページで、お問い合わせ番号を入力して検索してください）'
                        if len(numbers) == 1 else
                        '（上のページで、お問い合わせ番号を入力して検索してください。複数の番号をまとめて検索できます）'
                    )
                    tracking_lines += f'  お問い合わせ番号検索ページ: {url_template}\n  {note}\n'
        # 2. 本文を組み立てて送る
        # 変数の内容: text: 配送先・追跡情報を含む発送通知の本文。
        text = (
            f"{order['customer_name']} 様\n\n"
            'ご注文の商品を発送いたしました。\n\n'
            '─────────────────\n'
            f'【注文番号】  {order_no}\n'
            f'【お届け先】\n{address}\n'
            f'【合計金額】  {fmt_yen(order["total"])}（税込）\n'
            + ('着払い送料は発送後に別途お知らせします。\n' if order.get('delivery_method') == 'combined' else '')
            +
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
    except Exception as e:
        logger.error('発送のお知らせメールの送信に失敗しました: %s', error_summary(e))


# 変数の内容: _CANCEL_VIA_PATCH_MESSAGE: PATCH で cancelled を送られたときの 400 の文言。
_CANCEL_VIA_PATCH_MESSAGE = 'キャンセルは注文の詳細の「キャンセル」ボタン（専用の操作）から行ってください。'
# 変数の内容: _CANCELLED_IMMUTABLE_MESSAGE: キャンセル済みの注文などをトリガーが拒んだときの 409 の文言。
_CANCELLED_IMMUTABLE_MESSAGE = 'キャンセル済みの注文の状態は変えられません。画面を更新してください。'
# 変数の内容: _ORDER_TRIGGER_MARKERS: 041 のトリガーが投げる例外の文言の先頭（どれかを含めば、状態の食い違いとして 409 にする）。
_ORDER_TRIGGER_MARKERS = (
    'order_cancelled_immutable', 'order_cancel_required', 'orders_points_readonly', 'checkout_attempts_guard_points',
)
# 変数の内容: _CANCEL_RETRY_WAIT_SECONDS: order_cancel が 40001（注文の会員が途中で変わった）を返したとき、再試行の前に待つ秒数。
_CANCEL_RETRY_WAIT_SECONDS = 0.2


def _order_trigger_error(e: BaseException) -> bool:
    """DB の例外が、041 のトリガー（キャンセル済みの注文の保護・ポイントの列の保護）の拒否かを返す。

    Args:
        e: DB の呼び出しで起きた例外（postgrest の APIError は message に本文、code に SQLSTATE が入る）

    Returns:
        トリガーの文言を含めば True
    """
    # 1. message 属性と例外の文字列の両方を見る（どちらかに文言が入る）
    text = f'{getattr(e, "message", "")} {e}'
    return any(marker in text for marker in _ORDER_TRIGGER_MARKERS)


@router.post('/{order_id}/cancel')
def cancel_order(order_id: str, _=Depends(require_auth)) -> dict:
    """注文をキャンセルする（管理者のみ）。DB 関数 order_cancel で、付与の取り消し・使用の返却・status の変更を 1 トランザクションで行う。

    Square の返金はしない（Square で返金したら、管理画面でもこの操作でキャンセルする運用）。
    キャンセル済みの注文は他の状態に戻せない（API とトリガーの両方）。

    Args:
        order_id: 注文の ID（UUID でなければ 404）
        _: 管理者の確認（require_auth）。値は使わない

    Returns:
        {"result": "cancelled"（今回キャンセルした）| "already_cancelled"（キャンセル済み。何も変えない）,
         "points_revoked": 取り消した付与ポイント, "points_refunded": 返した使用ポイント}

    Raises:
        HTTPException(401・403・503): require_auth と同じ
        HTTPException(404): 注文が無い・ID の形が違う
        HTTPException(409): トリガーが拒否した、または注文の会員が変わり（40001）再試行しても同じだった
        HTTPException(503): DB の障害・戻り値の形が想定外
    """
    # 1. ID の形を確かめる
    if not is_uuid(order_id):
        raise HTTPException(404, '注文が見つかりません')
    # 2. order_cancel を呼ぶ。40001（会員が途中で変わった）は短く待って 1 回だけやり直す
    data = None
    for attempt in range(2):
        try:
            data = admin_supabase.rpc('order_cancel', {'p_order_id': order_id}).execute().data
            break
        except Exception as e:
            code = getattr(e, 'code', None)
            if code == '40001':
                if attempt == 0:
                    logger.warning('order_cancel が 40001 を返しました。1 回だけやり直します')
                    time.sleep(_CANCEL_RETRY_WAIT_SECONDS)
                    continue
                raise HTTPException(409, '注文の内容が変わったため、キャンセルできませんでした。画面を更新してから、もう一度お試しください。') from None
            if _order_trigger_error(e):
                raise HTTPException(409, _CANCELLED_IMMUTABLE_MESSAGE) from None
            logger.error('注文のキャンセル（order_cancel）に失敗しました: %s', error_summary(e))
            raise HTTPException(503, 'キャンセルできませんでした。時間をおいてもう一度お試しください。') from None
    # 3. 戻り値の形を確かめる（jsonb。辞書で result と数がそろっていること）
    result = data[0] if isinstance(data, list) and data else data
    if not isinstance(result, dict) or result.get('result') not in ('cancelled', 'already_cancelled', 'not_found'):
        logger.error('order_cancel の戻り値の形が想定外です: %s', type(data).__name__)
        raise HTTPException(503, 'キャンセルの結果を確認できませんでした。画面を更新して状態を確認してください。')
    if result['result'] == 'not_found':
        raise HTTPException(404, '注文が見つかりません')
    revoked, refunded = result.get('points_revoked'), result.get('points_refunded')
    if not all(isinstance(v, int) and not isinstance(v, bool) and v >= 0 for v in (revoked, refunded)):
        logger.error('order_cancel のポイントの数が想定外です')
        raise HTTPException(503, 'キャンセルの結果を確認できませんでした。画面を更新して状態を確認してください。')
    return {'result': result['result'], 'points_revoked': revoked, 'points_refunded': refunded}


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
        HTTPException(400): status に cancelled を送った場合（キャンセルは POST /api/orders/{id}/cancel で行う）
        HTTPException(404): 注文が存在しない場合
        HTTPException(409): キャンセル済みの注文の状態を変えようとした場合（DB のトリガーが拒否）
    """
    # 0. キャンセルは専用の窓口だけで行う（付与の取り消し・使用の返却を同じトランザクションで行うため）
    if body.status == 'cancelled':
        raise HTTPException(400, _CANCEL_VIA_PATCH_MESSAGE)
    # 1. ステータスと、発送時だけ使う配送情報を更新内容にまとめる。
    # 変数の内容: patch: 注文行へ保存するステータス・配送会社・追跡番号。
    patch: dict = {'status': body.status}
    if body.status == 'shipped':
        if body.carrier is not None:
            patch['carrier'] = body.carrier
        if body.tracking_numbers is not None:
            # 複数口は改行でつないで 1 つの列に保存する（空のリストは番号なし）
            patch['tracking_number'] = '\n'.join(body.tracking_numbers) or None
        elif body.tracking_number is not None:
            patch['tracking_number'] = body.tracking_number
    # 2. 対象注文を更新し、存在しない ID は 404 にする。
    # 変数の内容: updated: 更新後の注文行。
    #    DB のトリガー（041）が拒否した（キャンセル済みの注文の状態を変えようとした）ときは 409 にする
    try:
        updated = first_or_404(execute_or_404(admin_supabase.table('orders').update(patch).eq('id', order_id)))
    except HTTPException:
        raise
    except Exception as e:
        if _order_trigger_error(e):
            raise HTTPException(409, _CANCELLED_IMMUTABLE_MESSAGE) from None
        raise
    # 3. イベント受け取りは配送しないため、発送通知を送らない。
    if body.status == 'shipped' and updated.get('delivery_method') != 'event':
        _send_shipping_notification(updated)
    return updated
