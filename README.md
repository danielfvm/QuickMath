# QuickMath

**Handwritten math on an infinite whiteboard, solved in your browser.**

Write a formula with a pen, mouse or finger, select it and get its exact solution with every step, or its LaTeX to copy. Everything runs on your device: the handwriting model, the calculator and the optional AI assistant. Nothing is uploaded.

**Try it: [danielfvm.github.io/QuickMath](https://danielfvm.github.io/QuickMath/)** · Source: [github.com/danielfvm/QuickMath](https://github.com/danielfvm/QuickMath)

## What it does

- **An infinite whiteboard** with pen, highlighter, eraser, selection, pan and zoom, undo and redo. Scribble over writing to erase it. Works with a mouse, a stylus (with pressure) and touch.
- **Solve** a selected formula. A small model reads your handwriting into LaTeX, and you can correct it (**Fix**) if it misread something. Then a real calculator works the problem out exactly and shows the steps:
  - integrals: antiderivative, then the limits;
  - linear and quadratic equations, solved by hand;
  - derivatives, including partial derivatives, with the rule used (sum, product, quotient, chain);
  - values with √, sin/cos/tan, ln/log, eˣ, sums, limits;
  - several lines of work: `f(x,y) = …`, `f_x = …` is checked, `f_y = ?` is computed.
- **LaTeX** of a selection, with a live preview, and **Copy** as plain TeX, `$…$` or `$$…$$`.
- **Ask** a question about a selection, or have the steps **explained in words**, by an optional AI assistant that also runs in the browser. Its answers are checked against the calculator, and a mistake is flagged.
- **Work together**: share a link and draw on the same board with others, live, peer to peer.

## How it works

| Part | What | Size | Runs on |
|---|---|---|---|
| Handwriting reader (default) | [screen2tex 104M](https://huggingface.co/wei2hu0/screen2tex-student-104m), with [screen2tex 21M](https://huggingface.co/wei2hu0/screen2tex-student) as an option | 170 MB / 51 MB | [ONNX Runtime Web](https://onnxruntime.ai/) (WebAssembly) in a worker |
| Calculator | [CortexJS Compute Engine](https://cortexjs.io/compute-engine/) | 1.6 MB gzipped | a worker |
| AI assistant (optional, for Ask, explanations and follow-ups) | [MiniCPM-OCR 1.0](https://huggingface.co/openbmb/MiniCPM-OCR-1.0-gguf) (GGUF) | 1.4 GB | [wllama](https://github.com/ngxson/wllama) (llama.cpp) on WebGPU |
| Shared boards | [PeerJS](https://peerjs.com/) (WebRTC) | | browser to browser |

The models are downloaded from Hugging Face the first time they're needed and kept in browser storage, so later visits start quickly and also work offline. The assistant is only downloaded after you agree. **Settings → Delete** removes everything.

**Why a calculator?** Small language models can't do arithmetic reliably. MiniCPM guessed sin(0.7) ≈ 0.645, solved ∫₁⁵x²dx as 24, and never used a calculator tool even when told to. So in QuickMath the model only reads handwriting. The calculator owns the steps and the final answer, and AI text is always labelled as such.

**Several lines at once:** the readers read one formula per image. When the first read of a selection shows several lines of equations, QuickMath splits the strokes into lines and reads each one separately. The first read decides how many lines there are, so a fraction bar or integral limits are never split.

## Using it

| | |
|---|---|
| **Pen** `P`/`B` · **Highlighter** `H` · **Eraser** `E` · **Select** `V` | The highlighter is for your own notes; the models never see it. |
| **Pan**: hold `Space`, middle or right drag, or two fingers | **Zoom**: `Ctrl` + wheel or pinch · `0` resets |
| **Undo / Redo**: `Ctrl Z` / `Ctrl Shift Z` | The board is saved in the browser automatically. |
| **Solve** `S` · **LaTeX** `L` · **Ask** `Q` | These act on the selection. Click a result's thumbnail to jump back to its handwriting. |

**Scribble to erase:** a pen zigzag over writing erases the strokes it covers (`Ctrl Z` brings them back). A scribble over empty space stays as ink. You can turn this off in Settings.

**Work together:** click **Share** → **Start sharing** and send the link. Everyone can draw, erase and move strokes, and sees the others' strokes and pointers live. Undo only undoes your own changes. A guest's own board comes back when they leave. Each person solves with their own models.

## Run it locally

```bash
npm install
npm run dev          # http://localhost:5173
npm run build        # static site in dist/
```

**Browser:** a recent Chromium-based browser or Firefox. The AI assistant is much faster with WebGPU. On Linux, Chromium may need it enabled:

```bash
chromium --enable-features=Vulkan,UseSkiaRenderer,WebGPUService --enable-unsafe-webgpu --use-vulkan
```

Without a hardware WebGPU adapter the assistant runs on the CPU, which is slow at reading images (the top bar shows `CPU · slow`). The default reader doesn't need WebGPU.

**Hosting:** `dist/` is a static site that works on any host, at any path. Multithreaded WebAssembly needs cross-origin isolation (`Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`). Hosts that can't send those headers, like GitHub Pages, are covered by [coi-serviceworker](https://github.com/gzuidhof/coi-serviceworker), which adds them. A GitHub Actions workflow (`.github/workflows/pages.yml`) builds and deploys every push to `main`.

**Hosting the models yourself:** set **Settings → Reader location** to a folder with `s2t104/` and `s2t/` subfolders, and **Assistant location** to a folder with the `.gguf` files. The dev server serves local copies from `models-ocr/` at `/ocr-models/` and from `models/` at `/models/` (override with `QM_OCR_DIR` and `QM_MODEL_DIR`).

**Connection server for shared boards:** the public PeerJS server is used by default. To run your own, use `npm run peer` (port 9000, path `/quickmath`) and enter its URL under Settings.

## Tests

`e2e/` drives the real app in headless Chromium and draws with real pointer events. It uses local copies of the models (`models-ocr/`, `models/`):

```bash
npm run dev & npm run peer &
cd e2e && npm install
node tools.mjs && node e2e.mjs && node model.mjs && node collab.mjs   # screenshots in e2e/shots/
```

| Suite | What it checks |
|---|---|
| `tools.mjs` | tools, undo/redo, scribble-to-erase, zoom, the download prompt for the assistant, dark mode, phone layout |
| `e2e.mjs` | draws `3x + 5 = 20`, then LaTeX and the clipboard, Solve, and a follow-up question |
| `model.mjs` | draws ∫₁⁵ x² dx: reading, the calculator's steps, Fix, Ask, √17·sin(0.7), multi-line work, line splitting, switching readers, Stop, deleting stored models |
| `collab.mjs` | three browsers on one board: live strokes, pointers, undo, erasing, late joiners, leaving, the host stopping |

`tools/ocrbench.py <out.json> <images…>` compares the readers on your own handwriting samples.

## Code layout

```
src/board.ts         infinite canvas: camera, strokes, tools, selection, undo, export for the reader
src/scribble.ts      recognising a crossing-out scribble
src/reader.ts        handwriting reader (screen2tex) client; src/reader.worker.ts runs ONNX Runtime
src/lines.ts         splitting a selection into lines; src/imagelines.ts does it for plain images
src/calc.ts          calculator client and prompts; src/calc.worker.ts runs Compute Engine
src/engine.ts        AI assistant (wllama): loading, caching, WebGPU detection, streaming, stop
src/collab.ts        shared boards over PeerJS
src/render.ts        Markdown + KaTeX that tolerates half-streamed math, step splitting, LaTeX cleanup
src/main.ts          UI: toolbar, selection actions, result cards, settings, shortcuts
```

## Licenses of the models

QuickMath downloads the models from Hugging Face at runtime; none are included in this repository.

- **screen2tex** (the default reader) is licensed [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/): **non-commercial use only**.
- **MiniCPM-OCR 1.0** GGUF is licensed Apache-2.0.
- Libraries: wllama, ONNX Runtime Web, CortexJS Compute Engine, KaTeX, marked, perfect-freehand and PeerJS are MIT or Apache-2.0 licensed.
