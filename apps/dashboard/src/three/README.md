# The cabinet and the seal

`cabinet.sculta` is the model of the filing cabinet drawn in the left gutter beside the connected view: a tall carcass with five
mouths stacked in a column, and five drawers, each a manila front, a tray, a brass bar handle, a card holder and a row of
up to six flags (one for each thing the page drawer holds). `cabinetScene.ts` draws it
with three.js from the same numbers; it loads no model file.

The numbers are the scalars at the top of the source (`count`, `drawer_w`, `pull` and the rest). They are repeated in
`../lib/cabinet.ts`, and `tests/jsdom/cabinetSource.test.ts` reads this file's own lines and fails if the two differ or if
the source declares a scalar the code does not know.

`seal.sculta` is the wax seal a donation earns: a domed dollop with an engraved ring in its face, and a ribbon whose top edge
curves to follow the rim and tucks under it, so the two read as one object rather than a disc beside a flag. It stands on the
allowance drawer's label while a boost is live. Its numbers are in `../lib/seal.ts`, bound the same way by
`tests/jsdom/sealSource.test.ts`, which also evaluates this file's own profile line and compares it coefficient for
coefficient. It is modelled face-up in its own XY plane and the scene turns the wax's axis to the room, so this file does
**not** follow the cabinet's `(x, z, -y)` mapping.

Two details are deliberate: the ribbon and the wax intersect (a ribbon pressed under a seal, which `--critique` reports as
`PART_INTERSECTION`), and the stamped ring is in the model but too fine to draw at the size the seal appears, so
`cabinetScene.ts` leaves it out rather than faking a second shape.

## Changing the shape

1. Edit the scalar (or the drawing) in `cabinet.sculta`.
2. Look at it, from the repository root:

   ```sh
   npx -y sculta-3d eval --strict --scene --critique \
     --render /tmp/cabinet.png --view front \
     < apps/dashboard/src/three/cabinet.sculta
   ```

   Every part must report `WT=ok NM=0`. Open the render and look at it, then delete it. (`npx` takes the file on standard
   input here: given a bare path it looks for the file next to the package, not next to you.)

3. Put the same number in `../lib/cabinet.ts`, and run `bun run test` from `apps/dashboard`.
4. Look at it drawn: `bun run dev`, sign in or stub the API, open the connected view in a browser with WebGL. The scene
   cannot be drawn by a test, so this step is the check on `cabinetScene.ts`.

## What the lint says, and why it stays

`--critique` reports `FLOATING_SHELL`, `THIN_WALL` and `EXTREME_ASPECT` for `fronts`, `handles`, `holders` and `trays`.
Each of those parts is five separate drawers measured as one union, so five shells and a long thin bounding box are what it
is, not a defect in a drawer. Strict mode is the gate; the lint is read and understood, not silenced.

## Coordinates

Sculta is Z-up with the front at negative Y. The scene is Y-up with the front toward the camera. A Sculta point `(x, y, z)`
is the scene's `(x, z, -y)`. `pull` is how far a drawer slides out toward the viewer.
