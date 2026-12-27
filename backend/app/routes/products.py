"""オンラインショップの商品の API。

公開: 公開中の商品の一覧・1 件
管理者: 非公開を含む一覧（?all=true）・非公開の商品の 1 件・作成・更新・削除・在庫数の変更・公開状態の一括変更
"""
import logging
from typing import Optional
from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException
from pydantic import BaseModel, Field, StrictBool, field_validator

from ..auth import optional_auth, require_auth
from ..db import admin_supabase
from ..db_utils import execute_or_404, fetch_one_or_404, first_or_404
from ..services.restock_notify import notify_restock
from .shipping import SIZES

# 変数の内容: logger: モジュール名を使って記録するロガー。
logger = logging.getLogger(__name__)

# 変数の内容: router: この API 群のルーター。
# main.py から登録する、このモジュールの FastAPI エンドポイントをまとめるルーター。
router = APIRouter(prefix='/products', tags=['products'])

# 商品のカテゴリーとして選べる値（管理画面の選択肢と同じ）
VALID_CATEGORIES = {
    'アガベ', '塊根植物', '灌木', 'サボテン',
    '観葉植物', 'ハビタットスタイル', 'ハビタットスタイル資材', '園芸資材', '鉢',
}

# 商品を出せるブランドのキー（フロントの SiteKey と同じ）
VALID_BRANDS = ('ei8htplants', 'habitat-oides', 'hue')

# 商品に設定できる発送サイズ（routes/shipping.py の SIZES と同じ）
VALID_SHIPPING_SIZES = tuple(SIZES)


def _create_payload(body: 'ProductBody') -> dict:
    """作成用の保存内容を作る。brands が省略されていれば ['ei8htplants'] にする。

    Args:
        body: 受け取った商品の入力

    Returns:
        DB に insert する辞書
    """
    # 1. 入力を辞書にする。
    data = body.model_dump()
    # 2. brands の省略時は既定のブランドにする。
    if data.get('brands') is None:
        data['brands'] = ['ei8htplants']
    # 3. shipping_size の省略時は送らず、DB の既定値（60）に任せる（移行前の DB でも作成が壊れない）。
    if data.get('shipping_size') is None:
        data.pop('shipping_size', None)
    # 4. stock の省略時は 0 にする（作成では在庫なしから始める）。
    if data.get('stock') is None:
        data['stock'] = 0
    return data


def _update_payload(body: 'ProductBody') -> dict:
    """更新用の保存内容を作る。省略（None）された brands・shipping_size・stock は含めず、保存済みの値を維持する。

    Args:
        body: 受け取った商品の入力

    Returns:
        DB に update する辞書
    """
    # 1. 省略された任意項目を除いて辞書にする。
    exclude = set()
    if body.brands is None:
        exclude.add('brands')
    if body.shipping_size is None:
        exclude.add('shipping_size')
    # 2. stock が省略されたときも除く（発送サイズだけの保存などで、注文で減った在庫を古い値で戻さないため）。
    if body.stock is None:
        exclude.add('stock')
    return body.model_dump(exclude=exclude)


class ProductBody(BaseModel):
    """商品の作成・更新の入力。"""

    # 商品名
    name: str = Field(min_length=1)
    # 説明（ブロックの配列を JSON にした文字列、または古いテキスト）
    description: Optional[str] = None
    # 価格（円・税込）。0 以上
    price: int = Field(ge=0)
    # 在庫数。0 以上。省略（None）のとき: 作成では 0、更新では保存済みの在庫を維持する（更新内容に含めない）
    stock: Optional[int] = Field(default=None, ge=0)
    # 画像の URL の一覧（1 枚目が一覧・OGP に使われる）
    image_urls: list[str] = Field(default_factory=list)
    # タグの一覧
    tags: list[str] = Field(default_factory=list)
    # 公開するなら True
    is_published: bool = False
    # 表示順（小さい順）
    display_order: int = 0
    # カテゴリー（VALID_CATEGORIES のどれか。未設定は None）
    category: Optional[str] = None
    # 商品を出すブランドのキー（VALID_BRANDS のどれか。重複は除く。1 つ以上必須）
    # 省略（None）のとき: 作成では ['ei8htplants']、更新では保存済みの値を維持する（更新内容に含めない）
    brands: Optional[list[str]] = None
    # 発送サイズ（VALID_SHIPPING_SIZES のどれか）。省略（None）のとき: 作成は DB の既定値 60 になり、更新は保存済みの値を変えない（更新内容に含めない）
    shipping_size: Optional[int] = None

    @field_validator('shipping_size', mode='before')
    @classmethod
    def _check_shipping_size(cls, v: object) -> Optional[int]:
        """発送サイズが選べる値（8 サイズのどれか）か確かめる。

        Args:
            v: 送られてきた発送サイズ

        Returns:
            発送サイズ、または None（省略）

        Raises:
            ValueError: 整数でない・8 サイズ以外の場合（422 になる）
        """
        # 1. 省略はそのまま通し、bool・小数・文字列・範囲外は拒否する。
        if v is None:
            return None
        if isinstance(v, bool) or not isinstance(v, int) or v not in VALID_SHIPPING_SIZES:
            raise ValueError('shipping_size is not valid')
        return v

    @field_validator('brands')
    @classmethod
    def _check_brands(cls, v: Optional[list[str]]) -> Optional[list[str]]:
        """ブランドのキーを検証し、重複を除く（入力順は保つ）。

        Args:
            v: 送られてきたブランドのキーの一覧

        Returns:
            重複を除いたブランドのキーの一覧

        Raises:
            ValueError: 空の場合、または許可されないキーを含む場合（422 になる）
        """
        # 0. 省略（None）はそのまま通す。既定値の扱いは作成・更新の各処理で決める。
        if v is None:
            return None
        # 1. 許可されたキー以外が含まれていないか確かめる。
        if any(b not in VALID_BRANDS for b in v):
            raise ValueError('brands contains an invalid key')
        # 2. 重複を除く（dict は入力順を保つ）。
        unique = list(dict.fromkeys(v))
        # 3. 1 つ以上必須。
        if not unique:
            raise ValueError('brands must have at least one')
        return unique

    @field_validator('category')
    @classmethod
    def _check_category(cls, v: Optional[str]) -> Optional[str]:
        """カテゴリーが選べる値（VALID_CATEGORIES）か確かめる。空文字は未設定（None）にする。

        Args:
            v: 送られてきたカテゴリー

        Returns:
            カテゴリー、または None

        Raises:
            ValueError: 選べる値でない場合（FastAPI が 422 にする）
        """
        # 1. 未指定・空欄は None にそろえ、指定値は許可一覧に含まれるか検証する。
        if v is None or v == '':
            return None
        if v not in VALID_CATEGORIES:
            raise ValueError('category is not valid')
        return v


class StockPatch(BaseModel):
    """在庫数だけを変える入力。"""

    # 新しい在庫数。0 以上
    stock: int = Field(ge=0)


class BulkPublishBody(BaseModel):
    """複数の商品の公開・非公開を一括で設定する入力。"""

    # 対象の商品の ID（UUID の形）。1 件以上 200 件以下。重複は取り除かれる
    ids: list[UUID] = Field(min_length=1, max_length=200)
    # 設定する公開状態。True なら公開、False なら非公開。必須（省略・文字列などは 422）
    is_published: StrictBool

    @field_validator('ids')
    @classmethod
    def _dedupe_ids(cls, v: list[UUID]) -> list[UUID]:
        """ids の重複を、先に出た順を保ったまま取り除く。"""
        return list(dict.fromkeys(v))


def _previous_stock(product_id: str) -> Optional[int]:
    """更新前の在庫数を返す（再入荷の判定用。取れない・商品が無いときは None）。

    Args:
        product_id: 商品の ID

    Returns:
        在庫数。取得に失敗した（ID の形が不正など）・商品が無いときは None
    """
    # 1. 在庫だけ取得する。失敗しても更新本体は止めない（None なら通知しない）。
    try:
        # 変数の内容: rows: 該当商品の行（0 件か 1 件）。
        rows = admin_supabase.table('products').select('stock').eq('id', product_id).execute().data
    except Exception:
        return None
    # 2. 整数でない値（想定外の形）は不明として扱う。
    stock = rows[0].get('stock') if rows else None
    return stock if isinstance(stock, int) else None


def _schedule_restock_notice(tasks: BackgroundTasks, product_id: str, before: Optional[int], after: int) -> None:
    """在庫が 0 から 1 以上に変わったときだけ、再入荷メールの送信を応答の後に予約する。

    Args:
        tasks: 応答後に実行する処理の入れ物
        product_id: 商品の ID
        before: 更新前の在庫数（不明なら None）
        after: 更新後の在庫数

    Returns:
        なし。
    """
    # 1. 0 → 1 以上の遷移のときだけ予約する（送信の失敗は notify_restock の中で処理され、更新を失敗させない）。
    if before is not None and before <= 0 and after > 0:
        tasks.add_task(notify_restock, product_id)


@router.get('')
def list_products(all: bool = False, brand: Optional[str] = None, is_admin: bool = Depends(optional_auth)) -> list[dict]:
    """商品の一覧を表示順で返す。

    Args:
        all: True なら非公開も含む全件（管理者のみ）
        brand: 指定すると、そのブランドを brands に含む商品だけ返す（VALID_BRANDS のどれか）
        is_admin: 管理者としてログインしているか（optional_auth が決める）

    Returns:
        商品の行のリスト

    Raises:
        HTTPException(401): all=True なのにログインしていない場合
        HTTPException(422): brand が許可されないキーの場合
    """
    if brand is not None and brand not in VALID_BRANDS:
        raise HTTPException(status_code=422, detail='brand is not valid')
    if all and not is_admin:
        raise HTTPException(status_code=401, detail='Unauthorized')
    # 1. 管理者用クライアントで一覧クエリを作る。
    # 変数の内容: q: DB テーブルに対するクエリ。
    q = admin_supabase.table('products').select('*').order('display_order')
    if not all:
        # 管理用クライアントは RLS を通らないので、公開中だけの条件をアプリで付ける
        q = q.eq('is_published', True)
    if brand is not None:
        # ブランド指定時は brands 配列にそのキーを含む商品だけに絞る（配列の包含）
        q = q.contains('brands', [brand])
    # 2. 公開条件・ブランド条件に合う商品を取得して返す。
    return q.execute().data


@router.get('/{product_id}')
def get_product(product_id: str, is_admin: bool = Depends(optional_auth)) -> dict:
    """商品を ID で 1 件返す。未ログインなら公開中の商品だけ返す。

    Args:
        product_id: 商品の ID
        is_admin: 管理者としてログインしているか

    Returns:
        商品の行

    Raises:
        HTTPException(404): 商品が無い・未ログインで非公開の商品を指定した場合
    """
    # 1. ID で商品を検索し、未ログイン時は公開中の商品に限定する。
    # 変数の内容: q: DB テーブルに対するクエリ。
    q = admin_supabase.table('products').select('*').eq('id', product_id)
    if not is_admin:
        # 変数の内容: q: DB テーブルに対するクエリ。
        q = q.eq('is_published', True)
    # 2. 該当商品を返し、見つからない場合は 404 にする。
    return fetch_one_or_404(q)


@router.post('')
def create_product(body: ProductBody, _=Depends(require_auth)) -> dict:
    """商品を新規作成する（管理者のみ）。

    Args:
        body: 商品の内容
        _: 認証確認のために注入される値（この関数内では使用しません）。

    Returns:
        作成した商品の行
    """
    # 1. 入力内容を商品テーブルに登録し、作成行を返す。
    return admin_supabase.table('products').insert(_create_payload(body)).execute().data[0]


@router.put('/{product_id}')
def update_product(product_id: str, body: ProductBody, tasks: BackgroundTasks, _=Depends(require_auth)) -> dict:
    """商品情報を更新する（管理者のみ）。

    Args:
        product_id: 商品の ID
        body: 商品の内容
        tasks: 再入荷メールの送信を応答の後に行うための入れ物
        _: 認証確認のために注入される値（この関数内では使用しません）。

    Returns:
        更新後の商品の行

    Raises:
        HTTPException(404): 商品が存在しない場合
    """
    # 1. 再入荷の判定のため、更新前の在庫数を控える。
    before = _previous_stock(product_id)
    # 2. ID に一致する商品を更新し、更新行が無ければ 404 にする。
    row = first_or_404(execute_or_404(admin_supabase.table('products').update(_update_payload(body)).eq('id', product_id)))
    # 3. 在庫が 0 から 1 以上になったら再入荷通知を予約する。
    # （stock を省略した更新では在庫が変わらないので、通知は予約しない）
    if body.stock is not None:
        _schedule_restock_notice(tasks, product_id, before, body.stock)
    return row


@router.delete('/{product_id}')
def delete_product(product_id: str, _=Depends(require_auth)) -> dict:
    """商品を削除する（管理者のみ）。

    Args:
        product_id: 商品の ID
        _: 認証確認のために注入される値（この関数内では使用しません）。

    Returns:
        {"ok": True}

    Raises:
        HTTPException(404): id が UUID の形でない場合
    """
    # 1. ID に一致する商品を削除し、ID の形式が不正なら 404 にする。
    execute_or_404(admin_supabase.table('products').delete().eq('id', product_id))
    # 2. 削除対象の有無にかかわらず成功応答を返す。
    return {'ok': True}


@router.patch('/{product_id}/stock')
def update_stock(product_id: str, body: StockPatch, tasks: BackgroundTasks, _=Depends(require_auth)) -> dict:
    """商品の在庫数だけを更新する（管理者のみ）。

    Args:
        product_id: 商品の ID
        body: 新しい在庫数
        tasks: 再入荷メールの送信を応答の後に行うための入れ物
        _: 認証確認のために注入される値（この関数内では使用しません）。

    Returns:
        更新後の商品の行

    Raises:
        HTTPException(404): 商品が存在しない場合
    """
    # 1. 再入荷の判定のため、更新前の在庫数を控える。
    before = _previous_stock(product_id)
    # 2. 商品の在庫数だけを更新する（管理者のみ）。
    row = first_or_404(execute_or_404(admin_supabase.table('products').update({'stock': body.stock}).eq('id', product_id)))
    # 3. 在庫が 0 から 1 以上になったら再入荷通知を予約する。
    _schedule_restock_notice(tasks, product_id, before, body.stock)
    return row


@router.patch('/bulk-publish')
def bulk_publish_products(body: BulkPublishBody, _=Depends(require_auth)) -> dict:
    """複数の商品の公開・非公開を一括で設定する（管理者のみ）。

    is_published の列だけを 1 回の更新で書き換える。価格・在庫・名前など他の列には触れない
    （一覧の古い値で別の変更を巻き戻さないため）。
    ルートは '/{product_id}/stock' とは階層の数が違い、PUT・DELETE '/{product_id}' とは
    メソッドが違うので衝突しない。

    Args:
        body: 対象の ids と設定する公開状態
        _: 認証確認のために注入される値（この関数内では使用しません）。

    Returns:
        {"products": 更新された商品の行のリスト, "missing_ids": 見つからなかった ID のリスト}
        全部見つからなくても 200 で返す。

    Raises:
        HTTPException(500): DB の更新に失敗した場合（内部の詳細は返さない）
    """
    # 1. UUID を文字列にして、DB に渡す ID の一覧を作る（重複は入力の検証で除去済み）。
    # 変数の内容: ids: 対象の商品 ID の文字列のリスト。
    ids = [str(i) for i in body.ids]
    # 2. 1 回の更新で is_published だけを書き換える。
    try:
        rows = admin_supabase.table('products').update({'is_published': body.is_published}).in_('id', ids).execute().data
    except Exception as e:
        logger.error('bulk_publish_products: %s', e)
        raise HTTPException(status_code=500, detail='公開状態の一括変更に失敗しました。時間をおいてもう一度お試しください')
    # 3. 更新された行の ID と比べて、見つからなかった ID を求める。
    rows = rows if isinstance(rows, list) else []
    updated = {str(r.get('id')) for r in rows}
    # 変数の内容: missing_ids: 更新対象に見つからなかった ID（入力の順）。
    missing_ids = [i for i in ids if i not in updated]
    return {'products': rows, 'missing_ids': missing_ids}
