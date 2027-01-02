---
name: axo-phone-deploy
description: Build and install the Axo iPhone/iPad app on Leo's owned devices. Use after any change to apple/AxoMobile (or anything it builds from) once it is validated and committed.
---

# Axo phone deploy

**Redeploy the mobile app after every validated `apple/AxoMobile` change.** Tests passing in the
simulator are not delivery; Leo tries changes on his phone and provisioned iPad. When the change
also touches the Mac app, axod or anything else shipped, publish that too, following
[packaging](../axo-macos-packaging/SKILL.md)'s "Always publish and deploy safe changes" and
`apple/AxoMobile/AGENTS.md`.

Build the signed companion IPA and source-bound evidence with `tools/apple/build_mobile_app.py`
from clean published main, then check and install with `tools/apple/install_mobile.py`:

```sh
python3 tools/apple/build_mobile_app.py --source "$SOURCE" --run-dir "$PRIVATE_MOBILE_BUILD"
python3 tools/apple/install_mobile.py --source "$SOURCE" --artifact "$COMPANION_IPA" \
  --run-dir "$PRIVATE_MOBILE_RUN" --mode check
python3 tools/apple/install_mobile.py --source "$SOURCE" --artifact "$COMPANION_IPA" \
  --build-evidence "$PRIVATE_MOBILE_BUILD/build-evidence.json" --run-dir "$PRIVATE_MOBILE_RUN" \
  --mode install --approval-file "$ROLLOUT_RECEIPT" --devices iPhone iPad \
  --watch-approval-file "$WATCH_SCOPE_RECEIPT"
```

See [tools/apple/README.md](../../../tools/apple/README.md) for receipt and Watch scoping rules.
Keep run state, profiles and device metadata outside Git; never use a Bazel or
`config.local.json` flow.

- The build number is `builds.phone` in `config.json`. Bump it in a commit when a build should be
  told apart from the last one Leo has.
- Report whether installation succeeded, or if a device is locked, unreachable or unprovisioned.
- Check reachability first if the install fails: `xcrun devicectl list devices` (it should be
  `available (paired)`).
- Report the build number in your reply, so Leo knows which build he is holding.
- Deploy what is committed and validated; if the tree has others' uncommitted mobile changes, they
  ship too. Mention it.
