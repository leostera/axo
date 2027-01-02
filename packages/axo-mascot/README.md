# @axo/mascot

The animated Axo axolotl. `src/` writes `assets/mascot/axo.riv` directly, with no Rive editor:
the drawing is traced from `assets/axo-logo-original.jpeg` in code, and `src/riv.ts` encodes Rive's
runtime format (type and property keys from rive-runtime's generated `*_base.hpp` headers).

```bash
npm run build     # regenerate assets/mascot/axo.riv
npm run preview   # http://127.0.0.1:4177, every artboard in the Rive web runtime
npm test          # types, committed file up to date, encoding, and a headless Chrome run
```

## Contract with the apps (`MascotContract` in `src/mascot.ts`)

| Artboard | Use |
| --- | --- |
| `Icon` | Rounded-square axolotl artwork (retained contract artboard; the Mac app no longer replaces its Dock icon with it). |
| `Face` | The axolotl alone, in colour, for the web mascot and exported Watch frames. 1064 x 604. |
| `Mark` | Black outlines only, drawn as a template image in the Mac menu bar and as the Watch complication geometry. 1064 x 604. |
| `Loader` | A square with room to hop and spin, for web loading states. 1080 x 1080. |

The crops (`MascotBounds`) hold every pose the animations reach, so nothing is clipped mid-jump
or mid-shake: `test/bounds.test.ts` renders a widened build, plays every behaviour and fails if
anything is drawn outside them. The arms are the exception and reach down out of the picture.

Each artboard runs the `Mascot` state machine, in layers (a later layer wins a property both key):

| Layer | Behaviour | Inputs |
| --- | --- | --- |
| Look, Look Y | Looks around on its own; follows a point while `tracking`. | `tracking`, `lookX`, `lookY` (-100 to 100) |
| Eyes | Random waits of 2, 4 or 7 s, then a blink or (1 in 5) a double blink. | `blink` |
| Hands (`Face` only) | Hands come up over the eyes. | `covering` |
| Loading | Gills flutter and Axo bobs; on `Loader` it also hops and spins. | `loading` |
| Squeeze | Eyes squeezed >_< and held, no shake. | `squeezed` |
| Reactions | `poke`: "oh!", then a ^_^ giggle. `annoyed`: a shake, eyes squeezed >_<. `happy`: a bounce and ^_^. `scream`: eyes wide, mouth open. | `poke`, `annoyed`, `happy`, `scream` |

These are state machine inputs, which the web runtime and the Apple runtime's `RiveViewModel` take;
Rive's newer Apple API expects data binding instead, which the generator does not write yet.

## Native Watch complication

The complication uses `AxoMascotMark`, a native SwiftUI Shape generated from
`mascotMarkGeometry()` in `src/mascot.ts`. These are the same head/gill/eye/mouth paths as the
Rive Mark, not a separately drawn logo or an alpha-tinted bitmap. Regenerate from the repo root:

```sh
node packages/axo-mascot/src/export-mascot-vector.ts "$PWD/apple/AxoMascot/Sources/AxoMascotVector/AxoMascotGeometry.swift"
node packages/axo-mascot/src/export-mascot-vector.ts --check
swift test --package-path apple --filter AxoMascotVectorTests
```

The tests render the native shape in red at complication size and reject an opaque rectangular
canvas, check feature geometry, and ensure the generated paths stay in sync. This avoids confusing
bitmap/template-placeholder rendering with watch-face accent colors.

On the Mac, `AxoMascot` (apple/AxoMac) plays only the `Mark` artboard offscreen through
`AxoMascotRive` and publishes the menu bar frames as template images. The web app uses `Face` and
`Loader` through the Rive web runtime. Earlier objects in an artboard draw on top.
