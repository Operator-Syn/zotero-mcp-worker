# Sculta sources

3D parts for the landing page, written in [Sculta](https://github.com/wrong-nebula/sculta)'s pipe language. The page does not download a model: it rebuilds each shape in three.js from the same numbers, so a source here is the place to design and look at a part, and a test keeps the two in step.

## finial.sculta

The turned wooden end of each spindle on the contents scroll of the privacy and terms pages.

To change its shape:

1. Edit the points on the `revolve` line in `finial.sculta`.
2. Look at it, from this directory: `sculta eval --strict --render finial.png --view front finial.sculta`. It must print `WT=ok NM=0`. Delete `finial.png` afterwards, or keep it out of the commit.
3. Copy the same points into `FINIAL_PROFILE` in `src/lib/contract.ts`. `bun run test` fails until the two match.
4. The scene (`src/three/contract.ts`) smooths the points with a spline and turns them on a lathe, so the three.js shape is the Sculta one, softened.

The colour on the `mat` line is for the Sculta render only; the page paints its wood from `src/three/contractTextures.ts`.
