#!/usr/bin/env python3
"""プッシュ前の確認（Claude Code の PreToolUse フック）。

Bash で `git push` を実行しようとしたときだけ動き、CLAUDE.md の
「プッシュしてよい条件」のうち、機械で確かめられる次の 2 つを確かめる。

1. テスト実行ログ（コミット済みの版）の最新の結果が ✅ か ⚠️ であること
   - ❌ 失敗あり・⏹ 中断 なら止める
   - その結果が、今回プッシュする範囲の土台（origin/main の先頭）か HEAD に対して流したものであること
     （それより古いコミットで流した結果なら、最後の変更のあとにテストしていないとみなして止める）
2. `python3 scripts/check_docs.py` が通ること

止めるときは終了コード 2 で理由を標準エラーに出す（Claude Code はこれを Claude に返し、実行を取りやめる）。
それ以外のコマンドでは何もせず終了コード 0 で抜ける。

限界: コミットのあとにさらにコードを直して再コミットした場合までは見分けられない。
      docs-reviewer の確認とテストの選び方は、これまでどおり PM が確かめる。
"""
import json
import re
import subprocess
import sys
from pathlib import Path

# LOG_PATH: run_tests.py が結果を書き込むテスト実行ログ（リポジトリのルートから見たパス）。
LOG_PATH = "doc/04_TEST/08_テスト実行ログ.md"
# PUSH_RE: コマンドの中の `git push` を見つける正規表現（&& や ; でつないだ場合も拾う）。
PUSH_RE = re.compile(r"(^|[;&|(]\s*)git\s+(-C\s+\S+\s+)?push\b")
# HEADING_RE: ログ 1 件の見出し（### 日付　判定）を拾う正規表現。
HEADING_RE = re.compile(r"^### (\S+ \S+)　(.+)$", re.M)
# COMMIT_RE: ログ 1 件の「コミット」の行から、コミット番号を拾う正規表現。
COMMIT_RE = re.compile(r"\*\*コミット\*\*：`([0-9a-f]+)`")


def git(root: Path, *args: str) -> str:
    """git を実行して標準出力を返す。失敗したら空文字を返す。

    @param root リポジトリのルート
    @param args git に渡す引数
    @returns 前後の空白を除いた標準出力
    """
    r = subprocess.run(["git", *args], cwd=root, capture_output=True, text=True)
    return r.stdout.strip() if r.returncode == 0 else ""


def block(reason: str) -> None:
    """プッシュを止める。理由を標準エラーに出して終了コード 2 で抜ける。

    @param reason 止めた理由（日本語）
    """
    print(f"プッシュ前の確認で止めました: {reason}", file=sys.stderr)
    sys.exit(2)


def main() -> None:
    """フックの本体。標準入力の JSON から実行しようとしているコマンドを読んで確かめる。"""
    # 1. 入力を読み、git push でなければ何もしない
    data = json.load(sys.stdin)
    command = (data.get("tool_input") or {}).get("command", "")
    if not PUSH_RE.search(command):
        return
    root = Path(data.get("cwd") or ".")
    top = git(root, "rev-parse", "--show-toplevel")
    if not top:
        return
    root = Path(top)
    # プッシュする新しいコミットが無い（HEAD が origin/main と同じ）なら確かめることはない
    if git(root, "rev-parse", "HEAD") == git(root, "rev-parse", "@{u}"):
        return

    # 2. テスト実行ログはコミット済みの版を読む（プッシュされるのはコミット済みの内容のため）
    log = git(root, "show", f"HEAD:{LOG_PATH}")
    if not log:
        block(f"{LOG_PATH} がコミットに含まれていません。")
    m = HEADING_RE.search(log)
    if not m:
        block("テスト実行ログに結果が 1 件もありません。")
    when, verdict = m.group(1), m.group(2)
    if not (verdict.startswith("✅") or verdict.startswith("⚠️")):
        block(f"最新のテスト結果（{when}）が「{verdict}」です。scripts/run_tests.py で流し直して ✅ にしてください。")

    # 3. 最新の結果が、今回プッシュする範囲の土台か HEAD に対して流したものかを確かめる
    entry = log[m.end():]
    nxt = HEADING_RE.search(entry)
    entry = entry[: nxt.start()] if nxt else entry
    cm = COMMIT_RE.search(entry)
    tested = git(root, "rev-parse", cm.group(1)) if cm else ""
    allowed = {git(root, "rev-parse", "HEAD"), git(root, "rev-parse", "@{u}")} - {""}
    # テストを流したあとに、その結果（テスト実行ログ）だけをコミットした場合も通す。
    # テストした版から HEAD までに変わったファイルがテスト実行ログだけなら、コードはテストした版のまま。
    if tested and tested not in allowed:
        # core.quotepath=false: 日本語のファイル名を \343... の形に置き換えず、そのまま出させる
        changed = set(git(root, "-c", "core.quotepath=false", "diff", "--name-only", tested, "HEAD").splitlines())
        is_ancestor = subprocess.run(
            ["git", "merge-base", "--is-ancestor", tested, "HEAD"], cwd=root
        ).returncode == 0
        if is_ancestor and changed and changed <= {LOG_PATH}:
            allowed.add(tested)
    if not tested or tested not in allowed:
        block(
            f"最新のテスト結果（{when}）は、今回プッシュする変更の前の版（{cm.group(1) if cm else '不明'}）で流したものです。"
            "最後の変更のあとに scripts/run_tests.py を流してからコミットしてください。"
        )

    # 4. 設計書の崩れの確認
    r = subprocess.run([sys.executable, "scripts/check_docs.py"], cwd=root, capture_output=True, text=True)
    if r.returncode != 0:
        tail = "\n".join((r.stdout + r.stderr).strip().splitlines()[-15:])
        block(f"scripts/check_docs.py が失敗しました。\n{tail}")


if __name__ == "__main__":
    main()
