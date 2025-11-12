// frontend/src/components/RecorderUpload.tsx
"use client";
import React, { useEffect, useRef, useState } from "react";

export default function RecorderUpload({ onTranscript }: { onTranscript?: (t: string) => void }) {
  const [recording, setRecording] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [clientTranscript, setClientTranscript] = useState<string | null>(null); // browser SR interim/final
  const [serverTranscript, setServerTranscript] = useState<string | null>(null); // server result
  const mediaRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const srRef = useRef<any>(null);
  const pollRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      try { if (srRef.current) srRef.current.stop(); } catch(e) {}
      try { if (recorderRef.current && recorderRef.current.state !== "inactive") recorderRef.current.stop(); } catch(e) {}
      try { if (mediaRef.current) mediaRef.current.getTracks().forEach(t => t.stop()); } catch(e) {}
      if (pollRef.current) { window.clearInterval(pollRef.current); pollRef.current = null; }
    };
  }, []);

  async function startRecording() {
    setStatus("requesting microphone...");
    setClientTranscript(null);
    setServerTranscript(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaRef.current = stream;

      const mime = (MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported("audio/webm;codecs=opus"))
        ? "audio/webm;codecs=opus" : undefined;

      const recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      recorderRef.current = recorder;
      chunksRef.current = [];

      recorder.ondataavailable = (ev: BlobEvent) => {
        if (ev.data && ev.data.size) chunksRef.current.push(ev.data);
      };

      // Wait for onstop to upload (fixes race)
      recorder.onstop = async () => {
        setStatus("recording stopped, preparing upload...");
        await new Promise((r) => setTimeout(r, 80));
        await uploadBlob();
      };

      recorder.onstart = () => {
        setStatus("recording");
      };

      // optional browser SR (fast interim display) — treat as "client transcript"
      const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
      if (SR) {
        try {
          const sr = new SR();
          sr.lang = "en-US";
          sr.interimResults = true;
          sr.maxAlternatives = 1;
          sr.onresult = (ev: any) => {
            let text = "";
            for (let i = 0; i < ev.results.length; i++) {
              text += ev.results[i][0].transcript;
            }
            setClientTranscript(text);
          };
          sr.onerror = (e: any) => {
            console.warn("SpeechRecognition error", e);
          };
          sr.start();
          srRef.current = sr;
        } catch (e) {
          console.warn("Could not start browser SpeechRecognition:", e);
        }
      }

      recorder.start();
      setRecording(true);
    } catch (err:any) {
      console.error("mic error", err);
      setStatus("mic error: " + String(err));
    }
  }

  function stopRecording() {
    setRecording(false);
    const r = recorderRef.current;
    if (r && r.state !== "inactive") r.stop(); // onstop will call upload
    if (mediaRef.current) {
      mediaRef.current.getTracks().forEach(t => t.stop());
      mediaRef.current = null;
    }
    if (srRef.current) {
      try { srRef.current.stop(); } catch(e) {}
      srRef.current = null;
    }
    setStatus("stopping...");
  }

  async function uploadBlob() {
    try {
      setStatus("uploading...");
      const blob = new Blob(chunksRef.current, { type: "audio/webm" });
      const filename = `record-${Date.now()}.webm`;
      const form = new FormData();
      form.append("file", blob, filename);
      form.append("user_id", "demo_user");

      const backend = (process.env.NEXT_PUBLIC_BACKEND_ORIGIN || "http://localhost:8000");
      const res = await fetch(`${backend}/upload_audio`, { method: "POST", body: form });
      const data = await res.json();

      if (!data || !data.ok) {
        setStatus("upload failed: " + (data?.error || "unknown"));
        return;
      }

      setStatus("uploaded; waiting for server transcription...");
      // start polling for server transcription
      const safeName = data.filename; // backend returns the safe stored filename
      startPollingForTranscription(backend, safeName);
      chunksRef.current = [];
    } catch (err:any) {
      console.error("upload err", err);
      setStatus("upload error: " + String(err));
    }
  }

  function startPollingForTranscription(backend: string, safeName: string) {
    const pollIntervalMs = 1000;
    const timeoutMs = 45000; // 45s timeout
    const start = Date.now();

    if (pollRef.current) { window.clearInterval(pollRef.current); pollRef.current = null; }

    const worker = async () => {
      try {
        const r = await fetch(`${backend}/transcription/${encodeURIComponent(safeName)}`);
        const j = await r.json();
        if (j && j.ok && j.transcription) {
          const t = (j.transcription || "").trim();
          setServerTranscript(t);
          setStatus("transcribed");
          if (onTranscript && t && !t.startsWith("(transcription")) {
            try { onTranscript(t); } catch(e){ console.warn(e); }
          }
          if (pollRef.current) { window.clearInterval(pollRef.current); pollRef.current = null; }
          return;
        }
        if (Date.now() - start > timeoutMs) {
          setStatus("transcription timed out");
          if (pollRef.current) { window.clearInterval(pollRef.current); pollRef.current = null; }
        }
      } catch (e:any) {
        console.warn("poll error", e);
        if (Date.now() - start > timeoutMs) {
          setStatus("transcription error (timeout)");
          if (pollRef.current) { window.clearInterval(pollRef.current); pollRef.current = null; }
        }
      }
    };

    // run immediately then every interval
    worker();
    pollRef.current = window.setInterval(worker, pollIntervalMs);
  }

  return (
    <div style={{ marginBottom: 12 }}>
      <div>
        <button onClick={() => (recording ? stopRecording() : startRecording())}>
          {recording ? "Stop & Upload" : "Start Recording"}
        </button>
        <span style={{ marginLeft: 12 }}>{status}</span>
      </div>

      <div style={{ marginTop: 10 }}>
        <div style={{ fontWeight: 700 }}>Transcription (browser interim)</div>
        <div style={{ minHeight: 40, background: "#fafafa", padding: 10, borderRadius: 6, whiteSpace: "pre-wrap" }}>
          {clientTranscript ?? <em>(none)</em>}
        </div>
      </div>

      <div style={{ marginTop: 10 }}>
        <div style={{ fontWeight: 700 }}>Transcription (server final)</div>
        <div style={{ minHeight: 40, background: "#f7f7f7", padding: 10, borderRadius: 6, whiteSpace: "pre-wrap" }}>
          {serverTranscript ?? <em>(no server transcript yet)</em>}
        </div>
      </div>
    </div>
  );
}