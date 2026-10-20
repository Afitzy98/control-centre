"""Kokoro text-to-speech on the Mac's GPU (MLX), for voice calls. Started by server/src/tts.ts.

Reads one JSON request a line on stdin: {"id", "text", "voice", "speed"}. Answers each on stdout
with a frame: two little-endian uint32 lengths (header, payload), a JSON header ({"id", "rate"}
or {"id", "error"}), then the audio as 16-bit mono PCM. The first frame is {"ready": true}.
"""

import json
import os
import struct
import sys

# Libraries print to stdout as they load; keep that free for frames and send their chatter to stderr.
frames = os.fdopen(os.dup(1), "wb")
os.dup2(2, 1)

import numpy as np  # noqa: E402
from mlx_audio.tts.utils import load_model  # noqa: E402

model = load_model(os.environ.get("KOKORO_MODEL", "prince-canuma/Kokoro-82M"))


def speak(text, voice, speed):
    # Voices starting "b" are British English; the rest American.
    lang = "b" if voice.startswith("b") else "a"
    parts = [np.asarray(r.audio, dtype=np.float32).reshape(-1) for r in model.generate(text=text, voice=voice, speed=speed, lang_code=lang)]
    return np.concatenate(parts) if parts else np.zeros(0, dtype=np.float32)


def send(header, payload=b""):
    head = json.dumps(header).encode()
    frames.write(struct.pack("<II", len(head), len(payload)) + head + payload)
    frames.flush()


# The first sentence is slow (the pipeline and its word lists load): get that over with now.
speak("Hello.", "af_heart", 1.0)
send({"ready": True})

for line in sys.stdin:
    if not line.strip():
        continue
    req = json.loads(line)
    try:
        audio = speak(req["text"], req.get("voice", "af_heart"), float(req.get("speed", 1.0)))
        pcm = (np.clip(audio, -1.0, 1.0) * 32767).astype("<i2").tobytes()
        send({"id": req["id"], "rate": 24000}, pcm)
    except Exception as err:  # one bad sentence shouldn't end the call
        send({"id": req["id"], "error": str(err)})
