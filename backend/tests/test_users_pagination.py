from sqlalchemy import event, inspect, select
from sqlalchemy.orm import load_only

from app import auth, models
from app.routers.users import DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE
from tests.conftest import test_engine

_SAMPLE_HASH = "$2b$12$oxP3LeCWEL8rNQUeA02n9OxL9G.A9rmbw9kg3QRi3lKuupkCNEVL2"


def _auth_headers(username: str) -> dict[str, str]:
    token = auth.create_access_token({"sub": username})
    return {"Authorization": f"Bearer {token}"}


def _seed_extra_users(db_session, count: int) -> list[int]:
    created_users = [
        models.User(
            username=f"z_user_{count - idx:03d}_{idx}",
            hashed_password=_SAMPLE_HASH,
            is_manager=(idx % 5 == 0),
        )
        for idx in range(count)
    ]
    db_session.add_all(created_users)
    db_session.commit()
    for u in created_users:
        db_session.refresh(u)
    return [u.id for u in created_users]


def test_list_users_default_bounds_ascending_id_order_and_aliases(client, db_session):
    _seed_extra_users(db_session, 45)
    manager_headers = _auth_headers("manager")

    all_expected_ids = list(
        db_session.scalars(select(models.User.id).order_by(models.User.id.asc())).all()
    )
    assert len(all_expected_ids) == 47

    for path in ("/users/", "/users", "/api/users/", "/api/users"):
        resp = client.get(path, headers=manager_headers, follow_redirects=False)
        assert resp.status_code == 200
        assert resp.headers.get("x-has-more") == "true"
        body = resp.json()
        assert len(body) == DEFAULT_PAGE_SIZE
        returned_ids = [item["id"] for item in body]
        assert returned_ids == sorted(returned_ids)
        assert returned_ids == all_expected_ids[:DEFAULT_PAGE_SIZE]


def test_list_users_multi_page_traversal_and_exact_boundary(client, db_session):
    # 2 baseline users (manager, staff) + 21 extra = 23 total users
    extra_ids = _seed_extra_users(db_session, 21)
    manager_headers = _auth_headers("manager")

    all_expected_ids = list(
        db_session.scalars(select(models.User.id).order_by(models.User.id.asc())).all()
    )
    assert len(all_expected_ids) == 23

    p1 = client.get(
        "/users/", params={"limit": 10, "offset": 0}, headers=manager_headers
    )
    p2 = client.get(
        "/users/", params={"limit": 10, "offset": 10}, headers=manager_headers
    )
    p3 = client.get(
        "/users/", params={"limit": 10, "offset": 20}, headers=manager_headers
    )
    p4 = client.get(
        "/users/", params={"limit": 10, "offset": 30}, headers=manager_headers
    )

    assert p1.status_code == 200 and p1.headers.get("x-has-more") == "true"
    assert p2.status_code == 200 and p2.headers.get("x-has-more") == "true"
    assert p3.status_code == 200 and p3.headers.get("x-has-more") == "false"
    assert p4.status_code == 200 and p4.headers.get("x-has-more") == "false"

    ids_1 = [u["id"] for u in p1.json()]
    ids_2 = [u["id"] for u in p2.json()]
    ids_3 = [u["id"] for u in p3.json()]

    assert len(ids_1) == 10
    assert len(ids_2) == 10
    assert len(ids_3) == 3
    assert p4.json() == []
    assert ids_1 + ids_2 + ids_3 == all_expected_ids

    # Delete 3 users to leave exactly 20 (exact multiple of limit=10)
    for uid in extra_ids[-3:]:
        del_resp = client.delete(f"/users/{uid}", headers=manager_headers)
        assert del_resp.status_code == 200

    exact_p1 = client.get(
        "/users/", params={"limit": 10, "offset": 0}, headers=manager_headers
    )
    exact_p2 = client.get(
        "/users/", params={"limit": 10, "offset": 10}, headers=manager_headers
    )
    assert exact_p1.headers.get("x-has-more") == "true"
    assert len(exact_p1.json()) == 10
    assert exact_p2.headers.get("x-has-more") == "false"
    assert len(exact_p2.json()) == 10


def test_list_users_validation_422_and_permissions(client, db_session):
    manager_headers = _auth_headers("manager")
    staff_headers = _auth_headers("staff")

    assert client.get("/users/").status_code == 401
    assert client.get("/users/", headers=staff_headers).status_code == 403

    assert (
        client.get("/users/", params={"limit": 0}, headers=manager_headers).status_code
        == 422
    )
    assert (
        client.get("/users/", params={"limit": -1}, headers=manager_headers).status_code
        == 422
    )
    assert (
        client.get(
            "/users/",
            params={"limit": MAX_PAGE_SIZE + 1},
            headers=manager_headers,
        ).status_code
        == 422
    )
    assert (
        client.get(
            "/users/", params={"offset": -1}, headers=manager_headers
        ).status_code
        == 422
    )

    at_max = client.get(
        "/users/", params={"limit": MAX_PAGE_SIZE}, headers=manager_headers
    )
    assert at_max.status_code == 200
    assert at_max.headers.get("x-has-more") == "false"


def test_list_users_excludes_hashed_password_from_sql_and_response(client, db_session):
    _seed_extra_users(db_session, 25)
    manager_headers = _auth_headers("manager")

    statements: list[str] = []

    def _record_sql(_conn, _cursor, statement, _parameters, _context, _executemany):
        statements.append(statement)

    event.listen(test_engine, "before_cursor_execute", _record_sql)
    try:
        resp = client.get(
            "/users/",
            params={"limit": DEFAULT_PAGE_SIZE, "offset": 0},
            headers=manager_headers,
        )
    finally:
        event.remove(test_engine, "before_cursor_execute", _record_sql)

    assert resp.status_code == 200
    assert resp.headers.get("x-has-more") == "true"

    # Find the paginated list_users query (distinct from auth.get_current_user lookup)
    paginated_queries = [
        sql for sql in statements if "ORDER BY users.id" in sql.replace('"', "")
    ]
    assert len(paginated_queries) == 1
    list_sql_lower = paginated_queries[0].lower()
    assert "hashed_password" not in list_sql_lower
    assert "limit" in list_sql_lower
    assert "offset" in list_sql_lower

    # Ensure no N+1 lazy loads fired for hashed_password during Pydantic serialization
    assert len(statements) == 2

    items = resp.json()
    assert len(items) == DEFAULT_PAGE_SIZE
    for item in items:
        assert set(item.keys()) == {"id", "username", "is_manager"}
        assert "hashed_password" not in item
    assert "$2b$" not in resp.text

    # Direct ORM verification that load_only leaves hashed_password unloaded
    projected_rows = list(
        db_session.scalars(
            select(models.User)
            .options(
                load_only(
                    models.User.id,
                    models.User.username,
                    models.User.is_manager,
                )
            )
            .order_by(models.User.id.asc())
            .limit(5)
        ).all()
    )
    assert len(projected_rows) == 5
    for row in projected_rows:
        assert "hashed_password" in inspect(row).unloaded
