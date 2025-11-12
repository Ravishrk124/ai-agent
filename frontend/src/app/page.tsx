// frontend/src/app/page.tsx
"use client";

import React from "react";
import RecorderUpload from "../components/RecorderUpload";
import VoiceWidget from "../components/VoiceWidget";

export default function Page() {
  // When RecorderUpload returns the server transcription (final),
  // open a short-lived WS, send the text, then close the socket.
  // (This matches your existing flow and keeps frontend simple.)
  const handleTranscript = (t: string) => {
    if (!t || !t.trim()) return;
    try {
      const backend = process.env.NEXT_PUBLIC_BACKEND_ORIGIN || "http://localhost:8000";
      // form websocket URL from backend origin
      const wsUrl = backend.replace(/^http/, (m) => (m === "https" ? "wss" : "ws")) + "/ws";
      const ws = new WebSocket(wsUrl);

      // If WS can't connect immediately, we still attempt to send once open
      ws.onopen = () => {
        try {
          ws.send(JSON.stringify({ text: t }));
        } catch (e) {
          console.error("WS send failed after open", e);
        } finally {
          try { ws.close(); } catch (e) {}
        }
      };

      ws.onerror = (err) => {
        console.error("WS error sending transcript", err);
        try { ws.close(); } catch (e) {}
      };

      // safety: close socket after 5s in case onopen never fires
      setTimeout(() => {
        try { if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close(); } catch (e) {}
      }, 5000);
    } catch (e) {
      console.error("WS send failed", e);
    }
  };

  return (
    <main style={{ padding: 20 }}>
      <RecorderUpload onTranscript={handleTranscript} />
      <VoiceWidget />
    </main>
  );
}