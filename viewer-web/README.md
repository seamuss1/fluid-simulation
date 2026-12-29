# Web viewer

A dependency-free, single-page WebGL2 application. Nothing is built; files are served as-is.

## Run

From the repository root:

```powershell
.\scripts\serve-web.ps1
```

Open `http://127.0.0.1:4173/viewer-web/`. The server sends `Cache-Control: no-cache` because ES module imports carry no version query; with a plain static server an edited module can be served stale. Python's own `http.server` also turns connections away when several modules are asked for at once.

## URL parameters

- `scene=tunnel|candle|convection|shear|ripple|gas|paint|sparks|pour`
- `quality=auto|low|medium|high|ultra|extreme`
- `requireGpu=<renderer name>`: strict mode; refuse to run on any other GPU
- `validate=1`: run the accuracy checks on load
- `remote=1`: show a session running on another machine; opened by `remote/fluidctl.mjs`

`wave.html` and `liquid.html` redirect to the matching scene so old links keep working.

## Files

- `index.html`, `lab.css`: the shell
- `src/main.js`: scene mounting, the 60 Hz simulation clock, input, panels
- `src/gl.js`: WebGL2 helpers (programs, render targets, block reduction)
- `src/quality.js`: quality tiers and the automatic governor
- `src/graphics-help.js`: says when the browser gave the lab the slower GPU, and how to get the faster one
- `src/flow-solver.js`: Navier–Stokes solver (staggered grid, multigrid pressure, advection–reflection)
- `src/lattice-boltzmann.js`: plain D2Q9 lattice-Boltzmann solver, used by the accuracy checks (Wind Tunnel has its own in its scene file)
- `src/advect.js`: MacCormack scalar advection and colour maps
- `src/scenes/`: one file per scene
- `src/validate.js`: analytic accuracy checks
- `src/film.js`: "Render, then play": the panel section, the progress view and the player
- `src/film-take.js`: a second copy of a scene on its own canvas and graphics context, and one film from start to finish made with it
- `src/film-encoder.js`, `src/film-store.js`, `src/mp4.js`: pictures to H.264 or AV1 with WebCodecs, the encoded frames in memory or in a private file, and the MP4 header
- `gpu-runtime.js`: GPU qualification and timing telemetry (`window.__fluidGpuTelemetry`)
- `src/remote-client.js`, `src/remote-host.js`, `src/remote-protocol.js`: the two ends of a remote GPU session (see `../remote/README.md`)
- `src/gas-core.js`: molecular dynamics of the gas in Gas Piston on the CPU, for up to about 15,000 molecules of the usual size or 6,000 of the largest (20,000 where no GPU can take over)
- `src/gas-gpu.js`, `src/gas-gpu-view.js`, `src/gas-gpu-programs.js`: the same gas on the GPU, up to about 16 million, and its picture
- `src/gas-solvers.js`: both behind one interface, and how the GPU is kept busy without holding up the page
- `src/gas-gpu-check.js`: the gas in the accuracy checks. 100,000 discs that all start equally fast must reach the collision rate, pressure and spread of speeds that kinetic theory gives, and lose neither energy nor molecules; 50,000 large ones, which crowd the tube, must reach the collision rate and pressure too
- `wave-core.js`, `pbd-liquid.js`: CPU solvers (Ripple Tank reference, Splash Tank). `pbd-liquid.js` keeps its old name; it is now a FLIP solver

## Controls

- Drag on the canvas to interact; each scene's hint says what dragging does. Mouse, pen, and multi-touch are tracked per pointer.
- When the system asks for reduced motion, a scene opens paused with a Start button; the button or any input on the canvas starts it.
- Space pauses, Enter triggers the scene's main action, R resets, M moves to the next scene, H hides the side panels.
- While a film renders, Space pauses and Escape offers to stop. In the player Space plays, the arrow keys jump a second, L loops, F fills the screen, and Escape goes back to the simulation.
- `window.FluidLab` exposes `selectScene`, `setQuality`, `validate`, `state`, and `copy` (a second copy of the scene to advance yourself) for automation.

## Adding a scene

A scene is an object with `id`, `title`, `method`, `about`, a `controls` list, and `create(env)`. The instance implements `step(dt)`, `render(time)`, pointer handlers, `setParam`, `reset`, `resize(env)` (return `false` to be rebuilt), `readouts()`, and `dispose()`. Size grids from `env.tier` so the scene scales with the quality tiers; look up a scene's own numbers with `forTier`, which also covers the film tiers.

Optional:

- `prepare(glx)` on the scene definition compiles shaders that take long, without holding up the page, and returns a promise. A film awaits it before `create`. The shell does not: a live scene calls it itself when it first needs them and shows something else meanwhile (Gas Piston does).
- `step(dt)` may return a promise when `env.offline` is set, and the film waits for it. Live it is not awaited and has to return quickly, however much there is to compute; spread such work over several calls.
- `gpuFrameMs` on the instance replaces the measured GPU time per frame in the status line, for scenes whose frames differ too much for a single one to tell.
- `cpuSolver: true` on the definition keeps the quality governor away and leaves the scene out in strict GPU mode. `solverNote` is then the sentence about it in the quality section.
- `lighter` names what to choose when a film runs out of memory, where that is not a lower quality.

## Films

The panel section "Render, then play" computes a film of the scene with its current settings, from a fresh start, at exactly 1/60 s per frame however long a frame takes. Nothing needs registering: any scene works, on these terms.

- `create(env)` is called a second time with its own `gl`, `glx`, canvas and a copy of `params`, while the live instance holds still.
- `env.offline` is true. Do not shed work, look at the clock, or call `Math.random` then: the same settings must give the same film. `createRandom` in `src/gl.js` is a seeded generator. Declare uniforms one to a line: `film-take.js` rewrites those of full-screen passes, so that the driver cannot round differently from one film to the next.
- `render(time)` gets the film's own time, starting at 0.
- The size of the canvas on the page means nothing then, and may be 0. Draw lines, dots and words as for a picture 720 pixels high.
- Ticks that a scene wants behind it before its first picture go through `runOpening` in `src/gl.js`, as the last thing its constructor does. The page stays responsive while a film works through them. Live it hands them to the GPU in portions, because Windows resets a graphics card that is busy with one piece of work for seconds, and leaves out the rest after 2.5 s on a computer that slow; only the last tick is certain to run.
- The time and file size quoted beforehand are measured over the first half second. A scene that opens calm can say in `busier` how many times larger a video frame gets after that. One whose ticks become much heavier later should begin with the heavy part when `env.offline` is set.
- `env.tier` can be one of two tiers above Extreme (`studio`, `cinema`, marked `filmOnly` in `FILM_TIERS`). Check that a finer grid looks better and does not behave differently; look for caps on passes, sweeps and emission that were fine at the live sizes.
- One tick is one batch of GPU work, submitted in small pieces by `film-take.js`. Keep a tick well below a second on the hardware it is meant for.

Films are encoded at a fixed quantiser where the browser has a hardware encoder (Chrome, Edge), otherwise at a high constant rate (Firefox). One film is kept until the page closes or the next one is finished; beyond 256 MB it moves to private files of the browser, which survive a full disk. Chrome and Edge ask where to save it and report whether that worked. Elsewhere saving is an ordinary download whose outcome the page never learns, so it goes on treating the film as unsaved.

Known differences: in very thick water (Flow Paint, Ultra and Extreme) the live solver stops short of the full diffusion and a film does not, so the film looks smoother. In a hidden tab the system slows down the processor, not the graphics card, so Splash Tank then renders two to three times slower.
