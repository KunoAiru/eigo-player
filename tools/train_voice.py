"""Trains a GPT-SoVITS (v2Pro) voice from recordings of one speaker and registers it in voices/voices.json.

    py tools/train_voice.py <id> <name> <audio files...> [--gsv C:/Users/me/GPT-SoVITS]
    e.g. py tools/train_voice.py a "A" voices/raw/A_*.mp3

Steps (each is skipped when its output already exists, so a stopped run continues where it stopped):
  slice the recordings at pauses -> transcribe them (faster-whisper large-v3, English) -> drop clips that
  are too short / too long / have no text -> features (text, HuBERT, speaker vector, semantic tokens) ->
  train SoVITS -> train GPT -> pick the GPT weights and reference clip that Whisper understands best ->
  add the voice to voices/voices.json.
The work files go to <GPT-SoVITS>/logs/<id>_work and the weights to its SoVITS_weights_v2Pro / GPT_weights_v2Pro.
Runs GPT-SoVITS's own scripts with its bundled Python (runtime/python.exe).
"""
import argparse
import glob
import json
import os
import shutil
import subprocess
import sys
import wave

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
VOICES_DIR = os.path.join(ROOT, "voices")
VERSION = "v2Pro"
PRETRAINED_GPT = "GPT_SoVITS/pretrained_models/s1v3.ckpt"

ap = argparse.ArgumentParser()
ap.add_argument("id")
ap.add_argument("name")
ap.add_argument("audio", nargs="+")
ap.add_argument("--gsv", default=os.path.expanduser("~/GPT-SoVITS"))
ap.add_argument("--sovits-epochs", type=int, default=12)
ap.add_argument("--gpt-epochs", type=int, default=15)
ap.add_argument("--batch", type=int, default=6)
args = ap.parse_args()

GSV = os.path.abspath(args.gsv)
PY = os.path.join(GSV, "runtime", "python.exe")
if not os.path.exists(PY):
    PY = sys.executable
FFMPEG = os.path.join(GSV, "runtime", "ffmpeg.exe")
exp = f"{args.id}_voice"
work = os.path.join(GSV, "logs", f"{args.id}_work")
exp_dir = os.path.join(GSV, "logs", exp)
src_dir = os.path.join(work, "src")
slice_dir = os.path.join(work, "sliced")
asr_list = os.path.join(work, "asr", "sliced.list")
clean_list = os.path.join(work, "train.list")
os.makedirs(work, exist_ok=True)
os.makedirs(exp_dir, exist_ok=True)


def run(cmd, env=None):
    print(">", " ".join(cmd), flush=True)
    e = dict(os.environ, **(env or {}))
    e.setdefault("PYTHONIOENCODING", "utf-8")
    subprocess.run(cmd, cwd=GSV, env=e, check=True)


def seconds(path):
    with wave.open(path) as w:
        return w.getnframes() / w.getframerate()


# ---- 1. recordings -> mono wav -> clips cut at pauses ----
if not glob.glob(os.path.join(slice_dir, "*.wav")):
    os.makedirs(src_dir, exist_ok=True)
    for i, f in enumerate(args.audio):
        run([FFMPEG, "-y", "-loglevel", "error", "-i", os.path.abspath(f), "-ac", "1", "-ar", "32000",
             os.path.join(src_dir, f"{args.id}{i + 1:02d}.wav")])
    # threshold, min_length, min_interval, hop_size, max_sil_kept, _max, alpha, i_part, all_part
    run([PY, "-s", "tools/slice_audio.py", src_dir, slice_dir, "-34", "4000", "300", "10", "500", "0.9", "0.25", "0", "1"])
    # Fast talk leaves long clips: cut those again at shorter, quieter pauses (rounds get stricter).
    for threshold, interval in (("-30", "150"), ("-26", "100")):
        long = [f for f in glob.glob(os.path.join(slice_dir, "*.wav")) if seconds(f) > 15]
        if not long:
            break
        resl = os.path.join(work, "resliced")
        shutil.rmtree(resl, ignore_errors=True)
        os.makedirs(resl)
        for f in long:
            shutil.move(f, os.path.join(resl, os.path.basename(f)))
        run([PY, "-s", "tools/slice_audio.py", resl, slice_dir, threshold, "3000", interval, "10", "300", "0.9", "0.25", "0", "1"])
        shutil.rmtree(resl)

# ---- 2. transcribe ----
if not os.path.exists(asr_list):
    try:
        run([PY, "-s", "tools/asr/fasterwhisper_asr.py", "-i", slice_dir, "-o", os.path.dirname(asr_list),
             "-s", "large-v3", "-l", "en", "-p", "float16"])
    except subprocess.CalledProcessError:
        # faster-whisper (CTranslate2) can crash on exit on Windows after the list is written.
        if not os.path.exists(asr_list):
            raise

# ---- 3. keep clips GPT-SoVITS learns well from ----
if not os.path.exists(clean_list):
    kept, total = [], 0.0
    for line in open(asr_list, encoding="utf-8").read().splitlines():
        parts = line.split("|", 3)
        if len(parts) != 4:
            continue
        path, _, lang, text = parts
        text = " ".join(text.split())
        sec = seconds(path)
        if lang != "EN" or not text or not (1.5 <= sec <= 16) or not any(c.isalpha() for c in text):
            continue
        # Whisper lost track (lower-case run-on words with no punctuation): the text would not match the audio.
        if text[:1].islower() or (len(text.split()) > 6 and not any(c in text for c in ".!?,")):
            continue
        kept.append(f"{path}|{exp}|en|{text}")
        total += sec
    open(clean_list, "w", encoding="utf-8").write("\n".join(kept) + "\n")
    print(f"学習に使うクリップ: {len(kept)} 本、{total / 60:.1f} 分", flush=True)

# ---- 4. features ----
base_env = {
    "inp_text": clean_list, "inp_wav_dir": "", "exp_name": exp, "opt_dir": exp_dir,
    "i_part": "0", "all_parts": "1", "_CUDA_VISIBLE_DEVICES": "0", "is_half": "True", "version": VERSION,
    "bert_pretrained_dir": "GPT_SoVITS/pretrained_models/chinese-roberta-wwm-ext-large",
    "cnhubert_base_dir": "GPT_SoVITS/pretrained_models/chinese-hubert-base",
    "sv_path": "GPT_SoVITS/pretrained_models/sv/pretrained_eres2netv2w24s4ep4.ckpt",
    "pretrained_s2G": f"GPT_SoVITS/pretrained_models/v2Pro/s2G{VERSION}.pth",
    "s2config_path": f"GPT_SoVITS/configs/s2{VERSION}.json",
}
name2text = os.path.join(exp_dir, "2-name2text.txt")
if not os.path.exists(name2text):
    run([PY, "-s", "GPT_SoVITS/prepare_datasets/1-get-text.py"], base_env)
    os.replace(os.path.join(exp_dir, "2-name2text-0.txt"), name2text)
if not os.path.isdir(os.path.join(exp_dir, "5-wav32k")):
    run([PY, "-s", "GPT_SoVITS/prepare_datasets/2-get-hubert-wav32k.py"], base_env)
if not os.path.isdir(os.path.join(exp_dir, "7-sv_cn")) or not os.listdir(os.path.join(exp_dir, "7-sv_cn")):
    run([PY, "-s", "GPT_SoVITS/prepare_datasets/2-get-sv.py"], base_env)
semantic = os.path.join(exp_dir, "6-name2semantic.tsv")
if not os.path.exists(semantic):
    run([PY, "-s", "GPT_SoVITS/prepare_datasets/3-get-semantic.py"], base_env)
    part = os.path.join(exp_dir, "6-name2semantic-0.tsv")
    rows = open(part, encoding="utf-8").read().strip("\n")
    open(semantic, "w", encoding="utf-8").write("item_name\tsemantic_audio\n" + rows + "\n")
    os.remove(part)

# ---- 5. train SoVITS ----
sovits_root = os.path.join(GSV, f"SoVITS_weights_{VERSION}")
gpt_root = os.path.join(GSV, f"GPT_weights_{VERSION}")
tmp = os.path.join(GSV, "TEMP")
os.makedirs(tmp, exist_ok=True)


def latest(root, prefix):
    files = [f for f in glob.glob(os.path.join(root, prefix + "*")) if os.path.isfile(f)]
    return max(files, key=os.path.getmtime) if files else None


sovits = latest(sovits_root, f"{exp}_e{args.sovits_epochs}_")
if not sovits:
    cfg = json.load(open(os.path.join(GSV, f"GPT_SoVITS/configs/s2{VERSION}.json"), encoding="utf-8"))
    cfg["train"].update({
        "batch_size": args.batch, "epochs": args.sovits_epochs, "text_low_lr_rate": 0.4,
        "pretrained_s2G": f"GPT_SoVITS/pretrained_models/v2Pro/s2G{VERSION}.pth",
        "pretrained_s2D": f"GPT_SoVITS/pretrained_models/v2Pro/s2D{VERSION}.pth",
        "if_save_latest": True, "if_save_every_weights": True, "save_every_epoch": args.sovits_epochs,
        "gpu_numbers": "0", "grad_ckpt": False, "lora_rank": 32,
    })
    cfg["model"]["version"] = VERSION
    cfg["data"]["exp_dir"] = cfg["s2_ckpt_dir"] = f"logs/{exp}"
    cfg["save_weight_dir"] = f"SoVITS_weights_{VERSION}"
    cfg["name"] = exp
    cfg["version"] = VERSION
    os.makedirs(os.path.join(exp_dir, f"logs_s2_{VERSION}"), exist_ok=True)
    path = os.path.join(tmp, f"tmp_s2_{args.id}.json")
    json.dump(cfg, open(path, "w", encoding="utf-8"))
    run([PY, "-s", "GPT_SoVITS/s2_train.py", "--config", path])
    sovits = latest(sovits_root, f"{exp}_e{args.sovits_epochs}_")
    if not sovits:
        sys.exit("SoVITS の学習結果が見つかりません")

# ---- 6. train GPT (kept every 3 epochs: the best one is picked below) ----
gpt = latest(gpt_root, f"{exp}-e{args.gpt_epochs}.")
if not gpt:
    import yaml  # GPT-SoVITS's runtime has it; this script is run with that Python too
    cfg = yaml.safe_load(open(os.path.join(GSV, "GPT_SoVITS/configs/s1longer-v2.yaml"), encoding="utf-8"))
    cfg["train"].update({
        "batch_size": args.batch, "epochs": args.gpt_epochs, "save_every_n_epoch": 3,
        "if_save_every_weights": True, "if_save_latest": True, "if_dpo": False,
        "half_weights_save_dir": f"GPT_weights_{VERSION}", "exp_name": exp,
    })
    cfg["pretrained_s1"] = PRETRAINED_GPT
    cfg["train_semantic_path"] = f"logs/{exp}/6-name2semantic.tsv"
    cfg["train_phoneme_path"] = f"logs/{exp}/2-name2text.txt"
    cfg["output_dir"] = f"logs/{exp}/logs_s1_{VERSION}"
    path = os.path.join(tmp, f"tmp_s1_{args.id}.yaml")
    yaml.dump(cfg, open(path, "w", encoding="utf-8"), default_flow_style=False)
    run([PY, "-s", "GPT_SoVITS/s1_train.py", "--config_file", path], {"_CUDA_VISIBLE_DEVICES": "0", "hz": "25hz"})
    gpt = latest(gpt_root, f"{exp}-e{args.gpt_epochs}.")
    if not gpt:
        sys.exit("GPT の学習結果が見つかりません")

# ---- 7. pick the GPT weights and reference clip that speak most clearly ----
# Each pair reads test words and sentences; Whisper listens back and the word error rate decides.
# The GPT trained on a small or messy recording can mumble short words, so the pretrained GPT competes too
# (it keeps the voice from SoVITS and the reference, but less of the speaker's way of talking).
eval_file = os.path.join(VOICES_DIR, f"{args.id}_eval.json")
if os.path.exists(eval_file):
    best = json.load(open(eval_file, encoding="utf-8"))[0]
else:
    import re
    import time
    import requests
    import torch
    from faster_whisper import WhisperModel

    items, vecs = [], []
    for line in open(clean_list, encoding="utf-8").read().splitlines():
        path, _, _, text = line.split("|", 3)
        sv = os.path.join(exp_dir, "7-sv_cn", os.path.basename(path) + ".pt")
        if 3 <= seconds(path) <= 8 and text[-1:] in ".!?" and text[:1].isupper() and os.path.exists(sv):
            items.append((path, text))
            vecs.append(torch.load(sv, map_location="cpu").float().flatten())
    if not items:
        sys.exit("参照音声にできるクリップがありません")
    X = torch.nn.functional.normalize(torch.stack(vecs), dim=1)
    typical = (X @ torch.nn.functional.normalize(X.mean(0), dim=0)).argsort(descending=True).tolist()
    refs = [items[i] for i in typical[:6]]
    gpts = sorted(glob.glob(os.path.join(gpt_root, f"{exp}-e*.ckpt"))) + [os.path.join(GSV, PRETRAINED_GPT)]

    tests = ["provide", "merchant", "needle", "fasten", "a great deal of", "a handful of", "take after",
             "Where are you?", "Take a rest.", "Paris fell in 1940.",
             "The government decided to provide financial support to farmers affected by the drought."]
    words = lambda s: re.sub(r"[^a-z0-9 ]", "", s.lower()).split()

    def wer(ref, hyp):
        r, h = words(ref), words(hyp)
        d = list(range(len(h) + 1))
        for i, rw in enumerate(r, 1):
            prev, d[0] = d[0], i
            for j, hw in enumerate(h, 1):
                prev, d[j] = d[j], min(d[j] + 1, d[j - 1] + 1, prev + (rw != hw))
        return d[len(h)] / max(1, len(r))

    base = "http://127.0.0.1:9881"
    api = subprocess.Popen([PY, "api_v2.py", "-a", "127.0.0.1", "-p", "9881", "-c", "GPT_SoVITS/configs/tts_infer.yaml"],
                           cwd=GSV, stdout=open(os.path.join(work, "eval_api.log"), "w"), stderr=subprocess.STDOUT)
    try:
        for _ in range(180):
            try:
                requests.get(base + "/tts", timeout=2)
                break
            except requests.RequestException:
                time.sleep(1)
        asr = WhisperModel(os.path.join(GSV, "tools/asr/models/faster-whisper-large-v3"), device="cuda", compute_type="float16")
        requests.get(base + "/set_sovits_weights", params={"weights_path": sovits}).raise_for_status()
        tmp_wav = os.path.join(work, "eval.wav")
        results = []
        for g in gpts:
            requests.get(base + "/set_gpt_weights", params={"weights_path": g}).raise_for_status()
            for ref_path, ref_text in refs:
                errs = []
                for t in tests:
                    r = requests.post(base + "/tts", json={
                        "text": t, "text_lang": "en", "ref_audio_path": ref_path, "prompt_text": ref_text, "prompt_lang": "en",
                        "text_split_method": "cut5", "batch_size": 1, "media_type": "wav", "streaming_mode": False,
                        "top_k": 15, "top_p": 1, "temperature": 1, "seed": 1234})
                    r.raise_for_status()
                    open(tmp_wav, "wb").write(r.content)
                    segs, _ = asr.transcribe(tmp_wav, language="en", beam_size=5)
                    errs.append(wer(t, "".join(s.text for s in segs)))
                pretrained = g.endswith(os.path.basename(PRETRAINED_GPT))
                score = sum(errs) / len(errs) + (0.05 if pretrained else 0)  # the speaker's own GPT wins ties
                results.append({"score": score, "gpt": g, "refAudio": ref_path, "refText": ref_text})
                print(f"  {score:.2f} {os.path.basename(g)} | {ref_text[:70]}", flush=True)
    finally:
        api.kill()
    results.sort(key=lambda r: r["score"])
    json.dump(results, open(eval_file, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    best = results[0]

gpt = best["gpt"]
ref = os.path.join(VOICES_DIR, f"{args.id}_ref.wav")
ref_text = best["refText"]
os.makedirs(VOICES_DIR, exist_ok=True)
shutil.copyfile(best["refAudio"], ref)

# ---- 8. register ----
vf = os.path.join(VOICES_DIR, "voices.json")
conf = json.load(open(vf, encoding="utf-8")) if os.path.exists(vf) else {"gptSovitsDir": GSV.replace("\\", "/"), "port": 9880, "voices": []}
conf["voices"] = [v for v in conf["voices"] if v.get("id") != args.id] + [{
    "id": args.id, "name": args.name,
    "gpt": os.path.relpath(gpt, GSV).replace("\\", "/"),
    "sovits": os.path.relpath(sovits, GSV).replace("\\", "/"),
    "refAudio": ref.replace("\\", "/"), "refText": ref_text,
}]
conf["voices"].sort(key=lambda v: v["id"])
json.dump(conf, open(vf, "w", encoding="utf-8"), ensure_ascii=False, indent=2)
print(f"登録しました: {args.name}（{os.path.basename(sovits)} / {os.path.basename(gpt)}、誤り率 {best['score']:.2f}）参照: {ref_text}")
sys.stdout.flush()
os._exit(0)  # skip CUDA / CTranslate2 teardown, which can crash on Windows and turn success into an error code
