---
name: migration
description: DB を変える作業の始め方。次の番号の backend/migrations/*.sql を用意し、設計会議（security と Codex）・実装・本番の手順書（release-ops）・設計書の更新までを決まった順で進める。社長（ユーザー）が /migration と打ったときだけ動く。
disable-model-invocation: true
---

# DB の変更（/migration）

本番の DB には社長（ユーザー）が SQL Editor で SQL を流す。Claude と担当は **SQL を本番に流さない**。
引数: `$ARGUMENTS` に、何のための変更かを書いてもらう（例: `/migration 会員のポイント残高の表を作る`）。

## 手順

1. **番号を決める（PM）**
   - `ls backend/migrations` で最後の番号を見て、次の 3 桁の番号を使う（例: 037 の次は 038）
   - ファイル名は `NNN_英小文字の短い名前.sql`

2. **設計会議（実装の前に必ず）**
   - `security` に、この変更で起こりうる脅威と同時更新の競合を洗い出してもらう（RLS・service_role だけに許す関数・個人情報の列）
   - Claude が案を出し、`codex exec -s read-only` で穴と代案を返してもらう
   - PM が方針を決め、決定と理由を担当への指示か `doc/` に残す

3. **SQL を書く（backend。決済に関わるなら model は opus）**
   既存の SQL（最新は `backend/migrations/037_pr_agent.sql`）と同じ書き方にそろえる。
   - 先頭のコメントに、番号・目的・作る表と関数・「Supabase の SQL Editor で実行する」を日本語で書く
   - **何度流しても同じ結果になる形にする**: `CREATE TABLE IF NOT EXISTS`・`ADD COLUMN IF NOT EXISTS`・`CREATE INDEX IF NOT EXISTS`・`CREATE OR REPLACE FUNCTION`・制約は「無ければ作る」・`INSERT ... ON CONFLICT DO NOTHING`
   - 引数の形を変える関数は、作る前に古い形を `DROP FUNCTION IF EXISTS` で消す
   - RLS を有効にし、DB 関数は `REVOKE` / `GRANT` で service_role だけに実行を許す
   - 同じ変更を使う backend のコードとテスト（`backend/tests/`）も合わせて直す。テストは本番に接続しない

4. **テスト**
   - `test-engineer` に、変更した API の pytest と、それを呼ぶ画面のテストを追加・実行してもらう（`scripts/run_tests.py`）

5. **本番の手順書（運用部）**
   - `release-ops` に、社長が流す手順書を作ってもらう（流す順番・流す前と後の確認のクエリ・戻し方・プッシュの前に流すか後か）
   - 手順書は `doc/05_OP/01_移行計画書.md` に追記してもらう

6. **設計書（管理部）**
   - `docs` に `doc/02_DD/05_データベース詳細.md`・`doc/01_BD/03_論理データモデル.md`（表が増えたとき）を更新してもらう
   - `python3 scripts/check_docs.py` と `docs-reviewer` で確かめる

7. **社長に渡す**
   - 手順書の場所と、「プッシュの前に流す SQL」を最後の段落ではっきり書く。流し終わったと聞くまでプッシュしない
