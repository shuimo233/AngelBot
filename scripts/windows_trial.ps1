[CmdletBinding(DefaultParameterSetName='Package')]
param(
    [Parameter(Mandatory, ParameterSetName='Package')]
    [string]$BuiltExecutable,
    [Parameter(Mandatory)]
    [string]$TrialDirectory,
    [Parameter(Mandatory, ParameterSetName='Verify')]
    [switch]$Verify
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$destination = [IO.Path]::GetFullPath($TrialDirectory)
$trialExecutable = Join-Path $destination 'AngelBot Trial.exe'
$launcherPath = Join-Path $destination 'Start Trial.cmd'

if ($PSCmdlet.ParameterSetName -eq 'Package') {
    $built = Get-Item -LiteralPath $BuiltExecutable
    if ($built.PSIsContainer -or $built.Extension -ine '.exe') {
        throw 'BuiltExecutable must point to the desktop-trial Windows executable.'
    }
    if (Test-Path -LiteralPath $destination) {
        throw "Choose a new trial directory: $destination"
    }

    [void][IO.Directory]::CreateDirectory($destination)
    Copy-Item -LiteralPath $built.FullName -Destination $trialExecutable
    $launcher = @'
@echo off
cd /d "%~dp0"
start "" "%~dp0AngelBot Trial.exe"
'@
    Set-Content -LiteralPath $launcherPath -Value $launcher -Encoding Ascii
    $hash = (Get-FileHash -LiteralPath $trialExecutable -Algorithm SHA256).Hash
    Set-Content -LiteralPath (Join-Path $destination 'SHA256.txt') -Value $hash -Encoding Ascii
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot '../docs/desktop-trial-windows.md') -Destination (Join-Path $destination 'Readme.md')
    [pscustomobject]@{ executable = $trialExecutable; launcher = $launcherPath; sha256 = $hash }
    return
}

if (-not (Test-Path -LiteralPath $trialExecutable -PathType Leaf)) {
    throw "Trial executable missing: $trialExecutable"
}
$expectedHash = (Get-Content -LiteralPath (Join-Path $destination 'SHA256.txt') -Raw).Trim()
if ((Get-FileHash -LiteralPath $trialExecutable -Algorithm SHA256).Hash -cne $expectedHash) {
    throw 'The trial executable does not match its packaged hash.'
}
function Find-TrialProcess {
    Get-CimInstance Win32_Process -Filter "Name='AngelBot Trial.exe'" |
        Where-Object { $_.ExecutablePath -ieq $trialExecutable } |
        ForEach-Object { Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue }
}
if (Find-TrialProcess) { throw 'Quit the trial from the tray before running the isolated launch check.' }

function Get-AngelBotAutostart {
    $path = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
    Get-ItemPropertyValue -LiteralPath $path -Name AngelBot -ErrorAction SilentlyContinue
}

function Test-TrialLaunch([switch]$UseLauncher) {
    if ($UseLauncher) {
        $launcher = Start-Process -FilePath $launcherPath -WorkingDirectory $destination -WindowStyle Hidden -PassThru
        if (-not $launcher.WaitForExit(5000) -or $launcher.ExitCode -ne 0) {
            throw 'The packaged Windows launcher did not exit cleanly.'
        }
        $deadline = [DateTime]::UtcNow.AddSeconds(8)
        do {
            $candidates = @(Find-TrialProcess)
            if ($candidates.Count -gt 1) { throw 'Multiple processes claimed the packaged trial executable.' }
            if ($candidates.Count -eq 0) { Start-Sleep -Milliseconds 200 }
        } until ($candidates.Count -eq 1 -or [DateTime]::UtcNow -ge $deadline)
        if ($candidates.Count -ne 1) { throw 'The packaged Windows launcher did not start the trial.' }
        $running = $candidates[0]
    } else {
        $running = Start-Process -FilePath $trialExecutable -WorkingDirectory $destination -PassThru
    }
    try {
        $deadline = [DateTime]::UtcNow.AddSeconds(28)
        do {
            Start-Sleep -Milliseconds 200
            $running.Refresh()
            if ($running.HasExited) { throw "Trial exited before opening its window (exit $($running.ExitCode))." }
            $title = $running.MainWindowTitle
        } until ($title -like 'AngelBot*桌面试用*' -or [DateTime]::UtcNow -ge $deadline)
        if ($title -notlike 'AngelBot*桌面试用*') { throw 'The trial window title was not observed.' }
        if (-not (Test-Path -LiteralPath $database -PathType Leaf)) { throw 'Portable trial database was not created.' }
        if (-not (Test-Path -LiteralPath $webview -PathType Container)) { throw 'Portable trial WebView directory was not created.' }
        if (-not (Test-Path -LiteralPath $workspace -PathType Container)) { throw 'Portable trial workspace was not created.' }
        return @{ pid = $running.Id; title = $title; visible = $true }
    } finally {
        $running.Refresh()
        if (-not $running.HasExited -and (-not $running.CloseMainWindow() -or -not $running.WaitForExit(12000))) {
            throw "The owned trial process $($running.Id) did not exit on close. Quit it from its tray icon."
        }
    }
}

$database = Join-Path $destination 'trial-data/profile/data.db'
$webview = Join-Path $destination 'trial-data/webview'
$workspace = Join-Path $destination 'trial-data/workspace'
$modelConfig = Join-Path $destination 'trial-data/profile/model-config/app_config.json'
$productionAutostart = Get-AngelBotAutostart
$first = Test-TrialLaunch -UseLauncher
$reopened = Test-TrialLaunch
if ((Get-AngelBotAutostart) -cne $productionAutostart) { throw 'The production startup entry changed during the test.' }

$workspaceCheck = @'
from pathlib import Path
import sqlite3
import sys

database, expected = map(Path, sys.argv[1:])
with sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True) as conn:
    row = conn.execute("SELECT value FROM settings WHERE key='work_directory'").fetchone()
    if not row or Path(row[0]).resolve() != expected.resolve():
        raise SystemExit("The new profile did not default to its isolated daily workspace.")
'@
& python -c $workspaceCheck $database $workspace
if ($LASTEXITCODE -ne 0) { throw 'The trial workspace setting could not be verified.' }

[pscustomobject]@{
    executable = $trialExecutable
    sha256 = $expectedHash
    database = $database
    webview = $webview
    workspace = $workspace
    workspaceSettingVerified = $true
    modelConfigPath = $modelConfig
    modelConfigured = (Test-Path -LiteralPath $modelConfig -PathType Leaf)
    first = $first
    reopened = $reopened
    closed = $true
    productionAutostartUnchanged = $true
}
