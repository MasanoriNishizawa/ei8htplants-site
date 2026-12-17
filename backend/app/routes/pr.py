"""広報部エージェント（段階 1）の管理者の API（/api/pr/...）。

すべて管理者だけ（require_admin。未ログイン 401・会員 403・認証基盤の障害 503）。
管理者の API は Authorization ヘッダー付きなので、キャッシュのミドルウェア（spa/cache.py）が Cache-Control: no-store を付ける。

- GET   /pr/proposals                    提案の一覧（status・brand・channel・date で絞り込み）
- PATCH /pr/proposals/{id}               題・本文・ハッシュタグの編集（文字数の上限。編集したかを立てる）
- POST  /pr/proposals/{id}/adopt         採用
- POST  /pr/proposals/{id}/reject        却下（理由は任意）
- POST  /pr/proposals/{id}/make-article  記事の提案から非公開の記事（下書き）を作る（二重には作らない）
- POST  /pr/generate                     手動の追加生成（1 日 5 回まで。リクエスト固有 ID で再送を同じ実行にする）
- GET   /pr/runs                         実行の記録（最新 30 件）
- GET   /pr/status                       今月の呼び出し回数と上限・今日の手動の残り・今日の提案の有無・直近の実行

広報の API から記事を公開する経路・SNS に投稿する経路は無い。

想定外の例外（DB の障害など）は、このルーターの境界（_PrSafeRoute）で捕まえ、型名とコードの要約（error_summary）だけを
ログに書いて、一般的な 500 を返す。例外の原文・トレースバック・例外の連鎖（__cause__・__context__）は
共通のミドルウェア（main.py の logger.exception）まで渡さない。
"""
import logging
from datetime import datetime, timezone
from typing import Optional
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from pydantic import BaseModel, ConfigDict, Field, model_validator
from starlette.exceptions import HTTPException as StarletteHTTPException

from ..auth import require_admin
from ..config import PR_GEMINI_API_KEY, PR_GEMINI_MODEL
from ..db import admin_supabase
from ..services.pr import runner
from ..services.pr.constants import (
    EDIT_BODY_MAX_CHARS,
    HASHTAG_MAX_CHARS,
    REJECT_REASON_MAX_CHARS,
    BrandKey,
    ChannelKey,
    StatusKey,
)
from ..services.pr.validate import check_edit
from ..utils.errors import error_summary

logger = logging.getLogger(__name__)

# 想定外の失敗のときに返す一般的な文言（main.py の INTERNAL_ERROR_MESSAGE と同じ。main を読み込むと循環するので写しを持つ）
_INTERNAL_ERROR_MESSAGE = 'サーバーでエラーが発生しました。時間をおいて再度お試しください。'


class _PrSafeRoute(APIRoute):
    """広報の API の境界で、想定外の例外を要約だけのログと一般的な 500 に変えるルートの種類。

    HTTPException（意図した 4xx・5xx）と入力の検証エラー（422）はそのまま FastAPI に任せる。
    それ以外の例外は、except の中で要約（error_summary）だけを取り出し、except の外でログと応答を作る
    （例外の原文・トレースバックをログに出さず、例外をこれより上に伝えない）。
    """

    def get_route_handler(self):
        """元の処理を包んだ処理を返す。

        Returns:
            リクエストを受け取って応答を返す非同期関数
        """
        # 変数の内容: original: FastAPI が作った元の処理。
        original = super().get_route_handler()

        async def handler(request: Request) -> Response:
            """元の処理を呼び、想定外の例外だけを一般的な 500 に変える。

            Args:
                request: リクエスト

            Returns:
                元の応答、または 500 の JSON 応答（Cache-Control: no-store）
            """
            # 1. 元の処理を呼ぶ。意図した HTTP の例外と入力の検証エラーはそのまま上げる
            # 変数の内容: summary: 想定外の失敗の要約（無ければ None）。
            summary = None
            try:
                return await original(request)
            except (StarletteHTTPException, RequestValidationError):
                raise
            except Exception as e:
                # 2. 要約だけを取り出す（例外そのものは持ち出さない）
                summary = error_summary(e)
            # 3. except の外で、要約だけをログに書き、一般的な 500 を返す
            logger.error('広報の API で想定外の失敗がありました（%s %s）: %s', request.method, request.url.path, summary)
            return JSONResponse(status_code=500, content={'detail': _INTERNAL_ERROR_MESSAGE},
                                headers={'Cache-Control': 'no-store'})

        return handler


def _no_store(response: Response) -> None:
    """応答に Cache-Control: no-store を明示する（ミドルウェアは Authorization ヘッダーで判定するが、念のため二重に守る）。

    Args:
        response: FastAPI が渡す応答（ここで付けたヘッダーが最終の応答に載る）

    Returns:
        なし。
    """
    # 1. 保存させない（キャッシュのミドルウェアは no-store が付いていればそのまま残す）
    response.headers['Cache-Control'] = 'no-store'


# このモジュールのルーター（router_registry.py で /api を付けて登録する）。全エンドポイントを管理者だけにし、no-store を付ける
# 想定外の例外は _PrSafeRoute が要約だけのログと 500 に変える
router = APIRouter(prefix='/pr', tags=['pr'], dependencies=[Depends(require_admin), Depends(_no_store)],
                   route_class=_PrSafeRoute)

# 提案の一覧で返す列（許可リスト）
PROPOSAL_COLUMNS = (
    'id, target_date, channel, brand, title, body, hashtags, rationale, source_refs, image_idea, topic_key, '
    'status, reject_reason, edited, article_id, run_id, created_at, updated_at'
)
# 実行の記録で返す列（許可リスト）
RUN_COLUMNS = (
    'id, target_date, kind, seq, status, attempt_no, proposals_saved, discarded_count, discard_reasons, '
    'brand_results, gemini_calls, input_tokens, output_tokens, error_summary, started_at, finished_at, created_at'
)
# 提案の一覧の最大件数
_PROPOSAL_LIST_LIMIT = 200
# 実行の記録の件数
_RUN_LIST_LIMIT = 30


def _now_iso() -> str:
    """今の時刻（UTC）を ISO 8601 で返す（updated_at に入れる）。

    Returns:
        文字列
    """
    # 1. UTC の今
    return datetime.now(timezone.utc).isoformat()


# ---------------------------------------------------------------------------
# 入力の形（余分なフィールドは拒否）
# ---------------------------------------------------------------------------

class ProposalEdit(BaseModel):
    """提案の編集の入力。送った項目だけを変える（1 つ以上必要）。"""

    model_config = ConfigDict(extra='forbid')
    # 題（1〜60 文字。チャンネルごとの上限はサーバーで確かめる）
    title: Optional[str] = Field(default=None, min_length=1, max_length=60)
    # 本文（1〜EDIT_BODY_MAX_CHARS 文字。チャンネルごとの上限はサーバーで確かめる）
    body: Optional[str] = Field(default=None, min_length=1, max_length=EDIT_BODY_MAX_CHARS)
    # ハッシュタグ（# は付けても付けなくてもよい。最大 8 個・1 つ HASHTAG_MAX_CHARS 文字まで）
    hashtags: Optional[list[str]] = Field(default=None, max_length=8)

    @model_validator(mode='after')
    def _check(self) -> 'ProposalEdit':
        """1 つ以上の項目があり、空白だけの題・本文・長すぎるタグが無いことを確かめる。

        Returns:
            検証済みの入力

        Raises:
            ValueError: 項目が無い・空白だけ・タグが長すぎる（422 になる）
        """
        # 1. 項目が 1 つ以上
        if self.title is None and self.body is None and self.hashtags is None:
            raise ValueError('at least one of title, body, hashtags is required')
        # 2. 空白だけを拒否
        for v in (self.title, self.body):
            if v is not None and not v.strip():
                raise ValueError('must not be blank')
        # 3. タグの長さ（# を除いて数える）
        if self.hashtags is not None and any(len(t.strip().lstrip('#＃')) > HASHTAG_MAX_CHARS for t in self.hashtags):
            raise ValueError('hashtag is too long')
        return self


class RejectBody(BaseModel):
    """却下の入力（理由は任意）。"""

    model_config = ConfigDict(extra='forbid')
    # 却下の理由（任意。REJECT_REASON_MAX_CHARS 文字まで）
    reason: Optional[str] = Field(default=None, max_length=REJECT_REASON_MAX_CHARS)


class GenerateBody(BaseModel):
    """手動の追加生成の入力。"""

    model_config = ConfigDict(extra='forbid')
    # 画面が 1 回の操作ごとに作るリクエスト固有の ID（UUID）。同じ ID の再送は同じ実行として扱い、回数に数えない
    request_id: UUID
    # 生成するブランド（省略なら有効な全ブランド。重複は除く）
    brands: Optional[list[BrandKey]] = Field(default=None, min_length=1, max_length=3)
    # 記事の案も作るか（既定は作らない）
    include_article: bool = False


# ---------------------------------------------------------------------------
# 提案
# ---------------------------------------------------------------------------

def _get_proposal(proposal_id: UUID) -> dict:
    """提案を 1 件読む。

    Args:
        proposal_id: 提案の ID

    Returns:
        提案の行（PROPOSAL_COLUMNS）

    Raises:
        HTTPException(404): 無いとき
    """
    # 1. ID で読む
    # 変数の内容: rows: 読んだ行。
    rows = admin_supabase.table('pr_proposals').select(PROPOSAL_COLUMNS).eq('id', str(proposal_id)).limit(1).execute().data or []
    if not rows:
        raise HTTPException(status_code=404, detail='Not found')
    return rows[0]


def _conditional_update(proposal_id: UUID, values: dict, allowed_statuses: list[str]) -> dict:
    """状態が allowed_statuses のどれかのときだけ提案を更新する（読んでから書くまでの間の変化に負けない）。

    Args:
        proposal_id: 提案の ID
        values: 更新する値
        allowed_statuses: 更新してよい今の状態

    Returns:
        更新後の行

    Raises:
        HTTPException(404): 提案が無い
        HTTPException(409): 今の状態では更新できない
    """
    # 1. 状態の条件つきで更新する
    # 変数の内容: rows: 更新された行。
    rows = (
        admin_supabase.table('pr_proposals').update({**values, 'updated_at': _now_iso()})
        .eq('id', str(proposal_id)).in_('status', allowed_statuses).execute().data or []
    )
    if rows:
        return rows[0]
    # 2. 更新されなかった: 無いのか、状態が違うのかを分ける
    _get_proposal(proposal_id)
    raise HTTPException(status_code=409, detail='The proposal cannot be changed in its current status')


@router.get('/proposals')
def list_proposals(
    status: Optional[StatusKey] = None,
    brand: Optional[BrandKey] = None,
    channel: Optional[ChannelKey] = None,
    date: Optional[str] = Query(default=None, pattern=r'^\d{4}-\d{2}-\d{2}$'),
) -> list[dict]:
    """提案の一覧を、対象日の新しい順・作成の新しい順で返す（最大 200 件）。

    Args:
        status: 状態で絞り込む（proposed / adopted / rejected / drafted）
        brand: ブランドで絞り込む（ei8htplants / habitat-oides / hue）
        channel: チャンネルで絞り込む（instagram / x / threads / article）
        date: 対象日で絞り込む（'YYYY-MM-DD'）

    Returns:
        提案の行の配列

    Raises:
        HTTPException(422): 枠外の値
    """
    # 1. 日付の形を確かめる（存在しない日付は 422）
    if date is not None:
        try:
            datetime.strptime(date, '%Y-%m-%d')
        except ValueError:
            raise HTTPException(status_code=422, detail='date is not valid') from None
    # 2. 条件を足して読む
    # 変数の内容: q: 問い合わせ。
    q = admin_supabase.table('pr_proposals').select(PROPOSAL_COLUMNS)
    if status:
        q = q.eq('status', status)
    if brand:
        q = q.eq('brand', brand)
    if channel:
        q = q.eq('channel', channel)
    if date:
        q = q.eq('target_date', date)
    return q.order('target_date', desc=True).order('created_at', desc=True).limit(_PROPOSAL_LIST_LIMIT).execute().data or []


@router.patch('/proposals/{proposal_id}')
def edit_proposal(proposal_id: UUID, body: ProposalEdit) -> dict:
    """提案の題・本文・ハッシュタグを編集する。編集したか（edited）を立てる。記事にした提案は編集できない。

    Args:
        proposal_id: 提案の ID
        body: 変える項目

    Returns:
        更新後の提案の行

    Raises:
        HTTPException(404): 提案が無い
        HTTPException(409): 記事の下書きにした提案
        HTTPException(422): チャンネルの文字数の上限・形に合わない
    """
    # 1. 今の提案を読み、変えた後の値でチャンネルの上限を確かめる
    # 変数の内容: current: 今の提案、title・text・tags: 変えた後の値。
    current = _get_proposal(proposal_id)
    title = body.title.strip() if body.title is not None else current['title']
    text = body.body.strip() if body.body is not None else current['body']
    tags = body.hashtags if body.hashtags is not None else (current.get('hashtags') or [])
    # 変数の内容: normalized: 整えたハッシュタグ、error: エラーの説明。
    normalized, error = check_edit(current['channel'], title, text, tags)
    if error:
        raise HTTPException(status_code=422, detail=error)
    # 2. 状態の条件つきで更新する（記事にした提案は除く）
    # 変数の内容: values: 更新する値。
    values: dict = {'edited': True}
    if body.title is not None:
        values['title'] = title
    if body.body is not None:
        values['body'] = text
    if body.hashtags is not None:
        values['hashtags'] = normalized or []
    return _conditional_update(proposal_id, values, ['proposed', 'adopted', 'rejected'])


@router.post('/proposals/{proposal_id}/adopt')
def adopt_proposal(proposal_id: UUID) -> dict:
    """提案を採用にする（提案中・却下から。記事にした提案は変えない）。

    Args:
        proposal_id: 提案の ID

    Returns:
        更新後の提案の行

    Raises:
        HTTPException(404): 提案が無い
        HTTPException(409): 記事の下書きにした提案
    """
    # 1. 状態の条件つきで更新する（却下の理由は消す）
    return _conditional_update(proposal_id, {'status': 'adopted', 'reject_reason': None}, ['proposed', 'adopted', 'rejected'])


@router.post('/proposals/{proposal_id}/reject')
def reject_proposal(proposal_id: UUID, body: Optional[RejectBody] = None) -> dict:
    """提案を却下にする（提案中・採用から。記事にした提案は変えない）。

    Args:
        proposal_id: 提案の ID
        body: 却下の理由（省略可）

    Returns:
        更新後の提案の行

    Raises:
        HTTPException(404): 提案が無い
        HTTPException(409): 記事の下書きにした提案
    """
    # 1. 理由を整え、状態の条件つきで更新する
    # 変数の内容: reason: 却下の理由（空なら None）。
    reason = (body.reason or '').strip() if body else ''
    return _conditional_update(proposal_id, {'status': 'rejected', 'reject_reason': reason or None}, ['proposed', 'adopted', 'rejected'])


@router.post('/proposals/{proposal_id}/make-article')
def make_article(proposal_id: UUID) -> dict:
    """記事の提案から、非公開の記事（下書き）を作る。2 回目以降は前に作った記事を返す（二重に作らない）。

    Args:
        proposal_id: 提案の ID

    Returns:
        {'article_id': 記事の ID, 'created': 今回作ったなら true}

    Raises:
        HTTPException(404): 提案が無い
        HTTPException(400): 記事の提案ではない
        HTTPException(409): 却下済みの提案・読んだあとに提案が変わった（別のタブで編集された など。読み直してやり直す）
        HTTPException(422): 本文が記事の形でない
        HTTPException(502): 想定外の失敗（DB の障害など。原文は返さずログにも書かない）
    """
    # 1. 本体（runner.make_article）を呼び、決めた例外の種類だけを持ち出す
    # 変数の内容: failure: 失敗した例外の種類（成功なら None）。
    failure = None
    try:
        return runner.make_article(proposal_id)
    except (runner.PrNotFound, runner.PrNotArticle, runner.PrInvalidState, runner.PrInvalidArticle,
            runner.PrConflict, runner.PrInternalError) as e:
        failure = type(e)
    # 2. except の外で HTTP の応答に変える（原因の例外を連鎖させない）
    if failure is runner.PrNotFound:
        raise HTTPException(status_code=404, detail='Not found')
    if failure is runner.PrNotArticle:
        raise HTTPException(status_code=400, detail='Only article proposals can be made into an article')
    if failure is runner.PrInvalidState:
        raise HTTPException(status_code=409, detail='Rejected proposals cannot be made into an article')
    if failure is runner.PrConflict:
        raise HTTPException(status_code=409, detail='The proposal was changed. Reload and try again')
    if failure is runner.PrInvalidArticle:
        raise HTTPException(status_code=422, detail='The article title or body is not valid')
    raise HTTPException(status_code=502, detail='Making the article failed')


# ---------------------------------------------------------------------------
# 生成・記録・状態
# ---------------------------------------------------------------------------

@router.post('/generate')
def generate(body: GenerateBody) -> dict:
    """手動の追加生成を行う（1 日の上限まで。数十秒かかる）。同じ request_id の再送は前の実行を返す。

    同期の関数なので、FastAPI がスレッドプールで動かす（Gemini の待ち時間でイベントループを止めない）。

    Args:
        body: リクエスト固有 ID・ブランド・記事も作るか

    Returns:
        runner.run_generation の結果（status・run_id・proposals_saved など）

    Raises:
        HTTPException(503): PR_GEMINI_API_KEY が未設定・設定（pr_settings）を読めない・設定の行が無い
        HTTPException(400): 生成できるブランドが無い（設定で全部止めている・止めたブランドだけを選んだ）
        HTTPException(429): 今日の手動の上限に達した
        HTTPException(409): 実行中
        HTTPException(502): 全ブランドの生成に失敗した・想定外の失敗（原文は返さずログにも書かない）
    """
    # 1. 鍵が無ければ何もしない
    if not PR_GEMINI_API_KEY:
        raise HTTPException(status_code=503, detail='PR generation is not configured')
    # 2. 実行する（ブランドの重複は除く）。決めた例外の種類だけを持ち出す
    # 変数の内容: brands: 選んだブランド、result: 実行の結果、failure: 失敗した例外の種類（成功なら None）。
    brands = list(dict.fromkeys(body.brands)) if body.brands else None
    result: dict = {}
    failure = None
    try:
        result = runner.run_generation('manual', runner.today_date(), request_id=body.request_id,
                                       brands=brands, include_article=body.include_article)
    except (runner.PrSettingsUnavailable, runner.PrInternalError) as e:
        failure = type(e)
    # 2-1. except の外で HTTP の応答に変える（原因の例外を連鎖させない）
    if failure is runner.PrSettingsUnavailable:
        raise HTTPException(status_code=503, detail='PR settings are not available')
    if failure is runner.PrInternalError:
        raise HTTPException(status_code=502, detail='Generation failed')
    # 3. 結果を HTTP の応答に変える
    # 変数の内容: status: 結果の種類。
    status = result['status']
    if status == 'no_brands':
        raise HTTPException(status_code=400, detail='No enabled brand to generate')
    if status == 'limit':
        raise HTTPException(status_code=429, detail='The daily limit of manual generation has been reached')
    if status in ('in_progress', 'stale'):
        raise HTTPException(status_code=409, detail='Generation is in progress')
    if status == 'failed':
        raise HTTPException(status_code=502, detail='Generation failed')
    return result


@router.get('/runs')
def list_runs() -> list[dict]:
    """実行の記録を新しい順に 30 件返す（プロンプト・生成文・エラーの原文は保存していない）。

    Returns:
        実行の行の配列
    """
    # 1. 新しい順に読む
    return admin_supabase.table('pr_runs').select(RUN_COLUMNS).order('created_at', desc=True).limit(_RUN_LIST_LIMIT).execute().data or []


def _count(query) -> int:
    """件数だけを数える（count='exact' の結果）。

    Args:
        query: select(..., count='exact') の問い合わせ

    Returns:
        件数（取れなければ 0）
    """
    # 1. 1 行だけ読み、件数を返す
    # 変数の内容: c: 件数。
    c = query.limit(1).execute().count
    return c if isinstance(c, int) else 0


@router.get('/status')
def get_status() -> dict:
    """管理画面の上部に出す状態を返す。

    Returns:
        {
          'configured': 鍵が設定されているか, 'model': モデル名,
          'month': 'YYYY-MM', 'monthly_calls': 今月の呼び出し回数, 'monthly_limit': 上限,
          'today': 'YYYY-MM-DD', 'manual_used_today': 今日の手動の回数, 'manual_limit': 1 日の上限,
          'manual_remaining_today': 今日の手動の残り, 'has_proposals_today': 今日の提案があるか,
          'proposals_today': 今日の提案の数, 'enabled_brands': 有効なブランド, 'latest_run': 直近の実行（無ければ null）
        }

    Raises:
        HTTPException(503): DB を読めなかった
    """
    # 1. 今日・今月と設定
    # 変数の内容: today: 今日、settings: 設定。
    today = runner.today_date()
    settings = runner.load_settings()
    try:
        # 2. 今月の呼び出し回数・今日の手動の回数・今日の提案の数・直近の実行
        # 変数の内容: month: 今月、monthly_calls・manual_used・proposals_today: 件数、latest: 直近の実行。
        month = runner.month_key(today)
        monthly_calls = _count(admin_supabase.table('pr_usage').select('id', count='exact').eq('month', month))
        manual_used = _count(admin_supabase.table('pr_runs').select('id', count='exact').eq('target_date', today.isoformat()).eq('kind', 'manual'))
        proposals_today = _count(admin_supabase.table('pr_proposals').select('id', count='exact').eq('target_date', today.isoformat()))
        latest = admin_supabase.table('pr_runs').select(RUN_COLUMNS).order('created_at', desc=True).limit(1).execute().data or []
    except Exception as e:
        logger.error('広報の状態の読み取りに失敗しました: %s', error_summary(e))
        raise HTTPException(status_code=503, detail='Service Unavailable') from None
    return {
        'configured': bool(PR_GEMINI_API_KEY),
        'model': PR_GEMINI_MODEL,
        'month': month,
        'monthly_calls': monthly_calls,
        'monthly_limit': settings['monthly_call_limit'],
        'today': today.isoformat(),
        'manual_used_today': manual_used,
        'manual_limit': settings['manual_daily_limit'],
        'manual_remaining_today': max(settings['manual_daily_limit'] - manual_used, 0),
        'has_proposals_today': proposals_today > 0,
        'proposals_today': proposals_today,
        'enabled_brands': settings['enabled_brands'],
        'latest_run': latest[0] if latest else None,
    }
