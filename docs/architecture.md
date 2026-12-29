# Architecture

## Product direction

The browser is the runtime. Physics and rendering run on the client GPU through WebGL2; the server only serves static files. The interface supports mouse, pen, and touch.

## Platform split

- `viewer-web/` is the product: one page, one scene mounted at a time on one WebGL2 context. A film uses a second context while it is computed.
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

A page asks for the fast GPU with `powerPreference`, but Chrome and Edge on Windows ignore that, for WebGL and WebGPU alike (tested with Chrome 159 and Chromium 161), and nothing tells the page that there is another GPU. So on an integrated chip under Windows `src/graphics-help.js` can only ask the person and show the steps. What they answer is kept in the browser: an offer they closed stays away, and once they accept the chip for a film, or say that there is no separate card, long films start without asking.

Display frame rate is not an input. It is capped by vsync and throttled in background or embedded views, so it cannot show headroom and does not reliably show overload.

## Films

"Render, then play" (`src/film.js`, `src/film-take.js`) runs a second copy of the scene on a canvas and a context of its own, one tick per frame, however long that takes. The live scene holds still meanwhile and goes on afterwards where it was. The copy is told that it is `offline`: it sheds no work and never looks at the clock, so the same settings give the same simulation, tick for tick, on the same GPU, and on an RTX 5060 Ti the same file, byte for byte. (Intel's integrated graphics add up overlapping dots in varying order, so there the pictures of Sparks and of a large gas differ by a shade.) Two things were needed for that beyond seeded randomness. Drivers compile a second version of a shader with its current constants built in and switch between the two when it suits them, which rounds differently; so full-screen passes receive their constants through the vertex shader, and long lists of them in a texture. (Passes with a vertex shader of their own, which mostly draw dots, are not guarded and have not needed it.) And GPU work is handed over in small batches, because Windows takes one very long batch for a hang.

Two tiers above Extreme (Studio, Cinema) exist only here. A finer grid must look better without behaving differently, so limits that keep a live frame affordable (diffusion passes, smoothing, emission) are lifted or shared out in a film.

Pictures are converted to video colours on the GPU, read back without blocking, encoded with WebCodecs and wrapped as MP4 by `src/mp4.js`. The rates and time stamps are the film's own, not the encoder's: Firefox delivers frames out of order and starts late. Beyond 256 MB the film moves to private files of the browser, 64 MB each and closed when full, so a full disk costs only the last piece.

`remote/runner.mjs` makes its stills and videos with the same second copy (`FluidLab.copy`).

## Navier–Stokes solver (`src/flow-solver.js`)

Used by Candle Smoke, Convection, Storm Bands, Flow Paint, and Sparks. Scenes add their own passes (heaters, jets, storms, inks) around the shared solver.

- **Grid.** Staggered (MAC): horizontal velocity on vertical faces, vertical velocity on horizontal faces, pressure and dye at cell centres. Divergence, gradient, and the 5-point Laplacian are then mutually consistent, so the projection can reach zero divergence. The previous collocated layout could not.
- **Walls.** A solid mask closes non-periodic sides. Blocked faces carry zero normal velocity and drop out of the pressure stencil (Neumann condition).
- **Pressure.** Geometric multigrid V-cycles with damped-Jacobi smoothing, warm-started from the previous step. This replaced a fixed number of Jacobi sweeps, which left the largest eddies under-resolved.
- **Time stepping.** Advection–reflection (Zehnder et al. 2018): half step, project, reflect about the divergence-free field, half step, project. The classic advect-then-project splitting loses kinetic energy at a rate proportional to the time step; measured on the Taylor–Green vortex it acted as a spurious viscosity of 5.7×10⁻⁴, against 6.5×10⁻⁶ with reflection.
- **Advection.** MacCormack with a local min/max limiter for both velocity and dye, using midpoint back-tracing.
- **Viscosity and heat diffusion.** Explicit sub-steps while a reasonable number of them is stable, otherwise an unconditionally stable Jacobi iteration.
- **Forces.** Boussinesq buoyancy from the dye or temperature field. Vorticity confinement is an artistic control, not physics; only Sparks uses it (Air swirl).
- **Precision.** Half-float render targets truncate on some GPUs. Over many passes that drains a long-lived scalar: Convection's mean temperature fell from 0.50 to 0.15 in 90 s. Convection therefore asks for 32-bit dye (`dyeFormat`) and stores temperature as a signed offset, which holds the mean at 0.49 to 0.51.

Scripted ambient input uses a seeded generator, so a reset repeats the same run.

## Lattice-Boltzmann solver (`src/scenes/tunnel.js`)

Wind Tunnel has its own D2Q9 solver, because a body that can be carried and spun needs moving walls.

- Populations live in RGBA32F textures written together (multiple render targets), stored as deviations from the lattice weights to keep round-off below the flow signal.
- One fragment pass per step: pull-streaming, half-way bounce-back that adds the wall's own velocity, and recursive-regularised collision, which stays clean at high Reynolds numbers where plain BGK speckles.
- Inlet: free-stream speed, with the sideways velocity and stress taken from the neighbouring cell. Forcing those to zero shed a sheet of false vorticity whenever the flow changed, which creased the smoke and raised the drag reading. Outlet: zero gradient. Floor and ceiling are frictionless. A body moved by hand also makes sound, so layers at the inlet, floor, and ceiling absorb it.
- Viscosity follows from the Reynolds number and the body's reference length: frontal height, or chord for the airfoil. At high Reynolds numbers a Smagorinsky subgrid model adds eddy viscosity.
- Drag and lift come from momentum exchange at the body surface, summed on the GPU. They are withheld while the body moves and until the flow settles. The Strouhal number comes from the lift signal and is reported only when shedding is regular.

`src/lattice-boltzmann.js` is the earlier plain BGK solver. No scene uses it now; the accuracy suite keeps it as an independent comparison.

## Ripple Tank

`src/scenes/ripple.js` runs the same damped finite-difference wave equation as the CPU reference in `wave-core.js`, with the same no-flux obstacles and impact pulse. Finer grids take proportionally more steps per tick so waves cross the tank in the same time on every tier. Open-water layouts add an absorbing margin. Stones can be moved while waves are running, and a correction keeps the mean water level at zero. The light on the floor is computed per pixel from how much the surface focuses it; where rays cross it is drawn as a plain bright band rather than summed.

## Splash Tank

`pbd-liquid.js` is a FLIP solver on the CPU with typed arrays: particle velocities are averaged onto a grid, the grid solves for the pressure that keeps the liquid incompressible, and particles take the change back. Floating toys and the water wheel are part of the same pressure system. Only the surface is drawn on the GPU. The tier sets the particle count, and a guard sheds work when a step takes too long.

## Gas Piston

Hard discs fly straight until two of them touch, and then exchange momentum and energy exactly. Nothing in either solver knows about sound. Discs are as large as the setting says, but shrink with the density above 5,000 in the usual tube, so that they cover the same share of it, never more than 42 %. Every push heats a real gas, so a mild cooling, applied separately along the tube and without changing the momentum, brings it back between pushes. The dashed line comes from `pushFront`, a one-dimensional gas-dynamics solution with the same cooling. It is drawn, and a pulse measured, only for pushes into a gas whose recorded density is even: echoes of the last push make the next one up to a third slower or a tenth faster.

**CPU (`src/gas-core.js`, `GasTube`).** A tick is cut into 2 to 12 sub-steps (more in a film). In each, the molecules are sorted into cells and every touching pair collides at its moment of contact, one after the other.

**GPU (`src/gas-gpu.js`, `GasTubeGpu`).** The same model for up to 16 million molecules, in fragment shaders:

- A tick is cut into slices. In each, every molecule writes its number into a table of small cells, looks through the cells around it once, and remembers up to eight it could meet. Then three rounds follow: choose the earliest partner, collide if the choice is mutual. Each molecule carries its own clock, so several contacts in one slice are computed in order. About 1 % of the collisions are missed at the usual tolerance and a few per cent come a slice late.
- A molecule that finds its cell taken is not in the table. A second count keeps track of these, so nobody is lost. Once per tick all are sorted by place with a counting pyramid, which keeps memory access local.
- Reports (density along the tube, temperature, loads, counts) are read back without waiting and arrive a few ticks late. What steers the gas is always exactly 8 ticks old, and constants reach full-screen passes through the vertex shader (see Films), so a run repeats bit for bit.
- Beyond an open end, 0.12 tube heights of gas at rest are simulated as well.

**Which one runs (`src/gas-solvers.js`, `src/scenes/gas.js`).** The settings decide: above 2,000 expected collisions per tick the GPU takes over, which is about 15,000 molecules of the usual size or 6,000 of the largest. A live CPU gas that turns out too slow for the computer is handed over as well, with its molecules, marks and waves. Without a usable GPU the CPU sheds molecules instead. The GPU programs compile when first wanted, and the CPU goes on meanwhile.

**Live, the GPU gas must not hold up the page.** It gets about 15 ms of GPU time per frame, measured with fences, and as many slices as fit. If a tick takes longer the gas runs in slow motion and says so, first with a coarser tolerance (0.45). Time to spare goes into more slices after hard shoves. The picture of the molecules is kept until the next one is ready; piston, history and words are drawn every frame, with outlines for what a hand has asked for and the gas has not done yet. A gas whose slices take more than 3 ms does not grow or shrink while it runs: a new number of molecules starts it anew, with a push at once.

**In a film** every tick gets the slices it needs, in pieces with a pause for the GPU in between.

**The picture (`src/gas-gpu-view.js`)** adds up the light of all molecules and estimates the density from it, smoothing only as far as chance requires and along fronts instead of across them. Up to about 18,000 molecules it looks like the plain dots of the CPU; from there to 90,000 one look turns into the other.

**Limits.** 16 million molecules (numbers must fit a 32-bit float), 4 million at half size (texture size). Largest size 2.2: larger discs would freeze into a solid when the piston is fully in. Longest tube 4: a longer one is only a thin strip on the screen.

**Checks.** `gas-core.test.js`: conservation, the Maxwell distribution, the speed of weak sound (0.640 measured, 0.642 from theory), a steady shock (1.168 against 1.199), fronts in a short and a long tube, an open end that stays calm. The accuracy page compares the GPU gas with kinetic theory: collision rate, pressure, spread of speeds, energy, and that no molecule is lost.

## Candle Smoke

Temperature drives the air on the solver's grid; the smoke is a separate field two to four times finer. The flame is a region that heats the air and gives off smoke, not a combustion model, and a deliberate unevenness in its burning sets off the sway. Whether a flame leans or goes out is decided from the computed air around it. The arrows are samples of the same velocity field.

## Remote sessions

`remote/` runs the page in headless Chromium on another machine. The page encodes its canvas with WebCodecs and a relay forwards the frames to the viewer's page, where a stand-in scene instance draws them; the shell is otherwise unchanged. Input goes the other way. Access is an SSH tunnel to a loopback port plus a one-time token, because any website can open a socket to localhost. A GPU is identified by the renderer string and a mismatch stops the run. Every session has an id, and stopping one also cancels it, so an interrupted start cannot leave a container behind.

## Accuracy boundary

`src/validate.js` checks each GPU solver against a closed-form solution or the CPU reference on the user's own hardware; the README lists reference results. Those checks establish that the discretisations are implemented correctly. They do not make this an engineering CFD package:

- everything is two-dimensional, and real turbulence is not;
- obstacle edges are staircased to the grid;
- the wind tunnel's floor and ceiling are close, which raises drag and shedding frequency relative to an unbounded stream (a cylinder at Re = 100 reads a drag of 1.45 here, against about 1.34 in open flow);
- at high Reynolds or Rayleigh numbers the grid does not resolve the smallest scales, and numerical or subgrid dissipation stands in for them.
