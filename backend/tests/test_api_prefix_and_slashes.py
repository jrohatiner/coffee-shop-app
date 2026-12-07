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
        # Direct POST and GET without trailing slashes on /api/* and legacy /*
        api_inv_post = client.post(
            "/api/inventory",
            json={"name": "Cortado", "price": 4.25, "stock": 30},
            headers=manager_headers,
            follow_redirects=False,
        )
        assert api_inv_post.status_code == 201
        cortado_id = api_inv_post.json()["id"]

        root_inv_post = client.post(
            "/inventory",
            json={"name": "Flat White", "price": 4.75, "stock": 25},
            headers=manager_headers,
            follow_redirects=False,
        )
        assert root_inv_post.status_code == 201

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
            assert inv_get.status_code == 200
            assert len(inv_get.json()) == 2

        # Direct POST and GET on /api/users and /users without 307 redirects
        api_user_post = client.post(
            "/api/users",
            json={
                "username": "barista_api",
                "password": "password123",
                "is_manager": False,
            },
            headers=manager_headers,
            follow_redirects=False,
        )
        assert api_user_post.status_code == 200
        assert api_user_post.json()["username"] == "barista_api"

        root_user_post = client.post(
            "/users",
            json={
                "username": "barista_root",
                "password": "password123",
                "is_manager": False,
            },
            headers=manager_headers,
            follow_redirects=False,
        )
        assert root_user_post.status_code == 200
        assert root_user_post.json()["username"] == "barista_root"

        for users_path in ("/api/users", "/api/users/", "/users", "/users/"):
            users_get = client.get(
                users_path,
                headers=manager_headers,
                follow_redirects=False,
            )
            assert users_get.status_code == 200
            usernames = {u["username"] for u in users_get.json()}
            assert {"manager", "staff", "barista_api", "barista_root"} <= usernames

        # Direct POST, GET, and cancel on /api/orders without 307 redirects
        api_order_post = client.post(
            "/api/orders",
            json={
                "status": "pending",
                "items": [{"product_id": cortado_id, "quantity": 2}],
            },
            headers=manager_headers,
            follow_redirects=False,
        )
        assert api_order_post.status_code == 200
        order_id = api_order_post.json()["id"]

        for orders_path in ("/api/orders", "/api/orders/", "/orders", "/orders/"):
            orders_get = client.get(
                orders_path,
                headers=manager_headers,
                follow_redirects=False,
            )
            assert orders_get.status_code == 200
            assert any(o["id"] == order_id for o in orders_get.json())

        cancel_resp = client.post(
            f"/api/orders/{order_id}/cancel",
            headers=manager_headers,
            follow_redirects=False,
        )
        assert cancel_resp.status_code == 200
        assert cancel_resp.json()["status"] == "cancelled"


def test_socketio_remains_mounted_outside_api_prefix(client):
    ws_resp = client.get("/ws/socket.io/?EIO=4&transport=polling")
    assert ws_resp.status_code == 200
    assert '"sid"' in ws_resp.text

    api_ws_resp = client.get("/api/ws/socket.io/?EIO=4&transport=polling")
    assert api_ws_resp.status_code == 404
