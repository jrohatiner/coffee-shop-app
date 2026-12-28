#!/usr/bin/env python3
"""Shared release configuration verifier for Cloud Build and GitHub Actions."""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any

import yaml

FRONTEND_NODE_IMAGE = (
    "node:22@sha256:e13726ca604184d7a91fcacab1fc09eefd642dc28e79ac34e85540dd93b78cfb"
)
FRONTEND_FIREBASE_TOOLS_VERSION = "15.37.0"
EXPECTED_BACKEND_STEPS = [
    "validate-substitutions",
    "build-image",
    "test-image",
    "push-image",
    "deploy-cloud-run",
]
EXPECTED_FRONTEND_STEPS = [
    "validate-substitutions",
    "install-frontend-deps",
    "build-static-export",
    "deploy-firebase-hosting",
]
EXPECTED_FRONTEND_WAIT_FOR: dict[str, list[str]] = {
    "install-frontend-deps": ["validate-substitutions"],
    "build-static-export": ["install-frontend-deps"],
    "deploy-firebase-hosting": ["build-static-export"],
}
REQUIRED_FRONTEND_BUILD_ENV = (
    "NEXT_PUBLIC_API_URL=${_NEXT_PUBLIC_API_URL}",
    "NEXT_PUBLIC_SOCKET_URL=${_NEXT_PUBLIC_SOCKET_URL}",
)
REQUIRED_FRONTEND_CHECK_SCRIPTS = (
    "typecheck",
    "lint",
    "lint:css",
    "lint:tokens",
    "format:check",
    "test:unit",
)
WORKFLOW_PATHS = (
    ".github/workflows/ci.yml",
    ".github/workflows/deploy-backend.yml",
    ".github/workflows/deploy-frontend.yml",
)

DIGEST_PIN_RE = re.compile(r"@sha256:[0-9a-f]{64}$")
SHA_ACTION_PIN_RE = re.compile(r"[^@]+@[0-9a-f]{40}")
NPM_RUN_RE = re.compile(r"\bnpm run ([a-zA-Z0-9:_-]+)")
PIP_CMD_RE = re.compile(
    r"^(?:(?:/[^\s]+/)?pip3?|python3?(?:\.\d+)?\s+-m\s+pip)\s+install\b"
)
PIP_SELF_UPGRADE_RE = re.compile(
    r"^(?:python3?(?:\.\d+)?\s+-m\s+)?pip3?\s+install\s+--upgrade\s+pip$"
)


def extract_user_substitutions(node: Any) -> set[str]:
    """Return all unescaped user-defined Cloud Build substitution names."""
    refs: set[str] = set()
    if isinstance(node, str):
        unescaped = re.sub(r"\$\$", "", node)
        for braced, bare in re.findall(
            r"\$(?:\{(_[A-Z0-9_]+)\}|(_[A-Z0-9_]+))", unescaped
        ):
            refs.add(braced or bare)
    elif isinstance(node, dict):
        for value in node.values():
            refs.update(extract_user_substitutions(value))
    elif isinstance(node, list):
        for item in node:
            refs.update(extract_user_substitutions(item))
    return refs


def verify_substitution_parity(cb_label: str, cfg: dict[str, Any]) -> None:
    """Enforce strict MUST_MATCH substitution option and declared/referenced parity."""
    options = cfg.get("options") or {}
    sub_opt = options.get("substitutionOption")
    if sub_opt not in (None, "MUST_MATCH"):
        raise ValueError(
            f"{cb_label}: expected strict MUST_MATCH substitutionOption, "
            f"got {sub_opt!r}"
        )

    declared = set((cfg.get("substitutions") or {}).keys())
    body_without_subs = {k: v for k, v in cfg.items() if k != "substitutions"}
    referenced = extract_user_substitutions(body_without_subs)

    unused = sorted(declared - referenced)
    undeclared = sorted(referenced - declared)
    if unused:
        raise ValueError(f"{cb_label}: unused substitutions: {unused}")
    if undeclared:
        raise ValueError(f"{cb_label}: undeclared substitutions: {undeclared}")


def expand_npm_run_scripts(
    script_name: str,
    scripts: dict[str, str],
    seen: frozenset[str] = frozenset(),
) -> list[str]:
    """Recursively expand `npm run <script>` invocations into leaf script names."""
    if script_name in seen:
        raise ValueError(
            "frontend/package.json: detected recursive npm script cycle "
            f"involving {script_name!r}"
        )
    body = scripts.get(script_name)
    if not isinstance(body, str) or not body.strip():
        raise ValueError(
            f"frontend/package.json: missing or empty npm script {script_name!r}"
        )

    matches = NPM_RUN_RE.findall(body)
    if not matches:
        return [script_name]

    next_seen = seen | {script_name}
    expanded: list[str] = []
    for child in matches:
        expanded.extend(expand_npm_run_scripts(child, scripts, next_seen))
    return expanded


def verify_backend_cloudbuild(repo_root: Path) -> None:
    """Validate backend/cloudbuild.yaml structure, digests, and substitutions."""
    cb_path = repo_root / "backend" / "cloudbuild.yaml"
    raw = cb_path.read_text(encoding="utf-8")
    if "replace-me" in raw:
        raise ValueError("backend/cloudbuild.yaml: contains forbidden 'replace-me'")
    if re.search(
        r"coffee-repo/coffee-backend(?![:@])|coffee-repo/coffee-backend:latest\b",
        raw,
    ):
        raise ValueError(
            "backend/cloudbuild.yaml: contains unpinned or :latest "
            "backend image reference"
        )

    cfg = yaml.safe_load(raw)
    if not isinstance(cfg, dict):
        raise ValueError("backend/cloudbuild.yaml: expected YAML mapping")

    if cfg.get("timeout") != "1200s":
        raise ValueError(
            "backend/cloudbuild.yaml: expected timeout '1200s', "
            f"got {cfg.get('timeout')!r}"
        )
    options = cfg.get("options") or {}
    if options.get("logging") != "CLOUD_LOGGING_ONLY":
        raise ValueError(
            "backend/cloudbuild.yaml: options.logging must be 'CLOUD_LOGGING_ONLY'"
        )
    if options.get("requestedVerifyOption") != "VERIFIED":
        raise ValueError(
            "backend/cloudbuild.yaml: options.requestedVerifyOption must be 'VERIFIED'"
        )
    expected_image = (
        "${_REGION}-docker.pkg.dev/$PROJECT_ID/coffee-repo/coffee-backend:$BUILD_ID"
    )
    if expected_image not in (cfg.get("images") or []):
        raise ValueError(
            f"backend/cloudbuild.yaml: images must include {expected_image!r}"
        )

    steps = cfg.get("steps")
    if not isinstance(steps, list):
        raise ValueError("backend/cloudbuild.yaml: steps must be a list")

    step_ids = [step.get("id") for step in steps]
    if step_ids != EXPECTED_BACKEND_STEPS:
        raise ValueError(
            f"backend/cloudbuild.yaml: expected step IDs {EXPECTED_BACKEND_STEPS}, "
            f"got {step_ids}"
        )

    for step in steps:
        if step.get("dir") != "backend":
            raise ValueError(
                f"backend/cloudbuild.yaml: step {step.get('id')!r} "
                "must set dir: backend"
            )
        name = str(step.get("name", ""))
        if not DIGEST_PIN_RE.search(name):
            raise ValueError(
                f"backend/cloudbuild.yaml: step {step.get('id')!r} image must be "
                f"pinned by @sha256 digest, got {name!r}"
            )

    for step in steps[1:]:
        args = step.get("args") or []
        if len(args) < 3:
            raise ValueError(
                f"backend/cloudbuild.yaml: step {step.get('id')!r} "
                "missing positional args"
            )
        if "${_REGION}" in str(args[1]):
            raise ValueError(
                f"backend/cloudbuild.yaml: step {step.get('id')!r} must pass "
                "${_REGION} via positional args, not inline script body"
            )
        if "${_REGION}" not in args[2:]:
            raise ValueError(
                f"backend/cloudbuild.yaml: step {step.get('id')!r} must pass "
                "${_REGION} in positional args"
            )

    verify_substitution_parity("backend/cloudbuild.yaml", cfg)


def verify_frontend_cloudbuild(repo_root: Path) -> None:
    """Validate frontend/cloudbuild.yaml four-step DAG, env bindings, and guardrails."""
    cb_path = repo_root / "frontend" / "cloudbuild.yaml"
    raw = cb_path.read_text(encoding="utf-8")

    for forbidden in (
        "npx --yes firebase-tools",
        "node --test",
        "orderState.test.mjs",
        "tsc --noEmit",
    ):
        if forbidden in raw:
            raise ValueError(
                f"frontend/cloudbuild.yaml: contains forbidden string {forbidden!r}"
            )
    if "./node_modules/.bin/firebase" not in raw:
        raise ValueError(
            "frontend/cloudbuild.yaml: must invoke locked ./node_modules/.bin/firebase"
        )

    cfg = yaml.safe_load(raw)
    if not isinstance(cfg, dict):
        raise ValueError("frontend/cloudbuild.yaml: expected YAML mapping")

    if cfg.get("timeout") != "1200s":
        raise ValueError(
            "frontend/cloudbuild.yaml: expected timeout '1200s', "
            f"got {cfg.get('timeout')!r}"
        )
    expected_sa = "projects/$PROJECT_ID/serviceAccounts/${_BUILD_SERVICE_ACCOUNT}"
    if cfg.get("serviceAccount") != expected_sa:
        raise ValueError(
            f"frontend/cloudbuild.yaml: serviceAccount must be {expected_sa!r}"
        )
    options = cfg.get("options") or {}
    if options.get("logging") != "CLOUD_LOGGING_ONLY":
        raise ValueError(
            "frontend/cloudbuild.yaml: options.logging must be 'CLOUD_LOGGING_ONLY'"
        )
    if options.get("requestedVerifyOption") != "VERIFIED":
        raise ValueError(
            "frontend/cloudbuild.yaml: options.requestedVerifyOption must be 'VERIFIED'"
        )

    artifact_objects = (cfg.get("artifacts") or {}).get("objects") or {}
    expected_location = "gs://${_ARTIFACT_BUCKET}/frontend/$BUILD_ID/"
    if artifact_objects.get("location") != expected_location:
        raise ValueError(
            "frontend/cloudbuild.yaml: artifacts.objects.location must be "
            f"{expected_location!r}"
        )
    if "frontend/out/manifest.sha256" not in (artifact_objects.get("paths") or []):
        raise ValueError(
            "frontend/cloudbuild.yaml: artifacts.objects.paths must include "
            "'frontend/out/manifest.sha256'"
        )
    if "availableSecrets" in cfg:
        raise ValueError("frontend/cloudbuild.yaml: must not declare availableSecrets")

    steps = cfg.get("steps")
    if not isinstance(steps, list):
        raise ValueError("frontend/cloudbuild.yaml: steps must be a list")

    step_ids = [step.get("id") for step in steps]
    if step_ids != EXPECTED_FRONTEND_STEPS:
        raise ValueError(
            f"frontend/cloudbuild.yaml: expected step IDs {EXPECTED_FRONTEND_STEPS}, "
            f"got {step_ids}"
        )

    seen_ids: set[str] = set()
    steps_by_id: dict[str, dict[str, Any]] = {}
    for step in steps:
        step_id = step.get("id")
        if not isinstance(step_id, str) or not step_id:
            raise ValueError("frontend/cloudbuild.yaml: every step must define an id")
        if step_id in seen_ids:
            raise ValueError(f"frontend/cloudbuild.yaml: duplicate step id {step_id!r}")

        name = str(step.get("name", ""))
        if not DIGEST_PIN_RE.search(name) or name != FRONTEND_NODE_IMAGE:
            raise ValueError(
                f"frontend/cloudbuild.yaml: step {step_id!r} must use pinned image "
                f"{FRONTEND_NODE_IMAGE!r}, got {name!r}"
            )
        if "secretEnv" in step:
            raise ValueError(
                f"frontend/cloudbuild.yaml: step {step_id!r} must not use secretEnv"
            )

        wait_for = step.get("waitFor")
        if wait_for is not None:
            if not isinstance(wait_for, list) or not wait_for:
                raise ValueError(
                    f"frontend/cloudbuild.yaml: step {step_id!r} waitFor must be a "
                    "non-empty list of earlier step IDs"
                )
            for dep_id in wait_for:
                if dep_id == "-":
                    continue
                if dep_id not in seen_ids:
                    raise ValueError(
                        f"frontend/cloudbuild.yaml: step {step_id!r} waitFor "
                        f"references unknown or non-preceding step id {dep_id!r} "
                        f"(defined earlier: {sorted(seen_ids)})"
                    )

        expected_deps = EXPECTED_FRONTEND_WAIT_FOR.get(step_id)
        if expected_deps is not None and wait_for != expected_deps:
            raise ValueError(
                f"frontend/cloudbuild.yaml: step {step_id!r} must set "
                f"waitFor={expected_deps!r}, got {wait_for!r}"
            )

        seen_ids.add(step_id)
        steps_by_id[step_id] = step

    install_step = steps_by_id["install-frontend-deps"]
    install_script = str((install_step.get("args") or ["", ""])[1])
    if "npm ci --no-audit --no-fund" not in install_script:
        raise ValueError(
            "frontend/cloudbuild.yaml: install-frontend-deps must run "
            "'npm ci --no-audit --no-fund'"
        )

    build_step = steps_by_id["build-static-export"]
    build_env = build_step.get("env") or []
    if not isinstance(build_env, list):
        raise ValueError(
            "frontend/cloudbuild.yaml: build-static-export env must be a list"
        )
    for required_binding in REQUIRED_FRONTEND_BUILD_ENV:
        if required_binding not in build_env:
            raise ValueError(
                "frontend/cloudbuild.yaml: build-static-export env is missing "
                f"{required_binding!r}"
            )

    build_script = str((build_step.get("args") or ["", ""])[1])
    if build_script.count("npm run check") != 1:
        raise ValueError(
            "frontend/cloudbuild.yaml: build-static-export must run "
            "'npm run check' exactly once"
        )
    if "npm run build" not in build_script:
        raise ValueError(
            "frontend/cloudbuild.yaml: build-static-export must run 'npm run build'"
        )
    if build_script.index("npm run check") >= build_script.index("npm run build"):
        raise ValueError(
            "frontend/cloudbuild.yaml: build-static-export must run 'npm run check' "
            "before 'npm run build'"
        )

    deploy_step = steps_by_id["deploy-firebase-hosting"]
    deploy_script = str((deploy_step.get("args") or ["", ""])[1])
    if "sha256sum -c manifest.sha256" not in deploy_script:
        raise ValueError(
            "frontend/cloudbuild.yaml: deploy-firebase-hosting must verify "
            "out/manifest.sha256"
        )
    if "./node_modules/.bin/firebase" not in deploy_script:
        raise ValueError(
            "frontend/cloudbuild.yaml: deploy-firebase-hosting must deploy with "
            "./node_modules/.bin/firebase"
        )

    verify_substitution_parity("frontend/cloudbuild.yaml", cfg)


def verify_frontend_package_scripts(repo_root: Path) -> None:
    """Validate frontend/package.json scripts.check and locked firebase-tools."""
    pkg_path = repo_root / "frontend" / "package.json"
    pkg = json.loads(pkg_path.read_text(encoding="utf-8"))
    if not isinstance(pkg, dict):
        raise ValueError("frontend/package.json: expected JSON object")

    dev_deps = pkg.get("devDependencies") or {}
    actual_fb = dev_deps.get("firebase-tools")
    if actual_fb != FRONTEND_FIREBASE_TOOLS_VERSION:
        raise ValueError(
            "frontend/package.json: devDependencies['firebase-tools'] must be "
            f"{FRONTEND_FIREBASE_TOOLS_VERSION!r}, got {actual_fb!r}"
        )

    lock_path = repo_root / "frontend" / "package-lock.json"
    if lock_path.exists():
        lock = json.loads(lock_path.read_text(encoding="utf-8"))
        packages = lock.get("packages") or {}
        root_dev_deps = (packages.get("") or {}).get("devDependencies") or {}
        locked_pkg = packages.get("node_modules/firebase-tools") or {}
        if root_dev_deps.get("firebase-tools") != FRONTEND_FIREBASE_TOOLS_VERSION:
            raise ValueError(
                "frontend/package-lock.json: root devDependencies['firebase-tools'] "
                f"must be {FRONTEND_FIREBASE_TOOLS_VERSION!r}"
            )
        if locked_pkg.get("version") != FRONTEND_FIREBASE_TOOLS_VERSION:
            raise ValueError(
                "frontend/package-lock.json: node_modules/firebase-tools version "
                f"must be {FRONTEND_FIREBASE_TOOLS_VERSION!r}"
            )

    scripts = pkg.get("scripts")
    if not isinstance(scripts, dict):
        raise ValueError("frontend/package.json: missing scripts object")

    expanded_check_scripts = expand_npm_run_scripts("check", scripts)
    for req_script in REQUIRED_FRONTEND_CHECK_SCRIPTS:
        if req_script not in scripts:
            raise ValueError(
                f"frontend/package.json: missing required script {req_script!r}"
            )
        count = expanded_check_scripts.count(req_script)
        if count != 1:
            raise ValueError(
                f"frontend/package.json: scripts.check must expand to {req_script!r} "
                f"exactly once, found {count} (expanded={expanded_check_scripts})"
            )


def verify_ci_workflow_invariants(ci_workflow: dict[Any, Any]) -> None:
    """Validate unconditional CI triggers and terminal CI Gate aggregator invariants."""
    triggers = ci_workflow.get("on") if "on" in ci_workflow else ci_workflow.get(True)
    if not isinstance(triggers, dict):
        raise ValueError(".github/workflows/ci.yml: expected 'on' trigger mapping")

    for event_name in ("push", "pull_request"):
        if event_name not in triggers:
            raise ValueError(
                f".github/workflows/ci.yml: missing required trigger {event_name!r}"
            )
        event_cfg = triggers[event_name]
        if isinstance(event_cfg, dict):
            for forbidden_filter in ("paths", "paths-ignore"):
                if forbidden_filter in event_cfg:
                    raise ValueError(
                        f".github/workflows/ci.yml: trigger {event_name!r} must not "
                        f"define {forbidden_filter!r} filters"
                    )

    jobs = ci_workflow.get("jobs")
    if not isinstance(jobs, dict) or "ci-gate" not in jobs:
        raise ValueError(
            ".github/workflows/ci.yml: missing required terminal 'ci-gate' job"
        )

    ci_gate = jobs["ci-gate"]
    if not isinstance(ci_gate, dict):
        raise ValueError(".github/workflows/ci.yml: job 'ci-gate' must be a mapping")

    if ci_gate.get("name") != "CI Gate":
        raise ValueError(
            ".github/workflows/ci.yml: job 'ci-gate' must have display name 'CI Gate', "
            f"got {ci_gate.get('name')!r}"
        )

    if str(ci_gate.get("if", "")).strip() != "always()":
        raise ValueError(
            ".github/workflows/ci.yml: job 'ci-gate' must set if: always(), "
            f"got {ci_gate.get('if')!r}"
        )

    upstream_jobs = {str(job_id) for job_id in jobs if job_id != "ci-gate"}
    if not upstream_jobs:
        raise ValueError(
            ".github/workflows/ci.yml: expected at least one upstream job before "
            "'ci-gate'"
        )

    raw_needs = ci_gate.get("needs")
    if isinstance(raw_needs, str):
        needs_set = {raw_needs}
    elif isinstance(raw_needs, list):
        needs_set = {str(item) for item in raw_needs}
    else:
        raise ValueError(
            ".github/workflows/ci.yml: job 'ci-gate' must define 'needs' listing all "
            "upstream CI jobs"
        )

    missing_needs = sorted(upstream_jobs - needs_set)
    unexpected_needs = sorted(needs_set - upstream_jobs)
    if missing_needs or unexpected_needs:
        raise ValueError(
            ".github/workflows/ci.yml: job 'ci-gate' needs must list every upstream "
            f"CI job (missing={missing_needs}, unexpected={unexpected_needs})"
        )


def verify_github_workflows(repo_root: Path) -> None:
    """Validate GitHub Actions permissions, SHA pins, checkout, and pip hashes."""
    workflows: dict[str, dict[str, Any]] = {}
    for rel_path in WORKFLOW_PATHS:
        wf_path = repo_root / rel_path
        wf = yaml.safe_load(wf_path.read_text(encoding="utf-8"))
        if not isinstance(wf, dict):
            raise ValueError(f"{rel_path}: expected YAML mapping")
        workflows[rel_path] = wf

        if wf.get("permissions") != {"contents": "read"}:
            raise ValueError(
                f"{rel_path}: top-level permissions must be {{'contents': 'read'}}"
            )

        for job_name, job in (wf.get("jobs") or {}).items():
            for step in job.get("steps") or []:
                uses = step.get("uses")
                if uses is not None:
                    if not SHA_ACTION_PIN_RE.fullmatch(str(uses)):
                        raise ValueError(
                            f"{rel_path}:{job_name}: action must be pinned to a "
                            f"40-char SHA: {uses}"
                        )
                    if str(uses).startswith("actions/checkout@"):
                        persist = (step.get("with") or {}).get("persist-credentials")
                        if persist is not False:
                            raise ValueError(
                                f"{rel_path}:{job_name}: checkout must set "
                                "persist-credentials: false"
                            )

                run_script = step.get("run") or ""
                for raw_line in str(run_script).splitlines():
                    for segment in re.split(r"&&|\|\||;", raw_line):
                        cmd = segment.strip()
                        if PIP_CMD_RE.match(cmd) and not PIP_SELF_UPGRADE_RE.match(cmd):
                            if "--require-hashes" not in cmd:
                                raise ValueError(
                                    f"{rel_path}:{job_name}: pip install must enforce "
                                    f"--require-hashes: {cmd}"
                                )

    verify_ci_workflow_invariants(workflows[".github/workflows/ci.yml"])

    deploy_backend = workflows[".github/workflows/deploy-backend.yml"]
    smoke_steps = [
        step["run"]
        for step in deploy_backend["jobs"]["verify"]["steps"]
        if step.get("name")
        == "Audit container contents, run smoke checks, and generate SHA-256 manifest"
    ]
    if len(smoke_steps) != 1:
        raise ValueError(
            ".github/workflows/deploy-backend.yml: expected exactly one "
            "container audit step"
        )
    smoke_run = str(smoke_steps[0])
    required_pip_cmd = (
        "pip install --no-cache-dir --require-hashes "
        "-r requirements.txt -r requirements-dev.txt"
    )
    for required_snippet in (
        "pyproject.toml",
        "requirements-dev.txt",
        required_pip_cmd,
    ):
        if required_snippet not in smoke_run:
            raise ValueError(
                ".github/workflows/deploy-backend.yml: container audit step missing "
                f"{required_snippet!r}"
            )
    pip_lines = [line for line in smoke_run.splitlines() if "pip install" in line]
    if not pip_lines or not all("--require-hashes" in line for line in pip_lines):
        raise ValueError(
            ".github/workflows/deploy-backend.yml: all pip install lines in container "
            "audit step must enforce --require-hashes"
        )

    deploy_frontend_raw = (
        repo_root / ".github" / "workflows" / "deploy-frontend.yml"
    ).read_text(encoding="utf-8")
    if "npx --yes firebase-tools" in deploy_frontend_raw:
        raise ValueError(
            ".github/workflows/deploy-frontend.yml: must not use "
            "'npx --yes firebase-tools'"
        )
    if "./node_modules/.bin/firebase" not in deploy_frontend_raw:
        raise ValueError(
            ".github/workflows/deploy-frontend.yml: must invoke "
            "./node_modules/.bin/firebase"
        )
    deploy_frontend = workflows[".github/workflows/deploy-frontend.yml"]
    deploy_runs = "\n".join(
        str(step.get("run", "")) for step in deploy_frontend["jobs"]["deploy"]["steps"]
    )
    if "npm run build" in deploy_runs:
        raise ValueError(
            ".github/workflows/deploy-frontend.yml: deploy job must not rebuild "
            "with 'npm run build'"
        )
    if "npm ci --ignore-scripts" not in deploy_runs:
        raise ValueError(
            ".github/workflows/deploy-frontend.yml: deploy job must install locked CLI "
            "with 'npm ci --ignore-scripts'"
        )


def verify_all(repo_root: Path) -> None:
    """Run all release configuration verifications against repo_root."""
    verify_backend_cloudbuild(repo_root)
    verify_frontend_cloudbuild(repo_root)
    verify_frontend_package_scripts(repo_root)
    verify_github_workflows(repo_root)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Verify Cloud Build and GitHub Actions release configurations."
    )
    parser.add_argument(
        "--repo-root",
        type=Path,
        default=Path(__file__).resolve().parents[1],
        help="Repository root directory to validate (defaults to current repository).",
    )
    args = parser.parse_args(argv)

    try:
        verify_all(args.repo_root.resolve())
    except (ValueError, AssertionError, KeyError, FileNotFoundError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    print("Release configuration guardrails verified.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
