# Architecture

## Product direction

The browser is the runtime. Physics and rendering run on the client GPU through WebGL2; the server only serves static files. The interface supports mouse, pen, and touch.

## Platform split

- `viewer-web/` is the product: one page, one WebGL2 context, one scene mounted at a time.
- `sim-core/` is the native reference model for deterministic tank-fill behaviour, replay serialization, and mass-accounting tests.
- `tests/` and `benchmarks/` validate the native code.
- `viewer-native/` and `prototypes/` are engineering surfaces, not the front door.

WebGL2 is the only GPU backend. Strict GPU mode, the Arc launcher, and the timing telemetry all identify the adapter through the WebGL renderer string, and a second backend (WebGPU) could not be verified the same way.

## Shell

`src/main.js` owns the frame loop. Each displayed frame adds elapsed time to an accumulator and advances the mounted scene in fixed 1/60 s ticks, at most three per frame, so a slow or hidden tab cannot cause an unstable jump. Scenes are disposed when another is selected; their GPU resources do not outlive them.

Input is tracked per Pointer Events `pointerId`. Losing capture releases only the affected contact; hiding the tab or blurring the window releases them all.

## Quality tiers and the governor

`src/quality.js` defines five tiers. A tier sets grid sizes, lattice steps per tick, multigrid cycles, and the maximum device pixel ratio. Scene parameters are in domain units (the domain is one unit tall), so a tier changes fidelity and cost, not behaviour.

In Automatic mode the starting tier comes from the renderer name (software, mobile, integrated, dedicated). From there the governor uses measured GPU time per frame, from `EXT_disjoint_timer_query_webgl2` where available and otherwise from an occasional blocking read:

- three consecutive samples above 85 % of the frame interval step down one tier and mark the heavier tier as not fitting;
- five consecutive samples below 20 % step up one tier, never onto a tier that was marked.

Display frame rate is not an input. It is capped by vsync and throttled in background or embedded views, so it cannot show headroom and does not reliably show overload.

## Navier–Stokes solver (`src/flow-solver.js`)

Used by Flow Paint, Sparks, Convection Cells, and Shear Layers.

- **Grid.** Staggered (MAC): horizontal velocity on vertical faces, vertical velocity on horizontal faces, pressure and dye at cell centres. Divergence, gradient, and the 5-point Laplacian are then mutually consistent, so the projection can reach zero divergence. The previous collocated layout could not.
- **Walls.** A solid mask closes non-periodic sides. Blocked faces carry zero normal velocity and drop out of the pressure stencil (Neumann condition).
- **Pressure.** Geometric multigrid V-cycles with damped-Jacobi smoothing, warm-started from the previous step. This replaced a fixed number of Jacobi sweeps, which left the largest eddies under-resolved.
- **Time stepping.** Advection–reflection (Zehnder et al. 2018): half step, project, reflect about the divergence-free field, half step, project. The classic advect-then-project splitting loses kinetic energy at a rate proportional to the time step; measured on the Taylor–Green vortex it acted as a spurious viscosity of 5.7×10⁻⁴, against 6.5×10⁻⁶ with reflection.
- **Advection.** MacCormack with a local min/max limiter for both velocity and dye, using midpoint back-tracing.
- **Viscosity and heat diffusion.** Explicit sub-steps while a reasonable number of them is stable, otherwise an unconditionally stable Jacobi iteration.
- **Forces.** Boussinesq buoyancy from the dye or temperature field. Vorticity confinement is available as an artistic control in Flow Paint and Sparks only; it is not physical and is off in the scientific scenes.

Scripted ambient input uses a seeded generator, so a reset repeats the same run.

## Lattice-Boltzmann solver (`src/lattice-boltzmann.js`)

Used by Wind Tunnel.

- D2Q9 populations in three RGBA32F textures written together (multiple render targets), stored as deviations from the lattice weights to keep round-off below the flow signal.
- One fragment pass per step: pull-streaming, half-way bounce-back at solid cells, BGK collision.
- Inlet: equilibrium at the free-stream velocity. Outlet: zero gradient, preceded by a viscous sponge. Top and bottom are periodic.
- Viscosity is derived from the requested Reynolds number and the body's frontal height in cells. When the relaxation time falls below 0.56 a Smagorinsky subgrid model adds eddy viscosity from the local non-equilibrium stress.
- Drag and lift come from momentum exchange at the body surface, summed on the GPU in 32×32 blocks; the Strouhal number comes from zero crossings of the lift signal and is reported only when shedding is regular.

## Ripple Tank

`src/scenes/ripple.js` runs the same damped finite-difference wave equation as the CPU reference in `wave-core.js`, with the same no-flux obstacles and impact pulse. Finer grids take proportionally more steps per tick so waves cross the tank in the same time on every tier. Open-water layouts add an absorbing margin.

## Pour & Spill

`pbd-liquid.js` is a position-based particle solver on the CPU: gravity, a density constraint resolved through a spatial hash, viscosity, and collision with an open bowl. Only the surface is drawn on the GPU, by splatting particles into a density field. It has not been ported to the GPU.

## Accuracy boundary

`src/validate.js` checks each GPU solver against a closed-form solution or the CPU reference on the user's own hardware; the README lists reference results. Those checks establish that the discretisations are implemented correctly. They do not make this an engineering CFD package:

- everything is two-dimensional, and real turbulence is not;
- obstacle edges are staircased to the grid;
- the wind tunnel's periodic top and bottom act as blockage, which raises drag and shedding frequency relative to an unbounded stream (a cylinder at Re ≈ 250 sheds at St ≈ 0.22 here, against about 0.20–0.21 in open flow);
- at high Reynolds or Rayleigh numbers the grid does not resolve the smallest scales, and numerical or subgrid dissipation stands in for them.
