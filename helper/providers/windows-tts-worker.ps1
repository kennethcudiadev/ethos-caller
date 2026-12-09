param(
  [Parameter(Mandatory = $true)]
  [string]$ReadyPath
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Speech
[Console]::InputEncoding = New-Object System.Text.UnicodeEncoding $false, $false

$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
$defaultVoice = $synth.Voice.Name
$voices = @()
foreach ($voice in $synth.GetInstalledVoices()) {
  if ($voice.Enabled) {
    $voices += $voice.VoiceInfo.Name
  }
}
$readyJson = @{ ok = $true; voices = @($voices) } | ConvertTo-Json -Compress
[System.IO.File]::WriteAllText($ReadyPath, $readyJson, [Text.UTF8Encoding]::new($false))

function Write-Result($resultPath, $payload) {
  $json = $payload | ConvertTo-Json -Compress
  $temporary = "$resultPath.tmp"
  [System.IO.File]::WriteAllText($temporary, $json, [Text.UTF8Encoding]::new($false))
  [System.IO.File]::Move($temporary, $resultPath)
}

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line -or $line -eq "exit") { break }
  if (-not $line.StartsWith("SPEAK`t")) { continue }
  $parts = $line.Split("`t")
  if ($parts.Length -lt 3) { continue }
  $requestPath = $parts[1]
  $resultPath = $parts[2]
  try {
    $requestJson = [System.IO.File]::ReadAllText($requestPath, [Text.UTF8Encoding]::new($false))
    $request = $requestJson | ConvertFrom-Json
    $selectedVoice = if ($request.voice -and $voices -contains $request.voice) { [string]$request.voice } else { $defaultVoice }
    if ($selectedVoice -and $synth.Voice.Name -ne $selectedVoice) {
      $synth.SelectVoice($selectedVoice)
    }
    $rate = [int]$request.rate
    if ($rate -lt -10) { $rate = -10 }
    if ($rate -gt 10) { $rate = 10 }
    $synth.Rate = $rate
    $volume = [int]$request.volume
    if ($volume -lt 0) { $volume = 0 }
    if ($volume -gt 100) { $volume = 100 }
    $synth.Volume = $volume
    $watch = [Diagnostics.Stopwatch]::StartNew()
    $synth.SetOutputToWaveFile([string]$request.wavPath)
    $synth.Speak([string]$request.text)
    $watch.Stop()
    $synth.SetOutputToNull()
    Write-Result $resultPath @{
      ok = $true
      id = [string]$request.id
      elapsedMs = [int]$watch.ElapsedMilliseconds
      voice = [string]$synth.Voice.Name
    }
  } catch {
    try { $synth.SetOutputToNull() } catch {}
    $message = $_.Exception.Message
    if ($message.Length -gt 300) { $message = $message.Substring(0, 300) }
    Write-Result $resultPath @{
      ok = $false
      error = $message
    }
  }
}

$synth.Dispose()
