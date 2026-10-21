"""The voice of a call, built on Pipecat. Started by server/src/callengine.ts on a private port.

The phone connects over WebRTC (signalled through the control centre's /api/call/offer), so its
mic and our speech travel as a real call does, with the phone's echo cancellation. This process
does the hearing and the speaking; the phone still runs the conversation with the agent:

    phone mic -> Parakeet (or our whisper-server) -> turn taking (Silero VAD + Smart Turn v3)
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
import signal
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
    InterimTranscriptionFrame,
    InterruptionFrame,
    LLMContextFrame,
    OutputTransportMessageFrame,
    OutputTransportMessageUrgentFrame,
    TranscriptionFrame,
    TTSAudioRawFrame,
    TTSSpeakFrame,
    UserStartedSpeakingFrame,
    UserStoppedSpeakingFrame,
    VADUserStartedSpeakingFrame,
    VADUserStoppedSpeakingFrame,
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
from pipecat.turns.types import ProcessFrameResult
from pipecat.turns.user_start.base_user_turn_start_strategy import BaseUserTurnStartStrategy
from pipecat.turns.user_start.transcription_user_turn_start_strategy import TranscriptionUserTurnStartStrategy
from pipecat.turns.user_turn_strategies import UserTurnStrategies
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
# Set in main(): Parakeet when it's downloaded, else Whisper.
USE_PARAKEET = False


def heard(stt: SegmentedSTTService, text: str) -> list[Frame]:
    """What a segment's transcription passes on. If you started talking again before it was done,
    an interim follows it: it says more is coming, so the turn doesn't end on this segment's text
    while the next one is still being transcribed (Smart Turn would otherwise see this stale
    finalized transcript and close the turn, splitting what you said in two)."""
    frames: list[Frame] = [TranscriptionFrame(text=text, user_id="", timestamp=time_now_iso8601(), finalized=True)]
    if stt._user_speaking:
        frames.append(InterimTranscriptionFrame(text=text, user_id="", timestamp=time_now_iso8601()))
    return frames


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
        for frame in heard(self, text):
            yield frame

    async def cleanup(self):
        await super().cleanup()
        if self._session:
            await self._session.close()


# MLX keeps its GPU state per thread: the models load and run on one thread of their own.
_mlx = ThreadPoolExecutor(max_workers=1, thread_name_prefix="mlx")
_kokoro = None
_parakeet = None
PARAKEET_MODEL = os.environ.get("PARAKEET_MODEL", "mlx-community/parakeet-tdt-0.6b-v2")


def _load_parakeet():
    global _parakeet
    if _parakeet is None:
        import mlx.core as mx
        from mlx_audio.stt import load

        _parakeet = load(PARAKEET_MODEL)
        # The first pass compiles kernels: do it now, not on the first thing said.
        _parakeet.generate(mx.zeros(16000, dtype=mx.float32))
    return _parakeet


def _transcribe(pcm: bytes) -> str:
    import mlx.core as mx

    audio = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
    return _load_parakeet().generate(mx.array(audio)).text


def _cached(repo: str) -> bool:
    """Whether a model is downloaded (the call engine won't fetch gigabytes in the middle of a call)."""
    try:
        from huggingface_hub import try_to_load_from_cache

        return isinstance(try_to_load_from_cache(repo, "model.safetensors"), str)
    except Exception:
        return False


def parakeet_ready() -> bool:
    return _cached(PARAKEET_MODEL)


class ParakeetSTT(SegmentedSTTService):
    """Each stretch of speech the VAD marks, transcribed by Parakeet on the Mac's GPU: a tenth of a
    second or two where Whisper takes most of a second, so your turn ends sooner."""

    def __init__(self, **kwargs):
        super().__init__(settings=STTSettings(model=PARAKEET_MODEL, language=Language.EN), **kwargs)

    def can_generate_metrics(self) -> bool:
        return True

    @property
    def wants_wav_segments(self) -> bool:
        return False  # raw 16-bit mono at the pipeline's input rate

    async def run_stt(self, pcm: bytes):
        try:
            await self.start_ttfb_metrics()
            text = " ".join((await asyncio.get_running_loop().run_in_executor(_mlx, _transcribe, pcm)).split())
        except Exception as err:  # keep the call going
            yield ErrorFrame(error=f"Parakeet couldn't hear that: {err}")
            return
        finally:
            await self.stop_ttfb_metrics()
        seconds = len(pcm) / (2 * (self.sample_rate or 16000))
        if EMPTY.match(text) or (FILLER.match(text) and seconds < SHORT_SECONDS):
            return
        for frame in heard(self, text):
            yield frame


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


# Voices on trial against Kokoro, named "<family>-<speaker>": they stream (audio comes as it's
# made), from a thread of their own. Neither is fetched mid-call (`scripts/service.sh voice`
# downloads them); a model loads when a call starts with one of its voices, and chosen mid-call,
# the first sentence waits while it loads.
#   pocket: Kyutai's Pocket TTS, ~0.3 s to the first sound, ~6x faster than it speaks.
#   qwen: Qwen3-TTS 0.6B, ~1 s to the first sound, a little faster than it speaks.
STREAMED = {
    "pocket": {
        "repo": os.environ.get("POCKET_TTS_MODEL", "mlx-community/pocket-tts"),
        "args": lambda speaker: {"voice": speaker, "stream": True},
        "warm": "alba",
    },
    "qwen": {
        "repo": os.environ.get("QWEN_TTS_MODEL", "mlx-community/Qwen3-TTS-12Hz-0.6B-CustomVoice-bf16"),
        "args": lambda speaker: {"voice": speaker, "lang_code": "English", "stream": True, "streaming_interval": 0.32},
        "warm": "serena",
    },
}
_streamed_thread = ThreadPoolExecutor(max_workers=1, thread_name_prefix="streamed")
_streamed_models: dict = {}


def streamed_family(voice: str) -> str | None:
    """The trial family a voice belongs to, if it's downloaded."""
    family = voice.split("-", 1)[0]
    return family if family in STREAMED and "-" in voice and _cached(STREAMED[family]["repo"]) else None


def _load_streamed(family: str):
    if family not in _streamed_models:
        from mlx_audio.tts.utils import load_model

        spec = STREAMED[family]
        model = load_model(spec["repo"])
        for _ in model.generate(text="Hello.", **spec["args"](spec["warm"])):
            pass
        _streamed_models[family] = model
    return _streamed_models[family]


def _stream(family: str, speaker: str, text: str, put, stopped) -> None:
    """Runs on the trial voices' thread: hands each chunk of audio to `put` as it's made, until `stopped()`."""
    try:
        for r in _load_streamed(family).generate(text=text, **STREAMED[family]["args"](speaker)):
            if stopped():
                break
            put(np.asarray(r.audio, dtype=np.float32).reshape(-1))
    finally:
        put(None)


def _pcm(audio: np.ndarray) -> bytes:
    return (np.clip(audio, -1.0, 1.0) * 32767).astype("<i2").tobytes()


class KokoroMLXTTS(TTSService):
    """Kokoro on the Mac's GPU through mlx-audio: a sentence in a fraction of a second. The voices
    on trial (STREAMED) are streamed by their own models instead."""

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
        voice = self._settings.voice or DEFAULT_VOICE
        family = streamed_family(voice)
        if family:
            async for frame in self._streamed_tts(family, voice.split("-", 1)[1], text, context_id):
                yield frame
            return
        if voice.split("-", 1)[0] in STREAMED:  # on trial but not downloaded
            voice = DEFAULT_VOICE
        try:
            await self.start_tts_usage_metrics(text)
            loop = asyncio.get_running_loop()
            parts = await loop.run_in_executor(_mlx, _speak, text, voice)
            await self.stop_ttfb_metrics()
            # Goes out in step with the audio: the phone shows the sentence as it's heard.
            yield OutputTransportMessageFrame(message={"type": "saying", "text": text})
            for audio in parts:
                yield TTSAudioRawFrame(audio=_pcm(audio), sample_rate=24000, num_channels=1, context_id=context_id)
        except Exception as err:  # one bad sentence shouldn't end the call
            yield ErrorFrame(error=f"Kokoro couldn't say that: {err}")
        finally:
            await self.stop_ttfb_metrics()

    async def _streamed_tts(self, family: str, speaker: str, text: str, context_id: str):
        loop = asyncio.get_running_loop()
        chunks: asyncio.Queue = asyncio.Queue()
        stop = False
        # Cut off (you talked over it): the thread stops making the rest of the sentence.
        job = loop.run_in_executor(
            _streamed_thread, _stream, family, speaker, text, lambda c: loop.call_soon_threadsafe(chunks.put_nowait, c), lambda: stop
        )
        try:
            await self.start_tts_usage_metrics(text)
            first = True
            while (audio := await chunks.get()) is not None:
                if first:
                    first = False
                    await self.stop_ttfb_metrics()
                    yield OutputTransportMessageFrame(message={"type": "saying", "text": text})
                yield TTSAudioRawFrame(audio=_pcm(audio), sample_rate=24000, num_channels=1, context_id=context_id)
            await job
        except Exception as err:
            yield ErrorFrame(error=f"{family} couldn't say that: {err}")
        finally:
            stop = True
            await self.stop_ttfb_metrics()


# What people say to show they're listening, not to take a turn. Said over the agent's voice, they
# don't stop it.
BACKCHANNEL = re.compile(
    r"^(?:\s*(?:h*m+|mm+-?hm+|m+-?hm+|uh-?huh|ah+|oh+|yeah|yep|yes|yup|ok(?:ay)?|right|sure|cool|nice|great|"
    r"got it|i see|true|exactly|totally|alright|all right|fine|perfect|wow|haha|ha)[\s.,!?…-]*)+$",
    re.I,
)
# What speech-to-text makes of a loud or odd "mm-hm": one short word of just these sounds ("Mahan",
# "Mhmm", "Ahah"), but not "nah" or "na", which disagree.
MUMBLE = re.compile(r"^\s*(?!na+h?\b)[mhaun]{2,6}[\s.,!?…-]*$", re.I)


def backchannel(text: str) -> bool:
    return bool(BACKCHANNEL.match(text) or MUMBLE.match(text))


# Talking over the voice for this long is a turn, backchannel or not: someone with something to say.
BARGE_IN_SECS = 1.0


class BargeIn(BaseUserTurnStartStrategy):
    """When your turn starts. While the agent's voice is quiet, as soon as you make a sound (VAD).
    While it's speaking, only once you've said something that isn't a backchannel ("mm-hm",
    "yeah", "okay"), or kept talking for a second: so listening noises, and the voice's own echo,
    don't cut it off, but "wait" or "no, hang on" does."""

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self._bot_speaking = False
        self._long: asyncio.Task | None = None

    def _cancel_long(self):
        if self._long:
            self._long.cancel()
            self._long = None

    async def _talked_long(self):
        await asyncio.sleep(BARGE_IN_SECS)
        self._long = None
        await self.trigger_user_turn_started()

    async def handle_user_turn_started(self):
        self._cancel_long()

    async def cleanup(self):
        self._cancel_long()
        await super().cleanup()

    async def process_frame(self, frame: Frame) -> ProcessFrameResult:
        if isinstance(frame, BotStartedSpeakingFrame):
            self._bot_speaking = True
        elif isinstance(frame, BotStoppedSpeakingFrame):
            self._bot_speaking = False
        elif isinstance(frame, VADUserStartedSpeakingFrame):
            if not self._bot_speaking:
                await self.trigger_user_turn_started()
                return ProcessFrameResult.STOP
            self._cancel_long()
            self._long = asyncio.create_task(self._talked_long())
        elif isinstance(frame, VADUserStoppedSpeakingFrame):
            self._cancel_long()
        elif isinstance(frame, TranscriptionFrame) and self._bot_speaking and frame.text.strip():
            # Heard has already dropped backchannels: anything else said over the voice is a turn.
            await self.trigger_user_turn_started()
            return ProcessFrameResult.STOP
        return ProcessFrameResult.CONTINUE


class Heard(FrameProcessor):
    """Between hearing and turn taking: passes on each stretch transcribed, for the phone, and drops
    a backchannel said over the agent's voice ("mm-hm" while it talks), which isn't a turn and
    shouldn't open the next one either."""

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self._bot_speaking = False

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if isinstance(frame, BotStartedSpeakingFrame):
            self._bot_speaking = True
        elif isinstance(frame, BotStoppedSpeakingFrame):
            self._bot_speaking = False
        elif isinstance(frame, TranscriptionFrame) and frame.text:
            if self._bot_speaking and backchannel(frame.text):
                logger.debug(f"Backchannel over the voice: {frame.text!r}")
                return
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
    stt = ParakeetSTT() if USE_PARAKEET else WhisperServerSTT(WHISPER_URL)
    tts = KokoroMLXTTS(voice)
    context = LLMContext()
    # Silero hears speech; Smart Turn (the default stop strategy) judges whether you've finished
    # or are only pausing. A turn that ends with nothing heard is left alone.
    user, _assistant = LLMContextAggregatorPair(
        context,
        user_params=LLMUserAggregatorParams(
            vad_analyzer=SileroVADAnalyzer(),
            empty_user_turn=None,
            # BargeIn, then (as by default) any transcript outside a turn starts one.
            user_turn_strategies=UserTurnStrategies(start=[BargeIn(), TranscriptionUserTurnStartStrategy()]),
        ),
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
    global USE_PARAKEET
    USE_PARAKEET = os.environ.get("CALL_STT", "parakeet") == "parakeet" and parakeet_ready()
    logger.info(f"Hearing with {'Parakeet' if USE_PARAKEET else 'Whisper'}")

    handler = SmallWebRTCRequestHandler()
    calls: set[asyncio.Task] = set()

    async def offer(request: web.Request):
        body = await request.json()
        voice = str(body.get("voice") or DEFAULT_VOICE)
        # A voice on trial loads only for a call that wants it, before it connects: loading it
        # starves the call's audio for several seconds.
        if family := streamed_family(voice):
            await asyncio.get_running_loop().run_in_executor(_streamed_thread, _load_streamed, family)

        async def start(connection):
            task = asyncio.create_task(run_call(connection, voice))
            calls.add(task)
            task.add_done_callback(calls.discard)

        answer = await handler.handle_web_request(
            SmallWebRTCRequest(sdp=body["sdp"], type=body["type"], pc_id=body.get("pc_id"), restart_pc=body.get("restart_pc")),
            start,
        )
        return web.json_response(answer)

    loaded = asyncio.Event()

    async def health(_request):
        # Not ready until the models are loaded: loading starves the call's audio, so a call that
        # started meanwhile would go deaf for its first seconds. The phone shows "Connecting".
        status = 200 if loaded.is_set() else 503
        return web.json_response({"ok": loaded.is_set(), "calls": len(calls), "stt": "parakeet" if USE_PARAKEET else "whisper"}, status=status)

    async def load():
        global USE_PARAKEET
        loop = asyncio.get_running_loop()
        if USE_PARAKEET:
            try:
                await loop.run_in_executor(_mlx, _load_parakeet)
            except Exception as err:
                logger.error(f"Parakeet didn't load, hearing with Whisper: {err}")
                USE_PARAKEET = False
        try:
            await loop.run_in_executor(_mlx, _load_kokoro)
        except Exception as err:  # no voice, no calls: exit, and calls go the old way
            logger.error(f"Kokoro didn't load: {err}")
            os._exit(1)
        loaded.set()

    async def warm(app):
        app["loader"] = asyncio.create_task(load())

    app = web.Application()
    app.router.add_post("/offer", offer)
    app.router.add_get("/health", health)
    app.on_startup.append(warm)
    # Either way, exit at once rather than wait on a model still loading in its thread (a port
    # already taken would otherwise leave this process hanging, never answering).
    # Stopped (the control centre sends SIGTERM): go at once. aiohttp's graceful shutdown can wait
    # forever on a call's pipeline or a model loading in its thread, holding the port.
    signal.signal(signal.SIGTERM, lambda *_: os._exit(0))
    signal.signal(signal.SIGINT, lambda *_: os._exit(0))
    try:
        web.run_app(
            app,
            host="127.0.0.1",
            port=args.port,
            handle_signals=False,
            print=lambda *_: logger.info(f"Call engine on {args.port}"),
        )
    except BaseException as err:
        logger.error(f"Call engine stopped: {err!r}")
        os._exit(1)
    os._exit(0)


if __name__ == "__main__":
    main()
