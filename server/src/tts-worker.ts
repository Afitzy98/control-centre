import path from 'node:path';

// The voice model, in a process of its own (see tts.ts). It takes { id, text, voice } messages
// and answers each with { id, samples, rate } or { id, error }, one at a time.

const MODEL = 'onnx-community/Kokoro-82M-v1.0-ONNX';

const [{ KokoroTTS }, { env }] = await Promise.all([import('kokoro-js'), import('@huggingface/transformers')]);
env.cacheDir = path.join(process.env.TTS_CACHE_DIR ?? '.', 'models');
const tts = await KokoroTTS.from_pretrained(MODEL, { dtype: 'fp32', device: 'cpu' });
process.send?.({ ready: true });

type Voice = Parameters<typeof tts.generate>[1] extends infer O ? (O extends { voice?: infer V } ? V : never) : never;

let queue: Promise<unknown> = Promise.resolve();
process.on('message', (m: { id: number; text: string; voice: Voice }) => {
  queue = queue.then(async () => {
    try {
      const audio = await tts.generate(m.text, { voice: m.voice, speed: Number(process.env.TTS_SPEED ?? 1.05) });
      process.send?.({ id: m.id, samples: audio.audio, rate: audio.sampling_rate });
    } catch (err) {
      process.send?.({ id: m.id, error: err instanceof Error ? err.message : String(err) });
    }
  });
});

// ONNX Runtime aborts the process if it's torn down normally, so leave without that.
process.on('disconnect', () => process.kill(process.pid, 'SIGKILL'));
