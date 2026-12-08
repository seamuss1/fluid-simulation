# Web viewer

A dependency-free, single-page WebGL2 application. Nothing is built; files are served as-is.

## Run

From the repository root:

```powershell
.\scripts\serve-web.ps1
```

Open `http://127.0.0.1:4173/viewer-web/`. The server sends `Cache-Control: no-cache` because ES module imports carry no version query; with a plain static server an edited module can be served stale.

## URL parameters

- `scene=tunnel|convection|shear|ripple|paint|sparks|pour`
- `quality=auto|low|medium|high|ultra|extreme`
- `requireGpu=<renderer name>`: strict mode; refuse to run on any other GPU
- `validate=1`: run the accuracy checks on load

`wave.html` and `liquid.html` redirect to the matching scene so old links keep working.

## Files

- `index.html`, `lab.css`: the shell
- `src/main.js`: scene mounting, the 60 Hz simulation clock, input, panels
- `src/gl.js`: WebGL2 helpers (programs, render targets, block reduction)
- `src/quality.js`: quality tiers and the automatic governor
- `src/flow-solver.js`: Navier–Stokes solver (staggered grid, multigrid pressure, advection–reflection)
- `src/lattice-boltzmann.js`: D2Q9 lattice-Boltzmann solver
- `src/advect.js`: MacCormack scalar advection and colour maps
- `src/scenes/`: scene definitions built on the solvers
- `src/validate.js`: analytic accuracy checks
- `gpu-runtime.js`: GPU qualification and timing telemetry (`window.__fluidGpuTelemetry`)
- `wave-core.js`, `pbd-liquid.js`: CPU solvers (Ripple Tank reference, Pour & Spill)

## Controls

- Drag on the canvas to interact; each scene's hint says what dragging does. Mouse, pen, and multi-touch are tracked per pointer.
- Space pauses, Enter triggers the scene's main action, R resets, M moves to the next scene, H hides the side panels.
- `window.FluidLab` exposes `selectScene`, `setQuality`, `validate`, and `state` for automation.

## Adding a scene

A scene is an object with `id`, `title`, `method`, `about`, a `controls` list, and `create(env)`. The instance implements `step(dt)`, `render(time)`, pointer handlers, `setParam`, `reset`, `resize(env)` (return `false` to be rebuilt), `readouts()`, and `dispose()`. Size grids from `env.tier` so the scene scales with the quality tiers.
