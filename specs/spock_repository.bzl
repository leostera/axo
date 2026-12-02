"""Pinned, host-native Spock for model checking and Vitest trace replay."""

_ARCHIVES = {
    ("mac os x", "aarch64"): ("aarch64-apple-darwin.tar.gz", "47793a04e3b99d5bc6752a5732423f611555381d980fcf399bf522f33b41f818"),
    ("mac os x", "x86_64"): ("x86_64-apple-darwin.tar.gz", "64e621af1536a4fa73fb7ce8a3495e43885323f971d69d91c3264f23d01cdaf9"),
    ("linux", "aarch64"): ("aarch64-unknown-linux-musl.tar.gz", "bd3c516d0f0439d9275a1740fbc066373f6a198c4c1f3bb6a23ea8073d610510"),
    ("linux", "x86_64"): ("x86_64-unknown-linux-musl.tar.gz", "f0579d7606c204dac2189c2ce9a43c73e4af8135d05107649180a56a5c937a89"),
    ("windows", "x86_64"): ("x86_64-pc-windows-msvc.zip", "df75cca9984137045cccb4c9a4b7168914e0bf1669614d435921fbe7a1812062"),
}

def _spock_repository(ctx):
    os = ctx.os.name
    arch = {"amd64": "x86_64", "arm64": "aarch64"}.get(ctx.os.arch, ctx.os.arch)
    asset, sha = _ARCHIVES[(os, arch)]
    ctx.download_and_extract(
        url = "https://github.com/leostera/spock/releases/download/v0.7.0/spock-" + asset,
        sha256 = sha,
    )
    binary = "spock.exe" if os == "windows" else "spock"
    ctx.file("BUILD.bazel", 'filegroup(name = "binary", srcs = ["%s"], visibility = ["//visibility:public"])' % binary)

spock_repository = repository_rule(implementation = _spock_repository)
