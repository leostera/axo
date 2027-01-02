# Legacy old-ID phone update artifacts

The old phone identity (`dev.leostera.axo.phone`, with `.watchkitapp` and `.complications`) predates the canonical `dev.leostera.axo` graph. The native build and install path in `tools/apple/README.md` builds and installs the canonical companion graph; old-ID artifacts are legacy and were produced only by the removed Bazel targets.

`apple/ExistingPhoneUpdate/archive_test.sh` remains as a read-only verifier for an existing old-ID archive: it checks the old identity graph, universal iPhone/iPad device family, signatures, profiles, versions and phone Keychain group against `config.json`. `tools/apple/distribution_preflight.py --existing-installation` performs the equivalent preflight inspection. Neither command builds, installs, launches or restarts any app.

Do not uninstall the old app, reset its container, replace its credential namespace, or install the canonical identity as if it were an in-place update. The canonical identity migration and preservation gates are described in [apple/DISTRIBUTION.md](../DISTRIBUTION.md) and [RFD0067](../../docs/rfds/RFD0067-preserving-apple-identity-migration.md). Never upload a development IPA to a public CDN: embedded profiles contain device metadata.

```sh
python3 -m unittest tools/apple/preservation_probe_info_test.py tools/apple/distribution_preflight_test.py
```
