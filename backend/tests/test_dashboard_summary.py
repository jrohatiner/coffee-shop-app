from datetime import UTC, datetime, timedelta

from sqlalchemy import delete, select

from app import auth, models


def _auth_headers(username: str) -> dict[str, str]:
    token = auth.create_access_token({"sub": username})
    return {"Authorization": f"Bearer {token}"}


def test_dashboard_summary_returns_rounded_order_totals_bounded_to_10(
    client, db_session
):
    db_session.execute(delete(models.SalesReport))
    db_session.commit()
    manager = db_session.scalar(select(models.User).filter_by(username="manager"))
    assert manager is not None

    latte = models.Product(name="Oat Latte", price=5.333, stock=100)
    pastry = models.Product(name="Croissant", price=3.75, stock=100)
    db_session.add_all([latte, pastry])
    db_session.flush()

    base_ts = datetime(2026, 12, 10, 12, 0, 0, tzinfo=UTC)
    created_orders: list[models.Order] = []
    # Create 12 orders, with two sharing a timestamp to verify id DESC tie-breaker
    for idx in range(12):
        ts = base_ts + timedelta(minutes=idx if idx < 11 else 10)
        order = models.Order(
            user_id=manager.id,
            status="completed" if idx % 2 == 0 else "pending",
            created_at=ts,
        )
        db_session.add(order)
        created_orders.append(order)
    db_session.flush()

    # Order 11 (newest at shared timestamp): 2 * 5.333 + 1 * 3.75 = 14.416 -> 14.42
    db_session.add_all(
        [
            models.OrderItem(
                order_id=created_orders[11].id, product_id=latte.id, quantity=2
            ),
            models.OrderItem(
                order_id=created_orders[11].id, product_id=pastry.id, quantity=1
            ),
            # Order 10 (same timestamp as 11, lower id): 1 * 3.75 = 3.75
            models.OrderItem(
                order_id=created_orders[10].id, product_id=pastry.id, quantity=1
            ),
        ]
    )
    # Order 9 has no items -> total_price should coalesce to 0.0
    for idx in range(9):
        db_session.add(
            models.OrderItem(
                order_id=created_orders[idx].id, product_id=pastry.id, quantity=1
            )
        )
    db_session.commit()

    resp = client.get("/dashboard/summary", headers=_auth_headers("manager"))
    assert resp.status_code == 200
    payload = resp.json()

    assert set(payload.keys()) == {"totalSales", "recentOrders"}
    assert isinstance(payload["totalSales"], (int, float))
    assert len(payload["recentOrders"]) == 10

    expected_ids = [o.id for o in reversed(created_orders[2:])]
    assert [o["id"] for o in payload["recentOrders"]] == expected_ids

    for entry in payload["recentOrders"]:
        assert set(entry.keys()) == {"id", "status", "created_at", "total_price"}

    assert payload["recentOrders"][0]["id"] == created_orders[11].id
    assert payload["recentOrders"][0]["total_price"] == 14.42
    assert payload["recentOrders"][1]["id"] == created_orders[10].id
    assert payload["recentOrders"][1]["total_price"] == 3.75
    assert payload["recentOrders"][2]["id"] == created_orders[9].id
    assert payload["recentOrders"][2]["total_price"] == 0.0


def test_dashboard_summary_empty_orders_and_manager_access_guard(client, db_session):
    db_session.execute(delete(models.SalesReport))
    staff = models.User(
        username="barista_dash",
        hashed_password=auth.get_password_hash("secret123"),
        is_manager=False,
    )
    db_session.add(staff)
    db_session.commit()

    # Non-manager receives 403
    staff_resp = client.get("/dashboard/summary", headers=_auth_headers("barista_dash"))
    assert staff_resp.status_code == 403

    # Manager with zero orders receives totalSales 0.0 and empty recentOrders list
    mgr_resp = client.get("/dashboard/summary", headers=_auth_headers("manager"))
    assert mgr_resp.status_code == 200
    assert mgr_resp.json() == {"totalSales": 0.0, "recentOrders": []}
