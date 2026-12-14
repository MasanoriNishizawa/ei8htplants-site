-- 034: 管理画面の送料表の保存を、版の照合と保存を不可分にする関数 shipping_size_rates_save にする。
-- 本番デプロイの前後どちらでも、Supabase SQL Editor で実行する（本番は要実行）。何度実行しても同じ結果になる（CREATE OR REPLACE）。
--
-- 目的:
--   これまでは「送料表を読む -> 版を照合する -> upsert する」を別々の要求で行っていたため、
--   照合と保存の間に別の保存が入ると、後から保存した側が先の保存を上書きしてしまった。
--   この関数は 1 つのトランザクションの中で、保存どうしを直列にし、版の照合と upsert を続けて行う。
--
-- 版の計算式（backend/app/routes/shipping.py の rates_version と同じ文字列になること）:
--   「サイズ:都道府県:金額」をサイズ昇順・都道府県は p_pref_order（PREFECTURES の並び）の順に改行でつなぎ、
--   UTF-8 の sha256 を 16 進にした先頭 16 文字。
--   SQL では次のとおり:
--     left(encode(sha256(convert_to(
--         string_agg(size || ':' || prefecture || ':' || fee, E'\n' ORDER BY size, array_position(p_pref_order, prefecture)),
--         'UTF8')), 'hex'), 16)
--
-- 引数:
--   p_expected_version: 画面が GET で受け取った版
--   p_empty_version:    表が空（0 行）のときの既定値の版（Python が既定表から計算して渡す）
--   p_pref_order:       都道府県名の並び（北から順 47 件）
--   p_rows:             [{"size": 60, "prefecture": "北海道", "fee": 1500}, ...] の 376 件
-- 例外:
--   P0001 version_conflict: 版が今の送料表と違う（他の画面で変更された）
--   P0002 table_incomplete: 今の送料表が 0 行でも 376 行でもない（欠けている。保存してはいけない）
BEGIN;

CREATE OR REPLACE FUNCTION shipping_size_rates_save(
    p_expected_version text, p_empty_version text, p_pref_order text[], p_rows jsonb
)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
    -- 今の送料表の行数
    v_count integer;
    -- 今の送料表の版（表が空なら p_empty_version）
    v_current text;
BEGIN
    -- 1. 同じ送料表への保存を直列にする（トランザクションの終わりで自動的に解放される）
    PERFORM pg_advisory_xact_lock(hashtext('shipping_size_rates_save'));
    -- 2. 今の送料表の行数を数える
    SELECT count(*) INTO v_count FROM shipping_size_rates;
    IF v_count = 0 THEN
        -- 3a. 空なら既定値の版と比べる
        v_current := p_empty_version;
    ELSIF v_count = 376 THEN
        -- 3b. 376 行なら同じ形式で版を計算する
        SELECT left(encode(sha256(convert_to(
                   string_agg(size || ':' || prefecture || ':' || fee, E'\n' ORDER BY size, array_position(p_pref_order, prefecture)),
                   'UTF8')), 'hex'), 16)
        INTO v_current
        FROM shipping_size_rates;
    ELSE
        -- 3c. 欠けている表には保存しない
        RAISE EXCEPTION 'table_incomplete' USING ERRCODE = 'P0002';
    END IF;
    -- 4. 版が違えば保存しない
    IF p_expected_version IS DISTINCT FROM v_current THEN
        RAISE EXCEPTION 'version_conflict' USING ERRCODE = 'P0001';
    END IF;
    -- 5. 一致したので 376 件を upsert する
    INSERT INTO shipping_size_rates (size, prefecture, fee, updated_at)
    SELECT x.size, x.prefecture, x.fee, now()
    FROM jsonb_to_recordset(p_rows) AS x(size integer, prefecture text, fee integer)
    ON CONFLICT (size, prefecture) DO UPDATE SET fee = EXCLUDED.fee, updated_at = EXCLUDED.updated_at;
END;
$$;

REVOKE EXECUTE ON FUNCTION shipping_size_rates_save(text, text, text[], jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION shipping_size_rates_save(text, text, text[], jsonb) TO service_role;
COMMIT;
NOTIFY pgrst, 'reload schema';
