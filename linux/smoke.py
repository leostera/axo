#!/usr/bin/env python3
"""Exercise a built Linux axod without a real account, Pi credentials, or user state."""
import argparse
import json
import os
from pathlib import Path
import select
import shlex
import signal
import socket
import subprocess
import sys
import tempfile
import time


class RpcError(RuntimeError):
    def __init__(self, method, error):
        self.code = error["code"]
        super().__init__(f"{method}: {error}")


def rpc(path, method, params):
    with socket.socket(socket.AF_UNIX) as connection:
        connection.settimeout(5)
        connection.connect(str(path))
        request = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}
        connection.sendall(json.dumps(request).encode() + b"\n")
        response = json.loads(connection.makefile("rb").readline())
        if "error" in response:
            raise RpcError(method, response["error"])
        return response["result"]


def wait_for(description, check, daemon, timeout=10):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if daemon.poll() is not None:
            raise RuntimeError(f"daemon exited with {daemon.returncode}: {description}")
        value = check()
        if value:
            return value
        time.sleep(0.05)
    raise TimeoutError(description)


def pane_fixture(control):
    # This process is axod's terminal child, so the normal ancestry rule permits
    # input into its own Session. The outside smoke driver gets no such authority.
    deadline = time.monotonic() + 40
    while not control.exists():
        if time.monotonic() >= deadline:
            raise TimeoutError("owned pane's input request")
        time.sleep(0.05)
    request = json.loads(control.read_text())
    rpc(request["socket"], "axo.terminal.write", dict(request["ids"], text="AXO_INPUT_OK\r"))
    if not select.select([sys.stdin], [], [], 10)[0]:
        raise TimeoutError("owned pane's PTY input")
    if sys.stdin.readline().strip() != "AXO_INPUT_OK":
        raise RuntimeError("owned pane received unexpected input")
    sys.stdout.write("AXO_LINUX_OK\n")
    sys.stdout.flush()
    # Keep the owned pane alive until Session close, without a shell or model turn.
    for _ in sys.stdin:
        pass


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("axod", type=Path, nargs="?")
    parser.add_argument("--pane-fixture", type=Path, help=argparse.SUPPRESS)
    parser.add_argument("--bundled-resources", action="store_true",
                        help="require the runtime's bundled Pi extension instead of a fixture")
    arguments = parser.parse_args()
    if arguments.pane_fixture is not None:
        pane_fixture(arguments.pane_fixture)
        return
    if arguments.axod is None:
        parser.error("axod is required")
    executable = arguments.axod.resolve(strict=True)
    repository = Path(__file__).resolve().parents[1]
    fixture = repository / "crates/axod/testdata/pi-fixture.sh"
    with tempfile.TemporaryDirectory(prefix="axo-linux-", dir="/tmp") as temporary:
        root = Path(temporary)
        home = root / "home"
        home.mkdir()
        ipc = root / "axod.sock"
        environment = {key: os.environ[key] for key in ("PATH", "LANG", "LC_ALL", "LD_LIBRARY_PATH", "TZ")
                       if key in os.environ}
        environment.update(HOME=str(home), AXO_PI_EXECUTABLE=str(fixture))
        for key in ("XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR"):
            directory = root / key.lower()
            directory.mkdir(mode=0o700)
            environment[key] = str(directory)
        if not arguments.bundled_resources:
            environment["AXO_PI_EXTENSION_PATH"] = str(repository / "crates/axo-server/testdata/pi-extension.js")
        daemon = subprocess.Popen([
            str(executable), "--server-dir", str(root / "server"),
            "--socket", str(ipc), "--host-credentials", "files",
            "--relay-url", "http://127.0.0.1:9",
        ], env=environment, stdin=subprocess.DEVNULL)
        try:
            wait_for("IPC socket", ipc.exists, daemon)
            def ready():
                health = rpc(ipc, "axo.daemon.health", {})
                return health if health["ready"] else None

            health = wait_for("daemon ready", ready, daemon)
            control = root / "input.json"
            pane_command = shlex.join([sys.executable, str(Path(__file__).resolve()), "--pane-fixture", str(control)])
            # spawn_shell appends -l; keep that as sh's command name, not a Python option.
            command = shlex.join(["/bin/sh", "-c", "exec " + pane_command])
            rpc(ipc, "axo.config.set", {"key": "shell.command", "value": command})
            session = rpc(ipc, "axo.session.create", {"folder": str(home)})
            terminal = next(pane for pane in session["shells"] if pane["role"] == "terminal")
            ids = {"sessionId": session["id"], "shellId": terminal["id"]}
            try:
                rpc(ipc, "axo.terminal.write", dict(ids, text="outside caller must not type\r"))
            except RpcError as error:
                if error.code != -32099:
                    raise
            else:
                raise RuntimeError("outside caller was allowed to type into a Session")
            pending = control.with_suffix(".pending")
            pending.write_text(json.dumps({"socket": str(ipc), "ids": ids}))
            pending.replace(control)
            wait_for("owned pane's PTY input/output", lambda: "AXO_LINUX_OK" in rpc(ipc, "axo.terminal.screen", ids)["text"], daemon)
            rpc(ipc, "axo.session.close", {"sessionId": session["id"]})
            daemon.send_signal(signal.SIGTERM)
            if daemon.wait(timeout=10) != 0:
                raise RuntimeError("unclean daemon shutdown")
            print(json.dumps({"status": "passed", "version": health["version"],
                              "checks": ["health RPC", "session creation", "outside input refused", "owned pane PTY input/output", "session close", "SIGTERM shutdown"]}))
        finally:
            if daemon.poll() is None:
                daemon.kill()
                daemon.wait()


if __name__ == "__main__":
    main()
