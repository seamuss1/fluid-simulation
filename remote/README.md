# Remote GPU

Run Fluid Lab on another machine's GPU from this workstation: play it live in your browser, or render and benchmark in batch. Written for a home server whose GPUs are shared with other work and which sleeps when idle.

```powershell
node remote/fluidctl.mjs up --scene shear --quality extreme
```

This reserves the GPU, uploads the lab, starts it and opens your browser. The page is the normal Fluid Lab: the same controls, panels and shortcuts. Only the simulation is elsewhere, and it arrives as video. **Ctrl+C** ends the session and gives the GPU back.

## Commands

| Command | What it does |
| --- | --- |
| `up [--scene ID] [--quality TIER] [--no-open]` | Live session in your browser |
| `render --scene ID --seconds N [--skip N] [--size WxH] [--quality TIER] [--fps 60] [--params JSON]` | Smooth MP4; every frame is simulated, however long it takes. Also at the film qualities `studio` and `cinema` |
| `bench [--quality LIST] [--scenes LIST] [--size WxH] [--params JSON]` | Milliseconds per step and per frame for each scene |
| `validate` | The lab's accuracy checks, on that GPU |
| `capture --scene ID --plan plan.json` | Stills at exact simulation times, at any quality |
| `probe` | Which GPU, driver features and video encoders the browser sees |
| `status`, `stop` | Look at or end a session, for example after a crash |
| `deploy`, `uninstall` | Upload and build without running; remove the image |

A plan is a list of steps, for example `[{"ticks": 120}, {"js": "instance.burst()"}, {"ticks": 60}, {"shot": "push"}]`; 60 ticks are one second. In an expression `instance` is the scene, `setParam(id, value)` moves a control, and `drag([[x, y], …])` drags from point to point, one tick each, with 0 to 1 across the picture and up. `render` takes a `--plan` too, with steps like `{"at": 2.5, "js": "instance.burst()"}`; ticks spent on a `drag` there are missing from the video.

Options are checked before the server is woken. Batch results are copied to `out/remote/` (`--out DIR` changes that). Run them with `node remote/fluidctl.mjs`. `remote/runner.mjs` takes the same batch commands and runs them on this machine instead, which is how to compare GPUs.

## Setup

Here: Node 22 or newer, SSH and `tar`. There: Linux with Docker and a GPU that Mesa supports.

Copy `config.example.json` to `~/.fluid-remote/config.json` and fill it in. It names machines and logins, so it stays out of the repository.

- `host`: the machine with the GPU. `ssh` is the arguments that log in to it without a prompt.
- `gpu.card` is the device under `/dev/dri`. `gpu.name` is part of the name the browser must report; any other GPU, including a software fallback, stops the run. Run `probe` to see that name. Linux drivers may not know a card's product name, so its PCI device ID (such as `0x0000E223` for an Arc Pro B70) is the safer choice.
- `reserve`: how to claim a shared GPU. The command must accept `status`, `acquire --gpus --ttl --reason`, `renew --ttl` and `release`, each with `--owner`, and print JSON with `ok` and `expires_at`. Remove this block if the GPU is not shared.
- On Windows, set `ssh` to Git's `ssh.exe` if Windows' own refuses a key file's permissions.

## What to expect

Milliseconds of work per frame, simulation and drawing together; 60 fps allows 16.7. Measured with `bench` at 1920×1080.

| Scene | Iris Xe, Medium | RTX 5060 Ti, Medium | Arc Pro B70, Medium | RTX 5060 Ti, Extreme | Arc Pro B70, Extreme |
| --- | --- | --- | --- | --- | --- |
| Wind Tunnel | 2.0 | 0.5 | 0.5 | 10.7 | 7.0 |
| Candle Smoke | 3.0 | 0.6 | 0.7 | 3.0 | 3.4 |
| Convection | 3.7 | 0.6 | 0.7 | 3.1 | 3.7 |
| Storm Bands | 4.3 | 0.7 | 0.7 | 4.4 | 4.4 |
| Ripple Tank | 1.3 | 0.2 | 0.2 | 0.6 | 0.7 |
| Gas Piston, 10,000 molecules (CPU) | 3.1 | 1.5 | 1.0 | 2.0 | 1.2 |
| Flow Paint | 2.5 | 0.6 | 0.7 | 3.5 | 3.8 |
| Sparks | 2.0 | 0.4 | 0.4 | 1.3 | 1.6 |
| Splash Tank (CPU) | 6.8 | 3.0 | 1.9 | 5.1 | 3.4 |

The two dedicated cards are level overall: the B70 is 1.5 times as fast in Wind Tunnel, Storm Bands is a tie, and the RTX is a little faster in the other scenes solved on the GPU. The scenes marked CPU compare the processors, where the server's is the quicker one. A film of a million molecules (Gas Piston, Studio, 1920×1080) renders at 23 frames per second on the B70, one of 16 million at 0.8.

So a remote GPU is worth it over integrated graphics, or to keep this machine free during long renders, more than over a similar card you already have.

## How it behaves on a shared server

- The GPU is reserved before anything touches it, and released only after the container is confirmed gone. If that cannot be confirmed, the reservation is left to expire.
- **Ctrl+C** is safe at any moment. Each session has an id, and stopping it also cancels it, so a container that was about to start never does. A second Ctrl+C leaves at once and lets the reservation run out.
- A batch job keeps its reservation only while it is making progress. After 15 silent minutes it is no longer renewed.
- A live reservation is 20 minutes. It is renewed only while the page is open and visible. The session ends 10 minutes after the page is closed or hidden, or after 30 minutes without input.
- If this workstation disappears, the container stops itself two minutes before the reservation ends (`guard.sh`, separate from the program it watches).
- Reserving a card can unload other work that is idle on it, such as a chat model between two messages. It loads again when it is next needed, but somebody may notice the wait.
- The container sees only the reserved GPU, has no privileges, and publishes one port on the server's loopback address. You reach it through an SSH tunnel with a one-time token.
- Nothing is installed on the server besides one image and one folder.

## How it works

`fluidctl.mjs` (here) → SSH → `host.sh` → container → `runner.mjs` → headless Chromium on the GPU.

In a live session the headless page draws each frame, encodes it with WebCodecs (`viewer-web/src/remote-host.js`) and hands it to a small relay in `runner.mjs`. Your page decodes it onto its own canvas (`remote-client.js`) and sends pointer and control changes back. **Input to picture** in the Performance panel is measured, not estimated: each input carries a number that returns on the first frame drawn after it.

## Tests

```powershell
node remote/websocket.test.mjs
node remote/fluidctl.test.mjs
```

They need no server or GPU. `host.test.sh` checks the server scripts the same way and needs Linux: `wsl bash remote/host.test.sh`.
