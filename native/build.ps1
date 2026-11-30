param(
    [string]$Compiler = 'gcc',
    [string]$OutputDirectory = (Join-Path $PSScriptRoot '../build/dist')
)
$ErrorActionPreference = 'Stop'
$outDir = (New-Item -ItemType Directory -Force -Path $OutputDirectory).FullName
$gcc = (Get-Command $Compiler -CommandType Application).Source
$extension = Get-Content -LiteralPath (Join-Path $PSScriptRoot '../extension.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$version = [version]$extension.version
$versionFlags = @("-DVERSION_MAJOR=$($version.Major)", "-DVERSION_MINOR=$($version.Minor)",
                  "-DVERSION_PATCH=$($version.Build)", "-DVERSION_DISPLAY=$version")
$sources = 'main.c', 'launch.c', 'bridge.c', 'peer.c', 'raw.c', 'gesture.c' | ForEach-Object { Join-Path $PSScriptRoot $_ }
$workDir = (New-Item -ItemType Directory -Path (Join-Path $outDir ([guid]::NewGuid().ToString('N')))).FullName
$resource = Join-Path $workDir 'helper.o'
$staged = Join-Path $workDir 'JLCEDA-Touchpad.exe'
$release = Join-Path $outDir 'JLCEDA-Touchpad.exe'
$originalPath = $env:PATH
try {
    $env:PATH = (Split-Path -Parent $gcc) + [IO.Path]::PathSeparator + $originalPath
    $windres = & $gcc -print-prog-name=windres
    if ($LASTEXITCODE) { throw 'Cannot locate the resource compiler' }
    # windres invokes a preprocessor through the shell. Use PATH and a relative
    # input name so a compiler or checkout under a path with spaces works.
    Push-Location $PSScriptRoot
    try {
        & $windres --preprocessor (Split-Path -Leaf $gcc) --preprocessor-arg=-E --preprocessor-arg=-xc --preprocessor-arg=-DRC_INVOKED @versionFlags -i helper.rc -O coff -o $resource
        if ($LASTEXITCODE) { throw "Resource build failed ($LASTEXITCODE)" }
    }
    finally { Pop-Location }

    & $gcc -std=c11 -Os -Wall -Wextra -Werror -DUNICODE -D_UNICODE -municode -mwindows -s '-Wl,--no-insert-timestamp' @sources $resource -o $staged -lhid -lws2_32 -liphlpapi -lbcrypt -lshell32 -ladvapi32 -luser32
    if ($LASTEXITCODE) { throw "Native build failed ($LASTEXITCODE)" }
    Move-Item -LiteralPath $staged -Destination $release -Force
    Get-FileHash -Algorithm SHA256 -LiteralPath $release
}
finally {
    $env:PATH = $originalPath
    foreach ($temporary in $resource, $staged) {
        if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary }
    }
    [IO.Directory]::Delete($workDir)
}
