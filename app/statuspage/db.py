"""データベースの接続とテーブル定義。"""

from datetime import datetime, timezone

from sqlalchemy import DateTime, Engine, ForeignKey, String, Text, create_engine
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship, sessionmaker
from sqlalchemy.pool import NullPool

from statuspage.config import DATABASE_URL, IS_LAMBDA


def create_db_engine(database_url: str, *, is_lambda: bool) -> Engine:
    """実行環境に合わせた SQLAlchemy エンジンを作る。

    Phase 8 の Lambda は並行起動時に RDS の接続上限を圧迫しやすいため、
    接続を保持し続けない NullPool を使う（常駐の EC2・ECS では従来どおり pool_pre_ping）。
    """
    if is_lambda and not database_url.startswith("sqlite"):
        return create_engine(database_url, poolclass=NullPool)
    # プールは接続を再利用するため、待機中に DB が再起動すると次の使用時まで気づかず、最初のリクエストが失敗する。
    # Phase 3 の RDS 再起動・フェイルオーバーに備え、pool_pre_ping で貸し出し前に軽量な確認を送り、切断済みなら再接続する。
    return create_engine(database_url, pool_pre_ping=True)


engine = create_db_engine(DATABASE_URL, is_lambda=IS_LAMBDA)
SessionLocal = sessionmaker(engine)


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


class Base(DeclarativeBase):
    pass


class Target(Base):
    """監視対象のサイト。"""

    __tablename__ = "targets"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(100))
    url: Mapped[str] = mapped_column(String(2048))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)

    checks: Mapped[list["Check"]] = relationship(
        back_populates="target", cascade="all, delete-orphan"
    )


class Check(Base):
    """1回分の監視結果。"""

    __tablename__ = "checks"

    id: Mapped[int] = mapped_column(primary_key=True)
    target_id: Mapped[int] = mapped_column(ForeignKey("targets.id", ondelete="CASCADE"), index=True)
    checked_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, index=True)
    ok: Mapped[bool]
    status_code: Mapped[int | None]
    response_ms: Mapped[int | None]
    error: Mapped[str | None] = mapped_column(Text)

    target: Mapped[Target] = relationship(back_populates="checks")


def init_db() -> None:
    """テーブルがなければ作る（既にあれば何もしない）。"""
    Base.metadata.create_all(engine)
