param(
    [string]$Url = 'http://127.0.0.1:8848',
    [string]$OfficeUrl = 'http://127.0.0.1:4174',
    [string]$Project = 'fresh-project',
    [string]$Group = 'fresh-group',
    [string]$Admin = 'codex-window-admin',
    [string]$AdminAdapter = '',
    [int]$WatchInterval = 60,
    [switch]$RequireAllocation,
    [switch]$NoBrowser,
    [switch]$NoWatch
)

# start-fresh.ps1 - from "I just unzipped this" to "tasks can be dispatched".
#
# ASCII only on purpose: PowerShell 5.1 reads .ps1 files with the active ANSI
# code page unless a BOM says otherwise (see checks-ascii.ps1).
#
# What it does, in order (every step is idempotent - run it twice, nothing breaks):
#   1. installs the dependencies if they are missing (setup.ps1)
#   2. starts the backend in the forced-auth mode the office gateway requires
#   3. issues the operator token and the administrator window's token
#   4. creates the project + group
#   5. starts the loops that make a dispatched task actually finish:
#      verify/merge runtime, worktree sweeper, administrator worker
#   6. starts Agent Office and opens it
#   7. registers one window per CLI that is ALREADY installed on this machine,
#      and starts that window's worker (the office does the provisioning)
#   8. keeps watching: install another CLI in the office, and within
#      -WatchInterval seconds its window is registered and starts working.
#
# So the only thing left for a person is: open the office, install a CLI from the
# "Harness CLI" card, sign in to it. Everything else is already running.
#
# Why the last two steps exist: a worker whose CLI is not on PATH claims a task
# and then fails it (the platform counts that against the attempt budget). So a
# window is only started once its CLI answers --version.

$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

$python = Join-Path $PSScriptRoot '.venv\Scripts\python.exe'
$backend = Join-Path $PSScriptRoot 'backend'
$office = Join-Path $PSScriptRoot 'office'
$dataDir = Join-Path $PSScriptRoot 'data'
$logDir = Join-Path $dataDir 'logs'
$canonicalRepo = Join-Path $PSScriptRoot 'canonical.git'
$worktreeRoot = Join-Path $PSScriptRoot 'wt'

# Which CLI backs which window. Only the ones with an adapter are listed: a
# window here can take real tasks. Provider/adapter strings are the platform's
# own (backend/app/adapter/harnesses/*.py), not invented here.
$BaseTable = @{}
foreach ($entry in @(
    @{ Id = 'codex'; Name = 'Codex CLI'; Provider = 'openai'; Adapter = 'codex-exec' },
    @{ Id = 'claude-code'; Name = 'Claude Code'; Provider = 'anthropic'; Adapter = 'claude-print' },
    @{ Id = 'opencode'; Name = 'OpenCode'; Provider = 'sst'; Adapter = 'opencode-run' },
    @{ Id = 'qoder'; Name = 'Qoder CLI CN'; Provider = 'qoder'; Adapter = 'qoderclicn-print' },
    @{ Id = 'codebuddy'; Name = 'CodeBuddy'; Provider = 'tencent'; Adapter = 'codebuddy-print' },
    @{ Id = 'pi'; Name = 'Pi CLI'; Provider = 'ollama'; Adapter = 'pi-print' }
)) {
    $BaseTable[$entry.Id] = $entry
}

$script:Base = $Url
$script:OfficeUrl = $OfficeUrl

function Write-Step([string]$text) { Write-Host "[fresh] $text" }

function Get-Json([string]$path, [string]$token, [int]$timeoutSec = 30) {
    $headers = @{}
    if ($token) { $headers['Authorization'] = "Bearer $token" }
    try {
        $response = Invoke-WebRequest -Uri ($script:Base + $path) -Method Get -Headers $headers `
            -TimeoutSec $timeoutSec -UseBasicParsing
        if (-not $response.Content) { return $null }
        return ($response.Content | ConvertFrom-Json)
    } catch {
        $status = 0
        if ($_.Exception.Response) { $status = [int]$_.Exception.Response.StatusCode }
        return [pscustomobject]@{ __status = $status; __error = $_.Exception.Message }
    }
}

function Post-Json([string]$path, $body, [string]$token, [hashtable]$extraHeaders, [int]$timeoutSec = 60) {
    $headers = @{}
    if ($token) { $headers['Authorization'] = "Bearer $token" }
    if ($extraHeaders) { foreach ($key in $extraHeaders.Keys) { $headers[$key] = $extraHeaders[$key] } }
    $json = if ($null -eq $body) { '{}' } else { $body | ConvertTo-Json -Compress -Depth 8 }
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
    try {
        $response = Invoke-WebRequest -Uri ($script:Base + $path) -Method Post -Headers $headers `
            -ContentType 'application/json; charset=utf-8' -Body $bytes -TimeoutSec $timeoutSec -UseBasicParsing
        if (-not $response.Content) { return $null }
        return ($response.Content | ConvertFrom-Json)
    } catch {
        $status = 0
        if ($_.Exception.Response) { $status = [int]$_.Exception.Response.StatusCode }
        return [pscustomobject]@{ __status = $status; __error = $_.Exception.Message }
    }
}

function Test-Http([string]$url, [int]$timeoutSec = 3) {
    try {
        $response = Invoke-WebRequest -Uri $url -Method Get -TimeoutSec $timeoutSec -UseBasicParsing
        return [bool]($response.StatusCode -ge 200 -and $response.StatusCode -lt 300)
    } catch { return $false }
}

# The office gateway lives on a different port than the platform; these two keep
# the two addresses apart so a call cannot silently land on the wrong service.
function Get-Office([string]$path, [int]$timeoutSec = 30) {
    try {
        $response = Invoke-WebRequest -Uri ($script:OfficeUrl + $path) -Method Get `
            -TimeoutSec $timeoutSec -UseBasicParsing
        if (-not $response.Content) { return $null }
        return ($response.Content | ConvertFrom-Json)
    } catch { return $null }
}

function Post-Office([string]$path, $body, [int]$timeoutSec = 120) {
    $headers = @{ Origin = $script:OfficeUrl; 'X-Office-Formal' = '1' }
    $json = if ($null -eq $body) { '{}' } else { $body | ConvertTo-Json -Compress -Depth 8 }
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
    try {
        $response = Invoke-WebRequest -Uri ($script:OfficeUrl + $path) -Method Post -Headers $headers `
            -ContentType 'application/json; charset=utf-8' -Body $bytes -TimeoutSec $timeoutSec -UseBasicParsing
        if (-not $response.Content) { return $null }
        return ($response.Content | ConvertFrom-Json)
    } catch {
        $status = 0
        if ($_.Exception.Response) { $status = [int]$_.Exception.Response.StatusCode }
        return [pscustomobject]@{ __status = $status; __error = $_.Exception.Message }
    }
}

function Wait-Http([string]$url, [int]$seconds) {
    $deadline = (Get-Date).AddSeconds($seconds)
    while ((Get-Date) -lt $deadline) {
        if (Test-Http $url) { return $true }
        Start-Sleep -Milliseconds 500
    }
    return $false
}

function Issue-Token([string]$type, [string]$id) {
    Push-Location $backend
    try {
        $output = & $python -m app.auth issue --type $type --id $id --label 'start-fresh' --rotate 2>&1
        $code = $LASTEXITCODE
    } finally {
        Pop-Location
    }
    if ($code -ne 0) { return $null }
    try { $parsed = ($output | Select-Object -Last 1) | ConvertFrom-Json } catch { return $null }
    if (-not $parsed -or -not $parsed.issued -or -not $parsed.issued.token) { return $null }
    return [string]$parsed.issued.token
}

function Read-Key([string]$name) {
    $path = Join-Path $dataDir "$name.key"
    if (-not (Test-Path $path)) { return '' }
    $text = (Get-Content -Raw -Path $path -ErrorAction SilentlyContinue)
    if (-not $text) { return '' }
    $text = $text.Trim()
    if ($text -match '^apt_[a-f0-9]{64}$') { return $text }
    return ''
}

function Save-Key([string]$name, [string]$token) {
    New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
    Set-Content -Path (Join-Path $dataDir "$name.key") -Value $token -NoNewline -Encoding ascii
}

# Does the platform still accept this key, and is it the identity we think?
# 'unknown' means the backend did not answer a definite auth verdict; callers
# keep the existing key rather than rotating a possibly-working credential.
function Get-TokenVerdict([string]$token, [string]$subjectId, [string]$subjectType = 'harness') {
    if (-not $token) { return 'missing' }
    $who = Get-Json -path '/api/v1/auth/whoami' -token $token -timeoutSec 10
    if ($who -and $who.subject) {
        if ([string]$who.subject.id -eq $subjectId -and [string]$who.subject.type -eq $subjectType) { return 'ok' }
        return 'rejected'
    }
    $status = if ($who -and $who.__status) { [int]$who.__status } else { 0 }
    if ($status -eq 401 -or $status -eq 403) { return 'rejected' }
    return 'unknown'
}

function Start-Python([string]$title, [string[]]$arguments) {
    $safe = $title -replace '[^A-Za-z0-9_.-]', '-'
    $stdout = Join-Path $logDir "$safe.out.log"
    $stderr = Join-Path $logDir "$safe.err.log"
    $line = ($arguments | ForEach-Object { if ($_ -match '[\s"]') { '"' + $_.Replace('"', '\"') + '"' } else { $_ } }) -join ' '
    $process = Start-Process -FilePath $python -WorkingDirectory $backend -ArgumentList $line `
        -RedirectStandardOutput $stdout -RedirectStandardError $stderr -PassThru -WindowStyle Hidden
    Start-Sleep -Milliseconds 400
    if ($process.HasExited) {
        $details = (Get-Content -Raw $stderr -ErrorAction SilentlyContinue)
        if (-not $details) { $details = "exited with code $($process.ExitCode)" }
        Write-Step "WARNING: $title did not stay up: $details"
        return $null
    }
    Write-Step "$title started (pid $($process.Id))"
    return $process
}

# Is a long-running Python role from THIS checkout alive? Match the module flag
# exactly (so an argument or path that merely contains "app.scheduler" does
# not count) and require this script's root in the command line. Another
# instance running on a different port must not make this one believe its own
# runtime/scheduler/backend is alive -- that blocked self-healing and made
# isolated start-fresh instances interfere with each other.
function Test-PythonRole([string]$module) {
    $pattern = '(\s|^)-m\s+"?' + [regex]::Escape($module) + '"?(\s|$)'
    $rootPattern = [regex]::Escape($PSScriptRoot)
    foreach ($process in Get-CimInstance Win32_Process -Filter "Name = 'python.exe'" -ErrorAction SilentlyContinue) {
        if ($process.CommandLine -and $process.CommandLine -match $pattern -and $process.CommandLine -match $rootPattern) {
            return $true
        }
    }
    return $false
}

function Start-CoreLoops([switch]$Quiet) {
    $ok = $true
    $roles = @(
        @{ Name = 'runtime'; Module = 'app.runtime'; Args = @('-m', 'app.runtime', '--loop', '--interval', '15') },
        @{ Name = 'scheduler'; Module = 'app.scheduler'; Args = @('-m', 'app.scheduler', '--loop') }
    )
    foreach ($role in $roles) {
        if (Test-PythonRole $role.Module) {
            if (-not $Quiet) { Write-Step "$($role.Name) already running" }
            continue
        }
        Write-Host "[fresh] $($role.Name) is not running; starting it"
        if (-not (Start-Python $role.Name $role.Args)) {
            Write-Host "[fresh] ERROR: $($role.Name) failed to start (see data\logs\$($role.Name).err.log)"
            $ok = $false
        }
    }
    return $ok
}

# Start one role and wait for its readiness endpoint. Returns $true only when it
# actually answers, so the first run can fail loudly and watch can retry.
function Start-BackendProcess([int]$timeoutSec = 60) {
    if (-not (Start-Python 'backend' @('-m', 'app.main'))) { return $false }
    if (-not (Wait-Http "$Url/health" $timeoutSec)) {
        Write-Host "[fresh] ERROR: backend did not become ready on $Url (see data\logs\backend.err.log)"
        return $false
    }
    return $true
}

function Start-OfficeProcess([int]$timeoutSec = 90) {
    $env:OFFICE_PORT = $officePort
    $env:OFFICE_FORMAL_UPSTREAM = $Url
    $env:OFFICE_FORMAL_TOKEN_FILE = (Join-Path $dataDir 'office-operator.key')
    $env:OFFICE_FORMAL_ADMIN_TOKEN_FILE = (Join-Path $dataDir "$Admin.key")
    $env:OFFICE_FORMAL_PROJECT = $Project
    $env:OFFICE_FORMAL_GROUP = $Group
    # Keep Vite's optimized-deps cache under this instance's data directory so
    # two isolated roots (or a test sharing node_modules) do not fight over
    # node_modules/.vite and leave cache files in the checkout.
    $env:OFFICE_VITE_CACHE_DIR = Join-Path $dataDir 'vite-cache'
    $stdout = Join-Path $logDir 'office.out.log'
    $stderr = Join-Path $logDir 'office.err.log'
    $officeProcess = Start-Process -FilePath 'node' -ArgumentList 'scripts/start-office.mjs' -WorkingDirectory $office `
        -RedirectStandardOutput $stdout -RedirectStandardError $stderr -PassThru -WindowStyle Hidden
    if (-not (Wait-Http "$OfficeUrl/api/formal/status" $timeoutSec)) {
        Write-Host "[fresh] ERROR: the office did not come up on $OfficeUrl (see data\logs\office.err.log); pid $($officeProcess.Id)"
        return $false
    }
    Write-Step "office ready on $OfficeUrl"
    return $true
}

function Test-OfficeProcess {
    # Look at this instance's office port, not at every start-office.mjs process
    # on the machine: another checkout's office used to make this watch loop
    # refuse to restart its own dead office.
    if (-not $officePort) { return $false }
    try {
        return [bool](Get-NetTCPConnection -LocalPort $officePort -State Listen -ErrorAction SilentlyContinue)
    } catch {
        return $false
    }
}

# Is a process for this window already running? Two workers on one group fight
# over the same tasks, which is worse than no worker at all. The match is exact:
# `--harness-id codex` must not match `--harness-id codex-member-1`.
function Test-Worker([string]$harnessId, [string]$group = '') {
    # Workers name their id argument differently: member windows use --harness-id,
    # the administrator worker uses --admin-harness-id, the assistant uses
    # --assistant-id and relay uses --relay-id. Matching only --harness-id missed
    # the latter three, so the watch loop started another administrator (and
    # assistant/relay) worker every cycle after a CLI appeared.
    $idFlags = @('--harness-id', '--admin-harness-id', '--assistant-id', '--relay-id')
    $flagPattern = '(^|\s)(?:' + (($idFlags | ForEach-Object { [regex]::Escape($_) }) -join '|') + ')\s+"?' + [regex]::Escape($harnessId) + '"?(\s|$)'
    $groupPattern = ''
    if ($group) { $groupPattern = '(^|\s)--group\s+"?' + [regex]::Escape($group) + '"?(\s|$)' }
    foreach ($process in Get-CimInstance Win32_Process -Filter "Name = 'python.exe'" -ErrorAction SilentlyContinue) {
        if ($process.CommandLine -and $process.CommandLine -match $flagPattern) {
            if (-not $groupPattern -or $process.CommandLine -match $groupPattern) { return $true }
        }
    }
    return $false
}

# Which of the shipped CLIs answer their own --version right now.
function Get-ReadyBases([string]$token) {
    $payload = Get-Json -path '/api/v1/harnesses/installers?probe_local=true' -token $token -timeoutSec 180
    $ready = @()
    if (-not $payload -or -not $payload.installers) { return $ready }
    foreach ($item in $payload.installers) {
        $id = [string]$item.harness_id
        if ([string]$item.status -eq 'ready' -and $BaseTable.ContainsKey($id)) {
            $ready += $BaseTable[$id]
        }
    }
    return $ready
}

function Register-Window($entry, [string]$operatorId, [string]$token) {
    $body = @{
        registered_by = $operatorId
        harness_id = $entry.Id
        name = $entry.Name
        provider = $entry.Provider
        adapter = $entry.Adapter
        adapter_version = '1.0.0'
        capabilities = @('coding')
        max_parallel_tasks = 1
        status = 'online'
        registration_version = 'reg-001'
    }
    $result = Post-Json -path '/api/v1/harnesses' -body $body -token $token
    if ($result -and $result.__status -and $result.__status -ge 400 -and $result.__status -ne 409) {
        return "registration failed: $($result.__error)"
    }
    return ''
}

# Ask the office to make this window able to work: it issues the credential,
# writes data/<id>.key and starts that window's worker. The office only does
# this for windows the platform has registered.
function Start-Window([string]$harnessId) {
    if (Test-Worker $harnessId $Group) { return 'worker already running' }
    $result = Post-Office '/api/formal/harnesses/provision' @{ harness_id = $harnessId }
    if ($result -and $result.__status -and $result.__status -ge 400) {
        return "failed: $($result.__error)"
    }
    # The office answers in Chinese (it is the product's own wording); printing it
    # here would mix encodings, so only the facts are repeated.
    if ($result -and $result.started) { return "worker started (pid $($result.pid))" }
    if ($result -and $result.reason) { return 'worker already running' }
    return 'worker started'
}

# Record the window as a member of this project's group. start-fresh creates the
# project before any UI member selection, so without this the persisted roster
# would stay empty and the window would look "not in this project" in the office.
function Add-ProjectMember([string]$harnessId, [string]$token) {
    $result = Post-Json -path "/api/v1/groups/$Group/members" -body @{ harness_id = $harnessId } -token $token
    if ($result -and $result.__status -and $result.__status -ge 400 -and $result.__status -ne 409) {
        return "member add failed: $($result.__error)"
    }
    return ''
}

# Add a window to the project roster once per script run. The watcher used to
# call Add-ProjectMember on every pass, which put a person's explicit removal
# straight back within one interval. New windows still get added; a failed add
# is retried (and not recorded as done).
$script:membersAdded = @{}
function Ensure-ProjectMember([string]$harnessId) {
    if ($script:membersAdded.ContainsKey($harnessId)) { return '' }
    $problem = Add-ProjectMember $harnessId $operatorToken
    if (-not $problem) { $script:membersAdded[$harnessId] = $true }
    return $problem
}

# Was the office already running for a *different* project/group, or not even
# connected? The empty task list used to make this check pass silently.
function Get-OfficeScopeProblem([string]$project, [string]$group) {
    $status = Get-Office '/api/formal/status'
    if (-not $status) { return "the office on $OfficeUrl did not answer /api/formal/status" }
    if (-not $status.configured -or -not $status.connected) {
        return "the office on $OfficeUrl is not connected to a formal platform (configured=$($status.configured), connected=$($status.connected))"
    }
    if ([string]$status.project_id -ne $project) {
        return "the office on $OfficeUrl is serving project '$($status.project_id)', not '$project'"
    }
    if ([string]$status.group_id -ne $group) {
        return "the office on $OfficeUrl is serving group '$($status.group_id)', not '$group'"
    }
    return ''
}

function Assert-OfficeScope([string]$project, [string]$group) {
    $problem = Get-OfficeScopeProblem $project $group
    if ($problem) {
        throw "$problem. Stop it (or pass -Project/-Group/-OfficeUrl) and run this script again."
    }
}

Write-Step 'working in ' + $PSScriptRoot

# -- 1. dependencies --------------------------------------------------------
if (-not (Test-Path $python) -or -not (Test-Path (Join-Path $office 'node_modules\vite\bin\vite.js'))) {
    Write-Step 'dependencies are missing; running setup.ps1 (a few minutes, once)'
    & (Join-Path $PSScriptRoot 'setup.ps1')
    if ($LASTEXITCODE -ne 0) { throw 'setup.ps1 failed; fix the message above and run start-fresh.ps1 again.' }
}

New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

# -- 2. backend -------------------------------------------------------------
$port = ([Uri]$Url).Port
$officePort = ([Uri]$OfficeUrl).Port

# These have to be set before the first spawned process, not only when this
# run starts the backend: runtime/scheduler/workers and watch-loop restarts
# inherit them.
$env:AP_AUTH_MODE = 'enforce'
$env:AP_ADMIN_SUBJECTS = $Admin
$env:AP_PORT = $port
$env:AP_CANONICAL_REPO = $canonicalRepo
$env:AP_WORKTREE_ROOT = $worktreeRoot
if ($RequireAllocation) {
    $env:AP_ALLOCATION_REQUIRED_GROUPS = $Group
} else {
    # Off on purpose for a first run. With allocation governance on, a task can
    # only be claimed after an allocation round, and a round can only be opened
    # after the plan finished its circulation review -- which needs a model call
    # from the administrator window. On a machine where nobody has signed in to a
    # CLI yet, that means "I dispatched a task and nobody ever picks it up"
    # (measured on 2026-11-01: the administrator worker logs
    # allocation.refused ... 'no completed circulation round' forever).
    Remove-Item Env:\AP_ALLOCATION_REQUIRED_GROUPS -ErrorAction SilentlyContinue
}

# -- 2b. canonical repository ------------------------------------------------
# The runtime loads its policy from the canonical repository and the first
# claim freezes its integration HEAD. Workers used to create it lazily, but a
# fresh machine with no CLI installed yet has no worker: runtime crashed with
# WinError 267 / NotADirectoryError in a watch loop and restarted every cycle.
# start-demo prepares the same repo with the same idempotent call.
Write-Step 'preparing canonical repository (canonical.git)'
Push-Location $backend
try {
    $canonicalOut = & $python -c 'from app.git.repo import CanonicalRepo; CanonicalRepo.from_settings().ensure()' 2>&1
} finally {
    Pop-Location
}
if ($LASTEXITCODE -ne 0 -or -not (Test-Path (Join-Path $canonicalRepo 'HEAD'))) {
    throw "could not prepare the canonical repository (canonical.git): $canonicalOut"
}

$health = Get-Json -path '/health' -timeoutSec 3
if ($health -and $health.status) {
    if ($health.config.auth_mode -ne 'enforce') {
        throw "Something is already listening on $Url with auth_mode=off (probably start.bat). Stop it first: the office refuses to run against a backend without forced authentication."
    }
    Write-Step "backend already running on $Url"
} else {
    if (Test-PythonRole 'app.main') {
        throw "a backend process is running but $Url/health is not answering. Check data\logs\backend.err.log, or stop the old backend and run this script again."
    }
    if (-not (Start-BackendProcess)) { throw "the backend did not become ready on $Url (see data\logs\backend.err.log)" }
    Write-Step "backend ready on $Url (auth_mode=enforce)"
}

# -- 3. tokens --------------------------------------------------------------
$operatorToken = Read-Key 'office-operator'
if (-not $operatorToken) {
    $operatorToken = Issue-Token 'human' 'operator'
    if (-not $operatorToken) { throw 'could not issue the operator token (data\office-operator.key).' }
    Save-Key 'office-operator' $operatorToken
    Write-Step 'operator token issued -> data\office-operator.key'
}
$whoami = Get-Json -path '/api/v1/auth/whoami' -token $operatorToken
if (-not $whoami -or -not $whoami.subject) {
    $verdict = Get-TokenVerdict $operatorToken 'operator' 'human'
    if ($verdict -ne 'rejected') {
        throw "could not verify the operator token in data\office-operator.key (backend auth check failed)."
    }
    Write-Step 'operator token was rejected; rotating data\office-operator.key'
    $operatorToken = Issue-Token 'human' 'operator'
    if (-not $operatorToken) { throw 'the operator token was rejected and could not be reissued.' }
    Save-Key 'office-operator' $operatorToken
    $whoami = Get-Json -path '/api/v1/auth/whoami' -token $operatorToken
    if (-not $whoami -or -not $whoami.subject) {
        throw "the freshly issued operator token was not accepted ($($whoami.__error))."
    }
}
$operatorId = [string]$whoami.subject.id
Write-Step "operator: $operatorId"

# -- 4. project + group -----------------------------------------------------
$projectResult = Post-Json -path '/api/v1/projects' -body @{ project_id = $Project; name = $Project } -token $operatorToken
if ($projectResult -and $projectResult.__status -and $projectResult.__status -ge 400 -and $projectResult.__status -ne 409) {
    throw "could not create project '$Project': $($projectResult.__error)"
}
$groupResult = Post-Json -path "/api/v1/projects/$Project/groups" -body @{ group_id = $Group; name = $Group } -token $operatorToken
if ($groupResult -and $groupResult.__status -and $groupResult.__status -ge 400 -and $groupResult.__status -ne 409) {
    throw "could not create group '$Group': $($groupResult.__error)"
}
Write-Step "project $Project / group $Group ready"

# -- 5. which CLIs can work here right now ----------------------------------
$readyBases = @(Get-ReadyBases $operatorToken)
$readyIds = @($readyBases | ForEach-Object { $_.Id })
Write-Step ('CLIs answering on this machine: ' + $(if ($readyIds.Count) { $readyIds -join ', ' } else { 'none yet' }))

# The administrator window reviews submitted work. Its adapter is a deployment
# decision, so it is made here, once: use the CLI that is actually installed
# (Codex when available), and never silently switch it later.
$adminEntry = $null
if ($AdminAdapter) {
    foreach ($entry in $BaseTable.Values) {
        if ($entry.Adapter -eq $AdminAdapter) { $adminEntry = $entry }
    }
    if (-not $adminEntry) { throw "unknown -AdminAdapter '$AdminAdapter'. Known: $(($BaseTable.Values | ForEach-Object { $_.Adapter }) -join ', ')" }
} elseif ($readyIds -contains 'codex') {
    $adminEntry = $BaseTable['codex']
} elseif ($readyIds.Count -gt 0) {
    $adminEntry = $readyBases[0]
} else {
    $adminEntry = $BaseTable['codex']
}
$adminBody = @{
    registered_by = $operatorId
    harness_id = $Admin
    name = 'Administrator window'
    provider = $adminEntry.Provider
    adapter = $adminEntry.Adapter
    adapter_version = '1.0.0'
    capabilities = @('coding')
    max_parallel_tasks = 1
    status = 'online'
    registration_version = 'reg-001'
}
$registered = Post-Json -path '/api/v1/harnesses' -body $adminBody -token $operatorToken
if ($registered -and $registered.__status -and $registered.__status -ge 400 -and $registered.__status -ne 409) {
    Write-Step "WARNING: could not register the administrator window: $($registered.__error)"
}
Write-Step "administrator window $Admin runs on $($adminEntry.Id) ($($adminEntry.Adapter))"
$adminToken = Read-Key $Admin
if ($adminToken) {
    $adminVerdict = Get-TokenVerdict $adminToken $Admin 'harness'
    if ($adminVerdict -eq 'rejected') {
        Write-Step 'administrator token was rejected; rotating it'
        $adminToken = ''
    } elseif ($adminVerdict -eq 'unknown') {
        Write-Step "WARNING: could not verify the administrator token; keeping data\$Admin.key as is."
    }
}
if (-not $adminToken) {
    $adminToken = Issue-Token 'harness' $Admin
    if ($adminToken) {
        Save-Key $Admin $adminToken
        Write-Step "administrator token issued -> data\$Admin.key"
    } else {
        Write-Step "WARNING: could not issue a token for $Admin; approval will have to be done by hand in the office."
    }
}

# -- 6. the loops that make a dispatched task actually finish ---------------
if (-not (Start-CoreLoops)) {
    throw 'runtime/scheduler did not stay up; fix the errors above and run this script again.'
}
function Start-AdminWorker {
    if (Test-Worker $Admin $Group) { return $false }
    $args = @('-m', 'app.admin.worker', '--url', $Url, '--group', $Group, '--admin-harness-id', $Admin,
        '--token-file', (Join-Path $dataDir "$Admin.key"), '--review-rounds', '2')
    $process = Start-Python 'administrator' $args
    return [bool]$process
}
if ($readyIds -contains $adminEntry.Id) {
    $null = Start-AdminWorker
} else {
    Write-Step "administrator window stays idle until $($adminEntry.Id) is installed (until then approve submitted work by hand in the office)"
}

# -- 6b. the platform assistant ---------------------------------------------
# It answers private questions in the group from the pool's FREE tier -- no
# administrator CLI and no account needed. The free tier comes from CLI slots,
# which exist only when a CLI is installed here, so it is started once the pool
# actually offers a free model (checked below, and again in the watch loop).
$Assistant = 'office-assistant'
$assistantBody = @{
    registered_by = $operatorId
    harness_id = $Assistant
    name = 'Platform assistant'
    provider = 'pool'
    adapter = 'assistant'
    adapter_version = '1.0.0'
    capabilities = @('coding')
    max_parallel_tasks = 1
    status = 'online'
    registration_version = 'reg-001'
}
$assistantRegistered = Post-Json -path '/api/v1/harnesses' -body $assistantBody -token $operatorToken
if ($assistantRegistered -and $assistantRegistered.__status -and $assistantRegistered.__status -ge 400 -and $assistantRegistered.__status -ne 409) {
    Write-Step "WARNING: could not register the assistant window: $($assistantRegistered.__error)"
}
$assistantToken = Read-Key $Assistant
if ($assistantToken) {
    $assistantVerdict = Get-TokenVerdict $assistantToken $Assistant 'harness'
    if ($assistantVerdict -eq 'rejected') {
        Write-Step 'assistant token was rejected; rotating it'
        $assistantToken = ''
    } elseif ($assistantVerdict -eq 'unknown') {
        Write-Step "WARNING: could not verify the assistant token; keeping data\$Assistant.key as is."
    }
}
if (-not $assistantToken) {
    $assistantToken = Issue-Token 'harness' $Assistant
    if ($assistantToken) {
        Save-Key $Assistant $assistantToken
        Write-Step "assistant token issued -> data\$Assistant.key"
    } else {
        Write-Step "WARNING: could not issue a token for $Assistant; it will not answer questions."
    }
}

function Test-FreeModel([string]$token) {
    $models = Get-Json -path '/api/v1/pool/v1/models' -token $token -timeoutSec 60
    if (-not $models -or -not $models.data) { return $false }
    foreach ($model in $models.data) {
        if ([string]$model.tier -eq 'free') { return $true }
    }
    return $false
}

function Start-AssistantWorker {
    if (Test-Worker $Assistant $Group) { return $false }
    if (-not $assistantToken) { return $false }
    if (-not (Test-FreeModel $assistantToken)) {
        Write-Step 'assistant stays idle: the pool has no free model yet (install any CLI and it starts)'
        return $false
    }
    $args = @('-m', 'app.assistant.worker', '--url', $Url, '--group', $Group, '--assistant-id', $Assistant,
        '--token-file', (Join-Path $dataDir "$Assistant.key"), '--interval', '5')
    $process = Start-Python 'assistant' $args
    return [bool]$process
}
$null = Start-AssistantWorker

# -- 6c. relay mode (mailbox) ------------------------------------------------
# Off unless AP_RELAY_MODE says otherwise: it changes how harnesses talk (they write
# letters into relay/outbox instead of calling the message API). The worker only
# delivers letters -- it does not dispatch, open worktrees, or judge content.
# See docs/notes/relay-mode.md.
$relayFlag = if ($env:AP_RELAY_MODE) { $env:AP_RELAY_MODE.Trim().ToLower() } else { '' }
if (@('1', 'true', 'yes', 'on') -contains $relayFlag) {
    $Relay = 'relay'
    $relayBody = @{
        registered_by = $operatorId
        harness_id = $Relay
        name = 'Relay (mailbox)'
        provider = 'relay'
        adapter = 'relay'
        adapter_version = '1.0.0'
        capabilities = @()
        max_parallel_tasks = 1
        status = 'online'
        registration_version = 'reg-001'
    }
    $relayRegistered = Post-Json -path '/api/v1/harnesses' -body $relayBody -token $operatorToken
    if ($relayRegistered -and $relayRegistered.__status -and $relayRegistered.__status -ge 400 -and $relayRegistered.__status -ne 409) {
        Write-Step "WARNING: could not register the relay window: $($relayRegistered.__error)"
    }
    $relayToken = Read-Key $Relay
    if ($relayToken) {
        $relayVerdict = Get-TokenVerdict $relayToken $Relay 'harness'
        if ($relayVerdict -eq 'rejected') {
            Write-Step 'relay token was rejected; rotating it'
            $relayToken = ''
        } elseif ($relayVerdict -eq 'unknown') {
            Write-Step 'WARNING: could not verify the relay token; keeping its key file as is.'
        }
    }
    if (-not $relayToken) {
        $relayToken = Issue-Token 'harness' $Relay
        if ($relayToken) {
            Save-Key $Relay $relayToken
            Write-Step "relay token issued -> data\$Relay.key"
        } else {
            Write-Step 'WARNING: could not issue a token for the relay window; letters will not be delivered.'
        }
    }
    New-Item -ItemType Directory -Force -Path (Join-Path $PSScriptRoot 'relay\outbox') | Out-Null
    if (-not (Test-Worker $Relay $Group)) {
        $relayArgs = @('-m', 'app.relay.worker', '--url', $Url, '--group', $Group, '--relay-id', $Relay,
            '--token-file', (Join-Path $dataDir "$Relay.key"), '--root', (Join-Path $PSScriptRoot 'relay'),
            '--db', (Join-Path $dataDir 'state.db'), '--admin', $Admin, '--interval', '5')
        Start-Python 'relay' $relayArgs | Out-Null
    }
    Write-Step 'relay mode on: letters go to relay\outbox; delivery lands in relay\inbox and the message feed'
} else {
    Write-Step 'relay mode off (set AP_RELAY_MODE=1 to turn the mailbox on)'
}

if (Test-Http "$OfficeUrl/api/formal/status") {
    Write-Step "office already running on $OfficeUrl"
} else {
    if (-not (Start-OfficeProcess)) {
        throw "the office did not come up on $OfficeUrl (see data\logs\office.err.log)"
    }
}
Assert-OfficeScope $Project $Group

# -- 8. one window per installed CLI ---------------------------------------
foreach ($entry in $readyBases) {
    $problem = Register-Window $entry $operatorId $operatorToken
    if ($problem) { Write-Step "WARNING: window $($entry.Id): $problem"; continue }
    $memberProblem = Ensure-ProjectMember $entry.Id
    if ($memberProblem) { Write-Step "WARNING: window $($entry.Id): $memberProblem"; continue }
    $outcome = Start-Window $entry.Id
    Write-Step "window $($entry.Id): $outcome"
}

function Find-NewWork {
    $ready = @(Get-ReadyBases $operatorToken)
    foreach ($entry in $ready) {
        $problem = Register-Window $entry $operatorId $operatorToken
        if ($problem) { Write-Host "[fresh] $((Get-Date).ToString('HH:mm:ss')) WARNING $($entry.Id): $problem"; continue }
        $memberProblem = Ensure-ProjectMember $entry.Id
        if ($memberProblem) { Write-Host "[fresh] $((Get-Date).ToString('HH:mm:ss')) WARNING $($entry.Id): $memberProblem"; continue }
        if (Test-Worker $entry.Id $Group) { continue }
        $outcome = Start-Window $entry.Id
        Write-Host "[fresh] $((Get-Date).ToString('HH:mm:ss')) $($entry.Id): $outcome"
    }
    if (($ready | Where-Object { $_.Id -eq $adminEntry.Id }) -and (Start-AdminWorker)) {
        Write-Host "[fresh] $((Get-Date).ToString('HH:mm:ss')) $($adminEntry.Id) is in; administrator worker (re)started"
    }
    # A CLI is installed now, so the pool has a free model -- the assistant can answer.
    if ($ready.Count -gt 0 -and (Start-AssistantWorker)) {
        Write-Host "[fresh] $((Get-Date).ToString('HH:mm:ss')) free models are available; assistant worker (re)started"
    }
}

Write-Host ''
Write-Step 'ready. Open the office and install what you want to use:'
Write-Host ''
Write-Host "    $OfficeUrl"
Write-Host ''
Write-Host '    Right column -> "Harness CLI" -> install a CLI -> sign in to it.'
Write-Host "    A window for it is registered and started automatically within $WatchInterval seconds."
Write-Host '    Then describe a goal in "Opening" and dispatch: that task will be picked up.'
Write-Host ''
Write-Host '    Sign in before you dispatch. "Installed" only proves the command answers'
Write-Host '    its --version: a window whose CLI is not signed in still claims the task'
Write-Host '    and then fails it, and the attempts are gone. If that happens, sign in'
Write-Host '    and reopen the task from its detail page.'
Write-Host ''
Write-Host '    Asking questions: the left rail "platform assistant" answers private questions'
Write-Host '    from the free tier of the pool (no account needed). The administrator window'
Write-Host "    answers with its own CLI ($($adminEntry.Id)) once that CLI is signed in."
Write-Host ''

if (-not $NoBrowser) { Start-Process $OfficeUrl | Out-Null }

if ($NoWatch) {
    Write-Step 'watch loop disabled (-NoWatch); run this script again after installing a CLI.'
    exit 0
}

Write-Step "watching CLIs and core services every $WatchInterval seconds (Ctrl+C stops watching, running windows keep working)"
while ($true) {
    Start-Sleep -Seconds $WatchInterval
    try {
        if (-not (Start-CoreLoops -Quiet)) {
            Write-Host '[fresh] WARNING: runtime/scheduler are not both up; will retry next cycle'
        }
        $health = Get-Json -path '/health' -timeoutSec 3
        if (-not ($health -and $health.status)) {
            if (Test-PythonRole 'app.main') {
                Write-Host '[fresh] WARNING: a backend process exists but /health is not answering; not starting a second copy'
            } else {
                Write-Host '[fresh] backend is not answering /health; trying to start it'
                if (-not (Start-BackendProcess 30)) { Write-Host '[fresh] WARNING: backend is still not ready; will retry next cycle' }
            }
        } elseif ($health.config.auth_mode -ne 'enforce') {
            Write-Host "[fresh] WARNING: backend on $Url is running with auth_mode=$($health.config.auth_mode), not enforce"
        }
        if (-not (Test-Http "$OfficeUrl/api/formal/status")) {
            if (Test-OfficeProcess) {
                Write-Host '[fresh] WARNING: an office process exists but /api/formal/status is not answering; not starting a second copy'
            } else {
                Write-Host '[fresh] office is not answering /api/formal/status; trying to start it'
                if (-not (Start-OfficeProcess)) { Write-Host '[fresh] WARNING: office is still not ready; will retry next cycle' }
            }
        } else {
            $scopeProblem = Get-OfficeScopeProblem $Project $Group
            if ($scopeProblem) { Write-Host "[fresh] WARNING: $scopeProblem" }
        }
        Find-NewWork
    } catch {
        Write-Host "[fresh] WARNING: watch cycle failed: $($_.Exception.Message)"
    }
}
