# axo-pty

Pseudo-terminals for axod: launching programs on a PTY, the permanent output pump that fans a PTY's output out to any number of subscribers, and attach protocols v2/v3.

| Module | Owns |
| --- | --- |
| `process` | `PtyProcess`: opening a PTY (retrying the kernel's `EREDRIVEOPEN` race), launching a session leader on it, resizing, input, `stop_all` |
| `output` | `TerminalOutput`: the one pump per shell that feeds every byte to its headless terminal (`axo-vt`), publishes it, and fans it out |
| `attach` | Attach protocols v2/v3, both ends: replay length, the PTY master over `SCM_RIGHTS`, then replay and live bytes; v3 adds the server-captured grid before replay |
| `lifeline` | `Lifeline`: the pipe whose end, when axod ends, ends every process it started; `guarded` runs a program that cannot watch one under a shell that does |
| `command` | Configured command lines (`shell.command`, `agent.command`) and finding their executables |

## Rules

- Only the pump reads a PTY master; attached clients get the descriptor for input, resizing and termios queries only.
- The pump never blocks on a client. A subscriber more than its backlog behind is disconnected and reattaches from a replay.
- Subscribing is atomic with recording: replay plus live chunks equals the whole stream, with no gap and no duplicate.
- Every descriptor axod creates is close-on-exec; a child inherits only its PTY and what `SpawnOptions::inherit` lists.

## Build and test

```sh
cargo build -p axo-pty
cargo test -p axo-pty
```
