<#
.SYNOPSIS
Stages ONNX Runtime and Microsoft Visual C++ Redistributable DLLs required for Windows builds.
#>
param(
    [switch]$Force
)

$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path -Parent $PSScriptRoot
$TauriDir = Join-Path $RepoRoot "apps\desktop\src-tauri"
$OrtDir = Join-Path $TauriDir "onnxruntime"
$RedistDir = Join-Path $TauriDir "windows-redist"

$OrtVersion = "1.20.1"
$OrtUrl = "https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime/$OrtVersion/microsoft.ml.onnxruntime.$OrtVersion.nupkg"
$OrtFiles = @(
    "onnxruntime.dll",
    "onnxruntime_providers_shared.dll"
)

New-Item -ItemType Directory -Force -Path $OrtDir | Out-Null
New-Item -ItemType Directory -Force -Path $RedistDir | Out-Null

# 1. Stage ONNX Runtime DLLs from Microsoft NuGet
$NeedsOrt = $Force -or (@($OrtFiles | Where-Object {
    $p = Join-Path $OrtDir $_
    -not (Test-Path $p) -or ((Get-Item $p).Length -le 0)
}).Count -gt 0)

if ($NeedsOrt) {
    $TempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("ort-stage-" + [System.Guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Force -Path $TempRoot | Out-Null
    try {
        $ZipPath = Join-Path $TempRoot "ort.zip"
        $ExtractPath = Join-Path $TempRoot "ort"
        Write-Host "Downloading ONNX Runtime $OrtVersion from NuGet..."
        Invoke-WebRequest -Uri $OrtUrl -OutFile $ZipPath -UseBasicParsing
        Expand-Archive -Force -Path $ZipPath -DestinationPath $ExtractPath
        foreach ($dll in $OrtFiles) {
            $src = Join-Path $ExtractPath "runtimes\win-x64\native\$dll"
            if (-not (Test-Path $src)) {
                throw "Missing $dll in downloaded ONNX Runtime archive at $src"
            }
            Copy-Item -Force -Path $src -Destination (Join-Path $OrtDir $dll)
        }
    } finally {
        Remove-Item -Recurse -Force -Path $TempRoot -ErrorAction SilentlyContinue
    }
} else {
    Write-Host "ONNX Runtime DLLs already staged in $OrtDir"
}

# 2. Discover MSVC x64 Redistributable root
function Find-VcRedistX64Root {
    $candidates = New-Object System.Collections.Generic.List[string]

    if ($env:VCToolsRedistDir) {
        $envX64 = Join-Path $env:VCToolsRedistDir "x64"
        if (Test-Path $envX64) { $candidates.Add($envX64) }
        elseif (Test-Path $env:VCToolsRedistDir) { $candidates.Add($env:VCToolsRedistDir) }
    }

    $vswherePaths = @(
        (Join-Path ${env:ProgramFiles(x86)} "Microsoft Visual Studio\Installer\vswhere.exe"),
        (Join-Path $env:ProgramFiles "Microsoft Visual Studio\Installer\vswhere.exe")
    )
    foreach ($vswhere in $vswherePaths) {
        if ($vswhere -and (Test-Path $vswhere)) {
            $vsInstall = & $vswhere -latest -products * -property installationPath 2>$null
            if ($vsInstall) {
                $msvcBase = Join-Path $vsInstall "VC\Redist\MSVC"
                if (Test-Path $msvcBase) {
                    Get-ChildItem -Path $msvcBase -Directory -ErrorAction SilentlyContinue |
                        Sort-Object Name -Descending |
                        ForEach-Object {
                            $x64 = Join-Path $_.FullName "x64"
                            if (Test-Path $x64) { $candidates.Add($x64) }
                        }
                }
            }
        }
    }

    foreach ($vsRoot in @(
        (Join-Path $env:ProgramFiles "Microsoft Visual Studio"),
        (Join-Path ${env:ProgramFiles(x86)} "Microsoft Visual Studio")
    )) {
        if ($vsRoot -and (Test-Path $vsRoot)) {
            Get-ChildItem -Path $vsRoot -Directory -Recurse -Filter "x64" -ErrorAction SilentlyContinue |
                Where-Object { $_.FullName -match '\\VC\\Redist\\MSVC\\[^\\]+\\x64$' -and $_.FullName -notmatch 'onecore|debug' } |
                Sort-Object FullName -Descending |
                ForEach-Object { $candidates.Add($_.FullName) }
        }
    }

    foreach ($root in ($candidates | Select-Object -Unique)) {
        $hasCrt = @(Get-ChildItem -Path $root -Directory -Filter "Microsoft.VC*.CRT" -ErrorAction SilentlyContinue |
            Where-Object { $_.FullName -notmatch 'onecore|debug|spectre' }).Count -gt 0
        $hasOpenMp = @(Get-ChildItem -Path $root -Directory -Filter "Microsoft.VC*.OpenMP" -ErrorAction SilentlyContinue |
            Where-Object { $_.FullName -notmatch 'onecore|debug|spectre' }).Count -gt 0
        if ($hasCrt -and $hasOpenMp) {
            return $root
        }
    }

    throw "Could not locate MSVC x64 Redistributable directory (need Microsoft.VC*.CRT and Microsoft.VC*.OpenMP). Install Visual Studio Build Tools or VC++ Redistributable."
}

$CrtFiles = @("vcruntime140.dll", "vcruntime140_1.dll", "msvcp140.dll", "msvcp140_1.dll")
$OpenMpFiles = @("vcomp140.dll")
$AllRedistFiles = $CrtFiles + $OpenMpFiles

$NeedsRedist = $Force -or (@($AllRedistFiles | Where-Object {
    $p = Join-Path $RedistDir $_
    -not (Test-Path $p) -or ((Get-Item $p).Length -le 0)
}).Count -gt 0)

if ($NeedsRedist) {
    $VcRedistX64 = Find-VcRedistX64Root
    Write-Host "Using MSVC x64 redist root: $VcRedistX64"

    $CrtDir = Get-ChildItem -Path $VcRedistX64 -Directory -Filter "Microsoft.VC*.CRT" |
        Where-Object { $_.FullName -notmatch 'onecore|debug|spectre' } |
        Sort-Object Name -Descending |
        Select-Object -First 1 -ExpandProperty FullName

    $OpenMpDir = Get-ChildItem -Path $VcRedistX64 -Directory -Filter "Microsoft.VC*.OpenMP" |
        Where-Object { $_.FullName -notmatch 'onecore|debug|spectre' } |
        Sort-Object Name -Descending |
        Select-Object -First 1 -ExpandProperty FullName

    foreach ($dll in $CrtFiles) {
        $src = Join-Path $CrtDir $dll
        if (-not (Test-Path $src)) { throw "Missing CRT DLL: $src" }
        Copy-Item -Force -Path $src -Destination (Join-Path $RedistDir $dll)
    }

    foreach ($dll in $OpenMpFiles) {
        $src = Join-Path $OpenMpDir $dll
        if (-not (Test-Path $src)) { throw "Missing OpenMP DLL: $src" }
        Copy-Item -Force -Path $src -Destination (Join-Path $RedistDir $dll)
    }
} else {
    Write-Host "MSVC redistributable DLLs already staged in $RedistDir"
}

# 3. Validate all 7 staged DLLs
Write-Host ""
Write-Host "Staged Windows runtime DLLs:"
$Expected = @(
    @{ Dir = $OrtDir; Name = "onnxruntime.dll" },
    @{ Dir = $OrtDir; Name = "onnxruntime_providers_shared.dll" },
    @{ Dir = $RedistDir; Name = "vcruntime140.dll" },
    @{ Dir = $RedistDir; Name = "vcruntime140_1.dll" },
    @{ Dir = $RedistDir; Name = "msvcp140.dll" },
    @{ Dir = $RedistDir; Name = "msvcp140_1.dll" },
    @{ Dir = $RedistDir; Name = "vcomp140.dll" }
)

foreach ($item in $Expected) {
    $full = Join-Path $item.Dir $item.Name
    if (-not (Test-Path $full)) {
        throw "Validation failed: missing $full"
    }
    $len = (Get-Item $full).Length
    if ($len -le 0) {
        throw "Validation failed: empty file $full"
    }
    Write-Host ("  OK  {0,-34} {1,10:N0} bytes  ({2})" -f $item.Name, $len, $full)
}
