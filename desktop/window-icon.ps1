param(
  [Parameter(Mandatory = $true)][string]$Png
)

$ErrorActionPreference = "Stop"
$mutex = New-Object System.Threading.Mutex($false, "Local\SpeakingFrogWindowIcon")
$owned = $false
try { $owned = $mutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $owned = $true }
if (-not $owned) { exit 0 }

Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class FrogvoiceWindowIcon {
  const int WM_SETICON = 0x0080;
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder text, int count);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr hWnd, IntPtr hdc);
  [DllImport("gdi32.dll")] public static extern IntPtr CreateDIBSection(IntPtr hdc, ref BITMAPINFO bmi, uint usage, out IntPtr bits, IntPtr section, uint offset);
  [DllImport("gdi32.dll")] public static extern IntPtr CreateBitmap(int width, int height, uint planes, uint bits, IntPtr data);
  [DllImport("gdi32.dll")] public static extern bool DeleteObject(IntPtr handle);
  [DllImport("user32.dll")] public static extern IntPtr CreateIconIndirect(ref ICONINFO icon);
  [StructLayout(LayoutKind.Sequential)]
  public struct ICONINFO {
    public int fIcon;
    public int xHotspot;
    public int yHotspot;
    public IntPtr hbmMask;
    public IntPtr hbmColor;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct BITMAPINFOHEADER {
    public int biSize;
    public int biWidth;
    public int biHeight;
    public short biPlanes;
    public short biBitCount;
    public int biCompression;
    public int biSizeImage;
    public int biXPelsPerMeter;
    public int biYPelsPerMeter;
    public int biClrUsed;
    public int biClrImportant;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct BITMAPINFO { public BITMAPINFOHEADER bmiHeader; }
  static System.Collections.Generic.List<IntPtr> found;
  public static IntPtr[] Windows(string title) {
    found = new System.Collections.Generic.List<IntPtr>();
    EnumWindows((hWnd, lParam) => {
      if (!IsWindowVisible(hWnd)) return true;
      var text = new System.Text.StringBuilder(512);
      GetWindowText(hWnd, text, text.Capacity);
      if (text.ToString() == title || text.ToString().StartsWith(title + " ")) found.Add(hWnd);
      return true;
    }, IntPtr.Zero);
    return found.ToArray();
  }
  public static IntPtr MakeIcon(byte[] pixels, int width, int height) {
    int count = width * height * 4;
    for (int i = 0; i < count; i += 4) {
      byte alpha = pixels[i + 3];
      pixels[i] = (byte)(pixels[i] * alpha / 255);
      pixels[i + 1] = (byte)(pixels[i + 1] * alpha / 255);
      pixels[i + 2] = (byte)(pixels[i + 2] * alpha / 255);
    }
    BITMAPINFO info = new BITMAPINFO();
    info.bmiHeader.biSize = 40;
    info.bmiHeader.biWidth = width;
    info.bmiHeader.biHeight = -height;
    info.bmiHeader.biPlanes = 1;
    info.bmiHeader.biBitCount = 32;
    IntPtr hdc = GetDC(IntPtr.Zero);
    IntPtr bits;
    IntPtr color = CreateDIBSection(hdc, ref info, 0, out bits, IntPtr.Zero, 0);
    ReleaseDC(IntPtr.Zero, hdc);
    Marshal.Copy(pixels, 0, bits, count);
    IntPtr mask = CreateBitmap(width, height, 1, 1, IntPtr.Zero);
    ICONINFO icon = new ICONINFO();
    icon.fIcon = 1;
    icon.hbmColor = color;
    icon.hbmMask = mask;
    IntPtr handle = CreateIconIndirect(ref icon);
    DeleteObject(color);
    DeleteObject(mask);
    return handle;
  }
  public static void Apply(IntPtr window, IntPtr smallIcon, IntPtr bigIcon) {
    SendMessage(window, WM_SETICON, IntPtr.Zero, smallIcon);
    SendMessage(window, WM_SETICON, (IntPtr)1, bigIcon);
  }
}
"@

function New-ScaledIcon([System.Drawing.Image]$source, [int]$size) {
  $bitmap = New-Object System.Drawing.Bitmap $size, $size, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $graphics.Clear([System.Drawing.Color]::Transparent)
  $graphics.DrawImage($source, 0, 0, $size, $size)
  $graphics.Dispose()
  $rect = New-Object System.Drawing.Rectangle 0, 0, $size, $size
  $data = $bitmap.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $count = $size * $size * 4
  $pixels = New-Object byte[] $count
  for ($y = 0; $y -lt $size; $y++) {
    [System.Runtime.InteropServices.Marshal]::Copy([IntPtr]::Add($data.Scan0, $y * $data.Stride), $pixels, ($y * $size * 4), ($size * 4))
  }
  $bitmap.UnlockBits($data)
  $handle = [FrogvoiceWindowIcon]::MakeIcon($pixels, $size, $size)
  $bitmap.Dispose()
  return $handle
}

$source = [System.Drawing.Image]::FromFile($Png)
$small = New-ScaledIcon $source 32
$big = New-ScaledIcon $source 256
$source.Dispose()
if ($small -eq [IntPtr]::Zero -or $big -eq [IntPtr]::Zero) { throw "Could not build the taskbar icon." }

try {
  $reported = $false
  while ($true) {
    $windows = @([FrogvoiceWindowIcon]::Windows("Speaking Frog"))
    if (-not $reported) {
      Write-Output ("windows " + $windows.Length)
      $reported = $true
    }
    foreach ($window in $windows) {
      if ($window -ne [IntPtr]::Zero) { [FrogvoiceWindowIcon]::Apply($window, $small, $big) }
    }
    Start-Sleep -Seconds 2
  }
} finally {
  $mutex.ReleaseMutex() | Out-Null
}
