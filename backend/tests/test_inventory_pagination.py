import json

from sqlalchemy import event, select

from app import auth, models
from app.routers.inventory import DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE
from tests.conftest import test_engine


def _auth_headers(username: str) -> dict[str, str]:
    token = auth.create_access_token({"sub": username})
    return {"Authorization": f"Bearer {token}"}


def _seed_products(
    db_session,
    items: list[tuple[str, float, int]],
) -> list[int]:
    products = [
        models.Product(name=name, price=price, stock=stock)
        for name, price, stock in items
    ]
    db_session.add_all(products)
    db_session.commit()
    for p in products:
        db_session.refresh(p)
    return [p.id for p in products]


def test_get_inventory_default_bounds_deterministic_order_and_aliases(
    client, db_session
):
    # Seed 25 products in unsorted order.
    _seed_products(
        db_session,
        [
            (f"Drink {25 - idx:02d}", 3.5 + (idx % 5) * 0.25, 10 + idx)
            for idx in range(25)
        ],
    )
    staff_headers = _auth_headers("staff")

    expected = list(
        db_session.scalars(
            select(models.Product).order_by(
                models.Product.name.asc(), models.Product.id.asc()
            )
        ).all()
    )
    assert len(expected) == 25

    for path in ("/inventory/", "/inventory", "/api/inventory/", "/api/inventory"):
        resp = client.get(path, headers=staff_headers, follow_redirects=False)
        assert resp.status_code == 200
        assert resp.headers.get("x-has-more") == "true"
        body = resp.json()
        assert len(body) == DEFAULT_PAGE_SIZE
        assert [(p["name"], p["id"]) for p in body] == [
            (p.name, p.id) for p in expected[:DEFAULT_PAGE_SIZE]
        ]
        # Verify ProductOut response shape is preserved
        assert set(body[0].keys()) == {"id", "name", "price", "stock"}


def test_get_inventory_multi_page_traversal_and_exact_boundary(client, db_session):
    # Seed 23 products total
    extra_ids = _seed_products(
        db_session,
        [(f"Item {idx:03d}", 4.0, 20) for idx in range(23)],
    )
    manager_headers = _auth_headers("manager")

    expected_keys = [
        (p.name, p.id)
        for p in db_session.scalars(
            select(models.Product).order_by(
                models.Product.name.asc(), models.Product.id.asc()
            )
        ).all()
    ]
    assert len(expected_keys) == 23

    p1 = client.get(
        "/inventory/", params={"limit": 10, "offset": 0}, headers=manager_headers
    )
    p2 = client.get(
        "/inventory/", params={"limit": 10, "offset": 10}, headers=manager_headers
    )
    p3 = client.get(
        "/inventory/", params={"limit": 10, "offset": 20}, headers=manager_headers
    )
    p4 = client.get(
        "/inventory/", params={"limit": 10, "offset": 30}, headers=manager_headers
    )

    assert p1.status_code == 200 and p1.headers.get("x-has-more") == "true"
    assert p2.status_code == 200 and p2.headers.get("x-has-more") == "true"
    assert p3.status_code == 200 and p3.headers.get("x-has-more") == "false"
    assert p4.status_code == 200 and p4.headers.get("x-has-more") == "false"

    combined = [(p["name"], p["id"]) for page in (p1, p2, p3) for p in page.json()]
    assert combined == expected_keys
    assert p4.json() == []

    # Delete 3 products to leave exactly 20 (exact multiple of limit=10)
    for pid in extra_ids[-3:]:
        del_resp = client.delete(f"/inventory/{pid}", headers=manager_headers)
        assert del_resp.status_code == 200

    exact_p1 = client.get(
        "/inventory/", params={"limit": 10, "offset": 0}, headers=manager_headers
    )
    exact_p2 = client.get(
        "/inventory/", params={"limit": 10, "offset": 10}, headers=manager_headers
    )
    assert exact_p1.headers.get("x-has-more") == "true"
    assert len(exact_p1.json()) == 10
    assert exact_p2.headers.get("x-has-more") == "false"
    assert len(exact_p2.json()) == 10


def test_get_inventory_search_q_case_insensitive_pagination_and_wildcard_escaping(
    client, db_session
):
    _seed_products(
        db_session,
        [(f"Iced Latte {idx:02d}", 4.75, 15) for idx in range(30)]
        + [
            ("Matcha 100% Pure", 5.5, 12),
            ("Matcha 1000 Blend", 5.25, 12),
            ("House_Blend Roast", 6.0, 8),
            ("HouseXBlend Roast", 6.0, 8),
        ],
    )
    headers = _auth_headers("staff")

    # 30 Iced Latte matching products
    page1 = client.get(
        "/inventory/",
        params={"limit": 25, "offset": 0, "q": "  LATTE  "},
        headers=headers,
    )
    assert page1.status_code == 200
    assert page1.headers.get("x-has-more") == "true"
    body1 = page1.json()
    assert len(body1) == 25
    assert all("latte" in item["name"].lower() for item in body1)

    page2 = client.get(
        "/inventory/",
        params={"limit": 25, "offset": 25, "q": "latte"},
        headers=headers,
    )
    assert page2.status_code == 200
    assert page2.headers.get("x-has-more") == "false"
    body2 = page2.json()
    assert len(body2) == 5
    assert all("latte" in item["name"].lower() for item in body2)

    all_names = [p["name"] for p in body1 + body2]
    assert all_names == sorted(all_names)

    # Literal '%' and '_' must be escaped so they do not act as SQL LIKE wildcards
    pct_resp = client.get("/inventory/", params={"q": "100%"}, headers=headers)
    assert pct_resp.status_code == 200
    assert [p["name"] for p in pct_resp.json()] == ["Matcha 100% Pure"]

    underscore_resp = client.get(
        "/inventory/", params={"q": "House_Blend"}, headers=headers
    )
    assert underscore_resp.status_code == 200
    assert [p["name"] for p in underscore_resp.json()] == ["House_Blend Roast"]


def test_get_inventory_validation_422_and_auth(client):
    assert client.get("/inventory/").status_code == 401

    headers = _auth_headers("staff")
    assert (
        client.get("/inventory/", params={"limit": 0}, headers=headers).status_code
        == 422
    )
    assert (
        client.get("/inventory/", params={"limit": -5}, headers=headers).status_code
        == 422
    )
    assert (
        client.get(
            "/inventory/", params={"limit": MAX_PAGE_SIZE + 1}, headers=headers
        ).status_code
        == 422
    )
    assert (
        client.get("/inventory/", params={"offset": -1}, headers=headers).status_code
        == 422
    )

    at_max = client.get("/inventory/", params={"limit": MAX_PAGE_SIZE}, headers=headers)
    assert at_max.status_code == 200
    assert at_max.headers.get("x-has-more") == "false"


def test_get_inventory_1000_product_bounded_payload_and_query_limit_benchmark(
    client, db_session
):
    # Seed 1,000 products to verify bounded SQL LIMIT and constant payload size
    _seed_products(
        db_session,
        [
            (
                f"Catalog Drink {idx:04d}",
                round(3.0 + (idx % 20) * 0.25, 2),
                10 + (idx % 50),
            )
            for idx in range(1000)
        ],
    )
    headers = _auth_headers("staff")

    # Baseline full-catalog payload size for comparison
    all_products = list(
        db_session.scalars(
            select(models.Product).order_by(
                models.Product.name.asc(), models.Product.id.asc()
            )
        ).all()
    )
    full_catalog_payload_bytes = len(
        json.dumps(
            [
                {"id": p.id, "name": p.name, "price": p.price, "stock": p.stock}
                for p in all_products
            ]
        ).encode("utf-8")
    )

    statements: list[str] = []

    def _record_sql(_conn, _cursor, statement, _parameters, _context, _executemany):
        statements.append(statement)

    event.listen(test_engine, "before_cursor_execute", _record_sql)
    try:
        resp_p1 = client.get("/inventory/", headers=headers)
        resp_p2 = client.get(
            "/inventory/", params={"limit": 20, "offset": 500}, headers=headers
        )
    finally:
        event.remove(test_engine, "before_cursor_execute", _record_sql)

    assert resp_p1.status_code == 200
    assert resp_p2.status_code == 200
    assert resp_p1.headers.get("x-has-more") == "true"
    assert resp_p2.headers.get("x-has-more") == "true"
    assert len(resp_p1.json()) == DEFAULT_PAGE_SIZE
    assert len(resp_p2.json()) == DEFAULT_PAGE_SIZE

    # Page payloads stay tiny and bounded vs the 1,000-product catalog (>25x smaller)
    p1_bytes = len(resp_p1.content)
    p2_bytes = len(resp_p2.content)
    assert p1_bytes * 25 < full_catalog_payload_bytes
    assert p2_bytes * 25 < full_catalog_payload_bytes
    assert abs(p1_bytes - p2_bytes) < 512

    product_selects = [s for s in statements if "FROM products" in s]
    assert len(product_selects) == 2
    assert all(
        "LIMIT" in s.upper() and "ORDER BY" in s.upper() for s in product_selects
    )
