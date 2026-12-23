"""メディア出演情報の API。

公開: 一覧
管理者: 追加・削除
予期しない例外は main.py のミドルウェアが一般的な文言の 500 にする。
"""
from typing import Optional

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field, field_validator

from ..auth import require_auth
from ..db import admin_supabase, supabase
from ..db_utils import execute_or_404
from ..utils.urls import normalize_url

# 変数の内容: router: この API 群のルーター。
# main.py から登録する、このモジュールの FastAPI エンドポイントをまとめるルーター。
router = APIRouter(prefix='/media-appearances', tags=['media_appearances'])


class MediaAppearanceBody(BaseModel):
    """メディア出演情報の追加の入力。"""

    # 番組・記事のタイトル
    title: str = Field(min_length=1)
    # YouTube の URL
    youtube_url: str = Field(min_length=1)
    # 説明（任意）
    description: Optional[str] = None
    # 公開日（YYYY-MM-DD・任意）
    published_at: Optional[str] = None
    # 表示順（小さい順）
    display_order: int = 0

    @field_validator('youtube_url', mode='before')
    @classmethod
    def check_url(cls, v: object) -> str:
        """URL の形を確かめる（http:// か https:// のみ。必須項目なので空は 422）。

        Args:
            v: 送られてきた URL

        Returns:
            確認済みの URL

        Raises:
            ValueError: 許可しない形のとき・空のとき（422 になる）
        """
        # 1. 共通の検証関数で形を確かめる。空・空白だけは None になるので、必須項目として 422 にする。
        # 変数の内容: result: 検証を通った URL（空・空白だけのときは None）。
        result = normalize_url(v)
        if result is None:
            raise ValueError('URL を入力してください')
        return result


@router.get('')
def list_media_appearances() -> list[dict]:
    """メディア出演情報を公開日の新しい順で返す。

    Returns:
        出演情報の行のリスト
    """
    # 1. media_appearances を公開日の新しい順に全件読んで返す（公開用のクライアントで読む）。
    return supabase.table('media_appearances').select('*').order('published_at', desc=True).execute().data


@router.post('')
def add_media_appearance(body: MediaAppearanceBody, _=Depends(require_auth)) -> dict:
    """メディア出演情報を追加する（管理者のみ）。

    Args:
        body: 出演情報の内容
        _: 認証確認のために注入される値（この関数内では使用しません）。

    Returns:
        作成した行
    """
    # 1. 入力を media_appearances に 1 行追加し、追加した行を返す。
    return admin_supabase.table('media_appearances').insert(body.model_dump()).execute().data[0]


@router.delete('/{item_id}')
def delete_media_appearance(item_id: str, _=Depends(require_auth)) -> dict:
    """メディア出演情報を削除する（管理者のみ）。

    Args:
        item_id: 出演情報の ID
        _: 認証確認のために注入される値（この関数内では使用しません）。

    Returns:
        {"ok": True}

    Raises:
        HTTPException(404): id が UUID の形でない場合
    """
    # 1. 指定 ID の削除を実行し、ID 形式が不正なら 404 にする（対象行が無くても成功応答を返す）。
    execute_or_404(admin_supabase.table('media_appearances').delete().eq('id', item_id))
    return {'ok': True}
