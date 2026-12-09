param([switch]$Preview, [string]$IconPath = (Join-Path $PSScriptRoot "../app/icons/icon-128.png"))

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class FrogvoiceSplashWin {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  public static bool Ready() {
    bool found = false;
    EnumWindows((hWnd, lParam) => {
      if (!IsWindowVisible(hWnd)) return true;
      var text = new StringBuilder(512);
      GetWindowText(hWnd, text, text.Capacity);
      var title = text.ToString();
      if (title == "Speaking Frog" || title.StartsWith("Speaking Frog ")) { found = true; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
"@
[FrogvoiceSplashWin]::SetProcessDPIAware() | Out-Null

$dataDir = Join-Path $env:LOCALAPPDATA "Frogvoice"
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
$pidFile = Join-Path $dataDir "splash.pid"
Set-Content -Path $pidFile -Value $PID -Encoding ascii

$form = New-Object System.Windows.Forms.Form
$form.Text = "Opening Speaking Frog"
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
$form.ClientSize = New-Object System.Drawing.Size 400, 230
$form.BackColor = [System.Drawing.Color]::FromArgb(255, 20, 22, 26)
$form.ForeColor = [System.Drawing.Color]::White
$form.TopMost = $true
$form.ShowInTaskbar = $true

$radius = 18
$bounds = $form.ClientSize
$shape = New-Object System.Drawing.Drawing2D.GraphicsPath
$diameter = $radius * 2
$shape.AddArc(0, 0, $diameter, $diameter, 180, 90)
$shape.AddArc($bounds.Width - $diameter - 1, 0, $diameter, $diameter, 270, 90)
$shape.AddArc($bounds.Width - $diameter - 1, $bounds.Height - $diameter - 1, $diameter, $diameter, 0, 90)
$shape.AddArc(0, $bounds.Height - $diameter - 1, $diameter, $diameter, 90, 90)
$shape.CloseFigure()
$form.Region = New-Object System.Drawing.Region $shape

$script:slide = 0
$script:ticks = 0
$script:readySince = $null
$script:started = Get-Date
$titleFont = New-Object System.Drawing.Font "Segoe UI", 16, ([System.Drawing.FontStyle]::Bold)
$subFont = New-Object System.Drawing.Font "Segoe UI", 10
$white = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::White)
$muted = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 179, 184, 194))
$track = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 53, 56, 65))
$accent = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 16, 163, 127))

$frog = [System.Drawing.Image]::FromStream([IO.MemoryStream]::new([IO.File]::ReadAllBytes($IconPath)))
$form.Add_Paint({
  param($sender, $event)
  $g = $event.Graphics
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.Clear($form.BackColor)
  $size = 72
  $originX = [single](($form.ClientSize.Width - $size) / 2)
  $originY = [single]28
  $g.DrawImage($frog, $originX, $originY, [single]$size, [single]$size)
  $title = "Speaking Frog"
  $titleSize = $g.MeasureString($title, $titleFont)
  $g.DrawString($title, $titleFont, $white, [single](($form.ClientSize.Width - $titleSize.Width) / 2), 118)
  $sub = "Starting"
  $subSize = $g.MeasureString($sub, $subFont)
  $g.DrawString($sub, $subFont, $muted, [single](($form.ClientSize.Width - $subSize.Width) / 2), 150)
  $barW = 160
  $barX = [single](($form.ClientSize.Width - $barW) / 2)
  $g.FillRectangle($track, $barX, 196, $barW, 3)
  $g.FillRectangle($accent, ($barX + $script:slide), 196, 42, 3)
})

$form.Add_FormClosed({
  Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
})

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 30
$timer.Add_Tick({
  $script:slide = ($script:slide + 3) % 118
  $form.Invalidate()
  $script:ticks++
  if ($Preview) { return }
  if ($script:ticks % 10 -ne 0) { return }
  if ([FrogvoiceSplashWin]::Ready()) {
    if (-not $script:readySince) { $script:readySince = Get-Date }
    elseif (((Get-Date) - $script:readySince).TotalMilliseconds -ge 700) {
      $timer.Stop()
      $form.Close()
    }
  } else {
    $script:readySince = $null
  }
  if (((Get-Date) - $script:started).TotalSeconds -ge 120) {
    $timer.Stop()
    $form.Close()
  }
})
$timer.Start()
[System.Windows.Forms.Application]::Run($form)
$timer.Dispose()
$form.Dispose()
$frog.Dispose()
