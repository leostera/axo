# Axo Linux GTK runtime — redistribution notices

The immutable runtime includes the following license texts and notices. Their
complete bytes are part of the bundle's per-file manifest; retain this directory
when moving or installing the runtime.

- `cua/LICENSE.md` and `cua/THIRD_PARTY_NOTICES.md`: the embedded Cua runtime and
  its upstream third-party notices, from Axo's tracked `third_party/cua/` inputs.
- `ghostty/LICENSE`: Ghostty's upstream license from the exact source revision in
  `ghostty_pin.bzl`. `ghostty/vendor/` retains bundled font notices, and
  `ghostty/zig-pkg/` retains the license/notice files supplied by the pinned Zig
  dependency packages used by that native build (including build dependencies).
- `llama.cpp/LICENSE`: the upstream license from the exact inference runtime pin
  recorded in `inference-capabilities.json` and the manifest.
- `cuda/LICENSE`, in CUDA bundles only: the existing toolkit's supplied license
  and redistribution notices. A CUDA label does not itself grant redistribution
  rights, prove a driver is installed, or prove successful model offload.
- `project/`, when present: root project license/notice files copied verbatim
  from the source checkout. The manifest lists those files explicitly; an empty
  list means no root project license file was supplied, not a new license grant.

This bundle does not contain downloaded model weights or their licenses, a Pi
executable, GTK/system distribution libraries, or the NVIDIA driver. Those remain
separate components; do not infer license or installation consent for them from
this archive.
