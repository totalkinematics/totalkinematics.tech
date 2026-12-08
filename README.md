# totalkinematics.tech

The Total Kinematics site. Astro, static output, with three.js for the robot.

The models on the page are real CAD, drawn as hidden lines. The tk1 walks on its trained policy, recorded in MuJoCo through the real control loop and safety supervisor. hand1, glove1 and dog1 move through their own repositories' kinematics and simulators. Every number on the page comes from the repository that owns it, at the commit in `public/<model>/model.json`.

## Run

Astro 7 needs Node 22.23.4 or newer (`.node-version` says 24).

```sh
npm install
npm run dev       # http://localhost:4321
npm run build     # dist/
```

## Assets from the design repositories

Each model is a folder under `public/` in one format, written by `scripts/tkmodel.py`: `model.json` and `model.bin.gz` (geometry), `motion.json` and `motion.bin.gz` (one loop of motion). Geometry is stored on a 16-bit grid over each mesh's own box, as steps from one number to the next, which gzip packs to less than half the size of floats; the top of `tkmodel.py` says how. An exporter runs under its design repository's own interpreter, from that repository's root, and writes into this one. `scripts/preview_model.py` draws a model folder to a PNG.

| Output | Command |
|---|---|
| `public/tk1/` | `cd <robot> && <robot>/.venv/bin/python <site>/scripts/export_robot.py --out <site>/public/tk1` |
| `public/hand1/` | `cd <hand1> && uv run python <site>/scripts/export_hand1.py --out <site>/public/hand1` |
| `public/glove1/` | `cd <glove1> && uv run python <site>/scripts/export_glove1.py --out <site>/public/glove1` |
| `public/dog1/` | `cd <dog1> && uv run python <site>/scripts/export_dog1.py --out <site>/public/dog1` |
| `public/scene/` (one recorded run: console rows, link motion, depth points) | `cd <robot> && uv run --frozen python <site>/scripts/export_scene.py --out <site>/public/scene` |
| `src/data/kinebench.json` | `cd <robot> && uv run python -m kinebench run --agent oracle --seeds 1 --out <a>`, the same with `--agent null --out <b>`, then `node scripts/kinebench.mjs <a>/*-oracle/episodes.jsonl <b>/*-null/episodes.jsonl --repo <robot>` |

For the robot, use a clean checkout, such as `git archive HEAD`, with `cad/vendor` and `cad/.cache` copied in and the commit in a `SNAPSHOT_SHA` file. Its exporter checks that the CAD link frames match MuJoCo's bodies to within 1 mm and that the walking loop closes. Each actuator model is exported once and placed by matrix.

## Check

```sh
npm run build && npx astro preview &
CHROMIUM=<chrome-headless-shell> npm run shots   # screenshots of every section in shots/
REDUCED=1 CHROMIUM=<chrome-headless-shell> npm run shots   # the same with motion reduced: nothing moves, so two runs compare pixel for pixel
CHROMIUM=<chrome-headless-shell> node scripts/og.mjs <url>   # the link preview image, public/og.png
```

The headers, the Content-Security-Policy among them, are in `public/_headers`. The policy allows the page's inline script by its hash, which the build writes in where `_headers` says `{inline-scripts}` (`scripts/csp.mjs`). Only Cloudflare applies them, and `wrangler dev` does the same locally, so check the page under the policy there:

```sh
npm test                                              # the build's own logic
uv run --no-project --with numpy --with pytest pytest scripts -q   # the model format's
npm run build && npx wrangler dev &                   # dist/ with its headers, on :8787
CHROMIUM=<chrome-headless-shell> node scripts/checks.mjs http://localhost:8787/   # headers and policy, a lost WebGL context, a failed download, drag, pixel ratio, frames with motion reduced
CHROMIUM=<chrome-headless-shell> npm run shots -- http://localhost:8787/
```
