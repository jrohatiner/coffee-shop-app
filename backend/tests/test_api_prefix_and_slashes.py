from unittest.mock import AsyncMock, patch

from app import auth


def _auth_headers(username: str) -> dict[str, str]:
    token = auth.create_access_token({"sub": username})
    return {"Authorization": f"Bearer {token}"}


def test_all_six_rest_routers_mounted_under_api_and_legacy_root(client, db_session):
    manager_headers = _auth_headers("manager")

    # 1. Auth (/api/auth/me and /auth/me)
    for prefix in ("/api", ""):
        me_resp = client.get(
            f"{prefix}/auth/me",
            headers=manager_headers,
            follow_redirects=False,
        )
        assert me_resp.status_code == 200
        assert me_resp.json()["username"] == "manager"

    # 2. Dashboard (/api/dashboard/summary and /dashboard/summary)
    for prefix in ("/api", ""):
        dash_resp = client.get(
            f"{prefix}/dashboard/summary",
            headers=manager_headers,
            follow_redirects=False,
        )
        assert dash_resp.status_code == 200
        body = dash_resp.json()
        assert "totalSales" in body and "recentOrders" in body

    # 3. Reports (/api/reports/daily and /reports/daily)
    for prefix in ("/api", ""):
        rep_resp = client.get(
            f"{prefix}/reports/daily",
            headers=manager_headers,
            follow_redirects=False,
        )
        assert rep_resp.status_code == 200
        assert isinstance(rep_resp.json(), list)


def test_inventory_orders_and_users_complete_without_307_redirects(client, db_session):
    manager_headers = _auth_headers("manager")

    with (
        patch("app.routers.inventory.sio.emit", new_callable=AsyncMock),
        patch("app.routers.orders.sio.emit", new_callable=AsyncMock),
    ):
        # Direct POST and GET on bare and canonical trailing-slash inventory routes
        inv_creations = [
            ("/api/inventory/", {"name": "Cortado", "price": 4.25, "stock": 30}),
            ("/api/inventory", {"name": "Espresso", "price": 3.00, "stock": 40}),
            ("/inventory/", {"name": "Flat White", "price": 4.75, "stock": 25}),
            ("/inventory", {"name": "Cold Brew", "price": 4.50, "stock": 20}),
        ]
        created_product_ids: list[int] = []
        for inv_post_path, payload in inv_creations:
            inv_post = client.post(
                inv_post_path,
                json=payload,
                headers=manager_headers,
                follow_redirects=False,
            )
            assert inv_post.status_code == 201, (inv_post_path, inv_post.status_code)
            assert "location" not in inv_post.headers
            created_product_ids.append(inv_post.json()["id"])

        cortado_id = created_product_ids[0]

        for inv_path in (
            "/api/inventory",
            "/api/inventory/",
            "/inventory",
            "/inventory/",
        ):
            inv_get = client.get(
                inv_path,
                headers=manager_headers,
                follow_redirects=False,
            )
            assert inv_get.status_code == 200, (inv_path, inv_get.status_code)
            assert "location" not in inv_get.headers
            assert len(inv_get.json()) == 4

        # Direct POST and GET on both bare and canonical trailing-slash users routes
        user_creations = [
            ("/api/users/", "barista_api_slash"),
            ("/api/users", "barista_api"),
            ("/users/", "barista_root_slash"),
            ("/users", "barista_root"),
        ]
        for user_post_path, uname in user_creations:
            user_post = client.post(
                user_post_path,
                json={
                    "username": uname,
                    "password": "password123",
                    "is_manager": False,
                },
                headers=manager_headers,
                follow_redirects=False,
            )
            assert user_post.status_code == 200, (user_post_path, user_post.status_code)
            assert "location" not in user_post.headers
            assert user_post.json()["username"] == uname

        for users_path in ("/api/users", "/api/users/", "/users", "/users/"):
            users_get = client.get(
                users_path,
                headers=manager_headers,
                follow_redirects=False,
            )
            assert users_get.status_code == 200, (users_path, users_get.status_code)
            assert "location" not in users_get.headers
            usernames = {u["username"] for u in users_get.json()}
            assert {
                "manager",
                "staff",
                "barista_api_slash",
                "barista_api",
                "barista_root_slash",
                "barista_root",
            } <= usernames

        # Direct POST, GET, and cancel on bare and trailing-slash orders routes
        created_order_ids: list[int] = []
        for order_post_path in (
            "/api/orders/",
            "/api/orders",
            "/orders/",
            "/orders",
        ):
            order_post = client.post(
                order_post_path,
                json={
                    "status": "pending",
                    "items": [{"product_id": cortado_id, "quantity": 1}],
                },
                headers=manager_headers,
                follow_redirects=False,
            )
            assert order_post.status_code == 200, (
                order_post_path,
                order_post.status_code,
            )
            assert "location" not in order_post.headers
            created_order_ids.append(order_post.json()["id"])

        order_id = created_order_ids[0]

        for orders_path in ("/api/orders", "/api/orders/", "/orders", "/orders/"):
            orders_get = client.get(
                orders_path,
                headers=manager_headers,
                follow_redirects=False,
            )
            assert orders_get.status_code == 200, (orders_path, orders_get.status_code)
            assert "location" not in orders_get.headers
            returned_ids = {o["id"] for o in orders_get.json()}
            assert set(created_order_ids) <= returned_ids

        cancel_resp = client.post(
            f"/api/orders/{order_id}/cancel",
            headers=manager_headers,
            follow_redirects=False,
        )
        assert cancel_resp.status_code == 200
        assert cancel_resp.json()["status"] == "cancelled"


def test_collection_routes_preserve_auth_and_manager_guards_without_redirects(
    client, db_session
):
    staff_headers = _auth_headers("staff")

    # Unauthenticated requests return 401 directly (never 307) on both forms
    for path in (
        "/orders",
        "/orders/",
        "/api/orders",
        "/api/orders/",
        "/inventory",
        "/inventory/",
        "/api/inventory",
        "/api/inventory/",
        "/users",
        "/users/",
        "/api/users",
        "/api/users/",
    ):
        unauth_get = client.get(path, follow_redirects=False)
        assert unauth_get.status_code == 401, (path, unauth_get.status_code)
        unauth_post = client.post(path, json={}, follow_redirects=False)
        assert unauth_post.status_code == 401, (path, unauth_post.status_code)

    # Non-manager staff cannot list/create users or create products on either form
    for users_path in ("/users", "/users/", "/api/users", "/api/users/"):
        staff_users_get = client.get(
            users_path, headers=staff_headers, follow_redirects=False
        )
        assert staff_users_get.status_code == 403
        staff_users_post = client.post(
            users_path,
            json={
                "username": "blocked_user",
                "password": "password123",
                "is_manager": False,
            },
            headers=staff_headers,
            follow_redirects=False,
        )
        assert staff_users_post.status_code == 403

    for inv_path in ("/inventory", "/inventory/", "/api/inventory", "/api/inventory/"):
        staff_inv_get = client.get(
            inv_path, headers=staff_headers, follow_redirects=False
        )
        assert staff_inv_get.status_code == 200
        staff_inv_post = client.post(
            inv_path,
            json={"name": "Blocked Drink", "price": 3.5, "stock": 5},
            headers=staff_headers,
            follow_redirects=False,
        )
        assert staff_inv_post.status_code == 403


def test_openapi_exposes_only_canonical_trailing_slash_collection_paths():
    from app.main import app

    schema = app.openapi()
    paths = schema["paths"]

    canonical_collections = (
        "/orders/",
        "/inventory/",
        "/users/",
        "/api/orders/",
        "/api/inventory/",
        "/api/users/",
    )
    bare_duplicates = (
        "/orders",
        "/inventory",
        "/users",
        "/api/orders",
        "/api/inventory",
        "/api/users",
    )

    for canonical in canonical_collections:
        assert canonical in paths, f"Expected canonical path {canonical} in OpenAPI"
        assert "get" in paths[canonical]
        assert "post" in paths[canonical]

    for bare in bare_duplicates:
        assert bare not in paths, f"Unexpected duplicate bare path {bare} in OpenAPI"


def test_cross_origin_canonical_collection_requests_avoid_redirect_preflights(
    client, db_session
):
    origin = "http://localhost:3000"
    manager_headers = {
        **_auth_headers("manager"),
        "Origin": origin,
    }

    with (
        patch("app.routers.inventory.sio.emit", new_callable=AsyncMock),
        patch("app.routers.orders.sio.emit", new_callable=AsyncMock),
    ):
        for canonical_path in ("/inventory/", "/users/", "/orders/"):
            preflight = client.options(
                canonical_path,
                headers={
                    "Origin": origin,
                    "Access-Control-Request-Method": "POST",
                    "Access-Control-Request-Headers": "authorization,content-type",
                },
                follow_redirects=False,
            )
            assert preflight.status_code == 200, (
                canonical_path,
                preflight.status_code,
            )
            assert preflight.headers.get("access-control-allow-origin") == origin
            assert "location" not in preflight.headers

        inv_res = client.post(
            "/inventory/",
            json={"name": "Macchiato", "price": 3.75, "stock": 15},
            headers=manager_headers,
            follow_redirects=False,
        )
        assert inv_res.status_code == 201
        assert inv_res.headers.get("access-control-allow-origin") == origin
        product_id = inv_res.json()["id"]

        user_res = client.post(
            "/users/",
            json={
                "username": "cors_barista",
                "password": "password123",
                "is_manager": False,
            },
            headers=manager_headers,
            follow_redirects=False,
        )
        assert user_res.status_code == 200
        assert user_res.headers.get("access-control-allow-origin") == origin

        order_res = client.post(
            "/orders/",
            json={
                "status": "pending",
                "items": [{"product_id": product_id, "quantity": 1}],
            },
            headers=manager_headers,
            follow_redirects=False,
        )
        assert order_res.status_code == 200
        assert order_res.headers.get("access-control-allow-origin") == origin


def test_socketio_remains_mounted_outside_api_prefix(client):
    ws_resp = client.get("/ws/socket.io/?EIO=4&transport=polling")
    assert ws_resp.status_code == 200
    assert '"sid"' in ws_resp.text

    api_ws_resp = client.get("/api/ws/socket.io/?EIO=4&transport=polling")
    assert api_ws_resp.status_code == 404
