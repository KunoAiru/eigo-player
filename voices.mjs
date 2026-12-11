// Voices trained on this PC with GPT-SoVITS: used by server.mjs (/api/tts) and tools/build_speech_pack.mjs.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// Voices trained on this PC with GPT-SoVITS, listed in voices/voices.json (never in the repo):
//   { "gptSovitsDir": "C:/Users/me/GPT-SoVITS", "port": 9880,
//     "voices": [{ "id": "a", "name": "…", "gpt": "….ckpt", "sovits": "….pth", "refAudio": "….wav", "refText": "…" }] }
// Paths may be relative to gptSovitsDir. Speech is made by GPT-SoVITS's api_v2.py (started here when
// needed) and kept in voices/cache, so each word or sentence is made only once.
const HERE = path.dirname(fileURLToPath(import.meta.url));
export const VOICES_DIR = path.join(HERE, 'voices');
const VOICES_FILE = path.join(VOICES_DIR, 'voices.json');

export async function voiceConfig() {
  let cfg;
  try { cfg = JSON.parse(await fsp.readFile(VOICES_FILE, 'utf8')); } catch { return null; }
  const dir = path.resolve(cfg.gptSovitsDir || '');
  const abs = (p) => path.resolve(dir, p || '');
  const voices = [];
  for (const v of cfg.voices || []) {
    if (!/^[\w-]{1,40}$/.test(v.id || '')) continue;
    const st = await fsp.stat(abs(v.sovits)).catch(() => null);
    if (!st) continue;
    // The speech changes with the weights and the reference clip, so all of them key the cache.
    const ref = await fsp.stat(abs(v.refAudio)).catch(() => null);
    const rev = createHash('sha1').update(JSON.stringify([st.mtimeMs, v.gpt, ref?.mtimeMs, ref?.size, v.refText, v.speed]))
      .digest('hex').slice(0, 10);
    voices.push({ ...v, gpt: abs(v.gpt), sovits: abs(v.sovits), refAudio: abs(v.refAudio), rev });
  }
  return { dir, port: Number(cfg.port) || 9880, voices };
}

let engine = null;   // Promise of the api_v2 base URL, while it is running
let loaded = {};     // weights loaded in api_v2 now
let ttsQueue = Promise.resolve();

const engineUp = (base) => fetch(`${base}/tts`, { signal: AbortSignal.timeout(2000) }).then(() => true, () => false);

export function startEngine(cfg) {
  const base = `http://127.0.0.1:${cfg.port}`;
  engine ??= (async () => {
    if (await engineUp(base)) return base;
    const py = path.join(cfg.dir, 'runtime', 'python.exe');
    const log = fs.openSync(path.join(VOICES_DIR, 'gpt-sovits.log'), 'a');
    const child = spawn(fs.existsSync(py) ? py : 'python', ['api_v2.py', '-a', '127.0.0.1', '-p', String(cfg.port), '-c', 'GPT_SoVITS/configs/tts_infer.yaml'],
      { cwd: cfg.dir, stdio: ['ignore', log, log], windowsHide: true });
    child.on('exit', () => { engine = null; loaded = {}; });
    process.on('exit', () => child.kill());
    for (let i = 0; i < 180; i++) {
      if (child.exitCode !== null) break;
      if (await engineUp(base)) return base;
      await new Promise((r) => setTimeout(r, 1000));
    }
    child.kill();
    throw new Error('GPT-SoVITS が起動しませんでした（voices/gpt-sovits.log を確認）');
  })();
  engine.catch(() => { engine = null; });
  return engine;
}

async function makeSpeech(cfg, v, text) {
  const base = await startEngine(cfg);
  const get = async (url) => {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`GPT-SoVITS ${r.status} ${(await r.text().catch(() => '')).slice(0, 200)}`);
    return r;
  };
  for (const kind of ['gpt', 'sovits']) {
    if (loaded[kind] === v[kind]) continue;
    await get(`${base}/set_${kind}_weights?weights_path=${encodeURIComponent(v[kind])}`);
    loaded[kind] = v[kind];
  }
  const r = await fetch(`${base}/tts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text, text_lang: 'en', ref_audio_path: v.refAudio, prompt_text: v.refText || '', prompt_lang: 'en',
      text_split_method: 'cut5', batch_size: 1, media_type: 'wav', streaming_mode: false,
      speed_factor: Number(v.speed) || 1, top_k: 15, top_p: 1, temperature: 1, seed: 1234,
    }),
  });
  if (!r.ok) throw new Error(`GPT-SoVITS ${r.status} ${(await r.text().catch(() => '')).slice(0, 200)}`);
  return Buffer.from(await r.arrayBuffer());
}

/** Normalizes text the way the cache keys it. */
export const speechText = (text) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, 600);

/** The WAV of `text` in voice v: from voices/cache, or made now (one at a time: the GPU holds one voice). */
export async function speechWav(cfg, v, text) {
  text = speechText(text);
  const file = path.join(VOICES_DIR, 'cache', v.id, v.rev, `${createHash('sha1').update(text).digest('hex')}.wav`);
  const hit = await fsp.readFile(file).catch(() => null);
  if (hit) return hit;
  const job = ttsQueue.then(() => makeSpeech(cfg, v, text));
  ttsQueue = job.catch(() => {});
  const wav = await job;
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, wav);
  return wav;
}
