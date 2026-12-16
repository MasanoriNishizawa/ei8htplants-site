#!/usr/bin/env python3
"""設計書（doc/ 以下の Markdown）の機械で確かめられる崩れを調べるスクリプト。

確かめること:
  1. 表の列の数: 見出し行・区切り行・各行の列数が揃っているか
  2. コードブロック: ``` の開きと閉じが対になっているか
  3. リンク: [文字](相手.md) の相手のファイルが存在するか

文章の正しさ（コードとの食い違いなど）は確かめない。それは docs-reviewer の役目。

使い方:
  python3 scripts/check_docs.py              # doc/ 全体を調べる
  python3 scripts/check_docs.py 変更したファイル.md ...   # 指定したファイルだけ調べる
終了コード: 0 = 問題なし / 1 = 問題あり
"""
import re
import sys
from pathlib import Path

# リポジトリのルート（このファイルの 1 つ上のフォルダ）
ROOT = Path(__file__).resolve().parent.parent
# 調べる設計書のフォルダ
DOC_DIR = ROOT / 'doc'
# 表の区切り行（| --- | :---: | など）の形
SEPARATOR = re.compile(r'^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$')
# Markdown のリンク [文字](行き先)
LINK = re.compile(r'\[[^\]]*\]\(([^)\s]+)\)')


def split_cells(line: str) -> int:
    """表の 1 行の列の数を数える。コード（`...`）の中の | と、\\| は区切りに数えない。

    Args:
        line: 表の 1 行
    Returns:
        列の数
    """
    # 1. コードの中の | と、エスケープされた | を取り除く
    cleaned = re.sub(r'`[^`]*`', '', line.strip())
    cleaned = cleaned.replace('\\|', '')
    # 2. 先頭と末尾の | を除いてから数える
    cleaned = cleaned.strip()
    if cleaned.startswith('|'):
        cleaned = cleaned[1:]
    if cleaned.endswith('|'):
        cleaned = cleaned[:-1]
    return cleaned.count('|') + 1


def check_file(path: Path) -> list[str]:
    """1 つの Markdown ファイルを調べる。

    Args:
        path: 調べるファイル
    Returns:
        見つかった問題の一覧（「ファイル:行: 内容」の文字列）
    """
    problems: list[str] = []
    rel = path.relative_to(ROOT)
    lines = path.read_text(encoding='utf-8').splitlines()
    # 変数の内容: in_code: いまコードブロックの中にいるか / table_cols: 表の見出し行の列数（表の外は None）
    in_code = False
    table_cols = None
    for no, line in enumerate(lines, 1):
        # 1. コードブロックの開閉
        if line.lstrip().startswith('```'):
            in_code = not in_code
            table_cols = None
            continue
        if in_code:
            continue
        # 2. 表の列数
        if line.lstrip().startswith('|'):
            cols = split_cells(line)
            if table_cols is None:
                table_cols = cols
            elif cols != table_cols and not SEPARATOR.match(line):
                problems.append(f'{rel}:{no}: 表の列数が見出しと違う（見出し {table_cols}・この行 {cols}）')
            elif cols != table_cols:
                problems.append(f'{rel}:{no}: 表の区切り行の列数が見出しと違う（見出し {table_cols}・この行 {cols}）')
        else:
            table_cols = None
        # 3. リンク先の存在（.md への相対リンクだけ）
        for target in LINK.findall(line):
            if target.startswith(('http://', 'https://', 'mailto:', '#')):
                continue
            file_part = target.split('#')[0]
            if file_part.endswith('.md') and not (path.parent / file_part).exists():
                problems.append(f'{rel}:{no}: リンク先が無い: {target}')
    if in_code:
        problems.append(f'{rel}: コードブロック（```）が閉じていない')
    return problems


def main() -> int:
    """引数のファイル（無ければ doc/ 全体）を調べて結果を表示する。

    Returns:
        問題が無ければ 0、あれば 1
    """
    if len(sys.argv) > 1:
        files = [Path(a).resolve() for a in sys.argv[1:]]
    else:
        files = sorted(DOC_DIR.rglob('*.md'))
    problems: list[str] = []
    for f in files:
        problems += check_file(f)
    for p in problems:
        print(p)
    print(f'確認したファイル: {len(files)} / 問題: {len(problems)}')
    return 1 if problems else 0


if __name__ == '__main__':
    sys.exit(main())
