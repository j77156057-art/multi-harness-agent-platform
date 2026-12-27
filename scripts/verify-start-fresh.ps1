# verify-start-fresh.ps1 - isolated end-to-end check for start-fresh.ps1.
#
# What it does (Windows only):
#   1. copies this checkout's backend/office sources into a throwaway root,
#      junctioning .venv and office/node_modules so the real checkout and its
#      data/ directory are never touched;
#   2. starts the copied start-fresh.ps1 on free ports with a guarded PATH and
#      an isolated HOME, project, group and admin identity;
#   3. checks backend/office/token/project/bootstrap state, then drops a stub
#      codex.cmd into the guarded PATH and waits for the watch loop to register
#      the CLI, add the member and start its worker + administrator worker;
#   4. kills scheduler, runtime, backend and office one by one and checks the
#      watch loop restarts each of them; kills the office process tree and
#      checks exactly one replacement; checks a wrong-project invocation is
#      refused and an idempotent re-run reuses everything without rotating keys;
#   5. removes a member and checks the watcher does not put it back;
#   6. always kills the test's own processes, removes junctions safely before
#      deleting the throwaway root, and checks ports/processes/dir are gone.
#
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File scripts\verify-start-fresh.ps1
#        (pass -KeepWorkdir to keep the temp root for inspection; processes are still killed)
#        (pass -ForceVenv to exercise the no-checkout-.venv path that CI uses)
#
# ASCII only on purpose: Windows PowerShell 5.1 parses .ps1 with the active ANSI
# code page unless a BOM says otherwise (see checks-ascii.ps1).
[CmdletBinding()]
param(
    [int]$WatchInterval = 3,
    [switch]$KeepWorkdir,
    [switch]$ForceVenv
)

$ErrorActionPreference = 'Stop'

if ($env:OS -ne 'Windows_NT') {
    Write-Host '[start-fresh-e2e] skip: this end-to-end check is Windows only'
    exit 0
}

$script:RepoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$script:Root = ''
$script:Base = ''
$script:OfficeUrl = ''
$script:Project = ''
$script:Group = ''
$script:Admin = ''
$script:BackendPort = 0
$script:OfficePort = 0
$script:BinDir = ''
$script:StartProcess = $null
$script:StartOut = ''
$script:StartErr = ''
$script:PowerShellExe = 'powershell.exe'
$script:SavedEnv = @{}
$script:Decoys = @()
$script:Checks = 0
$script:StartedAt = Get-Date
$script:TaskKill = Join-Path $env:SystemRoot 'System32\taskkill.exe'
$script:Phase = 'setup'

function Write-Step([string]$Text) {
    Write-Host "[start-fresh-e2e] $Text"
}

function Assert-True([bool]$Condition, [string]$Message) {
    $script:Checks += 1
    if (-not $Condition) { throw "assertion failed: $Message" }
}

function Assert-Equal($Actual, $Expected, [string]$Message) {
    $script:Checks += 1
    if ($Actual -ne $Expected) {
        throw "assertion failed: $Message (expected '$Expected', got '$Actual')"
    }
}

function Set-TestEnv([string]$Name, [string]$Value) {
    if (-not $script:SavedEnv.ContainsKey($Name)) {
        $script:SavedEnv[$Name] = [Environment]::GetEnvironmentVariable($Name, 'Process')
    }
    if ($null -eq $Value) {
        Remove-Item -Path "Env:\$Name" -ErrorAction SilentlyContinue
    } else {
        Set-Item -Path "Env:\$Name" -Value $Value
    }
}

function Restore-TestEnv {
    foreach ($name in @($script:SavedEnv.Keys)) {
        $value = $script:SavedEnv[$name]
        if ($null -eq $value) {
            Remove-Item -Path "Env:\$name" -ErrorAction SilentlyContinue
        } else {
            Set-Item -Path "Env:\$name" -Value $value
        }
    }
    $script:SavedEnv.Clear()
}

function Invoke-Robocopy([string]$Source, [string]$Destination, [string[]]$ExcludeDirs = @()) {
    $roboArgs = @($Source, $Destination, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/NP', '/R:2', '/W:1')
    if ($ExcludeDirs.Count -gt 0) {
        $roboArgs += '/XD'
        $roboArgs += $ExcludeDirs
    }
    & robocopy @roboArgs | Out-Null
    if ($LASTEXITCODE -ge 8) {
        throw "robocopy failed ($LASTEXITCODE): $Source -> $Destination"
    }
}

function Get-FreePort {
    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
    $listener.Start()
    try {
        $endpoint = [System.Net.IPEndPoint]$listener.LocalEndpoint
        return [int]$endpoint.Port
    } finally {
        $listener.Stop()
    }
}

function Test-PortFree([int]$Port) {
    $listener = $null
    try {
        $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $Port)
        $listener.Start()
        return $true
    } catch {
        return $false
    } finally {
        if ($listener) { $listener.Stop() }
    }
}

function Invoke-HttpJson {
    param(
        [string]$Url,
        [string]$Method = 'GET',
        [string]$Token = '',
        $Body = $null,
        [int]$TimeoutSec = 20
    )
    $headers = @{}
    if ($Token) { $headers['Authorization'] = "Bearer $Token" }
    # Pass parameters explicitly: splatting a hashtable into Invoke-WebRequest
    # on Windows PowerShell 5.1 can fail with null-reference errors (and with
    # some parameter sets exit the host silently), while explicit arguments work.
    try {
        if ($null -ne $Body) {
            $json = $Body | ConvertTo-Json -Compress -Depth 10
            $response = Invoke-WebRequest -Uri $Url -Method $Method -Headers $headers -TimeoutSec $TimeoutSec -UseBasicParsing -ContentType 'application/json; charset=utf-8' -Body ([System.Text.Encoding]::UTF8.GetBytes($json))
        } else {
            $response = Invoke-WebRequest -Uri $Url -Method $Method -Headers $headers -TimeoutSec $TimeoutSec -UseBasicParsing
        }
        $data = $null
        if ($response.Content) { $data = $response.Content | ConvertFrom-Json }
        return [pscustomobject]@{ Ok = $true; Status = [int]$response.StatusCode; Data = $data; Error = '' }
    } catch {
        $status = 0
        if ($_.Exception.Response) { $status = [int]$_.Exception.Response.StatusCode }
        return [pscustomobject]@{ Ok = $false; Status = $status; Data = $null; Error = $_.Exception.Message }
    }
}

function Read-TextAuto([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return '' }
    try {
        $bytes = [System.IO.File]::ReadAllBytes($Path)
    } catch {
        return ''
    }
    if ($bytes.Length -eq 0) { return '' }
    if ($bytes.Length -ge 2 -and $bytes[0] -eq 0xFF -and $bytes[1] -eq 0xFE) {
        return [System.Text.Encoding]::Unicode.GetString($bytes, 2, $bytes.Length - 2)
    }
    if ($bytes.Length -ge 2 -and $bytes[0] -eq 0xFE -and $bytes[1] -eq 0xFF) {
        return [System.Text.Encoding]::BigEndianUnicode.GetString($bytes, 2, $bytes.Length - 2)
    }
    if ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) {
        return [System.Text.Encoding]::UTF8.GetString($bytes, 3, $bytes.Length - 3)
    }
    $sample = [Math]::Min($bytes.Length, 400)
    $zeros = 0
    for ($i = 0; $i -lt $sample; $i++) { if ($bytes[$i] -eq 0) { $zeros += 1 } }
    if ($zeros -gt ($sample / 4)) { return [System.Text.Encoding]::Unicode.GetString($bytes) }
    return [System.Text.Encoding]::UTF8.GetString($bytes)
}

function Get-LogTail([string]$Path, [int]$Lines = 50) {
    $text = Read-TextAuto $Path
    if (-not $text) { return '' }
    return ((@($text -split "\r?\n") | Select-Object -Last $Lines) -join "`n")
}

function Read-TokenFile([string]$Name) {
    $path = Join-Path $script:Root ("data\" + $Name + '.key')
    if (-not (Test-Path -LiteralPath $path)) { return '' }
    try { $text = (Get-Content -Raw -LiteralPath $path).Trim() } catch { return '' }
    if ($text -match '^apt_[a-f0-9]{64}$') { return $text }
    return ''
}

function Get-RootProcesses {
    if (-not $script:Root) { return @() }
    $rows = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
    $matched = @()
    foreach ($row in $rows) {
        if ($row.ProcessId -eq $PID) { continue }
        if ($row.CommandLine -and $row.CommandLine.IndexOf($script:Root, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
            $matched += $row
        }
    }
    return $matched
}

function Get-RootByRegex([string]$Pattern) {
    $rx = [regex]::new($Pattern, [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
    $matched = @()
    foreach ($row in (Get-RootProcesses)) {
        if ($row.CommandLine -and $rx.IsMatch($row.CommandLine)) { $matched += $row }
    }
    return $matched
}

# Python 3.13's venv python.exe is a launcher: it starts the real interpreter as a
# child with the same command line. Both processes answer CIM queries, so collapse
# a launcher/child pair to the launcher before counting roles or tracking PIDs.
# Killing the launcher with taskkill /T also stops the interpreter.
function Select-CanonicalPythonRows($Rows) {
    $rows = @($Rows)
    if ($rows.Count -le 1) { return $rows }
    $ids = @{}
    foreach ($row in $rows) { $ids[[int]$row.ProcessId] = $true }
    $kept = @()
    foreach ($row in $rows) {
        $parentId = [int]$row.ParentProcessId
        if ($parentId -ne [int]$row.ProcessId -and $ids.ContainsKey($parentId)) { continue }
        $kept += $row
    }
    return $kept
}

function Get-PythonRoleRows([string]$Module) {
    $pattern = '(^|\s)-m\s+"?app\.' + [regex]::Escape($Module) + '"?(\s|$)'
    return @(Select-CanonicalPythonRows @(Get-RootByRegex $pattern))
}

function Get-PythonWorkerRows([string]$Module, [string]$Flag, [string]$Id, [string]$Group) {
    $options = [System.Text.RegularExpressions.RegexOptions]::IgnoreCase
    $rxModule = [regex]::new('(^|\s)-m\s+"?app\.' + [regex]::Escape($Module) + '"?(\s|$)', $options)
    $rxFlag = [regex]::new('(^|\s)' + [regex]::Escape($Flag) + '\s+"?' + [regex]::Escape($Id) + '"?(\s|$)', $options)
    $rxGroup = [regex]::new('(^|\s)--group\s+"?' + [regex]::Escape($Group) + '"?(\s|$)', $options)
    $matched = @()
    foreach ($row in (Get-RootProcesses)) {
        $line = [string]$row.CommandLine
        if ($line -and $rxModule.IsMatch($line) -and $rxFlag.IsMatch($line) -and $rxGroup.IsMatch($line)) {
            $matched += $row
        }
    }
    return @(Select-CanonicalPythonRows $matched)
}

function Get-OfficeMainRows {
    if (-not $script:StartProcess) { return @() }
    $parentId = [int]$script:StartProcess.Id
    $rows = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue)
    return @($rows | Where-Object {
        [int]$_.ParentProcessId -eq $parentId -and $_.CommandLine -like '*start-office.mjs*'
    })
}

function Get-SinglePid([string]$Label, [scriptblock]$Selector) {
    $rows = @(& $Selector)
    if ($rows.Count -ne 1) { throw "${Label}: expected exactly one process, found $($rows.Count)" }
    return [int]$rows[0].ProcessId
}

function Wait-NewPid([string]$Label, [int]$OldPid, [int]$TimeoutSec, [scriptblock]$Selector) {
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    while ((Get-Date) -lt $deadline) {
        $rows = @(& $Selector)
        if ($rows.Count -eq 1 -and [int]$rows[0].ProcessId -ne $OldPid) { return [int]$rows[0].ProcessId }
        Start-Sleep -Milliseconds 500
    }
    throw "timed out waiting for $Label to restart within $TimeoutSec seconds"
}

function Wait-Until([string]$Label, [int]$TimeoutSec, [scriptblock]$Condition) {
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    $lastError = ''
    $lastNote = Get-Date
    while ((Get-Date) -lt $deadline) {
        try {
            $value = & $Condition
            if ($value) { return $value }
        } catch {
            $lastError = $_.Exception.Message
        }
        if (((Get-Date) - $lastNote).TotalSeconds -ge 10) {
            Write-Step "still waiting for $Label..."
            $lastNote = Get-Date
        }
        Start-Sleep -Milliseconds 500
    }
    if ($lastError) { throw "timed out waiting for $Label within $TimeoutSec seconds (last error: $lastError)" }
    throw "timed out waiting for $Label within $TimeoutSec seconds"
}

function Stop-PidTree([int]$ProcessId, [string]$Label = 'process') {
    if ($ProcessId -le 0) { return }
    try {
        $null = Start-Process -FilePath $script:TaskKill -ArgumentList "/PID $ProcessId /T /F" -WindowStyle Hidden -Wait -PassThru
    } catch {
        # taskkill exits non-zero when the process is already gone.
    }
    Write-Step "stopped $Label (pid $ProcessId)"
}

function Wait-BackendReady([int]$TimeoutSec) {
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    $lastNote = Get-Date
    while ((Get-Date) -lt $deadline) {
        $result = Invoke-HttpJson -Url "$($script:Base)/health" -TimeoutSec 3
        if ($result.Ok -and $result.Data -and $result.Data.status -and $result.Data.config -and [string]$result.Data.config.auth_mode -eq 'enforce') {
            return $result.Data
        }
        if ($script:StartProcess -and $script:StartProcess.HasExited) {
            throw "start-fresh exited before the backend became ready (exit code $($script:StartProcess.ExitCode))"
        }
        if (((Get-Date) - $lastNote).TotalSeconds -ge 10) {
            Write-Step 'still waiting for backend health...'
            $lastNote = Get-Date
        }
        Start-Sleep -Milliseconds 500
    }
    throw "timed out waiting for enforced-auth backend health at $($script:Base)/health"
}

function Wait-OfficeReady([int]$TimeoutSec, [string]$Project, [string]$Group) {
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    $lastNote = Get-Date
    while ((Get-Date) -lt $deadline) {
        $result = Invoke-HttpJson -Url "$($script:OfficeUrl)/api/formal/status" -TimeoutSec 5
        if ($result.Ok -and $result.Data) {
            $data = $result.Data
            if ($data.configured -and $data.connected -and [string]$data.project_id -eq $Project -and [string]$data.group_id -eq $Group) {
                return $data
            }
        }
        if ($script:StartProcess -and $script:StartProcess.HasExited) {
            throw "start-fresh exited before the office became ready (exit code $($script:StartProcess.ExitCode))"
        }
        if (((Get-Date) - $lastNote).TotalSeconds -ge 10) {
            Write-Step "still waiting for office scope $Project/$Group..."
            $lastNote = Get-Date
        }
        Start-Sleep -Milliseconds 500
    }
    throw "timed out waiting for office configured/connected on $Project/$Group at $($script:OfficeUrl)"
}

function Get-Members {
    $token = Read-TokenFile 'office-operator'
    $encoded = [uri]::EscapeDataString($script:Group)
    $result = Invoke-HttpJson -Url "$($script:Base)/api/v1/groups/$encoded/members" -Token $token
    if (-not $result.Ok -or -not $result.Data) { return @() }
    return @($result.Data.members | ForEach-Object { [string]$_.harness_id })
}

function Get-HarnessIds {
    $token = Read-TokenFile 'office-operator'
    $result = Invoke-HttpJson -Url "$($script:Base)/api/v1/harnesses" -Token $token
    if (-not $result.Ok -or -not $result.Data) { return @() }
    return @($result.Data.harnesses | ForEach-Object { [string]$_.harness_id })
}

function Dump-Diagnostics {
    Write-Host '[start-fresh-e2e] --- diagnostics ---'
    Write-Host "workdir: $($script:Root)"
    $files = @(
        @('start-fresh.out', $script:StartOut),
        @('start-fresh.err', $script:StartErr)
    )
    if ($script:Root) {
        $logDir = Join-Path $script:Root 'data\logs'
        if (Test-Path -LiteralPath $logDir) {
            foreach ($file in @(Get-ChildItem -LiteralPath $logDir -Filter '*.err.log' -ErrorAction SilentlyContinue)) {
                $files += @(("data/logs/" + $file.Name), $file.FullName)
            }
        }
    }
    foreach ($entry in $files) {
        if (-not $entry[1]) { continue }
        $tail = Get-LogTail $entry[1] 40
        if ($tail) {
            Write-Host "--- $($entry[0]) (tail) ---"
            Write-Host $tail
        }
    }
}

function Remove-Junction([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return }
    $item = Get-Item -LiteralPath $Path -Force
    if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        [System.IO.Directory]::Delete($Path, $false)
    }
}

function New-TestJunction([string]$Path, [string]$Target, [string]$Label) {
    $lastError = ''
    for ($attempt = 1; $attempt -le 4; $attempt++) {
        try {
            $null = New-Item -ItemType Junction -Path $Path -Target $Target -ErrorAction Stop
            return
        } catch {
            $lastError = $_.Exception.Message
            if (Test-Path -LiteralPath $Path) {
                $item = Get-Item -LiteralPath $Path -Force
                if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
                    [System.IO.Directory]::Delete($Path, $false)
                }
            }
            if ($attempt -lt 4) { Start-Sleep -Milliseconds (500 * $attempt) }
        }
    }
    throw "could not create $Label junction ($Path -> $Target): $lastError"
}

function Stop-TestResources {
    if ($script:StartProcess -and -not $script:StartProcess.HasExited) {
        Stop-PidTree ([int]$script:StartProcess.Id) 'start-fresh'
    }
    $deadline = (Get-Date).AddSeconds(25)
    while ((Get-Date) -lt $deadline) {
        $left = @(Get-RootProcesses)
        if ($left.Count -eq 0) { break }
        foreach ($row in $left) {
            if ($row.ProcessId -ne $PID) { Stop-PidTree ([int]$row.ProcessId) $row.Name }
        }
        Start-Sleep -Milliseconds 500
    }
    $remaining = @(Get-RootProcesses)
    if ($remaining.Count -gt 0) {
        $ids = ($remaining | ForEach-Object { $_.ProcessId }) -join ', '
        throw "test processes still running after cleanup: $ids"
    }
    foreach ($decoy in $script:Decoys) {
        if ($decoy -and -not $decoy.HasExited) { Stop-PidTree ([int]$decoy.Id) 'decoy process' }
    }
    Start-Sleep -Milliseconds 300
    foreach ($decoy in $script:Decoys) {
        if ($decoy) {
            $decoy.Refresh()
            if (-not $decoy.HasExited) { throw "decoy process $($decoy.Id) is still running after cleanup" }
        }
    }
}

function Remove-TestRoot {
    if (-not $script:Root -or -not (Test-Path -LiteralPath $script:Root)) { return }
    foreach ($link in @((Join-Path $script:Root '.venv'), (Join-Path $script:Root 'office\node_modules'))) {
        Remove-Junction $link
    }
    for ($attempt = 0; $attempt -lt 12 -and (Test-Path -LiteralPath $script:Root); $attempt++) {
        Remove-Item -LiteralPath $script:Root -Recurse -Force -ErrorAction SilentlyContinue
        if (Test-Path -LiteralPath $script:Root) { Start-Sleep -Milliseconds 500 }
    }
    if (Test-Path -LiteralPath $script:Root) { throw "could not remove throwaway root $($script:Root)" }
}

# Run a nested start-fresh invocation with output redirected to files (not pipes):
# a refusal can leave a background worker alive, and an inherited pipe would keep
# ReadToEndAsync waiting forever after the direct child exited. The batch wrapper
# also gives a reliable exit code (Start-Process polling leaves ExitCode null on
# Windows PowerShell 5.1). CleanupGroup stops workers the refused invocation may
# have started before reading the files.
function Invoke-StartFreshProcess([string[]]$Arguments, [int]$TimeoutSec, [string]$CleanupGroup = '') {
    $tag = [guid]::NewGuid().ToString('N').Substring(0, 8)
    $out = Join-Path $script:Root ("reinvoke-$tag.out.log")
    $err = Join-Path $script:Root ("reinvoke-$tag.err.log")
    $batch = Join-Path $script:Root ("reinvoke-$tag.cmd")
    $commandLine = '"' + $script:PowerShellExe + '" ' + ($Arguments -join ' ')
    $batchText = "@echo off`r`n$commandLine > `"$out`" 2> `"$err`"`r`nexit /b %ERRORLEVEL%`r`n"
    [System.IO.File]::WriteAllText($batch, $batchText, [System.Text.Encoding]::Default)
    $startInfo = New-Object System.Diagnostics.ProcessStartInfo
    $startInfo.FileName = Join-Path $env:SystemRoot 'System32\cmd.exe'
    $startInfo.Arguments = '/d /s /c ""' + $batch + '""'
    $startInfo.WorkingDirectory = $script:Root
    $startInfo.UseShellExecute = $false
    $startInfo.CreateNoWindow = $true
    $process = New-Object System.Diagnostics.Process
    $process.StartInfo = $startInfo
    [void]$process.Start()
    if (-not $process.WaitForExit($TimeoutSec * 1000)) {
        Stop-PidTree ([int]$process.Id) 'timed-out start-fresh invocation'
        throw "start-fresh invocation did not exit within $TimeoutSec seconds"
    }
    $process.WaitForExit()
    $code = [int]$process.ExitCode
    if ($CleanupGroup) {
        foreach ($row in @(Get-RootProcesses)) {
            if ($row.Name -match '^(python|node)\.exe$' -and $row.CommandLine -and $row.CommandLine.Contains($CleanupGroup)) {
                Stop-PidTree ([int]$row.ProcessId) "$CleanupGroup worker"
            }
        }
    }
    $outText = ''
    $errText = ''
    for ($attempt = 0; $attempt -lt 10; $attempt++) {
        $outText = Read-TextAuto $out
        $errText = Read-TextAuto $err
        if ($outText -or $errText) { break }
        Start-Sleep -Milliseconds 200
    }
    return [pscustomobject]@{ Code = $code; Out = $outText; Err = $errText }
}

# ------------------------------------------------------------------ main
$exitCode = 0
try {
    $nodeCommand = Get-Command node -ErrorAction Stop
    $nodeDir = Split-Path -Parent $nodeCommand.Source
    $pythonCommand = Get-Command python -ErrorAction SilentlyContinue
    $decoyPython = $null
    if ($pythonCommand) { $decoyPython = $pythonCommand.Source }
    $gitCommand = Get-Command git -ErrorAction Stop
    $gitDir = Split-Path -Parent $gitCommand.Source
    $psCommand = Get-Command powershell.exe -ErrorAction SilentlyContinue
    if ($psCommand) { $script:PowerShellExe = $psCommand.Source } else { $script:PowerShellExe = (Get-Process -Id $PID).Path }
    $repoVenv = Join-Path $script:RepoRoot '.venv'
    $repoVenvPython = Join-Path $repoVenv 'Scripts\python.exe'
    $repoModules = Join-Path $script:RepoRoot 'office\node_modules'
    if (-not (Test-Path -LiteralPath (Join-Path $repoModules 'vite\bin\vite.js'))) {
        throw 'office/node_modules is missing; run npm ci in office (or setup.ps1) before this check'
    }
    $tempBase = [System.IO.Path]::GetTempPath()
    if (-not $tempBase) { throw 'could not determine the temp directory' }
    $suffix = 'sfe2e-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
    $script:Root = Join-Path $tempBase ("ap-start-fresh-e2e-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
    if (Test-Path -LiteralPath $script:Root) { throw "throwaway root already exists: $($script:Root)" }
    $null = New-Item -ItemType Directory -Path $script:Root -Force
    $script:Project = "sf-project-$suffix"
    $script:Group = "sf-group-$suffix"
    $script:Admin = "sf-admin-$suffix"
    $script:BinDir = Join-Path $script:Root 'bin'
    $homeDir = Join-Path $script:Root 'home'
    $null = New-Item -ItemType Directory -Path $script:BinDir -Force
    $null = New-Item -ItemType Directory -Path $homeDir -Force
    Write-Step "working in $($script:Root)"

    # -- 1. throwaway source tree + junctions ------------------------------
    Invoke-Robocopy (Join-Path $script:RepoRoot 'backend') (Join-Path $script:Root 'backend') @('__pycache__', '.pytest_cache', '.ruff_cache', '.mypy_cache', 'tests')
    Invoke-Robocopy (Join-Path $script:RepoRoot 'office') (Join-Path $script:Root 'office') @('node_modules', 'dist', '.vite', 'screenshots', 'data')
    # The backend reads the spec (events, guards), review rules and verify profiles
    # from the repository root; without them service routes fail with HTTP 500.
    Invoke-Robocopy (Join-Path $script:RepoRoot 'docs') (Join-Path $script:Root 'docs')
    Invoke-Robocopy (Join-Path $script:RepoRoot 'tools') (Join-Path $script:Root 'tools') @('__pycache__', '.pytest_cache')
    foreach ($rootFile in @('review-rules.json', 'verify-profiles.json')) {
        $rootFilePath = Join-Path $script:RepoRoot $rootFile
        if (Test-Path -LiteralPath $rootFilePath) { Copy-Item -LiteralPath $rootFilePath -Destination (Join-Path $script:Root $rootFile) }
    }
    Copy-Item -LiteralPath (Join-Path $script:RepoRoot 'start-fresh.ps1') -Destination (Join-Path $script:Root 'start-fresh.ps1')
    Copy-Item -LiteralPath (Join-Path $script:RepoRoot 'setup.ps1') -Destination (Join-Path $script:Root 'setup.ps1')
    if (-not $ForceVenv -and (Test-Path -LiteralPath $repoVenvPython)) {
        New-TestJunction (Join-Path $script:Root '.venv') $repoVenv '.venv'
    } else {
        $basePython = (Get-Command python -ErrorAction Stop).Source
        Write-Step 'creating a throwaway .venv with --system-site-packages (the CI path)'
        & $basePython -m venv --system-site-packages (Join-Path $script:Root '.venv') 2>&1 | Out-Null
        if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath (Join-Path $script:Root '.venv\Scripts\python.exe'))) {
            throw 'could not create a throwaway .venv (python -m venv --system-site-packages)'
        }
    }
    New-TestJunction (Join-Path $script:Root 'office\node_modules') $repoModules 'office/node_modules'
    # The copied tree must never reach the developer's own data directory.
    foreach ($unexpected in @((Join-Path $script:Root 'data'), (Join-Path $script:Root 'wt'), (Join-Path $script:Root 'canonical.git'))) {
        if (Test-Path -LiteralPath $unexpected) { Remove-Item -LiteralPath $unexpected -Recurse -Force }
    }

    # -- 2. isolated environment + free ports -------------------------------
    $backendPort = Get-FreePort
    $officePort = Get-FreePort
    while ($officePort -eq $backendPort) { $officePort = Get-FreePort }
    $script:Base = "http://127.0.0.1:$backendPort"
    $script:OfficeUrl = "http://127.0.0.1:$officePort"
    Write-Step "ports: backend=$backendPort office=$officePort; project=$($script:Project) group=$($script:Group)"
    $envNames = @([Environment]::GetEnvironmentVariables('Process').Keys)
    $dropEnv = @('PYTHONPATH', 'PYTHONHOME', 'VIRTUAL_ENV', 'NODE_OPTIONS', 'NODE_PATH', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR')
    foreach ($name in $envNames) {
        if ($name -match '^(AP_|OFFICE_)' -or ($dropEnv -contains $name)) { Set-TestEnv $name $null }
    }
    $sysRoot = $env:SystemRoot
    $minPath = @(
        $script:BinDir,
        (Join-Path $sysRoot 'System32'),
        (Join-Path $sysRoot 'System32\WindowsPowerShell\v1.0'),
        $sysRoot,
        $nodeDir,
        $gitDir
    ) -join ';'
    Set-TestEnv 'PATH' $minPath
    Set-TestEnv 'HOME' $homeDir
    Set-TestEnv 'USERPROFILE' $homeDir
    Set-TestEnv 'AP_MODEL_HOME' $homeDir

    # Unrelated processes that look like a backend or office to the old global
    # process probes. They live outside this root and on no port this test uses,
    # so start-fresh must ignore them when deciding what is already running.
    $decoyMain = $null
    if ($decoyPython) {
        $decoyMain = Start-Process -FilePath $decoyPython -ArgumentList '-c', '"import time; time.sleep(900)"', '-m', 'app.main' -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $script:Root 'decoy-main.out.log') -RedirectStandardError (Join-Path $script:Root 'decoy-main.err.log')
        $script:Decoys += $decoyMain
    }
    $decoyOffice = Start-Process -FilePath $nodeCommand.Source -ArgumentList '-e', '"setInterval(function(){}, 1000)"', '--', 'scripts/start-office.mjs' -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $script:Root 'decoy-office.out.log') -RedirectStandardError (Join-Path $script:Root 'decoy-office.err.log')
    $script:Decoys += $decoyOffice
    Start-Sleep -Milliseconds 600
    if ($decoyMain) { Assert-True (-not $decoyMain.HasExited) 'decoy app.main process must be alive' }
    Assert-True (-not $decoyOffice.HasExited) 'decoy start-office.mjs process must be alive'
    Write-Step 'unrelated app.main / start-office.mjs decoys are running and must be ignored'

    # -- 3. launch start-fresh and assert the initial state ----------------
    $script:StartOut = Join-Path $script:Root 'start-fresh.out.log'
    $script:StartErr = Join-Path $script:Root 'start-fresh.err.log'
    $scriptFile = '"' + (Join-Path $script:Root 'start-fresh.ps1') + '"'
    $launchArgs = @(
        '-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $scriptFile,
        '-Url', $script:Base, '-OfficeUrl', $script:OfficeUrl,
        '-Project', $script:Project, '-Group', $script:Group, '-Admin', $script:Admin,
        '-WatchInterval', [string]$WatchInterval, '-NoBrowser'
    )
    $script:StartProcess = Start-Process -FilePath $script:PowerShellExe -ArgumentList $launchArgs -WorkingDirectory $script:Root -RedirectStandardOutput $script:StartOut -RedirectStandardError $script:StartErr -PassThru -WindowStyle Hidden
    Write-Step "start-fresh launched (pid $($script:StartProcess.Id)); waiting for backend + office"
    $null = Wait-BackendReady 150
    $initialOffice = Wait-OfficeReady 180 $script:Project $script:Group
    Assert-True (-not $script:StartProcess.HasExited) 'start-fresh must stay running in watch mode'
    $null = Wait-Until 'operator, admin and assistant token files' 45 {
        if ((Read-TokenFile 'office-operator') -and (Read-TokenFile $script:Admin) -and (Read-TokenFile 'office-assistant')) { return $true }
        return $false
    }
    Assert-Equal ([string]$initialOffice.project_id) $script:Project 'office status project'
    Assert-Equal ([string]$initialOffice.group_id) $script:Group 'office status group'
    foreach ($identity in @(
        @('office-operator', 'operator', 'human'),
        @($script:Admin, $script:Admin, 'harness'),
        @('office-assistant', 'office-assistant', 'harness')
    )) {
        $keyName = $identity[0]
        $token = Read-TokenFile $keyName
        $who = Invoke-HttpJson -Url "$($script:Base)/api/v1/auth/whoami" -Token $token
        Assert-True ($who.Ok -and $who.Data -and $who.Data.subject) "whoami must answer for $keyName"
        Assert-Equal ([string]$who.Data.subject.id) $identity[1] "whoami subject id for $keyName"
        Assert-Equal ([string]$who.Data.subject.type) $identity[2] "whoami subject type for $keyName"
    }
    $projectsResult = Invoke-HttpJson -Url "$($script:Base)/api/v1/projects" -Token (Read-TokenFile 'office-operator')
    Assert-True ($projectsResult.Ok -and $projectsResult.Data) 'project list must be readable'
    $projectRows = @($projectsResult.Data.projects | Where-Object { [string]$_.project_id -eq $script:Project })
    Assert-Equal $projectRows.Count 1 'fresh project must exist exactly once'
    $groupIds = @($projectRows[0].group_ids | ForEach-Object { [string]$_ })
    if ($groupIds.Count -eq 0 -and $projectRows[0].group_id) { $groupIds = @([string]$projectRows[0].group_id) }
    Assert-True ($groupIds -contains $script:Group) 'fresh group must belong to the project'
    $null = Wait-Until 'admin and assistant harness registration' 45 {
        $ids = @(Get-HarnessIds)
        return (($ids -contains $script:Admin) -and ($ids -contains 'office-assistant'))
    }
    $initialHarnesses = @(Get-HarnessIds)
    Assert-True ($initialHarnesses -notcontains 'codex') 'codex must not be registered before its CLI appears'
    Assert-Equal (@(Get-Members).Count) 0 'fresh group must start with an empty member roster'
    $backendPid = Get-SinglePid 'backend' { Get-PythonRoleRows 'main' }
    $runtimePid = Get-SinglePid 'runtime' { Get-PythonRoleRows 'runtime' }
    $schedulerPid = Get-SinglePid 'scheduler' { Get-PythonRoleRows 'scheduler' }
    $officePid = Get-SinglePid 'office' { Get-OfficeMainRows }
    Assert-Equal (@(Get-RootByRegex 'vite\\bin\\vite\.js').Count) 1 'exactly one vite dev server must belong to this root'
    Assert-Equal (@(Get-PythonWorkerRows 'adapter.formal_worker' '--harness-id' 'codex' $script:Group).Count) 0 'no member worker before its CLI is installed'
    Assert-Equal (@(Get-PythonWorkerRows 'admin.worker' '--admin-harness-id' $script:Admin $script:Group).Count) 0 'no admin worker before a CLI is installed'
    Assert-True (-not (Test-Path -LiteralPath (Join-Path $script:Root 'data\codex.key'))) 'no codex key before its CLI is installed'
    Assert-True (Test-Path -LiteralPath (Join-Path $script:Root 'canonical.git\HEAD')) 'start-fresh must prepare canonical.git before starting the runtime'
    Write-Step 'initial backend/runtime/scheduler/office and tokens verified (no workers yet)'

    # Oops: the Get-PythonRoleRows helper appends the app. prefix; callers
    # above pass the bare module suffix. (Kept explicit here for readability.)    # -- 4. drop a stub CLI; watch loop must provision it -------------------
    $stubText = "@echo off`r`nif `"%~1`"==`"--version`" (`r`n  echo codex-cli 0.0.0-start-fresh-e2e`r`n  exit /b 0`r`n)`r`necho start-fresh-e2e codex stub: only --version is implemented 1>&2`r`nexit /b 1`r`n"
    [System.IO.File]::WriteAllText((Join-Path $script:BinDir 'codex.cmd'), $stubText, [System.Text.Encoding]::ASCII)
    $script:Phase = 'watch provisioning'
    Write-Step 'installed stub codex.cmd in the guarded PATH; waiting for watch provisioning'
    $null = Wait-Until 'codex window provisioning through the watch loop' 120 {
        if (-not (Read-TokenFile 'codex')) { return $false }
        if (-not (Test-Path -LiteralPath (Join-Path $script:Root 'canonical.git\HEAD'))) { return $false }
        if (@(Get-PythonWorkerRows 'adapter.formal_worker' '--harness-id' 'codex' $script:Group).Count -ne 1) { return $false }
        if (@(Get-PythonWorkerRows 'admin.worker' '--admin-harness-id' $script:Admin $script:Group).Count -ne 1) { return $false }
        if (-not (@(Get-Members) -contains 'codex')) { return $false }
        return $true
    }
    Start-Sleep -Seconds 2
    Assert-True (-not $script:StartProcess.HasExited) 'start-fresh must survive provisioning a new CLI'
    $codexToken = Read-TokenFile 'codex'
    Assert-True ([bool]$codexToken) 'watch provisioning must issue data\codex.key'
    $codexWho = Invoke-HttpJson -Url "$($script:Base)/api/v1/auth/whoami" -Token $codexToken
    Assert-True ($codexWho.Ok -and $codexWho.Data -and $codexWho.Data.subject) 'whoami must answer for the provisioned codex window'
    Assert-Equal ([string]$codexWho.Data.subject.id) 'codex' 'provisioned codex token identity'
    Assert-True (@(Get-HarnessIds) -contains 'codex') 'watch loop must register the codex harness'
    Assert-True (@(Get-Members) -contains 'codex') 'watch loop must add the codex window to the project roster'
    Assert-True (Test-Path -LiteralPath (Join-Path $script:Root 'canonical.git\HEAD')) 'the provisioned worker must initialize canonical.git'
    $formalWorkerPid = Get-SinglePid 'codex formal worker' { Get-PythonWorkerRows 'adapter.formal_worker' '--harness-id' 'codex' $script:Group }
    $adminWorkerPid = Get-SinglePid 'administrator worker' { Get-PythonWorkerRows 'admin.worker' '--admin-harness-id' $script:Admin $script:Group }
    $roster = @(Get-Members)
    Assert-Equal $roster.Count 1 'only the newly provisioned codex window is on the roster'
    Assert-Equal $roster[0] 'codex' 'roster holds the codex window'
    Write-Step "watch loop registered codex, added the member and started workers (formal=$formalWorkerPid admin=$adminWorkerPid)"

    # -- 5. self-healing: kill each long-running role -----------------------
    $script:Phase = 'watchdog scheduler'
    $old = Get-SinglePid 'scheduler' { Get-PythonRoleRows 'scheduler' }
    Stop-PidTree $old 'scheduler'
    $schedulerPid = Wait-NewPid 'scheduler' $old 60 { Get-PythonRoleRows 'scheduler' }
    Assert-True ($schedulerPid -ne $old) 'scheduler must be restarted under a new pid'

    $script:Phase = 'watchdog runtime'
    $old = Get-SinglePid 'runtime' { Get-PythonRoleRows 'runtime' }
    Stop-PidTree $old 'runtime'
    $runtimePid = Wait-NewPid 'runtime' $old 60 { Get-PythonRoleRows 'runtime' }
    Assert-True ($runtimePid -ne $old) 'runtime must be restarted under a new pid'

    $script:Phase = 'watchdog backend'
    $old = Get-SinglePid 'backend' { Get-PythonRoleRows 'main' }
    Stop-PidTree $old 'backend'
    $backendPid = Wait-NewPid 'backend' $old 90 { Get-PythonRoleRows 'main' }
    $null = Wait-BackendReady 60
    $null = Wait-OfficeReady 60 $script:Project $script:Group
    Assert-True (-not $script:StartProcess.HasExited) 'start-fresh must survive a backend restart'
    Assert-Equal (Get-SinglePid 'codex formal worker' { Get-PythonWorkerRows 'adapter.formal_worker' '--harness-id' 'codex' $script:Group }) $formalWorkerPid 'backend, runtime and scheduler restarts must not replace the codex worker'
    Assert-Equal (Get-SinglePid 'administrator worker' { Get-PythonWorkerRows 'admin.worker' '--admin-harness-id' $script:Admin $script:Group }) $adminWorkerPid 'backend, runtime and scheduler restarts must not replace the administrator worker'
    Assert-True (@(Get-PythonWorkerRows 'assistant.worker' '--assistant-id' 'office-assistant' $script:Group).Count -le 1) 'watch loop must never start a second assistant worker'

    $script:Phase = 'watchdog office'
    $old = Get-SinglePid 'office' { Get-OfficeMainRows }
    Stop-PidTree $old 'office'
    $officePid = Wait-NewPid 'office' $old 150 { Get-OfficeMainRows }
    $null = Wait-OfficeReady 120 $script:Project $script:Group
    # The office process tree owns the window workers it spawned (they are
    # detached from each other but taskkill /T takes the whole tree). The watch
    # loop has to provision them again once the new office is answering.
    $null = Wait-Until 'codex and administrator workers after office restart' 90 {
        if (@(Get-PythonWorkerRows 'adapter.formal_worker' '--harness-id' 'codex' $script:Group).Count -ne 1) { return $false }
        if (@(Get-PythonWorkerRows 'admin.worker' '--admin-harness-id' $script:Admin $script:Group).Count -ne 1) { return $false }
        return $true
    }
    Start-Sleep -Seconds 2
    $newFormalWorkerPid = Get-SinglePid 'codex formal worker' { Get-PythonWorkerRows 'adapter.formal_worker' '--harness-id' 'codex' $script:Group }
    $newAdminWorkerPid = Get-SinglePid 'administrator worker' { Get-PythonWorkerRows 'admin.worker' '--admin-harness-id' $script:Admin $script:Group }
    Assert-True ($newFormalWorkerPid -ne $formalWorkerPid) 'office restart must re-provision the codex worker that died with the office process tree'
    $formalWorkerPid = $newFormalWorkerPid
    $adminWorkerPid = $newAdminWorkerPid
    Assert-True (-not $script:StartProcess.HasExited) 'start-fresh must survive an office restart'
    Assert-Equal (@(Get-RootByRegex 'vite\\bin\\vite\.js').Count) 1 'office restart must leave exactly one vite dev server for this root'
    Assert-Equal (@(Get-PythonRoleRows 'main').Count) 1 'backend restart must leave exactly one backend process'
    Write-Step "watch loop restarted scheduler=$schedulerPid runtime=$runtimePid backend=$backendPid office=$officePid and re-provisioned workers (formal=$formalWorkerPid admin=$adminWorkerPid)"

    # -- 6. wrong-project guard ---------------------------------------------
    $script:Phase = 'wrong-project guard'
    $wrongProject = "$($script:Project)-wrong"
    $wrongGroup = "$($script:Group)-wrong"
    $baseArgs = @(
        '-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $scriptFile,
        '-Url', $script:Base, '-OfficeUrl', $script:OfficeUrl,
        '-Project', $script:Project, '-Group', $script:Group, '-Admin', $script:Admin,
        '-NoBrowser'
    )
    $wrongArgs = @(
        '-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $scriptFile,
        '-Url', $script:Base, '-OfficeUrl', $script:OfficeUrl,
        '-Project', $wrongProject, '-Group', $wrongGroup, '-Admin', $script:Admin,
        '-AdminAdapter', 'claude-print', '-NoBrowser', '-NoWatch'
    )
    Write-Step 'invoking start-fresh with a different project against the same office (must be refused)'
    $wrong = Invoke-StartFreshProcess -Arguments $wrongArgs -TimeoutSec 120 -CleanupGroup $wrongGroup
    $wrongText = $wrong.Out + "`n" + $wrong.Err
    Assert-True ($wrong.Code -ne 0) 'wrong-project invocation must exit non-zero'
    Assert-True ($wrongText -match 'serving project') 'wrong-project refusal must explain which project the office serves'
    Assert-True ($wrongText.Contains($wrongProject)) 'wrong-project refusal must name the refused project'
    $null = Wait-OfficeReady 30 $script:Project $script:Group
    Assert-Equal (Get-SinglePid 'backend' { Get-PythonRoleRows 'main' }) $backendPid 'wrong-project invocation must not disturb the running backend'
    Assert-Equal (Get-SinglePid 'office' { Get-OfficeMainRows }) $officePid 'wrong-project invocation must not disturb the running office'
    Assert-Equal (Get-SinglePid 'codex formal worker' { Get-PythonWorkerRows 'adapter.formal_worker' '--harness-id' 'codex' $script:Group }) $formalWorkerPid 'wrong-project invocation must not disturb the codex worker'
    Assert-Equal (Get-SinglePid 'administrator worker' { Get-PythonWorkerRows 'admin.worker' '--admin-harness-id' $script:Admin $script:Group }) $adminWorkerPid 'wrong-project invocation must not disturb the administrator worker'
    Write-Step 'wrong-project invocation was refused and left the running stack intact'

    # -- 7. idempotent re-run -----------------------------------------------
    $script:Phase = 'idempotent re-run'
    $keyNames = @('office-operator', $script:Admin, 'office-assistant', 'codex')
    $keysBefore = @{}
    foreach ($keyName in $keyNames) { $keysBefore[$keyName] = Read-TokenFile $keyName }
    $rerun = Invoke-StartFreshProcess -Arguments ($baseArgs + @('-NoWatch')) -TimeoutSec 150
    if ($rerun.Code -ne 0) {
        $tail = (($rerun.Out + "`n" + $rerun.Err) -split "\r?\n" | Select-Object -Last 25) -join "`n"
        $script:Phase = 'idempotent re-run diagnostics'
        Write-Host $tail
    }
    Assert-Equal $rerun.Code 0 'idempotent re-run must exit 0'
    $rerunText = $rerun.Out + "`n" + $rerun.Err
    Assert-True ($rerunText -match 'backend already running') 'idempotent re-run must reuse the running backend'
    Assert-True ($rerunText -match 'office already running') 'idempotent re-run must reuse the running office'
    Assert-Equal (Get-SinglePid 'backend' { Get-PythonRoleRows 'main' }) $backendPid 'idempotent re-run must not replace the backend'
    Assert-Equal (Get-SinglePid 'runtime' { Get-PythonRoleRows 'runtime' }) $runtimePid 'idempotent re-run must not replace runtime'
    Assert-Equal (Get-SinglePid 'scheduler' { Get-PythonRoleRows 'scheduler' }) $schedulerPid 'idempotent re-run must not replace scheduler'
    Assert-Equal (Get-SinglePid 'office' { Get-OfficeMainRows }) $officePid 'idempotent re-run must not replace the office'
    Assert-Equal (Get-SinglePid 'codex formal worker' { Get-PythonWorkerRows 'adapter.formal_worker' '--harness-id' 'codex' $script:Group }) $formalWorkerPid 'idempotent re-run must not duplicate the codex worker'
    Assert-Equal (Get-SinglePid 'administrator worker' { Get-PythonWorkerRows 'admin.worker' '--admin-harness-id' $script:Admin $script:Group }) $adminWorkerPid 'idempotent re-run must not duplicate the administrator worker'
    Assert-Equal (@(Get-RootByRegex 'vite\\bin\\vite\.js').Count) 1 'idempotent re-run must not start a second vite dev server'
    foreach ($keyName in $keyNames) {
        Assert-Equal (Read-TokenFile $keyName) $keysBefore[$keyName] "idempotent re-run must not rotate $keyName"
    }
    Write-Step 'idempotent re-run exited 0 and reused every process and credential'

    # -- 8. removing a member must stick ------------------------------------
    $script:Phase = 'member removal persistence'
    $memberUrl = "$($script:Base)/api/v1/groups/$([uri]::EscapeDataString($script:Group))/members/codex"
    $removed = Invoke-HttpJson -Url $memberUrl -Method 'DELETE' -Token (Read-TokenFile 'office-operator')
    Assert-True $removed.Ok 'removing the codex member must succeed'
    Assert-True (-not (@(Get-Members) -contains 'codex')) 'removed member must be gone from the roster'
    Start-Sleep -Seconds ($WatchInterval * 2 + 3)
    Assert-True (-not (@(Get-Members) -contains 'codex')) 'watch loop must not re-add a member a person removed'
    Assert-True (-not $script:StartProcess.HasExited) 'start-fresh must still be running after the removal check'
    Write-Step 'member removal persisted across watch cycles'

    # Wait one more watch tick so a late bug in member reconciliation shows up.
    Start-Sleep -Seconds ($WatchInterval + 1)
    Assert-True (-not (@(Get-Members) -contains 'codex')) 'member removal must still stick on the next watch tick'
    Write-Step 'all live checks passed'
}
catch {
    $exitCode = 1
    Write-Host "[start-fresh-e2e] FAIL during $($script:Phase): $($_.Exception.Message)"
    try { Dump-Diagnostics } catch { Write-Host "[start-fresh-e2e] could not dump diagnostics: $($_.Exception.Message)" }
}
finally {
    $cleanupErrors = @()
    try { Stop-TestResources } catch { $cleanupErrors += $_.Exception.Message }
    foreach ($portEntry in @(@('backend', [int]$script:BackendPort), @('office', [int]$script:OfficePort))) {
        $port = [int]$portEntry[1]
        if ($port -le 0) { continue }
        $deadline = (Get-Date).AddSeconds(15)
        while (-not (Test-PortFree $port) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
        if (-not (Test-PortFree $port)) { $cleanupErrors += "$($portEntry[0]) port $port is still in use after cleanup" }
    }
    if ($script:Root -and (Test-Path -LiteralPath $script:Root)) {
        if ($KeepWorkdir) {
            Write-Step "keeping throwaway root: $($script:Root)"
        } else {
            try { Remove-TestRoot; Write-Step "removed throwaway root $($script:Root)" } catch { $cleanupErrors += $_.Exception.Message }
        }
    }
    Restore-TestEnv
    if ($cleanupErrors.Count -gt 0) {
        $exitCode = 1
        foreach ($message in $cleanupErrors) { Write-Host "[start-fresh-e2e] cleanup FAIL: $message" }
        try { Dump-Diagnostics } catch { }
    }
}

$elapsed = [math]::Round(((Get-Date) - $script:StartedAt).TotalSeconds, 1)
if ($exitCode -ne 0) {
    Write-Host "verify-start-fresh: FAILED ($($script:Checks) assertions, ${elapsed}s)"
    exit 1
}
Write-Host "verify-start-fresh: ok ($($script:Checks) assertions, ${elapsed}s)"
exit 0
