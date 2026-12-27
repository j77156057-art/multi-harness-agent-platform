"""Regression guards for the Windows PowerShell startup scripts."""

from __future__ import annotations

import json
import shutil
import sqlite3
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
START_FORMAL = ROOT / "start-formal.ps1"


def test_start_formal_group_to_project_mapping(tmp_path):
    """The cross-group duplicate-worker guard must map groups to projects.

    Regression: Get-GroupToProject called an undefined ``$pythonExe``; the
    exception was swallowed and the map was always empty, so a second worker in
    another group of the same project was never treated as a conflict.
    """
    if sys.platform != "win32":
        pytest.skip("start-formal.ps1 is a Windows PowerShell entry point")
    powershell = shutil.which("powershell") or shutil.which("pwsh")
    if not powershell:
        pytest.skip("PowerShell is not available")

    (tmp_path / "data").mkdir()
    with sqlite3.connect(tmp_path / "data" / "state.db") as conn:
        conn.execute("CREATE TABLE groups(group_id TEXT PRIMARY KEY, project_id TEXT)")
        conn.executemany(
            "INSERT INTO groups(group_id, project_id) VALUES (?, ?)",
            [("G-A", "P-1"), ("G-B", "P-1"), ("G-C", "P-2")],
        )

    # The helper lives in tmp_path, so the extracted function resolves
    # $PSScriptRoot to the directory containing data/state.db.
    helper = tmp_path / "invoke.ps1"
    helper.write_text(
        "\n".join(
            [
                "param([string]$ScriptPath, [string]$PythonExe)",
                "$tokens = $null; $errors = $null",
                "$ast = [System.Management.Automation.Language.Parser]::ParseFile("
                "  $ScriptPath, [ref]$tokens, [ref]$errors)",
                'if ($errors.Count -gt 0) { throw "parse errors: $($errors[0].Message)" }',
                "$fn = $ast.FindAll({ param($node) $node -is",
                "  [System.Management.Automation.Language.FunctionDefinitionAst] -and",
                "  $node.Name -eq 'Get-GroupToProject' }, $true) | Select-Object -First 1",
                "if (-not $fn) { throw 'Get-GroupToProject not found' }",
                "$root = $PSScriptRoot",
                "$code = $fn.Extent.Text.Replace('$PSScriptRoot', '$root')",
                "Invoke-Expression $code",
                "$python = $PythonExe",
                "$map = Get-GroupToProject @('G-A', 'G-B', 'G-C', 'G-MISSING')",
                "$map | ConvertTo-Json -Compress",
            ]
        ),
        encoding="utf-8",
    )
    args = [powershell, "-NoProfile"]
    if Path(powershell).name.lower().startswith("powershell"):
        args += ["-ExecutionPolicy", "Bypass"]
    args += ["-File", str(helper), str(START_FORMAL), sys.executable]

    result = subprocess.run(args, capture_output=True, text=True, timeout=30, encoding="utf-8")

    assert result.returncode == 0, result.stderr or result.stdout
    lines = [line for line in result.stdout.splitlines() if line.strip()]
    assert json.loads(lines[-1]) == {"G-A": "P-1", "G-B": "P-1", "G-C": "P-2"}
