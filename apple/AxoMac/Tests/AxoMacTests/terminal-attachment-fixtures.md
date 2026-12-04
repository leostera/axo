# Mac terminal attachment fixtures

The workbench failures in `/tmp/axo-xm-mac-2c6f6efc.log` reached axod and got `NotAllowed`. The bundled and stripped self-tests also failed attachment: their test bundle ID is not the product ID, and the test process started outside the Session it created.

The fixtures exercise **owning-Session access**, not signed-product access. Axod starts an inert Pi pane in each test Session. That pane dispatches a finite probe as a child of its own process. The child attaches directly to the real daemon and never passes a PTY descriptor or socket back. XCTest and the test app's outer driver still own their lifecycle assertions. The bundled probe runs the same extracted executable as its outer driver, including in the stripped fixture.

The standalone XCTest process and a worker in a different Session must both receive `.rejected(.notAllowed)` from the real attach socket. The same pane admits the owning worker, which must type a marker and read it back. The package fixture retains bundle, resource, strip, and ad-hoc signature verification checks. Ad-hoc signing is only for the temporary stripped fixture; testing the trusted app identity would require an already-authorized signed product pair.

Run from the repo root:

```sh
bazel test //apple/AxoMac:TerminalWorkbenchE2ETests //apple/AxoMac:AxoAppSelfTestTests --test_output=all --nocache_test_results
```

This uses isolated daemons and offscreen surface assertions, not the visual suite. The benchmark and the outer runner's copy of the child-only test entry point skip by design.
