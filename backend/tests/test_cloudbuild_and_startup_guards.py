import re
import subprocess
import sys
from pathlib import Path

import pytest
import yaml

BACKEND_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = BACKEND_DIR.parent
CLOUDBUILD_PATH = BACKEND_DIR / "cloudbuild.yaml"
DOCKERIGNORE_PATH = BACKEND_DIR / ".dockerignore"
ENV_EXAMPLE_PATH = BACKEND_DIR / ".env.example"
GITIGNORE_PATH = REPO_ROOT / ".gitignore"
AGENTS_MD_PATH = REPO_ROOT / "AGENTS.md"
DEPLOY_BACKEND_WORKFLOW_PATH = (
    REPO_ROOT / ".github" / "workflows" / "deploy-backend.yml"
)
REQUIREMENTS_PATH = BACKEND_DIR / "requirements.txt"
REQUIREMENTS_IN_PATH = BACKEND_DIR / "requirements.in"

CLOUD_SDK_DIGEST = (
    "gcr.io/google.com/cloudsdktool/cloud-sdk"
    "@sha256:40b952d2f5144e5333b8f133a18f5e55c0a7f4a76c5348f8b9345874c6dd0ba7"
)
DOCKER_BUILDER_DIGEST = (
    "gcr.io/cloud-builders/docker"
    "@sha256:2d89b48c704ddcc4a199dd1cc70c21813fb675227600f19cb77e5bbf368012bc"
)


def _has_requirement_spec(path: Path, package_name: str) -> bool:
    pattern = re.compile(
        rf"^{re.escape(package_name)}(?:$|[\s=<>!~\[;\\])",
        re.IGNORECASE,
    )
    return any(
        pattern.match(line.strip()) is not None
        for line in path.read_text().splitlines()
        if line.strip() and not line.lstrip().startswith(("#", "--"))
    )


def _parse_gcloud_dict_flag(raw_value: str) -> dict[str, str]:
    """Emulate gcloud topic escaping ArgDict parsing (default ',' vs '^DELIM^')."""
    delimiter = ","
    payload = raw_value
    if payload.startswith("^") and len(payload) >= 3:
        second_caret = payload.find("^", 1)
        if second_caret > 1:
            delimiter = payload[1:second_caret]
            payload = payload[second_caret + 1 :]
    result: dict[str, str] = {}
    for item in payload.split(delimiter):
        if "=" not in item:
            raise ValueError(f"Malformed gcloud key=value token: {item!r}")
        key, val = item.split("=", 1)
        if not key:
            raise ValueError(f"Empty key in gcloud flag token: {item!r}")
        result[key] = val
    return result


def _render_cloudbuild_arg(
    arg: str, substitutions: dict[str, str], project_id: str = "prod-coffee-123"
) -> str:
    rendered = arg.replace("$PROJECT_ID", project_id).replace(
        "${PROJECT_ID}", project_id
    )
    for key, val in substitutions.items():
        rendered = rendered.replace(f"${{{key}}}", val).replace(f"${key}", val)
    # Cloud Build unescapes '$$' -> '$' before invoking container entrypoint
    rendered = rendered.replace("$$", "$")
    return rendered


def _run_predeploy_step(overrides: dict[str, str]) -> subprocess.CompletedProcess[str]:
    if not CLOUDBUILD_PATH.exists():
        pytest.skip("cloudbuild.yaml excluded from container context")
    cfg = yaml.safe_load(CLOUDBUILD_PATH.read_text())
    subs = {**cfg["substitutions"], **overrides}
    step = cfg["steps"][0]
    assert step["entrypoint"] == "bash"
    rendered_args: list[str] = [_render_cloudbuild_arg(a, subs) for a in step["args"]]
    return subprocess.run(
        ["bash", *rendered_args],
        capture_output=True,
        text=True,
        check=False,
    )


def _run_isolated_import(
    module_name: str, env_vars: dict[str, str], cwd: Path = BACKEND_DIR
) -> subprocess.CompletedProcess[str]:
    clean_env = {
        "PATH": "/usr/bin:/bin",
        "PYTHONPATH": str(BACKEND_DIR),
        **env_vars,
    }
    code = (
        "import sys\n"
        f"try:\n    import {module_name}\n"
        "except Exception as exc:\n"
        "    assert isinstance(exc, RuntimeError), "
        "f'Expected RuntimeError, got {type(exc)}'\n"
        "    print(f'{type(exc).__name__}: {exc}', file=sys.stderr)\n"
        "    sys.exit(2)\n"
    )
    return subprocess.run(
        [sys.executable, "-c", code],
        cwd=str(cwd),
        env=clean_env,
        capture_output=True,
        text=True,
        check=False,
    )


def test_cloudbuild_yaml_hardened_structure_and_no_plaintext_secrets():
    if not CLOUDBUILD_PATH.exists():
        pytest.skip("cloudbuild.yaml excluded from container context")
    raw_text = CLOUDBUILD_PATH.read_text()
    assert "replace-me" not in raw_text
    assert "_DB_PASS" not in raw_text
    assert not re.search(
        r"coffee-repo/coffee-backend(?![:@])|coffee-repo/coffee-backend:latest\b",
        raw_text,
    )

    cfg = yaml.safe_load(raw_text)
    assert isinstance(cfg, dict)
    assert cfg.get("timeout") == "1200s"
    assert (
        cfg.get("serviceAccount")
        == "projects/$PROJECT_ID/serviceAccounts/${_BUILD_SERVICE_ACCOUNT}"
    )
    assert cfg.get("options", {}).get("logging") == "CLOUD_LOGGING_ONLY"
    assert cfg.get("options", {}).get("requestedVerifyOption") == "VERIFIED"
    assert (
        "${_REGION}-docker.pkg.dev/$PROJECT_ID/coffee-repo/coffee-backend:$BUILD_ID"
        in cfg.get("images", [])
    )
    assert "availableSecrets" not in cfg

    subs = cfg.get("substitutions", {})
    assert "_REGION" in subs
    assert "_DB_PASS" not in subs
    assert "_JWT_SECRET" not in subs
    assert "_DB_URL_SECRET" in subs
    assert "_JWT_SECRET_NAME" in subs
    assert "_BUILD_SERVICE_ACCOUNT" in subs
    assert "_RUN_SERVICE_ACCOUNT" in subs
    assert all(val != "replace-me" for val in subs.values())

    for step in cfg["steps"]:
        assert "secretEnv" not in step
        assert "availableSecrets" not in step
        assert step.get("dir") == "backend"
        assert step.get("entrypoint") == "bash"
        assert re.search(r"@sha256:[0-9a-f]{64}$", step["name"])

    step_ids = [step.get("id") for step in cfg["steps"]]
    assert step_ids == [
        "validate-substitutions",
        "build-image",
        "test-image",
        "push-image",
        "deploy-cloud-run",
    ]
    assert cfg["steps"][0]["name"] == CLOUD_SDK_DIGEST
    assert cfg["steps"][1]["name"] == DOCKER_BUILDER_DIGEST
    assert cfg["steps"][2]["name"] == DOCKER_BUILDER_DIGEST
    assert cfg["steps"][3]["name"] == DOCKER_BUILDER_DIGEST
    assert cfg["steps"][4]["name"] == CLOUD_SDK_DIGEST

    for step in cfg["steps"][1:]:
        script_body = step["args"][1]
        positional_args = step["args"][2:]
        assert "${_REGION}" not in script_body
        assert "$_REGION" not in script_body
        assert "${_REGION}" in positional_args
        assert "/workspace/Dockerfile" in script_body

    deploy_step = cfg["steps"][-1]
    assert deploy_step["entrypoint"] == "bash"
    assert "env" not in deploy_step
    args = deploy_step["args"]
    assert (
        'exec gcloud run deploy coffee-backend --image="$$IMAGE_DIGEST" "$$@"'
        in (args[1])
    )
    assert "--allow-unauthenticated" in args
    assert "--concurrency=${_RUN_CONCURRENCY}" in args
    assert "--service-account=${_RUN_SERVICE_ACCOUNT}" in args
    assert (
        "--set-env-vars=^|^"
        "INSTANCE_UNIX_SOCKET=${_CLOUD_SQL_INSTANCE}|"
        "APP_ENV=production|"
        "DB_POOL_SIZE=${_DB_POOL_SIZE}|"
        "DB_MAX_OVERFLOW=${_DB_MAX_OVERFLOW}|"
        "DB_POOL_TIMEOUT=${_DB_POOL_TIMEOUT}|"
        "DB_POOL_RECYCLE=${_DB_POOL_RECYCLE}|"
        "DB_POOL_PRE_PING=${_DB_POOL_PRE_PING}" in args
    )
    assert (
        "--set-secrets="
        "DATABASE_URL=${_DB_URL_SECRET}:latest,"
        "JWT_SECRET=${_JWT_SECRET_NAME}:latest" in args
    )


def test_gcloud_arg_parsing_handles_commas_equals_and_colons_in_secret_payloads():
    if not CLOUDBUILD_PATH.exists():
        pytest.skip("cloudbuild.yaml excluded from container context")
    cfg = yaml.safe_load(CLOUDBUILD_PATH.read_text())
    build_sa = "coffee-build@prod-coffee-123.iam.gserviceaccount.com"
    run_sa = "coffee-run@prod-coffee-123.iam.gserviceaccount.com"
    valid_subs = {
        **cfg["substitutions"],
        "_CLOUD_SQL_INSTANCE": "prod-coffee-123:us-central1:coffee-db",
        "_BUILD_SERVICE_ACCOUNT": build_sa,
        "_RUN_SERVICE_ACCOUNT": run_sa,
        "_DB_URL_SECRET": "coffee-db-url",
        "_JWT_SECRET_NAME": "coffee-jwt-secret",
    }
    deploy_args = [
        _render_cloudbuild_arg(a, valid_subs) for a in cfg["steps"][-1]["args"]
    ]

    assert "--concurrency=40" in deploy_args

    env_flag = next(a for a in deploy_args if a.startswith("--set-env-vars="))
    secrets_flag = next(a for a in deploy_args if a.startswith("--set-secrets="))

    parsed_env = _parse_gcloud_dict_flag(env_flag.split("=", 1)[1])
    assert parsed_env == {
        "INSTANCE_UNIX_SOCKET": "prod-coffee-123:us-central1:coffee-db",
        "APP_ENV": "production",
        "DB_POOL_SIZE": "20",
        "DB_MAX_OVERFLOW": "20",
        "DB_POOL_TIMEOUT": "15",
        "DB_POOL_RECYCLE": "1800",
        "DB_POOL_PRE_PING": "true",
    }

    parsed_secrets = _parse_gcloud_dict_flag(secrets_flag.split("=", 1)[1])
    assert parsed_secrets == {
        "DATABASE_URL": "coffee-db-url:latest",
        "JWT_SECRET": "coffee-jwt-secret:latest",
    }

    # Secret Manager payloads with commas, equals signs, and colons are mounted
    # at runtime rather than parsed by gcloud --set-env-vars, so both succeed.
    complex_db_secret_payload = (
        "postgresql://postgres:pass,w=rd:with:colons@localhost:5432/coffee"
        "?options=-c%20statement_timeout=5000"
    )
    complex_jwt_secret_payload = "k3y,with=commas:and:colons-0123456789abcdef!"
    assert len(complex_jwt_secret_payload) >= 32

    res = _run_isolated_import(
        "app.auth, app.database",
        {
            **parsed_env,
            "K_SERVICE": "coffee-backend",
            "DATABASE_URL": complex_db_secret_payload,
            "JWT_SECRET": complex_jwt_secret_payload,
        },
    )
    assert res.returncode == 0, res.stderr


VALID_BUILD_SA = "coffee-build@prod-coffee-123.iam.gserviceaccount.com"
VALID_RUN_SA = "coffee-run@prod-coffee-123.iam.gserviceaccount.com"
PLACEHOLDER_BUILD_SA = "coffee-build@YOUR_PROJECT_ID.iam.gserviceaccount.com"
PROD_DB_URL = "postgresql://postgres:strong-prod-db-pass-987654@localhost:5432/coffee"


@pytest.mark.parametrize(
    "overrides,expected_var",
    [
        ({}, "_CLOUD_SQL_INSTANCE"),
        (
            {
                "_CLOUD_SQL_INSTANCE": "YOUR_PROJECT_ID:us-central1:coffee-db",
                "_BUILD_SERVICE_ACCOUNT": VALID_BUILD_SA,
                "_RUN_SERVICE_ACCOUNT": VALID_RUN_SA,
            },
            "_CLOUD_SQL_INSTANCE",
        ),
        (
            {
                "_CLOUD_SQL_INSTANCE": "prod-coffee-123:us-central1:coffee-db",
                "_BUILD_SERVICE_ACCOUNT": PLACEHOLDER_BUILD_SA,
                "_RUN_SERVICE_ACCOUNT": VALID_RUN_SA,
            },
            "_BUILD_SERVICE_ACCOUNT",
        ),
        (
            {
                "_CLOUD_SQL_INSTANCE": "prod-coffee-123:us-central1:coffee-db",
                "_BUILD_SERVICE_ACCOUNT": VALID_BUILD_SA,
                "_RUN_SERVICE_ACCOUNT": "replace-me",
            },
            "_RUN_SERVICE_ACCOUNT",
        ),
        (
            {
                "_CLOUD_SQL_INSTANCE": "prod-coffee-123:us-central1:coffee-db",
                "_BUILD_SERVICE_ACCOUNT": VALID_BUILD_SA,
                "_RUN_SERVICE_ACCOUNT": "",
            },
            "_RUN_SERVICE_ACCOUNT",
        ),
    ],
)
def test_cloudbuild_predeploy_step_rejects_placeholders(overrides, expected_var):
    res = _run_predeploy_step(overrides)
    assert res.returncode != 0
    assert expected_var in res.stderr


def test_cloudbuild_predeploy_step_accepts_configured_substitutions():
    res = _run_predeploy_step(
        {
            "_REGION": "us-central1",
            "_CLOUD_SQL_INSTANCE": "prod-coffee-123:us-central1:coffee-db",
            "_BUILD_SERVICE_ACCOUNT": VALID_BUILD_SA,
            "_RUN_SERVICE_ACCOUNT": VALID_RUN_SA,
            "_DB_URL_SECRET": "coffee-db-url",
            "_JWT_SECRET_NAME": "coffee-jwt-secret",
        }
    )
    assert res.returncode == 0, res.stderr


@pytest.mark.parametrize(
    "bad_region",
    [
        "",
        "   ",
        "YOUR_REGION",
        "replace-me",
        "US-CENTRAL1",
        "us-central",
        "us_central1",
        "us-central1; id",
        "$(whoami)",
        "`id`",
        "us-central1\nid",
    ],
)
def test_cloudbuild_predeploy_step_rejects_invalid_region(bad_region):
    res = _run_predeploy_step(
        {
            "_REGION": bad_region,
            "_CLOUD_SQL_INSTANCE": "prod-coffee-123:us-central1:coffee-db",
            "_BUILD_SERVICE_ACCOUNT": VALID_BUILD_SA,
            "_RUN_SERVICE_ACCOUNT": VALID_RUN_SA,
            "_DB_URL_SECRET": "coffee-db-url",
            "_JWT_SECRET_NAME": "coffee-jwt-secret",
        }
    )
    assert res.returncode != 0
    assert "_REGION" in res.stderr


@pytest.mark.parametrize("secret_var", ["_DB_URL_SECRET", "_JWT_SECRET_NAME"])
@pytest.mark.parametrize(
    "bad_secret_name",
    [
        "",
        "replace-me",
        "YOUR_SECRET_NAME",
        "coffee-secret:latest",
        "coffee-secret,OTHER=val",
        "coffee-secret;id",
        "$(whoami)",
        "--flag-injection",
        "projects/p/secrets/s",
    ],
)
def test_cloudbuild_predeploy_step_rejects_invalid_secret_names(
    secret_var, bad_secret_name
):
    res = _run_predeploy_step(
        {
            "_REGION": "us-central1",
            "_CLOUD_SQL_INSTANCE": "prod-coffee-123:us-central1:coffee-db",
            "_BUILD_SERVICE_ACCOUNT": VALID_BUILD_SA,
            "_RUN_SERVICE_ACCOUNT": VALID_RUN_SA,
            "_DB_URL_SECRET": "coffee-db-url",
            "_JWT_SECRET_NAME": "coffee-jwt-secret",
            secret_var: bad_secret_name,
        }
    )
    assert res.returncode != 0
    assert secret_var in res.stderr


@pytest.mark.parametrize(
    ("sub_var", "bad_value"),
    [
        ("_RUN_CONCURRENCY", "0"),
        ("_RUN_CONCURRENCY", "-10"),
        ("_RUN_CONCURRENCY", "abc"),
        ("_DB_POOL_SIZE", "0"),
        ("_DB_POOL_SIZE", "-5"),
        ("_DB_POOL_SIZE", "twenty"),
        ("_DB_MAX_OVERFLOW", "-1"),
        ("_DB_MAX_OVERFLOW", "1.5"),
        ("_DB_POOL_TIMEOUT", "0"),
        ("_DB_POOL_TIMEOUT", "-1"),
        ("_DB_POOL_RECYCLE", "-1"),
        ("_DB_POOL_RECYCLE", "30m"),
        ("_DB_POOL_PRE_PING", "yes"),
        ("_DB_POOL_PRE_PING", "1"),
        ("_DB_POOL_PRE_PING", ""),
    ],
)
def test_cloudbuild_predeploy_step_rejects_invalid_pool_and_concurrency_substitutions(
    sub_var, bad_value
):
    res = _run_predeploy_step(
        {
            "_REGION": "us-central1",
            "_CLOUD_SQL_INSTANCE": "prod-coffee-123:us-central1:coffee-db",
            "_BUILD_SERVICE_ACCOUNT": VALID_BUILD_SA,
            "_RUN_SERVICE_ACCOUNT": VALID_RUN_SA,
            "_DB_URL_SECRET": "coffee-db-url",
            "_JWT_SECRET_NAME": "coffee-jwt-secret",
            sub_var: bad_value,
        }
    )
    assert res.returncode != 0
    assert sub_var in res.stderr


def test_dockerignore_excludes_packaging_inputs_and_tool_caches():
    if not DOCKERIGNORE_PATH.exists():
        pytest.skip(".dockerignore excluded from standalone container context")
    entries = {
        line.strip()
        for line in DOCKERIGNORE_PATH.read_text().splitlines()
        if line.strip() and not line.lstrip().startswith("#")
    }
    for required in (
        "Dockerfile",
        ".dockerignore",
        "cloudbuild.yaml",
        "pyproject.toml",
        "requirements.in",
        "seed.py",
        "tests/",
        ".mypy_cache/",
        ".ruff_cache/",
    ):
        assert required in entries


def test_deploy_backend_workflow_hardening_and_sha_pins():
    if not DEPLOY_BACKEND_WORKFLOW_PATH.exists():
        pytest.skip("deploy-backend.yml excluded from standalone container context")
    cfg = yaml.safe_load(DEPLOY_BACKEND_WORKFLOW_PATH.read_text())
    assert isinstance(cfg, dict)
    assert cfg.get("permissions") == {"contents": "read"}

    triggers = cfg.get("on") or cfg.get(True)
    assert isinstance(triggers, dict)
    assert "pull_request" in triggers
    assert "paths" not in (triggers["pull_request"] or {})
    assert "push" in triggers
    assert "workflow_dispatch" in triggers

    jobs = cfg.get("jobs", {})
    assert "verify" in jobs and "deploy" in jobs
    verify_job = jobs["verify"]
    deploy_job = jobs["deploy"]
    assert "permissions" not in verify_job or verify_job["permissions"] == {
        "contents": "read"
    }
    assert deploy_job.get("needs") == "verify"
    assert "refs/heads/main" in str(deploy_job.get("if", ""))
    assert deploy_job.get("permissions") == {
        "contents": "read",
        "id-token": "write",
        "attestations": "write",
    }

    artifact_names: list[str] = []
    uses_steps: list[str] = []
    for job in jobs.values():
        for step in job.get("steps", []):
            if "uses" not in step:
                continue
            uses_val = step["uses"]
            uses_steps.append(uses_val)
            assert re.search(r"@[0-9a-f]{40}$", uses_val), (
                f"Unpinned action in deploy-backend.yml: {uses_val}"
            )
            if uses_val.startswith("actions/checkout@"):
                assert step.get("with", {}).get("persist-credentials") is False
            if uses_val.startswith("actions/upload-artifact@"):
                name = step.get("with", {}).get("name", "")
                assert "${{ github.sha }}" in name
                artifact_names.append(name)

    assert len(uses_steps) > 0
    assert len(artifact_names) >= 2
    assert len(set(artifact_names)) == len(artifact_names)


def _extract_gha_default(expr: str) -> str:
    match = re.search(r"\|\|\s*'([^']*)'\s*\}\}", expr)
    assert match is not None, f"Expected default fallback in expression: {expr!r}"
    return match.group(1)


def _run_deploy_backend_validate_step(
    overrides: dict[str, str], tmp_path: Path
) -> tuple[subprocess.CompletedProcess[str], Path]:
    if not DEPLOY_BACKEND_WORKFLOW_PATH.exists():
        pytest.skip("deploy-backend.yml excluded from standalone container context")
    cfg = yaml.safe_load(DEPLOY_BACKEND_WORKFLOW_PATH.read_text())
    validate_step = next(
        step for step in cfg["jobs"]["deploy"]["steps"] if step.get("id") == "validate"
    )
    validate_env_cfg: dict[str, str] = validate_step["env"]
    github_output = tmp_path / "github_output.txt"
    github_output.touch()

    env = {
        "PATH": "/usr/bin:/bin",
        "GITHUB_OUTPUT": str(github_output),
        "GCP_PROJECT_ID": "prod-coffee-123",
        "GCP_REGION": _extract_gha_default(validate_env_cfg["GCP_REGION"]),
        "GCP_WORKLOAD_IDENTITY_PROVIDER": (
            "projects/123456789012/locations/global/"
            "workloadIdentityPools/github-pool/providers/github-provider"
        ),
        "GCP_SERVICE_ACCOUNT": VALID_BUILD_SA,
        "GCP_RUN_SERVICE_ACCOUNT": VALID_RUN_SA,
        "CLOUD_SQL_INSTANCE": "prod-coffee-123:us-central1:coffee-db",
        "DB_URL_SECRET": _extract_gha_default(validate_env_cfg["DB_URL_SECRET"]),
        "JWT_SECRET_NAME": _extract_gha_default(validate_env_cfg["JWT_SECRET_NAME"]),
        "RUN_CONCURRENCY": _extract_gha_default(validate_env_cfg["RUN_CONCURRENCY"]),
        "DB_POOL_SIZE": _extract_gha_default(validate_env_cfg["DB_POOL_SIZE"]),
        "DB_MAX_OVERFLOW": _extract_gha_default(validate_env_cfg["DB_MAX_OVERFLOW"]),
        "DB_POOL_TIMEOUT": _extract_gha_default(validate_env_cfg["DB_POOL_TIMEOUT"]),
        "DB_POOL_RECYCLE": _extract_gha_default(validate_env_cfg["DB_POOL_RECYCLE"]),
        "DB_POOL_PRE_PING": _extract_gha_default(validate_env_cfg["DB_POOL_PRE_PING"]),
        **overrides,
    }
    res = subprocess.run(
        ["bash", "-c", validate_step["run"]],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    return res, github_output


def test_deploy_backend_workflow_matches_cloudbuild_concurrency_and_pool_config():
    if not DEPLOY_BACKEND_WORKFLOW_PATH.exists():
        pytest.skip("deploy-backend.yml excluded from standalone container context")
    if not CLOUDBUILD_PATH.exists():
        pytest.skip("cloudbuild.yaml excluded from container context")

    cb_cfg = yaml.safe_load(CLOUDBUILD_PATH.read_text())
    wf_cfg = yaml.safe_load(DEPLOY_BACKEND_WORKFLOW_PATH.read_text())
    cb_subs: dict[str, str] = cb_cfg["substitutions"]

    deploy_steps = wf_cfg["jobs"]["deploy"]["steps"]
    validate_step = next(s for s in deploy_steps if s.get("id") == "validate")
    deploy_step = next(
        s
        for s in deploy_steps
        if s.get("name") == "Deploy attested digest to Cloud Run"
    )

    parity_vars = [
        ("RUN_CONCURRENCY", "_RUN_CONCURRENCY", "run_concurrency"),
        ("DB_POOL_SIZE", "_DB_POOL_SIZE", "db_pool_size"),
        ("DB_MAX_OVERFLOW", "_DB_MAX_OVERFLOW", "db_max_overflow"),
        ("DB_POOL_TIMEOUT", "_DB_POOL_TIMEOUT", "db_pool_timeout"),
        ("DB_POOL_RECYCLE", "_DB_POOL_RECYCLE", "db_pool_recycle"),
        ("DB_POOL_PRE_PING", "_DB_POOL_PRE_PING", "db_pool_pre_ping"),
    ]

    validate_env: dict[str, str] = validate_step["env"]
    deploy_env: dict[str, str] = deploy_step["env"]
    for wf_var, cb_sub, output_key in parity_vars:
        assert wf_var in validate_env
        assert _extract_gha_default(validate_env[wf_var]) == cb_subs[cb_sub]
        assert deploy_env.get(wf_var) == (
            f"${{{{ steps.validate.outputs.{output_key} }}}}"
        )

    deploy_run: str = deploy_step["run"]
    assert '--concurrency="$RUN_CONCURRENCY"' in deploy_run

    wf_env_match = re.search(r'--set-env-vars="([^"]+)"', deploy_run)
    assert wf_env_match is not None
    wf_env_template = wf_env_match.group(1)

    cb_env_flag = next(
        a for a in cb_cfg["steps"][-1]["args"] if a.startswith("--set-env-vars=")
    )
    cb_env_template = cb_env_flag.split("=", 1)[1]

    wf_parsed = _parse_gcloud_dict_flag(wf_env_template)
    cb_parsed = _parse_gcloud_dict_flag(cb_env_template)
    assert list(wf_parsed.keys()) == list(cb_parsed.keys())
    assert wf_parsed == {
        "INSTANCE_UNIX_SOCKET": "${CLOUD_SQL_INSTANCE}",
        "APP_ENV": "production",
        "DB_POOL_SIZE": "${DB_POOL_SIZE}",
        "DB_MAX_OVERFLOW": "${DB_MAX_OVERFLOW}",
        "DB_POOL_TIMEOUT": "${DB_POOL_TIMEOUT}",
        "DB_POOL_RECYCLE": "${DB_POOL_RECYCLE}",
        "DB_POOL_PRE_PING": "${DB_POOL_PRE_PING}",
    }


def test_deploy_backend_validate_step_accepts_defaults_and_exports_outputs(tmp_path):
    res, github_output = _run_deploy_backend_validate_step({}, tmp_path)
    assert res.returncode == 0, res.stderr

    outputs = dict(
        line.split("=", 1)
        for line in github_output.read_text().splitlines()
        if "=" in line
    )
    assert outputs["run_concurrency"] == "40"
    assert outputs["db_pool_size"] == "20"
    assert outputs["db_max_overflow"] == "20"
    assert outputs["db_pool_timeout"] == "15"
    assert outputs["db_pool_recycle"] == "1800"
    assert outputs["db_pool_pre_ping"] == "true"


@pytest.mark.parametrize(
    ("env_var", "bad_value"),
    [
        ("RUN_CONCURRENCY", "0"),
        ("RUN_CONCURRENCY", "-10"),
        ("RUN_CONCURRENCY", "abc"),
        ("DB_POOL_SIZE", "0"),
        ("DB_POOL_SIZE", "-5"),
        ("DB_POOL_SIZE", "twenty"),
        ("DB_MAX_OVERFLOW", "-1"),
        ("DB_MAX_OVERFLOW", "1.5"),
        ("DB_POOL_TIMEOUT", "0"),
        ("DB_POOL_TIMEOUT", "-1"),
        ("DB_POOL_RECYCLE", "-1"),
        ("DB_POOL_RECYCLE", "30m"),
        ("DB_POOL_PRE_PING", "yes"),
        ("DB_POOL_PRE_PING", "1"),
        ("DB_POOL_PRE_PING", ""),
    ],
)
def test_deploy_backend_validate_step_rejects_invalid_pool_and_concurrency_inputs(
    tmp_path, env_var, bad_value
):
    res, _ = _run_deploy_backend_validate_step({env_var: bad_value}, tmp_path)
    assert res.returncode != 0
    assert env_var in res.stderr


@pytest.mark.parametrize(
    "prod_marker", [{"K_SERVICE": "coffee-backend"}, {"APP_ENV": "production"}]
)
@pytest.mark.parametrize(
    "bad_jwt_secret",
    [
        "replace-me",
        "dev_secret_key",
        "YOUR_PROJECT_ID",
        "YOUR_DB_PASSWORD",
        "short-key-under-32-characters!!",  # 31 chars
        "local-dev-secret-not-for-production",
    ],
)
@pytest.mark.parametrize("module_name", ["app.auth", "app.database"])
def test_production_startup_rejects_placeholder_and_weak_jwt_secrets(
    prod_marker, bad_jwt_secret, module_name
):
    res = _run_isolated_import(
        module_name,
        {
            **prod_marker,
            "DATABASE_URL": PROD_DB_URL,
            "INSTANCE_UNIX_SOCKET": "prod-coffee-123:us-central1:coffee-db",
            "JWT_SECRET": bad_jwt_secret,
        },
    )
    assert res.returncode == 2, (
        f"Expected RuntimeError for {module_name} with {bad_jwt_secret!r}"
    )
    assert bad_jwt_secret not in res.stderr


@pytest.mark.parametrize(
    "prod_marker", [{"K_SERVICE": "coffee-backend"}, {"APP_ENV": "production"}]
)
@pytest.mark.parametrize(
    "db_env",
    [
        {},
        {"DATABASE_URL": ""},
        {"DATABASE_URL": "sqlite:///./dev.db"},
        {"DATABASE_URL": "postgresql://postgres:replace-me@localhost:5432/coffee"},
        {"DATABASE_URL": "postgresql://postgres:dev_secret_key@localhost:5432/coffee"},
        {
            "DATABASE_URL": (
                "postgresql://postgres:YOUR_DB_PASSWORD@localhost:5432/coffee"
            )
        },
        {"DATABASE_URL": "postgresql://postgres:pass@YOUR_PROJECT_ID:5432/coffee"},
        {
            "DATABASE_URL": PROD_DB_URL,
            "INSTANCE_UNIX_SOCKET": "YOUR_PROJECT_ID:us-central1:coffee-db",
        },
        {
            "DATABASE_URL": PROD_DB_URL,
            "INSTANCE_UNIX_SOCKET": "replace-me",
        },
    ],
)
def test_production_database_startup_rejects_missing_or_placeholder_db_config(
    prod_marker, db_env
):
    res = _run_isolated_import(
        "app.database",
        {
            **prod_marker,
            "JWT_SECRET": "strong-production-jwt-signing-key-0123456789",
            **db_env,
        },
    )
    assert res.returncode == 2, f"Expected RuntimeError for db_env={db_env!r}"


def test_local_env_example_workflow_preserved_without_production_flags(tmp_path):
    if not ENV_EXAMPLE_PATH.exists():
        pytest.skip(".env.example excluded from container context")
    local_env_file = tmp_path / ".env"
    local_env_file.write_text(ENV_EXAMPLE_PATH.read_text())

    res = _run_isolated_import("app.database, app.auth", {}, cwd=tmp_path)
    assert res.returncode == 0, res.stderr


def test_gitignore_tracks_env_example_and_docs_exist():
    assert _has_requirement_spec(REQUIREMENTS_PATH, "psycopg2-binary")
    if REQUIREMENTS_IN_PATH.exists():
        assert _has_requirement_spec(REQUIREMENTS_IN_PATH, "psycopg2-binary")
    if not (REPO_ROOT / ".git").exists():
        pytest.skip("Git metadata absent in standalone container context")
    gitignore_lines = [line.strip() for line in GITIGNORE_PATH.read_text().splitlines()]
    assert "!.env.example" in gitignore_lines

    check_ignore_example = subprocess.run(
        ["git", "check-ignore", "backend/.env.example"],
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
        check=False,
    )
    assert check_ignore_example.returncode != 0

    ls_files_example = subprocess.run(
        ["git", "ls-files", "--error-unmatch", "backend/.env.example"],
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
        check=False,
    )
    assert ls_files_example.returncode == 0

    check_ignore_real_env = subprocess.run(
        ["git", "check-ignore", "backend/.env"],
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
        check=False,
    )
    assert check_ignore_real_env.returncode == 0

    assert AGENTS_MD_PATH.is_file()
    agents_text = AGENTS_MD_PATH.read_text()
    assert "backend/.env.example" in agents_text
    assert "git check-ignore" in agents_text
    assert "cloudbuild.yaml" in agents_text
