param(
  [Parameter(Mandatory = $true)]
  [ValidateSet("protect", "unprotect")]
  [string]$Action,
  [Parameter(Mandatory = $true)]
  [string]$InputPath,
  [Parameter(Mandatory = $true)]
  [string]$OutputPath
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Security
$entropy = [Text.Encoding]::UTF8.GetBytes("ethos-caller-credential-v1")
$encoded = [System.IO.File]::ReadAllText($InputPath, [Text.UTF8Encoding]::new($false)).Trim()
$raw = [Convert]::FromBase64String($encoded)
if ($Action -eq "protect") {
  $transformed = [Security.Cryptography.ProtectedData]::Protect(
    $raw,
    $entropy,
    [Security.Cryptography.DataProtectionScope]::CurrentUser
  )
} else {
  $transformed = [Security.Cryptography.ProtectedData]::Unprotect(
    $raw,
    $entropy,
    [Security.Cryptography.DataProtectionScope]::CurrentUser
  )
}
[System.IO.File]::WriteAllText(
  $OutputPath,
  [Convert]::ToBase64String($transformed),
  [Text.UTF8Encoding]::new($false)
)
