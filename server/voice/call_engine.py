"""The voice of a call, built on Pipecat. Started by server/src/callengine.ts on a private port.

The phone connects over WebRTC (signalled through the control centre's /api/call/offer), so its
mic and our speech travel as a real call does, with the phone's echo cancellation. This process
does the hearing and the speaking; the phone still runs the conversation with the agent:

    phone mic -> Whisper (our whisper-server) -> turn taking (Silero VAD + Smart Turn v3)
      -> bridge -> Kokoro (MLX) -> phone speaker

The bridge tells the phone over the WebRTC data channel what it heard ("heard" as you speak,
"turn" once you've finished), when you start talking ("user-started", which also cuts the
agent's voice off), and when the agent's voice starts and stops. The phone sends back what to
say ("say"), "stop" to cut the voice off, and "voice" to change it.
"""

import argparse
import asyncio
import os
import re
import sys
from concurrent.futures import ThreadPoolExecutor

import aiohttp
import numpy as np
from aiohttp import web
from loguru import logger
from pipecat.audio.vad.silero import SileroVADAnalyzer
from pipecat.frames.frames import (
    BotStartedSpeakingFrame,
    BotStoppedSpeakingFrame,
    ErrorFrame,
    Frame,
    InterruptionFrame,
    LLMContextFrame,
    OutputTransportMessageFrame,
    OutputTransportMessageUrgentFrame,
    TranscriptionFrame,
    TTSAudioRawFrame,
    TTSSpeakFrame,
    UserStartedSpeakingFrame,
    UserStoppedSpeakingFrame,
)
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.worker import PipelineParams, PipelineWorker
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.processors.aggregators.llm_response_universal import (
    LLMContextAggregatorPair,
    LLMUserAggregatorParams,
)
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor
from pipecat.services.settings import STTSettings, TTSSettings
from pipecat.services.stt_service import SegmentedSTTService
from pipecat.services.tts_service import TTSService
from pipecat.transcriptions.language import Language
from pipecat.transports.base_transport import TransportParams
from pipecat.transports.smallwebrtc.request_handler import SmallWebRTCRequest, SmallWebRTCRequestHandler
from pipecat.transports.smallwebrtc.transport import SmallWebRTCTransport
from pipecat.utils.time import time_now_iso8601
from pipecat.workers.runner import WorkerRunner

logger.remove()
logger.add(sys.stderr, level=os.environ.get("CALL_ENGINE_LOG", "INFO"))

WHISPER_URL = os.environ.get("WHISPER_URL", "http://127.0.0.1:4611")
DEFAULT_VOICE = "af_heart"
# A touch quicker than Kokoro's own pace, which sounds slow on a call (as tts.ts does).
SPEED = 1.12

# What Whisper writes for silence or a noise, and what it makes up from a breath (as stt.ts).
EMPTY = re.compile(r"^[\s.,!?…-]*$|^\s*[\[(*].*[\])*]\s*$")
FILLER = re.compile(r"^\s*(thanks for watching|you)[.!]?\s*$", re.I)
SHORT_SECONDS = 2.5


class WhisperServerSTT(SegmentedSTTService):
    """Each stretch of speech the VAD marks, transcribed by the whisper-server the control centre runs."""

    def __init__(self, url: str, **kwargs):
        super().__init__(settings=STTSettings(model="large-v3-turbo", language=Language.EN), **kwargs)
        self._url = url
        self._session: aiohttp.ClientSession | None = None

    def can_generate_metrics(self) -> bool:
        return True

    async def run_stt(self, audio: bytes):
        self._session = self._session or aiohttp.ClientSession()
        form = aiohttp.FormData()
        form.add_field("file", audio, filename="speech.wav", content_type="audio/wav")
        form.add_field("response_format", "json")
        form.add_field("temperature", "0")
        try:
            await self.start_ttfb_metrics()
            async with self._session.post(f"{self._url}/inference", data=form) as res:
                if res.status != 200:
                    yield ErrorFrame(error=f"Whisper answered {res.status}")
                    return
                text = " ".join(str((await res.json()).get("text", "")).split())
        except Exception as err:  # Whisper stopped or restarting: say so, keep the call going
            yield ErrorFrame(error=f"Couldn't reach Whisper: {err}")
            return
        finally:
            await self.stop_ttfb_metrics()
        # WAV header aside, 16-bit mono at the pipeline's input rate.
        seconds = max(0, len(audio) - 44) / (2 * (self.sample_rate or 16000))
        if EMPTY.match(text) or (FILLER.match(text) and seconds < SHORT_SECONDS):
            return
        yield TranscriptionFrame(text=text, user_id="", timestamp=time_now_iso8601(), finalized=True)

    async def cleanup(self):
        await super().cleanup()
        if self._session:
            await self._session.close()


# MLX keeps its GPU state per thread: the model loads and runs on one thread of its own.
_mlx = ThreadPoolExecutor(max_workers=1, thread_name_prefix="kokoro")
_kokoro = None


def _load_kokoro():
    global _kokoro
    if _kokoro is None:
        from mlx_audio.tts.utils import load_model

        _kokoro = load_model(os.environ.get("KOKORO_MODEL", "prince-canuma/Kokoro-82M"))
        # The first sentence is slow (the pipeline and its word lists load): get it over with.
        list(_kokoro.generate(text="Hello.", voice=DEFAULT_VOICE, speed=SPEED, lang_code="a"))
    return _kokoro


def _speak(text: str, voice: str) -> list[np.ndarray]:
    model = _load_kokoro()
    # Voices starting "b" are British English; the rest American.
    lang = "b" if voice.startswith("b") else "a"
    return [np.asarray(r.audio, dtype=np.float32).reshape(-1) for r in model.generate(text=text, voice=voice, speed=SPEED, lang_code=lang)]


class KokoroMLXTTS(TTSService):
    """Kokoro on the Mac's GPU through mlx-audio: a sentence in a fraction of a second."""

    def __init__(self, voice: str, **kwargs):
        super().__init__(
            push_start_frame=True,
            push_stop_frames=True,
            sample_rate=24000,
            settings=TTSSettings(model=None, voice=voice, language=Language.EN),
            **kwargs,
        )

    def can_generate_metrics(self) -> bool:
        return True

    def set_voice(self, voice: str):
        self._settings.voice = voice

    async def run_tts(self, text: str, context_id: str):
        try:
            await self.start_tts_usage_metrics(text)
            loop = asyncio.get_running_loop()
            parts = await loop.run_in_executor(_mlx, _speak, text, self._settings.voice or DEFAULT_VOICE)
            await self.stop_ttfb_metrics()
            # Goes out in step with the audio: the phone shows the sentence as it's heard.
            yield OutputTransportMessageFrame(message={"type": "saying", "text": text})
            for audio in parts:
                pcm = (np.clip(audio, -1.0, 1.0) * 32767).astype("<i2").tobytes()
                yield TTSAudioRawFrame(audio=pcm, sample_rate=24000, num_channels=1, context_id=context_id)
        except Exception as err:  # one bad sentence shouldn't end the call
            yield ErrorFrame(error=f"Kokoro couldn't say that: {err}")
        finally:
            await self.stop_ttfb_metrics()


class Heard(FrameProcessor):
    """Passes on each stretch Whisper transcribes as you talk, for the call's caption."""

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if isinstance(frame, TranscriptionFrame) and frame.text:
            await self.push_frame(OutputTransportMessageUrgentFrame(message={"type": "heard", "text": frame.text}))
        await self.push_frame(frame, direction)


class Bridge(FrameProcessor):
    """Where an LLM would be: hands your finished turns to the phone and speaks what it sends back."""

    def __init__(self, context: LLMContext, tts: KokoroMLXTTS, **kwargs):
        super().__init__(**kwargs)
        self._context = context
        self._tts = tts

    async def send(self, message: dict):
        await self.push_frame(OutputTransportMessageUrgentFrame(message=message))

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if isinstance(frame, LLMContextFrame):
            # Your turn is over: what you said goes to the phone, which sends it to the agent.
            said = " ".join(
                m["content"] if isinstance(m.get("content"), str) else " ".join(p.get("text", "") for p in m.get("content") or [] if isinstance(p, dict))
                for m in self._context.get_messages()
                if isinstance(m, dict) and m.get("role") == "user"
            ).strip()
            self._context.set_messages([])
            if said:
                await self.send({"type": "turn", "text": said})
            return
        if isinstance(frame, UserStartedSpeakingFrame):
            await self.send({"type": "user-started"})
        elif isinstance(frame, UserStoppedSpeakingFrame):
            await self.send({"type": "user-stopped"})
        elif isinstance(frame, BotStartedSpeakingFrame) and direction == FrameDirection.UPSTREAM:
            await self.send({"type": "bot-started"})
        elif isinstance(frame, BotStoppedSpeakingFrame) and direction == FrameDirection.UPSTREAM:
            await self.send({"type": "bot-stopped"})
        elif isinstance(frame, InterruptionFrame) and direction == FrameDirection.DOWNSTREAM:
            await self.send({"type": "interrupted"})
        await self.push_frame(frame, direction)

    async def on_message(self, message: dict):
        kind = message.get("type")
        if kind == "say" and str(message.get("text", "")).strip():
            await self.push_frame(TTSSpeakFrame(text=str(message["text"])))
        elif kind == "stop":
            await self.broadcast_interruption()
        elif kind == "voice" and message.get("voice"):
            self._tts.set_voice(str(message["voice"]))


async def run_call(connection, voice: str):
    transport = SmallWebRTCTransport(
        webrtc_connection=connection,
        params=TransportParams(audio_in_enabled=True, audio_out_enabled=True),
    )
    stt = WhisperServerSTT(WHISPER_URL)
    tts = KokoroMLXTTS(voice)
    context = LLMContext()
    # Silero hears speech; Smart Turn (the default stop strategy) judges whether you've finished
    # or are only pausing. A turn that ends with nothing heard is left alone.
    user, _assistant = LLMContextAggregatorPair(
        context,
        user_params=LLMUserAggregatorParams(vad_analyzer=SileroVADAnalyzer(), empty_user_turn=None),
    )
    bridge = Bridge(context, tts)
    pipeline = Pipeline([transport.input(), stt, Heard(), user, bridge, tts, transport.output()])
    worker = PipelineWorker(
        pipeline,
        params=PipelineParams(audio_in_sample_rate=16000, audio_out_sample_rate=24000, enable_metrics=True),
        # The phone speaks our own small protocol over the data channel, not RTVI.
        enable_rtvi=False,
    )
    runner = WorkerRunner(handle_sigint=False)
    await runner.add_workers(worker)

    @transport.event_handler("on_app_message")
    async def on_app_message(_transport, message, *_):
        if isinstance(message, dict):
            await bridge.on_message(message)

    @transport.event_handler("on_client_connected")
    async def on_client_connected(_transport, _client):
        logger.info("Call connected")
        await bridge.send({"type": "ready"})

    @transport.event_handler("on_client_disconnected")
    async def on_client_disconnected(_transport, _client):
        logger.info("Call ended")
        await runner.cancel()

    await runner.run()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, required=True)
    args = parser.parse_args()

    handler = SmallWebRTCRequestHandler()
    calls: set[asyncio.Task] = set()

    async def offer(request: web.Request):
        body = await request.json()
        voice = str(body.get("voice") or DEFAULT_VOICE)

        async def start(connection):
            task = asyncio.create_task(run_call(connection, voice))
            calls.add(task)
            task.add_done_callback(calls.discard)

        answer = await handler.handle_web_request(
            SmallWebRTCRequest(sdp=body["sdp"], type=body["type"], pc_id=body.get("pc_id"), restart_pc=body.get("restart_pc")),
            start,
        )
        return web.json_response(answer)

    async def health(_request):
        return web.json_response({"ok": True, "calls": len(calls), "voice": _kokoro is not None})

    async def warm(app):
        # Load Kokoro now, so the first reply isn't kept waiting.
        asyncio.get_running_loop().run_in_executor(_mlx, _load_kokoro)

    app = web.Application()
    app.router.add_post("/offer", offer)
    app.router.add_get("/health", health)
    app.on_startup.append(warm)
    web.run_app(app, host="127.0.0.1", port=args.port, print=lambda *_: logger.info(f"Call engine on {args.port}"))


if __name__ == "__main__":
    main()
