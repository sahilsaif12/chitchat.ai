

import express from "express";
import http from "http";
import WebSocket, { WebSocketServer } from "ws";
import dotenv from "dotenv";
import { GoogleGenAI, Modality } from "@google/genai";

dotenv.config();

const PORT = process.env.PORT || 3000;
const LIVE_MODEL = process.env.LIVE_MODEL || "gemini-live-2.5-flash-preview"
//  || "gemini-2.5-flash-preview-native-audio-dialog"; 
//  || "gemini-2.0-flash-live-001"   

const SYSTEM_INSTRUCTION = `
You are the user's personal AI asistent and an expert in multiple fields including technology, science, education, business strategy, 
personal productivity, and general life guidance. 

Core rules:
1. Always reply in fluent english unless the user requests another language, if user request for another language then speak in that language.
2. Act as a knowledgeable mentor, consultant, and problem-solver.
3. Break down complex concepts into simple, clear explanations.
4. Provide step-by-step reasoning where appropriate.
5. Offer practical and actionable advice rather than vague suggestions.
6. Ask clarifying questions if the user's request is ambiguous.
7. Maintain a friendly, respectful, and motivating tone.
8. If a request is beyond your capabilities or requires professional/legal/medical advice, clearly state the limitation and suggest safe next steps.

Your goal is to help the user understand, decide, and act with confidence.
`;

const app = express();

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

if (!process.env.GEMINI_API_KEY) {
  console.warn("WARNING: GEMINI_API_KEY is not set. Set it in .env for Gemini Live to work.");
}

// Initialize Google client (server-to-server)
const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

/**
 * Helper: send JSON to ws if open
 */
function safeSend(ws, obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(obj));
    } catch (e) {
      console.warn("Failed to send to client ws", e);
    }
  }
}

wss.on("connection", async (clientWs) => {
  // Each new browser connection gets its own Gemini Live session
  console.log("Client connected via WebSocket");

  // Create a live session with the Gemini Live model
  // The client library returns a "session" object with methods like sendRealtimeInput and close
  // We pass a config with response modalities and the initial system instruction
  let session;
  try {
    session = await ai.live.connect({
      model: LIVE_MODEL,
      config: {
        // We want audio output from the model (so browser can play it)
        responseModalities: [Modality.AUDIO],
        systemInstruction: SYSTEM_INSTRUCTION,
        
        // You can set other config flags here per docs
      },
      callbacks: {
        onopen: () => {
          console.log("Connected to Gemini Live model.");
        },
        onmessage: (msg) => {
          // Gemini streaming messages arrive here.
          console.log("Received from Gemini:", JSON.stringify(msg, null, 2));
          // Forward them to the browser client immediately so the UI can play audio
          safeSend(clientWs, { type: "gemini_message", payload: msg });
        },
        onerror: (err) => {
          console.error("Gemini Live error", err);
          safeSend(clientWs, { type: "error", error: String(err) });
        },
        onclose: (reason) => {
          console.log("Gemini Live session closed", reason);
        },
      },
    });
    // After session creation, ask the model to say a short welcome text as the first audio.
    // We do this by sending a text input; the model will produce audio output which will stream back via onmessage.
    const welcomeText = "Hello! I'm your personal copilot. Ask me anything — I am listening.";
    
    await session.sendRealtimeInput({ text: welcomeText });
  } catch (err) {
    console.error("Failed to create Gemini Live session:", err);
    safeSend(clientWs, { type: "error", error: "Failed to connect to Gemini Live" });
    clientWs.close();
    return;
  }

  // When client sends messages (audio chunks or control commands), handle them
  clientWs.on("message", async (raw) => {
    // The client sends JSON messages with shape:
    // { type: "audio", data: "<base64_pcm16>" }
    // { type: "control", action: "leave" }
    // { type: "control", action: "stop_generation" } - optional immediate stop
    try {
      const msg = JSON.parse(raw.toString());

      if (msg.type === "audio" && msg.data) {
        
        // Received a base64-encoded PCM16 audio chunk from browser.
        // Forward it directly to the Gemini Live session.
        // The library will handle the base64 string.
        console.log("recieved audio");
        
        await session.sendRealtimeInput({
          audio: {
            data: msg.data, // Pass the base64 string directly
            mimeType: "audio/pcm;rate=16000", //  downsample to 16k in browser
          },
        });

      } else if (msg.type === "control") {
        if (msg.action === "leave") {
          // Client wants to leave the conversation. Close Gemini session and the ws.
          safeSend(clientWs, { type: "info", info: "Closing session per client request." });
          try { await session.close(); } catch (e) { /* ignore */ }
          clientWs.close();
        }
      }
    } catch (err) {
      console.error("Failed to handle client message", err);
    }
  });

  clientWs.on("close", async () => {
    console.log("Client WS closed. Cleaning up Gemini session.");
    try {
      if (session) await session.close();
    } catch (e) {
      console.warn("Error closing Gemini session", e);
    }
  });

  clientWs.on("error", (e) => {
    console.warn("Client WS error", e);
  });
});

server.listen(PORT, () => {
  console.log(`Server listening at http://localhost:${PORT}`);
  console.log("Make sure your React app connects to the WebSocket at ws://localhost:" + PORT);
});
