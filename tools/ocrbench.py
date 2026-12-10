"""Compare small handwriting-to-LaTeX models on the user's handwriting. Usage: ocrbench.py <out.json> <images...>"""
# Models: screen2tex-student (+ -104m) from Hugging Face wei2hu0/, handwriter v5 from github.com/windwerfer/handwritten-math-latex releases.
import json, sys, time
from pathlib import Path
import numpy as np
import onnxruntime as ort
from PIL import Image, ImageOps

S = Path(__import__('os').environ.get('OCR_MODELS', 'models-ocr'))  # folder with s2t/, s2t104/, hw/x/handwriter-v5-fp16/
so = ort.SessionOptions(); so.intra_op_num_threads = 4
sess = lambda p: ort.InferenceSession(str(p), so, providers=['CPUExecutionProvider'])

# ---------------------------------------------------------------- screen2tex student (per its model card)
class Screen2Tex:
    def __init__(self, sub='s2t', name='screen2tex', layers=4, heads=6):
        self.name, self.L, self.H = name, layers, heads
        d = S / sub
        self.enc, self.dec = sess(d / 'encoder.int8.onnx'), sess(d / 'decoder.int8.onnx')
        self.vocab = json.loads((d / 'vocab.json').read_text())
        if isinstance(self.vocab, dict): self.vocab = self.vocab['tokens']
        self.dec_inputs = [i.name for i in self.dec.get_inputs()]

    def prep(self, im):
        a = np.asarray(im.convert('RGB'), dtype=np.float64)
        g = 0.299 * a[..., 0] + 0.587 * a[..., 1] + 0.114 * a[..., 2]
        border = np.concatenate([g[0], g[-1], g[:, 0], g[:, -1]]); bg = float(np.median(border))
        H, W = g.shape
        hb, wb = H // 4, W // 4
        blk = g[:hb * 4, :wb * 4].reshape(hb, 4, wb, 4)
        diff = np.abs(blk - bg)
        ink = (diff.mean(axis=(1, 3)) > 16) | (diff.max(axis=(1, 3)) > 48)
        ys, xs = np.nonzero(ink)
        if len(ys):
            y0, y1, x0, x1 = ys.min() * 4, (ys.max() + 1) * 4, xs.min() * 4, (xs.max() + 1) * 4
            m = int(0.1 * min(y1 - y0, x1 - x0) + 2)
            y0, x0, y1, x1 = max(0, y0 - m), max(0, x0 - m), min(H, y1 + m), min(W, x1 + m)
            g = g[y0:y1, x0:x1]
        gi = Image.fromarray(np.clip(np.round(g), 0, 255).astype(np.uint8), 'L')
        w, h = gi.size
        s = min((80000 / (w * h)) ** 0.5, 3.0)
        if h * s < 32: s = 32 / h
        if w * s > 1600: s = 1600 / w
        gi = gi.resize((max(1, round(w * s)), max(1, round(h * s))), Image.BILINEAR)
        w, h = gi.size
        W2, H2 = -(-w // 16) * 16, -(-h // 16) * 16
        canvas = Image.new('L', (W2, H2), int(round(bg))); canvas.paste(gi, (0, 0))
        x = np.asarray(canvas, dtype=np.float32) / 127.5 - 1
        return x[None, None]

    def run(self, im):
        enc = self.enc.run(None, {'img': self.prep(im)})
        names = [o.name for o in self.enc.get_outputs()]
        cross = dict(zip(names, enc))
        L = self.L
        past = {f'past_{kv}{i}': np.zeros((1, self.H, 0, 64), np.float32) for i in range(L) for kv in 'kv'}
        ids, out = [1], []
        nxt = 1
        for _ in range(1023):
            feed = {'ids': np.array([[nxt]], np.int64), **past, **cross}
            feed = {k: v for k, v in feed.items() if k in self.dec_inputs}
            res = dict(zip([o.name for o in self.dec.get_outputs()], self.dec.run(None, feed)))
            nxt = int(res['logits'][0, -1].argmax())
            if nxt == 2: break
            out.append(nxt)
            past = {f'past_{kv}{i}': res[f'present_{kv}{i}'] for i in range(L) for kv in 'kv'}
        return self.detok(out)

    def detok(self, ids):
        toks = [self.vocab[i] for i in ids]
        bs, s = bytearray(), ''
        def flush():
            nonlocal bs, s
            if bs: s += bs.decode('utf-8', 'replace'); bs = bytearray()
        for t in toks:
            if t.startswith('<0x') and t.endswith('>'): bs.append(int(t[3:-1], 16)); continue
            flush()
            t = ' ' if t == '<sp>' else t
            # a space between a control word and a following token that starts with a letter
            import re
            if re.search(r'\\[A-Za-z]+$', s) and t[:1].isalpha(): s += ' '
            s += t
        flush()
        return s.strip()

# ---------------------------------------------------------------- handwriter v5 (Texo fine-tune, per its repo)
class Handwriter:
    name = 'handwriter-v5'
    MEAN, STD = 0.7931, 0.1738
    def __init__(self):
        d = S / 'hw/x/handwriter-v5-fp16'
        self.enc, self.dec = sess(d / 'encoder_fp16.onnx'), sess(d / 'decoder_fp16.onnx')
        vocab = json.loads((d / 'tokenizer.json').read_text())['model']['vocab']
        self.inv = {v: k for k, v in vocab.items()}

    def prep(self, im, size=384):
        im = im.convert('RGB')
        a = np.asarray(im.convert('L'), dtype=np.float32)
        lo, hi = a.min(), a.max()
        if hi > lo:
            ys, xs = np.nonzero(((a - lo) / (hi - lo) * 255) < 200)
            im = im.crop((xs.min(), ys.min(), xs.max() + 1, ys.max() + 1))
        r = min(size / im.width, size / im.height)
        im = im.resize((max(1, round(im.width * r)), max(1, round(im.height * r))), Image.BICUBIC)
        dw, dh = size - im.width, size - im.height
        im = ImageOps.expand(im, (dw // 2, dh // 2, dw - dw // 2, dh - dh // 2), fill=0)
        x = (np.asarray(im.convert('L'), dtype=np.float32) / 255.0 - self.MEAN) / self.STD
        return np.repeat(x[None, None], 3, axis=1)

    def run(self, im):
        h = self.enc.run(None, {'pixel_values': self.prep(im)})[0]
        ids = np.zeros((1, 1), np.int64)
        for _ in range(255):
            logits = self.dec.run(None, {'input_ids': ids, 'encoder_hidden_states': h})[0]
            n = int(logits[0, -1].argmax())
            if n == 2: break
            ids = np.concatenate([ids, [[n]]], 1)
        return ' '.join(self.inv[int(i)] for i in ids[0, 1:])

if __name__ == '__main__':
    import os
    models = [Screen2Tex('s2t104', 'screen2tex-104m', 8, 10)] if os.environ.get('ONLY104') else [Screen2Tex(), Handwriter()]
    results = {}
    for p in sys.argv[2:]:
        im = Image.open(p)
        for m in models:
            m.run(im)  # warm-up
            t = time.perf_counter(); out = m.run(im); ms = (time.perf_counter() - t) * 1000
            results.setdefault(Path(p).name, {})[m.name] = {'out': out, 'ms': round(ms)}
            print(f'{Path(p).name:22} {m.name:14} {ms:6.0f} ms  {out}')
    json.dump(results, open(sys.argv[1], 'w'), indent=1)
