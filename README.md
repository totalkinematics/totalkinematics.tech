# totalkinematics.tech

The Total Kinematics site. Astro, static output, with three.js for the robot.

The robot on the page is the TK1's real CAD, drawn as hidden lines, walking on the trained policy. The motion was recorded in MuJoCo through the real control loop and safety supervisor. Every number on the page comes from the robot repository at the commit in `public/tk1/tk1.json`.

## Run

Astro 7 needs Node 22.23.4 or newer (`.node-version` says 24).

```sh
npm install
npm run dev       # http://localhost:4321
npm run build     # dist/
```

## Assets from the robot repository

Each generator reads a checkout of the robot repository and writes into this one. Use a clean checkout, such as `git archive HEAD`, with `cad/vendor` and `cad/.cache` copied in.

| Output | Command |
|---|---|
| `public/tk1/` (CAD geometry, walking loop) | `cd <robot> && <robot>/.venv/bin/python <site>/scripts/export_robot.py --out <site>/public/tk1` |
| `public/drawings/`, `src/data/parts.json` | `npm run drawings -- <robot>` |
| `src/data/kinebench.json` | `python -m tkbench run --agent oracle --seeds 1` and `--agent null`, then `node scripts/kinebench.mjs <oracle.jsonl> <null.jsonl>` |

The exporter checks that the CAD link frames match MuJoCo's bodies to within 1 mm and that the walking loop closes. Each actuator model is exported once and placed by matrix.

## Check

```sh
npm run build && npx astro preview &
CHROMIUM=<chrome-headless-shell> npm run shots   # screenshots of every section in shots/
```
