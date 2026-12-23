"""再入荷通知の登録・確認 API（公開）。

売り切れの商品について、メールアドレスを登録しておくと、管理者が在庫を戻したときに
再入荷のお知らせメールが届く。他人のアドレスで勝手に登録されるのを防ぐため二重オプトインにしている。
1. 登録（POST /restock-subscriptions）: 確認メールを送る。この時点では再入荷メールの対象にならない
2. 確認（POST /restock-subscriptions/confirm）: 確認メールのリンクの token を受け取り、登録を確認済みにする
   （GET では確認しない。メールの先読みで勝手に確認されないため。フロントが POST する）

メールアドレスの存在を推測されないよう、登録は新規・重複・確認済み・未確認・確認メールの送信失敗のどれでも
同じ応答（{"ok": true}）を返す。再入荷メールの送信は products.py（在庫の更新）側で行う。
"""
import hashlib
import logging
import secrets
from datetime import datetime, timedelta, timezone
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, EmailStr, Field

from ..db import admin_supabase
from ..rate_limit import client_ip, restock_limiter, restock_mail_limiter
from ..services.restock_notify import send_confirm_mail
from ..utils.dates import now_utc_iso
from ..utils.errors import error_summary

# 変数の内容: logger: モジュール名を使って記録するロガー。
logger = logging.getLogger(__name__)

# 変数の内容: router: この API 群のルーター（main の登録で /api が付く）。
router = APIRouter(prefix='/restock-subscriptions', tags=['restock'])

# 同じ登録に確認メールを再送しない期間（分）。この間の再登録では確認メールを送らない
CONFIRM_RESEND_MINUTES = 10
# 確認トークンとして受け付ける最大文字数（token_urlsafe(32) は 43 文字。長すぎる値は 422 にする）
MAX_TOKEN_LEN = 200


class RestockBody(BaseModel):
    """再入荷通知の登録の入力。"""

    # 対象の商品の ID
    product_id: str
    # 通知先のメールアドレス（EmailStr が形式と長さ 254 文字までを確かめる）
    email: EmailStr
    # 通知メールの言語（ja か en。省略は ja）
    lang: Literal['ja', 'en'] = 'ja'


class RestockConfirmBody(BaseModel):
    """確認メールのリンクに付いていたトークンの入力。"""

    # 確認メールのリンクの token
    token: str = Field(min_length=1, max_length=MAX_TOKEN_LEN)


def _hash_token(token: str) -> str:
    """確認トークンを SHA-256 の 16 進文字列にする（DB にはこのハッシュだけを保存する）。

    Args:
        token: 確認トークン

    Returns:
        SHA-256 の 16 進文字列
    """
    # 1. UTF-8 のバイト列にしてハッシュを取る。
    return hashlib.sha256(token.encode('utf-8')).hexdigest()


def _send_confirm(product_id: str, product_name: str, sub_id: str, email: str, lang: str, token: str) -> None:
    """確認メールを送る。失敗しても例外は出さず、ログだけ残して次の再登録で送れるよう送信日時を戻す。

    メールの送信失敗を 500 にすると、応答の差でメールアドレスの登録状況が分かってしまうため、握りつぶさずログに残して成功扱いにする。

    Args:
        product_id: 商品の ID（現在は未使用。将来の拡張のため受け取る）
        product_name: 商品名（件名・本文に入れる）
        sub_id: 登録の ID（失敗時に送信日時を戻すのに使う）
        email: 送り先
        lang: 'ja' か 'en'
        token: メールのリンクに入れる確認トークン（ハッシュではなく元の値）

    Returns:
        なし。送信の成否は呼び出し元へ伝えない（送信失敗でも例外を出さない。失敗はログと
        confirm_sent_at の巻き戻しだけで扱う。応答の差でメールの登録状況が分かってしまうため）
    """
    # 1. 送る。失敗したらログ（メールアドレスは出さない）を残す。
    try:
        send_confirm_mail(email, product_name, lang, token)
    # 変数の内容: e: 送信に失敗した例外。
    except Exception as e:
        logger.error('再入荷通知の確認メールの送信に失敗しました: %s', error_summary(e))
        # 2. 次の再登録ですぐ再送できるよう、送信日時を戻す。
        try:
            admin_supabase.table('restock_subscriptions').update({'confirm_sent_at': None}).eq('id', sub_id).execute()
        # 変数の内容: e2: 送信日時を戻せなかった例外。
        except Exception as e2:
            logger.error('再入荷通知の確認メール送信日時を戻せませんでした: %s', error_summary(e2))


def _register(body: RestockBody, product: dict) -> None:
    """登録の保存と確認メールの送信を行う（応答の差を作らないため、結果は返さない）。

    1. 既存の登録（同じ商品×メール）を探す
    2. 無ければ、確認トークンのハッシュ付きで作り、確認メールを送る
    3. 確認済みで未通知なら、何も変えない（第三者が言語や状態を変えられないようにする）
    4. 未確認、または確認済みでも通知済みなら、新たな確認を必須にする。
       確認メールの送信から 10 分以内なら何もしない。過ぎていれば確認を外して（confirmed_at を NULL）、
       新しいトークンのハッシュに差し替えて確認メールを送る
    5. 確認メールは宛先ごとの送信枠（10 分に 3 通）を超えたら送らず、保存もしない

    Args:
        body: 入力（商品 ID・メール・言語）
        product: 商品の行（name を使う）

    Returns:
        なし。呼び出し元には結果を伝えない（応答は常に同じにするため）。
        送信の失敗は例外にならず、ログだけ残る。

    Raises:
        Exception: DB の読み書きに失敗した場合（呼び出し元の subscribe_restock が捕捉して固定本文の 500 にする）
    """
    # 変数の内容: email: 小文字にそろえたメール、table: 登録テーブル、now: 現在時刻。
    email = str(body.email).strip().lower()
    table = admin_supabase.table('restock_subscriptions')
    now = datetime.now(timezone.utc)
    # 1. 既存の登録を探す
    # 変数の内容: rows: 同じ商品×メールの行（0 件か 1 件）。
    rows = (
        table.select('id,confirmed_at,confirm_sent_at,notified_at')
        .eq('product_id', body.product_id).eq('email', email).execute().data
    )
    # 変数の内容: token: 新しい確認トークン（メールにだけ入れ、DB にはハッシュだけ保存する）。
    token = secrets.token_urlsafe(32)
    if not rows:
        # 2. 新規。宛先ごとの送信枠を超えていたら、保存も送信もしない（応答は同じ）
        if not _mail_slot_available(email):
            return
        # 同時に別の登録が先に入っていたら無視し（戻りが空）、確認メールは送らない
        # 変数の内容: created: 保存できた行（重複で無視されたら空）。
        created = admin_supabase.table('restock_subscriptions').upsert(
            {'product_id': body.product_id, 'email': email, 'lang': body.lang,
             'confirm_token_hash': _hash_token(token), 'confirm_sent_at': now.isoformat()},
            on_conflict='product_id,email', ignore_duplicates=True,
        ).execute().data
        if created:
            _send_confirm(body.product_id, product.get('name') or '', created[0]['id'], email, body.lang, token)
        return
    # 変数の内容: row: 既存の行、reconfirm: 確認済みで通知済みの行（新たな確認が必要）か。
    row = rows[0]
    reconfirm = bool(row.get('confirmed_at')) and bool(row.get('notified_at'))
    if row.get('confirmed_at') and not reconfirm:
        # 3. 確認済みで未通知。何も変えない
        return
    # 4. 直近に確認メールを送っていれば再送しない
    # 変数の内容: sent_at: 前回の確認メール送信日時（無ければ None）。
    sent_at = row.get('confirm_sent_at')
    if sent_at:
        # 変数の内容: last: 前回の確認メール送信日時を、現在時刻と引き算できる日時型（タイムゾーン付き）に直した値。
        last = datetime.fromisoformat(str(sent_at).replace('Z', '+00:00'))
        if now - last < timedelta(minutes=CONFIRM_RESEND_MINUTES):
            return
    # 5. 宛先ごとの送信枠を超えていたら送らない
    if not _mail_slot_available(email):
        return
    # 6. 送信日時を条件に更新して再送の権利を取る（同時の再登録で 2 通送らない）。
    #    未確認の行は confirmed_at が NULL のままのものだけ、確認済みで通知済みの行は通知済みのものだけを対象にし、
    #    確認済みの印（confirmed_at）は NULL に戻す（旧トークンでの確認は新しいハッシュに差し替わるので成立しない）
    # 変数の内容: q: 権利取得の更新。前回の送信日時が同じ行だけが対象になる。
    q = admin_supabase.table('restock_subscriptions').update(
        {'confirm_token_hash': _hash_token(token), 'confirm_sent_at': now.isoformat(),
         'lang': body.lang, 'confirmed_at': None}
    ).eq('id', row['id'])
    q = q.not_.is_('notified_at', 'null') if reconfirm else q.is_('confirmed_at', 'null')
    q = q.eq('confirm_sent_at', sent_at) if sent_at else q.is_('confirm_sent_at', 'null')
    if q.execute().data:
        _send_confirm(body.product_id, product.get('name') or '', row['id'], email, body.lang, token)


def _mail_slot_available(email: str) -> bool:
    """宛先ごとの確認メールの送信枠（10 分に 3 通）を 1 つ使えるか確かめ、使えるなら使う。

    Args:
        email: 小文字にそろえた宛先

    Returns:
        枠を使えたら True。上限を超えていたら False（呼び出し元は送らずに成功扱いで返す）
    """
    # 1. 回数制限器は上限超過を 429 の例外で知らせるので、ここで捕まえて真偽値にする。
    try:
        restock_mail_limiter.check(email)
    except HTTPException:
        return False
    return True


@router.post('')
def subscribe_restock(body: RestockBody, request: Request) -> dict:
    """売り切れの商品の再入荷通知を登録し、確認メールを送る。

    Args:
        body: 商品 ID・メールアドレス・言語
        request: 回数制限に使う送り元の IP を読むためのリクエスト

    Returns:
        {"ok": True}（新規・重複・確認済み・未確認のどれでも同じ）

    Raises:
        HTTPException(404): 商品が無い・非公開・ID の形が不正な場合
        HTTPException(409): 商品に在庫がある（売り切れでない）場合
        HTTPException(429): 同じ IP から短時間に送りすぎた場合
        HTTPException(500): 保存に失敗した場合（固定の本文）
    """
    # 1. 回数制限
    restock_limiter.check(client_ip(request))
    # 2. 商品を取得する（公開中のものだけ。ID が UUID の形でないときは DB が失敗するので 404 にする）
    try:
        # 変数の内容: rows: 該当商品の行（0 件か 1 件）。
        rows = (
            admin_supabase.table('products').select('id,name,stock')
            .eq('id', body.product_id).eq('is_published', True).execute().data
        )
    # 変数の内容: e: 取得に失敗した例外。
    except Exception as e:
        logger.error('再入荷通知: 商品の取得に失敗しました: %s', error_summary(e))
        raise HTTPException(status_code=404, detail='Not found')
    if not rows:
        raise HTTPException(status_code=404, detail='Not found')
    # 3. 売り切れ（在庫 0 以下）でなければ受け付けない
    if (rows[0].get('stock') or 0) > 0:
        raise HTTPException(status_code=409, detail='Product is in stock')
    # 4. 保存と確認メール。DB の例外の詳細にはメールが含まれうるので、型とコードだけ記録して固定の 500 にする
    try:
        _register(body, rows[0])
    # 変数の内容: e: 保存に失敗した例外。
    except Exception as e:
        logger.error('再入荷通知の登録に失敗しました: %s', error_summary(e))
        raise HTTPException(status_code=500, detail='Internal error')
    return {'ok': True}


@router.post('/confirm')
def confirm_restock(body: RestockConfirmBody, request: Request) -> dict:
    """確認メールのトークンで登録を確認済みにする。

    Args:
        body: 確認メールのリンクの token
        request: 回数制限に使う送り元の IP を読むためのリクエスト

    Returns:
        {"ok": True, "product_name": 商品名}。確認済みの登録に再度送っても同じ応答

    Raises:
        HTTPException(404): トークンが不明・不正な場合
        HTTPException(429): 同じ IP から短時間に送りすぎた場合
        HTTPException(500): 保存に失敗した場合（固定の本文）
    """
    # 1. 回数制限（トークンの総当たり対策）
    restock_limiter.check(client_ip(request))
    try:
        # 2. ハッシュで登録を探す
        # 変数の内容: rows: 該当する登録の行（0 件か 1 件）。
        rows = (
            admin_supabase.table('restock_subscriptions').select('id,product_id,confirmed_at')
            .eq('confirm_token_hash', _hash_token(body.token)).execute().data
        )
        if not rows:
            raise HTTPException(status_code=404, detail='Not found')
        # 3. 未確認なら、照合したハッシュを条件に含めて確認日時を入れる（確認メールの再送でハッシュが
        #    差し替わった後の旧トークンでは、更新される行が無く確認は成立しない）
        # 変数の内容: row: 照合した登録の行、h: 照合したハッシュ。
        row = rows[0]
        h = _hash_token(body.token)
        if not row.get('confirmed_at'):
            # 変数の内容: updated: 実際に更新された行（旧トークン・競合では空）。
            updated = admin_supabase.table('restock_subscriptions').update(
                # 未確認から確認済みへ変えるときに、前回の通知済みの印（notified_at）も NULL に戻す
                # （再登録して確認し直した人が、次の入荷で再び通知されるように）。確認済みへの再送信では更新しない
                {'confirmed_at': now_utc_iso(), 'notified_at': None}
            ).eq('id', row['id']).eq('confirm_token_hash', h).is_('confirmed_at', 'null').execute().data
            if not updated:
                # 別の確認が先に成立した場合だけ成功扱いにし、トークンが差し替わっていれば 404 にする
                # 変数の内容: again: 同じハッシュで確認済みの行。
                again = (
                    admin_supabase.table('restock_subscriptions').select('id')
                    .eq('confirm_token_hash', h).not_.is_('confirmed_at', 'null').execute().data
                )
                if not again:
                    raise HTTPException(status_code=404, detail='Not found')
        # 4. 商品名を取って返す（商品が消えていれば空）
        # 変数の内容: products: 商品の行。
        products = admin_supabase.table('products').select('name').eq('id', rows[0]['product_id']).execute().data
        return {'ok': True, 'product_name': (products[0].get('name') if products else '') or ''}
    except HTTPException:
        raise
    # 変数の内容: e: 保存・取得に失敗した例外。
    except Exception as e:
        logger.error('再入荷通知の確認に失敗しました: %s', error_summary(e))
        raise HTTPException(status_code=500, detail='Internal error')
