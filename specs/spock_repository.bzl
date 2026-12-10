"""Pinned, host-native Spock for model checking and Vitest trace replay."""

_ARCHIVES = {
    ("mac os x", "aarch64"): ("aarch64-apple-darwin.tar.gz", "aa395a05f3705ef44e6d96ba9e5aaae5cea5bad3efdd35bdf7e80154da8d550b"),
    ("mac os x", "x86_64"): ("x86_64-apple-darwin.tar.gz", "524fedff4af71187f1f1e9a1053ded6d377ff273ab6097d43b93dd4ffa38711e"),
    ("linux", "aarch64"): ("aarch64-unknown-linux-musl.tar.gz", "791ef31c8dd984b74be2c5f28775a74efa12cd5855598dbda406f6182b21043e"),
    ("linux", "x86_64"): ("x86_64-unknown-linux-musl.tar.gz", "bd9acf9dc4cdd00aa675687ffb5f450f6f6fbbdbda48fe7b89d03f07fc2eed6e"),
    ("windows", "x86_64"): ("x86_64-pc-windows-msvc.zip", "d103f337bbf6a5a462b8501f31c4d01a3f2abdfe5f60104a020c76915649f686"),
}

def _spock_repository(ctx):
    os = ctx.os.name
    arch = {"amd64": "x86_64", "arm64": "aarch64"}.get(ctx.os.arch, ctx.os.arch)
    asset, sha = _ARCHIVES[(os, arch)]
    ctx.download_and_extract(
        url = "https://github.com/leostera/spock/releases/download/v0.15.0/spock-" + asset,
        sha256 = sha,
    )
    binary = "spock.exe" if os == "windows" else "spock"
    ctx.file("BUILD.bazel", 'filegroup(name = "binary", srcs = ["%s"], visibility = ["//visibility:public"])' % binary)

spock_repository = repository_rule(implementation = _spock_repository)
