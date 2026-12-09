using System;
using System.Diagnostics;
using System.IO;
using System.Windows.Forms;

// Older shortcuts can continue to launch the current build beside them.
internal static class FrogvoiceLauncher {
    [STAThread]
    private static void Main() {
        string folder = AppDomain.CurrentDomain.BaseDirectory;
        string app = Path.Combine(folder, "Frogvoice.exe");
        try {
            Process.Start(new ProcessStartInfo(app) { WorkingDirectory = folder });
        } catch (Exception error) {
            MessageBox.Show("Could not open Frogvoice.exe. " + error.Message, "Frogvoice");
        }
    }
}
