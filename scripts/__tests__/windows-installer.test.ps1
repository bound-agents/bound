# Run on a disposable Windows CI runner under Windows PowerShell 5.1.
$ErrorActionPreference = 'Stop'
$Root = Join-Path ([IO.Path]::GetTempPath()) ('bound installer ' + [Guid]::NewGuid().ToString('N'))
$Installer = Join-Path $PSScriptRoot '../../packages/docs/public/install.ps1'
if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) {
    throw 'Run this test with Windows PowerShell 5.1.'
}
$FixtureDir = Join-Path $Root 'dist [fixture]'
$EnvKey = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
$Raw = [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames
$OriginalUser = $EnvKey.GetValue('Path', $null, $Raw)
if ($null -ne $OriginalUser) { $OriginalKind = $EnvKey.GetValueKind('Path') }
$Saved = @{}
foreach ($Name in @('Path', 'USERPROFILE', 'BOUND_INSTALL_DIR', 'BOUND_CONFIG_DIR', 'BOUND_NO_MODIFY_PATH', 'BOUND_VERSION', 'BOUND_REPO')) {
    $Saved[$Name] = [Environment]::GetEnvironmentVariable($Name)
    if ($Name -like 'BOUND_*') { [Environment]::SetEnvironmentVariable($Name, $null) }
}
$Running = $null
$Pushed = $false

function Assert-Equal($Actual, $Expected, $Label) {
    if ($Actual -cne $Expected) { throw "${Label}: expected '$Expected', got '$Actual'" }
}

$ServiceImagePath = $null
function Get-ItemProperty {
    [CmdletBinding()]
    param([string] $LiteralPath, [string] $Name)
    if ($LiteralPath -cne 'HKLM:\SYSTEM\CurrentControlSet\Services\Bound' -or $Name -cne 'ImagePath') { throw 'unexpected registry read' }
    if (-not $ServiceImagePath) { throw 'service not installed' }
    [pscustomobject] @{ ImagePath = $ServiceImagePath }
}

# Release a real sharing lock on the first retry, without depending on a timer or scanner.
$Retry = @{ Lock = $null; Count = 0; DuringSleep = $null }
function Start-Sleep {
    param([int] $Milliseconds)
    if ($Retry.Lock) {
        $Retry.Count++
        $Retry.Lock.Dispose()
        $Retry.Lock = $null
    }
    if ($Retry.DuringSleep) { & $Retry.DuringSleep }
    Microsoft.PowerShell.Utility\Start-Sleep -Milliseconds $Milliseconds
}

try {
    [void][IO.Directory]::CreateDirectory($FixtureDir)
    foreach ($Name in @('bound', 'boundctl', 'boundless')) {
        [IO.File]::WriteAllText((Join-Path $FixtureDir "$Name.exe"), "fixture $Name")
    }
    Push-Location -LiteralPath $Root
    $Pushed = $true
    $env:USERPROFILE = Join-Path $Root 'profile'
    $env:BOUND_NO_MODIFY_PATH = '1'
    & $Installer -SourceDir $FixtureDir
    $DefaultBin = Join-Path $env:USERPROFILE 'bound\data\bin'
    Assert-Equal ([IO.File]::ReadAllText((Join-Path $DefaultBin 'bound.exe'))) 'fixture bound' 'stable fallback config'
    if (Test-Path -LiteralPath (Join-Path $Root 'data')) { throw 'unexpected install relative to cwd' }
    Assert-Equal $env:Path $Saved['Path'] 'PATH opt-out (process)'
    Assert-Equal ($EnvKey.GetValue('Path', $null, $Raw)) $OriginalUser 'PATH opt-out (user)'

    $ServiceRoot = Join-Path $Root 'registered service'
    $ServiceImagePath = "`"$ServiceRoot\data\bound-service.exe`" --exec `"$ServiceRoot\data\bin\bound.exe`" --config-dir `"$ServiceRoot\custom settings`""
    & $Installer -SourceDir $FixtureDir
    Assert-Equal ([IO.File]::ReadAllText((Join-Path $ServiceRoot 'data\bin\bound.exe'))) 'fixture bound' 'installed service config'

    $Config = '.\instance with spaces\settings'
    $env:BOUND_CONFIG_DIR = $Config
    $Bin = Join-Path $Root 'instance with spaces\data\bin'
    $Shadow = Join-Path $Root 'other bin'
    New-Item -ItemType Directory -Path $Shadow -Force | Out-Null
    [IO.File]::WriteAllText((Join-Path $Shadow 'bound.exe'), 'keep old copy')
    $UserTail = "$Shadow;%SystemRoot%\System32;;$Shadow"
    $EnvKey.SetValue('Path', ('"' + $Bin.ToUpperInvariant() + '\";' + $UserTail), 'ExpandString')
    $env:Path = "$Shadow;$Bin\;$($Saved['Path'])"
    $ProcessTail = "$Shadow;$($Saved['Path'])"
    $env:BOUND_NO_MODIFY_PATH = $null
    $Warnings = @(& $Installer -SourceDir $FixtureDir 3>&1)
    if (-not (($Warnings | Out-String).Contains((Join-Path $Shadow 'bound.exe')))) { throw 'missing warning about the shadow copy' }
    Assert-Equal ($EnvKey.GetValue('Path', $null, $Raw)) "$Bin;$UserTail" 'user PATH reordering'
    Assert-Equal ($EnvKey.GetValueKind('Path')) 'ExpandString' 'user PATH value type'
    Assert-Equal $env:Path "$Bin;$ProcessTail" 'process PATH reordering'
    $env:BOUND_CONFIG_DIR = Join-Path $Root 'not selected\config'
    & $Installer -SourceDir $FixtureDir -ConfigDir $Config
    if (Test-Path -LiteralPath (Join-Path $Root 'not selected')) { throw 'explicit config did not override the environment' }
    $env:BOUND_CONFIG_DIR = $Config
    Assert-Equal ($EnvKey.GetValue('Path', $null, $Raw)) "$Bin;$UserTail" 'user PATH idempotence'
    Assert-Equal $env:Path "$Bin;$ProcessTail" 'process PATH idempotence'
    Assert-Equal ([IO.File]::ReadAllText((Join-Path $Shadow 'bound.exe'))) 'keep old copy' 'shadow copy untouched'

    $Dest = Join-Path $Bin 'bound.exe'
    $Retry.Lock = [IO.File]::Open($Dest, 'Open', 'Read', 'None')
    try {
        & $Installer -SourceDir $FixtureDir
        Assert-Equal $Retry.Count 1 'transient sharing violation retried'
        Assert-Equal ([IO.File]::ReadAllText($Dest)) 'fixture bound' 'binary replaced after sharing violation'
    } finally {
        if ($Retry.Lock) { $Retry.Lock.Dispose(); $Retry.Lock = $null }
    }

    # A persistent lock can defeat rollback. The original bytes must still survive.
    $RecoveryConfig = Join-Path $Root 'recovery\config'
    $RecoveryBin = Join-Path $Root 'recovery\data\bin'
    & $Installer -SourceDir $FixtureDir -ConfigDir $RecoveryConfig
    $RecoveryDest = Join-Path $RecoveryBin 'bound.exe'
    [IO.File]::WriteAllText($RecoveryDest, 'previous bound')
    $Recovery = @{ NewLock = $null; Sleeps = 0 }
    $CtlLock = [IO.File]::Open((Join-Path $RecoveryBin 'boundctl.exe'), 'Open', 'Read', 'None')
    $Retry.DuringSleep = {
        $Recovery.Sleeps++
        if (-not $Recovery.NewLock) { $Recovery.NewLock = [IO.File]::Open($RecoveryDest, 'Open', 'Read', 'None') }
    }
    try {
        $Failed = $false
        try { & $Installer -SourceDir $FixtureDir -ConfigDir $RecoveryConfig } catch {
            if ($_ -notmatch 'restore also failed') { throw }
            $Failed = $true
        }
        if (-not $Failed) { throw 'replacement with persistent sharing locks did not fail' }
        Assert-Equal $Recovery.Sleeps 14 'bounded retries for replacement and rollback'
    } finally {
        $Retry.DuringSleep = $null
        if ($Recovery.NewLock) { $Recovery.NewLock.Dispose() }
        $CtlLock.Dispose()
    }
    $RecoveryBackups = @([IO.Directory]::GetFiles($RecoveryBin, '.bound.exe.bak.*'))
    Assert-Equal $RecoveryBackups.Count 1 'backup retained after failed rollback'
    Assert-Equal ([IO.File]::ReadAllText($RecoveryBackups[0])) 'previous bound' 'original bytes retained'
    Assert-Equal ([IO.File]::ReadAllText($RecoveryDest)) 'fixture bound' 'locked replacement left intact'

    # Keep the old image readable but unrenamable after it becomes a backup.
    $LockedRollbackConfig = Join-Path $Root 'locked backup\config'
    $LockedRollbackBin = Join-Path $Root 'locked backup\data\bin'
    & $Installer -SourceDir $FixtureDir -ConfigDir $LockedRollbackConfig
    $LockedRollbackDest = Join-Path $LockedRollbackBin 'bound.exe'
    $LockedRollbackCtl = Join-Path $LockedRollbackBin 'boundctl.exe'
    [IO.File]::WriteAllText($LockedRollbackDest, 'previous bound with locked backup')
    $LockedRollbackHash = (Get-FileHash -LiteralPath $LockedRollbackDest).Hash
    $LockedRollback = @{ CtlLock = $null; BackupLock = $null }
    try {
        $LockedRollback.CtlLock = [IO.File]::Open($LockedRollbackCtl, 'Open', 'Read', 'None')
        $Retry.DuringSleep = {
            if (-not $LockedRollback.BackupLock) {
                $Backups = @([IO.Directory]::GetFiles($LockedRollbackBin, '.bound.exe.bak.*'))
                Assert-Equal $Backups.Count 1 'old binary backed up before the retry'
                $LockedRollback.BackupLock = [IO.File]::Open($Backups[0], 'Open', 'Read', [IO.FileShare]::Read)
            }
        }
        $Failed = $false
        try { & $Installer -SourceDir $FixtureDir -ConfigDir $LockedRollbackConfig } catch {
            $Message = $_.Exception.Message
            if (-not $Message.Contains("Cannot move '$LockedRollbackCtl' to") -or
                -not $Message.Contains('previous binaries were restored')) { throw }
            $Failed = $true
        }
        if (-not $Failed) { throw 'replacement with a locked boundctl.exe did not fail' }
        if (-not $LockedRollback.BackupLock) { throw 'rollback ran without the backup lock' }
        Assert-Equal (Get-FileHash -LiteralPath $LockedRollbackDest).Hash $LockedRollbackHash 'old hash restored while backup is locked'
        Assert-Equal @([IO.Directory]::GetFiles($LockedRollbackBin, '*.new.*')).Count 0 'staging files removed after rollback'
        Assert-Equal @([IO.Directory]::GetFiles($LockedRollbackBin, '*.restore.*')).Count 0 'restore siblings removed after rollback'
    } finally {
        $Retry.DuringSleep = $null
        if ($LockedRollback.BackupLock) { $LockedRollback.BackupLock.Dispose() }
        if ($LockedRollback.CtlLock) { $LockedRollback.CtlLock.Dispose() }
    }

    # Wait for the child to reach Main, so CLR startup does not race the first rename.
    $FixtureExe = Join-Path $Root 'sleeper.exe'
    $Ready = Join-Path $Root 'sleeper ready'
    Add-Type -OutputAssembly $FixtureExe -OutputType ConsoleApplication -TypeDefinition @'
public static class InstallerSleeper {
    public static void Main(string[] args) {
        System.IO.File.WriteAllText(args[0], "ready");
        System.Threading.Thread.Sleep(120000);
    }
}
'@
    Copy-Item -LiteralPath $FixtureExe -Destination $Dest -Force
    $OldHash = (Get-FileHash -LiteralPath $Dest).Hash
    $Running = Start-Process -FilePath $Dest -ArgumentList ('"' + $Ready + '"') -WindowStyle Hidden -PassThru
    $Startup = [Diagnostics.Stopwatch]::StartNew()
    while (-not [IO.File]::Exists($Ready)) {
        if ($Running.HasExited -or $Startup.Elapsed.TotalSeconds -ge 10) { throw 'installer fixture did not reach Main' }
        Start-Sleep -Milliseconds 50
    }
    $Shim = Join-Path (Split-Path -Parent $Bin) 'bound-service.exe'
    [IO.File]::WriteAllText($Shim, 'existing service shim')
    $Ctl = Join-Path $Bin 'boundctl.exe'
    Remove-Item -LiteralPath $Ctl
    New-Item -ItemType Directory -Path $Ctl | Out-Null
    $Failed = $false
    try { & $Installer -SourceDir $FixtureDir } catch {
        if ($_ -notmatch 'previous binaries were restored') { throw }
        if (-not $_.Exception.Message.Contains("Expected a binary, found a directory at '$Ctl'.")) { throw }
        $Failed = $true
    }
    if (-not $Failed) { throw 'replacement with a blocked target did not fail' }
    Assert-Equal (Get-FileHash -LiteralPath $Dest).Hash $OldHash 'running binary restored'
    if (-not (Test-Path -LiteralPath $Ctl -PathType Container)) { throw 'rollback touched a foreign directory' }
    Remove-Item -LiteralPath $Ctl
    & $Installer -SourceDir $FixtureDir
    $Running.Refresh()
    if ($Running.HasExited) { throw 'replacement stopped the running binary' }
    Assert-Equal ([IO.File]::ReadAllText($Dest)) 'fixture bound' 'running binary replaced'
    Assert-Equal ([IO.File]::ReadAllText($Shim)) 'existing service shim' 'service shim untouched'
    $Running.Kill()
    $Running.WaitForExit()

    # Exercise the published (irm | iex) entrypoint without network or real releases.
    function Invoke-WebRequest {
        param([switch] $UseBasicParsing, [string] $Uri, [string] $OutFile)
        if ($Uri -notlike 'https://github.com/example/bound/releases/download/v0.0.1/*') { throw "Unexpected URL $Uri" }
        $Asset = ($Uri -split '/')[-1]
        if ($Asset -eq 'SHA256SUMS') {
            $Lines = foreach ($Name in @('bound', 'boundctl', 'boundless')) {
                $Hash = (Get-FileHash -LiteralPath (Join-Path $FixtureDir "$Name.exe")).Hash
                "$Hash  $Name-windows-x64.exe"
            }
            Set-Content -LiteralPath $OutFile -Value $Lines
        } else {
            Copy-Item -LiteralPath (Join-Path $FixtureDir ($Asset -replace '-windows-x64', '')) -Destination $OutFile
            if ($CorruptRelease -and $Asset -eq 'boundless-windows-x64.exe') { Add-Content -LiteralPath $OutFile -Value 'corrupt' }
        }
    }
    $env:BOUND_NO_MODIFY_PATH = '1'
    $env:BOUND_VERSION = '0.0.1'
    $env:BOUND_REPO = 'example/bound'
    $env:BOUND_INSTALL_DIR = Join-Path $Root 'explicit override'
    $CorruptRelease = $true
    $Failed = $false
    try { Get-Content -LiteralPath $Installer -Raw | Invoke-Expression } catch {
        if ($_ -notmatch 'Checksum mismatch for boundless-windows-x64.exe') { throw }
        $Failed = $true
    }
    if (-not $Failed -or (Test-Path -LiteralPath $env:BOUND_INSTALL_DIR)) { throw 'bad checksum did not prevent installation' }
    $CorruptRelease = $false
    Get-Content -LiteralPath $Installer -Raw | Invoke-Expression
    Assert-Equal ([IO.File]::ReadAllText((Join-Path $env:BOUND_INSTALL_DIR 'boundless.exe'))) 'fixture boundless' 'release source and legacy override'
    Write-Host 'Windows installer integration tests passed.'
} finally {
    if ($Running -and -not $Running.HasExited) { $Running.Kill(); $Running.WaitForExit() }
    if ($Running) { $Running.Dispose() }
    if ($Pushed) { Pop-Location }
    foreach ($Name in $Saved.Keys) { [Environment]::SetEnvironmentVariable($Name, $Saved[$Name]) }
    if ($null -eq $OriginalUser) { $EnvKey.DeleteValue('Path', $false) } else { $EnvKey.SetValue('Path', $OriginalUser, $OriginalKind) }
    $EnvKey.Dispose()
    if (Test-Path -LiteralPath $Root) { Remove-Item -LiteralPath $Root -Recurse -Force }
}
