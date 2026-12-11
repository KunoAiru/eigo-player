// Makes the English the app reads aloud (the word book's words, the idioms, and the sentences of
// 瞬間英作文 and シャドーイング) in a PC voice (GPT-SoVITS) and packs it into one ZIP,
// so a phone can import the speech and use the voice without the PC.
//   node tools/build_speech_pack.mjs <voice id> [--book ../toefl3800] [--out ../<name>_voice.zip]
// Texts added later (マイ単語, pasted sentences) can be packed alone into a small ZIP; importing it adds them:
//   node tools/build_speech_pack.mjs <voice id> --only-extra --extra my-words-2026-12-11.json [--extra lines.txt]
// (--extra takes the app's マイ単語 backup, or a .txt with one English text per line.)
// Needs voices/voices.json (see voices.mjs). Speech already made is reused from voices/cache.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { voiceConfig, speechWav, speechText, VOICES_DIR } from '../voices.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const voiceId = args.find((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--'));

const cfg = await voiceConfig();
const v = cfg?.voices.find((x) => x.id === voiceId);
if (!v) {
  console.error(`使い方: node tools/build_speech_pack.mjs <声の id>\n声: ${(cfg?.voices || []).map((x) => x.id).join(', ') || '（voices/voices.json がありません）'}`);
  process.exit(1);
}
const bookDir = path.resolve(ROOT, opt('--book', '../toefl3800'));
const onlyExtra = args.includes('--only-extra');
const extraFiles = args.filter((a, i) => args[i - 1] === '--extra');
const out = path.resolve(ROOT, opt('--out', `../${v.name.replace(/[\\/:*?"<>|\s]+/g, '_')}_voice${onlyExtra ? '_extra' : ''}.zip`));

/* ---- every text the app speaks (the exact strings it passes to speak()) ---- */
const readJson = async (f) => JSON.parse(await fsp.readFile(f, 'utf8'));
const texts = new Set(onlyExtra ? [] : ['Practice makes perfect. Let\'s keep going!']);
// examples: also the example sentences (マイ単語's). The word book's examples are left out (not wanted).
const addDeck = (d, { examples = false } = {}) => {
  for (const w of d?.words || []) {
    if (w.word) texts.add(w.word);
    if (examples) for (const x of w.examples || []) if (x.en) texts.add(x.en);
  }
};
for (const f of extraFiles) {
  const raw = await fsp.readFile(path.resolve(f), 'utf8');
  if (/\.json$/i.test(f)) {
    const d = JSON.parse(raw);
    // マイ単語 backup: [{word, exEn}] — spoken as the word and its example, like the word book.
    addDeck({ words: (Array.isArray(d) ? d : d.words || []).map((r) => ({ word: String(r.word || '').trim(), examples: r.exEn ? [{ en: String(r.exEn).trim() }] : [] })) }, { examples: true });
  } else {
    for (const line of raw.split(/\r?\n/)) if (line.trim()) texts.add(line.trim());
  }
}
const sentences = onlyExtra ? [] : (await readJson(path.join(ROOT, 'public/sentences.json'))).items;
if (!onlyExtra) {
  // The words of the word book and the idioms (without the word book's example sentences).
  addDeck(await readJson(path.join(bookDir, 'vocab.json')).catch(() => (console.warn(`単語帳なし: ${bookDir}`), null)));
  addDeck(await readJson(path.join(ROOT, 'public/idioms.json')));
}
// The sentences themselves only: a word tapped in one (the word popup's 🔊) is left out (not wanted);
// it is still in the voice when it is also a word of the word book or an idiom.
for (const s of sentences) texts.add(s.e);
const list = [...texts].filter((t) => speechText(t));
console.log(`${v.name}: ${list.length} 件の英文 → ${out}`);

/* ---- make the speech (cached) and turn it into small mp3 files ---- */
const ffmpeg = [path.join(cfg.dir, 'ffmpeg.exe'), path.join(cfg.dir, 'runtime', 'ffmpeg.exe')].find((f) => fs.existsSync(f)) || 'ffmpeg';
const mp3Dir = path.join(VOICES_DIR, 'cache', v.id, v.rev, 'mp3');
await fsp.mkdir(mp3Dir, { recursive: true });
const toMp3 = (wav, file) => new Promise((resolve, reject) => {
  const p = spawn(ffmpeg, ['-y', '-loglevel', 'error', '-i', 'pipe:0', '-ac', '1', '-ar', '24000', '-b:a', '48k', file], { stdio: ['pipe', 'ignore', 'inherit'] });
  p.on('error', reject);
  p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg ${code}`))));
  p.stdin.end(wav);
});

const started = Date.now();
const entries = [];  // {name, text, file}
let failed = 0;
const pending = [];
for (const [i, text] of list.entries()) {
  // Named by voice and text, so packs picked together (A and B, or a pack and its extra pack) never clash.
  const hash = createHash('sha1').update(speechText(text)).digest('hex');
  const name = `${v.id}-${hash.slice(0, 16)}.mp3`;
  const file = path.join(mp3Dir, `${hash}.mp3`);
  try {
    if (fs.existsSync(file)) { entries.push({ name, text, file }); continue; }
    const wav = await speechWav(cfg, v, text);
    pending.push(toMp3(wav, file).then(() => entries.push({ name, text, file }), (err) => { failed++; console.warn(`mp3 にできません: ${text} (${err.message})`); }));
    if (pending.length >= os.cpus().length) await Promise.all(pending.splice(0));
  } catch (err) {
    failed++;
    console.warn(`作れませんでした: ${text} (${err.message})`);
  }
  if ((i + 1) % 50 === 0 || i + 1 === list.length) {
    const sec = (Date.now() - started) / 1000;
    const left = Math.round((sec / (i + 1)) * (list.length - i - 1) / 60);
    process.stdout.write(`\r  ${i + 1} / ${list.length}（残り約 ${left} 分）   `);
  }
}
await Promise.all(pending);
entries.sort((a, b) => a.name.localeCompare(b.name));
console.log(`\n  できた: ${entries.length} 件、失敗: ${failed} 件`);

/* ---- write the ZIP (stored, so the phone slices files straight out of it) ---- */
const CRC = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
const crc32 = (buf) => { let c = -1; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; };
const manifest = Buffer.from(JSON.stringify({
  type: 'speech-pack', version: 1,
  voice: { id: v.id, name: v.name, rev: v.rev },
  files: Object.fromEntries(entries.map((e) => [e.name, e.text])),
}));
const fd = fs.openSync(out + '.part', 'w');
let offset = 0;
const central = [];
const put = (name, data) => {
  const nameBuf = Buffer.from(name, 'utf8');
  const crc = crc32(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x800, 6);
  local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  fs.writeSync(fd, local); fs.writeSync(fd, nameBuf); fs.writeSync(fd, data);
  const c = Buffer.alloc(46);
  c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x800, 8);
  c.writeUInt32LE(crc, 16); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(data.length, 24);
  c.writeUInt16LE(nameBuf.length, 28); c.writeUInt32LE(offset, 42);
  central.push(c, nameBuf);
  offset += 30 + nameBuf.length + data.length;
};
put('speech-pack.json', manifest);
for (const e of entries) put(e.name, await fsp.readFile(e.file));
const cd = Buffer.concat(central);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length + 1, 8); end.writeUInt16LE(entries.length + 1, 10);
end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
fs.writeSync(fd, cd); fs.writeSync(fd, end); fs.closeSync(fd);
await fsp.rename(out + '.part', out);
console.log(`  ZIP: ${out}（${Math.round((offset + cd.length) / 1048576)} MB）`);
console.log('  スマホのアプリで メニュー →「ファイルを選ぶ」でこの ZIP を選ぶと、この声が使えるようになります。');
process.exit(0);  // also stops GPT-SoVITS started for this run (voices.mjs kills it on exit)
