"""Pinned, host-native Spock for model checking and Vitest trace replay."""

_ARCHIVES = {
    ("mac os x", "aarch64"): ("aarch64-apple-darwin.tar.gz", "12c13aac7c4b18f425ce9a47bf92a8a1def9c8650ec7e8726ff0f99a064a6b4a"),
    ("mac os x", "x86_64"): ("x86_64-apple-darwin.tar.gz", "7e7fcb9389d6be071cc030da89c5d76e806f4d8900893c99fc1724eafff3070c"),
    ("linux", "aarch64"): ("aarch64-unknown-linux-musl.tar.gz", "382fa79e240a6dbb99a0d6f525ba18fca232b80d0c6cc45562a3863aa36dd9d4"),
    ("linux", "x86_64"): ("x86_64-unknown-linux-musl.tar.gz", "aca0698b14b9d3db33cedf60f9babd191cc1ec5ba91b149e6b2bdf4467de8cdf"),
    ("windows", "x86_64"): ("x86_64-pc-windows-msvc.zip", "0d0963687269e748a05c7da1183f5081db65a91eb0f4d9055657bd39ba7bd532"),
}

def _spock_repository(ctx):
    os = ctx.os.name
    arch = {"amd64": "x86_64", "arm64": "aarch64"}.get(ctx.os.arch, ctx.os.arch)
    asset, sha = _ARCHIVES[(os, arch)]
    ctx.download_and_extract(
        url = "https://github.com/leostera/spock/releases/download/v0.17.0/spock-" + asset,
        sha256 = sha,
    )
    binary = "spock.exe" if os == "windows" else "spock"
    ctx.file("BUILD.bazel", 'filegroup(name = "binary", srcs = ["%s"], visibility = ["//visibility:public"])' % binary)

spock_repository = repository_rule(implementation = _spock_repository)
