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

| Scene | Method | What it shows |
| --- | --- | --- |
| Wind Tunnel | Lattice Boltzmann (D2Q9, BGK + Smagorinsky LES) | Flow past a cylinder, airfoil, plate, or walls you draw; live drag, lift, and Strouhal number |
| Convection Cells | Navier–Stokes with Boussinesq buoyancy | Rayleigh–Bénard convection between a hot floor and cold ceiling, with a schlieren view |
| Shear Layers | Navier–Stokes | Kelvin–Helmholtz roll-up of a jet between counter-flowing streams |
| Ripple Tank | 2D wave equation, finite differences | Reflection, interference, and double-slit diffraction |
| Flow Paint | Navier–Stokes with dense dye | Heavy ink sinking and folding through clear fluid |
| Sparks | Navier–Stokes with vorticity confinement | Glowing dye carried by vortex pairs |
| Pour & Spill | Position-based particles (CPU solver, GPU rendering) | Liquid filling and spilling from a bowl |

Each scene has an in-app panel explaining what you are seeing, how it is computed, and where the method is used in research and industry.

## Laptop to dedicated GPU

One code path scales across hardware through five quality tiers (Low to Extreme). A tier changes grid sizes, solver steps per frame, and pressure-solver cycles; scene parameters are in domain units, so behaviour stays the same and only fidelity changes.

- **Automatic** (default) starts from the detected GPU class (integrated graphics start at Medium, dedicated GPUs at Ultra) and then adjusts from measured GPU time per frame.
- The **Quality** menu fixes a tier; the choice is remembered. `?quality=low|medium|high|ultra|extreme` sets it from the URL.
- The page requests the high-performance adapter, but a browser cannot choose a physical GPU. On a machine with two GPUs, set the browser to *High performance* in Windows Graphics settings, or use the strict launcher below.

## Accuracy

**Check solver accuracy** in the Performance panel (or `?validate=1`) runs each solver on your GPU against a problem with a known answer. Reference results on an RTX 5060 Ti:

| Check | Error |
| --- | --- |
| Lattice Boltzmann, Taylor–Green vortex decay (viscosity) | 0.33 % |
| Lattice Boltzmann, Poiseuille channel profile | 0.04 % |
| Lattice Boltzmann, mass drift over 1500 steps | 7×10⁻⁸ % |
| Navier–Stokes, Taylor–Green vortex decay (viscosity) | 0.31 % |
| Navier–Stokes, divergence left after projection | 0.0007 % of mean speed |
| Ripple Tank, GPU against the CPU reference | 0.0002 % of peak height |

The solvers are 2D and tuned for interaction. They are validated against these model problems, not certified for engineering use; see [`docs/architecture.md`](docs/architecture.md) for the limits.

## Strict GPU verification (Windows)

To prove a specific adapter is doing the work (for example an external Intel Arc Pro B70), use the fail-fast launcher:

```powershell
.\scripts\run-web-on-arc.ps1
```

It opens the lab with `?requireGpu=<name>`; the page refuses to run unless the WebGL renderer matches and GPU timing is available. See [`docs/external-gpu-poc.md`](docs/external-gpu-poc.md). Pour & Spill is unavailable in strict mode because its solver runs on the CPU.

## Tests

```powershell
node viewer-web/gpu-runtime.test.js
node viewer-web/wave-core.test.js
node viewer-web/pbd-liquid.test.js
node viewer-web/quality.test.mjs
```

These cover GPU qualification, the CPU reference solvers, and the quality governor. The GPU solvers are checked in the browser by the accuracy suite above.

## Repository layout

- `viewer-web/`: the lab (shell, solvers, scenes)
- `sim-core/`, `tests/`, `benchmarks/`, `viewer-native/`: native reference solver, its tests, and tooling
- `prototypes/`: earlier experiments
- `docs/`: architecture and research notes

## Native reference checks

```powershell
.\scripts\configure-native.ps1
.\scripts\build-native.ps1
.\scripts\test-native.ps1
```
