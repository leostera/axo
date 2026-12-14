---
name: axo-phone-deploy
description: Build and install the Axo iPhone app on Leo's phone. Use after any change to apple/AxoPhone (or anything it builds from) once it is validated and committed.
---

# Axo phone deploy

**Redeploy the phone app after every validated AxoPhone change.** Tests passing in the
simulator are not delivery; Leo tries changes on his phone. When the change also touches the
Mac app, axod or anything else shipped, publish that too, following
[packaging](../axo-macos-packaging/SKILL.md)'s "Always publish and deploy safe changes".

Generate `apple/Axo.xcodeproj` with XcodeGen (`apple/project.yml`), build `AxoMobile` for
arm64 device with `xcodebuild`, and install it with `tools/apple/install_mobile.py` (which reads
`config.local.json` for device UDID and `install_bundle_id` consent):

```json
{ "phone": { "device": "00008130-00041CE83EFA001C", "install": true, "install_bundle_id": "dev.leostera.axo" } }
```

```bash
xcodegen generate --spec apple/project.yml --project apple
xcodebuild -project apple/Axo.xcodeproj -scheme AxoMobile -configuration Release -destination 'generic/platform=iOS' build
python3 tools/apple/install_mobile.py --help
```

- The build number is `builds.phone` in `config.json`. Bump it in a commit when a build should be
  told apart from the last one Leo has.
- Report whether installation succeeded, or if the device is locked or unreachable.
- Check the phone is reachable first if the install fails: `xcrun devicectl list devices`
  (it should be `available (paired)`).
- Report the build number in your reply, so Leo knows which build he is holding.
- Deploy what is committed and validated; if the tree has others' uncommitted phone changes, they
  ship too. Mention it.
