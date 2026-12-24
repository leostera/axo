#!/usr/bin/env python3
"""Exercise a built Linux axod without a real account, Pi credentials, or user state."""
import argparse
import array
import json
import os
from pathlib import Path
import select
import shlex
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import time

REJECTION_MARKER = (1 << 64) - 1
REJECTION_NOT_ALLOWED = 5
MAX_TERMINAL_REPLAY_BYTES = 8 * 1024 * 1024


class RpcError(RuntimeError):
    def __init__(self, method, error):
        self.code = error["code"]
        super().__init__(f"{method}: {error}")


class AttachRejectedError(RuntimeError):
    def __init__(self, code):
        self.code = code
        super().__init__(f"terminal attach rejected with code {code}")


def recv_exact(connection, length):
    chunks = bytearray()
    while len(chunks) < length:
        chunk = connection.recv(length - len(chunks))
        if not chunk:
            raise EOFError(f"attach stream closed after {len(chunks)} of {length} bytes")
        chunks.extend(chunk)
    return bytes(chunks)


class PaneAttachment:
    def __init__(self, control, pty_fd, replay, rows, cols):
        self.control = control
        self.pty_fd = pty_fd
        self.replay = replay
        self.rows = rows
        self.cols = cols

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        self.close()

    def close(self):
        try:
            if self.pty_fd is not None:
                fd, self.pty_fd = self.pty_fd, None
                os.close(fd)
        finally:
            if self.control is not None:
                control, self.control = self.control, None
                control.close()

    def read_until(self, needle, daemon, timeout=10):
        received = bytearray(self.replay)
        if needle in received:
            return bytes(received)
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if daemon.poll() is not None:
                raise RuntimeError(f"daemon exited with {daemon.returncode}: attach stream")
            remaining = min(0.05, max(0.0, deadline - time.monotonic()))
            if not select.select([self.control], [], [], remaining)[0]:
                continue
            chunk = self.control.recv(4096)
            if not chunk:
                raise EOFError("attach stream ended before expected output")
            received.extend(chunk)
            if needle in received:
                return bytes(received)
        raise TimeoutError("attach stream output")


def attach_pane(socket_path, shell_id):
    connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    pty_fd = None
    try:
        connection.settimeout(5)
        connection.connect(str(socket_path))
        connection.sendall(f"3:{shell_id}\n".encode())
        (replay_bytes,) = struct.unpack("!Q", recv_exact(connection, 8))
        if replay_bytes == REJECTION_MARKER:
            (code,) = recv_exact(connection, 1)
            raise AttachRejectedError(code)
        if replay_bytes > MAX_TERMINAL_REPLAY_BYTES:
            raise RuntimeError(f"oversized terminal replay: {replay_bytes}")
        rows, cols = struct.unpack("!HH", recv_exact(connection, 4))
        if rows == 0 or cols == 0:
            raise RuntimeError(f"invalid snapshot grid: {rows}x{cols}")
        flags = getattr(socket, "MSG_CMSG_CLOEXEC", 0)
        cmsg_space = socket.CMSG_SPACE(array.array("i").itemsize * 64)
        payload, ancdata, msg_flags, _ = connection.recvmsg(1, cmsg_space, flags)
        fds = array.array("i")
        unexpected_cmsg = False
        for cmsg_level, cmsg_type, cmsg_data in ancdata:
            if cmsg_level == socket.SOL_SOCKET and cmsg_type == socket.SCM_RIGHTS:
                usable = len(cmsg_data) - (len(cmsg_data) % fds.itemsize)
                if usable != len(cmsg_data) or usable == 0:
                    unexpected_cmsg = True
                fds.frombytes(cmsg_data[:usable])
            else:
                unexpected_cmsg = True
        if (
            unexpected_cmsg
            or (msg_flags & getattr(socket, "MSG_CTRUNC", 0)) != 0
            or payload != b"1"
            or len(fds) != 1
        ):
            for fd in fds:
                try:
                    os.close(fd)
                except OSError:
                    pass
            raise RuntimeError(
                f"invalid PTY descriptor message: payload={payload!r} fds={len(fds)} flags={msg_flags}"
            )
        pty_fd = fds[0]
        os.set_inheritable(pty_fd, False)
        replay = recv_exact(connection, replay_bytes)
        return PaneAttachment(connection, pty_fd, replay, rows, cols)
    except Exception:
        if pty_fd is not None:
            try:
                os.close(pty_fd)
            except OSError:
                pass
        connection.close()
        raise


def find_terminal(ipc, session_id, shell_id):
    sessions = rpc(ipc, "axo.session.list", {})["sessions"]
    session = next(row for row in sessions if row["id"] == session_id)
    return next(pane for pane in session["shells"] if pane["id"] == shell_id)


def assert_dormant(terminal, context):
    if terminal["processId"] != 0 or terminal["ptyDevice"] != "":
        raise RuntimeError(
            f"companion terminal was not dormant {context}: "
            f"processId={terminal['processId']} ptyDevice={terminal['ptyDevice']!r}"
        )


def assert_write_refused(ipc, ids, context):
    try:
        rpc(ipc, "axo.terminal.write", dict(ids, text="outside caller must not type\r"))
    except RpcError as error:
        if error.code != -32099:
            raise
    else:
        raise RuntimeError(f"outside caller was allowed to type into a Session ({context})")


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
            assert_dormant(terminal, "after session creation")

            # Outside callers may not type into a Session, and refused writes must not wake it.
            assert_write_refused(ipc, ids, "before authorize")
            assert_dormant(find_terminal(ipc, session["id"], terminal["id"]), "after refused write")

            # Unauthorized attach and screen reads must also leave the companion terminal dormant.
            try:
                with attach_pane(terminal["attachSocketPath"], terminal["id"]):
                    pass
            except AttachRejectedError as error:
                if error.code != REJECTION_NOT_ALLOWED:
                    raise
            else:
                raise RuntimeError("unauthorized caller was allowed to attach to a Session")
            if rpc(ipc, "axo.terminal.screen", ids)["text"] != "":
                raise RuntimeError("dormant terminal screen was unexpectedly non-empty")
            assert_dormant(
                find_terminal(ipc, session["id"], terminal["id"]),
                "after refused attach and screen read",
            )

            # Authorize attachment for this process; attach grants PTY access, not RPC write authority.
            authorized = rpc(ipc, "axo.terminal.authorize", {"sessionId": session["id"]})
            if not authorized.get("accepted"):
                raise RuntimeError(f"axo.terminal.authorize did not accept: {authorized}")
            assert_write_refused(ipc, ids, "after authorize")

            # Attaching wakes the dormant terminal pane and spawns the owned pane fixture.
            with attach_pane(terminal["attachSocketPath"], terminal["id"]) as attachment:
                if not os.isatty(attachment.pty_fd):
                    raise RuntimeError("attached descriptor is not a PTY")
                awake = find_terminal(ipc, session["id"], terminal["id"])
                if awake["processId"] <= 0 or not awake["ptyDevice"].startswith("/dev/"):
                    raise RuntimeError(
                        f"companion terminal did not wake on attach: "
                        f"processId={awake['processId']} ptyDevice={awake['ptyDevice']!r}"
                    )
                pending = control.with_suffix(".pending")
                pending.write_text(json.dumps({"socket": str(ipc), "ids": ids}))
                pending.replace(control)
                attachment.read_until(b"AXO_LINUX_OK", daemon)
                wait_for("owned pane's PTY input/output", lambda: "AXO_LINUX_OK" in rpc(ipc, "axo.terminal.screen", ids)["text"], daemon)
            rpc(ipc, "axo.session.close", {"sessionId": session["id"]})
            daemon.send_signal(signal.SIGTERM)
            if daemon.wait(timeout=10) != 0:
                raise RuntimeError("unclean daemon shutdown")
            print(json.dumps({"status": "passed", "version": health["version"],
                              "checks": [
                                  "health RPC",
                                  "session creation",
                                  "dormant terminal pane",
                                  "outside input refused",
                                  "unauthorized attach refused",
                                  "attach wakes dormant pane",
                                  "owned pane PTY input/output",
                                  "session close",
                                  "SIGTERM shutdown",
                              ]}))
        finally:
            if daemon.poll() is None:
                daemon.kill()
                daemon.wait()


if __name__ == "__main__":
    main()
