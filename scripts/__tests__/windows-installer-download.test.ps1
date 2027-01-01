# Run on Windows under Windows PowerShell 5.1 or PowerShell 7.
# Serves a fake release from a loopback HTTP server and runs the published (irm | iex) entrypoint.
$ErrorActionPreference = 'Stop'
$Installer = Join-Path $PSScriptRoot '../../packages/docs/public/install.ps1'
$Root = Join-Path ([IO.Path]::GetTempPath()) ('bound installer download ' + [Guid]::NewGuid().ToString('N'))
$Saved = @{}
foreach ($Name in @('USERPROFILE', 'BOUND_INSTALL_DIR', 'BOUND_CONFIG_DIR', 'BOUND_NO_MODIFY_PATH', 'BOUND_VERSION', 'BOUND_REPO', 'BOUND_DOWNLOAD_URL')) {
    $Saved[$Name] = [Environment]::GetEnvironmentVariable($Name)
}
$Server = $null
$Binaries = @('bound', 'boundctl', 'boundless')

function Assert-Equal($Actual, $Expected, $Label) {
    if ($Actual -cne $Expected) { throw "${Label}: expected '$Expected', got '$Actual'" }
}

# The installer must not fall back to the cmdlets whose progress rendering stalls 5.1.
function Invoke-WebRequest { throw 'installer called Invoke-WebRequest' }
function Invoke-RestMethod { throw 'installer called Invoke-RestMethod' }

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;

namespace BoundInstallerTest {
    public class ReleaseServer : IDisposable {
        private readonly TcpListener listener;
        public readonly Dictionary<string, byte[]> Files = new Dictionary<string, byte[]>();
        public readonly List<string> Paths = new List<string>();
        public string Truncate;
        public string Corrupt;
        public string Missing;

        public ReleaseServer() {
            listener = new TcpListener(IPAddress.Loopback, 0);
            listener.Start();
            Thread thread = new Thread(Serve);
            thread.IsBackground = true;
            thread.Start();
        }

        public int Port { get { return ((IPEndPoint) listener.LocalEndpoint).Port; } }

        private void Serve() {
            while (true) {
                TcpClient client;
                try { client = listener.AcceptTcpClient(); } catch { return; }
                try { Handle(client.GetStream()); } catch { } finally { client.Close(); }
            }
        }

        private void Handle(NetworkStream stream) {
            StreamReader reader = new StreamReader(stream, Encoding.ASCII);
            string request = reader.ReadLine();
            string line;
            while (!string.IsNullOrEmpty(line = reader.ReadLine())) { }
            string path = request.Split(' ')[1];
            lock (Paths) { Paths.Add(path); }
            if (path.StartsWith("/release/")) {
                string name = path.Substring(9);
                if (name == Missing) Send(stream, "404 Not Found", "", null, 0);
                else Send(stream, "302 Found", "Location: http://127.0.0.1:" + Port + "/assets/" + name + "\r\n", null, 0);
                return;
            }
            byte[] body;
            if (!path.StartsWith("/assets/") || !Files.TryGetValue(path.Substring(8), out body)) {
                Send(stream, "404 Not Found", "", null, 0);
                return;
            }
            string asset = path.Substring(8);
            if (asset == Corrupt) {
                body = (byte[]) body.Clone();
                body[0] ^= 0xFF;
            }
            // A truncated reply promises the full length, sends half, and closes the connection.
            Send(stream, "200 OK", "Content-Type: application/octet-stream\r\n", body, asset == Truncate ? body.Length / 2 : body.Length);
        }

        private static void Send(Stream stream, string status, string headers, byte[] body, int count) {
            string head = "HTTP/1.1 " + status + "\r\nContent-Length: " + (body == null ? 0 : body.Length) +
                "\r\nConnection: close\r\n" + headers + "\r\n";
            byte[] bytes = Encoding.ASCII.GetBytes(head);
            stream.Write(bytes, 0, bytes.Length);
            if (body != null) stream.Write(body, 0, count);
            stream.Flush();
        }

        public void Dispose() { listener.Stop(); }
    }
}
'@

function Invoke-PublishedInstaller { Get-Content -LiteralPath $Installer -Raw | Invoke-Expression }

function Assert-InstallFails([string] $Pattern, [string] $Label) {
    $Failed = $false
    try { Invoke-PublishedInstaller } catch {
        if ($_.Exception.Message -notmatch $Pattern) { throw "${Label}: unexpected error: $($_.Exception.Message)" }
        $Failed = $true
    }
    if (-not $Failed) { throw "${Label}: the install succeeded" }
}

function Assert-Untouched([string] $Label) {
    foreach ($Bin in $Binaries) {
        Assert-Equal ([IO.File]::ReadAllText((Join-Path $InstallDir "$Bin.exe"))) "previous $Bin" "$Label ($Bin.exe)"
    }
    $Hidden = @([IO.Directory]::GetFiles($InstallDir) | Where-Object { [IO.Path]::GetFileName($_).StartsWith('.') })
    Assert-Equal $Hidden.Count 0 "$Label (staging and backup files)"
}

$TempBefore = @([IO.Directory]::GetDirectories([IO.Path]::GetTempPath(), 'bound-install-*'))
try {
    [void][IO.Directory]::CreateDirectory($Root)
    $Server = New-Object BoundInstallerTest.ReleaseServer
    $Hashes = @{}
    $Sha = [Security.Cryptography.SHA256]::Create()
    $Sums = foreach ($Bin in $Binaries) {
        # Several copy buffers long, with a tail that does not fill one.
        $Bytes = New-Object byte[] (3MB + 17)
        (New-Object Random ($Bin.Length)).NextBytes($Bytes)
        $Hash = [BitConverter]::ToString($Sha.ComputeHash($Bytes)).Replace('-', '')
        $Server.Files["$Bin-windows-x64.exe"] = $Bytes
        $Hashes[$Bin] = $Hash
        "$Hash  $Bin-windows-x64.exe"
    }
    $Sha.Dispose()
    $Server.Files['SHA256SUMS'] = [Text.Encoding]::ASCII.GetBytes(($Sums -join "`n") + "`n")

    $InstallDir = Join-Path $Root 'explicit override'
    $env:USERPROFILE = Join-Path $Root 'profile'
    $env:BOUND_CONFIG_DIR = Join-Path $Root 'config'
    $env:BOUND_INSTALL_DIR = $InstallDir
    $env:BOUND_NO_MODIFY_PATH = '1'
    $env:BOUND_VERSION = '0.0.1'
    $env:BOUND_REPO = 'example/bound'
    $env:BOUND_DOWNLOAD_URL = "http://127.0.0.1:$($Server.Port)/release/"

    $Server.Corrupt = 'boundless-windows-x64.exe'
    Assert-InstallFails 'Checksum mismatch for boundless-windows-x64\.exe' 'corrupt asset'
    if (Test-Path -LiteralPath $InstallDir) { throw 'a bad checksum still created the install directory' }
    $Server.Corrupt = $null

    Invoke-PublishedInstaller
    foreach ($Bin in $Binaries) {
        Assert-Equal (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $InstallDir "$Bin.exe")).Hash $Hashes[$Bin] "downloaded $Bin.exe"
    }
    foreach ($Path in @('/release/SHA256SUMS', '/assets/SHA256SUMS', '/release/boundless-windows-x64.exe', '/assets/boundless-windows-x64.exe')) {
        if (-not $Server.Paths.Contains($Path)) { throw "redirected download never requested $Path" }
    }

    foreach ($Bin in $Binaries) { [IO.File]::WriteAllText((Join-Path $InstallDir "$Bin.exe"), "previous $Bin") }
    $Server.Truncate = 'boundless-windows-x64.exe'
    Assert-InstallFails 'Download of http://127\.0\.0\.1:\d+/release/boundless-windows-x64\.exe failed' 'truncated asset'
    Assert-Untouched 'truncated download'
    $Server.Truncate = $null

    $Server.Missing = 'boundctl-windows-x64.exe'
    Assert-InstallFails 'boundctl-windows-x64\.exe failed: HTTP 404' 'missing asset'
    Assert-Untouched 'missing asset'
    $Server.Missing = $null

    $TempAfter = @([IO.Directory]::GetDirectories([IO.Path]::GetTempPath(), 'bound-install-*') | Where-Object { $TempBefore -notcontains $_ })
    Assert-Equal $TempAfter.Count 0 'temporary download directories removed'
    Write-Host "Windows installer download tests passed on PowerShell $($PSVersionTable.PSVersion)."
} finally {
    if ($Server) { $Server.Dispose() }
    foreach ($Name in $Saved.Keys) { [Environment]::SetEnvironmentVariable($Name, $Saved[$Name]) }
    if (Test-Path -LiteralPath $Root) { Remove-Item -LiteralPath $Root -Recurse -Force }
}
