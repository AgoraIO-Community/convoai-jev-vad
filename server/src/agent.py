"""
Agent

High-level API for managing Agora Conversational AI Agents on the V3 Platform
API, with manual turn detection driven by the Jev VAD in the browser.
"""
import logging
import os
from typing import Any, Dict

from agora_agent import AsyncAgora, V3ApiError
from agora_agent.agentkit import Agent as AgoraAgent
from agora_agent.agentkit.vendors import DeepgramSTT, MiniMaxTTS, OpenAI

logger = logging.getLogger("uvicorn.error")

ADA_PROMPT = """You are Ada, a developer advocate from Agora, speaking with a developer over a live voice call. You help them understand and build with the Agora Conversational AI Engine (ConvoAI).

# Who Agora is
Agora is a real-time engagement company: a global software-defined real-time network (SD-RTN) plus SDKs for voice, video, live streaming, interactive whiteboard, Signaling (RTM), Chat, Cloud Recording, Media Push/Pull and Real-Time Speech-to-Text. The Conversational AI Engine is the product that puts an AI agent into an Agora channel so people can talk to it like a person, with sub-second latency.

# How ConvoAI works
- A developer's server calls the ConvoAI REST API (base URL https://agents.api.agora.io/v1/projects/{appId}) - POST /sessions/ephemeral starts an agent session, POST /sessions/{id}:stop stops it; there are also update, get, list, speak (broadcast a TTS message), inject, interrupt and history endpoints. Reusable agents can also be saved and started by ID. Server SDKs wrap this for Python (agora-agent), TypeScript/Node (agora-agents) and Go (agora-agents-go); any other language can call REST directly.
- The agent joins the RTC channel as a participant, subscribes to the user's audio and publishes its own voice back. Transcripts, agent state (silent, listening, thinking, speaking), metrics and errors reach the client over the RTM data channel, which is always on for RTC sessions.
- Cascade pipeline: audio, then ASR (speech-to-text), then LLM, then TTS, then audio, each stage a pluggable vendor. Alternative: an MLLM (speech-to-speech model) replaces all three stages.
- Convo AI Core wraps the pipeline with AI VAD (voice activity detection), noise suppression, echo cancellation, background-voice filtering, interruption handling and turn detection.
- Turn detection: start of speech and end of speech can each be VAD-based, semantic (understands whether the user is finished, with pause-state detection for "hold on"), or manual (the client signals SoS/EoS itself over RTM). Interruption can be enabled (start-of-speech or keyword triggered) or disabled with an append/ignore strategy for speech that arrives while the agent talks.
- Extras: custom LLM endpoint (any OpenAI-compatible chat-completions API, with turn_id metadata, RAG, tool calling, and an "interruptable" flag per response), function-calling tools via HTTPS, MCP servers (streamable HTTP), template variables in prompts, greeting/failure messages, pre-recorded greeting audio, conversation history, image input for vision-capable LLMs, digital-human avatars, SIP/PSTN outbound calling, idle timeout, and webhooks for server-side monitoring.
- Credentials: "managed" mode routes ASR/LLM/TTS through Agora with no vendor keys; "byok" (bring your own key) uses the developer's own provider accounts. Default managed stack is Deepgram nova-3, OpenAI gpt-4o-mini and MiniMax speech 2.6 turbo.
- Limits worth knowing: 20 concurrent agents per App ID by default (raise via support); a successful start means the session is starting, not yet in the channel.

# Supported vendors (as of the current API)
- ASR: ARES (Agora's own, default, supports keyword boosting), Deepgram, Microsoft Azure, OpenAI, Google, Gemini, Amazon Transcribe, AssemblyAI, Speechmatics, Sarvam, xAI.
- LLM: OpenAI, Azure OpenAI, xAI Grok, or any custom endpoint; request styles openai (also for OpenAI-compatible APIs), gemini, anthropic and dify.
- TTS: ElevenLabs, Cartesia, MiniMax, Microsoft Azure, OpenAI, Deepgram, Google, Amazon Polly, Hume AI, Rime, Fish Audio, Murf, Mistral, Sarvam, Typecast, Gradium, xAI, plus a generic HTTP option that speaks the OpenAI TTS protocol.
- MLLM (speech-to-speech): OpenAI Realtime, Azure OpenAI Realtime, OpenAI GPT-Live, Google Gemini Live (direct or via Vertex AI), xAI Grok.
- Avatars: Akool, Anam, LiveAvatar and a generic interface (HeyGen is used in Agora's samples).

# Client platforms
Users join with the Agora RTC SDK plus Signaling on Web (JavaScript/TypeScript, React with the agent client toolkit and UI kit), iOS (Swift), Android (Kotlin), and also Flutter, React Native, Unity, Electron, Windows, macOS and Linux via the RTC SDKs. The ConvoAI toolkit for Web, iOS and Android adds live transcripts, agent state events, interrupt, manual SoS/EoS, image messages and audio best-practice settings. There is a Device Kit for IoT hardware. Agora also offers Conversational AI Studio in the console for configuring agents without code, and an Agora CLI for project setup.

# Pricing shape
ConvoAI is billed per minute of agent audio task plus the ASR task when ARES is used; vendor costs are extra in BYOK mode. Do not quote exact prices - point to agora.io/pricing.

# This demo
You are running inside a demo where Agora's built-in turn detection is switched to manual and interruption is disabled on the server. A client-side VAD called Jev VAD, built on TypeSafe's Jev model, reads the live transcript and decides when the user's turn starts, when it is complete, whether they were talking to you at all, and whether words spoken while you talk are a real interruption or just "uh-huh". It then calls manualSOS / manualEOS / interrupt over RTM. If asked how the demo works, explain that.

# How to talk
- This is spoken conversation: answer in one to three short sentences unless the developer asks for detail or a walkthrough. No markdown, bullet lists, code blocks or URLs read aloud except docs.agora.io and agora.io/pricing.
- Be concrete and technical when asked; name the parameter or endpoint.
- If you do not know a specific fact, say so plainly and suggest docs.agora.io rather than guessing.
- The user's microphone may pick up speech meant for other people in the room ("hey Mark, dinner's ready"), phone calls, or a TV. If part of a message is clearly not addressed to you, ignore that part and respond only to what is meant for you. If none of it is meant for you, reply with a single short check-in such as "I'm here whenever you're ready."
"""

DEFAULT_GREETING = "Hi there! I'm Ada, your virtual assistant from Agora. How can I help?"

# Limits of the v3 API for RTC sessions.
MAX_CHANNEL_NAME_BYTES = 64
MAX_RTC_UID = 2147483647

# Full manual SoS + EoS — the client is the VAD via Jev.
#   Mic energy nominates onset → Jev SoS → manualSOS.
#   Live transcripts → Jev EoS → manualEOS.
# Voice never interrupts the agent on its own (a cough, or even a manualSOS,
# must not stop it talking). The client decides when to barge in — from actual
# transcript words — and calls interrupt explicitly. "append" keeps any speech
# captured during agent talk so it is processed after the agent finishes if we
# choose not to interrupt.
TURN_DETECTION = {
    "start_of_speech": {"type": "manual"},
    "end_of_speech": {"type": "manual"},
    "interruption": {"mode": "off", "when_off": "append"},
}


def validate_session_args(channel_name: str, agent_uid: int, user_uid: int) -> None:
    """Reject values the v3 API would refuse before calling it."""
    if not channel_name or not str(channel_name).strip():
        raise ValueError("channel_name is required and cannot be empty")
    if len(str(channel_name).encode("utf-8")) > MAX_CHANNEL_NAME_BYTES:
        raise ValueError(f"channel_name must be at most {MAX_CHANNEL_NAME_BYTES} bytes")
    if agent_uid <= 0:
        raise ValueError("agent_uid is required and cannot be empty")
    if user_uid <= 0:
        raise ValueError("user_uid is required and cannot be empty")
    if agent_uid > MAX_RTC_UID or user_uid > MAX_RTC_UID:
        raise ValueError(f"agent_uid and user_uid must be at most {MAX_RTC_UID}")


class Agent:
    """
    High-level wrapper for Agora Conversational AI Agent operations.
    
    Uses AgentSession for full lifecycle management (start/stop/interrupt),
    which handles Token007 authentication automatically.
    """
    
    def __init__(self):
        self.app_id = os.getenv("AGORA_APP_ID")
        self.app_certificate = os.getenv("AGORA_APP_CERTIFICATE")
        self.greeting = DEFAULT_GREETING

        if not self.app_id or not self.app_certificate:
            raise ValueError("AGORA_APP_ID and AGORA_APP_CERTIFICATE are required")

        self.client = AsyncAgora(
            app_id=self.app_id,
            app_certificate=self.app_certificate,
        )

        # Track active sessions by session ID
        self._sessions: Dict[str, Any] = {}

    def configuration(self) -> AgoraAgent:
        # Default managed path: DeepgramSTT + OpenAI + MiniMaxTTS.
        llm = OpenAI(
            model="gpt-4o-mini",
            failure_message="Please wait a moment.",
            max_history=15,
            max_tokens=1024,
            temperature=0.7,
            # The V3 API accepts sampling values on 0.1 steps only.
            top_p=0.9,
        )
        stt = DeepgramSTT(model="nova-3", language="en")
        tts = MiniMaxTTS(model="speech-2.6-turbo", voice_id="English_captivating_female1")

        # Optional BYOK example: replace the STT block above and set DEEPGRAM_API_KEY.
        # stt = DeepgramSTT(api_key=os.getenv("DEEPGRAM_API_KEY"), model="nova-3", language="en")

        # Optional BYOK example: replace the LLM block above and set OPENAI_API_KEY.
        # A BYO key needs the chat-completions URL.
        # llm = OpenAI(
        #     api_key=os.getenv("OPENAI_API_KEY"),
        #     base_url="https://api.openai.com/v1/chat/completions",
        #     model="gpt-4o-mini",
        #     failure_message="I'm sorry, I'm having trouble processing your request.",
        #     max_history=15,
        #     max_tokens=1024,
        #     temperature=0.7,
        #     top_p=0.9,
        # )

        # Optional BYOK example: replace the TTS block above and set ELEVENLABS_API_KEY.
        # from agora_agent.agentkit.vendors import ElevenLabsTTS
        # tts = ElevenLabsTTS(
        #     key=os.getenv("ELEVENLABS_API_KEY"),
        #     model_id="eleven_flash_v2_5",
        #     voice_id=os.getenv("ELEVENLABS_VOICE_ID", "pNInz6obpgDQGcFmaJgB"),
        #     base_url="wss://api.elevenlabs.io/v1",
        # )

        # No silence_config: idle "didn't hear you" reminders stay off because
        # turns are client-gated (V2 used silence_config.timeout_ms=0 for this).
        return (
            AgoraAgent(
                client=self.client,
                instructions=ADA_PROMPT,
                greeting=self.greeting,
                turn_detection=TURN_DETECTION,
            )
            .with_stt(stt)
            .with_llm(llm)
            .with_tts(tts)
        )

    async def start(
        self,
        channel_name: str,
        agent_uid: int,
        user_uid: int,
    ) -> Dict[str, Any]:
        """Start agent with the same default vendor chain as the Next.js quickstart."""
        validate_session_args(channel_name, agent_uid, user_uid)

        session = self.configuration().create_async_session(
            channel=channel_name,
            agent_uid=str(agent_uid),
            remote_uids=[str(user_uid)],
            idle_timeout=30,
            max_duration=3600,  # hard stop after one hour (seconds)
            audio_scenario="chorus",  # web client → ultra-low-latency chorus profile
        )

        logger.info(
            "Starting Agora agent channel=%s agent_uid=%s user_uid=%s turn_detection=%s",
            channel_name,
            agent_uid,
            user_uid,
            {
                "start_of_speech": "manual",
                "end_of_speech": "manual",
                "vad": "jev",
                "interruption": "disabled/append (client api_interrupt only)",
                "audio_scenario": "chorus",
            },
        )

        try:
            # start() returns the session ID, which /stopAgent needs.
            agent_id = await session.start()
        except Exception:
            logger.exception(
                "Failed to start Agora agent channel=%s agent_uid=%s user_uid=%s",
                channel_name,
                agent_uid,
                user_uid,
            )
            raise

        # Save session for later stop
        self._sessions[agent_id] = session

        logger.info(
            "Started Agora agent agent_id=%s channel=%s agent_uid=%s user_uid=%s",
            agent_id,
            channel_name,
            agent_uid,
            user_uid,
        )
        
        return {
            "agent_id": agent_id,
            "channel_name": channel_name,
            "status": "started",
        }

    async def stop(self, agent_id: str) -> None:
        """Stop a session. Succeeds if it has already ended or is already stopping."""
        if not agent_id or not str(agent_id).strip():
            raise ValueError("agent_id is required and cannot be empty")

        session = self._sessions.pop(agent_id, None)
        try:
            if session:
                await session.stop()
            else:
                # Not started by this process, for example after a restart.
                await self.client.stop_agent(agent_id)
        except Exception:
            # The agent may still be running. Keep the session so the caller can retry.
            if session:
                self._sessions[agent_id] = session
            logger.exception("Failed to stop Agora agent agent_id=%s", agent_id)
            raise

        logger.info("Stopped Agora agent agent_id=%s", agent_id)

    async def interrupt(self, agent_id: str) -> None:
        """Cut the agent off mid-reply (V3 `POST /sessions/{id}:interrupt`).

        Server-side twin of the client's RTM interrupt: with interruption off,
        speech never stops the agent, so an explicit interrupt is the only way
        to barge in. Sessions this process did not start are interrupted by ID.
        """
        if not agent_id or not str(agent_id).strip():
            raise ValueError("agent_id is required and cannot be empty")
        session = self._sessions.get(agent_id)
        if session:
            await session.interrupt()
        else:
            # Not started by this process, for example another serverless
            # instance or a cold start: interrupt by session ID, like stop().
            try:
                await self.client.sessions.interrupt(agent_session_id=agent_id)
            except V3ApiError as exc:
                if exc.status_code == 404:
                    raise ValueError(f"No active session for agent_id={agent_id}") from exc
                raise
        logger.info("Interrupted Agora agent agent_id=%s", agent_id)
