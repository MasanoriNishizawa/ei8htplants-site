"""既存の画像（バケット images）を、縮小したり、配信のヘッダーを直したりして上書きする、1 回限りのスクリプト（社長が本番で流す）。

背景: Supabase の通信量（Cached Egress）が無料枠を超えた。原因は、(1) 写真が 1 枚 2〜6MB のまま配信されていることと、
(2) これまでのアップロードでは Content-Type・Cache-Control の指定が効かず、画像が text/plain・no-cache で
配信されていた（ブラウザや CDN に溜められない）ことの 2 つ。新しくアップロードする画像は、サーバーが自動で
縮小し、正しいヘッダーで置く。このスクリプトは、すでに置いてある画像を同じように直す。URL は変わらない。

やること（バケット内のすべての画像が対象。フォルダの中も含む）:
  縮小           : jpg / jpeg / png / webp で、長辺が 2400px を超え、縮小すると小さくなるもの。
                   縮小した中身を、正しい Content-Type・Cache-Control で上書きする。
                   （長辺が 2400px 以下の画像は縮小しない。縮小済みの画像を流し直しても、再圧縮されない）
  ヘッダーだけ直す: 上以外のすべて（長辺が 2400px 以下の画像・縮小しても小さくならない画像・gif・
                   大きすぎて縮小できない画像）。
                   中身（バイト列）は元のまま、正しい Content-Type・Cache-Control で上書きし直す。

使い方（backend/ ディレクトリで実行する。接続の情報は、アプリと同じく環境変数（ローカルは設定ファイル）から読む）:
    cd backend
    # 1. まず確認だけ（何も変えない）。対象の一覧（縮小 / ヘッダーだけ直す の区別つき）と、削減の見込みが出る
    python scripts/optimize_existing_images.py
    # 2. 一覧を見て問題なければ、実行する（yes の入力が求められる）
    python scripts/optimize_existing_images.py --apply

注意:
- --apply は元の画像を上書きする。元には戻せない（バックアップは取らない）。実行前に必ず確認（dry-run）をすること。
- 画像 1 枚ずつ処理し、失敗しても次に進む。最後に成功数・失敗数・削減量を表示する。
- 縮小の方針は app/image_optimize.py と同じ（長辺 2400px・品質 85・EXIF 削除・形式は変えない）。
- キー（service role）は表示・ログに出さない。
"""
import argparse
import os
import sys

# backend/ を import の探索先に加える（scripts/ から app.* を読むため）
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))

from app.image_optimize import MAX_LONG_SIDE, ImageTooLargeError, long_side, optimize_image, sniff_content_type  # noqa: E402

# 対象にするバケット
BUCKET = 'images'
# 画像として扱う拡張子（gif は縮小せず、ヘッダーだけ直す）
IMAGE_EXTENSIONS = ('jpg', 'jpeg', 'png', 'webp', 'gif')
# 縮小を試す拡張子（gif は動きを壊さないため含めない）
SHRINK_EXTENSIONS = ('jpg', 'jpeg', 'png', 'webp')
# 上書きするファイルに付ける Cache-Control の max-age（秒）。upload.py と同じ 1 年
CACHE_CONTROL_SECONDS = '31536000'
# 一覧を取るときの 1 回あたりの件数
_PAGE = 1000


def list_objects(storage, prefix: str = '') -> list[dict]:
    """バケットの全オブジェクトを、フォルダの中も含めて一覧する。

    ページは、空のページが返るまで続ける（返ってきた件数が上限より少なくても止めない）。

    Args:
        storage: バケットの Storage クライアント（admin_supabase.storage.from_('images') 相当）
        prefix: 一覧するフォルダのパス（先頭は空）

    Returns:
        {'path': パス, 'size': バイト数} のリスト
    """
    # 変数の内容: result: 見つけたファイルの一覧、offset: 次に取得する位置
    result: list[dict] = []
    offset = 0
    while True:
        # 1. 1 ページ取得し、空なら終わり
        items = storage.list(prefix, {'limit': _PAGE, 'offset': offset}) or []
        if not items:
            break
        for item in items:
            name = item.get('name') or ''
            path = f'{prefix}/{name}' if prefix else name
            meta = item.get('metadata')
            if item.get('id') is None and meta is None:
                # 2. フォルダ（id も metadata も無い）は中を再帰して一覧する
                result.extend(list_objects(storage, path))
            else:
                result.append({'path': path, 'size': int((meta or {}).get('size') or 0)})
        offset += len(items)
    return result


def pick_targets(objects: list[dict]) -> list[dict]:
    """一覧から、処理する画像（拡張子が jpg/jpeg/png/webp/gif のもの）を選ぶ。

    Args:
        objects: list_objects の戻り値

    Returns:
        対象のリスト（{'path', 'size', 'ext'}）
    """
    # 1. 拡張子で絞る（サイズでは絞らない。小さい画像もヘッダーを直すため）
    targets = []
    for obj in objects:
        ext = obj['path'].rsplit('.', 1)[-1].lower() if '.' in obj['path'] else ''
        if ext in IMAGE_EXTENSIONS:
            targets.append({**obj, 'ext': ext})
    return targets


def _mb(n: int) -> str:
    """バイト数を「1.23MB」の形の文字列にする。"""
    return f'{n / 1024 / 1024:.2f}MB'


def run(storage, apply: bool, out=print) -> dict:
    """対象の画像を処理する（apply が False なら確認だけで、何も書き込まない）。

    Args:
        storage: バケットの Storage クライアント
        apply: True なら実際に上書きする。False なら見込みを表示するだけ
        out: 表示に使う関数（テストで差し替える）

    Returns:
        {'targets': 対象数, 'shrunk': 縮小した（確認だけなら縮小する見込みの）数,
         'header_only': ヘッダーだけ直した（見込みの）数, 'ok': 上書きに成功した数（確認だけなら 0）,
         'failed': 失敗数, 'saved': 削減したバイト数（確認だけなら見込み）}
    """
    # 1. 一覧して対象を選ぶ
    targets = pick_targets(list_objects(storage))
    out(f'対象: {len(targets)} 件（jpg / png / webp / gif。長辺 2400px 超の jpg / png / webp は縮小、それ以外はヘッダーだけ直す）')
    # 変数の内容: ok・failed・shrunk・header_only: 結果の件数、saved: 削減したバイト数
    ok = failed = shrunk = header_only = saved = 0
    for t in targets:
        path = t['path']
        try:
            # 2. ダウンロードし、長辺が 2400px を超える jpg/png/webp だけ縮小を試す（それ以外は中身を変えず、ヘッダーだけ直す）
            original = storage.download(path)
            data = original
            too_large = False
            side = long_side(original) if t['ext'] in SHRINK_EXTENSIONS else None
            if side is not None and side > MAX_LONG_SIDE:
                try:
                    optimized = optimize_image(original)
                    if len(optimized) < len(original):
                        data = optimized
                except ImageTooLargeError:
                    # 大きすぎて縮小できない画像は、中身を変えずにヘッダーだけ直す
                    too_large = True
            # 3. 中身の形式から Content-Type を決める（拡張子や申告ではなく、実際のバイト列に合わせる）
            content_type = sniff_content_type(data)
            if content_type is None:
                raise ValueError('画像の形式を判別できません')
            if data is not original:
                shrunk += 1
                saved += len(original) - len(data)
                out(f'  [縮小] {path}  {_mb(len(original))} -> {_mb(len(data))}（-{_mb(len(original) - len(data))}）')
            else:
                header_only += 1
                note = '（縮小できないためヘッダーだけ直す）' if too_large else ''
                out(f'  [ヘッダーだけ直す] {path}  {_mb(len(original))}{note}')
            # 4. --apply のときだけ、同じパスに上書きする（URL は変わらない）。
            #    storage3 0.12.1 が読むキーはハイフン区切り。辞書は毎回新しく作る
            if apply:
                storage.upload(path, data, {
                    'content-type': content_type,
                    'cache-control': CACHE_CONTROL_SECONDS,
                    'upsert': 'true',
                })
                ok += 1
        except ImageTooLargeError:
            failed += 1
            out(f'  [失敗] {path}  画像が大きすぎます')
        except Exception as e:
            # 1 件の失敗で止めず次に進む（詳細は種類だけ。キーや画像の中身は出さない）
            failed += 1
            out(f'  [失敗] {path}  {type(e).__name__}')
    # 5. 合計を表示する
    label = '削減量' if apply else '削減の見込み（確認だけ。何も変えていません）'
    out(f'縮小 {shrunk} 件・ヘッダーだけ直す {header_only} 件・成功 {ok} 件・失敗 {failed} 件。{label}: {_mb(saved)}')
    return {'targets': len(targets), 'shrunk': shrunk, 'header_only': header_only,
            'ok': ok, 'failed': failed, 'saved': saved}


def main(argv: list[str] | None = None) -> int:
    """コマンドラインから呼ばれる入口。

    Args:
        argv: 引数（省略すると sys.argv）

    Returns:
        終了コード（0: 正常、1: 失敗あり、2: 確認で中止）
    """
    # 1. 引数を読む
    parser = argparse.ArgumentParser(description='バケット images の画像を縮小し、配信のヘッダーを直して上書きする')
    parser.add_argument('--apply', action='store_true', help='実際に上書きする（省略時は確認だけ）')
    args = parser.parse_args(argv)
    # 2. 上書きの前に確認する（元には戻せない）
    if args.apply:
        answer = input('元の画像は上書きされ、戻せません。続けますか（yes と入力）: ')
        if answer.strip() != 'yes':
            print('中止しました。')
            return 2
    # 3. 接続は既存の仕組み（app.db。環境変数から読む）を、実行するときに初めて読み込む
    from app.db import admin_supabase
    result = run(admin_supabase.storage.from_(BUCKET), args.apply)
    return 1 if result['failed'] else 0


if __name__ == '__main__':
    sys.exit(main())
