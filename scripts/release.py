#!/usr/bin/env python3
"""Release configuration and preflight checks for AngelBot.

The normal development and test build intentionally excludes the updater plugin.
Production release jobs generate a small overlay config after CI injects the public
updater key; the private signing key is never written to disk by this script.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import tomllib
from datetime import datetime, timezone
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
PACKAGE_JSON = ROOT / "package.json"
TAURI_CONFIG = ROOT / "src-tauri" / "tauri.conf.json"
CARGO_MANIFEST = ROOT / "src-tauri" / "Cargo.toml"
DEFAULT_CAPABILITY = ROOT / "src-tauri" / "capabilities" / "default.json"
DEFAULT_RELEASE_CONFIG = ROOT / "src-tauri" / "tauri.release.conf.json"
RELEASE_WORKFLOW = ROOT / ".github" / "workflows" / "release.yml"
UPDATER_ENDPOINT = (
    "https://github.com/shuimo233/AngelBot/releases/latest/download/latest.json"
)
SEMVER = re.compile(
    r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)"
    r"(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?"
    r"(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$"
)
REVERSE_DOMAIN = re.compile(r"^[A-Za-z][A-Za-z0-9-]*(?:\.[A-Za-z0-9-]+){2,}$")


def load_json(path: Path) -> dict:
    with path.open("r", encoding="utf-8") as handle:
        return json.load(handle)


def load_toml(path: Path) -> dict:
    with path.open("rb") as handle:
        return tomllib.load(handle)


def normalized_permissions(capability: dict) -> set[str]:
    values: set[str] = set()
    for entry in capability.get("permissions", []):
        if isinstance(entry, str):
            values.add(entry)
        elif isinstance(entry, dict) and isinstance(entry.get("identifier"), str):
            values.add(entry["identifier"])
    return values


def check_release(tag: str | None) -> list[str]:
    errors: list[str] = []
    package = load_json(PACKAGE_JSON)
    tauri = load_json(TAURI_CONFIG)
    cargo = load_toml(CARGO_MANIFEST)
    capability = load_json(DEFAULT_CAPABILITY)

    versions = {
        "package.json": package.get("version"),
        "src-tauri/Cargo.toml": cargo.get("package", {}).get("version"),
        "src-tauri/tauri.conf.json": tauri.get("version"),
    }
    unique_versions = set(versions.values())
    if len(unique_versions) != 1:
        errors.append(
            "release versions differ: "
            + ", ".join(f"{path}={version!r}" for path, version in versions.items())
        )
    else:
        version = next(iter(unique_versions))
        if not isinstance(version, str) or not SEMVER.fullmatch(version):
            errors.append(f"release version is not valid SemVer: {version!r}")
        elif tag and tag != f"v{version}":
            errors.append(f"release tag {tag!r} must equal 'v{version}'")

    identifier = tauri.get("identifier")
    if not isinstance(identifier, str) or not REVERSE_DOMAIN.fullmatch(identifier):
        errors.append("Tauri identifier must be a stable reverse-domain identifier")

    bundle = tauri.get("bundle", {})
    windows = bundle.get("windows", {})
    if windows.get("allowDowngrades") is not False or windows.get("nsis", {}).get("installMode") != "currentUser":
        errors.append("Windows must explicitly use currentUser NSIS installation and disallow downgrades")
    storage_source = (ROOT / "src-tauri/src/profile_storage.rs").read_text(encoding="utf-8")
    storage_directory = re.search(r'const DIRECTORY: &str = "([^"]+)"', storage_source)
    if storage_directory is None or storage_directory.group(1) != identifier:
        errors.append("durable profile directory must match the installer data identifier")
    if str(tauri.get("productName", "")).casefold() == str(identifier).casefold():
        errors.append("per-user program and durable data directories must not overlap")
    if bundle.get("active") is not True:
        errors.append("Tauri bundle.active must be true")
    targets = bundle.get("targets")
    target_set = {targets} if isinstance(targets, str) else set(targets or [])
    if target_set != {"nsis"}:
        errors.append("Tauri bundle targets must contain only the per-user NSIS installer")
    for icon in bundle.get("icon", []):
        icon_path = ROOT / "src-tauri" / icon
        if not icon_path.is_file():
            errors.append(f"bundle icon is missing: {icon_path.relative_to(ROOT)}")

    capabilities = tauri.get("app", {}).get("security", {}).get("capabilities", [])
    if capabilities != ["default"]:
        errors.append("default Tauri config must expose only the default capability")

    permissions = normalized_permissions(capability)
    if "process:allow-restart" not in permissions:
        errors.append("default capability must allow controlled process restart")
    if any(value.startswith(("updater:", "wdio:")) for value in permissions):
        errors.append("updater and WDIO permissions must not exist in the default capability")

    dependencies = cargo.get("dependencies", {})
    updater = dependencies.get("tauri-plugin-updater", {})
    if not isinstance(updater, dict) or updater.get("optional") is not True:
        errors.append("tauri-plugin-updater must remain an optional dependency")
    production_feature = cargo.get("features", {}).get("production-updater", [])
    if "dep:tauri-plugin-updater" not in production_feature:
        errors.append("production-updater feature must enable the optional updater dependency")

    desktop_feature = cargo.get("features", {}).get("desktop-e2e", [])
    if not desktop_feature or not all(str(value).startswith("dep:tauri-plugin-wdio") for value in desktop_feature):
        errors.append("desktop-e2e must keep WDIO dependencies behind its feature flag")

    if not RELEASE_WORKFLOW.is_file():
        errors.append("GitHub release workflow is missing")
    else:
        workflow = RELEASE_WORKFLOW.read_text(encoding="utf-8")
        required_release_fragments = (
            "tauri-apps/tauri-action@v0",
            "--features production-updater",
            "--config src-tauri/tauri.release.conf.json",
            "--bundles nsis",
            "TAURI_SIGNING_PRIVATE_KEY",
            "TAURI_UPDATER_PUBLIC_KEY",
        )
        for fragment in required_release_fragments:
            if fragment not in workflow:
                errors.append(f"release workflow is missing required configuration: {fragment}")

    return errors


def current_tag() -> str | None:
    result = subprocess.run(
        ["git", "describe", "--tags", "--exact-match", "HEAD"],
        cwd=ROOT,
        check=False,
        capture_output=True,
        text=True,
    )
    return result.stdout.strip() if result.returncode == 0 else None


def write_updater_config(output: Path, public_key: str) -> None:
    public_key = public_key.strip()
    if not public_key:
        raise ValueError("TAURI_UPDATER_PUBLIC_KEY is empty")
    if "PRIVATE KEY" in public_key.upper():
        raise ValueError("expected a public updater key, received private-key material")

    config = {
        "bundle": {"createUpdaterArtifacts": True},
        "plugins": {
            "updater": {
                "pubkey": public_key,
                "endpoints": [UPDATER_ENDPOINT],
            }
        },
        "app": {
            "security": {
                "capabilities": [
                    "default",
                    {
                        "identifier": "production-updater",
                        "description": "Allow the main window to check and install signed AngelBot updates.",
                        "windows": ["main"],
                        "permissions": ["updater:default"],
                    },
                ]
            }
        },
    }
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(config, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def file_hash(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def set_shortcut(link: Path, target: Path) -> None:
    """Replace the shortcut only after Windows can resolve the new one."""
    link.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=link.parent) as directory:
        pending = Path(directory) / link.name
        subprocess.run([
            "powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
            "$ErrorActionPreference = 'Stop'; $shell = New-Object -ComObject WScript.Shell; "
            "$link = $shell.CreateShortcut($env:BUILD_SHORTCUT); "
            "$link.TargetPath = $env:BUILD_DESTINATION; $link.WorkingDirectory = (Get-Location).Path; "
            "$link.Save(); if ($shell.CreateShortcut($env:BUILD_SHORTCUT).TargetPath "
            "-ne $env:BUILD_DESTINATION) {throw 'Shortcut target mismatch'}",
        ], cwd=target.parent, env={**os.environ, "BUILD_SHORTCUT": str(pending),
                                  "BUILD_DESTINATION": str(target)}, check=True)
        pending.replace(link)


def link_windows_build() -> int:
    """Packaging an installer must never change the daily desktop binary."""
    if os.name != "nt":
        return 0
    target = Path(os.environ.get("CARGO_TARGET_DIR") or ROOT / "src-tauri/target")
    folder = target.resolve() / "release/bundle/nsis"
    if not folder.is_dir() or not any(folder.glob("*.exe")):
        raise FileNotFoundError(f"NSIS installer not found in {folder}")
    set_shortcut(ROOT / "dist/windows/installers/Installers (default NSIS).lnk", folder)
    return 0


# Both notification implementations recognize this suffix for an unpackaged app.
LOCAL_EXE = Path("target/release/angelbot.exe")
DAILY_LINK = "AngelBot (default release).lnk"


def desktop_revision() -> tuple[str, str]:
    def git(*args: str) -> str:
        return subprocess.check_output(["git", *args], cwd=ROOT, text=True, encoding="utf-8").strip()

    if git("status", "--porcelain", "--untracked-files=all"):
        raise RuntimeError("Commit the verified changes before building the daily desktop.")
    return git("rev-parse", "HEAD"), git("rev-parse", "HEAD^{tree}")


def install_desktop(release: Path, output: Path, revision: tuple[str, str]) -> None:
    """Keep the last working directory intact until the replacement is verified."""
    current = output / "current"
    output.mkdir(parents=True, exist_ok=True)
    if current.is_symlink() or (current.exists() and not current.is_dir()):
        raise RuntimeError(f"Expected a local directory at {current}")
    source = release / "angelbot.exe"
    now = datetime.now(timezone.utc)
    metadata = {
        "version": load_json(PACKAGE_JSON)["version"], "commit": revision[0], "tree": revision[1],
        "built_at": now.isoformat(), "sha256": file_hash(source),
    }
    link = output / DAILY_LINK
    old_exe = current / LOCAL_EXE
    old_hash = file_hash(old_exe) if old_exe.is_file() else None
    if old_hash == metadata["sha256"]:
        try:
            old = load_json(current / "build.json")
            datetime.fromisoformat(old["built_at"]).astimezone()
        except (OSError, ValueError, TypeError, KeyError, OverflowError):
            old = {}
        if all(old.get(k) == metadata[k] for k in ("version", "commit", "tree", "sha256")):
            set_shortcut(link, old_exe)
            print(f"Already current: {revision[0][:10]}")
            return
    with tempfile.TemporaryDirectory(dir=output) as folder:
        staged = Path(folder) / "current"
        exe = staged / LOCAL_EXE
        exe.parent.mkdir(parents=True)
        shutil.copy2(source, exe)
        if file_hash(exe) != metadata["sha256"]:
            raise RuntimeError("Desktop copy failed verification")
        resources = exe.parent / "_up_"
        resources.mkdir()
        for name in ("LICENSE", "THIRD_PARTY_NOTICES.txt"):
            shutil.copy2(ROOT / name, resources / name)
        (staged / "build.json").write_text(json.dumps(metadata, indent=2) + "\n", encoding="utf-8")
        previous = None
        if current.exists():
            label = old_hash[:10] if old_hash else "incomplete"
            previous = output / "previous" / f"{now:%Y%m%d-%H%M%S%f}-{label}"
            previous.parent.mkdir(exist_ok=True)
            current.rename(previous)
        try:
            staged.rename(current)
            set_shortcut(link, current / LOCAL_EXE)
        except BaseException:
            if not staged.exists() and current.exists():
                current.rename(staged)
            if previous is not None:
                previous.rename(current)
            raise
    print(f"Desktop {metadata['version']} @ {revision[0][:10]}  {metadata['sha256']}\n{current / LOCAL_EXE}")


def build_desktop() -> int:
    if os.name != "nt":
        raise RuntimeError("The local desktop build requires Windows.")
    if errors := check_release(None):
        raise RuntimeError("\n".join(errors))
    revision = desktop_revision()
    output = ROOT / "dist/windows"
    target_dir = ROOT / "src-tauri/target/local-desktop"
    # This command always builds the normal profile. Never infer a deliverable from
    # whichever trial, test executable or installer happened to be created last.
    # If Cargo selects a different target triple, fail rather than relabel an old binary.
    cached = target_dir / "release/angelbot.exe"
    if cached.resolve() != cached:
        raise RuntimeError("Refusing a redirected local build cache")
    cached.unlink(missing_ok=True)
    subprocess.run(["npm.cmd", "run", "tauri", "--", "build", "--no-bundle"], cwd=ROOT,
                   env={**os.environ, "CARGO_TARGET_DIR": str(target_dir),
                        "ANGELBOT_LOCAL_MARKS": "1"}, check=True)
    if desktop_revision() != revision:
        raise RuntimeError("Source changed during the build. Keeping the previous desktop.")
    if not cached.is_file():
        raise FileNotFoundError(f"Expected fresh desktop executable at {cached}")
    subprocess.run([
        "powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
        "if (Get-Process -Name angelbot -ErrorAction SilentlyContinue | "
        "Where-Object Path -eq $env:DAILY_APP) {throw 'Exit the daily AngelBot before updating'}",
    ], env={**os.environ, "DAILY_APP": str(output / "current" / LOCAL_EXE)}, check=True)
    install_desktop(target_dir / "release", output, revision)
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    subcommands = parser.add_subparsers(dest="command", required=True)
    subcommands.add_parser("link-windows-build", help="link the installer output without changing the daily app")

    subcommands.add_parser("desktop", help="build, verify and update the daily Windows app")
    check_parser = subcommands.add_parser("check", help="validate release invariants")
    check_parser.add_argument("--tag", help="require this release tag to match the project version")
    check_parser.add_argument(
        "--current-tag",
        action="store_true",
        help="validate the exact Git tag currently pointing at HEAD",
    )

    write_parser = subcommands.add_parser(
        "write-updater-config",
        help="write the CI-only signed-updater overlay config",
    )
    write_parser.add_argument("--output", type=Path, default=DEFAULT_RELEASE_CONFIG)
    args = parser.parse_args()

    if args.command == "desktop":
        return build_desktop()
    if args.command == "link-windows-build":
        return link_windows_build()

    if args.command == "check":
        tag = current_tag() if args.current_tag else args.tag
        if args.current_tag and tag is None:
            print("[FAIL] HEAD is not at an exact release tag", file=sys.stderr)
            return 1
        errors = check_release(tag)
        if errors:
            print("Release preflight failed:", file=sys.stderr)
            for error in errors:
                print(f"  - {error}", file=sys.stderr)
            return 1
        print("Release preflight passed.")
        return 0

    public_key = os.environ.get("TAURI_UPDATER_PUBLIC_KEY", "")
    try:
        write_updater_config(args.output, public_key)
    except ValueError as error:
        print(f"[FAIL] {error}", file=sys.stderr)
        return 1
    print(f"Wrote updater release config: {args.output}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
