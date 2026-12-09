param(
  [Parameter(Mandatory = $true)][string]$Exe,
  [Parameter(Mandatory = $true)][string]$Ico
)

$ErrorActionPreference = "Stop"
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class FrogvoiceIcon {
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern IntPtr BeginUpdateResource(string file, bool deleteExisting);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool UpdateResource(IntPtr update, IntPtr type, IntPtr name, ushort language, byte[] data, uint size);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool EndUpdateResource(IntPtr update, bool discard);
}
"@

$bytes = [System.IO.File]::ReadAllBytes($Ico)
$count = [BitConverter]::ToUInt16($bytes, 4)
if ($count -lt 1) { throw "The icon file has no images." }
$images = @()
$group = New-Object System.Collections.Generic.List[byte]
$group.AddRange([byte[]][BitConverter]::GetBytes([uint16]0))
$group.AddRange([byte[]][BitConverter]::GetBytes([uint16]1))
$group.AddRange([byte[]][BitConverter]::GetBytes([uint16]$count))
for ($index = 0; $index -lt $count; $index++) {
  $entry = 6 + (16 * $index)
  $header = New-Object byte[] 12
  [Array]::Copy($bytes, $entry, $header, 0, 12)
  $group.AddRange($header)
  $group.AddRange([byte[]][BitConverter]::GetBytes([uint16]($index + 1)))
  $length = [BitConverter]::ToUInt32($bytes, $entry + 8)
  $offset = [BitConverter]::ToUInt32($bytes, $entry + 12)
  $image = New-Object byte[] $length
  [Array]::Copy($bytes, $offset, $image, 0, $length)
  $images += ,$image
}

$update = [FrogvoiceIcon]::BeginUpdateResource($Exe, $false)
if ($update -eq [IntPtr]::Zero) { throw "Could not open the executable for an icon update." }
try {
  for ($index = 0; $index -lt $count; $index++) {
    $image = $images[$index]
    $ok = [FrogvoiceIcon]::UpdateResource($update, [IntPtr]3, [IntPtr]($index + 1), 1033, $image, [uint32]$image.Length)
    if (-not $ok) { throw "Could not write icon image $($index + 1)." }
  }
  $directory = $group.ToArray()
  $ok = [FrogvoiceIcon]::UpdateResource($update, [IntPtr]14, [IntPtr]1, 1033, $directory, [uint32]$directory.Length)
  if (-not $ok) { throw "Could not write the icon directory." }
  if (-not [FrogvoiceIcon]::EndUpdateResource($update, $false)) { throw "Could not save the icon." }
  $update = [IntPtr]::Zero
} finally {
  if ($update -ne [IntPtr]::Zero) { [void][FrogvoiceIcon]::EndUpdateResource($update, $true) }
}
Write-Output "Icon updated"
