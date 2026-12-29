# Fluid Lab

Real-time fluid dynamics in the browser, computed on the GPU with WebGL2.

The product is the client-side lab in `viewer-web/`. The C++ code remains a deterministic reference and benchmark suite; it is not needed to run the lab.

## Run it

No build step and no server-side simulation. Serve the repository and open the viewer:

```powershell
.\scripts\serve-web.ps1
```

Then visit `http://127.0.0.1:4173/viewer-web/` in a WebGL2-capable browser.

## Simulations

| Scene | Method | What you can do |
| --- | --- | --- |
| Wind Tunnel | Lattice Boltzmann (D2Q9 + Smagorinsky LES) | Carry, shake or spin a body in coloured smoke and draw walls; live drag, lift, and Strouhal number |
| Candle Smoke | Navier–Stokes with a buoyant plume and fine smoke | Carry a candle, bend its smoke with a draught, blow it out, light more; see the same flow as smoke or as wind arrows |
| Convection | Navier–Stokes with Boussinesq buoyancy | Heat and chill a tank between a hot floor and cold ceiling, and pin heaters and coolers in it |
| Storm Bands | Navier–Stokes with forced jets | Stir the clouds of a gas giant and grow storms that last |
| Ripple Tank | 2D wave equation, finite differences | Make ripples in a sunlit pool, move its stones, draw walls; focusing, double-slit and two-source layouts |
| Gas Piston | Molecular dynamics of hard discs (CPU for small gases, GPU up to 16 million) | Push a gas made of single molecules and find how many it takes before sound appears; claps, echoes, standing waves, a loose plate; choose the length of the tube and the size of the molecules |
| Flow Paint | Navier–Stokes, three inks with their own buoyancy | Draw with inks that sink or rise and fold together |
| Sparks | Navier–Stokes carrying inertial particles | Throw sparks, set off fireworks, and watch the air they stir |
| Splash Tank | FLIP particle/grid liquid (CPU solver, GPU rendering) | Throw water, honey or mercury around with floating toys, a water wheel, or a fountain |

Each scene has an in-app panel explaining what you are seeing, how it is computed, and where the method is used in research and industry.

## Laptop to dedicated GPU

One code path scales across hardware through five quality tiers (Low to Extreme). A tier changes grid sizes, solver steps per frame, and pressure-solver cycles; scene parameters are in domain units, so behaviour stays the same and only fidelity changes.

- **Automatic** (default) starts from the detected GPU class (integrated graphics start at Medium, dedicated GPUs at Ultra) and then adjusts from measured GPU time per frame.
- The **Quality** menu fixes a tier; the choice is remembered. `?quality=low|medium|high|ultra|extreme` sets it from the URL.
- A page cannot choose the physical GPU. On a laptop with two, Chrome and Edge on Windows use the slow one, whatever the page asks for. To change that, open `chrome://flags/#force-high-performance-gpu` (`edge://flags/…` in Edge), choose *Enabled* and relaunch; or set the browser to *High performance* in Windows (Settings, System, Display, Graphics) and restart it. The lab names the GPU in use, offers these steps when it is the slow one, and asks before a long film starts on it. In a browser that uses no graphics card at all it says how to turn that on. The strict launcher below is a third way.

## Render, then play

Every scene can also be computed without the clock: choose a length, a picture size up to 4K and a quality in the panel, and the lab computes each frame for as long as it takes, then plays the film smoothly at 60 frames per second. Two qualities above Extreme, Studio and Cinema, exist only for this. You see the film grow, can stop and keep what is there, and can save it as an MP4 video. It needs a browser with WebCodecs, such as a current Chrome, Edge or Firefox.

This is also the way to watch a gas that is too large to run live. Gas Piston moves up to about 750,000 molecules in real time on an RTX 5060 Ti; beyond that it runs in slow motion and says how slow, while a film plays at full speed. Five seconds of 4 million molecules take a little over a minute to compute at 1080p.

## Accuracy

**Check solver accuracy** in the Performance panel (or `?validate=1`) runs each solver on your GPU against a problem with a known answer. Reference results on an RTX 5060 Ti:

| Check | Error |
| --- | --- |
| Wind Tunnel solver, Taylor–Green vortex decay (viscosity) | 0.16 % |
| Wind Tunnel solver, decaying channel flow profile | 0.12 % |
| Wind Tunnel solver, sliding wall (Couette flow) profile | 0.001 % |
| Wind Tunnel solver, drag on the sliding wall | 0.0001 % |
| Wind Tunnel solver, mass drift | 0.0001 % |
| Navier–Stokes, Taylor–Green vortex decay (viscosity) | 0.31 % |
| Navier–Stokes, divergence left after projection | 0.0007 % of mean speed |
| Ripple Tank, GPU against the CPU reference | 0.0002 % of peak height |
| Gas Piston on the GPU, collision rate against kinetic theory (Enskog) | 0.2 % |
| Gas Piston on the GPU, pressure against the equation of state | 0.4 % |
| Gas Piston on the GPU, spread of speeds (Maxwell) | 0.1 % |
| Gas Piston on the GPU, energy drift | 0.0004 % |
| Gas Piston on the GPU, molecules lost | none |
| Gas Piston on the GPU, large discs, collision rate and pressure | 0.1 %, 0.7 % |

The solvers are 2D and tuned for interaction. They are validated against these model problems, not certified for engineering use; see [`docs/architecture.md`](docs/architecture.md) for the limits.

## Strict GPU verification (Windows)

To prove a specific adapter is doing the work (for example an external Intel Arc Pro B70), use the fail-fast launcher:

```powershell
.\scripts\run-web-on-arc.ps1
```

It opens the lab with `?requireGpu=<name>`; the page refuses to run unless the WebGL renderer matches and GPU timing is available. See [`docs/external-gpu-poc.md`](docs/external-gpu-poc.md). Splash Tank and Gas Piston are unavailable in strict mode: the first is solved on the CPU, the second starts there.

## Use another machine's GPU

`remote/` runs the lab on a GPU in another machine, live in your browser or as rendered videos (up to Cinema quality) and benchmarks:

```powershell
node remote/fluidctl.mjs up
```

It reserves the GPU first, gives it back afterwards, and works with a shared server that sleeps when idle. See [`remote/README.md`](remote/README.md).

## Tests

```powershell
node viewer-web/gpu-runtime.test.js
node viewer-web/wave-core.test.js
node viewer-web/pbd-liquid.test.js
node viewer-web/gas-core.test.js
node viewer-web/quality.test.mjs
node viewer-web/mp4.test.mjs
node remote/websocket.test.mjs
node remote/fluidctl.test.mjs
```

These cover GPU qualification, the CPU solvers, the quality governor, the video files, and the remote session's relay and GPU reservation rules. The GPU solvers are checked in the browser by the accuracy suite above.

## Repository layout

- `viewer-web/`: the lab (shell, solvers, scenes)
- `remote/`: run the lab on another machine's GPU
- `sim-core/`, `tests/`, `benchmarks/`, `viewer-native/`: native reference solver, its tests, and tooling
- `prototypes/`: earlier experiments
- `docs/`: architecture and research notes

## Native reference checks

```powershell
.\scripts\configure-native.ps1
.\scripts\build-native.ps1
.\scripts\test-native.ps1
```
