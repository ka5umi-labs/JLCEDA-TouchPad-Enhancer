param([string]$Compiler = 'gcc', [string]$DesktopClient)
$ErrorActionPreference = 'Stop'
Push-Location (Join-Path $PSScriptRoot '..')
try {
    New-Item -ItemType Directory -Force -Path .test-build | Out-Null
    $flags = '-std=c11', '-Os', '-Wall', '-Wextra', '-Werror'
    & $Compiler @flags test/native-gesture.c native/gesture.c -o .test-build/native-gesture.exe -lhid -luser32
    if ($LASTEXITCODE) { throw 'Replay build failed' }
    & ./.test-build/native-gesture.exe
    if ($LASTEXITCODE) { throw 'Replay failed' }
    & $Compiler @flags -DBRIDGE_PORT=47832 test/native-bridge.c native/gesture.c native/raw.c native/bridge.c native/peer.c -o .test-build/native-bridge.exe -lhid -lws2_32 -liphlpapi -ladvapi32 -lbcrypt -luser32
    if ($LASTEXITCODE) { throw 'Bridge test build failed' }
    node --experimental-eventsource test/native-bridge.mjs .test-build/native-bridge.exe $DesktopClient
    if ($LASTEXITCODE) { throw 'Bridge test failed' }
    & $Compiler @flags -municode test/native-launch.c -o .test-build/native-launch.exe -lshell32 -ladvapi32 -luser32
    if ($LASTEXITCODE) { throw 'Launch test build failed' }
    & ./.test-build/native-launch.exe
    if ($LASTEXITCODE) { throw 'Launch test failed' }
}
finally {
    Pop-Location
}
