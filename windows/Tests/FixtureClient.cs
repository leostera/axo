using System.IO.Pipes;
using System.Text;
using System.Text.Json;
using Axo;

/// Test-only transport policy; the shipped desktop client always retains CurrentUserOnly.
sealed class FixtureClient
{
    readonly string pipeName;
    readonly bool headless;
    long nextId;
    public DaemonClient Desktop { get; }

    public FixtureClient(string pipeName, bool headless)
    {
        // Never permit the SSH fixture transport to address an installed/profile pipe.
        if (!IsScratchPipe(pipeName)) throw new ArgumentException("A fresh Axo-Test GUID pipe is required");
        this.pipeName = pipeName;
        this.headless = headless;
        Desktop = new DaemonClient(pipeName);
    }

    public static bool IsScratchPipe(string name) => name.StartsWith("Axo-Test-", StringComparison.Ordinal)
        && Guid.TryParseExact(name["Axo-Test-".Length..], "D", out _);

    public async Task<JsonElement> CallAsync(string method, object? parameters = null)
    {
        if (!headless) return await Desktop.CallAsync(method, parameters);
        // Same scoped policy as ForkChecks: SSH's token owner may be Administrators,
        // while the scratch daemon deliberately owns its pipe by the user's SID.
        // No production guard, pipe ACL, process token or host permission is changed.
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(75));
        await using var pipe = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut, PipeOptions.Asynchronous);
        await pipe.ConnectAsync(3000, deadline.Token);
        var id = Interlocked.Increment(ref nextId);
        var bytes = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new { jsonrpc = "2.0", id, method, @params = parameters ?? new { } }) + "\n");
        await pipe.WriteAsync(bytes, deadline.Token);
        await pipe.FlushAsync(deadline.Token);
        using var reader = new StreamReader(pipe, new UTF8Encoding(false), false, 4096, leaveOpen: true);
        var line = await reader.ReadLineAsync(deadline.Token) ?? throw new IOException("Fixture pipe closed");
        using var response = JsonDocument.Parse(line);
        var root = response.RootElement;
        if (!root.TryGetProperty("id", out var responseId) || responseId.GetInt64() != id)
            throw new IOException("Unexpected fixture response ID");
        if (root.TryGetProperty("error", out var error))
            throw new IOException(error.GetProperty("message").GetString() ?? "Fixture RPC failed");
        return root.GetProperty("result").Clone();
    }

    public static void CheckScope(Action<bool, string> assert)
    {
        assert(IsScratchPipe("Axo-Test-" + Guid.NewGuid()), "headless transport admits a GUID-named scratch pipe");
        foreach (var name in new[] { "Axo-production-example", "Axo-S-1-5-21-123", @"\\.\pipe\Axo-Test-" + Guid.NewGuid(), "Axo-Test-not-a-guid", "Axo-Test-" })
        {
            bool refused = false;
            try { _ = new FixtureClient(name, headless: true); }
            catch (ArgumentException) { refused = true; }
            assert(refused, "headless transport refuses non-fixture pipe: " + name);
        }
    }
}
