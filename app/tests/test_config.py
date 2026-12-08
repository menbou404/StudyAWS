import pytest
from sqlalchemy.engine import make_url
from sqlalchemy.pool import NullPool

from statuspage.config import build_database_url
from statuspage.db import create_db_engine


def test_database_url_takes_precedence() -> None:
    env = {"DATABASE_URL": "sqlite:///override.db", "DB_HOST": "db.example"}
    assert build_database_url(env) == "sqlite:///override.db"
    assert build_database_url({"DATABASE_URL": ""}) == ""


def test_database_url_from_parts_with_defaults() -> None:
    url = make_url(build_database_url({"DB_HOST": "db.example", "DB_PASSWORD": "p@ss/w:rd%"}))
    assert url.drivername == "postgresql+psycopg"
    assert url.host == "db.example"
    assert url.port == 5432
    assert url.username == "statuspage"
    assert url.password == "p@ss/w:rd%"
    assert url.database == "statuspage"
    assert url.query == {"sslmode": "require"}


def test_database_url_from_custom_parts() -> None:
    url = make_url(build_database_url({
        "DB_HOST": "db.example",
        "DB_PORT": "5433",
        "DB_NAME": "custom",
        "DB_USER": "custom_user",
        "DB_PASSWORD": "p@ss/w:rd%",
        "DB_SSLMODE": "verify-full",
    }))
    assert url.port == 5433
    assert url.database == "custom"
    assert url.username == "custom_user"
    assert url.password == "p@ss/w:rd%"
    assert url.query == {"sslmode": "verify-full"}


@pytest.mark.parametrize("env", [
    {"DB_HOST": "db.example"},
    {"DB_HOST": "db.example", "DB_PASSWORD": ""},
])
def test_database_host_requires_password(env: dict[str, str]) -> None:
    with pytest.raises(ValueError, match="DB_PASSWORD"):
        build_database_url(env)


def test_database_url_defaults_to_sqlite() -> None:
    assert build_database_url({}) == "sqlite:///./dev.db"


def test_database_url_reads_password_from_secret_id() -> None:
    seen: list[str] = []

    def fake_reader(secret_id: str) -> str:
        seen.append(secret_id)
        return "s3cr@t/value"

    url = make_url(
        build_database_url(
            {"DB_HOST": "db.example", "DB_SECRET_ID": "statuspage/db-app"},
            secret_reader=fake_reader,
        )
    )
    assert seen == ["statuspage/db-app"]
    assert url.password == "s3cr@t/value"
    assert url.host == "db.example"


def test_database_password_takes_precedence_over_secret_id() -> None:
    def unexpected_reader(_secret_id: str) -> str:
        raise AssertionError("DB_PASSWORD があるときは Secrets Manager を呼ばない")

    url = make_url(
        build_database_url(
            {
                "DB_HOST": "db.example",
                "DB_PASSWORD": "direct-password",
                "DB_SECRET_ID": "statuspage/db-app",
            },
            secret_reader=unexpected_reader,
        )
    )
    assert url.password == "direct-password"


def test_create_db_engine_uses_null_pool_on_lambda() -> None:
    pg_url = "postgresql+psycopg://statuspage:pw@db.example:5432/statuspage"
    lambda_engine = create_db_engine(pg_url, is_lambda=True)
    try:
        assert isinstance(lambda_engine.pool, NullPool)
    finally:
        lambda_engine.dispose()

    normal_engine = create_db_engine(pg_url, is_lambda=False)
    try:
        assert not isinstance(normal_engine.pool, NullPool)
    finally:
        normal_engine.dispose()
