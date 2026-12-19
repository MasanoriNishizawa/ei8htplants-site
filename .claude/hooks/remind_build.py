#!/usr/bin/env python3
"""ビルド忘れの知らせ（Claude Code の Stop フック）。

Claude が返事を終えるときに動き、frontend/src の画面のファイルが
frontend/dist/index.html（最後の本番ビルドの結果）より新しければ、
「npm run build がまだです」と画面に知らせる。止めはしない。

テストのファイル（__tests__ の中・*.test.* ・*.spec.*）はビルド結果に入らないので数えない。
"""
import json
import sys
from pathlib import Path

# SKIP_PARTS: ビルド結果に入らないため数えないフォルダ名。
SKIP_PARTS = {"__tests__", "mocks"}


def is_source(p: Path) -> bool:
    """ビルド結果に入る画面のファイルかどうかを返す。

    @param p frontend/src の中のファイル
    @returns テストやモックでなければ True
    """
    if SKIP_PARTS & set(p.parts):
        return False
    return ".test." not in p.name and ".spec." not in p.name


def main() -> None:
    """フックの本体。src と dist の更新日時を比べ、src が新しければ知らせる。"""
    # 1. 入力を読み、作業フォルダを決める
    data = json.load(sys.stdin)
    root = Path(data.get("cwd") or ".")
    src = root / "frontend" / "src"
    built = root / "frontend" / "dist" / "index.html"
    if not src.is_dir() or not built.exists():
        return

    # 2. 最後のビルドより新しい画面のファイルを探す
    t = built.stat().st_mtime
    newer = [p for p in src.rglob("*") if p.is_file() and is_source(p) and p.stat().st_mtime > t]
    if not newer:
        return

    # 3. 画面に知らせる（systemMessage はユーザーに表示され、作業は止めない）
    names = ", ".join(str(p.relative_to(root)) for p in newer[:3])
    more = f" ほか {len(newer) - 3} 件" if len(newer) > 3 else ""
    print(json.dumps({
        "systemMessage": f"frontend/src が最後のビルドより新しくなっています（{names}{more}）。"
                         "コミットの前に cd frontend && npm run build を流してください。"
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
