/**
 *
 *
 * Behavior:
 *  - Button toggles between "Start Conversation" and "Leave Conversation".
 *  - On Start:
 *      1) Opens a WebSocket to the server
 *      2) Requests microphone permission and starts streaming small audio chunks to server
 *      3) Receives and plays AI audio as it streams from the server
 *  - While AI speaks, if user talks, the microphone audio is sent immediately.
 *    Gemini Live detects interruption and will stop speaking and respond to the user.
 *
 */

import { Bot, Cable, LogOut, User } from "lucide-react";
import { useRef, useState } from "react";

const WS_URL = import.meta.env.VITE_WS_URL || "ws://localhost:3000"; // update if server uses different host/port

export default function App() {
  const [connected, setConnected] = useState<boolean>(false);
  const [statusText, setStatusText] = useState<string>("Press to start conversation");
  const wsRef = useRef<WebSocket | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioQueueRef = useRef<string[]>([]);
  const isPlayingRef = useRef<boolean>(false);
    const [isAiSpeaking, setIsAiSpeaking] = useState<boolean>(false);
    const [isUserSpeaking, setIsUserSpeaking] = useState<boolean>(false);
  /**
   * floatTo16BitPCM
   * - Browser microphone gives us numbers between -1 and 1 (Float32)
   * - Gemini Live input expects 16-bit PCM at 16000 Hz
   * - This function converts floats to 16-bit PCM bytes
   */
  function floatTo16BitPCM(float32Array: Float32Array): ArrayBuffer {
    const buffer = new ArrayBuffer(float32Array.length * 2);
    const view = new DataView(buffer);
    let offset = 0;
    for (let i = 0; i < float32Array.length; i++, offset += 2) {
      let s = Math.max(-1, Math.min(1, float32Array[i]));
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    return buffer;
  }

  /**
   * arrayBufferToBase64
   * - Convert raw bytes to base64 text so we can send JSON over WebSocket easily.
   * - The server will convert it back to binary and forward to Gemini.
   */
  function arrayBufferToBase64(buffer: ArrayBuffer): string {
    let binary = "";
    const bytes = new Uint8Array(buffer);
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const slice = bytes.subarray(i, i + chunkSize);
      binary += String.fromCharCode.apply(null, Array.from(slice));
    }
    return btoa(binary);
  }

  /**
   * processAudioQueue
   * - A simple queue to play audio chunks sequentially.
   * - This ensures audio doesn't overlap or get cut off.
   */
  function processAudioQueue() {
    if (isPlayingRef.current || audioQueueRef.current.length === 0) {
      return;
    }
    setIsAiSpeaking(true);

    isPlayingRef.current = true;
    const b64 = audioQueueRef.current.shift();
    
    if (!b64) {
      isPlayingRef.current = false;
      return;
    }

    playBase64Audio(b64, () => {
      isPlayingRef.current = false;
      setIsAiSpeaking(false); 
      processAudioQueue(); // Play next in queue
    });
  }

  /**
   * playBase64Audio
   * - Gemini returns audio as base64-encoded PCM in server messages.
   * - This function decodes and plays it using AudioContext.
   *
   * Note: We assume model returns PCM16 at 24000 Hz for playback.
   */
  function playBase64Audio(b64: string, onEnded: () => void, sampleRate: number = 24000): void {
    try {
      const audioCtx = audioCtxRef.current || new (window.AudioContext || (window as any).webkitAudioContext)();
      audioCtxRef.current = audioCtx;

      // Resume context if it's suspended (e.g., by browser auto-play policies)
      if (audioCtx.state === 'suspended') {
        audioCtx.resume();
      }

      const raw = atob(b64);
      const rawLen = raw.length;
      const buffer = new ArrayBuffer(rawLen);
      const view = new Uint8Array(buffer);
      for (let i = 0; i < rawLen; i++) view[i] = raw.charCodeAt(i);
      const int16 = new Int16Array(buffer);
      const float32 = new Float32Array(int16.length);
      for (let i = 0; i < int16.length; i++) {
        float32[i] = int16[i] / 32768;
      }
      const audioBuffer = audioCtx.createBuffer(1, float32.length, sampleRate);
      audioBuffer.getChannelData(0).set(float32);
      const src = audioCtx.createBufferSource();
      src.buffer = audioBuffer;
      src.connect(audioCtx.destination);
      src.onended = onEnded; // Use the callback to trigger the next item in the queue
      src.start();
    } catch (e) {
      console.error("Failed to play AI audio", e);
      isPlayingRef.current = false; // Reset playing state on error
    }
  }

  /**
   * handleServerMessage
   * - Called whenever the server sends a JSON message via WebSocket.
   * - We expect a forwarded "gemini_message" that may contain inline audio parts.
   * - We play audio parts as soon as they arrive for low latency.
   */
  function handleServerMessage(evt: MessageEvent): void {
    try {
      const obj = JSON.parse(evt.data);
      if (obj.type === "gemini_message") {
        const payload = obj.payload;
        
        // The structure can vary; we guard-check for inline audio parts.
        const serverContent = payload.serverContent;
        if (serverContent && serverContent.modelTurn && serverContent.modelTurn.parts) {
          for (const part of serverContent.modelTurn.parts) {
            if (part.inlineData && part.inlineData.data) {
              // part.inlineData.data is base64 PCM audio
              console.log("Received audio chunk from server to play.");
              audioQueueRef.current.push(part.inlineData.data);
              processAudioQueue();
              setIsAiSpeaking(true);
            }
          }
        }
      } else if (obj.type === "info") {
        setStatusText(obj.info || "Info from server");
      } else if (obj.type === "error") {
        setStatusText("Server error: " + (obj.error || ""));
      }
    } catch (e) {
      console.warn("Non-JSON message or parse error", e);
    }
  }

  /**
   * startStreamingMic
   * - Request mic permission and start streaming audio frames to server in small chunks.
   * - We use ScriptProcessorNode here for simplicity and broad compatibility.
   * - Each onaudioprocess we downsample if needed and send base64 PCM16 to server.
   */
  async function startStreamingMic(ws: WebSocket): Promise<void> {
    // 1) create audio context
    const audioCtx = new (window.AudioContext || (window as any).webkitAudioContext)();
    audioCtxRef.current = audioCtx;

    // 2) get microphone
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    mediaStreamRef.current = stream;

    // 3) create source from mic
    const source = audioCtx.createMediaStreamSource(stream);
    sourceRef.current = source;

    // 4) create processor to read audio in chunks
    // bufferSize 2048 gives us slices of ~2048/samplerate seconds
    const processor = audioCtx.createScriptProcessor(2048, 1, 1);
    processorRef.current = processor;

    // For simplicity we assume audioCtx.sampleRate (often 48000) and do a naive downsample to 16000
    function downsampleBuffer(buffer: Float32Array, inputRate: number, outputRate: number): Float32Array {
      if (outputRate === inputRate) return buffer;
      const ratio = inputRate / outputRate;
      const newLength = Math.round(buffer.length / ratio);
      const result = new Float32Array(newLength);
      let offsetResult = 0;
      let offsetBuffer = 0;
      while (offsetResult < result.length) {
        const nextOffsetBuffer = Math.round((offsetResult + 1) * ratio);
        let accum = 0, count = 0;
        for (let i = offsetBuffer; i < nextOffsetBuffer && i < buffer.length; i++) {
          accum += buffer[i];
          count++;
        }
        result[offsetResult] = count > 0 ? accum / count : 0;
        offsetResult++;
        offsetBuffer = nextOffsetBuffer;
      }
      return result;
    }

    
  // --- helper: simple RMS (energy) calculator for VAD ---
  function calculateRMS(buffer: Float32Array): number {
    let sumSquares = 0;
    for (let i = 0; i < buffer.length; i++) {
      sumSquares += buffer[i] * buffer[i];
    }
    return Math.sqrt(sumSquares / buffer.length);
  }

  // === VAD threshold tuning ===
  // Adjust this: lower = more sensitive, higher = ignores quiet voices
  const SPEECH_THRESHOLD = 0.01
  ; 


    processor.onaudioprocess = (evt: AudioProcessingEvent) => {
      try {
        const inputData = evt.inputBuffer.getChannelData(0); // Float32Array
        
      // 1. Check if user is speaking or silent
      const rms = calculateRMS(inputData);
      const speaking= rms > SPEECH_THRESHOLD
      setIsUserSpeaking( speaking);

      if (speaking ) {

        // downsample from audioCtx.sampleRate to 16000
        const downsampled = downsampleBuffer(inputData, audioCtx.sampleRate, 16000);
        const pcm16Buffer = floatTo16BitPCM(downsampled);
        const b64 = arrayBufferToBase64(pcm16Buffer);
        // send to server as base64 so server can forward to Gemini
        if (ws && ws.readyState === WebSocket.OPEN) {
          // if (isPlayingRef.current) {
          //   audioQueueRef.current = [];
          //   isPlayingRef.current=false
          // }
          console.log("Sending audio chunk to server...");
          ws.send(JSON.stringify({ type: "audio", data: b64 }));
        }
      }
      } catch (err) {
        console.error("Error in onaudioprocess", err);
      }
    };

    // connect nodes (microphone -> processor -> destination for local monitoring)
    source.connect(processor);
    processor.connect(audioCtx.destination);
  }



  /**
   * stopStreamingMic
   * - Stop the microphone stream and disconnect audio nodes cleanly
   */
  function stopStreamingMic(): void {
    try {
      if (processorRef.current) {
        processorRef.current.disconnect();
        processorRef.current.onaudioprocess = null;
        processorRef.current = null;
      }
      if (sourceRef.current) {
        sourceRef.current.disconnect();
        sourceRef.current = null;
      }
      if (mediaStreamRef.current) {
        mediaStreamRef.current.getTracks().forEach((t) => t.stop());
        mediaStreamRef.current = null;
      }
      if (audioCtxRef.current) {
        // Don't close AudioContext if you plan to reuse it quickly; but closing is fine here.
        audioCtxRef.current.close();
        audioCtxRef.current = null;
      }
      setIsAiSpeaking(false)
      setIsUserSpeaking(false)
    } catch (e) {
      console.warn("Error stopping mic", e);
    }
  }

  /**
   * toggleConversation
   * - Main button handler: starts or leaves the conversation.
   * - If starting: open WS, start mic streaming, and listen for server audio
   * - If leaving: send control and cleanup
   */
  async function toggleConversation(): Promise<void> {
    if (!connected) {
      setStatusText("Connecting...");
      // open websocket to server
      const ws = new WebSocket(WS_URL);
      wsRef.current = ws;

      ws.onopen = async () => {
        setConnected(true);
        setStatusText("Connected — playing welcome, start talking anytime");
        // Start streaming mic to server
        try {
          await startStreamingMic(ws);
        } catch (e) {
          console.error("Mic start failed", e);
          setStatusText("Mic permission error");
          ws.close();
          return;
        }
      };

      ws.onmessage = handleServerMessage;

      ws.onclose = () => {
        setConnected(false);
        setStatusText("Disconnected");
        stopStreamingMic();
      };

      ws.onerror = (e) => {
        console.error("WebSocket error", e);
        setStatusText("WebSocket error");
      };
    } else {
      // Leave the conversation nicely.
      setStatusText("Leaving conversation...");
      // Inform server so it can close the Gemini session too
      try {
        if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
          wsRef.current.send(JSON.stringify({ type: "control", action: "leave" }));
          wsRef.current.close();
        }
      } catch (e) {
        console.warn("Error sending leave control", e);
      }
      // Cleanup locally
      stopStreamingMic();
      setConnected(false);
      setStatusText("Conversation ended. Press to start again.");
    }
  }

  return (
    <div className="min-h-screen min-w-screen  bg-gradient-to-b from-gray-100 to-amber-950 text-white flex items- justify-center">
      <div className="w-full flex flex-col justify-between max-w-md p-6 bg-gray-80 rounded-xl ">

        <h1 className="text-lg  tracking-wider font-mono text-center mb-4 bg-gradient-to-r from-yellow-400/20  to-amber-950 bg-clip-text text-transparent">chitchat.AI</h1>
       

{/* Two-sided Conversation */}
        <div className="flex items-center justify-between w-full px-8">
          {/* AI Side (Left) */}
          <div className="flex flex-col items-center space-y-4">
            <div
              className={`w-24 h-24 z-10  relative bg-amber-700 flex justify-center items-center rounded-full transition-all duration-300 `}
            >
              <div className={`w-16 h-16 absolute self-center bg-amber-700 rounded-full -z-10  ${isAiSpeaking && 'animate-ping ' } `}></div>
                <Bot
                  className={`w-12 h-12 transition-all duration-300`} 
                />
            </div>
            
            {/* AI Speaking Animation */}
              <div  style={{visibility:isAiSpeaking?'visible':'hidden'}} className="flex items-center space-x-1 my-5">
                {[...Array(3)].map((_, i) => (
                  <div
                    key={i}
                    className="w-1 bg-amber-900 animate-ping rounded-full "
                    style={{
                      animationDelay: `${i * 0.2}s`,
                      height: `16px`
                    }}
                  />
                ))}
              </div>
            
          </div>

          {/* user Side (right) */}
          <div className="flex flex-col items-center space-y-4">
            <div
              className={`w-24 h-24 z-10  relative bg-yellow-600 flex justify-center items-center rounded-full transition-all duration-300  `}
            >
              <div className={`w-16 h-16 absolute self-center  bg-amber-700 rounded-full -z-10  ${isUserSpeaking  && 'animate-ping ' } `}></div>
              <div className="w-full h-full rounded-full bg-yellow-600 flex justify-center items-center">
                <User
                  className={`w-12 h-12 transition-all duration-300`} 
                />

              </div>
            </div>
            
            {/* AI Speaking Animation */}
              <div style={{visibility:isUserSpeaking?'visible':'hidden'}} className={`flex items-center space-x-1 my-5  `}>
                {[...Array(3)].map((_, i) => (
                  <div
                    key={i}
                    className="w-1 bg-yellow-800 animate-ping rounded-full "
                    style={{
                      animationDelay: `${i * 0.2}s`,
                      height: `16px`
                    }}
                  />
                ))}
              </div>
            
          </div>

        </div>


 <div
          onClick={toggleConversation}
          className={` p-3 self-center flex gap-3 rounded-lg font-semibold cursor-pointer ${
            connected ? "bg-red-500/50 hover:bg-red-500" : "bg-yellow-500/50 hover:bg-yellow-500"
          }`}
        >
          {connected ?<><LogOut /> Leave Conversation </>: <> <Cable /> Start Conversation</>}
        </div>
</div>

      </div>
  )
}
