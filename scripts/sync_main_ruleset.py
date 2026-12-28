#!/usr/bin/env python3
"""Audit or apply the declarative GitHub Repository Ruleset for main."""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

DEFAULT_REPO = "jrohatiner/coffee-shop-app"
DEFAULT_API_BASE = "https://api.github.com"
DEFAULT_RULESET_REL_PATH = Path(".github/rulesets/main-protection.json")
GITHUB_API_VERSION = "2022-11-28"


class GitHubAPIError(RuntimeError):
    """Raised when a GitHub REST API request fails."""

    def __init__(self, status: int, message: str) -> None:
        super().__init__(f"GitHub API HTTP {status}: {message}")
        self.status = status


def load_ruleset_file(path: Path) -> dict[str, Any]:
    """Load and validate the declarative ruleset JSON file."""
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError(f"{path}: ruleset definition must be a JSON object")
    for required_key in ("name", "target", "enforcement", "conditions", "rules"):
        if required_key not in data:
            raise ValueError(f"{path}: missing required key {required_key!r}")
    return data


def github_request(
    method: str,
    url: str,
    token: str | None,
    payload: dict[str, Any] | None = None,
) -> Any:
    """Perform a JSON request against the GitHub REST API."""
    headers = {
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": GITHUB_API_VERSION,
        "User-Agent": "coffee-shop-app-ruleset-sync",
    }
    if token:
        headers["Authorization"] = f"Bearer {token}"

    body: bytes | None = None
    if payload is not None:
        body = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"

    req = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw) if raw else None
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="replace")
        try:
            err_json = json.loads(err_body)
            detail = err_json.get("message", err_body)
        except json.JSONDecodeError:
            detail = err_body or exc.reason
        raise GitHubAPIError(exc.code, str(detail)) from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(f"Network error contacting {url}: {exc.reason}") from exc


def _normalize_status_check(
    desired_item: dict[str, Any],
    live_item: dict[str, Any],
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Project live status check fields onto the keys specified in desired_item."""
    norm_desired: dict[str, Any] = {"context": desired_item.get("context")}
    norm_live: dict[str, Any] = {"context": live_item.get("context")}
    if "integration_id" in desired_item:
        norm_desired["integration_id"] = desired_item["integration_id"]
        norm_live["integration_id"] = live_item.get("integration_id")
    return norm_desired, norm_live


def compare_rulesets(
    desired: dict[str, Any],
    live: dict[str, Any],
) -> list[str]:
    """Return a list of human-readable drift descriptions (empty if aligned)."""
    drifts: list[str] = []

    for field in ("name", "target", "enforcement"):
        if live.get(field) != desired.get(field):
            drifts.append(
                f"{field}: expected {desired.get(field)!r}, got {live.get(field)!r}"
            )

    desired_bypass = desired.get("bypass_actors", [])
    live_bypass = live.get("bypass_actors", [])
    if live_bypass != desired_bypass:
        drifts.append(
            f"bypass_actors: expected {desired_bypass!r}, got {live_bypass!r}"
        )

    desired_ref = (desired.get("conditions") or {}).get("ref_name") or {}
    live_ref = (live.get("conditions") or {}).get("ref_name") or {}
    for ref_key in ("include", "exclude"):
        exp_list = sorted(desired_ref.get(ref_key) or [])
        act_list = sorted(live_ref.get(ref_key) or [])
        if act_list != exp_list:
            drifts.append(
                f"conditions.ref_name.{ref_key}: expected {exp_list!r}, "
                f"got {act_list!r}"
            )

    desired_rules = {
        str(rule["type"]): rule
        for rule in (desired.get("rules") or [])
        if isinstance(rule, dict) and "type" in rule
    }
    live_rules = {
        str(rule["type"]): rule
        for rule in (live.get("rules") or [])
        if isinstance(rule, dict) and "type" in rule
    }

    missing_types = sorted(set(desired_rules) - set(live_rules))
    extra_types = sorted(set(live_rules) - set(desired_rules))
    if missing_types:
        drifts.append(f"rules: missing required rule types {missing_types!r}")
    if extra_types:
        drifts.append(f"rules: unexpected extra rule types {extra_types!r}")

    for rule_type in sorted(set(desired_rules) & set(live_rules)):
        desired_params = desired_rules[rule_type].get("parameters") or {}
        live_params = live_rules[rule_type].get("parameters") or {}
        for param_key, exp_val in desired_params.items():
            act_val = live_params.get(param_key)
            if rule_type == "required_status_checks" and param_key == (
                "required_status_checks"
            ):
                exp_checks = sorted(
                    exp_val or [], key=lambda item: str(item.get("context", ""))
                )
                act_checks = sorted(
                    act_val or [], key=lambda item: str(item.get("context", ""))
                )
                if len(exp_checks) != len(act_checks):
                    drifts.append(
                        "rules.required_status_checks.parameters."
                        f"required_status_checks: expected {exp_checks!r}, "
                        f"got {act_checks!r}"
                    )
                    continue
                for exp_item, act_item in zip(exp_checks, act_checks, strict=True):
                    norm_exp, norm_act = _normalize_status_check(exp_item, act_item)
                    if norm_act != norm_exp:
                        drifts.append(
                            "rules.required_status_checks.parameters."
                            f"required_status_checks: expected {norm_exp!r}, "
                            f"got {norm_act!r}"
                        )
            elif act_val != exp_val:
                drifts.append(
                    f"rules.{rule_type}.parameters.{param_key}: "
                    f"expected {exp_val!r}, got {act_val!r}"
                )

    return drifts


def find_existing_ruleset(
    api_base: str,
    repo: str,
    ruleset_name: str,
    token: str | None,
) -> dict[str, Any] | None:
    """Find a ruleset by name and return its full definition, or None."""
    list_url = f"{api_base.rstrip('/')}/repos/{repo}/rulesets"
    summaries = github_request("GET", list_url, token)
    if not isinstance(summaries, list):
        raise RuntimeError(
            f"Unexpected response from GET {list_url}: expected list, "
            f"got {type(summaries).__name__}"
        )

    for summary in summaries:
        if isinstance(summary, dict) and summary.get("name") == ruleset_name:
            ruleset_id = summary.get("id")
            if ruleset_id is None:
                return summary
            detail_url = f"{list_url}/{ruleset_id}"
            detail = github_request("GET", detail_url, token)
            if not isinstance(detail, dict):
                raise RuntimeError(
                    f"Unexpected response from GET {detail_url}: expected object"
                )
            return detail
    return None


def sync_ruleset(
    *,
    mode: str,
    repo: str,
    ruleset_file: Path,
    api_base: str,
    token: str | None,
) -> int:
    """Run check or apply mode and return process exit code."""
    desired = load_ruleset_file(ruleset_file)
    ruleset_name = str(desired["name"])

    if mode == "apply" and not token:
        print(
            "ERROR: GITHUB_TOKEN or GH_TOKEN with repository administration "
            "permission is required for --apply.",
            file=sys.stderr,
        )
        return 1

    try:
        existing = find_existing_ruleset(api_base, repo, ruleset_name, token)
    except GitHubAPIError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        if exc.status in (401, 403, 404) and not token:
            print(
                "Hint: set GITHUB_TOKEN or GH_TOKEN to authenticate against "
                f"{api_base}/repos/{repo}/rulesets.",
                file=sys.stderr,
            )
        return 1

    rulesets_url = f"{api_base.rstrip('/')}/repos/{repo}/rulesets"

    if mode == "check":
        if existing is None:
            print(
                f"DRIFT: ruleset {ruleset_name!r} is not configured on {repo}.",
                file=sys.stderr,
            )
            return 1

        drifts = compare_rulesets(desired, existing)
        if drifts:
            print(
                f"DRIFT: ruleset {ruleset_name!r} (id={existing.get('id')}) "
                f"on {repo} does not match {ruleset_file}:",
                file=sys.stderr,
            )
            for drift in drifts:
                print(f"  - {drift}", file=sys.stderr)
            return 1

        print(
            f"OK: ruleset {ruleset_name!r} (id={existing.get('id')}) on {repo} "
            f"matches {ruleset_file}."
        )
        return 0

    # mode == "apply"
    if existing is None:
        created = github_request("POST", rulesets_url, token, payload=desired)
        created_id = created.get("id") if isinstance(created, dict) else None
        print(
            f"CREATED: ruleset {ruleset_name!r} (id={created_id}) on {repo} "
            f"from {ruleset_file}."
        )
        return 0

    drifts = compare_rulesets(desired, existing)
    if not drifts:
        print(
            f"UNCHANGED: ruleset {ruleset_name!r} (id={existing.get('id')}) "
            f"on {repo} already matches {ruleset_file}."
        )
        return 0

    ruleset_id = existing["id"]
    updated = github_request(
        "PUT",
        f"{rulesets_url}/{ruleset_id}",
        token,
        payload=desired,
    )
    updated_id = updated.get("id") if isinstance(updated, dict) else ruleset_id
    print(
        f"UPDATED: ruleset {ruleset_name!r} (id={updated_id}) on {repo} "
        f"from {ruleset_file}."
    )
    return 0


def main(argv: list[str] | None = None) -> int:
    repo_root = Path(__file__).resolve().parents[1]
    parser = argparse.ArgumentParser(
        description=(
            "Audit (--check) or idempotently apply (--apply) the declarative "
            "GitHub Repository Ruleset for main."
        )
    )
    mode_group = parser.add_mutually_exclusive_group(required=True)
    mode_group.add_argument(
        "--check",
        action="store_true",
        help="Audit live GitHub ruleset against the declarative JSON file.",
    )
    mode_group.add_argument(
        "--apply",
        action="store_true",
        help="Create or update the GitHub ruleset to match the declarative JSON file.",
    )
    parser.add_argument(
        "--repo",
        default=DEFAULT_REPO,
        help=(
            f"Target GitHub repository in owner/repo format (default: {DEFAULT_REPO})."
        ),
    )
    parser.add_argument(
        "--ruleset-file",
        type=Path,
        default=repo_root / DEFAULT_RULESET_REL_PATH,
        help="Path to declarative ruleset JSON file.",
    )
    parser.add_argument(
        "--api-base",
        default=DEFAULT_API_BASE,
        help=f"GitHub REST API base URL (default: {DEFAULT_API_BASE}).",
    )
    args = parser.parse_args(argv)

    token = os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN") or None
    mode = "apply" if args.apply else "check"

    try:
        return sync_ruleset(
            mode=mode,
            repo=args.repo,
            ruleset_file=args.ruleset_file.resolve(),
            api_base=args.api_base,
            token=token,
        )
    except (ValueError, RuntimeError, FileNotFoundError, json.JSONDecodeError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
