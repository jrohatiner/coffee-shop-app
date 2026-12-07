from typing import TypedDict

import bcrypt
from passlib.context import CryptContext
from sqlalchemy import select
from sqlalchemy.orm import Session

from app import models
from app.database import Base, SessionLocal, engine


class SeedProduct(TypedDict):
    name: str
    price: float
    stock: int


def main() -> None:
    Base.metadata.create_all(bind=engine)
    db: Session = SessionLocal()
    try:
        if not db.scalars(
            select(models.User).where(models.User.username == "manager")
        ).first():
            db.add(
                models.User(
                    username="manager",
                    hashed_password=bcrypt.hashpw(
                        b"manager123", bcrypt.gensalt()
                    ).decode("utf-8"),
                    is_manager=True,
                )
            )
        if not db.scalars(
            select(models.User).where(models.User.username == "staff")
        ).first():
            db.add(
                models.User(
                    username="staff",
                    hashed_password=bcrypt.hashpw(b"staff123", bcrypt.gensalt()).decode(
                        "utf-8"
                    ),
                    is_manager=False,
                )
            )
        products: list[SeedProduct] = [
            {"name": "Espresso", "price": 3.0, "stock": 100},
            {"name": "Latte", "price": 4.5, "stock": 80},
            {"name": "Cappuccino", "price": 4.0, "stock": 70},
            {"name": "Americano", "price": 3.5, "stock": 90},
            {"name": "Mocha", "price": 4.8, "stock": 60},
        ]
        for p in products:
            if not db.scalars(
                select(models.Product).where(models.Product.name == p["name"])
            ).first():
                db.add(
                    models.Product(name=p["name"], price=p["price"], stock=p["stock"])
                )
        db.commit()
        print("Seed complete.")
    finally:
        db.close()


if __name__ == "__main__":
    main()
