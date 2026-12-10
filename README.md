<h1 align="center">∫ QuickMath</h1>

<p align="center"><b>Handwritten math on an infinite whiteboard, solved step by step, right in your browser.</b></p>

<p align="center">
  <a href="https://danielfvm.github.io/QuickMath/"><b>Open QuickMath</b></a> ·
  <a href="https://github.com/danielfvm/QuickMath">Source on GitHub</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/hero-dark.png">
    <img src="docs/images/hero-light.png" alt="QuickMath: a handwritten integral on the whiteboard, and its solution worked out step by step in the results panel">
  </picture>
</p>

Write a formula with a mouse, pen or finger, select it, and press **Solve**. QuickMath reads your handwriting, works the problem out exactly, and shows every step so you can follow along and learn from it.

**Nothing leaves your device.** The handwriting model, the calculator and the optional AI assistant all run in your browser. There's no account, no server and no upload.

## Features

### ✍️ An infinite whiteboard

A pen with pressure, a highlighter for your own notes, an eraser, selection, copy and paste, pan, zoom, undo and redo. With a pen tablet, hold `Ctrl` and drag to zoom. Turn on **circle to select** in Settings to select writing by drawing a loop around it. It works with a mouse, a stylus or touch, and saves itself automatically. Light or dark: follow your system, or switch with the sun/moon button.

### 🧮 Exact answers, every step shown

A small model turns your handwriting into LaTeX. If it misreads a symbol, click **Fix** and correct it. Then a real computer algebra system works out the answer exactly, the way you would on paper:

- **Integrals:** the antiderivative first, then the limits.
- **Equations:** linear and quadratic, solved by hand.
- **Derivatives:** including partial derivatives, naming the rule used (sum, product, quotient, chain).
- **Values:** √, sin/cos/tan, ln/log, eˣ, sums and limits.

Language models are bad at arithmetic. So in QuickMath the calculator owns the answer, not an AI.

### 📝 Several lines of work at once

<img align="right" width="340" src="docs/images/lines.png" alt="A photo of three handwritten lines: the given line is checked and the missing partial derivative f_y is computed">

Select a whole exercise. QuickMath splits it into lines and reads each one. It **checks** the lines you've already worked out and **computes** what's left: an `f_y = ?` gets the answer it asks for.

Click a result's thumbnail to jump back to its handwriting on the board.

<br clear="right">

### 📋 LaTeX to copy

<img align="right" width="340" src="docs/images/latex.png" alt="The LaTeX of a handwritten integral, with a rendered preview and copy buttons">

Select a formula and press **LaTeX**. You get a live preview and editable source. **Copy** gives plain TeX, `$…$` or `$$…$$`, ready for your notes, paper or Overleaf.

<br clear="right">

### 🧽 Scribble to erase

<img align="right" width="340" src="docs/images/scribble.gif" alt="Scribbling over a line of handwriting erases it">

Cross something out the way you would on paper: scribble over it with the pen and it's gone. `Ctrl Z` brings it back. A scribble on empty space stays a drawing. You can turn this off in Settings.

<br clear="right">

### 👥 Work together

<p align="center"><img width="720" src="docs/images/together.png" alt="Two people on one board: Bob's pointer and the stroke he is drawing appear live on Ada's screen"></p>

Click **Share** and send the link. Everyone on the board draws, erases and moves strokes, and sees the others' pointers and strokes live as they're drawn. It's peer to peer over WebRTC: your drawings go straight from browser to browser.

### 💬 Ask the AI assistant (optional)

Ask a question about a selection (the assistant sees your drawing, so diagrams and labels count), have the steps **explained in words**, or ask a follow-up ("why step 2?"). The assistant is a 1.4 GB vision model that runs on your GPU with WebGPU. It's only downloaded once you ask for it. Its answers are labelled as AI and checked against the calculator, and any mismatch is flagged.

### ⌨️ Shortcuts

| Draw | | Act on the selection | |
|---|---|---|---|
| `P` / `B` | Pen | `S` | Solve |
| `H` | Highlighter | `L` | LaTeX |
| `E` | Eraser | `Q` | Ask |
| `V` | Select | `Ctrl C` / `Ctrl X` / `Ctrl V` | Copy, cut, paste (also between tabs) |
| `Space` + drag | Pan | `Del` | Delete |
| `Ctrl` + wheel or drag | Zoom (`0` resets) | `Ctrl Z` / `Ctrl Shift Z` | Undo / redo |

## How it works

| | | Runs on |
|---|---|---|
| **Reading handwriting** | [screen2tex 104M](https://huggingface.co/wei2hu0/screen2tex-student-104m) (170 MB). Choose [21M](https://huggingface.co/wei2hu0/screen2tex-student) (51 MB) or MiniCPM-OCR in Settings. | [ONNX Runtime Web](https://onnxruntime.ai/) |
| **Solving** | [CortexJS Compute Engine](https://cortexjs.io/compute-engine/) | JavaScript, in a worker |
| **AI assistant** | [MiniCPM-OCR 1.0](https://huggingface.co/openbmb/MiniCPM-OCR-1.0-gguf) (1.4 GB) | [wllama](https://github.com/ngxson/wllama) (llama.cpp) on WebGPU |
| **Shared boards** | [PeerJS](https://peerjs.com/) | WebRTC, browser to browser |

The models download from Hugging Face the first time they're needed and stay in your browser's storage. **Settings → Delete** removes them.

## Run it yourself

```bash
npm install
npm run dev      # http://localhost:5173
npm run build    # a static site in dist/
```

`dist/` works on any static host, at any path. Multithreaded WebAssembly needs cross-origin isolation. Hosts that can't send the headers for it, like GitHub Pages, are covered by the bundled [coi-serviceworker](https://github.com/gzuidhof/coi-serviceworker). Every push to `main` deploys to GitHub Pages through `.github/workflows/pages.yml`.

The model locations and the connection server for shared boards can be changed in Settings, to host everything yourself.

## Licenses of the models

QuickMath downloads the models at runtime; none are part of this repository.

- **screen2tex** (the default handwriting reader) is licensed [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/): **non-commercial use only**.
- **MiniCPM-OCR 1.0** GGUF is licensed Apache-2.0.
