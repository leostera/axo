using System.Windows;
namespace Axo;

public partial class App : Application
{
    protected override void OnStartup(StartupEventArgs e)
    {
        var background = e.Args.Any(argument => argument.Equals("--background", StringComparison.OrdinalIgnoreCase));
        var openSettings = e.Args.Any(argument => argument.Equals("--settings", StringComparison.OrdinalIgnoreCase));
        try { LaunchProfile.ApplyArguments(e.Args.Where(argument => !argument.Equals("--background", StringComparison.OrdinalIgnoreCase) && !argument.Equals("--settings", StringComparison.OrdinalIgnoreCase)).ToArray()); }
        catch (Exception error)
        {
            MessageBox.Show(error.Message, "Axo could not open this profile", MessageBoxButton.OK, MessageBoxImage.Error);
            Shutdown(2);
            return;
        }
        base.OnStartup(e);
        var window = new MainWindow(background, openSettings);
        MainWindow = window;
        window.Show();
        if (background) window.BeginBackground();
    }
}
