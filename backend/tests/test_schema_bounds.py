from sqlalchemy import func, select

from app import auth, models


def _manager_headers() -> dict[str, str]:
    token = auth.create_access_token({"sub": "manager"})
    return {"Authorization": f"Bearer {token}"}


def test_inventory_post_rejects_invalid_schema_bounds_with_422(client, db_session):
    headers = _manager_headers()
    initial_count = db_session.execute(
        select(func.count()).select_from(models.Product)
    ).scalar_one()

    cases = [
        ({"name": "", "price": 4.5, "stock": 10}, "name"),
        ({"name": "Negative Price", "price": -0.01, "stock": 10}, "price"),
        ({"name": "Negative Stock", "price": 4.5, "stock": -1}, "stock"),
    ]

    for payload, expected_field in cases:
        resp = client.post("/inventory/", json=payload, headers=headers)
        assert resp.status_code == 422
        detail = resp.json()["detail"]
        assert isinstance(detail, list)
        assert any(expected_field in err.get("loc", []) for err in detail)

    # No invalid rows were written to the database
    assert (
        db_session.execute(
            select(func.count()).select_from(models.Product)
        ).scalar_one()
        == initial_count
    )


def test_inventory_put_rejects_invalid_schema_bounds_with_422(client, db_session):
    headers = _manager_headers()
    create_resp = client.post(
        "/inventory/",
        json={"name": "Schema Bound Espresso", "price": 3.5, "stock": 12},
        headers=headers,
    )
    assert create_resp.status_code == 201
    product_id = create_resp.json()["id"]

    cases = [
        ({"name": "", "price": 3.5, "stock": 12}, "name"),
        ({"name": "Schema Bound Espresso", "price": -1.0, "stock": 12}, "price"),
        ({"name": "Schema Bound Espresso", "price": 3.5, "stock": -5}, "stock"),
    ]

    for payload, expected_field in cases:
        resp = client.put(f"/inventory/{product_id}", json=payload, headers=headers)
        assert resp.status_code == 422
        detail = resp.json()["detail"]
        assert isinstance(detail, list)
        assert any(expected_field in err.get("loc", []) for err in detail)

    db_session.expire_all()
    product = db_session.scalar(
        select(models.Product).where(models.Product.id == product_id)
    )
    assert product is not None
    assert product.name == "Schema Bound Espresso"
    assert product.price == 3.5
    assert product.stock == 12


def test_inventory_accepts_zero_price_and_zero_stock(client):
    headers = _manager_headers()
    resp = client.post(
        "/inventory/",
        json={"name": "Free Sample", "price": 0, "stock": 0},
        headers=headers,
    )
    assert resp.status_code == 201
    data = resp.json()
    assert data["price"] == 0.0
    assert data["stock"] == 0


def test_orders_post_rejects_non_positive_quantity_with_422(client, db_session):
    headers = _manager_headers()
    create_resp = client.post(
        "/inventory/",
        json={"name": "Order Bound Latte", "price": 4.75, "stock": 10},
        headers=headers,
    )
    assert create_resp.status_code == 201
    product_id = create_resp.json()["id"]

    for bad_qty in (0, -2):
        resp = client.post(
            "/orders/",
            json={"items": [{"product_id": product_id, "quantity": bad_qty}]},
            headers=headers,
        )
        assert resp.status_code == 422
        detail = resp.json()["detail"]
        assert isinstance(detail, list)
        assert any("quantity" in err.get("loc", []) for err in detail)

    db_session.expire_all()
    product = db_session.scalar(
        select(models.Product).where(models.Product.id == product_id)
    )
    assert product is not None
    assert product.stock == 10
