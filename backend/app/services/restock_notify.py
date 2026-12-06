"""再入荷通知メールの送信。

管理者が商品の在庫を 0 から 1 以上に更新したとき、その商品の未通知の登録者へメールを送る。
二重送信を防ぐため、送る前に notified_at を「未通知の行だけ」更新して送信の権利を取る
（cron.py のリマインドと同じ方式）。送信に失敗したら notified_at を NULL に戻し、次回に回す。
メールアドレスはログに出さない。
"""
import logging
from datetime import datetime, timezone

from ..config import NO_REPLY_NOTE, RESEND_API_KEY, SENDER, SITE_ORIGIN
from ..db import admin_supabase
from ..mail import send_mail
from ..utils.errors import error_summary

# 変数の内容: logger: モジュール名を使って記録するロガー。
logger = logging.getLogger(__name__)


def build_restock_mail(product_id: str, product_name: str, lang: str) -> tuple[str, str]:
    """再入荷メールの件名と本文を作る。

    Args:
        product_id: 商品の ID（商品ページの URL に使う）
        product_name: 商品名
        lang: 'ja' か 'en'（それ以外は ja として扱う）

    Returns:
        (件名, テキスト本文)
    """
    # 1. 商品ページの URL を作る
    # 変数の内容: url: 商品ページの公開 URL。
    url = f'{SITE_ORIGIN}/official/shop/{product_id}'
    # 2. 言語ごとの文面を返す
    if lang == 'en':
        return (
            f'Back in stock: {product_name} | ei8ht plants',
            f'{product_name} is back in stock.\n\nView the product:\n{url}\n\n'
            'Items may sell out again, so please check early.\n\nei8ht plants\n' + SITE_ORIGIN
            + '\n\n-----------------\nThis email is send-only. Replies cannot be received.',
        )
    return (
        f'再入荷しました: {product_name} | ei8ht plants',
        f'ご登録いただいていた「{product_name}」が再入荷しました。\n\n商品ページ:\n{url}\n\n'
        '再び売り切れる場合がありますので、お早めにご確認ください。\n\nei8ht plants\n' + SITE_ORIGIN
        + NO_REPLY_NOTE,
    )


def build_confirm_mail(product_name: str, token: str, lang: str) -> tuple[str, str]:
    """再入荷通知の確認メールの件名と本文を作る。

    リンクは確認画面（フロント）への URL で、画面が POST して確認を完了する
    （メールの先読みで勝手に確認されないよう、リンクを開くだけでは確認されない）。

    Args:
        product_name: 商品名（件名・本文に入れる）
        token: 確認トークン（ハッシュではなく元の値）
        lang: 'ja' か 'en'（それ以外は ja として扱う）

    Returns:
        (件名, テキスト本文)
    """
    # 1. 確認画面の URL を作る
    # 変数の内容: url: 確認画面の公開 URL。
    url = f'{SITE_ORIGIN}/official/restock-confirm?token={token}'
    # 2. 言語ごとの文面を返す
    if lang == 'en':
        return (
            f'Please confirm your restock notification: {product_name} | ei8ht plants',
            f'We received a request to notify this address when "{product_name}" is back in stock.\n\n'
            f'To complete the registration, please open the link below and confirm:\n{url}\n\n'
            'If you do not recognize this request, you do not need to do anything. '
            'No notification will be sent unless you confirm.\n\nei8ht plants\n' + SITE_ORIGIN
            + '\n\n-----------------\nThis email is send-only. Replies cannot be received.',
        )
    return (
        f'再入荷通知の登録を確認してください: {product_name} | ei8ht plants',
        f'「{product_name}」の再入荷をこのメールアドレスへお知らせする登録を受け付けました。\n\n'
        f'登録を完了するには、下のリンクを開いて確認してください。\n{url}\n\n'
        '心当たりがない場合は、何もしなくて構いません。確認しない限り、通知は送られません。\n\n'
        'ei8ht plants\n' + SITE_ORIGIN + NO_REPLY_NOTE,
    )


def send_confirm_mail(email: str, product_name: str, lang: str, token: str) -> None:
    """再入荷通知の確認メールを 1 通送る。RESEND_API_KEY が未設定なら送らない。

    Args:
        email: 送り先
        product_name: 商品名
        lang: 'ja' か 'en'
        token: 確認トークン（元の値）

    Raises:
        Exception: Resend の送信に失敗した場合（呼び出し元で扱う）
    """
    # 1. 未設定なら何もしない
    if not RESEND_API_KEY:
        return
    # 2. 文面を作って送る
    subject, text = build_confirm_mail(product_name, token, lang)
    send_mail(RESEND_API_KEY, {'from': SENDER, 'to': [email], 'subject': subject, 'text': text})


# 未通知の登録を 1 回に読む件数（PostgREST の既定の上限 1000 に合わせる）
PAGE_SIZE = 1000
# 取りこぼし防止のループの最大回数（無限ループ防止。PAGE_SIZE × この回数まで 1 回の入荷で通知できる）
MAX_ROUNDS = 20


def notify_restock(product_id: str) -> int:
    """商品の確認済みで未通知の登録者へ再入荷メールを送る（例外は外へ出さない）。

    Args:
        product_id: 再入荷した商品の ID

    Returns:
        送信に成功した件数（RESEND_API_KEY 未設定・対象なし・失敗は 0 を含む）
    """
    # 1. メール送信が未設定なら何もしない（登録は残し、次回の機会に回す）
    if not RESEND_API_KEY:
        return 0
    sent = 0
    try:
        # 2. 商品名と公開状態を取り、非公開なら送らない
        # 変数の内容: products: 該当商品の行（0 件か 1 件）。
        products = admin_supabase.table('products').select('name,is_published').eq('id', product_id).execute().data
        if not products or not products[0].get('is_published'):
            return 0
        # 変数の内容: name: 商品名。
        name = products[0].get('name') or ''
        # 3. 確認済みで未通知の登録がなくなるまで、PAGE_SIZE 件ずつ繰り返す（上限 MAX_ROUNDS 回）。
        #    権利を取った行は未通知でなくなり次の取得から外れる。失敗して戻した行は seen で除き、無限ループを防ぐ
        # 変数の内容: seen: すでに処理した登録の ID。
        seen: set[str] = set()
        for _ in range(MAX_ROUNDS):
            # 変数の内容: subs: 確認済みで未通知の登録の行。
            subs = (
                admin_supabase.table('restock_subscriptions').select('id,email,lang')
                .eq('product_id', product_id).is_('notified_at', 'null').not_.is_('confirmed_at', 'null')
                .order('created_at').limit(PAGE_SIZE).execute().data
            )
            # 変数の内容: fresh: 今回初めて見る登録。
            fresh = [sub for sub in subs if sub['id'] not in seen]
            if not fresh:
                break
            # 4. 1 件ずつ、権利を取ってから送る
            # 変数の内容: sub: 登録 1 件。
            for sub in fresh:
                seen.add(sub['id'])
                # 4-1. 未通知の行だけ更新して権利を取る（同時に呼ばれても片方だけが取れる）
                claimed = admin_supabase.table('restock_subscriptions').update(
                    {'notified_at': datetime.now(timezone.utc).isoformat()}
                ).eq('id', sub['id']).is_('notified_at', 'null').execute().data
                if not claimed:
                    continue
                # 4-2. 送る。失敗したら権利を戻して次回に回す
                try:
                    subject, text = build_restock_mail(product_id, name, sub.get('lang') or 'ja')
                    send_mail(RESEND_API_KEY, {'from': SENDER, 'to': [sub['email']], 'subject': subject, 'text': text})
                    sent += 1
                # 変数の内容: e: 送信に失敗した例外。
                except Exception as e:
                    logger.error('再入荷通知の送信に失敗しました（次回に回します）: %s', error_summary(e))
                    try:
                        admin_supabase.table('restock_subscriptions').update({'notified_at': None}).eq('id', sub['id']).execute()
                    # 変数の内容: e2: 権利を戻せなかった例外。
                    except Exception as e2:
                        logger.error('再入荷通知の送信済み記録を戻せませんでした: %s', error_summary(e2))
    # 変数の内容: e: 取得・更新の途中で起きた例外。
    except Exception as e:
        logger.error('再入荷通知の処理に失敗しました: %s', error_summary(e))
    return sent
