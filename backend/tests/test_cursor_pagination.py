import base64
import json
import os
import sys
from datetime import UTC, date, datetime, time, timedelta
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

os.environ.setdefault("JWT_SECRET", "super-secret-test-key-for-cursor-tests")

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy import create_engine, event, select, text, tuple_  # noqa: E402
from sqlalchemy.dialects import sqlite  # noqa: E402
from sqlalchemy.orm import sessionmaker  # noqa: E402

from app import auth, models  # noqa: E402
from app.database import Base, enable_sqlite_foreign_keys, get_db  # noqa: E402
from app.main import app, ensure_indexes  # noqa: E402
from tests.harness import build_test_engine, reset_test_database  # noqa: E402


@pytest.fixture()
def cursor_env(tmp_path):
    db_file = tmp_path / "cursor_pagination.db"
    engine = build_test_engine(f"sqlite:///{db_file}")
    reset_test_database(engine)
    TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

    def override_get_db():
        db = TestingSessionLocal()
        try:
            yield db
        finally:
            db.close()

    previous_overrides = dict(app.dependency_overrides)
    app.dependency_overrides[get_db] = override_get_db
    client = TestClient(app)
    try:
        yield engine, TestingSessionLocal, client
    finally:
        app.dependency_overrides.clear()
        app.dependency_overrides.update(previous_overrides)
        engine.dispose()


def _auth_headers(username: str) -> dict[str, str]:
    token = auth.create_access_token({"sub": username})
    return {"Authorization": f"Bearer {token}"}


def _seed_users_and_orders(SessionLocal) -> dict[str, list[int]]:
    db = SessionLocal()
    try:
        mgr = models.User(
            username="cursor_mgr",
            hashed_password=auth.get_password_hash("pw"),
            is_manager=True,
        )
        staff = models.User(
            username="cursor_staff",
            hashed_password=auth.get_password_hash("pw"),
            is_manager=False,
        )
        other_staff = models.User(
            username="cursor_other",
            hashed_password=auth.get_password_hash("pw"),
            is_manager=False,
        )
        prod = models.Product(name="Americano", price=3.5, stock=500)
        db.add_all([mgr, staff, other_staff, prod])
        db.commit()
        for obj in (mgr, staff, other_staff, prod):
            db.refresh(obj)

        # Seed 15 orders with shared timestamps to test (created_at, id) tie-breaking
        base_dt = datetime(2026, 11, 10, 9, 0, 0, tzinfo=UTC)
        all_ids: list[int] = []
        staff_ids: list[int] = []
        pending_ids: list[int] = []
        for i in range(15):
            # Share timestamps in groups of 3
            ts = base_dt + timedelta(hours=i // 3)
            if i % 2 == 0:
                owner = staff.id
            elif i % 3 == 0:
                owner = mgr.id
            else:
                owner = other_staff.id
            status = "pending" if i % 2 == 0 else "completed"
            order = models.Order(user_id=owner, status=status, created_at=ts)
            db.add(order)
            db.flush()
            db.add(models.OrderItem(order_id=order.id, product_id=prod.id, quantity=1))
            all_ids.append(order.id)
            if owner == staff.id:
                staff_ids.append(order.id)
            if status == "pending":
                pending_ids.append(order.id)
        db.commit()
        # Sort order is (created_at DESC, id DESC); monotonic timestamps + id
        # mean reversed insertion order matches (created_at DESC, id DESC).
        return {
            "all": list(reversed(all_ids)),
            "staff": list(reversed(staff_ids)),
            "pending": list(reversed(pending_ids)),
        }
    finally:
        db.close()


def test_orders_cursor_traversal_no_duplicates_or_skips(cursor_env):
    engine, SessionLocal, client = cursor_env
    expected = _seed_users_and_orders(SessionLocal)
    mgr_headers = _auth_headers("cursor_mgr")
    staff_headers = _auth_headers("cursor_staff")

    executed_queries: list[tuple[str, object]] = []

    def _capture_sql(_conn, _cursor, statement, params, _context, _executemany):
        executed_queries.append((statement, params))

    event.listen(engine, "before_cursor_execute", _capture_sql)
    try:
        # Traverse all manager orders with limit=4 using X-Next-Cursor
        collected: list[int] = []
        cursor: str | None = None
        pages = 0
        while True:
            params: dict[str, str | int] = {"limit": 4}
            if cursor is not None:
                params["cursor"] = cursor
            resp = client.get("/orders/", params=params, headers=mgr_headers)
            assert resp.status_code == 200
            rows = resp.json()
            collected.extend(row["id"] for row in rows)
            pages += 1
            if resp.headers.get("X-Has-More") == "true":
                cursor = resp.headers.get("X-Next-Cursor")
                assert cursor is not None and len(cursor) > 0
            else:
                assert resp.headers.get("X-Has-More") == "false"
                assert "X-Next-Cursor" not in resp.headers
                break

        assert pages == 4
        assert collected == expected["all"]

        # Regression guard: cursor pagination must never apply a non-zero SQL OFFSET
        # and subsequent pages must filter by keyset tuple comparison.
        order_selects = [
            (sql.lower(), bound_params)
            for sql, bound_params in executed_queries
            if "from orders" in sql.lower() and "order by" in sql.lower()
        ]
        assert len(order_selects) == 4
        for idx, (sql, bound_params) in enumerate(order_selects):
            if "offset" in sql:
                # SQLAlchemy's SQLite dialect emits LIMIT ? OFFSET ? with 0
                assert isinstance(bound_params, tuple)
                assert bound_params[-1] == 0, (
                    f"Unexpected non-zero OFFSET: {bound_params}"
                )
            if idx > 0:
                assert "(orders.created_at, orders.id) <" in sql
    finally:
        event.remove(engine, "before_cursor_execute", _capture_sql)

    # Traverse status-filtered manager orders with limit=3
    pending_collected: list[int] = []
    cursor = None
    while True:
        params = {"limit": 3, "status": "pending"}
        if cursor is not None:
            params["cursor"] = cursor
        resp = client.get("/orders/", params=params, headers=mgr_headers)
        assert resp.status_code == 200
        pending_collected.extend(row["id"] for row in resp.json())
        if resp.headers.get("X-Has-More") == "true":
            cursor = resp.headers.get("X-Next-Cursor")
            assert cursor
        else:
            assert "X-Next-Cursor" not in resp.headers
            break
    assert pending_collected == expected["pending"]

    # Traverse non-manager (staff) orders with limit=3
    staff_collected: list[int] = []
    cursor = None
    while True:
        params = {"limit": 3}
        if cursor is not None:
            params["cursor"] = cursor
        resp = client.get("/orders/", params=params, headers=staff_headers)
        assert resp.status_code == 200
        staff_collected.extend(row["id"] for row in resp.json())
        if resp.headers.get("X-Has-More") == "true":
            cursor = resp.headers.get("X-Next-Cursor")
            assert cursor
        else:
            assert "X-Next-Cursor" not in resp.headers
            break
    assert staff_collected == expected["staff"]


def test_orders_cursor_validation_errors(cursor_env):
    _, SessionLocal, client = cursor_env
    _seed_users_and_orders(SessionLocal)
    mgr_headers = _auth_headers("cursor_mgr")

    # Get a valid cursor first
    page1 = client.get("/orders/", params={"limit": 2}, headers=mgr_headers)
    assert page1.status_code == 200
    valid_cursor = page1.headers["X-Next-Cursor"]

    # cursor + offset=0 is allowed
    ok_resp = client.get(
        "/orders/",
        params={"limit": 2, "cursor": valid_cursor, "offset": 0},
        headers=mgr_headers,
    )
    assert ok_resp.status_code == 200

    # cursor + non-zero offset returns HTTP 400
    combo_resp = client.get(
        "/orders/",
        params={"limit": 2, "cursor": valid_cursor, "offset": 2},
        headers=mgr_headers,
    )
    assert combo_resp.status_code == 400
    assert "offset" in combo_resp.json()["detail"].lower()

    # Excessive legacy offset returns HTTP 422
    huge_offset = client.get("/orders/", params={"offset": 5000}, headers=mgr_headers)
    assert huge_offset.status_code == 422

    # Malformed cursors return HTTP 400
    bad_payloads = [
        "",
        "   ",
        "not-valid-base64!!!",
        base64.urlsafe_b64encode(b"not-json").decode("ascii"),
        base64.urlsafe_b64encode(json.dumps({"id": 1}).encode()).decode("ascii"),
        base64.urlsafe_b64encode(
            json.dumps({"created_at": "bad-date", "id": 1}).encode()
        ).decode("ascii"),
        base64.urlsafe_b64encode(
            json.dumps({"created_at": "2026-11-10T09:00:00+00:00", "id": 0}).encode()
        ).decode("ascii"),
        base64.urlsafe_b64encode(
            json.dumps({"created_at": "2026-11-10T09:00:00+00:00", "id": True}).encode()
        ).decode("ascii"),
    ]
    for bad in bad_payloads:
        resp = client.get("/orders/", params={"cursor": bad}, headers=mgr_headers)
        assert resp.status_code == 400, (
            f"Expected 400 for cursor={bad!r}, got {resp.status_code}"
        )


def test_reports_before_date_cursor_traversal_and_validation(cursor_env):
    engine, SessionLocal, client = cursor_env
    db = SessionLocal()
    try:
        mgr = models.User(
            username="rep_mgr",
            hashed_password=auth.get_password_hash("pw"),
            is_manager=True,
        )
        staff = models.User(
            username="rep_staff",
            hashed_password=auth.get_password_hash("pw"),
            is_manager=False,
        )
        prod = models.Product(name="Latte", price=5.0, stock=1000)
        db.add_all([mgr, staff, prod])
        db.flush()

        # Seed orders across 12 distinct days spanning 3 ISO weeks and 2 months
        # Jan 2026 .. Feb 2026
        base = datetime(2026, 1, 19, 10, 0, 0, tzinfo=UTC)  # Monday
        for day_offset in range(18):
            dt = base + timedelta(days=day_offset)
            order = models.Order(user_id=mgr.id, status="completed", created_at=dt)
            db.add(order)
            db.flush()
            db.add(
                models.OrderItem(
                    order_id=order.id,
                    product_id=prod.id,
                    quantity=day_offset + 1,
                )
            )
        # Add a cancelled order that must remain excluded
        cancelled = models.Order(
            user_id=mgr.id,
            status="cancelled",
            created_at=datetime(2026, 2, 20, 12, 0, 0, tzinfo=UTC),
        )
        db.add(cancelled)
        db.flush()
        db.add(models.OrderItem(order_id=cancelled.id, product_id=prod.id, quantity=99))
        db.commit()
    finally:
        db.close()

    mgr_headers = _auth_headers("rep_mgr")
    staff_headers = _auth_headers("rep_staff")

    # Unauthorized requests still return 403 even with invalid before_date
    for rtype in ("daily", "weekly", "monthly"):
        unauth = client.get(
            f"/reports/{rtype}",
            params={"before_date": "not-a-date"},
            headers=staff_headers,
        )
        assert unauth.status_code == 403

    # Invalid before_date returns 400
    invalid_dates = (
        "",
        "not-a-date",
        "2026-13-01",
        "2026-02-01T00:00:00Z",
        "2026/02/01",
    )
    for bad_date in invalid_dates:
        resp = client.get(
            "/reports/daily", params={"before_date": bad_date}, headers=mgr_headers
        )
        assert resp.status_code == 400, f"Expected 400 for before_date={bad_date!r}"

    # Combining before_date with non-zero offset returns 400
    combo = client.get(
        "/reports/daily",
        params={"before_date": "2026-02-01", "offset": 5},
        headers=mgr_headers,
    )
    assert combo.status_code == 400

    # Excessive legacy offset returns 422
    huge = client.get("/reports/daily", params={"offset": 5000}, headers=mgr_headers)
    assert huge.status_code == 422

    # Traverse daily, weekly, monthly via before_date and compare with full result
    for rtype, page_size in (("daily", 5), ("weekly", 2), ("monthly", 1)):
        full = client.get(
            f"/reports/{rtype}", params={"limit": 100}, headers=mgr_headers
        )
        assert full.status_code == 200
        expected_rows = full.json()
        assert len(expected_rows) > page_size

        executed_queries: list[tuple[str, object]] = []

        def _capture(
            _conn,
            _cursor,
            statement,
            bound_params,
            _context,
            _executemany,
            sink=executed_queries,
        ):
            sink.append((statement, bound_params))

        event.listen(engine, "before_cursor_execute", _capture)
        try:
            collected = []
            cursor: str | None = None
            while True:
                params: dict[str, str | int] = {"limit": page_size}
                if cursor is not None:
                    params["before_date"] = cursor
                resp = client.get(
                    f"/reports/{rtype}", params=params, headers=mgr_headers
                )
                assert resp.status_code == 200
                collected.extend(resp.json())
                if resp.headers.get("X-Has-More") == "true":
                    cursor = resp.headers.get("X-Next-Cursor")
                    assert cursor is not None and len(cursor) == 10
                else:
                    assert resp.headers.get("X-Has-More") == "false"
                    assert "X-Next-Cursor" not in resp.headers
                    break

            assert collected == expected_rows

            report_sqls = [
                (sql.lower(), bound_params)
                for sql, bound_params in executed_queries
                if "from sales_reports" in sql.lower() and "order by" in sql.lower()
            ]
            assert len(report_sqls) >= 2
            for sql, bound_params in report_sqls:
                if "offset" in sql:
                    assert isinstance(bound_params, tuple)
                    assert bound_params[-1] == 0
            # Subsequent pages must push sales_reports.created_at < into WHERE
            for paged_sql, _ in report_sqls[1:]:
                where_idx = paged_sql.index("where")
                order_idx = paged_sql.index("order by")
                where_clause = paged_sql[where_idx:order_idx]
                assert "sales_reports.created_at <" in where_clause
        finally:
            event.remove(engine, "before_cursor_execute", _capture)


def test_cors_exposes_x_has_more_and_x_next_cursor(cursor_env):
    _, SessionLocal, client = cursor_env
    _seed_users_and_orders(SessionLocal)
    mgr_headers = {
        **_auth_headers("cursor_mgr"),
        "Origin": "http://localhost:3000",
    }
    resp = client.get("/orders/", params={"limit": 2}, headers=mgr_headers)
    assert resp.status_code == 200
    exposed = {
        h.strip().lower()
        for h in resp.headers.get("access-control-expose-headers", "").split(",")
        if h.strip()
    }
    assert "x-has-more" in exposed
    assert "x-next-cursor" in exposed


def test_sqlite_explain_query_plan_for_keyset_order_queries(tmp_path):
    db_file = tmp_path / "keyset_plan.db"
    engine = enable_sqlite_foreign_keys(
        create_engine(
            f"sqlite:///{db_file}",
            connect_args={"check_same_thread": False},
        )
    )
    try:
        with engine.begin() as conn:
            Base.metadata.create_all(bind=conn)
            ensure_indexes(bind_engine=conn)

        cursor_dt = datetime(2026, 11, 10, 12, 0, 0, tzinfo=UTC).replace(tzinfo=None)
        cursor_id = 42
        start_dt = datetime.combine(date(2026, 11, 10), time.min)
        next_day_dt = start_dt + timedelta(days=1)

        # On SQLite, id is the INTEGER PRIMARY KEY (rowid) and is implicitly
        # appended to every secondary index, so SQLite may choose either
        # ix_orders_created_at or ix_orders_created_at_id (and similarly for
        # status_created_at[_id]) for a zero-sort reverse index seek.
        queries = {
            "manager_keyset_unfiltered": (
                select(models.Order.id, models.Order.status, models.Order.created_at)
                .where(
                    tuple_(models.Order.created_at, models.Order.id)
                    < (cursor_dt, cursor_id)
                )
                .order_by(models.Order.created_at.desc(), models.Order.id.desc())
                .limit(21),
                ("ix_orders_created_at_id", "ix_orders_created_at"),
            ),
            "manager_keyset_status": (
                select(models.Order.id, models.Order.status, models.Order.created_at)
                .where(
                    models.Order.status == "pending",
                    tuple_(models.Order.created_at, models.Order.id)
                    < (cursor_dt, cursor_id),
                )
                .order_by(models.Order.created_at.desc(), models.Order.id.desc())
                .limit(21),
                ("ix_orders_status_created_at_id", "ix_orders_status_created_at"),
            ),
            "manager_keyset_status_date": (
                select(models.Order.id, models.Order.status, models.Order.created_at)
                .where(
                    models.Order.status == "pending",
                    models.Order.created_at >= start_dt,
                    models.Order.created_at < next_day_dt,
                    tuple_(models.Order.created_at, models.Order.id)
                    < (cursor_dt, cursor_id),
                )
                .order_by(models.Order.created_at.desc(), models.Order.id.desc())
                .limit(21),
                ("ix_orders_status_created_at_id", "ix_orders_status_created_at"),
            ),
            "staff_keyset_unfiltered": (
                select(models.Order.id, models.Order.status, models.Order.created_at)
                .where(
                    models.Order.user_id == 1,
                    tuple_(models.Order.created_at, models.Order.id)
                    < (cursor_dt, cursor_id),
                )
                .order_by(models.Order.created_at.desc(), models.Order.id.desc())
                .limit(21),
                ("ix_orders_user_id_created_at_id",),
            ),
            "staff_keyset_status": (
                select(models.Order.id, models.Order.status, models.Order.created_at)
                .where(
                    models.Order.user_id == 1,
                    models.Order.status == "pending",
                    tuple_(models.Order.created_at, models.Order.id)
                    < (cursor_dt, cursor_id),
                )
                .order_by(models.Order.created_at.desc(), models.Order.id.desc())
                .limit(21),
                ("ix_orders_user_id_status_created_at_id",),
            ),
        }

        with engine.connect() as conn:
            for name, (stmt, expected_indexes) in queries.items():
                compiled = stmt.compile(
                    dialect=sqlite.dialect(),
                    compile_kwargs={"literal_binds": True},
                )
                plan_rows = conn.execute(
                    text(f"EXPLAIN QUERY PLAN {compiled}")
                ).fetchall()
                details = " | ".join(str(row[-1]) for row in plan_rows)
                assert any(idx in details for idx in expected_indexes), (
                    f"{name} expected one of {expected_indexes}, got: {details}"
                )
                assert "TEMP B-TREE" not in details, (
                    f"{name} used a temporary sort tree: {details}"
                )
    finally:
        engine.dispose()
