#Requires -Version 5.1
<#
.SYNOPSIS
  GoodVibes v4 Windows release installer.

.DESCRIPTION
  Downloads goodvibes-v4-windows-x64.zip and SHA256SUMS.txt from GitHub Releases over
  HTTPS-only (refusing HTTPS->HTTP redirect downgrades), verifies the SHA-256 checksum
  strictly before extracting, validates ZIP entries against Zip Slip and symlinks,
  atomically installs goodvibes.exe, goodvibes-agent.exe, goodvibes-daemon.exe, and
  web-dist\ into %USERPROFILE%\.goodvibes\v4\runtime, and adds that directory to the
  user PATH. Never mutates legacy v3 state outside %USERPROFILE%\.goodvibes\v4\.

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

# Strictly validate Repo and Version before interpolating into release URLs
if ($Repo -notmatch '^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$' -or $Repo.Contains('..')) {
  throw "Invalid Repo parameter: $Repo"
}
if ($Version -notmatch '^(latest|v[0-9A-Za-z._+-]+)$' -or $Version.Contains('..')) {
  throw "Invalid Version parameter: $Version"
}

function Invoke-HttpsOnlyDownload {
  param(
    [Parameter(Mandatory = $true)][string]$Uri,
    [Parameter(Mandatory = $true)][string]$OutFile,
    [int]$MaxRedirects = 10
  )
  $CurrentUri = [System.Uri]$Uri
  for ($Hop = 0; $Hop -le $MaxRedirects; $Hop++) {
    if ($CurrentUri.Scheme -ne 'https') {
      throw "Refused non-HTTPS download or redirect URI: $($CurrentUri.AbsoluteUri)"
    }
    $Req = [System.Net.HttpWebRequest]::Create($CurrentUri)
    $Req.Method = 'GET'
    $Req.AllowAutoRedirect = $false
    $Req.UserAgent = 'goodvibes-installer/4'
    $Resp = $null
    try {
      try {
        $Resp = [System.Net.HttpWebResponse]$Req.GetResponse()
      } catch [System.Net.WebException] {
        if ($_.Exception.Response -is [System.Net.HttpWebResponse]) {
          $Resp = [System.Net.HttpWebResponse]$_.Exception.Response
        } else {
          throw
        }
      }
      $Code = [int]$Resp.StatusCode
      if ($Code -in @(301, 302, 303, 307, 308)) {
        $Location = $Resp.Headers['Location']
        if (-not $Location) {
          throw "HTTP $Code redirect missing Location header from $($CurrentUri.AbsoluteUri)"
        }
        $NextUri = New-Object System.Uri($CurrentUri, $Location)
        if ($NextUri.Scheme -ne 'https') {
          throw "Refused HTTPS-to-$($NextUri.Scheme) redirect downgrade to $($NextUri.AbsoluteUri)"
        }
        $CurrentUri = $NextUri
        continue
      }
      if ($Code -lt 200 -or $Code -ge 300) {
        throw "HTTP $Code downloading $($CurrentUri.AbsoluteUri)"
      }
      $InStream = $Resp.GetResponseStream()
      $OutStream = [System.IO.File]::Open($OutFile, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
      try {
        $InStream.CopyTo($OutStream)
      } finally {
        $OutStream.Dispose()
        $InStream.Dispose()
      }
      return
    } finally {
      if ($Resp) { $Resp.Dispose() }
    }
  }
  throw "Exceeded maximum redirect hops ($MaxRedirects) downloading $Uri"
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
    Invoke-HttpsOnlyDownload -Uri $ZipUrl -OutFile $ZipPath
    Invoke-HttpsOnlyDownload -Uri $SumsUrl -OutFile $SumsPath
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

  # Validate zip entries against path traversal (Zip Slip) and symlinks before extraction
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
      $EntryName = $Entry.FullName
      if ($EntryName.StartsWith('/') -or $EntryName.StartsWith('\') -or $EntryName.Contains(':') -or $EntryName -match '(^|[\\/])\.\.([\\/]|$)') {
        throw "Refused unsafe archive entry path: $EntryName"
      }
      # Reject Unix symlink mode (0xA000 in upper 16 bits of ExternalAttributes)
      $UnixMode = ($Entry.ExternalAttributes -shr 16) -band 0xF000
      if ($UnixMode -eq 0xA000) {
        throw "Refused symbolic link archive entry: $EntryName"
      }
      $DestFull = [System.IO.Path]::GetFullPath((Join-Path $StageDir $EntryName))
      if (-not $DestFull.StartsWith($StageRootFull, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Refused unsafe archive entry path: $EntryName"
      }
    }
  } finally {
    $Archive.Dispose()
  }

  Expand-Archive -LiteralPath $ZipPath -DestinationPath $StageDir -Force

  # Post-extraction defense-in-depth: refuse any reparse point / symlink inside StageDir
  $ReparseItems = @(Get-ChildItem -LiteralPath $StageDir -Recurse -Force | Where-Object { ($_.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0 })
  if ($ReparseItems.Count -gt 0) {
    throw "Refused extracted reparse point / symlink inside $Asset"
  }

  New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null

  $ExpectedBins = @('goodvibes.exe', 'goodvibes-agent.exe', 'goodvibes-daemon.exe')
  $InstalledCount = 0
  foreach ($BinName in $ExpectedBins) {
    $SrcBin = Join-Path $StageDir $BinName
    if (Test-Path -LiteralPath $SrcBin -PathType Leaf) {
      $NewBin = Join-Path $InstallDir ($BinName + '.new')
      $PrevBin = Join-Path $InstallDir ($BinName + '.prev')
      $FinalBin = Join-Path $InstallDir $BinName
      if (Test-Path -LiteralPath $NewBin) { Remove-Item -LiteralPath $NewBin -Force }
      if (Test-Path -LiteralPath $PrevBin) { Remove-Item -LiteralPath $PrevBin -Force -ErrorAction SilentlyContinue }
      Copy-Item -LiteralPath $SrcBin -Destination $NewBin -Force
      $MovedOld = $false
      try {
        # Windows allows renaming a running .exe; swap via .prev so live upgrades succeed atomically with rollback
        if (Test-Path -LiteralPath $FinalBin) {
          Move-Item -LiteralPath $FinalBin -Destination $PrevBin -Force
          $MovedOld = $true
        }
        Move-Item -LiteralPath $NewBin -Destination $FinalBin -Force
        if ($MovedOld -and (Test-Path -LiteralPath $PrevBin)) {
          Remove-Item -LiteralPath $PrevBin -Force -ErrorAction SilentlyContinue
        }
      } catch {
        if ($MovedOld -and (Test-Path -LiteralPath $PrevBin) -and -not (Test-Path -LiteralPath $FinalBin)) {
          Move-Item -LiteralPath $PrevBin -Destination $FinalBin -Force -ErrorAction SilentlyContinue
        }
        if (Test-Path -LiteralPath $NewBin) {
          Remove-Item -LiteralPath $NewBin -Force -ErrorAction SilentlyContinue
        }
        throw
      }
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
    $OldWebDist = Join-Path $InstallDir 'web-dist.old'
    if (Test-Path -LiteralPath $NewWebDist) { Remove-Item -LiteralPath $NewWebDist -Recurse -Force }
    if (Test-Path -LiteralPath $OldWebDist) { Remove-Item -LiteralPath $OldWebDist -Recurse -Force }
    Copy-Item -LiteralPath $StageWebDist -Destination $NewWebDist -Recurse -Force
    $MovedOldWeb = $false
    try {
      if (Test-Path -LiteralPath $TargetWebDist) {
        Move-Item -LiteralPath $TargetWebDist -Destination $OldWebDist -Force
        $MovedOldWeb = $true
      }
      Move-Item -LiteralPath $NewWebDist -Destination $TargetWebDist -Force
      if ($MovedOldWeb -and (Test-Path -LiteralPath $OldWebDist)) {
        Remove-Item -LiteralPath $OldWebDist -Recurse -Force -ErrorAction SilentlyContinue
      }
    } catch {
      if ($MovedOldWeb -and (Test-Path -LiteralPath $OldWebDist) -and -not (Test-Path -LiteralPath $TargetWebDist)) {
        Move-Item -LiteralPath $OldWebDist -Destination $TargetWebDist -Force -ErrorAction SilentlyContinue
      }
      if (Test-Path -LiteralPath $NewWebDist) {
        Remove-Item -LiteralPath $NewWebDist -Recurse -Force -ErrorAction SilentlyContinue
      }
      throw
    }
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
