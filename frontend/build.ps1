param([string]$OutputDirectory)
$ErrorActionPreference = 'Stop'
$taskRoot = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $taskRoot
$taskBindgen = Join-Path $taskRoot 'runtime\tools\wasm-bindgen\wasm-bindgen-0.2.100-x86_64-pc-windows-msvc\wasm-bindgen.exe'
if (-not (Test-Path -LiteralPath $taskBindgen)) {
    throw 'Install the official wasm-bindgen 0.2.100 Windows CLI under runtime/tools/wasm-bindgen, as documented in rust/tutor-ui/README.md.'
}
& cargo build --locked -p tutor-ui --target-dir target/ui --target wasm32-unknown-unknown --release
if ($LASTEXITCODE -ne 0) { throw 'Rust WebAssembly UI compilation failed.' }
$taskDist = if ($OutputDirectory) { [IO.Path]::GetFullPath($OutputDirectory) } else { Join-Path $PSScriptRoot 'dist' }
$taskAssets = Join-Path $taskDist 'assets'
New-Item -ItemType Directory -Force -Path $taskAssets | Out-Null
& $taskBindgen --target web --no-typescript --out-dir $taskAssets --out-name tutor_ui (Join-Path $taskRoot 'target\ui\wasm32-unknown-unknown\release\tutor-ui.wasm')
if ($LASTEXITCODE -ne 0) { throw 'WebAssembly binding generation failed.' }
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'index.html') -Destination (Join-Path $taskDist 'index.html') -Force
foreach ($taskAsset in @('style.css','parent-center.css','theme.css','stage.css','pages.css','bootstrap.js','robot-companion.js','whale-companion.js','whale-engine.js','whale-rig.js','companion-pose.js','scene-camera.js','companion-roaming.js','xr-room.js','xr-scene.js','xr-whale.js','xr-panel.js','xr-environment.js','xr-web.js','web-stream.js','web-panel.js','headset-audio.js','headset-mic-worklet.js','app-icon.svg','manifest.webmanifest')) {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $taskAsset) -Destination (Join-Path $taskAssets $taskAsset) -Force
}
$taskCompanion = Get-Content (Join-Path $taskRoot 'models\companion\whale-maid.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$taskCharacter = Join-Path $taskAssets 'whale-maid'
New-Item -ItemType Directory -Force $taskCharacter | Out-Null
foreach($taskPart in $taskCompanion.files){
    $taskPartPath = Join-Path (Join-Path $taskRoot $taskCompanion.directory) $taskPart.name
    if(-not(Test-Path -LiteralPath $taskPartPath -PathType Leaf)){throw 'Companion character files are missing. Run the installer to download the pinned assets.'}
    if((Get-FileHash -Algorithm SHA256 -LiteralPath $taskPartPath).Hash.ToLower() -ne $taskPart.sha256){throw 'Companion character file SHA-256 differs from the manifest.'}
    Copy-Item -LiteralPath $taskPartPath -Destination (Join-Path $taskCharacter $taskPart.name) -Force
}
$taskThreeAssets = Join-Path $taskAssets 'vendor\three'
New-Item -ItemType Directory -Force -Path $taskThreeAssets | Out-Null
foreach ($taskAsset in Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'vendor\three') -File) {
    Copy-Item -LiteralPath $taskAsset.FullName -Destination (Join-Path $taskThreeAssets $taskAsset.Name) -Force
}
