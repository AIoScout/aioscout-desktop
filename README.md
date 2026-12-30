# AIoScout Desktop

The unified AIoScout desktop app — one entry point with two linked subpages:

- **AI Training** — the TF Lite model training app (Python backend, embedded as a headless subprocess)
- **Block Coding** — the Mixly-based block editor (Node backend, embedded in-process) with pre-configured Arduino CLI upload to the AIoScout smart car

Trained models flow from the training page straight into the block editor's AI Vision blocks.

## Architecture

```
aioscout-desktop (Electron shell)
├── main process
│   ├── services/mixly.ts     — forks ../mixly_lite/server.js (ELECTRON_RUN_AS_NODE)
│   ├── services/training.ts  — spawns the AItraining Python launcher --headless
│   └── windowManager.ts      — sandboxed WebContentsViews per subpage (no nodeIntegration:
│                               the mixly frontend must stay in web/web-socket mode)
├── renderer (shell UI)
└── preload (contextBridge IPC)
```

Both backends bind ephemeral loopback ports; the shell learns the ports via an
IPC message (mixly) and a stdout JSON line (training), then points the
WebContentsViews at them.

## Dev setup

The shell is thin: everything on screen comes from two sibling checkouts, so
a dev tree is three repos side by side. `dev.config.json` finds them by
relative path, which is why the folder names matter.

```
aioscout/                                  any name; keep the path short on Windows
├── aioscout-desktop/                      this repo: Electron shell
├── mixly_lite/                            Block Coding frontend + compile/upload server
└── Google-Teachable-Machine-TFLite-model-training/
    ├── AIoScout_UI_Shell.html             AI Training UI shell
    └── AItraining/                        AI Training backend (Python)
```

### Prerequisites

| | macOS | Windows |
|---|---|---|
| Git | Command Line Tools or Homebrew | Git for Windows, after `git config --global core.longpaths true` |
| Node | 22.12 or newer (CI uses 24) | same |
| Python | 3.11 (`brew install python@3.11` or python.org) | 3.11 from python.org, with "Add python.exe to PATH" checked |

`arduino-cli` is only needed to compile or upload to a car. Every screen
works without it; Compile then ends in `Compile failed`.

### 1. Check out the repos

```bash
git clone -b fix/monitor-p4-titlebar https://github.com/AIoScout/aioscout-desktop.git
git clone -b fix/serial-reconnect-p4-partition https://github.com/AIoScout/mixly_lite.git
git clone -b feat/ui-simplify https://github.com/AIoScout/Google-Teachable-Machine-TFLite-model-training.git
git clone -b feat/ui-simplify https://github.com/AIoScout/Aitraining.git Google-Teachable-Machine-TFLite-model-training/AItraining
```

These branches carry the v2 UI and are not merged yet; switch to the default
branches once they are. The last line stands in for
`git submodule update --init`: `AItraining` is a submodule whose recorded
URL is Koil's upstream repo, which does not have AIoScout's commits.

### 2. Block Coding backend

```bash
cd mixly_lite
npm install
npm run build:boards:arduino
```

`build:boards:arduino` generates `boards/default/` from `boards/default_src/`
(it is not committed). The editor loads its board package from there, so
without this step Block Coding opens on an empty page. The
`git submodule update --init` from the Mixly README (P4 camera library) is
only for AI Eye firmware compiles.

### 3. AI Training backend

macOS:

```bash
cd Google-Teachable-Machine-TFLite-model-training/AItraining
python3.11 -m venv .venv
.venv/bin/pip install -r requirements.txt
```

Windows (PowerShell):

```powershell
cd Google-Teachable-Machine-TFLite-model-training\AItraining
py -3.11 -m venv .venv
.venv\Scripts\python.exe -m pip install -r requirements.txt
```

This downloads TensorFlow, so allow a few minutes. Skip the step to look at
the shell and Block Coding only; the AI Training tab then stays on its
loading panel and ends in a failed state.

### 4. Run the shell

```bash
cd ../../aioscout-desktop
cp dev.config.example.json dev.config.json
```

(`cp` exists in PowerShell too; cmd users need `copy`.) On Windows the
interpreter is at a different path: in `dev.config.json` set
`"trainingPython"` to
`"../Google-Teachable-Machine-TFLite-model-training/AItraining/.venv/Scripts/python.exe"`.

```bash
npm install
npm run dev
```

### First run

- `npm run dev` downloads the Electron binary the first time. `npm install` alone does not, so a missing `node_modules/electron/dist` is normal.
- The AI Training backend needs 30–80 s to come up while TensorFlow loads; its tab shows a progress panel until then.
- The Connected pill in Block Coding is the editor's link to its local compile service, not a car.
- Both backends log to `userData/logs` (`~/Library/Application Support/AIoScout/logs`, `%APPDATA%\AIoScout\logs`). When the training backend fails, its panel links there through Show logs.

### Troubleshooting

| Symptom | Fix |
|---|---|
| `npm.ps1 cannot be loaded` (Windows PowerShell 5.1) | Use `npm.cmd`, or run in PowerShell 7 or cmd |
| `py` is not recognized | Use `python -m venv .venv` |
| Block Coding opens on an empty page | `npm run build:boards:arduino` was skipped in `mixly_lite` |
| `git submodule update` fails on `AItraining` | Expected; clone `AIoScout/Aitraining` as in step 1 |
| Training backend fails on Windows with missing DLLs | Install the Microsoft Visual C++ Redistributable 2015–2022 (x64) |

## Scripts

- `npm run dev` — run the app with HMR
- `npm run typecheck` — TS check
- `npm run build` — production build to `out/` (start it with `npx electron .`)
- `npm run dist:mac` / `dist:win` — package (needs sidecar resources, see below)

## Packaging

The installers bundle three sidecars: the pruned mixly tree, the PyInstaller
training backend, and arduino-cli plus a pre-seeded ESP32 toolchain (offline
compilation). Assemble them first, then package:

```bash
scripts/prepare-sidecars.sh      # mixly tree + PyInstaller onedir → resources/
scripts/fetch-arduino-cli.sh     # pinned CLI binaries → resources/arduino-cli/
scripts/build-arduino-bundle.sh  # ESP32 toolchain seed → resources/Arduino15-seed/
npm run dist:mac                 # → dist/AIoScout-<ver>-mac-<arch>.dmg
```

### CI (recommended)

`.github/workflows/build.yml` builds all three targets — mac-arm64
(`macos-latest`), mac-x64 (`macos-15-intel`), win-x64 (`windows-latest`) —
with caching for the toolchain downloads. Artifacts land on the run page;
pushing a `v*` tag also attaches them to a GitHub Release.

One-time setup:

1. Push the sibling repos at the refs named in the workflow's `env` block
   (`MIXLY_REF`, `AITRAINING_REF`) and update those refs when they merge.
2. If any of the three repos are private, create a fine-grained PAT with
   "Contents: Read" over them and add it as the `REPO_ACCESS_TOKEN` secret.
   Public repos need no token.
3. Run the workflow manually (Actions → build → Run workflow) or
   `git tag v0.1.0 && git push --tags`.

### Distribution notes (unsigned builds)

- **macOS**: first launch requires right-click → Open (once per machine), or
  whitelist via school MDM. Requirements: macOS 13+, ~8 GB disk, 8 GB RAM
  recommended (4 GB minimum). Apple Silicon and Intel each have their own dmg.
- **Windows**: SmartScreen → "More info" → "Run anyway". Requirements:
  Windows 10 1809+ / 11, 64-bit. No USB-serial drivers needed — the car's
  ESP32-S3 uses native USB CDC (in-box `usbser` driver).
- First app start copies the bundled ~2 GB toolchain into the user data dir
  (once); everything works offline afterwards.

## Downloads & releases

Installers live on the [Releases](https://github.com/AIoScout/aioscout-desktop/releases) page — grab the latest `.dmg` (macOS) or `-setup.exe` (Windows). Per-version changes are summarized on each release and in [`CHANGELOG.md`](CHANGELOG.md).

## System requirements

| | macOS | Windows |
|---|---|---|
| OS | macOS 13 Ventura+ | Windows 10 1809+ / 11 (64-bit) |
| Arch | Apple Silicon (arm64 dmg) or Intel (x64 dmg) | x64 |
| RAM | 8 GB recommended, 4 GB minimum | same |
| Disk | ~8 GB free | ~8 GB free |
