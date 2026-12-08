"""設定はすべて環境変数から読む（ローカル・Docker・AWS で同じコードを使い回すため）。"""

import os
from collections.abc import Callable, Mapping
from functools import lru_cache

from sqlalchemy.engine import URL


@lru_cache(maxsize=4)
def read_secret(secret_id: str) -> str:
    """Secrets Manager から秘密の文字列を1回だけ取得してプロセス内にキャッシュする。

    Phase 8 の Lambda には ECS の secrets のような自動注入がないため、
    コールドスタート時に取得してウォームスタートでは使い回す。
    """
    import boto3

    client = boto3.client("secretsmanager")
    response = client.get_secret_value(SecretId=secret_id)
    secret = response.get("SecretString")
    if not secret:
        raise ValueError(f"シークレット {secret_id} に SecretString が含まれていません")
    return secret


def build_database_url(
    env: Mapping[str, str],
    *,
    secret_reader: Callable[[str], str] = read_secret,
) -> str:
    """接続先の優先順：DATABASE_URL → DB_HOST+DB_PASSWORD → DB_HOST+DB_SECRET_ID → SQLite。

    ECS ではパスワードだけを secrets で受け取り、Lambda では DB_SECRET_ID から起動時に取得する。
    """
    if "DATABASE_URL" in env:
        return env["DATABASE_URL"]
    if host := env.get("DB_HOST"):
        password = env.get("DB_PASSWORD")
        if not password and (secret_id := env.get("DB_SECRET_ID")):
            password = secret_reader(secret_id)
        if not password:
            raise ValueError("DB_HOST を指定した場合は DB_PASSWORD または DB_SECRET_ID が必要です")
        return URL.create(
            drivername="postgresql+psycopg",
            username=env.get("DB_USER", "statuspage"),
            password=password,
            host=host,
            port=int(env.get("DB_PORT", "5432")),
            database=env.get("DB_NAME", "statuspage"),
            query={"sslmode": env.get("DB_SSLMODE", "require")},
        ).render_as_string(hide_password=False)
    return "sqlite:///./dev.db"


# Phase 6：どのコミットが動いているかを /healthz で確かめるため。
APP_VERSION = os.environ.get("APP_VERSION", "dev")

# Phase 8：Lambda 実行環境かどうかを判定する（DB 接続プールの切り替えに使う）。
IS_LAMBDA = bool(os.environ.get("AWS_LAMBDA_FUNCTION_NAME"))

# Phase 8：CloudFront 経由の通信だけを許可するための合言葉（未設定なら検証しない）。
ORIGIN_VERIFY_TOKEN = os.environ.get("ORIGIN_VERIFY_TOKEN", "")

# Compose・EC2 の URL 指定を保ち、Phase 7 の ECS・Phase 8 の Lambda では接続先の部品を渡す。
DATABASE_URL = build_database_url(os.environ)

# 監視ジョブの間隔・タイムアウト・記録の保存期間
CHECK_INTERVAL_SECONDS = int(os.environ.get("CHECK_INTERVAL_SECONDS", "60"))
CHECK_TIMEOUT_SECONDS = float(os.environ.get("CHECK_TIMEOUT_SECONDS", "10"))
RETENTION_DAYS = int(os.environ.get("RETENTION_DAYS", "7"))
