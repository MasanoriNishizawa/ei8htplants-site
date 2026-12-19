#!/usr/bin/env python3
"""危ない操作を止める（Claude Code の PreToolUse フック）。

CLAUDE.md の次の決まりを、文章ではなく仕組みで守らせる。

1. コミットしていない変更を退避・取り消す git の操作をしない
   （git stash・git reset・git clean・git checkout -- ファイル・git restore）
   担当が同じ作業フォルダで同時に作業するため、他の人の作業中の変更を消してしまう
2. 秘密の値が入ったファイル（.env・secret_key.json）を読まない・書かない

対象のツール:
- Bash: コマンドの中身を確かめる
- Read・Edit・Write: 開こうとしているファイルのパスを確かめる

止めるときは終了コード 2 で理由を標準エラーに出す。どうしても必要なときは、
社長（ユーザー）に理由を伝え、ユーザーが自分の端末で実行する。
"""
import json
import re
import sys
from pathlib import Path

# GIT_UNSAFE_RE: 未コミットの変更を退避・取り消す git の操作（&& や ; でつないだ場合も拾う）。
#   git restore は --staged だけ（ステージを外すだけで中身は消えない）の場合は許す。
GIT_UNSAFE_RE = re.compile(
    r"(^|[;&|(]\s*)git\s+(-C\s+\S+\s+)?"
    r"(stash\b|reset\b|clean\b|checkout\s+(\S+\s+)*--(\s|$)|checkout\s+\.(\s|$)|restore\s+(?!--staged\s+[^-]))"
)
# SECRET_NAME_RE: 秘密の値が入ったファイルの名前（.env.example などの見本は対象外）。
SECRET_NAME_RE = re.compile(r"^(\.env(\.local|\.production|\.development)?|secret_key\.json)$")
# SECRET_IN_CMD_RE: Bash のコマンドの中で秘密のファイルを指している部分。
SECRET_IN_CMD_RE = re.compile(r"(^|[\s/'\"=<>])(\.env(\.local|\.production|\.development)?|secret_key\.json)(?=$|[\s'\";|&)])")


def block(reason: str) -> None:
    """操作を止める。理由を標準エラーに出して終了コード 2 で抜ける。

    @param reason 止めた理由（日本語）
    """
    print(f"安全のため止めました: {reason}", file=sys.stderr)
    sys.exit(2)


def main() -> None:
    """フックの本体。ツールの種類ごとに入力を確かめる。"""
    # 1. 入力を読む
    data = json.load(sys.stdin)
    tool = data.get("tool_name", "")
    inp = data.get("tool_input") or {}

    # 2. Bash: git の退避・取り消しと、秘密のファイルへの接触を確かめる
    if tool == "Bash":
        command = inp.get("command", "")
        if GIT_UNSAFE_RE.search(command):
            block(
                "git stash・reset・clean・checkout --・restore は、同じフォルダで作業中の他の変更を消すおそれがあるため使いません。"
                "比べたいときは git diff や git show HEAD:ファイル を使ってください。"
            )
        if SECRET_IN_CMD_RE.search(command):
            block(".env・secret_key.json には秘密の値が入っているため、コマンドで触りません。")
        return

    # 3. Read・Edit・Write: 開こうとしているファイルの名前を確かめる
    if tool in ("Read", "Edit", "Write", "MultiEdit", "NotebookEdit"):
        path = inp.get("file_path") or inp.get("notebook_path") or ""
        if path and SECRET_NAME_RE.match(Path(path).name):
            block(f"{Path(path).name} には秘密の値が入っているため、読み書きしません。")


if __name__ == "__main__":
    main()
