using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Drawing;
using System.Runtime.InteropServices;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

[assembly: AssemblyTitle("Tarkov Flea Market reselling")]
[assembly: AssemblyDescription("Запуск локального трекера барахолки")]
[assembly: AssemblyProduct("Tarkov Flea Market reselling")]

internal static class Launcher
{
    private const string Title = "Tarkov Flea Market reselling";
    private const string HealthBody = "{\"app\":\"tarkov-flea-market-reselling\"}";

    [DllImport("shell32.dll")]
    private static extern int SetCurrentProcessExplicitAppUserModelID(string id);
    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();
    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr window, int attribute, ref int value, int size);

    private static void ApplyDarkTitleBar(IntPtr window)
    {
        const int immersiveDarkMode = 20, captionColor = 35;
        int enabled = 1;
        if (DwmSetWindowAttribute(window, immersiveDarkMode, ref enabled, sizeof(int)) < 0)
            DwmSetWindowAttribute(window, 19, ref enabled, sizeof(int)); // Older Windows 10 builds

        // Windows 11 supports a custom caption color. Earlier versions ignore it.
        int background = ColorTranslator.ToWin32(Color.FromArgb(19, 20, 22));
        DwmSetWindowAttribute(window, captionColor, ref background, sizeof(int));
    }

    private static readonly string Libraries = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "runtime", "webview");

    private static void RunWindow(Uri url, EventWaitHandle activate)
    {
        SetProcessDPIAware();
        SetCurrentProcessExplicitAppUserModelID("TarkovFlea.Market.Radar");
        Application.EnableVisualStyles();
        CoreWebView2Environment.SetLoaderDllFolderPath(Libraries);
        try {
            CoreWebView2Environment.GetAvailableBrowserVersionString(null);
        } catch (WebView2RuntimeNotFoundException) {
            if (MessageBox.Show("Для окна нужен Microsoft Edge WebView2 Runtime. Открыть страницу Microsoft? Установите Evergreen Runtime и запустите приложение снова.",
                Title, MessageBoxButtons.YesNo, MessageBoxIcon.Information) == DialogResult.Yes)
                Process.Start(new ProcessStartInfo("https://developer.microsoft.com/microsoft-edge/webview2/#download") { UseShellExecute = true });
            return;
        }
        using (var logo = Icon.ExtractAssociatedIcon(Application.ExecutablePath))
        using (var form = new Form {
            Text = Title, Icon = logo, StartPosition = FormStartPosition.CenterScreen,
            Size = new Size(1440, 960), MinimumSize = new Size(600, 480),
            BackColor = Color.FromArgb(14, 15, 17)
        })
        using (var timer = new System.Windows.Forms.Timer { Interval = 250 })
        {
            form.HandleCreated += delegate { ApplyDarkTitleBar(form.Handle); };
            var profile = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "TarkovFleaMarketReselling", "WebView2");
            var view = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = form.BackColor,
                CreationProperties = new CoreWebView2CreationProperties { UserDataFolder = profile } };
            form.Controls.Add(view);
            timer.Tick += delegate {
                if (!activate.WaitOne(0)) return;
                if (form.WindowState == FormWindowState.Minimized) form.WindowState = FormWindowState.Normal;
                form.Activate();
            };
            timer.Start();
            form.Shown += async delegate {
                try {
                    await view.EnsureCoreWebView2Async(null);
                    if (form.IsDisposed) return;
                    view.CoreWebView2.NavigationStarting += (sender, e) => {
                        e.Cancel = !url.IsBaseOf(new Uri(e.Uri));
                    };
                    view.CoreWebView2.NewWindowRequested += (sender, e) => {
                        e.Handled = true;
                        Uri link;
                        if (e.IsUserInitiated && Uri.TryCreate(e.Uri, UriKind.Absolute, out link) && link.Scheme == "https") {
                            try { Process.Start(new ProcessStartInfo(link.AbsoluteUri) { UseShellExecute = true }); }
                            catch (System.ComponentModel.Win32Exception ex) { MessageBox.Show(form, ex.Message, Title); }
                        }
                    };
                    view.Source = url;
                } catch (Exception ex) {
                    if (form.IsDisposed) return;
                    MessageBox.Show(form, "Не удалось открыть WebView2. " + ex.Message, Title);
                    form.Close();
                }
            };
            Application.Run(form);
        }
    }

    [STAThread]
    private static int Main(string[] args)
    {
        bool noBrowser = args.Contains("--no-browser");
        try
        {
            string root = AppDomain.CurrentDomain.BaseDirectory;
            if (!File.Exists(Path.Combine(root, "server.mjs")))
            {
                throw new InvalidOperationException("Распакуйте ZIP целиком и запустите EXE из распакованной папки.");
            }

            string configuredPort = Environment.GetEnvironmentVariable("PORT") ?? "4785";
            int port;
            if (!int.TryParse(configuredPort, NumberStyles.Integer, CultureInfo.InvariantCulture, out port) ||
                port < 1 || port > 65535)
            {
                throw new InvalidOperationException("Значение PORT должно быть целым числом от 1 до 65535.");
            }

            Uri url = new Uri("http://127.0.0.1:" + port.ToString(CultureInfo.InvariantCulture) + "/");
            if (noBrowser) { EnsureServerReady(root, url, true); return 0; }
            AppDomain.CurrentDomain.AssemblyResolve += (sender, e) => {
                string name = new AssemblyName(e.Name).Name;
                if (name != "Microsoft.Web.WebView2.Core" && name != "Microsoft.Web.WebView2.WinForms") return null;
                return Assembly.LoadFrom(Path.Combine(Libraries, name + ".dll"));
            };
            bool first;
            using (var activate = new EventWaitHandle(false, EventResetMode.AutoReset,
                "Local\\TarkovFleaWindow-" + port, out first))
            {
                if (!first) { activate.Set(); return 0; }
                using (var owned = EnsureServerReady(root, url, false))
                {
                    RunWindow(url, activate);
                }
            }
            return 0;
        }
        catch (Exception error)
        {
            if (noBrowser)
            {
                Console.Error.WriteLine(error.Message);
            }
            else
            {
                MessageBox.Show(error.Message, Title, MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
            return 1;
        }
    }

    private static StreamWriter EnsureServerReady(string root, Uri url, bool standalone)
    {
        using (var mutex = new Mutex(false, "Local\\TarkovFleaMarketReselling-" + url.Port))
        using (var client = new HttpClient(new HttpClientHandler
        {
            UseProxy = false,
            AllowAutoRedirect = false,
        }))
        {
            client.Timeout = TimeSpan.FromMilliseconds(500);
            bool acquired;
            try
            {
                acquired = mutex.WaitOne(TimeSpan.FromSeconds(15));
            }
            catch (AbandonedMutexException)
            {
                acquired = true;
            }

            if (!acquired)
            {
                throw new InvalidOperationException("Трекер уже запускается. Попробуйте через несколько секунд.");
            }

            try
            {
                if (IsReady(client, url)) return null;

                if (PortIsOpen(url.Port))
                {
                    throw new InvalidOperationException("Порт " + url.Port +
                        " уже использует другое приложение. Освободите порт или задайте другой PORT.");
                }

                string node = Path.Combine(root, "runtime", "node.exe");
                using (var server = Process.Start(new ProcessStartInfo {
                    FileName = File.Exists(node) ? node : "node.exe",
                    Arguments = standalone ? "server.mjs" : "server.mjs --desktop",
                    WorkingDirectory = root, UseShellExecute = false, CreateNoWindow = true,
                    RedirectStandardInput = !standalone
                }))
                {
                    var timer = Stopwatch.StartNew();
                    while (!server.HasExited && timer.Elapsed < TimeSpan.FromSeconds(12)) {
                        if (IsReady(client, url)) return standalone ? null : server.StandardInput;
                        Thread.Sleep(150);
                    }
                    if (!standalone) server.StandardInput.Dispose();
                    throw new InvalidOperationException("Сервер не ответил. Проверьте установку Node.js 22 или новее.");
                }
            }
            finally
            {
                mutex.ReleaseMutex();
            }
        }
    }

    private static bool IsReady(HttpClient client, Uri url)
    {
        try
        {
            using (HttpResponseMessage response = client.GetAsync(new Uri(url, "api/health"))
                .GetAwaiter().GetResult())
            {
                return response.StatusCode == HttpStatusCode.OK &&
                    response.Content.ReadAsStringAsync().GetAwaiter().GetResult() == HealthBody;
            }
        }
        catch (HttpRequestException)
        {
            return false;
        }
        catch (TaskCanceledException)
        {
            return false;
        }
    }

    private static bool PortIsOpen(int port)
    {
        using (var socket = new TcpClient())
        {
            try
            {
                return socket.ConnectAsync(IPAddress.Loopback, port).Wait(300) && socket.Connected;
            }
            catch (AggregateException error)
            {
                error.Handle(exception => exception is SocketException);
                return false;
            }
        }
    }
}
