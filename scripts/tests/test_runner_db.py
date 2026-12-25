"""DB テスト用の一時コンテナ（scripts/runner_db.py）の起動・待ち・後始末を確かめる回帰テスト。

docker は呼ばず、docker コマンドを動かす関数（run_cmd）を偽物に差し替えて、呼ばれた順と引数を確かめる。
"""
import contextlib
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from scripts import run_tests, runner_db
from scripts.runner_db import LABEL_KEY, db_test_containers, needed_specs

# BACKEND: 対象の判定に使う backend/ の絶対パス（実際のファイルは読まない。パスの比較だけに使う）。
BACKEND = Path(__file__).resolve().parents[2] / "backend"
# POINTS / FULFILLMENT: ポイント系と発送日のコンテナの決まりごと。
POINTS, FULFILLMENT = runner_db.SPECS


class FakeDocker:
    """docker コマンドの偽物。呼ばれた引数を記録し、決めた応答を返す。

    Attributes:
        calls: 呼ばれた引数の一覧（docker に続く部分）。
        info_code: docker info の終了コード（0 以外で「docker が使えない」）。
        image_code: docker image inspect の終了コード（0 以外で「イメージが無い」）。
        conflict_names: docker run で「名前が使用中」を返すコンテナ名。
        ready_after: 何回目の準備確認で成功させるか（None なら成功させない）。
        rm_code: docker rm の終了コード。
        labeled: ラベルの絞り込みで見つかる（ID を受け取れなかった）コンテナの ID。
    """

    def __init__(self, *, info_code=0, image_code=0, conflict_names=(), ready_after=1, rm_code=0, labeled=()):
        """偽物の応答を決める。

        Args:
            info_code / image_code / conflict_names / ready_after / rm_code / labeled: クラスの説明を参照。

        Returns:
            なし。
        """
        # 1. 応答の設定と、記録用の入れ物を用意する。
        self.calls: list[list[str]] = []
        self.info_code = info_code
        self.image_code = image_code
        self.conflict_names = set(conflict_names)
        self.ready_after = ready_after
        self.rm_code = rm_code
        self.labeled = list(labeled)
        # _ready_checks: 準備確認（docker exec ... psql）が呼ばれた回数。
        self._ready_checks = 0

    def __call__(self, args, timeout):
        """docker コマンドを動かしたことにして、(終了コード, 出力) を返す。

        Args:
            args: docker に続く引数。
            timeout: 待つ上限（使わない）。

        Returns:
            (終了コード, 出力)。
        """
        # 1. 呼ばれた引数を記録し、コマンドの種類ごとに応答を返す。
        self.calls.append(list(args))
        command = args[0]
        if command == "info":
            return self.info_code, "29.0" if self.info_code == 0 else "Cannot connect to the Docker daemon"
        if command == "image":
            return self.image_code, "sha256:abc" if self.image_code == 0 else "No such image"
        if command == "run":
            name = args[args.index("--name") + 1]
            if name in self.conflict_names:
                return 125, f'Conflict. The container name "/{name}" is already in use'
            return 0, f"id-{name}\n"
        if command == "exec":
            self._ready_checks += 1
            ok = self.ready_after is not None and self._ready_checks >= self.ready_after
            return (0, "1") if ok else (2, "no response")
        if command == "ps":
            return 0, "\n".join(self.labeled)
        if command == "rm":
            return self.rm_code, "" if self.rm_code == 0 else "permission denied"
        return 1, "unexpected"

    def commands(self, name):
        """指定した種類のコマンドの呼び出しだけを返す。

        Args:
            name: コマンドの種類（例: run・rm）。

        Returns:
            その種類の呼び出しの引数の一覧。
        """
        # 1. 先頭の語で絞り込む。
        return [c for c in self.calls if c[0] == name]


def _open(docker, targets, **kwargs):
    """偽物の docker で db_test_containers を開くための引数をそろえる。

    Args:
        docker: FakeDocker。
        targets: pytest の対象。
        **kwargs: db_test_containers に追加で渡す引数。

    Returns:
        db_test_containers のコンテキストマネージャ。
    """
    # 1. 待ちと表示はテスト用の何もしない関数に差し替え、トークンは固定にする。
    # messages: 表示された文（呼び出し元で確かめられるように kwargs の print_fn を優先）。
    kwargs.setdefault("print_fn", lambda message: None)
    kwargs.setdefault("sleep", lambda seconds: None)
    return db_test_containers(targets, BACKEND, run_cmd=docker, token="tok", **kwargs)


class TestNeededSpecs(unittest.TestCase):
    """pytest の対象から、起動が必要なコンテナを選ぶ決まりを確かめる。"""

    def test_対象を絞らないと全部のコンテナが必要になる(self):
        """targets が None（全部を流す）なら、ポイント系と発送日の両方を起動する。"""
        # 1. 全部を流すときの判定を確かめる。
        self.assertEqual(needed_specs(None, BACKEND), [POINTS, FULFILLMENT])

    def test_DBテストのファイルだけを指定するとそのコンテナだけが必要になる(self):
        """会場での使用のファイルだけなら、ポイント系のコンテナだけを起動する。"""
        # 1. 1 ファイルの指定と、ノード ID（::テスト名）付きの指定を確かめる。
        self.assertEqual(needed_specs(["tests/members/test_venue_use_postgres.py"], BACKEND), [POINTS])
        self.assertEqual(needed_specs(["tests/orders/test_fulfillment_postgres.py::test_権限と移行の再実行"], BACKEND), [FULFILLMENT])

    def test_DBテストを含むフォルダを指定するとそのコンテナが必要になる(self):
        """tests/members なら ポイント系、tests なら両方を起動する。"""
        # 1. フォルダの指定（親フォルダ）を確かめる。
        self.assertEqual(needed_specs(["tests/members"], BACKEND), [POINTS])
        self.assertEqual(needed_specs(["tests"], BACKEND), [POINTS, FULFILLMENT])

    def test_DBテストを含まない対象ならコンテナは要らない(self):
        """DB テストでないファイルだけなら、何も起動しない。"""
        # 1. 関係のないファイルの指定を確かめる。
        self.assertEqual(needed_specs(["tests/members/test_points_api.py", "tests/admin"], BACKEND), [])


class TestDbContainers(unittest.TestCase):
    """コンテナの起動・準備待ち・後始末の順序と、使えないときのスキップを確かめる。"""

    def test_起動して準備を待ってから環境変数を渡し終わったら自分のコンテナだけを消す(self):
        """info → image → run → 準備確認 → （本体）→ ラベルで探す → rm -f -v の順になる。"""
        # docker: 2 回目の準備確認で成功する偽物。
        docker = FakeDocker(ready_after=2)
        # body_calls: 本体（pytest の代わり）が動いた時点での docker の呼び出し数。
        with _open(docker, ["tests/members/test_venue_use_postgres.py"]) as setup:
            body_calls = len(docker.calls)
            self.assertEqual(setup.env, {"POINTS_V2_TEST_CONTAINER": "claude-points-test-041"})
            self.assertIsNone(setup.skip_reason)
            self.assertEqual(docker.commands("rm"), [], "本体の実行中はまだ消さない")

        # 1. 呼ばれた順を確かめる（本体の前に準備が終わり、本体のあとに消している）。
        kinds = [c[0] for c in docker.calls]
        self.assertEqual(kinds[:body_calls], ["info", "image", "run", "exec", "exec"])
        self.assertEqual(kinds[body_calls:], ["ps", "rm"])
        # 2. 起動の引数がテストの前提（名前・ネットワークなし・イメージ）と安全の約束（ラベル・ポート非公開・取りに行かない）に合う。
        run_args = docker.commands("run")[0]
        self.assertIn("claude-points-test-041", run_args)
        self.assertEqual(run_args[run_args.index("--network") + 1], "none")
        self.assertIn(f"{LABEL_KEY}=tok", run_args)
        self.assertEqual(run_args[-1], "postgres:15-alpine")
        self.assertEqual(run_args[run_args.index("--pull") + 1], "never")
        self.assertNotIn("-p", run_args)
        self.assertNotIn("--publish", run_args)
        # 3. 後始末はラベル（この実行のトークン）で探し、docker run が返した ID を消す（名前では消さない）。
        self.assertEqual(docker.commands("ps")[0][-1], f"label={LABEL_KEY}=tok")
        self.assertEqual(docker.commands("rm"), [["rm", "-f", "-v", "id-claude-points-test-041"]])

    def test_dockerが使えないと警告してDBテストを省略しコンテナは起動も削除もしない(self):
        """docker info が失敗したら、skip_reason に「DB テストは省略」と書き、run も rm も呼ばない。"""
        # docker: デーモンにつながらない偽物。messages: 表示された警告。
        docker = FakeDocker(info_code=1)
        messages: list[str] = []
        with _open(docker, None, print_fn=messages.append) as setup:
            self.assertEqual(setup.env, {})
        # 1. 省略の理由と対象のファイルがログ用の文に入り、警告として表示される。
        self.assertIn("DB テストは省略", setup.skip_reason)
        self.assertIn("docker が使えない", setup.skip_reason)
        self.assertIn("tests/orders/test_fulfillment_postgres.py", setup.skip_reason)
        self.assertTrue(any(m.startswith("警告: DB テストは省略") for m in messages))
        # 2. docker run・rm・ps は呼ばない。
        self.assertEqual([c[0] for c in docker.calls], ["info"])

    def test_dockerコマンドが無くても失敗せずに省略になる(self):
        """docker が入っていない環境（run_docker が 127 を返す）でも、例外にならずに省略になる。"""
        # 1. 本物の run_docker で、存在しないコマンド扱いになるよう subprocess.run を差し替える。
        with patch.object(runner_db.subprocess, "run", side_effect=FileNotFoundError):
            self.assertEqual(runner_db.run_docker(["info"], 1.0), (127, "docker コマンドが見つかりません"))
        docker = FakeDocker(info_code=127)
        with _open(docker, ["tests/members"]) as setup:
            pass
        self.assertIn("DB テストは省略", setup.skip_reason)

    def test_イメージがローカルに無ければ取りに行かずに省略する(self):
        """docker image inspect が失敗したら、run を呼ばずに省略し、用意のしかたを示す。"""
        # docker: イメージが無い偽物。
        docker = FakeDocker(image_code=1)
        with _open(docker, ["tests/members"]) as setup:
            pass
        self.assertIn("docker pull postgres:15-alpine", setup.skip_reason)
        self.assertEqual(docker.commands("run"), [])
        self.assertEqual(docker.commands("rm"), [])

    def test_no_dbの指定ならdockerを一切呼ばずに省略する(self):
        """enabled=False（--no-db）なら、docker を呼ばずに省略の理由だけを残す。"""
        docker = FakeDocker()
        with _open(docker, None, enabled=False) as setup:
            pass
        self.assertIn("--no-db", setup.skip_reason)
        self.assertEqual(docker.calls, [])

    def test_対象にDBテストが無ければdockerを呼ばず省略の理由も残さない(self):
        """DB テストを含まない絞った実行では、何もしない（ログにも何も足さない）。"""
        docker = FakeDocker()
        with _open(docker, ["tests/admin"]) as setup:
            pass
        self.assertEqual(docker.calls, [])
        self.assertIsNone(setup.skip_reason)

    def test_同じ名前のコンテナが既にあればそれには触らずほかのコンテナだけ使う(self):
        """ポイント系の名前が使用中なら、ポイント系を省略し、発送日のコンテナだけ起動して消す。"""
        # docker: ポイント系の名前が使用中の偽物。
        docker = FakeDocker(conflict_names={"claude-points-test-041"})
        with _open(docker, None) as setup:
            self.assertEqual(setup.env, {"FULFILLMENT_TEST_CONTAINER": "codex-fulfillment-test-040"})
        # 1. 省略の理由に、既にある名前と「触らない」旨が入る。
        self.assertIn("claude-points-test-041 が既にある", setup.skip_reason)
        self.assertIn("tests/members/test_venue_use_postgres.py", setup.skip_reason)
        self.assertNotIn("tests/orders/test_fulfillment_postgres.py", setup.skip_reason)
        # 2. 消すのは自分が起動した ID だけ。既にある同名のコンテナ（名前）を rm に渡さない。
        removed = [c[-1] for c in docker.commands("rm")]
        self.assertEqual(removed, ["id-codex-fulfillment-test-040"])
        self.assertNotIn("claude-points-test-041", removed)

    def test_本体で例外が起きてもコンテナを消してから例外を伝える(self):
        """pytest の代わりの本体が例外を投げても、finally でコンテナを消し、例外は呼び出し元へ届く。"""
        docker = FakeDocker()
        with self.assertRaises(RuntimeError):
            with _open(docker, ["tests/orders/test_fulfillment_postgres.py"]):
                raise RuntimeError("pytest の起動に失敗")
        self.assertEqual(docker.commands("rm"), [["rm", "-f", "-v", "id-codex-fulfillment-test-040"]])

    def test_中断を受けてもコンテナを消してから中断を伝える(self):
        """本体の最中に KeyboardInterrupt を受けても、コンテナを消してから投げ直す。"""
        docker = FakeDocker()
        with self.assertRaises(KeyboardInterrupt):
            with _open(docker, None):
                raise KeyboardInterrupt
        self.assertEqual(
            sorted(c[-1] for c in docker.commands("rm")),
            ["id-claude-points-test-041", "id-codex-fulfillment-test-040"],
        )

    def test_準備が時間内に終わらなければ省略しコンテナは消す(self):
        """準備確認が一度も成功しなければ、時間切れで省略し、起動したコンテナは消す。"""
        # clock: 呼ばれるたびに 10 秒進む時計（上限 90 秒をすぐに超える）。
        ticks = iter(range(0, 10_000, 10))
        docker = FakeDocker(ready_after=None)
        with _open(docker, ["tests/orders/test_fulfillment_postgres.py"], monotonic=lambda: next(ticks)) as setup:
            self.assertEqual(setup.env, {})
        self.assertIn("準備できませんでした", setup.skip_reason)
        self.assertEqual(len(docker.commands("rm")), 1)

    def test_準備待ちの最中に中断の合図が立てば待ちをやめてコンテナを消す(self):
        """cancelled が True になったら準備確認をやめ、起動済みのコンテナを消す。"""
        docker = FakeDocker(ready_after=None)
        with _open(docker, ["tests/orders/test_fulfillment_postgres.py"], cancelled=lambda: len(docker.commands("exec")) >= 2) as setup:
            pass
        self.assertIn("中断の合図", setup.skip_reason)
        self.assertEqual(len(docker.commands("exec")), 2)
        self.assertEqual(len(docker.commands("rm")), 1)

    def test_ordersフォルダを指定すると発送日と引換番号の2つのコンテナが要る(self):
        """tests/orders には発送日（040）と引換番号（045）の DB テストがあるので、2 つのコンテナを用意して、どちらも消す。"""
        docker = FakeDocker()
        with _open(docker, ["tests/orders"]) as setup:
            self.assertIn("FULFILLMENT_TEST_CONTAINER", setup.env)
            self.assertIn("POINTS_V2_TEST_CONTAINER", setup.env)
        self.assertEqual(
            sorted(c[-1] for c in docker.commands("rm")),
            ["id-claude-points-test-041", "id-codex-fulfillment-test-040"],
        )

    def test_IDを受け取れなかったコンテナもラベルで見つけて消す(self):
        """docker run の途中で止まって ID が分からないものも、この実行のラベルで探して消す。"""
        docker = FakeDocker(labeled=["id-lost"])
        failed = runner_db.cleanup("tok", ["id-known"], docker, lambda message: None)
        self.assertEqual(failed, [])
        self.assertEqual([c[-1] for c in docker.commands("rm")], ["id-known", "id-lost"])

    def test_削除に失敗したら手で消すコマンドを警告する(self):
        """rm が失敗し続けたら、失敗した ID を返し、手で消すコマンドを表示する。"""
        docker = FakeDocker(rm_code=1)
        messages: list[str] = []
        failed = runner_db.cleanup("tok", ["id-stuck"], docker, messages.append)
        self.assertEqual(failed, ["id-stuck"])
        self.assertTrue(any("docker rm -f -v id-stuck" in m for m in messages))


class TestRunPytestWithDb(unittest.TestCase):
    """run_pytest が、コンテナの準備 → pytest → 後始末の順に動き、環境変数と省略理由を渡すことを確かめる。"""

    def _fake_containers(self, events, env=None, skip_reason=None):
        """db_test_containers の偽物を作る（入る・出るの時点を events に記録する）。

        Args:
            events: 起きた順の記録。
            env: 渡す環境変数。
            skip_reason: 省略の理由。

        Returns:
            db_test_containers と同じ呼び出し方のできる関数。
        """
        # 1. contextmanager で、入る・出る（finally）を記録する偽物を作る。
        @contextlib.contextmanager
        def fake(targets, backend, **kwargs):
            events.append(("enter", targets, kwargs.get("enabled")))
            try:
                yield runner_db.DbSetup(env=dict(env or {}), skip_reason=skip_reason)
            finally:
                events.append(("exit",))
        return fake

    def test_コンテナの準備のあとにpytestを流し環境変数でコンテナ名を渡す(self):
        """準備 → pytest（環境変数つき）→ 後始末の順で、pytest の env にコンテナ名が入る。"""
        events: list = []
        pytest_output = "1 passed in 0.1s"

        def fake_run(cmd, cwd, env=None):
            """pytest の代わりに、呼ばれた時点と env を記録する。"""
            events.append(("pytest", env.get("POINTS_V2_TEST_CONTAINER") if env else None))
            return 0, pytest_output, 0.1

        with patch.object(run_tests, "db_test_containers",
                          self._fake_containers(events, env={"POINTS_V2_TEST_CONTAINER": "claude-points-test-041"})), \
                patch.object(run_tests, "run", side_effect=fake_run):
            result = run_tests.run_pytest(["tests/members/test_venue_use_postgres.py"])

        self.assertEqual(
            events,
            [("enter", ["tests/members/test_venue_use_postgres.py"], True),
             ("pytest", "claude-points-test-041"), ("exit",)],
        )
        self.assertEqual(result["code"], 0)
        self.assertNotIn("skip_reason", result)

    def test_DBテストを省略したら結果の省略理由に残りログに出る(self):
        """コンテナを用意できなかったら、pytest は環境変数なしで流れ、ログに「DB テストは省略」と出る。"""
        events: list = []
        with patch.object(run_tests, "db_test_containers",
                          self._fake_containers(events, skip_reason="DB テストは省略（docker が使えない）: `x`")), \
                patch.object(run_tests, "run", return_value=(0, "3 passed, 2 skipped in 0.1s", 0.1)) as run:
            result = run_tests.run_pytest(None, use_db=False)

        # 1. 環境変数を足さない（今の環境をそのまま使う）呼び出しになる。
        self.assertIsNone(run.call_args.args[2])
        self.assertEqual(events[0][2], False, "--no-db の指定が enabled=False で渡る")
        # 2. 省略理由がログの「省略理由」の行になり、判定は失敗ではなく省略ありになる。
        self.assertEqual(result["skip_reason"], "DB テストは省略（docker が使えない）: `x`")
        entry = run_tests._make_log_entry([result], "確認", [], git_revision="`t`")
        self.assertIn("**省略理由**：バックエンド（pytest） — DB テストは省略", entry)
        self.assertIn("⚠️ 省略あり", entry)
        self.assertNotIn("❌", entry)

    def test_no_db指定でmainからrun_pytestへ伝わる(self):
        """--no-db を付けて main を動かすと、run_pytest に use_db=False が渡る。"""
        ok = {"name": "x", "code": 0, "sec": 0, "passed": 1, "failed": 0, "skipped": 0, "xfail": 0,
              "failed_names": [], "tail": []}
        with tempfile.TemporaryDirectory() as temp_dir, \
                patch.object(run_tests, "LOG", Path(temp_dir) / "log.md"), \
                patch.object(run_tests, "git_info", return_value="`t`"), \
                patch.object(run_tests.sys, "argv", ["run_tests.py", "--pytest", "tests/x.py", "--no-db", "--no-log"]), \
                patch.object(run_tests, "run_tsc", return_value=ok), \
                patch.object(run_tests, "run_build", return_value=ok), \
                patch.object(run_tests, "run_runner_tests", return_value=ok), \
                patch.object(run_tests, "run_pytest", return_value=ok) as run_pytest:
            self.assertEqual(run_tests.main(), 0)
        run_pytest.assert_called_once_with(["tests/x.py"], use_db=False)


if __name__ == "__main__":
    unittest.main()
