param(
    [string]$Url = 'http://127.0.0.1:8848',
    [string]$Group = 'office-formal',
    [string]$AdminHarnessId = 'codex-window-admin',
    [string]$CanonicalRepo = '',
    [string]$WorktreeRoot = '',
    [int]$ReviewRounds = 2
)

$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
$python = Join-Path $PSScriptRoot '.venv\Scripts\python.exe'
if (-not (Test-Path $python)) {
    throw 'Python environment is missing. Run .\setup.ps1 first.'
}

$tokenNames = @(
    'claude-code',
    'codebuddy-member-1',
    'opencode',
    'game-pi',
    'qoder-member-1',
    'qoder-member-2',
    'codex-window-admin'
)

# Issue a missing credential instead of making the operator create one.
#
# This used to be a bare throw ("Missing credential file: ..."). A credential is
# an `apt_`-prefixed string that only `python -m app.auth issue` can mint, and its
# plaintext is printed exactly once -- so "go make that file yourself" was never a
# workable instruction. Now the script mints whatever is missing and says so.
#
# The planner needs the harness to be registered first; `app.auth issue` refuses
# otherwise (loudly, with the reason), so that failure is reported as-is.
$dataDir = Join-Path $PSScriptRoot 'data'
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
$backendDir = Join-Path $PSScriptRoot 'backend'
foreach ($name in $tokenNames) {
    $tokenPath = Join-Path $dataDir "$name.key"
    $existing = ''
    if (Test-Path $tokenPath) {
        $existing = (Get-Content -Raw -Path $tokenPath -ErrorAction SilentlyContinue)
        if ($existing) { $existing = $existing.Trim() }
    }
    if ($existing -match '^apt_[a-f0-9]{64}$') { continue }
    Write-Host "[credential] $name has no usable token; issuing one..."
    Push-Location $backendDir
    try {
        $issued = & $python -m app.auth issue --type harness --id $name --label 'start-formal' --rotate 2>&1
        $issueCode = $LASTEXITCODE
    } finally {
        Pop-Location
    }
    if ($issueCode -ne 0) {
        throw "Could not issue a token for $name (exit $issueCode): $issued. Register that window first, then re-run .\start-formal.ps1"
    }
    try {
        $parsed = ($issued | Select-Object -Last 1) | ConvertFrom-Json
    } catch {
        throw "Token issuance for $name returned something unreadable: $issued"
    }
    if (-not $parsed.issued -or -not $parsed.issued.token) {
        throw "Token issuance for $name was refused: $($parsed.refused). Register that window first."
    }
    # The plaintext appears once: put it exactly where the worker reads it.
    Set-Content -Path $tokenPath -Value $parsed.issued.token -NoNewline -Encoding ascii
    Write-Host "[credential] $name issued -> data\$name.key"
}


$env:AP_AUTH_MODE = 'enforce'
$env:AP_ADMIN_SUBJECTS = $AdminHarnessId
$env:AP_ALLOCATION_REQUIRED_GROUPS = $Group
$env:AP_PORT = ([Uri]$Url).Port

if (-not $CanonicalRepo) { $CanonicalRepo = Join-Path $PSScriptRoot 'canonical.git' }
if (-not $WorktreeRoot) { $WorktreeRoot = Join-Path $PSScriptRoot 'wt' }
$backend = Join-Path $PSScriptRoot 'backend'
$logDir = Join-Path $PSScriptRoot 'data\logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$env:AP_CANONICAL_REPO = $CanonicalRepo
$env:AP_WORKTREE_ROOT = $WorktreeRoot

function Quote-Arg([string]$value) { return '"' + $value.Replace('"', '\"') + '"' }

# Do not start a second worker for the same group: two stacks on one group
# compete for the same tasks, and each of them half-believes the other one
# is doing the work.
#
# Note on counting processes: on Windows the venv's python.exe is a launcher
# that re-executes the real interpreter as a **child**, so one worker shows up
# as two python processes (launcher + interpreter). That pair is one worker,
# not two -- do not "fix" it by killing the child.
function Get-FormalWorkerPids([string]$marker) {
    $found = @()
    foreach ($proc in Get-CimInstance Win32_Process -Filter "Name = 'python.exe'" -ErrorAction SilentlyContinue) {
        if ($proc.CommandLine -and $proc.CommandLine -like "*$marker*") {
            $found += [int]$proc.ProcessId
        }
    }
    return $found
}

# Conflict detection is per PROJECT: one window may run one worker in each
# project's group (the office starts them per (window, group)), but a second
# set of member/admin/assistant workers inside the SAME project (even in a
# different group) would compete for the same work and must be refused.
# runtime / scheduler are global singletons: any running instance conflicts.
function Get-WorkerProcesses([string]$marker) {
    $found = @()
    foreach ($proc in Get-CimInstance Win32_Process -Filter "Name = 'python.exe'" -ErrorAction SilentlyContinue) {
        $cmd = [string]$proc.CommandLine
        if (-not $cmd -or $cmd -notlike "*$marker*") { continue }
        $workerGroup = ''
        if ($cmd -match '--group\s+"?([^\s"]+)') { $workerGroup = $Matches[1] }
        $found += [pscustomobject]@{ Pid = [int]$proc.ProcessId; Group = $workerGroup }
    }
    return $found
}

# Group -> project map. start-formal must decide about conflicts BEFORE the
# backend starts, so it reads data/state.db directly (read only; the schema is
# maintained by platform migrations: groups(group_id, project_id)).
function Get-GroupToProject([string[]]$groups) {
    $map = @{}
    $unique = @($groups | Where-Object { $_ } | Sort-Object -Unique)
    if ($unique.Count -eq 0) { return $map }
    $db = Join-Path $PSScriptRoot 'data\state.db'
    if (-not (Test-Path $db)) { return $map }
    # PowerShell 5.1 strips double quotes from native-exe arguments: pass the
    # group ids comma-separated and use only single quotes inside the Python code.
    $payload = @($unique) -join ','
    $code = 'import json,sqlite3,sys; gs=[g for g in sys.argv[1].split('','') if g]; conn=sqlite3.connect(sys.argv[2]); q=''SELECT group_id, project_id FROM groups WHERE group_id IN (%s)'' % '',''.join(''?''*len(gs)); print(json.dumps(dict(conn.execute(q, gs).fetchall())))'
    try {
        $out = & $python -c $code $payload $db 2>$null
        if ($LASTEXITCODE -eq 0 -and $out) {
            $parsed = $out | ConvertFrom-Json
            foreach ($prop in $parsed.PSObject.Properties) { $map[$prop.Name] = [string]$prop.Value }
        }
    } catch {
        # If the map cannot be read, fall back to exact-group matching; that
        # still refuses duplicate workers in the requested group.
    }
    return $map
}

$memberProcs = @(Get-WorkerProcesses 'app.adapter.formal_worker')
$adminProcs = @(Get-WorkerProcesses 'app.admin.worker')
$assistantProcs = @(Get-WorkerProcesses 'app.assistant.worker')
$scopedProcs = @($memberProcs + $adminProcs + $assistantProcs)
$workerGroups = @($scopedProcs | ForEach-Object { $_.Group } | Where-Object { $_ })
$projectMap = Get-GroupToProject (@($workerGroups) + @($Group))
$targetProject = ''
if ($projectMap.ContainsKey($Group)) { $targetProject = $projectMap[$Group] }

$conflicts = @()
$otherPids = @()
foreach ($proc in $scopedProcs) {
    $sameGroup = ($proc.Group -eq $Group)
    $sameProject = $false
    if ($targetProject -and $proc.Group -and $projectMap.ContainsKey($proc.Group)) {
        $sameProject = ($projectMap[$proc.Group] -eq $targetProject)
    }
    # A legacy process without --group cannot prove it belongs to another project;
    # treat it conservatively as a conflict.
    if ($sameGroup -or $sameProject -or -not $proc.Group) {
        $conflicts += $proc.Pid
    } else {
        $otherPids += $proc.Pid
    }
}
$existingRuntime = @(Get-FormalWorkerPids 'app.runtime')
$existingScheduler = @(Get-FormalWorkerPids 'app.scheduler')
$ids = @(@($conflicts) + @($existingRuntime) + @($existingScheduler) | Where-Object { $_ } | Sort-Object -Unique)
if ($ids.Count -gt 0) {
    $scope = if ($targetProject) { "project '$targetProject' (group '$Group')" } else { "group '$Group'" }
    throw ("Formal workers are already running for $scope or global services (pid: $($ids -join ', '))." +
        " Stop them first, otherwise two instances compete for the same tasks.")
}
if ($otherPids.Count -gt 0) {
    Write-Host "[worker] other projects already have workers (pid: $(($otherPids | Sort-Object -Unique) -join ', ')); left untouched."
}

function Start-Python([string]$title, [string[]]$arguments) {
    $argumentLine = ($arguments | ForEach-Object {
        if ($_ -match '[\s"]') { Quote-Arg $_ } else { $_ }
    }) -join ' '
    $safeTitle = $title -replace '[^A-Za-z0-9_.-]', '-'
    $stdout = Join-Path $logDir "$safeTitle.out.log"
    $stderr = Join-Path $logDir "$safeTitle.err.log"
    $process = Start-Process -FilePath $python -WorkingDirectory $backend -ArgumentList $argumentLine -RedirectStandardOutput $stdout -RedirectStandardError $stderr -PassThru -WindowStyle Hidden
    Start-Sleep -Milliseconds 500
    if ($process.HasExited) {
        $details = (Get-Content -Raw $stderr -ErrorAction SilentlyContinue).Trim()
        if (-not $details) { $details = "process exited with code $($process.ExitCode)" }
        throw "[$title] failed to start: $details"
    }
    Write-Host "[$title] started (pid $($process.Id))"
}

Start-Python 'backend' @('-m', 'app.main')
Start-Sleep -Seconds 2
try {
    $health = Invoke-RestMethod -TimeoutSec 5 "$Url/health"
    if ($health.status -ne 'ok' -or $health.config.auth_mode -ne 'enforce') {
        throw 'backend health check did not report auth_mode=enforce'
    }
} catch {
    throw "Formal backend did not become ready: $($_.Exception.Message)"
}

$common = @('--url', $Url, '--group', $Group, '--canonical-repo', $CanonicalRepo, '--worktree-root', $WorktreeRoot)
$members = @(
    @{ Id = 'claude-code'; Token = 'claude-code.key' },
    @{ Id = 'codebuddy-member-1'; Token = 'codebuddy-member-1.key' },
    @{ Id = 'opencode'; Token = 'opencode.key' },
    @{ Id = 'pi'; Token = 'game-pi.key' },
    @{ Id = 'qoder-member-1'; Token = 'qoder-member-1.key' },
    @{ Id = 'qoder-member-2'; Token = 'qoder-member-2.key' }
)
foreach ($member in $members) {
    $token = Join-Path $PSScriptRoot "data\$($member.Token)"
    Start-Python "member $($member.Id)" (@('-m', 'app.adapter.formal_worker') + $common + @('--harness-id', $member.Id, '--token-file', $token))
}
$adminToken = Join-Path $PSScriptRoot 'data\codex-window-admin.key'
Start-Python 'administrator' @('-m', 'app.admin.worker', '--url', $Url, '--group', $Group, '--admin-harness-id', $AdminHarnessId, '--token-file', $adminToken, '--review-rounds', $ReviewRounds)

# The verify/merge runtime. It runs the verification profile and the integration
# health check. It does NOT merge on its own since R10-fix-16: an approval means
# "may be merged", not "has been merged". The administrator harness confirms the
# merge right after it approves (it calls POST /api/v1/human/merge with the commit
# it just reviewed), and a person can confirm one by hand at the same route.
# Set AP_RUNTIME_AUTO_MERGE=1 to go back to the old behaviour (the runtime merges
# whatever is approved, and nobody can say who let it into the main tree).
Start-Python 'runtime' @('-m', 'app.runtime', '--loop', '--interval', '15')

# The sweeper family (app.scheduler): it is the only thing that recycles the
# worktrees of finished attempts.
#
# Without it the platform locks itself up: a merged task keeps its worktree
# forever, the concurrent-worktree cap (8) is slowly eaten by dead attempts,
# and then every new task fails to get a worktree -- "concurrent worktree cap
# reached (8/8)" -- burning its whole attempt budget in seconds and ending up
# stuck in 'ready' with a confusing "claim outcome was 'rejected'".
Start-Python 'scheduler' @('-m', 'app.scheduler', '--loop')

# The platform assistant (office-assistant): it answers the owner's private
# questions -- "why did this fail", "does this diff meet the acceptance",
# "what is missing to attach this new CLI".  It has a model and a voice, but no
# execution seat: the only write it owns is one private message, and every
# claim it makes must cite the step it read it from.
#
# Without this worker the office's "ask anytime" panel is a dead button: the
# platform shows the window as registered and online, and nobody answers.
$assistantToken = Join-Path $PSScriptRoot 'data\office-assistant.key'
$assistantUsable = $false
if (Test-Path $assistantToken) {
    $value = (Get-Content -Raw -Path $assistantToken -ErrorAction SilentlyContinue)
    if ($value -and $value.Trim() -match '^apt_[a-f0-9]{64}$') { $assistantUsable = $true }
}
if (-not $assistantUsable) {
    # Optional: an existing formal deployment may have the assistant harness
    # registered without a key file yet. Try to mint it; never make the whole
    # formal stack fail when the assistant is not part of that deployment.
    Write-Host '[assistant] no usable credential yet; trying to issue one for office-assistant...'
    $issueCode = 1
    $parsed = $null
    Push-Location $backend
    try {
        $issued = & $python -m app.auth issue --type harness --id office-assistant --label 'start-formal' --rotate 2>&1
        $issueCode = $LASTEXITCODE
    } finally {
        Pop-Location
    }
    if ($issueCode -eq 0) {
        try { $parsed = ($issued | Select-Object -Last 1) | ConvertFrom-Json } catch { $parsed = $null }
        if ($parsed -and $parsed.issued -and $parsed.issued.token) {
            Set-Content -Path $assistantToken -Value $parsed.issued.token -NoNewline -Encoding ascii
            $assistantUsable = $true
            Write-Host '[assistant] credential issued -> data\office-assistant.key'
        }
    }
    if (-not $assistantUsable) {
        Write-Host '[assistant] skipped: office-assistant is not registered (or its credential was refused).'
        Write-Host '[assistant] A blank environment should use start-fresh.ps1, which registers it.'
    }
}
if ($assistantUsable) {
    Start-Python 'assistant' @('-m', 'app.assistant.worker', '--url', $Url, '--group', $Group, '--assistant-id', 'office-assistant', '--token-file', $assistantToken)
}

Write-Host "Formal platform is ready at $Url"
Write-Host "Group: $Group; administrator: $AdminHarnessId"
Write-Host "Circulation rounds per plan: $ReviewRounds"
Write-Host 'Keep the opened worker windows running while submitting work through Agent Office.'
