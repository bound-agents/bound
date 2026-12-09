# Bound Installer for Windows
# Usage:
#   irm https://bound-agents.github.io/bound/install.ps1 | iex
#
# Optional environment variables:
#   $env:BOUND_VERSION        Specific release tag (e.g. "v0.0.292"). Defaults to latest.
#   $env:BOUND_INSTALL_DIR    Target directory. Defaults to "$env:LOCALAPPDATA\bound".
#   $env:BOUND_NO_MODIFY_PATH Set to "1" to skip updating User PATH.

$ErrorActionPreference = "Stop"

$Repo = if ($env:BOUND_REPO) { $env:BOUND_REPO } else { "bound-agents/bound" }
$InstallDir = if ($env:BOUND_INSTALL_DIR) { $env:BOUND_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "bound" }
$RequestedVersion = $env:BOUND_VERSION
$NoModifyPath = $env:BOUND_NO_MODIFY_PATH -eq "1"

# Detect host architecture.
$Arch = $null
try {
    $Arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
} catch {
    $Arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
}

switch -Regex ($Arch) {
    "^(X64|AMD64)$" {
        $Target = "windows-x64"
    }
    "^Arm64$" {
        Write-Host "Windows ARM64 detected; installing the windows-x64 binaries (runs via Windows x64 emulation)."
        $Target = "windows-x64"
    }
    default {
        throw "Unsupported Windows architecture '$Arch'. Bound requires 64-bit Windows (x64 or ARM64)."
    }
}

if ($RequestedVersion) {
    $Tag = "v" + $RequestedVersion.TrimStart("v")
    $BaseUrl = "https://github.com/$Repo/releases/download/$Tag"
    $VersionLabel = $Tag
} else {
    $BaseUrl = "https://github.com/$Repo/releases/latest/download"
    $VersionLabel = "latest"
}

$TempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("bound-install-" + [System.Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $TempDir -Force | Out-Null

try {
    Write-Host "Installing Bound ($VersionLabel) for $Target into $InstallDir..."

    $SumsPath = Join-Path $TempDir "SHA256SUMS"
    Invoke-WebRequest -UseBasicParsing -Uri "$BaseUrl/SHA256SUMS" -OutFile $SumsPath

    $Checksums = @{}
    foreach ($line in (Get-Content -Path $SumsPath)) {
        if ($line -match '^\s*([0-9a-fA-F]{64})\s+\*?(.+?)\s*$') {
            $Checksums[$matches[2]] = $matches[1].ToLowerInvariant()
        }
    }

    $Binaries = @("bound", "boundctl", "boundless")
    foreach ($bin in $Binaries) {
        $Asset = "$bin-$Target.exe"
        $TempFile = Join-Path $TempDir $Asset
        Write-Host "  downloading $Asset..."
        Invoke-WebRequest -UseBasicParsing -Uri "$BaseUrl/$Asset" -OutFile $TempFile

        if (-not $Checksums.ContainsKey($Asset)) {
            throw "Checksum for '$Asset' not found in SHA256SUMS."
        }
        $Actual = (Get-FileHash -Algorithm SHA256 -Path $TempFile).Hash.ToLowerInvariant()
        $Expected = $Checksums[$Asset]
        if ($Actual -ne $Expected) {
            throw "Checksum mismatch for $Asset (expected $Expected, got $Actual)."
        }
    }

    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
    foreach ($bin in $Binaries) {
        $Asset = "$bin-$Target.exe"
        $Source = Join-Path $TempDir $Asset
        $Dest = Join-Path $InstallDir "$bin.exe"
        Move-Item -Path $Source -Destination $Dest -Force
    }
} finally {
    if (Test-Path $TempDir) {
        Remove-Item -Path $TempDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

$PathAdded = $false
if (-not $NoModifyPath) {
    $UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $Entries = @()
    if ($UserPath) {
        $Entries = $UserPath -split ";" | Where-Object { $_ -ne "" }
    }
    $NormalizedTarget = $InstallDir.TrimEnd("\")
    $AlreadyPresent = $Entries | Where-Object { $_.TrimEnd("\") -ieq $NormalizedTarget }
    if (-not $AlreadyPresent) {
        $NewUserPath = (@($InstallDir) + $Entries) -join ";"
        [Environment]::SetEnvironmentVariable("Path", $NewUserPath, "User")
        $PathAdded = $true
    }
    if (($env:Path -split ";" | Where-Object { $_.TrimEnd("\") -ieq $NormalizedTarget }).Count -eq 0) {
        $env:Path = "$InstallDir;$env:Path"
    }
}

$BoundExe = Join-Path $InstallDir "bound.exe"
$InstalledVersion = ""
try {
    $InstalledVersion = (& $BoundExe --version 2>$null | Out-String).Trim()
} catch {
    $InstalledVersion = ""
}

Write-Host ""
if ($InstalledVersion) {
    Write-Host "Installed $InstalledVersion (bound.exe, boundctl.exe, boundless.exe)."
} else {
    Write-Host "Installed bound.exe, boundctl.exe, and boundless.exe to $InstallDir."
}
if ($PathAdded) {
    Write-Host "Added $InstallDir to your user PATH (active in this shell and new terminals)."
}
Write-Host ""
Write-Host "Next steps:"
Write-Host "  mkdir bound; cd bound"
Write-Host "  bound init --ollama    # or: bound init --hub; bound login --chatgpt"
Write-Host "  bound start"
