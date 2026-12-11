# PedalSpice WEB

> A fork of [LiveSPICE](https://github.com/dsharlet/LiveSPICE) focused on **simulating guitar pedals and preamps** — from the **browser** (WebAssembly) or on the **desktop / command line** — without needing the original real-time Windows application.

> **⚠️ Beta.** The web app, the editor and the command-line tools added by this fork are **beta software and have not been widely tested**. Expect bugs, rough edges and missing features; so far they have only been exercised on Linux with Chromium and on the example circuits shipped in `Tests/`. Results should be double-checked, and bug reports are welcome. The underlying LiveSPICE engine is the upstream one, unmodified.

You draw (or open) a pedal circuit, load or record a guitar take, press **Process**, and compare the original (**A**) with the processed (**B**) audio, with waveforms and instant A/B switching. Processing is **offline** (not real time), which makes it possible to run heavier circuits (tube preamps, multi-stage distortions) than a live simulation would allow.

![PedalSpice WEB: schematic editor, pot knobs and A/B comparison of the original and processed audio](docs/screenshot.png)

*The Big Muff Pi open in the editor, with its pots as knobs and the original (A) vs. processed (B) waveforms.*

## What this fork adds

| Component | What it is |
|---|---|
| **`LiveSPICE.Web`** | The web app. The unmodified LiveSPICE engine compiled to WebAssembly, running in Web Workers, plus a schematic editor and an A/B audio comparison UI. |
| **`ProcessWav`** | `process-wav`: a cross-platform CLI that passes a WAV file through a circuit (`in.wav` → circuit → `out.wav`). Runs natively on Linux/macOS/Windows with .NET. |
| **`SchematicSvg`** | `schematic-svg`: renders a `.schx` schematic to SVG (also used by the web editor). |
| **`LiveSPICE.Web/python_backend`** | Optional small Python server that runs the **native .NET engine** and exposes it to the web app as the **Server Backend**, so it can be compared against the in-browser engine. |

The core libraries (`Circuit`, `ComputerAlgebra`, `Util`) are unchanged and remain `netstandard2.0`; the original WPF app and tests are untouched.

### Web app features

- **Schematic editor** in the browser: place, move, rotate, flip, copy/paste and delete parts; draw wires (junction splitting works like the WPF editor); undo/redo; live circuit checks; save/open `.schx`; export SVG.
- **Component palette** grouped for pedal/preamp work (input/output/power, passives, semiconductors, tubes, switches) plus the model libraries (diodes, transistors, op-amps, tubes), with search and thumbnails.
- **Inspector** with component properties (values with units: `47k`, `100n`), simulation parameters and engine comparison.
- **Controls as knobs**: every potentiometer of the circuit becomes a knob (0–10), plus input/output gain.
- **Audio**: open a file, drop it on the page, **record** from the microphone / audio interface (raw PCM, with a live waveform), or use a built-in test signal.
- **A/B comparison** with waveform preview, synchronized playhead, loop, volume matching and WAV export.
- **Two engines**: *Browser (WASM)* and *Server Backend* (native .NET). Same results, very different speed (see below).
- **49 example and test circuits** included (Fender Bassman, Marshall JCM800, Tube Screamer, Big Muff, Rat, …).

## Quick start (web)

Requirements: [.NET 8 SDK](https://dotnet.microsoft.com/download) with the WebAssembly workload, and Python 3.

**Installing .NET 8 on Linux / macOS (no `sudo`)** — uses Microsoft's official install script and puts the SDK in `~/dotnet` (`build.sh` and `python_backend/run.sh` look for it there):

```bash
curl -sSL https://dot.net/v1/dotnet-install.sh -o /tmp/dotnet-install.sh
bash /tmp/dotnet-install.sh --channel 8.0 --install-dir "$HOME/dotnet"
export PATH="$HOME/dotnet:$PATH" DOTNET_ROOT="$HOME/dotnet"     # add to ~/.bashrc or ~/.zshrc to keep it
dotnet --version                                                # should print 8.0.x
```

Or install it with your package manager, e.g. `sudo apt install dotnet-sdk-8.0` (Ubuntu/Debian), `sudo dnf install dotnet-sdk-8.0` (Fedora), `brew install dotnet@8` (macOS).

Then build and run:

```bash
dotnet workload install wasm-experimental     # once
cd LiveSPICE.Web
./build.sh                                    # publishes the WASM app and bundles the example circuits
python_backend/run.sh --port 8080             # static server + native engine ("Server Backend")
# or, browser engine only:  ./serve.sh
```

Then open <http://localhost:8080/>. Use `localhost` (or HTTPS): browsers only allow microphone access on secure pages.

## Static site on GitHub Pages

[`.github/workflows/pages.yml`](.github/workflows/pages.yml) builds the web app and publishes it as a static site on every push to `master` (or manually from the *Actions* tab). The published site has no backend, so it always runs on the in-browser **WebAssembly engine** (the engine selector is hidden when no Server Backend is reachable).

One-time setup: in the repository go to **Settings → Pages → Build and deployment → Source** and choose **GitHub Actions**. The site is then served at `https://<user>.github.io/<repository>/`. The first load downloads about 23 MB (the .NET runtime); later visits use the browser cache.

## Quick start (command line)

```bash
dotnet build ProcessWav -c Release
dotnet ProcessWav/bin/Release/net8.0/process-wav.dll input.wav "Tests/Examples/59 Bassman Preamp+Tone Stack.schx" output.wav --float
dotnet ProcessWav/bin/Release/net8.0/process-wav.dll --list-pots circuit.schx     # list the controls of a circuit
dotnet SchematicSvg/bin/Release/net8.0/schematic-svg.dll circuit.schx circuit.svg   # after: dotnet build SchematicSvg -c Release
```

Useful `process-wav` options: `--oversample N`, `--iterations N`, `--gain-in dB`, `--gain-out dB`, `--pot NAME=VALUE`, `--float` (32-bit float output). Run it without arguments for the full usage.

## Performance notes

The solver and simulation use `System.Linq.Expressions`. In the browser this is **interpreted** (no JIT), so it is several times slower than native: simple pedals (Tube Screamer, SD-1) take a second or two for a few seconds of audio, while full tube amplifiers can take tens of seconds. The native engine on the same circuits is roughly 3–5× faster in the cases measured. In the comparisons run so far (e.g. the Bassman preamp with tone stack) both engines produced identical output.

## Limitations

- **Beta status**: not widely tested (see the note at the top).
- Offline processing only; the web app is not a real-time effect.
- The circuit must have exactly one `Input` component and at least one `Speaker`.
- No subcircuit editing in the web editor yet; SPICE `.lib` files are not loaded into the palette.
- Wires do not follow a part when it is moved (same as the WPF editor).
- Tested in Chromium only.

## Credits and license

All the circuit simulation work — the symbolic algebra, the MNA solver, component models and the original desktop application — is by **Dillon Sharlet** and the LiveSPICE contributors: <https://github.com/dsharlet/LiveSPICE> (<http://www.livespice.org>). This fork only adds the tools listed above. Released under the MIT License (see [LICENSE](LICENSE)).

---

# Upstream LiveSPICE (original README)

About
-----

LiveSPICE is a circuit simulator that attempts to run in real time with minimal latency for audio signals.
It processes signals from audio input devices attached to your computer, and plays the results to the speakers.

For more information, see http://www.livespice.org.

Building
--------

The LiveSPICE solution requires the ComputerAlgebra project: https://github.com/dsharlet/ComputerAlgebra

To clone the LiveSPICE repo, run the following commands:

```bash
git clone --recursive https://github.com/dsharlet/LiveSPICE.git LiveSPICE
```
