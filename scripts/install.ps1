#Requires -Version 5.1
<#
.SYNOPSIS
  GoodVibes v4 Windows release installer.

.DESCRIPTION
  Downloads goodvibes-v4-windows-x64.zip and SHA256SUMS.txt from GitHub Releases,
  verifies the SHA-256 checksum strictly before extracting, installs goodvibes.exe,
  goodvibes-agent.exe, goodvibes-daemon.exe, and web-dist\ into
  %USERPROFILE%\.goodvibes\v4\runtime, and adds that directory to the user PATH.
  Never mutates legacy v3 state outside %USERPROFILE%\.goodvibes\v4\.

.EXAMPLE
  irm https://raw.githubusercontent.com/mgd34msu/goodvibes/main/scripts/install.ps1 | iex
#>
[CmdletBinding()]
param(
  [string]$Version = $(if ($env:GOODVIBES_VERSION) { $env:GOODVIBES_VERSION } else { 'latest' }),
  [string]$Repo = $(if ($env:GOODVIBES_RELEASE_REPO) { $env:GOODVIBES_RELEASE_REPO } else { 'mgd34msu/goodvibes' }),
  [string]$InstallDir = $(if ($env:GOODVIBES_INSTALL_DIR) { $env:GOODVIBES_INSTALL_DIR } else { Join-Path $env:USERPROFILE '.goodvibes\v4\runtime' }),
  [string]$FromDir = '',
  [switch]$NoPathUpdate
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# Enforce TLS 1.2+ on Windows PowerShell 5.1
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor [Net.SecurityProtocolType]::Tls13
} catch {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
}

$Asset = 'goodvibes-v4-windows-x64.zip'
if ($Version -eq 'latest') {
  $BaseUrl = "https://github.com/$Repo/releases/latest/download"
} else {
  $BaseUrl = "https://github.com/$Repo/releases/download/$Version"
}

$TmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("goodvibes-install-" + [System.Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $TmpDir -Force | Out-Null

try {
  $ZipPath = Join-Path $TmpDir $Asset
  $SumsPath = Join-Path $TmpDir 'SHA256SUMS.txt'

  Write-Host "Installing GoodVibes v4 (windows/x64, version=$Version)..."

  if ($FromDir) {
    $LocalZip = Join-Path $FromDir $Asset
    $LocalSums = Join-Path $FromDir 'SHA256SUMS.txt'
    if (-not (Test-Path -LiteralPath $LocalZip -PathType Leaf) -or -not (Test-Path -LiteralPath $LocalSums -PathType Leaf)) {
      throw "Expected $Asset and SHA256SUMS.txt in $FromDir"
    }
    Copy-Item -LiteralPath $LocalZip -Destination $ZipPath -Force
    Copy-Item -LiteralPath $LocalSums -Destination $SumsPath -Force
  } else {
    $ZipUrl = "$BaseUrl/$Asset"
    $SumsUrl = "$BaseUrl/SHA256SUMS.txt"
    Invoke-WebRequest -Uri $ZipUrl -OutFile $ZipPath -UseBasicParsing
    Invoke-WebRequest -Uri $SumsUrl -OutFile $SumsPath -UseBasicParsing
  }

  # Parse expected SHA-256 strictly before extracting anything
  $ExpectedSha = $null
  foreach ($Line in (Get-Content -LiteralPath $SumsPath -Encoding UTF8)) {
    $Trimmed = $Line.Trim()
    if (-not $Trimmed) { continue }
    if ($Trimmed -match '^([0-9a-fA-F]{64})\s+\*?(.+)$') {
      $HashCandidate = $Matches[1].ToLowerInvariant()
      $FileCandidate = $Matches[2].Trim()
      if ($FileCandidate -eq $Asset) {
        $ExpectedSha = $HashCandidate
        break
      }
    }
  }

  if (-not $ExpectedSha) {
    throw "Checksum entry for $Asset not found in SHA256SUMS.txt"
  }

  $ActualSha = (Get-FileHash -LiteralPath $ZipPath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($ExpectedSha -ne $ActualSha) {
    throw "SHA-256 checksum mismatch for $Asset!`n  expected: $ExpectedSha`n  actual:   $ActualSha"
  }

  # Validate zip entries against path traversal (Zip Slip) before extraction
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $Archive = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)
  try {
    $StageDir = Join-Path $TmpDir 'stage'
    New-Item -ItemType Directory -Path $StageDir -Force | Out-Null
    $StageRootFull = [System.IO.Path]::GetFullPath($StageDir)
    if (-not $StageRootFull.EndsWith([System.IO.Path]::DirectorySeparatorChar)) {
      $StageRootFull += [System.IO.Path]::DirectorySeparatorChar
    }
    foreach ($Entry in $Archive.Entries) {
      $DestFull = [System.IO.Path]::GetFullPath((Join-Path $StageDir $Entry.FullName))
      if (-not $DestFull.StartsWith($StageRootFull, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Refused unsafe archive entry path: $($Entry.FullName)"
      }
    }
  } finally {
    $Archive.Dispose()
  }

  Expand-Archive -LiteralPath $ZipPath -DestinationPath $StageDir -Force

  New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null

  $ExpectedBins = @('goodvibes.exe', 'goodvibes-agent.exe', 'goodvibes-daemon.exe')
  $InstalledCount = 0
  foreach ($BinName in $ExpectedBins) {
    $SrcBin = Join-Path $StageDir $BinName
    if (Test-Path -LiteralPath $SrcBin -PathType Leaf) {
      $NewBin = Join-Path $InstallDir ($BinName + '.new')
      $FinalBin = Join-Path $InstallDir $BinName
      Copy-Item -LiteralPath $SrcBin -Destination $NewBin -Force
      Move-Item -LiteralPath $NewBin -Destination $FinalBin -Force
      $InstalledCount++
    }
  }

  if ($InstalledCount -eq 0) {
    throw "Release archive $Asset did not contain any expected executables (goodvibes.exe, goodvibes-agent.exe, goodvibes-daemon.exe)."
  }

  $StageWebDist = Join-Path $StageDir 'web-dist'
  if (Test-Path -LiteralPath $StageWebDist -PathType Container) {
    $TargetWebDist = Join-Path $InstallDir 'web-dist'
    $NewWebDist = Join-Path $InstallDir 'web-dist.new'
    if (Test-Path -LiteralPath $NewWebDist) {
      Remove-Item -LiteralPath $NewWebDist -Recurse -Force
    }
    Copy-Item -LiteralPath $StageWebDist -Destination $NewWebDist -Recurse -Force
    if (Test-Path -LiteralPath $TargetWebDist) {
      Remove-Item -LiteralPath $TargetWebDist -Recurse -Force
    }
    Move-Item -LiteralPath $NewWebDist -Destination $TargetWebDist -Force
  }

  if (-not $NoPathUpdate) {
    $NormalizedInstallDir = [System.IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
    $UserPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $PathEntries = @()
    if ($UserPath) {
      $PathEntries = @($UserPath -split ';' | Where-Object { $_.Trim().Length -gt 0 })
    }
    $AlreadyInPath = $false
    foreach ($Entry in $PathEntries) {
      try {
        if ([System.IO.Path]::GetFullPath($Entry.Trim()).TrimEnd('\').Equals($NormalizedInstallDir, [System.StringComparison]::OrdinalIgnoreCase)) {
          $AlreadyInPath = $true
          break
        }
      } catch {
        if ($Entry.Trim().TrimEnd('\').Equals($NormalizedInstallDir, [System.StringComparison]::OrdinalIgnoreCase)) {
          $AlreadyInPath = $true
          break
        }
      }
    }
    if (-not $AlreadyInPath) {
      $NewUserPath = if ($PathEntries.Count -gt 0) { ($PathEntries + $NormalizedInstallDir) -join ';' } else { $NormalizedInstallDir }
      [Environment]::SetEnvironmentVariable('Path', $NewUserPath, 'User')
      Write-Host "Added $NormalizedInstallDir to user PATH."
    }
    if (-not (($env:PATH -split ';') | Where-Object { $_.Trim().TrimEnd('\').Equals($NormalizedInstallDir, [System.StringComparison]::OrdinalIgnoreCase) })) {
      $env:PATH = "$NormalizedInstallDir;$env:PATH"
    }
  }

  $ShortSha = $ActualSha.Substring(0, 16)
  Write-Host "Installed $InstalledCount GoodVibes v4 executable(s) into $InstallDir (verified SHA-256: $ShortSha...)."
} finally {
  if (Test-Path -LiteralPath $TmpDir) {
    Remove-Item -LiteralPath $TmpDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
