// A call through the call engine on the Mac (server/voice/call_engine.py): the phone's mic and the
// agent's voice travel over WebRTC, like a real call, so the phone cancels the agent's voice out
// of the mic. The Mac hears you, decides when you've finished, and speaks; the call screen runs
// the conversation. Messages go both ways over a data channel as JSON.

import { unlockedContext } from './mic';
import { setAudioSession, unlockedPlayer } from './speech';

/** What the engine tells the phone. */
export type EngineMessage =
  | { type: 'ready' }
  /** A stretch of what you're saying, as Whisper heard it. */
  | { type: 'heard'; text: string }
  /** You've finished: everything you said this turn. */
  | { type: 'turn'; text: string }
  | { type: 'user-started' }
  | { type: 'user-stopped' }
  | { type: 'bot-started' }
  | { type: 'bot-stopped' }
  /** You talked over the agent's voice, and it stopped. */
  | { type: 'interrupted' }
  /** The sentence the agent's voice is starting now. */
  | { type: 'saying'; text: string };

/** How long to wait for ICE candidates before sending the offer with what there is. */
const GATHER_MS = 2000;

/** How loud a stream is now, 0 to 1, measured as it plays. */
function meter(stream: MediaStream): () => number {
  const ctx = unlockedContext();
  if (!ctx) return () => 0;
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 512;
  ctx.createMediaStreamSource(stream).connect(analyser);
  const data = new Float32Array(analyser.fftSize);
  return () => {
    analyser.getFloatTimeDomainData(data);
    let sum = 0;
    for (const v of data) sum += v * v;
    return Math.min(1, Math.sqrt(sum / data.length) / 0.08);
  };
}

export class EngineCall {
  private pc: RTCPeerConnection;
  private channel: RTCDataChannel;
  private ping = 0;
  private mic: MediaStream;
  private closed = false;
  micLevel: () => number = () => 0;
  voiceLevel: () => number = () => 0;
  onMessage: (message: EngineMessage) => void = () => {};
  /** The connection dropped (not hung up): the call should say so. */
  onLost: () => void = () => {};

  private constructor(pc: RTCPeerConnection, channel: RTCDataChannel, mic: MediaStream) {
    this.pc = pc;
    this.channel = channel;
    this.mic = mic;
  }

  /** Connects to the engine with the mic open. The tap that started the call unlocked audio (unlockSpeech, unlockMic). */
  static async connect(voice: string): Promise<EngineCall> {
    const mic = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
    setAudioSession('play-and-record');
    const pc = new RTCPeerConnection();
    // The engine expects the audio first (it answers the first transceiver with its voice).
    pc.addTransceiver(mic.getAudioTracks()[0], { direction: 'sendrecv', streams: [mic] });
    const channel = pc.createDataChannel('call', { ordered: true });
    const call = new EngineCall(pc, channel, mic);
    call.micLevel = meter(mic);

    pc.ontrack = (e) => {
      const stream = e.streams[0] ?? new MediaStream([e.track]);
      const player = unlockedPlayer() ?? new Audio();
      player.srcObject = stream;
      void player.play().catch(() => {});
      call.voiceLevel = meter(stream);
    };
    channel.onmessage = (e) => {
      try {
        const message = JSON.parse(String(e.data));
        // The engine's own signalling (renegotiation) isn't needed for an audio-only call.
        if (message?.type && message.type !== 'signalling') call.onMessage(message as EngineMessage);
      } catch {
        // not a message for us
      }
    };
    // The engine counts the phone gone after three seconds without a ping.
    channel.onopen = () => {
      call.ping = window.setInterval(() => channel.readyState === 'open' && channel.send(`ping: ${Date.now()}`), 1000);
    };
    pc.onconnectionstatechange = () => {
      if (!call.closed && (pc.connectionState === 'failed' || pc.connectionState === 'disconnected')) call.onLost();
    };

    await pc.setLocalDescription(await pc.createOffer());
    // Send the offer with every candidate in it: the engine doesn't take them one at a time.
    await new Promise<void>((resolve) => {
      if (pc.iceGatheringState === 'complete') return resolve();
      const t = setTimeout(resolve, GATHER_MS);
      pc.addEventListener('icegatheringstatechange', () => {
        if (pc.iceGatheringState !== 'complete') return;
        clearTimeout(t);
        resolve();
      });
    });
    const res = await fetch('/api/call/offer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sdp: pc.localDescription!.sdp, type: pc.localDescription!.type, voice }),
    });
    const answer = await res.json().catch(() => ({}));
    if (!res.ok) {
      call.close();
      throw new Error(answer.error ?? `The call engine didn’t answer (${res.status})`);
    }
    await pc.setRemoteDescription({ type: answer.type, sdp: answer.sdp });
    return call;
  }

  private send(message: Record<string, unknown>): void {
    if (this.channel.readyState === 'open') this.channel.send(JSON.stringify(message));
  }

  /** Something for the agent's voice to say, after anything it's saying already. */
  say(text: string): void {
    if (text.trim()) this.send({ type: 'say', text });
  }

  /** Stop the agent's voice now, dropping what it hasn't said. */
  stop(): void {
    this.send({ type: 'stop' });
  }

  setVoice(voice: string): void {
    this.send({ type: 'voice', voice });
  }

  /** Muted: the mic sends silence, so nothing you say is heard. */
  set muted(on: boolean) {
    for (const track of this.mic.getAudioTracks()) track.enabled = !on;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.ping);
    for (const track of this.mic.getTracks()) track.stop();
    try {
      this.channel.close();
      this.pc.close();
    } catch {
      // already closed
    }
    const player = unlockedPlayer();
    if (player) player.srcObject = null;
    setAudioSession('auto');
  }
}
