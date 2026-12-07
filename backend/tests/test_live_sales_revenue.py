import os
from datetime import UTC, datetime

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.dialects import postgresql, sqlite
from sqlalchemy.orm import sessionmaker

os.environ.setdefault("JWT_SECRET", "test-secret-key-12345")

from app import auth, models
from app.database import get_db
from app.main import app
from app.routers import reports as reports_router


@pytest.fixture
def revenue_env(tmp_path):
    db_file = tmp_path / "live_revenue.db"
    engine = create_engine(
        f"sqlite:///{db_file}",
        connect_args={"check_same_thread": False},
    )
    TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)
    models.Base.metadata.create_all(bind=engine)

    def override_get_db():
        db = TestingSessionLocal()
        try:
            yield db
        finally:
            db.close()

    app.dependency_overrides[get_db] = override_get_db
    client = TestClient(app)
    try:
        yield TestingSessionLocal, client
    finally:
        app.dependency_overrides.clear()
        engine.dispose()


def _manager_headers(username: str = "rev_mgr") -> dict[str, str]:
    token = auth.create_access_token({"sub": username, "is_manager": True})
    return {"Authorization": f"Bearer {token}"}


def test_dashboard_and_reports_compute_live_revenue_and_exclude_cancelled(revenue_env):
    SessionLocal, client = revenue_env
    db = SessionLocal()
    try:
        mgr = models.User(
            username="rev_mgr",
            hashed_password=auth.get_password_hash("pw"),
            is_manager=True,
        )
        espresso = models.Product(name="Espresso", price=3.00, stock=100)
        latte = models.Product(name="Latte", price=4.60, stock=100)
        pastry = models.Product(name="Croissant", price=4.70, stock=100)
        db.add_all([mgr, espresso, latte, pastry])
        db.flush()

        # Active orders totaling $27.60 across completed, in_progress, pending:
        #   Order 1 (2026-10-28 Wed, completed): 3 * $3.00 = $9.00
        #   Order 2 (2026-11-01 Sun, in_progress): 2 * $4.60 = $9.20
        #   Order 3 (2026-11-02 Mon, pending): 2 * $4.70 = $9.40
        o1 = models.Order(
            status="completed",
            created_at=datetime(2026, 10, 28, 10, 15, 0, tzinfo=UTC),
        )
        o2 = models.Order(
            status="in_progress",
            created_at=datetime(2026, 11, 1, 22, 45, 0, tzinfo=UTC),
        )
        o3 = models.Order(
            status="pending",
            created_at=datetime(2026, 11, 2, 9, 30, 0, tzinfo=UTC),
        )
        # Cancelled order worth $3.00 on its own day (2026-11-05)
        o_cancelled = models.Order(
            status="cancelled",
            created_at=datetime(2026, 11, 5, 14, 0, 0, tzinfo=UTC),
        )
        db.add_all([o1, o2, o3, o_cancelled])
        db.flush()

        db.add_all(
            [
                models.OrderItem(order_id=o1.id, product_id=espresso.id, quantity=3),
                models.OrderItem(order_id=o2.id, product_id=latte.id, quantity=2),
                models.OrderItem(order_id=o3.id, product_id=pastry.id, quantity=2),
                models.OrderItem(
                    order_id=o_cancelled.id, product_id=espresso.id, quantity=1
                ),
            ]
        )
        db.commit()
        pending_order_id = o3.id
    finally:
        db.close()

    headers = _manager_headers()

    # Acceptance criterion: $27.60 active + $3.00 cancelled -> totalSales == 27.6
    dash = client.get("/dashboard/summary", headers=headers)
    assert dash.status_code == 200
    assert dash.json()["totalSales"] == 27.6

    # Daily buckets (newest first; cancelled-only day 2026-11-05 is excluded)
    daily = client.get("/reports/daily", headers=headers)
    assert daily.status_code == 200
    assert daily.headers.get("X-Has-More") == "false"
    assert [
        (r["created_at"], r["total_sales"], r["report_type"]) for r in daily.json()
    ] == [
        ("2026-11-02T00:00:00Z", 9.4, "daily"),
        ("2026-11-01T00:00:00Z", 9.2, "daily"),
        ("2026-10-28T00:00:00Z", 9.0, "daily"),
    ]

    # Weekly buckets (ISO Monday start):
    # Oct 28 Wed + Nov 01 Sun -> week of 2026-10-26 = $18.20
    # Nov 02 Mon -> week of 2026-11-02 = $9.40
    weekly = client.get("/reports/weekly", headers=headers)
    assert weekly.status_code == 200
    assert weekly.headers.get("X-Has-More") == "false"
    assert [
        (r["created_at"], r["total_sales"], r["report_type"]) for r in weekly.json()
    ] == [
        ("2026-11-02T00:00:00Z", 9.4, "weekly"),
        ("2026-10-26T00:00:00Z", 18.2, "weekly"),
    ]

    # Monthly buckets (Nov 2026 = $9.20 + $9.40 = $18.60; Oct 2026 = $9.00)
    monthly = client.get("/reports/monthly", headers=headers)
    assert monthly.status_code == 200
    assert monthly.headers.get("X-Has-More") == "false"
    assert [
        (r["created_at"], r["total_sales"], r["report_type"]) for r in monthly.json()
    ] == [
        ("2026-11-01T00:00:00Z", 18.6, "monthly"),
        ("2026-10-01T00:00:00Z", 9.0, "monthly"),
    ]

    # Cancelling the pending $9.40 order immediately excludes it from totals
    cancel_resp = client.post(f"/orders/{pending_order_id}/cancel", headers=headers)
    assert cancel_resp.status_code == 200
    assert cancel_resp.json()["status"] == "cancelled"

    dash_after = client.get("/dashboard/summary", headers=headers)
    assert dash_after.status_code == 200
    assert dash_after.json()["totalSales"] == 18.2

    daily_after = client.get("/reports/daily", headers=headers)
    assert [(r["created_at"], r["total_sales"]) for r in daily_after.json()] == [
        ("2026-11-01T00:00:00Z", 9.2),
        ("2026-10-28T00:00:00Z", 9.0),
    ]

    weekly_after = client.get("/reports/weekly", headers=headers)
    assert [(r["created_at"], r["total_sales"]) for r in weekly_after.json()] == [
        ("2026-10-26T00:00:00Z", 18.2),
    ]

    monthly_after = client.get("/reports/monthly", headers=headers)
    assert [(r["created_at"], r["total_sales"]) for r in monthly_after.json()] == [
        ("2026-11-01T00:00:00Z", 9.2),
        ("2026-10-01T00:00:00Z", 9.0),
    ]


def test_bucket_expressions_compile_for_sqlite_and_postgresql():
    for rtype, pg_unit in [("daily", "day"), ("weekly", "week"), ("monthly", "month")]:
        pg_sql = str(
            select(reports_router._bucket_expression("postgresql", rtype)).compile(
                dialect=postgresql.dialect(),
                compile_kwargs={"literal_binds": True},
            )
        )
        assert f"date_trunc('{pg_unit}', orders.created_at)" in pg_sql

        sqlite_sql = str(
            select(reports_router._bucket_expression("sqlite", rtype)).compile(
                dialect=sqlite.dialect(),
                compile_kwargs={"literal_binds": True},
            )
        )
        assert "date(orders.created_at" in sqlite_sql
