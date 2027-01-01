#!/usr/bin/env python3
"""Collects the licence texts of everything inside the release program. Usage: licenses.py TARGET > FILE"""
import json
import pathlib
import subprocess
import sys

root = pathlib.Path(__file__).resolve().parent.parent
meta = json.loads(subprocess.check_output(
    ["cargo", "metadata", "--format-version", "1", "--locked", "--all-features", "--filter-platform", sys.argv[1]], cwd=root / "rust"))


def section(title, files):
    print("=" * 78, title, "=" * 78, sep="\n")
    for f in files:
        print(f.read_text(errors="replace").strip(), "\n")


print("Dieses Programm enthält die folgenden Bestandteile Dritter.\n")
section("xterm.js – MIT", [root / "rust/assets/xterm-LICENSE"])
section("Protokolldetails und Laufwerks-Kennseiten aus MeshCommander/MeshCentral (Ylian Saint-Hilaire, Intel) – Apache-2.0", [root / "LICENSES/Apache-2.0.txt"])
for p in sorted(meta["packages"], key=lambda p: p["name"]):
    if p["id"] in meta["workspace_members"]:
        continue
    folder = pathlib.Path(p["manifest_path"]).parent
    files = sorted(f for pattern in ("LICEN[CS]E*", "COPYING*", "COPYRIGHT*", "NOTICE*", "openssl/LICENSE*") for f in folder.glob(pattern) if f.is_file())
    if not files:
        print(f"{p['name']}: keine Lizenzdatei im Paket, Lizenz {p['license']}", file=sys.stderr)
    section(f"{p['name']} {p['version']} – {p['license']} – {p['repository']}", files)
