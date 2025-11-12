import os
import json
import asyncio
import shlex
import subprocess
from datetime import datetime
from typing import Optional
from fastapi import FastAPI, File, UploadFile, Form, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from gtts import gTTS
import httpx

# ========== Directories ==========
ROOT = os.path.dirname(__file__)
PROJECT_ROOT = os.path.abspath(os.path.join(ROOT, "..", ".."))
LOG_DIR = os.path.join(PROJECT_ROOT, "backend", "logs")
DATA_DIR = os.path.join(PROJECT_ROOT, "backend", "data")
os.makedirs(LOG_DIR, exist_ok=True)
os.makedirs(DATA_DIR, exist_ok=True)

# ========== Helpers ==========
def now_str():
    return datetime.utcnow().isoformat() + "Z"

async def write_log(stage, payload):
    """Write JSONL log safely"""
    fn = os.path.join(LOG_DIR, f"log-{datetime.utcnow().date()}.jsonl")
    line = json.dumps({"timestamp": now_str(), "stage": stage, "payload": payload}, ensure_ascii=False) + "\n"
    try:
        async with asyncio.Lock():
            await asyncio.to_thread(lambda: open(fn, "a", encoding="utf-8").write(line))
    except Exception:
        pass

# ========== TTS (gTTS) ==========
def _tts_sync(text, path):
    t = gTTS(text=text, lang="en")
    t.save(path)
    return os.path.exists(path)

async def tts_save(text, filename):
    path = os.path.join(DATA_DIR, filename)
    try:
        ok = await asyncio.to_thread(_tts_sync, text, path)
        return path if ok else ""
    except Exception as e:
        await write_log("tts_error", {"error": str(e)})
        return ""

# ========== OpenRouter ==========
OPENROUTER_API_KEY = os.getenv("OPENROUTER_API_KEY", "").strip()
OPENROUTER_MODEL = os.getenv("OPENROUTER_MODEL", "mistralai/mistral-small")
OPENROUTER_BASE = os.getenv("OPENROUTER_BASE", "https://openrouter.ai/api")
OPENROUTER_CHAT_ENDPOINT = f"{OPENROUTER_BASE}/v1/chat/completions"

async def call_openrouter(prompt: str) -> str:
    if not OPENROUTER_API_KEY:
        return "(no OPENROUTER_API_KEY set)"
    headers = {"Authorization": f"Bearer {OPENROUTER_API_KEY}", "Content-Type": "application/json"}
    data = {"model": OPENROUTER_MODEL, "messages": [{"role": "user", "content": prompt}]}
    async with httpx.AsyncClient(timeout=60.0) as client:
        resp = await client.post(OPENROUTER_CHAT_ENDPOINT, headers=headers, json=data)
        resp.raise_for_status()
        out = resp.json()
    return out.get("choices", [{}])[0].get("message", {}).get("content", "")

# ========== Whisper model (optional) ==========
_TRANSCRIBE_MODEL_OBJ = None
TRANSCRIBE_MODEL = os.getenv("TRANSCRIBE_MODEL", "small")

def _init_transcribe_model():
    global _TRANSCRIBE_MODEL_OBJ
    if _TRANSCRIBE_MODEL_OBJ:
        return
    try:
        from faster_whisper import WhisperModel
        _TRANSCRIBE_MODEL_OBJ = WhisperModel(TRANSCRIBE_MODEL, device="cpu", compute_type="float32")
        print(f"[INIT] faster-whisper model loaded: {TRANSCRIBE_MODEL}")
    except Exception as e:
        print(f"[INIT] faster-whisper failed: {e}")
        _TRANSCRIBE_MODEL_OBJ = None

# ========== FastAPI ==========
app = FastAPI()
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])
app.mount("/data", StaticFiles(directory=DATA_DIR), name="data")

@app.get("/")
async def root():  # quick ping
    return {"status": "ready", "time": now_str()}

@app.get("/health")
async def health():
    return {"ok": True, "message": "backend alive", "time": now_str()}

# ========== BACKGROUND TRANSCRIPTION ==========
async def transcribe_and_save(orig_path: str, safe_name: str, user_id: Optional[str]):
    """Convert, transcribe, log, save."""
    ts = int(datetime.utcnow().timestamp() * 1000)
    converted_path = os.path.join(DATA_DIR, f"conv-{ts}.wav")
    transcription = ""

    try:
        # Step 1: convert to 16k mono wav
        cmd = f'ffmpeg -y -i {shlex.quote(orig_path)} -ar 16000 -ac 1 -vn {shlex.quote(converted_path)}'
        await asyncio.to_thread(lambda: subprocess.run(cmd, shell=True, check=True))
        await write_log("ffmpeg_done", {"src": orig_path, "converted": converted_path})
    except Exception as e:
        await write_log("ffmpeg_error", {"error": str(e)})
        converted_path = orig_path

    try:
        # Step 2: local whisper transcription
        _init_transcribe_model()
        if _TRANSCRIBE_MODEL_OBJ:
            def _do_transcribe():
                model = _TRANSCRIBE_MODEL_OBJ
                segs, info = model.transcribe(converted_path, beam_size=5)
                return " ".join([s.text for s in segs]).strip()
            transcription = await asyncio.to_thread(_do_transcribe)
            await write_log("transcribe_done_local", {"filename": safe_name, "preview": transcription[:200]})
        else:
            transcription = "(local model unavailable)"
            await write_log("transcribe_skipped", {"file": safe_name})
    except Exception as e:
        transcription = f"(transcription error: {e})"
        await write_log("transcribe_error", {"file": safe_name, "error": str(e)})

    # Step 3: save transcription to file
    try:
        tpath = os.path.join(DATA_DIR, safe_name + ".txt")
        await asyncio.to_thread(lambda: open(tpath, "w").write(transcription))
        await write_log("transcription_saved_txt", {"file": tpath})
    except Exception as e:
        await write_log("save_txt_error", {"error": str(e)})

    await write_log("transcription_background_done", {"filename": safe_name, "preview": transcription[:200]})

@app.post("/upload_audio")
async def upload_audio(file: UploadFile = File(...), user_id: Optional[str] = Form(None)):
    ts = int(datetime.utcnow().timestamp() * 1000)
    safe_name = f"user-audio-{ts}-{file.filename.replace(' ', '_')}"
    path = os.path.join(DATA_DIR, safe_name)
    contents = await file.read()
    await asyncio.to_thread(lambda: open(path, "wb").write(contents))
    await write_log("audio_received", {"file": safe_name, "user": user_id})
    asyncio.create_task(transcribe_and_save(path, safe_name, user_id))
    return {"ok": True, "filename": safe_name, "processing": True}

@app.get("/transcription/{filename}")
async def get_transcription(filename: str):
    """Check if transcription text file exists."""
    txt_path = os.path.join(DATA_DIR, filename + ".txt")
    if os.path.exists(txt_path):
        text = await asyncio.to_thread(lambda: open(txt_path).read())
        return {"ok": True, "transcription": text, "source": "file"}
    else:
        return {"ok": False, "processing": True}

# ========== WEBSOCKET ==========
@app.websocket("/ws")
async def ws_handler(ws: WebSocket):
    await ws.accept()
    await write_log("ws_open", {"client": str(ws.client)})
    try:
        while True:
            msg = await ws.receive_json()
            text = msg.get("text", "")
            if not text:
                continue
            await write_log("user_text", {"text": text})
            reply = await call_openrouter(text)
            ts = int(datetime.utcnow().timestamp() * 1000)
            fname = f"ai-audio-{ts}.mp3"
            path = await tts_save(reply, fname)
            await ws.send_json({"type": "final", "text": reply, "audio_url": f"/data/{fname}"})
    except WebSocketDisconnect:
        await write_log("ws_close", {"client": str(ws.client)})
    except Exception as e:
        await write_log("ws_error", {"error": str(e)})