from sqlalchemy import select

from app import auth, models
from app.auth import get_password_hash
from app.main import app
from tests.harness import override_app_dependency


def _login_headers(client, username: str, password: str) -> dict[str, str]:
    resp = client.post(
        "/auth/token",
        data={"username": username, "password": password},
    )
    assert resp.status_code == 200, resp.text
    token = resp.json()["access_token"]
    return {"Authorization": f"Bearer {token}"}


def test_delete_user_rejects_self_deletion_with_400(client, db_session):
    manager = db_session.scalars(
        select(models.User).filter_by(username="manager")
    ).one()
    headers = _login_headers(client, "manager", "manager123")

    resp = client.delete(f"/users/{manager.id}", headers=headers)
    assert resp.status_code == 400
    assert resp.json()["detail"] == "Cannot delete your own account"

    db_session.expire_all()
    assert db_session.scalar(select(models.User).filter_by(id=manager.id)) is not None


def test_delete_user_rejects_last_remaining_manager_with_400(client, db_session):
    manager = db_session.scalars(
        select(models.User).filter_by(username="manager")
    ).one()

    # Override current_user to a distinct synthetic manager ID so we specifically hit
    # the last-manager guard when only one persisted manager row exists in the DB.
    def _override_current_user():
        return models.User(
            id=manager.id + 9999,
            username="external-admin",
            hashed_password="x",
            is_manager=True,
        )

    with override_app_dependency(app, auth.get_current_user, _override_current_user):
        resp = client.delete(f"/users/{manager.id}")

    assert resp.status_code == 400
    assert resp.json()["detail"] == "Cannot delete the last remaining manager account"

    db_session.expire_all()
    assert db_session.scalar(select(models.User).filter_by(id=manager.id)) is not None


def test_delete_user_allows_deleting_second_manager(client, db_session):
    second_manager = models.User(
        username="manager2",
        hashed_password=get_password_hash("manager2pass"),
        is_manager=True,
    )
    db_session.add(second_manager)
    db_session.commit()
    db_session.refresh(second_manager)
    second_manager_id = second_manager.id

    headers = _login_headers(client, "manager", "manager123")
    resp = client.delete(f"/users/{second_manager_id}", headers=headers)
    assert resp.status_code == 200
    assert resp.json()["detail"] == "User deleted"

    db_session.expire_all()
    assert (
        db_session.scalar(select(models.User).filter_by(id=second_manager_id)) is None
    )


def test_delete_user_rejects_user_with_existing_orders_with_400(client, db_session):
    barista = models.User(
        username="barista_with_orders",
        hashed_password=get_password_hash("baristapass"),
        is_manager=False,
    )
    db_session.add(barista)
    db_session.commit()
    db_session.refresh(barista)

    order = models.Order(user_id=barista.id, status="pending")
    db_session.add(order)
    db_session.commit()

    headers = _login_headers(client, "manager", "manager123")
    resp = client.delete(f"/users/{barista.id}", headers=headers)

    assert resp.status_code == 400
    assert resp.json()["detail"] == "Cannot delete a user who owns existing orders"

    db_session.expire_all()
    assert db_session.scalar(select(models.User).filter_by(id=barista.id)) is not None


def test_delete_user_allows_unreferenced_staff_account(client, db_session):
    temp_staff = models.User(
        username="temp_staff",
        hashed_password=get_password_hash("temppass123"),
        is_manager=False,
    )
    db_session.add(temp_staff)
    db_session.commit()
    db_session.refresh(temp_staff)
    temp_staff_id = temp_staff.id

    headers = _login_headers(client, "manager", "manager123")
    resp = client.delete(f"/users/{temp_staff_id}", headers=headers)
    assert resp.status_code == 200
    assert resp.json()["detail"] == "User deleted"

    db_session.expire_all()
    assert db_session.scalar(select(models.User).filter_by(id=temp_staff_id)) is None
