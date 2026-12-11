# Opens the running AI Tutor in a headset browser (PICO, Quest and other
# Android-based headsets) over USB, so the child can enter the VR / MR
# companion room from the voice page.
#
# The service listens only on 127.0.0.1. `adb reverse` maps the headset's own
# localhost to this computer over the USB cable, which also gives the headset
# browser the secure context WebXR needs. Nothing is opened on the network.
#
# Needs: AI Tutor already started (Start AI Tutor.cmd); Android platform-tools
# (adb); developer mode and USB debugging on the headset, with this computer
# allowed. The sign-in link changes at every start, so run this again after
# restarting AI Tutor. The link is handed to the headset over USB and is not
# printed.
param(
    [string]$Root = (Split-Path -Parent $PSScriptRoot),
    [string]$Adb = '',
    [string]$Serial = ''
)
$ErrorActionPreference = 'Stop'

$taskDescriptorPath = Join-Path $Root 'runtime\server.json'
if (-not (Test-Path -LiteralPath $taskDescriptorPath)) { throw 'AI Tutor is not running. Start it with Start AI Tutor.cmd first.' }
try { $taskDescriptor = Get-Content -LiteralPath $taskDescriptorPath -Raw -Encoding UTF8 | ConvertFrom-Json } catch { throw 'The local service descriptor is invalid. Restart AI Tutor and try again.' }
$taskPort = 0
if (-not [int]::TryParse([string]$taskDescriptor.port, [ref]$taskPort) -or $taskPort -le 0 -or $taskPort -gt 65535) { throw 'The local service descriptor has no valid port. Restart AI Tutor and try again.' }
$taskToken = [string]$taskDescriptor.token
if ($taskToken -notmatch '^[A-Za-z0-9_-]{1,256}$') { throw 'The local service descriptor has no valid sign-in token. Restart AI Tutor and try again.' }

# A stale descriptor would open a dead page in the headset; ask the service first, bypassing any proxy.
try {
    $taskRequest = [System.Net.HttpWebRequest]::Create("http://127.0.0.1:$taskPort/api/state")
    $taskRequest.Proxy = $null
    $taskRequest.Timeout = 5000
    $taskRequest.Headers.Add('Cookie', "ai_tutor_local=$taskToken")
    $taskResponse = $taskRequest.GetResponse()
    $taskStatus = [int]$taskResponse.StatusCode
    $taskResponse.Close()
    if ($taskStatus -ne 200) { throw 'not ready' }
} catch { throw 'AI Tutor is not answering on this computer. Start it with Start AI Tutor.cmd, wait for the page to open, then try again.' }

if (-not $Adb) {
    $taskCommand = Get-Command adb -ErrorAction SilentlyContinue
    if ($taskCommand) { $Adb = $taskCommand.Source }
    elseif ($env:ANDROID_HOME -and (Test-Path -LiteralPath (Join-Path $env:ANDROID_HOME 'platform-tools\adb.exe'))) { $Adb = Join-Path $env:ANDROID_HOME 'platform-tools\adb.exe' }
    else { throw 'adb was not found. Install Android SDK Platform-Tools, then add it to PATH or pass -Adb with the full path to adb.exe.' }
}

$taskDevices = @(& $Adb devices | ForEach-Object { if ($_ -match '^(\S+)\s+(\S+)$') { [PSCustomObject]@{ Serial = $Matches[1]; State = $Matches[2] } } })
if ($Serial) { $taskDevices = @($taskDevices | Where-Object { $_.Serial -eq $Serial }) }
if ($taskDevices.Count -eq 0) { throw 'No headset found. Connect it by USB, turn on developer mode and USB debugging, then allow this computer in the headset.' }
if (@($taskDevices | Where-Object { $_.State -eq 'unauthorized' }).Count -gt 0) { throw 'The headset has not allowed this computer yet. Put the headset on, accept the USB debugging prompt, then try again.' }
$taskReady = @($taskDevices | Where-Object { $_.State -eq 'device' })
if ($taskReady.Count -gt 1) { throw ('More than one device is connected. Pass -Serial with one of: ' + (($taskReady | ForEach-Object { $_.Serial }) -join ', ')) }
if ($taskReady.Count -eq 0) { throw 'The headset is connected but not ready for adb. Reconnect the cable and try again.' }
$taskTarget = @('-s', $taskReady[0].Serial)

& $Adb @taskTarget reverse "tcp:$taskPort" "tcp:$taskPort" | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'adb could not map the headset localhost to this computer.' }
# One quoted argument for the headset shell; the token holds only letters, digits, - and _.
& $Adb @taskTarget shell "am start -a android.intent.action.VIEW -d 'http://localhost:$taskPort/?token=$taskToken#/voice'" | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'adb could not open the headset browser. Open http://localhost:' + $taskPort + '/ in the headset browser instead (sign in by running this script again).' }

Write-Host "AI Tutor is open on the headset at http://localhost:$taskPort/ (voice page)."
Write-Host 'In the headset, tap the navy VR button on the voice page, or the cube button for passthrough MR. Hold the trigger to talk.'
Write-Host "To remove the USB mapping later: adb reverse --remove tcp:$taskPort"
