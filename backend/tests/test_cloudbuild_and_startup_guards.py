import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
import yaml

BACKEND_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = BACKEND_DIR.parent
CLOUDBUILD_PATH = BACKEND_DIR / "cloudbuild.yaml"
FRONTEND_CLOUDBUILD_PATH = REPO_ROOT / "frontend" / "cloudbuild.yaml"
DOCKERIGNORE_PATH = BACKEND_DIR / ".dockerignore"
ENV_EXAMPLE_PATH = BACKEND_DIR / ".env.example"
GITIGNORE_PATH = REPO_ROOT / ".gitignore"
AGENTS_MD_PATH = REPO_ROOT / "AGENTS.md"
PRE_COMMIT_CONFIG_PATH = REPO_ROOT / ".pre-commit-config.yaml"
CI_WORKFLOW_PATH = REPO_ROOT / ".github" / "workflows" / "ci.yml"
DEPLOY_BACKEND_WORKFLOW_PATH = (
    REPO_ROOT / ".github" / "workflows" / "deploy-backend.yml"
)
DEPLOY_FRONTEND_WORKFLOW_PATH = (
    REPO_ROOT / ".github" / "workflows" / "deploy-frontend.yml"
)
FRONTEND_CLOUDBUILD_PATH = REPO_ROOT / "frontend" / "cloudbuild.yaml"
FRONTEND_PACKAGE_JSON_PATH = REPO_ROOT / "frontend" / "package.json"
VERIFY_RELEASE_CONFIGS_PATH = REPO_ROOT / "scripts" / "verify_release_configs.py"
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


def _extract_user_substitutions(node: object) -> set[str]:
    refs: set[str] = set()
    if isinstance(node, str):
        unescaped = re.sub(r"\$\$", "", node)
        for braced, bare in re.findall(
            r"\$(?:\{(_[A-Z0-9_]+)\}|(_[A-Z0-9_]+))", unescaped
        ):
            refs.add(braced or bare)
    elif isinstance(node, dict):
        for value in node.values():
            refs.update(_extract_user_substitutions(value))
    elif isinstance(node, list):
        for item in node:
            refs.update(_extract_user_substitutions(item))
    return refs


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


@pytest.mark.parametrize(
    "cloudbuild_path",
    [CLOUDBUILD_PATH, FRONTEND_CLOUDBUILD_PATH],
    ids=["backend", "frontend"],
)
def test_cloudbuild_substitutions_strict_match_and_reference_parity(
    cloudbuild_path: Path,
):
    if not cloudbuild_path.exists():
        pytest.skip(f"{cloudbuild_path.name} excluded from container context")

    cfg = yaml.safe_load(cloudbuild_path.read_text())
    assert isinstance(cfg, dict)

    substitution_option = (cfg.get("options") or {}).get("substitutionOption")
    assert substitution_option in (None, "MUST_MATCH"), (
        f"{cloudbuild_path}: expected strict MUST_MATCH substitutionOption, "
        f"got {substitution_option!r}"
    )

    declared = set((cfg.get("substitutions") or {}).keys())
    body_without_subs = {k: v for k, v in cfg.items() if k != "substitutions"}
    referenced = _extract_user_substitutions(body_without_subs)

    unused = declared - referenced
    undeclared = referenced - declared
    assert not unused, f"{cloudbuild_path}: unused substitutions: {sorted(unused)}"
    assert not undeclared, (
        f"{cloudbuild_path}: undeclared substitutions: {sorted(undeclared)}"
    )


def test_extract_user_substitutions_ignores_escaped_shell_variables():
    sample = {
        "steps": [
            {
                "args": [
                    "echo $$_ESCAPED_BARE $${_ESCAPED_BRACED} $$$$_EVEN_ESCAPED",
                    "echo $_BARE_REF ${_BRACED_REF} $$$_ODD_ESCAPED_REF",
                    "echo $PROJECT_ID ${BUILD_ID} $_ $$1",
                ]
            }
        ]
    }
    assert _extract_user_substitutions(sample) == {
        "_BARE_REF",
        "_BRACED_REF",
        "_ODD_ESCAPED_REF",
    }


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


PIP_INSTALL_CMD_RE = re.compile(
    r"^(?:(?:/[^\s]+/)?pip3?|python3?(?:\.\d+)?\s+-m\s+pip)\s+install\b"
)
PIP_SELF_UPGRADE_RE = re.compile(
    r"^(?:python3?(?:\.\d+)?\s+-m\s+)?pip3?\s+install\s+--upgrade\s+pip$"
)


def _extract_non_self_upgrade_pip_installs(
    workflow_cfg: dict[str, object],
) -> list[str]:
    commands: list[str] = []
    jobs = workflow_cfg.get("jobs")
    if not isinstance(jobs, dict):
        return commands
    for job in jobs.values():
        if not isinstance(job, dict):
            continue
        steps = job.get("steps", [])
        if not isinstance(steps, list):
            continue
        for step in steps:
            if not isinstance(step, dict):
                continue
            run_script = step.get("run")
            if not isinstance(run_script, str):
                continue
            for raw_line in run_script.splitlines():
                for segment in re.split(r"&&|\|\||;", raw_line):
                    cmd = segment.strip()
                    if PIP_INSTALL_CMD_RE.match(cmd) and not PIP_SELF_UPGRADE_RE.match(
                        cmd
                    ):
                        commands.append(cmd)
    return commands


def test_deploy_backend_workflow_hardening_and_sha_pins():
    if not DEPLOY_BACKEND_WORKFLOW_PATH.exists():
        pytest.skip("deploy-backend.yml excluded from standalone container context")
    raw_text = DEPLOY_BACKEND_WORKFLOW_PATH.read_text()
    assert "/tmp/schema-venv" not in raw_text
    cfg = yaml.safe_load(raw_text)
    assert isinstance(cfg, dict)
    assert cfg.get("permissions") == {"contents": "read"}

    triggers = cfg.get("on") or cfg.get(True)
    assert isinstance(triggers, dict)
    assert "pull_request" in triggers
    assert "paths" not in (triggers["pull_request"] or {})
    assert "push" in triggers
    push_paths = (triggers["push"] or {}).get("paths") or []
    assert "backend/**" in push_paths
    assert "scripts/**" in push_paths
    assert ".github/workflows/deploy-backend.yml" in push_paths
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

    setup_python_steps = [
        step
        for step in verify_job.get("steps", [])
        if str(step.get("uses", "")).startswith("actions/setup-python@")
    ]
    assert len(setup_python_steps) == 1
    assert setup_python_steps[0].get("with", {}).get("python-version") == "3.11"

    pip_commands = _extract_non_self_upgrade_pip_installs(cfg)
    assert len(pip_commands) >= 2
    assert all("--require-hashes" in cmd for cmd in pip_commands), pip_commands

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
                assert "${{ github.run_attempt }}" in name
                artifact_names.append(name)

    assert len(uses_steps) > 0
    assert len(artifact_names) >= 3
    assert len(set(artifact_names)) == len(artifact_names)

    verify_outputs = verify_job.get("outputs", {})
    assert isinstance(verify_outputs, dict)
    manifest_output = str(verify_outputs.get("manifest_artifact_name", ""))
    image_output = str(verify_outputs.get("image_artifact_name", ""))
    archive_sha_output = str(verify_outputs.get("image_archive_sha256", ""))
    assert "${{ github.sha }}" in manifest_output
    assert "${{ github.run_attempt }}" in manifest_output
    assert "${{ github.sha }}" in image_output
    assert "${{ github.run_attempt }}" in image_output
    assert "steps.export_image.outputs.archive_sha256" in archive_sha_output

    verify_steps = verify_job.get("steps", [])
    verify_upload_steps = [
        step
        for step in verify_steps
        if str(step.get("uses", "")).startswith("actions/upload-artifact@")
    ]
    verify_upload_names = {
        step.get("with", {}).get("name", "") for step in verify_upload_steps
    }
    assert manifest_output in verify_upload_names
    assert image_output in verify_upload_names

    manifest_upload_step = next(
        s
        for s in verify_upload_steps
        if s.get("with", {}).get("name") == manifest_output
    )
    assert "if" not in manifest_upload_step

    export_image_step = next(s for s in verify_steps if s.get("id") == "export_image")
    image_upload_step = next(
        s for s in verify_upload_steps if s.get("with", {}).get("name") == image_output
    )
    for gated_step in (export_image_step, image_upload_step):
        step_if = str(gated_step.get("if", ""))
        assert "github.event_name == 'push'" in step_if
        assert "github.event_name == 'workflow_dispatch'" in step_if
        assert "refs/heads/main" in step_if
    assert "docker save" in str(export_image_step.get("run", ""))
    retention_days = image_upload_step.get("with", {}).get("retention-days")
    assert isinstance(retention_days, int) and 1 <= retention_days <= 7

    cb_cfg = yaml.safe_load(CLOUDBUILD_PATH.read_text())
    cb_subs = cb_cfg["substitutions"]
    cb_deploy_args = cb_cfg["steps"][-1]["args"]
    assert "--concurrency=${_RUN_CONCURRENCY}" in cb_deploy_args

    deploy_steps = deploy_job["steps"]
    deploy_uses = [str(step.get("uses", "")) for step in deploy_steps if "uses" in step]
    for forbidden_action in (
        "docker/build-push-action@",
        "docker/setup-buildx-action@",
        "actions/checkout@",
    ):
        assert not any(u.startswith(forbidden_action) for u in deploy_uses), (
            f"deploy job must not invoke {forbidden_action}: {deploy_uses}"
        )

    deploy_all_runs = "\n".join(str(step.get("run", "")) for step in deploy_steps)
    assert not re.search(r"\bdocker\s+(?:buildx\s+)?build\b", deploy_all_runs), (
        "deploy job must not invoke docker build"
    )

    download_steps = [
        step
        for step in deploy_steps
        if str(step.get("uses", "")).startswith("actions/download-artifact@")
    ]
    download_names = {step.get("with", {}).get("name", "") for step in download_steps}
    assert download_names == {
        "${{ needs.verify.outputs.manifest_artifact_name }}",
        "${{ needs.verify.outputs.image_artifact_name }}",
    }

    assert "backend-container-manifest.sha256" in deploy_all_runs
    assert "docker load" in deploy_all_runs
    assert "docker tag" in deploy_all_runs
    assert "docker push" in deploy_all_runs
    assert "RepoDigests" in deploy_all_runs
    assert any(
        step.get("env", {}).get("EXPECTED_ARCHIVE_SHA256")
        == "${{ needs.verify.outputs.image_archive_sha256 }}"
        for step in deploy_steps
    )
    attest_step = next(
        s
        for s in deploy_steps
        if str(s.get("uses", "")).startswith("actions/attest-build-provenance@")
    )
    assert (
        attest_step.get("with", {}).get("subject-digest")
        == "${{ steps.image_ref.outputs.digest }}"
    )
    validate_step = next(s for s in deploy_steps if s.get("id") == "validate")
    deploy_step = next(
        s
        for s in deploy_steps
        if s.get("name") == "Deploy attested digest to Cloud Run"
    )
    pool_var_map = {
        "RUN_CONCURRENCY": ("_RUN_CONCURRENCY", "run_concurrency"),
        "DB_POOL_SIZE": ("_DB_POOL_SIZE", "db_pool_size"),
        "DB_MAX_OVERFLOW": ("_DB_MAX_OVERFLOW", "db_max_overflow"),
        "DB_POOL_TIMEOUT": ("_DB_POOL_TIMEOUT", "db_pool_timeout"),
        "DB_POOL_RECYCLE": ("_DB_POOL_RECYCLE", "db_pool_recycle"),
        "DB_POOL_PRE_PING": ("_DB_POOL_PRE_PING", "db_pool_pre_ping"),
    }
    for env_name, (sub_name, output_name) in pool_var_map.items():
        expected_default = cb_subs[sub_name]
        expected_expr = (
            f"${{{{ vars.{env_name} || secrets.{env_name} || '{expected_default}' }}}}"
        )
        assert validate_step["env"][env_name] == expected_expr
        assert f"{output_name}=%s" in validate_step["run"]
        assert (
            deploy_step["env"][env_name]
            == f"${{{{ steps.validate.outputs.{output_name} }}}}"
        )

    deploy_run = deploy_step["run"]
    assert '--concurrency="$RUN_CONCURRENCY"' in deploy_run
    env_flag_match = re.search(r'--set-env-vars="([^"]+)"', deploy_run)
    assert env_flag_match is not None
    parsed_wf_env = _parse_gcloud_dict_flag(env_flag_match.group(1))
    cb_env_flag = next(a for a in cb_deploy_args if a.startswith("--set-env-vars="))
    parsed_cb_env = _parse_gcloud_dict_flag(cb_env_flag.split("=", 1)[1])
    assert list(parsed_wf_env.keys()) == list(parsed_cb_env.keys())
    assert parsed_wf_env == {
        "INSTANCE_UNIX_SOCKET": "${CLOUD_SQL_INSTANCE}",
        "APP_ENV": "production",
        "DB_POOL_SIZE": "${DB_POOL_SIZE}",
        "DB_MAX_OVERFLOW": "${DB_MAX_OVERFLOW}",
        "DB_POOL_TIMEOUT": "${DB_POOL_TIMEOUT}",
        "DB_POOL_RECYCLE": "${DB_POOL_RECYCLE}",
        "DB_POOL_PRE_PING": "${DB_POOL_PRE_PING}",
    }


def _run_deploy_workflow_validate_step(
    env_overrides: dict[str, str], github_output: Path
) -> subprocess.CompletedProcess[str]:
    if not DEPLOY_BACKEND_WORKFLOW_PATH.exists():
        pytest.skip("deploy-backend.yml excluded from standalone container context")
    cfg = yaml.safe_load(DEPLOY_BACKEND_WORKFLOW_PATH.read_text())
    validate_step = next(
        s for s in cfg["jobs"]["deploy"]["steps"] if s.get("id") == "validate"
    )
    base_env = {
        "PATH": "/usr/bin:/bin",
        "GITHUB_OUTPUT": str(github_output),
        "GCP_PROJECT_ID": "prod-coffee-123",
        "GCP_REGION": "us-central1",
        "GCP_WORKLOAD_IDENTITY_PROVIDER": (
            "projects/123456789/locations/global/"
            "workloadIdentityPools/github/providers/actions"
        ),
        "GCP_SERVICE_ACCOUNT": VALID_BUILD_SA,
        "GCP_RUN_SERVICE_ACCOUNT": VALID_RUN_SA,
        "CLOUD_SQL_INSTANCE": "prod-coffee-123:us-central1:coffee-db",
        "DB_URL_SECRET": "coffee-db-url",
        "JWT_SECRET_NAME": "coffee-jwt-secret",
        "RUN_CONCURRENCY": "40",
        "DB_POOL_SIZE": "20",
        "DB_MAX_OVERFLOW": "20",
        "DB_POOL_TIMEOUT": "15",
        "DB_POOL_RECYCLE": "1800",
        "DB_POOL_PRE_PING": "true",
        **env_overrides,
    }
    return subprocess.run(
        ["bash", "-c", validate_step["run"]],
        env=base_env,
        capture_output=True,
        text=True,
        check=False,
    )


def test_deploy_backend_validate_step_exports_concurrency_and_pool_outputs(tmp_path):
    github_output = tmp_path / "github_output.txt"
    res = _run_deploy_workflow_validate_step({}, github_output)
    assert res.returncode == 0, res.stderr
    outputs = dict(
        line.split("=", 1) for line in github_output.read_text().splitlines() if line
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
def test_deploy_backend_validate_step_rejects_invalid_pool_and_concurrency_vars(
    tmp_path, env_var, bad_value
):
    github_output = tmp_path / "github_output.txt"
    res = _run_deploy_workflow_validate_step({env_var: bad_value}, github_output)
    assert res.returncode != 0
    assert env_var in res.stderr


def test_ci_workflow_hash_locked_pip_installs_and_no_redundant_preflight():
    if not CI_WORKFLOW_PATH.exists():
        pytest.skip("ci.yml excluded from standalone container context")
    raw_text = CI_WORKFLOW_PATH.read_text()
    assert "/tmp/schema-venv" not in raw_text
    cfg = yaml.safe_load(raw_text)
    assert isinstance(cfg, dict)

    jobs = cfg.get("jobs", {})
    assert "preflight" not in jobs
    assert list(jobs.keys()) == [
        "backend-static-and-tests",
        "frontend-checks-and-unit-tests",
        "frontend-e2e",
        "ci-gate",
    ]

    pip_commands = _extract_non_self_upgrade_pip_installs(cfg)
    assert len(pip_commands) >= 1
    assert all("--require-hashes" in cmd for cmd in pip_commands), pip_commands

    backend_steps = jobs["backend-static-and-tests"].get("steps", [])
    install_idx = next(
        idx
        for idx, step in enumerate(backend_steps)
        if "pip install --require-hashes -r requirements.txt -r requirements-dev.txt"
        in str(step.get("run", ""))
    )
    schema_idx = next(
        idx
        for idx, step in enumerate(backend_steps)
        if "check-jsonschema" in str(step.get("run", ""))
    )
    assert schema_idx > install_idx
    schema_run = str(backend_steps[schema_idx].get("run", ""))
    assert "python -m compileall -q backend scripts" in schema_run

    static_step = next(
        step for step in backend_steps if "ruff check" in str(step.get("run", ""))
    )
    static_run = str(static_step.get("run", ""))
    assert "ruff check --config backend/pyproject.toml backend scripts" in static_run
    assert (
        "ruff format --check --config backend/pyproject.toml backend scripts"
        in static_run
    )
    assert "mypy --config-file backend/pyproject.toml backend scripts" in static_run


def _normalize_job_needs(raw_needs: object) -> list[str]:
    if raw_needs is None:
        return []
    if isinstance(raw_needs, str):
        return [raw_needs]
    assert isinstance(raw_needs, list) and all(
        isinstance(item, str) for item in raw_needs
    ), f"Unexpected needs declaration: {raw_needs!r}"
    return list(raw_needs)


def test_ci_workflow_job_graph_and_ci_gate_coverage():
    if not CI_WORKFLOW_PATH.exists():
        pytest.skip("ci.yml excluded from standalone container context")
    cfg = yaml.safe_load(CI_WORKFLOW_PATH.read_text())
    assert isinstance(cfg, dict)

    jobs = cfg.get("jobs", {})
    assert isinstance(jobs, dict) and jobs
    defined_job_ids = set(jobs.keys())

    # Every `needs` reference must resolve to a defined job ID and form a DAG.
    graph: dict[str, list[str]] = {}
    for job_id, job_cfg in jobs.items():
        assert isinstance(job_cfg, dict)
        needs_list = _normalize_job_needs(job_cfg.get("needs"))
        assert len(needs_list) == len(set(needs_list)), (
            f"Duplicate needs entries in job {job_id!r}: {needs_list}"
        )
        for dep in needs_list:
            assert dep in defined_job_ids, (
                f"Job {job_id!r} references undefined needs target {dep!r}"
            )
            assert dep != job_id, f"Job {job_id!r} cannot depend on itself"
        graph[job_id] = needs_list

    visiting: set[str] = set()
    visited: set[str] = set()

    def _check_acyclic(node: str) -> None:
        if node in visited:
            return
        assert node not in visiting, f"Cycle detected in CI workflow DAG at {node!r}"
        visiting.add(node)
        for dep in graph[node]:
            _check_acyclic(dep)
        visiting.remove(node)
        visited.add(node)

    for job_id in graph:
        _check_acyclic(job_id)

    # `ci-gate` must run with `if: always()`, depend on every non-gate job,
    # and check every upstream `needs.<job>.result`.
    assert "ci-gate" in jobs
    ci_gate = jobs["ci-gate"]
    assert ci_gate.get("if") == "always()"

    non_gate_jobs = [job_id for job_id in jobs if job_id != "ci-gate"]
    gate_needs = _normalize_job_needs(ci_gate.get("needs"))
    assert set(gate_needs) == set(non_gate_jobs), (
        f"ci-gate needs {gate_needs!r} must match non-gate jobs {non_gate_jobs!r}"
    )

    gate_steps = ci_gate.get("steps", [])
    assert isinstance(gate_steps, list) and len(gate_steps) >= 1
    verify_step = gate_steps[0]
    step_env = verify_step.get("env", {})
    assert isinstance(step_env, dict)
    step_run = str(verify_step.get("run", ""))

    needs_result_pattern = re.compile(
        r"\$\{\{\s*needs\.([A-Za-z0-9_-]+)\.result\s*\}\}"
    )
    env_job_to_var: dict[str, str] = {}
    for env_key, env_val in step_env.items():
        match = needs_result_pattern.fullmatch(str(env_val).strip())
        assert match is not None, (
            f"Unexpected ci-gate env mapping {env_key}={env_val!r}"
        )
        referenced_job = match.group(1)
        assert referenced_job in set(non_gate_jobs), (
            f"ci-gate env {env_key} references non-upstream job {referenced_job!r}"
        )
        env_job_to_var[referenced_job] = str(env_key)

    assert set(env_job_to_var.keys()) == set(non_gate_jobs), (
        f"ci-gate env must map needs.<job>.result for all non-gate jobs: "
        f"expected {sorted(non_gate_jobs)}, got {sorted(env_job_to_var)}"
    )

    for job_id in non_gate_jobs:
        env_var = env_job_to_var[job_id]
        assert f'"{job_id}:${{{env_var}}}"' in step_run, (
            f"ci-gate verification loop must check {job_id}:${{{env_var}}}"
        )

    # Behavioral check: gate script succeeds only when every upstream job succeeds.
    all_success_env = {
        "PATH": "/usr/bin:/bin",
        **{env_var: "success" for env_var in env_job_to_var.values()},
    }
    ok_res = subprocess.run(
        ["bash", "-c", step_run],
        env=all_success_env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert ok_res.returncode == 0, ok_res.stderr

    for failing_job, failing_var in env_job_to_var.items():
        fail_env = {**all_success_env, failing_var: "failure"}
        fail_res = subprocess.run(
            ["bash", "-c", step_run],
            env=fail_env,
            capture_output=True,
            text=True,
            check=False,
        )
        assert fail_res.returncode != 0, (
            f"ci-gate script should fail when {failing_job} ({failing_var}) fails"
        )
        assert failing_job in fail_res.stderr


def test_deploy_frontend_workflow_retry_safe_artifact_promotion():
    if not DEPLOY_FRONTEND_WORKFLOW_PATH.exists():
        pytest.skip("deploy-frontend.yml excluded from standalone container context")
    cfg = yaml.safe_load(DEPLOY_FRONTEND_WORKFLOW_PATH.read_text())
    assert isinstance(cfg, dict)

    jobs = cfg.get("jobs", {})
    assert "verify" in jobs and "deploy" in jobs
    verify_job = jobs["verify"]
    deploy_job = jobs["deploy"]
    deploy_needs = deploy_job.get("needs")
    if isinstance(deploy_needs, str):
        assert deploy_needs == "verify"
    else:
        assert isinstance(deploy_needs, list) and "verify" in deploy_needs

    verify_outputs = verify_job.get("outputs", {})
    exported_artifact_name = verify_outputs.get("artifact_name", "")
    assert "${{ github.sha }}" in exported_artifact_name
    assert "${{ github.run_attempt }}" in exported_artifact_name

    upload_names = [
        step.get("with", {}).get("name", "")
        for step in verify_job.get("steps", [])
        if str(step.get("uses", "")).startswith("actions/upload-artifact@")
    ]
    assert len(upload_names) >= 1
    for name in upload_names:
        assert "${{ github.sha }}" in name
        assert "${{ github.run_attempt }}" in name
    assert exported_artifact_name in upload_names

    download_names = [
        step.get("with", {}).get("name", "")
        for step in deploy_job.get("steps", [])
        if str(step.get("uses", "")).startswith("actions/download-artifact@")
    ]
    assert len(download_names) >= 1
    for name in download_names:
        assert "needs.verify.outputs." in name
        assert name == "${{ needs.verify.outputs.artifact_name }}"


def test_deploy_frontend_workflow_pr_verification_and_hardening():
    if not DEPLOY_FRONTEND_WORKFLOW_PATH.exists():
        pytest.skip("deploy-frontend.yml excluded from standalone container context")
    cfg = yaml.safe_load(DEPLOY_FRONTEND_WORKFLOW_PATH.read_text())
    assert isinstance(cfg, dict)
    assert cfg.get("permissions") == {"contents": "read"}

    triggers = cfg.get("on") or cfg.get(True)
    assert isinstance(triggers, dict)
    assert "pull_request" in triggers
    pr_trigger = triggers["pull_request"] or {}
    assert isinstance(pr_trigger, dict)
    assert pr_trigger.get("branches") == ["main"]
    assert "paths" not in pr_trigger
    assert "push" in triggers
    assert "workflow_dispatch" in triggers

    concurrency = cfg.get("concurrency")
    assert isinstance(concurrency, dict)
    expected_group = (
        "${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}"
    )
    assert concurrency.get("group") == expected_group
    assert (
        concurrency.get("cancel-in-progress")
        == "${{ github.event_name == 'pull_request' }}"
    )

    jobs = cfg.get("jobs", {})
    assert "verify" in jobs and "deploy" in jobs
    assert "verify-css" not in jobs
    verify_job = jobs["verify"]
    assert "permissions" not in verify_job or verify_job["permissions"] == {
        "contents": "read"
    }

    deploy_job = jobs["deploy"]
    deploy_needs = _normalize_job_needs(deploy_job.get("needs"))
    assert set(deploy_needs) == {"verify"}
    deploy_if = str(deploy_job.get("if", ""))
    assert "github.event_name == 'push'" in deploy_if
    assert "github.event_name == 'workflow_dispatch'" in deploy_if
    assert "refs/heads/main" in deploy_if
    assert deploy_job.get("permissions") == {
        "contents": "read",
        "id-token": "write",
        "attestations": "write",
    }

    build_steps = [
        step
        for step in jobs["verify"].get("steps", [])
        if step.get("name")
        == "Build static export, audit bundle URLs, and generate SHA-256 manifest"
    ]
    assert len(build_steps) == 1
    build_step = build_steps[0]
    build_env = build_step.get("env", {})
    assert isinstance(build_env, dict)
    assert build_env.get("EVENT_NAME") == "${{ github.event_name }}"

    build_run = str(build_step.get("run", ""))
    expected_guard = (
        'if [ "$EVENT_NAME" != "pull_request" ] '
        '&& [ -z "${CONFIGURED_API_URL:-}" ]; then'
    )
    assert expected_guard in build_run
    assert 'export NEXT_PUBLIC_API_URL="${CONFIGURED_API_URL:-/}"' in build_run
    assert "http://localhost:8000" in build_run

    # Behavioral check: verify the URL validation prologue from the build step.
    prologue, sep, _ = build_run.partition("\nnpm run build")
    assert sep, "Expected 'npm run build' in verify build step"
    probe_script = f'{prologue}\nprintf "%s\\n" "$NEXT_PUBLIC_API_URL"\n'

    pr_empty = subprocess.run(
        ["bash", "-c", probe_script],
        env={
            "PATH": "/usr/bin:/bin",
            "EVENT_NAME": "pull_request",
            "CONFIGURED_API_URL": "",
        },
        capture_output=True,
        text=True,
        check=False,
    )
    assert pr_empty.returncode == 0, pr_empty.stderr
    assert pr_empty.stdout.strip() == "/"

    pr_localhost = subprocess.run(
        ["bash", "-c", probe_script],
        env={
            "PATH": "/usr/bin:/bin",
            "EVENT_NAME": "pull_request",
            "CONFIGURED_API_URL": "http://localhost:8000",
        },
        capture_output=True,
        text=True,
        check=False,
    )
    assert pr_localhost.returncode != 0

    for release_event in ("push", "workflow_dispatch"):
        missing_url = subprocess.run(
            ["bash", "-c", probe_script],
            env={
                "PATH": "/usr/bin:/bin",
                "EVENT_NAME": release_event,
                "CONFIGURED_API_URL": "",
            },
            capture_output=True,
            text=True,
            check=False,
        )
        assert missing_url.returncode != 0

        valid_url = subprocess.run(
            ["bash", "-c", probe_script],
            env={
                "PATH": "/usr/bin:/bin",
                "EVENT_NAME": release_event,
                "CONFIGURED_API_URL": "https://coffee-backend.example.com",
            },
            capture_output=True,
            text=True,
            check=False,
        )
        assert valid_url.returncode == 0, valid_url.stderr
        assert valid_url.stdout.strip() == "https://coffee-backend.example.com"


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


def test_deploy_pipelines_run_migration_job_before_service_deploy_and_abort_on_failure(
    tmp_path,
):
    if not CLOUDBUILD_PATH.exists() or not DEPLOY_BACKEND_WORKFLOW_PATH.exists():
        pytest.skip("deploy configs excluded from standalone container context")

    wf = yaml.safe_load(DEPLOY_BACKEND_WORKFLOW_PATH.read_text())
    wf_deploy_step = next(
        s
        for s in wf["jobs"]["deploy"]["steps"]
        if s.get("name") == "Deploy attested digest to Cloud Run"
    )
    wf_run = wf_deploy_step["run"]
    assert "gcloud run jobs deploy coffee-backend-migrate" in wf_run
    assert "--command=python" in wf_run
    assert "--args=-m,app.db_bootstrap" in wf_run
    assert '--set-cloudsql-instances="$CLOUD_SQL_INSTANCE"' in wf_run
    assert "gcloud run jobs execute coffee-backend-migrate" in wf_run
    assert "--wait" in wf_run
    assert wf_run.index("gcloud run jobs deploy coffee-backend-migrate") < wf_run.index(
        "gcloud run jobs execute coffee-backend-migrate"
    )
    assert wf_run.index(
        "gcloud run jobs execute coffee-backend-migrate"
    ) < wf_run.index("gcloud run deploy coffee-backend")

    # Execute the rendered cloudbuild deploy-cloud-run script against a stub gcloud
    cfg = yaml.safe_load(CLOUDBUILD_PATH.read_text())
    valid_subs = {
        **cfg["substitutions"],
        "_CLOUD_SQL_INSTANCE": "prod-coffee-123:us-central1:coffee-db",
        "_BUILD_SERVICE_ACCOUNT": VALID_BUILD_SA,
        "_RUN_SERVICE_ACCOUNT": VALID_RUN_SA,
        "_DB_URL_SECRET": "coffee-db-url",
        "_JWT_SECRET_NAME": "coffee-jwt-secret",
    }
    deploy_step = cfg["steps"][-1]
    rendered_args = [_render_cloudbuild_arg(a, valid_subs) for a in deploy_step["args"]]
    digest_file = tmp_path / "image-digest.txt"
    digest_ref = (
        "us-central1-docker.pkg.dev/prod-coffee-123/coffee-repo/coffee-backend"
        "@sha256:" + "a" * 64
    )
    digest_file.write_text(digest_ref + "\n")
    rendered_args[1] = rendered_args[1].replace(
        "/workspace/image-digest.txt", str(digest_file)
    )

    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    log_file = tmp_path / "gcloud.log"
    stub_gcloud = bin_dir / "gcloud"
    stub_gcloud.write_text(
        "#!/usr/bin/env bash\n"
        f'printf "%s\\n" "$*" >> "{log_file}"\n'
        'if [ "${FAIL_MIGRATE_EXECUTE:-0}" = "1" ] && '
        '[[ "$*" == *"jobs execute coffee-backend-migrate"* ]]; then\n'
        "  exit 42\n"
        "fi\n"
    )
    stub_gcloud.chmod(0o755)

    base_env = {"PATH": f"{bin_dir}:/usr/bin:/bin"}

    # 1. Success path: deploy job -> execute job --wait -> deploy service
    ok = subprocess.run(
        ["bash", *rendered_args],
        env=base_env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert ok.returncode == 0, ok.stderr
    calls = log_file.read_text().splitlines()
    assert len(calls) == 3
    assert calls[0].startswith("run jobs deploy coffee-backend-migrate ")
    assert f"--image={digest_ref}" in calls[0]
    assert "--set-cloudsql-instances=prod-coffee-123:us-central1:coffee-db" in calls[0]
    assert "--command=python" in calls[0]
    assert "--args=-m,app.db_bootstrap" in calls[0]
    assert calls[1].startswith("run jobs execute coffee-backend-migrate ")
    assert "--wait" in calls[1]
    assert calls[2].startswith(f"run deploy coffee-backend --image={digest_ref} ")

    # 2. Failure path: if migration job fails, coffee-backend service deploy is aborted
    log_file.write_text("")
    failed = subprocess.run(
        ["bash", *rendered_args],
        env={**base_env, "FAIL_MIGRATE_EXECUTE": "1"},
        capture_output=True,
        text=True,
        check=False,
    )
    assert failed.returncode == 42
    failed_calls = log_file.read_text().splitlines()
    assert len(failed_calls) == 2
    assert not any("run deploy coffee-backend" in c for c in failed_calls)


def _copy_release_config_tree(dest_root: Path) -> None:
    rel_paths = (
        Path("backend/cloudbuild.yaml"),
        Path("frontend/cloudbuild.yaml"),
        Path("frontend/package.json"),
        Path("frontend/package-lock.json"),
        Path(".github/workflows/ci.yml"),
        Path(".github/workflows/deploy-backend.yml"),
        Path(".github/workflows/deploy-frontend.yml"),
    )
    for rel_path in rel_paths:
        src = REPO_ROOT / rel_path
        dst = dest_root / rel_path
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)


def test_frontend_cloudbuild_four_step_graph_and_env_bindings():
    if not FRONTEND_CLOUDBUILD_PATH.exists():
        pytest.skip("frontend/cloudbuild.yaml excluded from container context")

    cfg = yaml.safe_load(FRONTEND_CLOUDBUILD_PATH.read_text())
    assert isinstance(cfg, dict)

    steps = cfg["steps"]
    step_ids = [step["id"] for step in steps]
    assert step_ids == [
        "validate-substitutions",
        "install-frontend-deps",
        "build-static-export",
        "deploy-firebase-hosting",
    ]

    seen_ids: set[str] = set()
    steps_by_id: dict[str, dict[str, object]] = {}
    for step in steps:
        wait_for = step.get("waitFor")
        if wait_for is not None:
            assert isinstance(wait_for, list) and wait_for
            for dep_id in wait_for:
                assert dep_id in seen_ids, (
                    f"Step {step['id']!r} waits for unknown/later step {dep_id!r}"
                )
        seen_ids.add(step["id"])
        steps_by_id[step["id"]] = step

    assert steps_by_id["install-frontend-deps"].get("waitFor") == [
        "validate-substitutions"
    ]
    assert steps_by_id["build-static-export"].get("waitFor") == [
        "install-frontend-deps"
    ]
    assert steps_by_id["deploy-firebase-hosting"].get("waitFor") == [
        "build-static-export"
    ]

    build_env = steps_by_id["build-static-export"].get("env")
    assert isinstance(build_env, list)
    assert "NEXT_PUBLIC_API_URL=${_NEXT_PUBLIC_API_URL}" in build_env
    assert "NEXT_PUBLIC_SOCKET_URL=${_NEXT_PUBLIC_SOCKET_URL}" in build_env


def test_verify_release_configs_script_passes_on_repo():
    if not VERIFY_RELEASE_CONFIGS_PATH.exists():
        pytest.skip("scripts/verify_release_configs.py excluded from container context")

    res = subprocess.run(
        [sys.executable, str(VERIFY_RELEASE_CONFIGS_PATH)],
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
        check=False,
    )
    assert res.returncode == 0, res.stderr


@pytest.mark.parametrize(
    ("mutation", "expected_error_fragment"),
    [
        ("remove_waitfor_id", "waitFor"),
        ("remove_api_url_env", "NEXT_PUBLIC_API_URL"),
        ("remove_socket_url_env", "NEXT_PUBLIC_SOCKET_URL"),
        ("remove_lint_tokens_leaf", "lint:tokens"),
        ("remove_test_unit_leaf", "test:unit"),
        ("add_ci_push_paths_filter", "paths"),
        ("add_ci_pr_paths_filter", "paths"),
        ("rename_ci_gate_display_name", "CI Gate"),
        ("remove_ci_gate_if_always", "always()"),
        ("omit_ci_gate_upstream_need", "frontend-e2e"),
    ],
)
def test_verify_release_configs_script_rejects_broken_configs(
    tmp_path: Path, mutation: str, expected_error_fragment: str
):
    if not VERIFY_RELEASE_CONFIGS_PATH.exists():
        pytest.skip("scripts/verify_release_configs.py excluded from container context")

    _copy_release_config_tree(tmp_path)

    if mutation == "remove_waitfor_id":
        fe_cb = tmp_path / "frontend" / "cloudbuild.yaml"
        fe_cb.write_text(
            fe_cb.read_text().replace(
                "waitFor: ['build-static-export']",
                "waitFor: ['nonexistent-step']",
            )
        )
    elif mutation == "remove_api_url_env":
        fe_cb = tmp_path / "frontend" / "cloudbuild.yaml"
        fe_cb.write_text(
            fe_cb.read_text().replace(
                "      - 'NEXT_PUBLIC_API_URL=${_NEXT_PUBLIC_API_URL}'\n",
                "",
            )
        )
    elif mutation == "remove_socket_url_env":
        fe_cb = tmp_path / "frontend" / "cloudbuild.yaml"
        fe_cb.write_text(
            fe_cb.read_text().replace(
                "      - 'NEXT_PUBLIC_SOCKET_URL=${_NEXT_PUBLIC_SOCKET_URL}'\n",
                "",
            )
        )
    elif mutation == "remove_lint_tokens_leaf":
        pkg_path = tmp_path / "frontend" / "package.json"
        pkg = json.loads(pkg_path.read_text())
        pkg["scripts"]["lint:all"] = "npm run lint && npm run lint:css"
        pkg_path.write_text(json.dumps(pkg, indent=2))
    elif mutation == "remove_test_unit_leaf":
        pkg_path = tmp_path / "frontend" / "package.json"
        pkg = json.loads(pkg_path.read_text())
        pkg["scripts"]["check"] = (
            "npm run typecheck && npm run lint:all && npm run format:check"
        )
        pkg_path.write_text(json.dumps(pkg, indent=2))
    elif mutation == "add_ci_push_paths_filter":
        ci_path = tmp_path / ".github" / "workflows" / "ci.yml"
        ci_path.write_text(
            ci_path.read_text().replace(
                "  push:\n    branches:\n      - main\n",
                "  push:\n    branches:\n      - main\n"
                "    paths:\n      - 'backend/**'\n",
            )
        )
    elif mutation == "add_ci_pr_paths_filter":
        ci_path = tmp_path / ".github" / "workflows" / "ci.yml"
        ci_path.write_text(
            ci_path.read_text().replace(
                "  pull_request:\n    branches:\n      - main\n",
                "  pull_request:\n    branches:\n      - main\n"
                "    paths:\n      - 'frontend/**'\n",
            )
        )
    elif mutation == "rename_ci_gate_display_name":
        ci_path = tmp_path / ".github" / "workflows" / "ci.yml"
        ci_path.write_text(ci_path.read_text().replace("name: CI Gate", "name: Gate"))
    elif mutation == "remove_ci_gate_if_always":
        ci_path = tmp_path / ".github" / "workflows" / "ci.yml"
        ci_path.write_text(ci_path.read_text().replace("    if: always()\n", ""))
    elif mutation == "omit_ci_gate_upstream_need":
        ci_path = tmp_path / ".github" / "workflows" / "ci.yml"
        ci_path.write_text(ci_path.read_text().replace("      - frontend-e2e\n", ""))

    res = subprocess.run(
        [
            sys.executable,
            str(VERIFY_RELEASE_CONFIGS_PATH),
            "--repo-root",
            str(tmp_path),
        ],
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
        check=False,
    )
    assert res.returncode != 0
    assert expected_error_fragment in res.stderr


def test_main_ruleset_definition_and_sync_script(monkeypatch: pytest.MonkeyPatch):
    ruleset_path = REPO_ROOT / ".github" / "rulesets" / "main-protection.json"
    sync_script_path = REPO_ROOT / "scripts" / "sync_main_ruleset.py"
    if not ruleset_path.exists() or not sync_script_path.exists():
        pytest.skip("ruleset config or sync script excluded from container context")

    ruleset = json.loads(ruleset_path.read_text(encoding="utf-8"))
    assert ruleset["target"] == "branch"
    assert ruleset["enforcement"] == "active"
    assert ruleset["conditions"]["ref_name"]["include"] == ["refs/heads/main"]
    rules_by_type = {rule["type"]: rule for rule in ruleset["rules"]}
    required_rule_types = {
        "deletion",
        "non_fast_forward",
        "pull_request",
        "required_status_checks",
    }
    assert required_rule_types <= set(rules_by_type)
    status_params = rules_by_type["required_status_checks"]["parameters"]
    assert status_params["strict_required_status_checks_policy"] is True
    assert {"context": "CI Gate"} in status_params["required_status_checks"]

    import importlib.util

    spec = importlib.util.spec_from_file_location("sync_main_ruleset", sync_script_path)
    assert spec is not None and spec.loader is not None
    sync_mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(sync_mod)

    calls: list[tuple[str, str]] = []
    live_state: dict[str, object] = {"ruleset": None}

    def fake_github_request(method: str, url: str, token: str | None, payload=None):
        calls.append((method, url))
        if method == "GET" and url.endswith("/rulesets"):
            current = live_state["ruleset"]
            return [{"id": 101, "name": ruleset["name"]}] if current else []
        if method == "GET" and url.endswith("/rulesets/101"):
            return live_state["ruleset"]
        if method == "POST" and url.endswith("/rulesets"):
            created = {**payload, "id": 101}
            live_state["ruleset"] = created
            return created
        if method == "PUT" and url.endswith("/rulesets/101"):
            updated = {**payload, "id": 101}
            live_state["ruleset"] = updated
            return updated
        raise AssertionError(f"Unexpected request: {method} {url}")

    monkeypatch.setattr(sync_mod, "github_request", fake_github_request)

    # Check fails when ruleset is missing
    assert (
        sync_mod.sync_ruleset(
            mode="check",
            repo="jrohatiner/coffee-shop-app",
            ruleset_file=ruleset_path,
            api_base="https://api.github.com",
            token="test-token",
        )
        == 1
    )

    # Apply creates the ruleset
    assert (
        sync_mod.sync_ruleset(
            mode="apply",
            repo="jrohatiner/coffee-shop-app",
            ruleset_file=ruleset_path,
            api_base="https://api.github.com",
            token="test-token",
        )
        == 0
    )
    assert (
        "POST",
        "https://api.github.com/repos/jrohatiner/coffee-shop-app/rulesets",
    ) in calls

    # Check passes once applied
    assert (
        sync_mod.sync_ruleset(
            mode="check",
            repo="jrohatiner/coffee-shop-app",
            ruleset_file=ruleset_path,
            api_base="https://api.github.com",
            token="test-token",
        )
        == 0
    )

    # Second apply is idempotent (no PUT/POST)
    calls.clear()
    assert (
        sync_mod.sync_ruleset(
            mode="apply",
            repo="jrohatiner/coffee-shop-app",
            ruleset_file=ruleset_path,
            api_base="https://api.github.com",
            token="test-token",
        )
        == 0
    )
    assert all(method == "GET" for method, _ in calls)

    # Drift triggers check failure and PUT on apply
    drifted = json.loads(json.dumps(live_state["ruleset"]))
    drifted["enforcement"] = "disabled"
    live_state["ruleset"] = drifted
    assert (
        sync_mod.sync_ruleset(
            mode="check",
            repo="jrohatiner/coffee-shop-app",
            ruleset_file=ruleset_path,
            api_base="https://api.github.com",
            token="test-token",
        )
        == 1
    )
    calls.clear()
    assert (
        sync_mod.sync_ruleset(
            mode="apply",
            repo="jrohatiner/coffee-shop-app",
            ruleset_file=ruleset_path,
            api_base="https://api.github.com",
            token="test-token",
        )
        == 0
    )
    assert (
        "PUT",
        "https://api.github.com/repos/jrohatiner/coffee-shop-app/rulesets/101",
    ) in calls


def test_deploy_backend_workflow_invokes_shared_release_verifier():
    if not DEPLOY_BACKEND_WORKFLOW_PATH.exists():
        pytest.skip("deploy-backend.yml excluded from standalone container context")

    cfg = yaml.safe_load(DEPLOY_BACKEND_WORKFLOW_PATH.read_text())
    verify_steps = cfg["jobs"]["verify"]["steps"]
    guardrail_step = next(
        s
        for s in verify_steps
        if s.get("name")
        == "Validate Cloud Build and GitHub workflow schemas and guardrails"
    )
    run_script = str(guardrail_step["run"])
    assert "check-jsonschema" in run_script
    assert "python scripts/verify_release_configs.py" in run_script
    assert run_script.index("check-jsonschema") < run_script.index(
        "python scripts/verify_release_configs.py"
    )


def test_pre_commit_python_hooks_cover_backend_and_scripts():
    if not PRE_COMMIT_CONFIG_PATH.exists():
        pytest.skip(
            ".pre-commit-config.yaml excluded from standalone container context"
        )

    cfg = yaml.safe_load(PRE_COMMIT_CONFIG_PATH.read_text())
    assert isinstance(cfg, dict)

    hooks_by_id: dict[str, dict[str, object]] = {}
    for repo in cfg.get("repos", []):
        for hook in repo.get("hooks", []):
            hook_id = hook.get("id")
            if isinstance(hook_id, str):
                hooks_by_id[hook_id] = hook

    for hook_id in ("ruff", "ruff-format", "mypy"):
        assert hook_id in hooks_by_id, f"Missing pre-commit hook {hook_id!r}"
        files_pattern = str(hooks_by_id[hook_id].get("files", ""))
        assert files_pattern == "^(backend|scripts)/", (
            f"Pre-commit hook {hook_id!r} must cover backend/ and scripts/, "
            f"got {files_pattern!r}"
        )
        assert re.search(files_pattern, "backend/app/main.py") is not None
        assert re.search(files_pattern, "scripts/verify_release_configs.py") is not None
        assert re.search(files_pattern, "frontend/pages/index.tsx") is None
