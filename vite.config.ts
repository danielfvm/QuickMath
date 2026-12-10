import { defineConfig, type Connect } from 'vite';
import fs from 'node:fs';
import path from 'node:path';

// Optional local folder with the GGUF files, served at /models/* by the dev and preview servers
// (never copied into the build: the files are ~1.3–2 GB). By default the app downloads them
// from Hugging Face.
const MODEL_DIR = process.env.QM_MODEL_DIR ?? path.resolve('models');
// Local copies of the reader models (folders s2t104/, s2t/), served at /ocr-models/*.
// Optional: by default the app downloads them from Hugging Face.
const OCR_DIR = process.env.QM_OCR_DIR ?? path.resolve('models-ocr');

// SharedArrayBuffer (multi-threaded wasm) needs cross-origin isolation.
const isolation = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

const serveModels: Connect.NextHandleFunction = (req, res, next) => {
  const url = new URL(req.url ?? '/', 'http://x');
  const p = decodeURIComponent(url.pathname);
  let file: string;
  if (p.startsWith('/models/') && p.endsWith('.gguf')) file = path.join(MODEL_DIR, path.basename(p));
  else if (/^\/ocr-models\/[\w-]+\/[\w.-]+\.(onnx|json)$/.test(p)) file = path.join(OCR_DIR, ...p.split('/').slice(2));
  else return next();
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.statusCode = 404; return res.end(); }
    const headers: Record<string, string | number> = {
      ...isolation, 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache',
    };
    if (req.method === 'HEAD') { res.writeHead(200, { ...headers, 'Content-Length': st.size }); return res.end(); }
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '');
    if (m) {
      const start = +m[1], end = m[2] ? +m[2] : st.size - 1;
      res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
      fs.createReadStream(file, { start, end }).pipe(res);
    } else {
      res.writeHead(200, { ...headers, 'Content-Length': st.size });
      fs.createReadStream(file).pipe(res);
    }
  });
};

export default defineConfig({
  // relative paths: works at any URL, e.g. https://<user>.github.io/QuickMath/
  base: './',
  server: { headers: isolation },
  preview: { headers: isolation },
  optimizeDeps: { exclude: ['@wllama/wllama', 'onnxruntime-web'] },
  build: { target: 'es2022' },
  worker: { format: 'es' },
  plugins: [{
    name: 'quickmath-models',
    configureServer(s) { s.middlewares.use(serveModels); },
    configurePreviewServer(s) { s.middlewares.use(serveModels); },
  }],
});
