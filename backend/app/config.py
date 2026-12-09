import os

PRODUCTION_PLACEHOLDER_MARKERS: tuple[str, ...] = (
    "replace-me",
    "replace_me",
    "replace-with",
    "dev_secret_key",
    "your_project_id",
    "your_db_password",
    "your-project-id",
    "your-db-password",
    "changeme",
    "local-dev-secret-not-for-production",
)
PRODUCTION_MIN_SECRET_LENGTH = 32


def is_production_env() -> bool:
    return os.getenv("APP_ENV", "").strip().lower() == "production" or bool(
        os.getenv("K_SERVICE", "").strip()
    )


def load_local_dotenv() -> None:
    if is_production_env():
        return
    try:
        from dotenv import load_dotenv

        load_dotenv()
    except Exception:
        pass


def has_production_placeholder(value: str) -> bool:
    lower_value = value.lower()
    return any(marker in lower_value for marker in PRODUCTION_PLACEHOLDER_MARKERS)


def validate_production_jwt_secret(
    secret: str | None,
    error_cls: type[Exception],
) -> str:
    stripped = (secret or "").strip()
    if not stripped:
        raise error_cls(
            "JWT_SECRET environment variable is missing or blank in production."
        )
    if has_production_placeholder(stripped):
        raise error_cls(
            "JWT_SECRET environment variable uses an unconfigured "
            "placeholder value in production."
        )
    if len(stripped) < PRODUCTION_MIN_SECRET_LENGTH:
        raise error_cls(
            "JWT_SECRET environment variable is insecure in production: "
            f"minimum length is {PRODUCTION_MIN_SECRET_LENGTH} characters."
        )
    return stripped


load_local_dotenv()
