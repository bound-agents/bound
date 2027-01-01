# Bound Installer for Windows
# Usage:
#   irm https://bound-agents.github.io/bound/install.ps1 | iex
#
# Local build: .\install.ps1 -SourceDir path\to\dist [-ConfigDir path\to\config]
#
# Optional environment variables:
#   BOUND_CONFIG_DIR     Same directory as bound service install --config-dir.
#                        Defaults to the installed Bound service's config or $HOME\bound\config.
#   BOUND_INSTALL_DIR    Legacy explicit destination override (default: <config parent>\data\bin).
#   BOUND_VERSION        Specific release tag (default: latest).
#   BOUND_REPO           Release repository (default: bound-agents/bound).
#   BOUND_DOWNLOAD_URL   Base URL serving SHA256SUMS and the release assets, such as a mirror
#                        (default: the GitHub release for BOUND_REPO and BOUND_VERSION).
#   BOUND_NO_MODIFY_PATH Set to "1" to leave user and process PATH unchanged.

param([string] $SourceDir, [string] $ConfigDir)

# Scope functions and preferences, but keep process environment changes visible to irm | iex.
& {
    param([string] $SourceDir, [string] $ConfigDir)
    $ErrorActionPreference = 'Stop'
    $Binaries = @('bound', 'boundctl', 'boundless')

    function Get-FullPath([string] $Path) {
        [IO.Path]::GetFullPath($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path))
    }

    function Get-PathKey([string] $Path) {
        $Path = [Environment]::ExpandEnvironmentVariables($Path.Trim().Trim('"'))
        if (-not $Path) { return '' }
        try {
            $Full = Get-FullPath $Path
            $Root = [IO.Path]::GetPathRoot($Full)
            if ($Full.Length -le $Root.Length) { $Root } else { $Full.TrimEnd('\', '/') }
        } catch { '' }
    }

    function Add-BinToPath([string] $Path) {
        $Entries = if ($Path) { @($Path.Split(';') | Where-Object { (Get-PathKey $_) -ine $InstallKey }) }
        (@($InstallDir) + @($Entries | Where-Object { $null -ne $_ })) -join ';'
    }

    function Send-EnvironmentChange {
        # SetEnvironmentVariable would replace REG_EXPAND_SZ with REG_SZ. Keep
        # unexpanded entries and notify Explorer after writing the registry value.
        if (-not ('BoundInstaller.EnvironmentChange' -as [type])) {
            Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace BoundInstaller {
    public static class EnvironmentChange {
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern IntPtr SendMessageTimeout(IntPtr window, uint message, UIntPtr wParam,
            string lParam, uint flags, uint timeout, out UIntPtr result);
    }
}
'@
        }
        $Result = [UIntPtr]::Zero
        [void][BoundInstaller.EnvironmentChange]::SendMessageTimeout([IntPtr]0xffff, 0x1a, [UIntPtr]::Zero, 'Environment', 2, 1000, [ref] $Result)
    }

    function Invoke-BinaryFileOperation([string] $Action, [string] $From, [string] $To) {
        for ($Attempt = 1; ; $Attempt++) {
            try {
                if ($Action -eq 'move') { [IO.File]::Move($From, $To) }
                else { [IO.File]::Copy($From, $To, $true) } # Only run-private copies; replace a partial copy on retry.
                return
            } catch {
                $Cause = $_.Exception.GetBaseException()
                # Windows HRESULTs: access denied, sharing/lock violation, file already
                # exists, delete pending, and mapped file. A directory will not clear.
                $Retryable = ($Cause.HResult -band -65536) -eq -2147024896 -and
                    ($Cause.HResult -band 65535) -in @(5, 32, 33, 80, 183, 303, 1224)
                if (-not $Retryable -or $Attempt -ge 8 -or [IO.Directory]::Exists($To)) {
                    throw "Cannot $Action '$From' to '$To': $($Cause.Message)"
                }
                Start-Sleep -Milliseconds 200
            }
        }
    }

    function Save-Download($Client, [string] $Uri, [string] $Path) {
        # Stream the body straight to disk. Invoke-WebRequest redraws its progress bar for every
        # chunk, which makes large downloads crawl on Windows PowerShell 5.1.
        $Response = $null
        $File = $null
        try {
            $Response = $Client.GetAsync($Uri, [Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
            if (-not $Response.IsSuccessStatusCode) { throw "HTTP $([int] $Response.StatusCode) $($Response.ReasonPhrase)" }
            $Expected = $Response.Content.Headers.ContentLength
            $Body = $Response.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
            $File = [IO.File]::Open($Path, [IO.FileMode]::Create, [IO.FileAccess]::Write, [IO.FileShare]::None)
            $Body.CopyTo($File, 1MB)
            # A connection that closes early can end the stream without an error.
            if ($null -ne $Expected -and $File.Length -ne $Expected) { throw "received $($File.Length) of $Expected bytes" }
        } catch {
            throw "Download of $Uri failed: $($_.Exception.GetBaseException().Message)"
        } finally {
            if ($File) { $File.Dispose() }
            if ($Response) { $Response.Dispose() }
        }
    }

    function Install-BoundBinaries([string] $InputDir, [string] $AssetSuffix) {
        [void][IO.Directory]::CreateDirectory($InstallDir)
        $RunId = [Guid]::NewGuid().ToString('N')
        $Entries = foreach ($Bin in $Binaries) {
            @{
                Source = Join-Path $InputDir "$Bin$AssetSuffix.exe"
                Dest = Join-Path $InstallDir "$Bin.exe"
                Stage = Join-Path $InstallDir ".$Bin.exe.new.$RunId"
                Backup = Join-Path $InstallDir ".$Bin.exe.bak.$RunId"
                Restore = Join-Path $InstallDir ".$Bin.exe.restore.$RunId"
                Saved = $false
                Installed = $false
                KeepStage = $false
            }
        }
        try {
            # All copies are staged before any live target changes. File.Move
            # renames a mapped exe without overwriting it or stopping its process.
            foreach ($Entry in $Entries) { Invoke-BinaryFileOperation copy $Entry.Source $Entry.Stage }
            try {
                foreach ($Entry in $Entries) {
                    # Directory.Exists also distinguishes a foreign directory from a missing exe.
                    if ([IO.Directory]::Exists($Entry.Dest)) { throw "Expected a binary, found a directory at '$($Entry.Dest)'." }
                    if ([IO.File]::Exists($Entry.Dest)) {
                        Invoke-BinaryFileOperation move $Entry.Dest $Entry.Backup
                        $Entry.Saved = $true
                    }
                    Invoke-BinaryFileOperation move $Entry.Stage $Entry.Dest
                    $Entry.Installed = $true
                }
            } catch {
                $Primary = $_
                $RestoreFailures = @()
                for ($Index = $Entries.Count - 1; $Index -ge 0; $Index--) {
                    $Entry = $Entries[$Index]
                    try {
                        if ($Entry.Saved) {
                            # The old image can still be open without delete sharing. Read it
                            # into a sibling first; leave the backup alone until rollback succeeds.
                            Invoke-BinaryFileOperation copy $Entry.Backup $Entry.Restore
                        }
                        if ($Entry.Installed) { Invoke-BinaryFileOperation move $Entry.Dest $Entry.Stage }
                        if ($Entry.Saved) {
                            try {
                                Invoke-BinaryFileOperation move $Entry.Restore $Entry.Dest
                            } catch {
                                $RestoreError = $_
                                if ($Entry.Installed) {
                                    # The replacement is now at Stage. File.Move cannot overwrite
                                    # a file or directory that appeared at Dest during rollback.
                                    try {
                                        Invoke-BinaryFileOperation move $Entry.Stage $Entry.Dest
                                    } catch {
                                        $Entry.KeepStage = $true
                                        throw "$RestoreError; could not put the replacement back ($_). The replacement was left at '$($Entry.Stage)'."
                                    }
                                }
                                throw $RestoreError
                            }
                        }
                    } catch {
                        $RestoreFailures += "$($Entry.Dest): $_"
                    }
                }
                if ($RestoreFailures.Count) {
                    throw "Replacing the binaries failed ($Primary); restore also failed: $($RestoreFailures -join '; '). Check for backups in '$InstallDir' with suffix '.bak.$RunId' before retrying."
                }
                foreach ($Entry in $Entries) {
                    if ($Entry.Saved) { Remove-Item -LiteralPath $Entry.Backup -Force -ErrorAction SilentlyContinue }
                }
                throw "Replacing the binaries failed ($Primary); the previous binaries were restored."
            }
            foreach ($Entry in $Entries) {
                if ($Entry.Saved) {
                    # A backup still mapped by a running process may stay behind.
                    Remove-Item -LiteralPath $Entry.Backup -Force -ErrorAction SilentlyContinue
                }
            }
        } finally {
            foreach ($Entry in $Entries) {
                if (-not $Entry.KeepStage) { Remove-Item -LiteralPath $Entry.Stage -Force -ErrorAction SilentlyContinue }
                Remove-Item -LiteralPath $Entry.Restore -Force -ErrorAction SilentlyContinue
            }
        }
    }

    function Get-ServiceConfigDir {
        try {
            $Service = Get-ItemProperty -LiteralPath 'HKLM:\SYSTEM\CurrentControlSet\Services\Bound' -Name ImagePath -ErrorAction Stop
        } catch { return }
        # SCM registers the quoted helper followed by --exec and --config-dir.
        $Argv = @([regex]::Matches([string] $Service.ImagePath, '"([^"]*)"|(\S+)') | ForEach-Object {
            if ($_.Groups[1].Success) { $_.Groups[1].Value } else { $_.Groups[2].Value }
        })
        if (-not $Argv.Count -or [IO.Path]::GetFileName($Argv[0]) -ine 'bound-service.exe') { return }
        $Index = [Array]::IndexOf($Argv, '--config-dir')
        if ($Index -ge 0 -and $Index + 1 -lt $Argv.Count -and $Argv[$Index + 1] -match '^(?:[A-Za-z]:[\\/]|\\\\)') {
            $Argv[$Index + 1]
        }
    }

    if (-not $ConfigDir) { $ConfigDir = $env:BOUND_CONFIG_DIR }
    if (-not $ConfigDir) { $ConfigDir = Get-ServiceConfigDir }
    if (-not $ConfigDir) { $ConfigDir = Join-Path $env:USERPROFILE 'bound\config' }
    $ConfigDir = Get-FullPath $ConfigDir
    # Match resolveServicePaths(): data is a sibling of the resolved config directory.
    $Parent = [IO.Path]::GetDirectoryName($ConfigDir.TrimEnd('\', '/'))
    if (-not $Parent) { $Parent = [IO.Path]::GetPathRoot($ConfigDir) }
    $CanonicalDir = [IO.Path]::Combine($Parent, 'data', 'bin')
    $InstallDir = $CanonicalDir
    if ($env:BOUND_INSTALL_DIR) { $InstallDir = Get-FullPath $env:BOUND_INSTALL_DIR }
    $InstallKey = Get-PathKey $InstallDir
    if ($InstallKey -ine (Get-PathKey $CanonicalDir)) {
        Write-Warning "BOUND_INSTALL_DIR overrides the service directory ($CanonicalDir); service upgrades won't update $InstallDir."
    }
    if ($env:BOUND_NO_MODIFY_PATH -ne '1' -and $InstallDir.Contains(';')) {
        throw 'The installation directory cannot contain a PATH separator (;) unless BOUND_NO_MODIFY_PATH=1.'
    }

    if ($SourceDir) {
        Install-BoundBinaries (Get-FullPath $SourceDir) ''
    } else {
        $Repo = if ($env:BOUND_REPO) { $env:BOUND_REPO } else { 'bound-agents/bound' }
        try {
            $Arch = [Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
        } catch {
            $Arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
        }
        switch -Regex ($Arch) {
            '^(X64|AMD64)$' { }
            '^Arm64$' { Write-Host 'Windows ARM64 detected; installing windows-x64 (via x64 emulation).' }
            default { throw "Unsupported Windows architecture '$Arch'. Bound requires 64-bit Windows (x64 or ARM64)." }
        }
        $Target = 'windows-x64'
        $VersionLabel = 'latest'
        $BaseUrl = "https://github.com/$Repo/releases/latest/download"
        if ($env:BOUND_VERSION) {
            $VersionLabel = 'v' + $env:BOUND_VERSION.TrimStart('v')
            $BaseUrl = "https://github.com/$Repo/releases/download/$VersionLabel"
        }
        if ($env:BOUND_DOWNLOAD_URL) { $BaseUrl = $env:BOUND_DOWNLOAD_URL.TrimEnd('/') }

        $TempDir = Join-Path ([IO.Path]::GetTempPath()) ('bound-install-' + [Guid]::NewGuid().ToString('N'))
        [void][IO.Directory]::CreateDirectory($TempDir)
        $Client = $null
        try {
            Write-Host "Installing Bound ($VersionLabel) for $Target into $InstallDir..."
            # HttpClient ships with .NET Framework 4.5 and every PowerShell 7 runtime, follows
            # GitHub's redirect to its asset host, and uses the system proxy.
            Add-Type -AssemblyName System.Net.Http
            if ($PSVersionTable.PSEdition -ne 'Core') {
                # Older .NET Framework defaults can exclude TLS 1.2, which GitHub requires. Leave the
                # OS default (0) alone so it can still negotiate TLS 1.3.
                $Protocols = [Net.ServicePointManager]::SecurityProtocol
                if ([int] $Protocols -ne 0) {
                    [Net.ServicePointManager]::SecurityProtocol = $Protocols -bor [Net.SecurityProtocolType]::Tls12
                }
            }
            $Client = New-Object Net.Http.HttpClient
            # Match Invoke-WebRequest: no overall deadline, since a slow link can need minutes per binary.
            $Client.Timeout = [Threading.Timeout]::InfiniteTimeSpan
            $SumsPath = Join-Path $TempDir 'SHA256SUMS'
            Save-Download $Client "$BaseUrl/SHA256SUMS" $SumsPath
            $Checksums = @{}
            foreach ($Line in (Get-Content -LiteralPath $SumsPath)) {
                if ($Line -match '^\s*([0-9a-fA-F]{64})\s+\*?(.+?)\s*$') { $Checksums[$Matches[2]] = $Matches[1] }
            }
            foreach ($Bin in $Binaries) {
                $Asset = "$Bin-$Target.exe"
                $TempFile = Join-Path $TempDir $Asset
                if (-not $Checksums.ContainsKey($Asset)) { throw "Checksum for '$Asset' not found in SHA256SUMS." }
                Write-Host "  downloading $Asset..."
                Save-Download $Client "$BaseUrl/$Asset" $TempFile
                $Actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $TempFile).Hash
                if ($Actual -ine $Checksums[$Asset]) { throw "Checksum mismatch for $Asset (expected $($Checksums[$Asset]), got $Actual)." }
            }
            Install-BoundBinaries $TempDir "-$Target"
        } finally {
            if ($Client) { $Client.Dispose() }
            Remove-Item -LiteralPath $TempDir -Recurse -Force -ErrorAction SilentlyContinue
            if ([IO.Directory]::Exists($TempDir)) { Write-Warning "Could not remove temporary download directory $TempDir." }
        }
    }

    $ProcessPath = $env:Path
    $MachinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $ChangePath = $env:BOUND_NO_MODIFY_PATH -ne '1'
    $UserEnv = if ($ChangePath) { [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment') }
               else { [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment') }
    try {
        $UserPath = if ($UserEnv) { $UserEnv.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) }
        if ($ChangePath) {
            $NewUserPath = Add-BinToPath $UserPath
            if ($NewUserPath -cne $UserPath) {
                $Kind = if ($null -eq $UserPath) { 'ExpandString' } else { $UserEnv.GetValueKind('Path') }
                $UserEnv.SetValue('Path', $NewUserPath, $Kind)
                try { Send-EnvironmentChange } catch { Write-Warning 'User PATH was saved; sign out and back in to refresh Explorer.' }
            }
            $env:Path = Add-BinToPath $ProcessPath
        }
    } finally {
        if ($UserEnv) { $UserEnv.Dispose() }
    }

    $SearchDirs = @($ProcessPath -split ';') + @($UserPath -split ';') + @($MachinePath -split ';')
    $SearchDirs += @('.', $CanonicalDir, (Join-Path $env:USERPROFILE '.local\bin'))
    if ($env:LOCALAPPDATA) { $SearchDirs += Join-Path $env:LOCALAPPDATA 'bound' }
    $OtherBinaries = foreach ($Dir in ($SearchDirs | ForEach-Object { Get-PathKey $_ } | Sort-Object -Unique)) {
        if (-not $Dir -or $Dir -ieq $InstallKey) { continue }
        foreach ($Bin in $Binaries) {
            $Other = [IO.Path]::Combine($Dir, "$Bin.exe")
            if ([IO.File]::Exists($Other)) { $Other }
        }
    }
    if ($OtherBinaries) {
        Write-Warning "Other Bound binaries were left untouched. Copies on machine PATH or in the current directory can take precedence: $($OtherBinaries -join '; ')"
    }

    Write-Host "Installed bound.exe, boundctl.exe, and boundless.exe to $InstallDir."
    if ($ChangePath) { Write-Host "Prepended $InstallDir to user and installer-process PATH." }
    if (-not $SourceDir) {
        Write-Host 'Use this config directory for bound init, start, and service install:'
        # Quote for PowerShell, including paths with apostrophes or dollar signs.
        $ConfigArg = "'" + $ConfigDir.Replace("'", "''") + "'"
        Write-Host "  bound init --ollama --config-dir $ConfigArg  # or another preset; omit it for no local inference"
        Write-Host "  bound start --config-dir $ConfigArg"
        Write-Host "  bound service install --config-dir $ConfigArg  # optional; run as Administrator"
    }
} $SourceDir $ConfigDir
