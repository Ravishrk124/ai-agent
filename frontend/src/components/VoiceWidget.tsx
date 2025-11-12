"use client";

import React, { useEffect, useRef, useState } from "react";

type WSPartial = { type: "partial"; text: string };
type WSFinal = { type: "final"; text: string; audio_url?: string };
type WSMsg = WSPartial | WSFinal | { [k: string]: any };

const BACKEND_ORIGIN = process.env.NEXT_PUBLIC_BACKEND_ORIGIN ?? "http://localhost:8000";
const WS_URL = BACKEND_ORIGIN.replace(/^https?:/, (m) => (m === "https:" ? "wss:" : "ws:")) + "/ws";

export default function VoiceWidget() {
  const [status, setStatus] = useState<"connecting" | "connected" | "offline">("connecting");
  const [input, setInput] = useState("");
  const [reply, setReply] = useState<string | null>(null);
  const [partial, setPartial] = useState<string>("");
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [audioError, setAudioError] = useState<string | null>(null);
  const [needPlayButton, setNeedPlayButton] = useState(false);
  const wsRef = useRef<WebSocket | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const lastUserGestureRef = useRef<number | null>(null);

  useEffect(() => {
    const onUserGesture = () => { lastUserGestureRef.current = Date.now(); };
    window.addEventListener("click", onUserGesture, { capture: true });
    window.addEventListener("keydown", onUserGesture, { capture: true });
    return () => {
      window.removeEventListener("click", onUserGesture, { capture: true });
      window.removeEventListener("keydown", onUserGesture, { capture: true });
    };
  }, []);

  useEffect(() => {
    connect();
    return () => { try { wsRef.current?.close(); } catch (e) {} };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function connect() {
    setStatus("connecting");
    const ws = new WebSocket(WS_URL);
    wsRef.current = ws;

    ws.onopen = () => { setStatus("connected"); console.log("WS open"); };
    ws.onclose = () => { setStatus("offline"); console.log("WS closed"); };
    ws.onerror = (e) => { console.error("WS error", e); setStatus("offline"); };
    ws.onmessage = (ev) => {
      try {
        const msg: WSMsg = JSON.parse(ev.data);
        if ((msg as WSPartial).type === "partial") {
          setPartial((p) => (p || "") + (msg as WSPartial).text);
        } else if ((msg as WSFinal).type === "final") {
          const f = msg as WSFinal;
          setPartial("");
          setReply(f.text);
          setAudioError(null);
          const rel = f.audio_url ?? null;
          const fullAudioUrl = rel ? (rel.startsWith("http") ? rel : `${BACKEND_ORIGIN}${rel}`) : null;
          setAudioUrl(fullAudioUrl);
          if (fullAudioUrl) attemptPlay(fullAudioUrl);
        } else {
          console.log("WS other msg", msg);
        }
      } catch (err) {
        console.error("WS msg parse failed", err);
      }
    };
  }

  async function attemptPlay(url: string) {
    setAudioError(null);
    setNeedPlayButton(false);
    const absolute = url.startsWith("http") ? url : `${BACKEND_ORIGIN}${url}`;

    try {
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current.src = "";
      }
      const audio = new Audio(absolute);
      audio.preload = "auto";
      audioRef.current = audio;

      const lastGesture = lastUserGestureRef.current ?? 0;
      if (Date.now() - lastGesture < 3000) {
        await audio.play();
        return;
      }

      await audio.play();
      return;
    } catch (err: any) {
      console.warn("Direct audio.play() failed:", err);
      setNeedPlayButton(true);
      setAudioError("Autoplay blocked — click Play to start audio.");
    }

    // fallback fetch -> blob -> play
    try {
      const res = await fetch(absolute, { cache: "no-cache" });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const blob = await res.blob();
      const blobUrl = URL.createObjectURL(blob);
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current.src = "";
      }
      const a = new Audio(blobUrl);
      a.preload = "auto";
      audioRef.current = a;
      try {
        await a.play();
        setNeedPlayButton(false);
        setAudioError(null);
        return;
      } catch (err2: any) {
        console.warn("Fallback play failed:", err2);
        setNeedPlayButton(true);
        setAudioError("Playback blocked — click Play to start audio.");
      }
    } catch (fetchErr: any) {
      console.error("Audio fetch fallback failed:", fetchErr);
      setAudioError("Failed to load audio: " + String(fetchErr));
    }
  }

  async function onPlayClick() {
    if (!audioUrl) return;
    setAudioError(null);
    setNeedPlayButton(false);
    try {
      if (audioRef.current) { await audioRef.current.play(); return; }
      const abs = audioUrl.startsWith("http") ? audioUrl : `${BACKEND_ORIGIN}${audioUrl}`;
      const a = new Audio(abs);
      audioRef.current = a;
      await a.play();
      setAudioError(null);
    } catch (err: any) {
      console.error("Play button failed", err);
      setAudioError("Play failed: " + String(err));
    }
  }

  function onSend() {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      setAudioError("Not connected to backend.");
      return;
    }
    const text = input.trim();
    if (!text) return;
    setPartial("");
    setReply(null);
    setAudioUrl(null);
    setAudioError(null);
    setNeedPlayButton(false);
    try {
      ws.send(JSON.stringify({ text }));
      setInput("");
    } catch (e) {
      setAudioError("Send failed: " + String(e));
    }
  }

  return (
    <div style={{ maxWidth: 900, margin: "40px auto", padding: 8 }}>
      <h2>AI Voice Agent — Demo</h2>

      <div style={{ marginBottom: 12 }}>
        Status:{" "}
        <strong style={{ color: status === "connected" ? "green" : status === "connecting" ? "orange" : "red" }}>
          {status === "connected" ? "Connected" : status === "connecting" ? "Connecting..." : "Offline"}
        </strong>
      </div>

      <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && onSend()}
          placeholder='Type "hi" then Send'
          style={{ flex: 1, padding: "10px 12px", fontSize: 16 }}
        />
        <button onClick={onSend} style={{ padding: "10px 14px" }}>Send</button>
      </div>

      <div style={{ background: "#f7f7f7", padding: 12, borderRadius: 6 }}>
        <div style={{ fontWeight: 700 }}>Reply:</div>
        <div style={{ minHeight: 28 }}>
          {partial ? <span style={{ color: "#666" }}>{partial}</span> : reply ?? <em style={{ color: "#888" }}>(no reply yet)</em>}
        </div>
      </div>

      <div style={{ marginTop: 12 }}>
        {audioUrl && (
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <div>
              <button onClick={() => { if (audioRef.current) { audioRef.current.paused ? audioRef.current.play() : audioRef.current.pause(); } }} disabled={!audioRef.current}>
                ▶/⏸
              </button>
            </div>
            <div>
              <button onClick={onPlayClick} style={{ padding: "6px 10px" }}>
                {needPlayButton ? "Play audio" : "Play (try)"}
              </button>
            </div>
            <div style={{ color: audioError ? "crimson" : "#666" }}>{audioError ?? ""}</div>
          </div>
        )}
      </div>

      <div style={{ marginTop: 18, fontSize: 13, color: "#666" }}>
        Tip: ensure backend at <code>{BACKEND_ORIGIN}</code> is running and WS at <code>{WS_URL}</code>.
      </div>
    </div>
  );
}