"""Supabase のクライアント（公開用と管理用の 2 つ）を作るモジュール。

どちらのクライアントも app.supabase_http.create_resilient_client で作る。
postgrest・storage・auth それぞれに専用の httpx.Client（HTTP/1.1・接続確立の失敗は 1 回やり直し・
読み取り（GET・HEAD）だけ接続の切断で 1 回やり直し）を持たせ、本番で起きた
「長く使い回した接続が切られた後の最初の要求が RemoteProtocolError で失敗する」問題を防ぐ。
書き込み・rpc（POST・PATCH・DELETE）は二重実行を防ぐため自動ではやり直さない。
詳しい理由は app/supabase_http.py の説明を参照。
"""
from supabase import Client

from .config import SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_URL
from .supabase_http import create_resilient_client

# 公開用（anon キー）。RLS で公開を許した行の読み取りと、ログインの確認（auth.get_user）に使う
supabase: Client = create_resilient_client(SUPABASE_URL, SUPABASE_ANON_KEY)

# 管理用（service_role キー）。RLS を通らずに読み書きできる。書き込みと、非公開の行の読み取りに使う
admin_supabase: Client = create_resilient_client(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
