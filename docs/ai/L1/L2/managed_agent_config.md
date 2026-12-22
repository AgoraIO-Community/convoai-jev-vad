# Managed Agent Config

> **When to Read This:** Load this document when you are changing the agent's prompt, voice, VAD behavior, model selection, session options, or wiring a bring-your-own-key (BYOK) provider on the Python side.

## Where It Lives

All managed agent configuration is in `server/src/agent.py`. The browser sends `{ channelName, rtcUid, userUid }` to `POST /startAgent`, which the FastAPI handler forwards to `agent.start(...)`. That method builds an SDK-driven agent and creates an async session.

## The Agent Builder Chain

`AsyncAgora` is constructed once at `Agent.__init__` time and held as `self.client`. The SDK is `agora-agents==3.0.0b1`, which calls the V3 Platform API (`https://agents.api.agora.io`). Agent options (`instructions`, `greeting`, `turn_detection`) live on `AgoraAgent`; transport and lifecycle options (`audio_scenario`, `idle_timeout`, `max_duration`) live on `create_async_session`.

```python
from agora_agent import AsyncAgora
from agora_agent.agentkit import Agent as AgoraAgent
from agora_agent.agentkit.vendors import OpenAI, DeepgramSTT, MiniMaxTTS

# --- at __init__ time ---
self.client = AsyncAgora(
    app_id=self.app_id,
    app_certificate=self.app_certificate,
)

# --- at start() time (Agent.configuration()) ---
agora_agent = AgoraAgent(
    client=self.client,
    instructions=ADA_PROMPT,
    greeting=self.greeting,
    turn_detection=TURN_DETECTION,  # manual SoS/EoS, interruption off/append
).with_stt(DeepgramSTT(model="nova-3", language="en")
).with_llm(OpenAI(
    model="gpt-4o-mini",
    failure_message="Please wait a moment.",
    max_history=15,
    max_tokens=1024,
    temperature=0.7,
    top_p=0.9,  # the V3 API accepts sampling values on 0.1 steps only
)).with_tts(MiniMaxTTS(model="speech-2.6-turbo", voice_id="English_captivating_female1"))

# create_async_session is synchronous; start() is async
session = agora_agent.create_async_session(
    channel=channel_name,
    agent_uid=str(agent_uid),
    remote_uids=[str(user_uid)],
    idle_timeout=30,
    max_duration=3600,
    audio_scenario="chorus",
)
agent_id = await session.start()  # V3 session ID
return {"agent_id": agent_id, "channel_name": channel_name, "status": "started"}
```

The SDK version is pinned exactly (`agora-agents==3.0.0b1`) because the V3 SDK is a pre-release. The V2 version lives on the `v2` branch. V2-only fields are gone: `advanced_features` (`enable_rtm`, `enable_tools`), `parameters` (`data_channel`, `enable_metrics`, `enable_error_message`, `silence_config`, `output_audio_codec`), `enable_string_uid` and `expires_in`. RTM, metrics and error messages are always on for V3 RTC sessions.

## Editing Each Surface

### Change the prompt

Edit the `ADA_PROMPT` string constant at the top of `agent.py`. Keep it concise — long prompts amplify LLM latency.

### Change the greeting

Change `DEFAULT_GREETING` in `server/src/agent.py`.

### Change VAD

Edit `TURN_DETECTION` in `agent.py`. This recipe keeps both boundaries manual (`{"type": "manual"}`) and interruption `{"mode": "off", "when_off": "append"}` because the Jev VAD in the browser owns every turn decision. If you switch back to server VAD, the V3 shape is flat (no `"config"` wrapper): `{"start_of_speech": {"type": "vad", ...}, "end_of_speech": {"type": "vad", ...}}`. Tuning notes for VAD mode:

- `speech_threshold` — VAD activation sensitivity (0.0–1.0). Lower values trigger on quieter audio.
- `interrupt_duration_ms` — minimum user speech before the agent yields. Lower = more responsive interruptions.
- `prefix_padding_ms` — audio captured before VAD triggers; raise if early phonemes are clipped.
- `silence_duration_ms` — silence after speech before VAD ends the turn. Raise for slow speakers.

### Swap STT / LLM / TTS

Replace the corresponding constructor:

```python
.with_stt(DeepgramSTT(model="...", language="...", api_key=os.environ.get("DEEPGRAM_API_KEY")))
.with_llm(OpenAI(model="...", api_key=os.environ.get("OPENAI_API_KEY"), base_url="https://api.openai.com/v1/chat/completions"))  # a BYO key needs base_url
.with_tts(MiniMaxTTS(model="...", voice_id="...", api_key=os.environ.get("MINIMAX_API_KEY")))
```

For a BYOK provider, document the new env var in `server/.env.example`.

### Session-Level Tuning

- `idle_timeout` (seconds) — drop to 15 for short demos.
- `max_duration` (seconds) — hard stop for the session (one hour here).
- `agent_uid` — the UID the agent occupies in the channel; must match the value the browser expects. UIDs are numeric and at most 2147483647; channel names are at most 64 UTF-8 bytes.
- `audio_scenario` — `"chorus"` for the low-latency web profile.

## Async Lifetime

`Agent` is constructed once at module import (`agent = Agent()` in `server.py`). Every request reuses the same instance. `Agent.start` returns the new session metadata; `Agent.stop(agent_id)` ends the corresponding session.

Do not hold per-request state on `Agent`. If you need correlation, use the returned `agent_id` and pass it through subsequent calls.

## Response Contract

`startAgent` returns:

```json
{
  "code": 0,
  "msg": "success",
  "data": {
    "agent_id": "string",
    "channel_name": "string",
    "status": "started"
  }
}
```

The client stores `agent_id` in `agoraData` and later passes it to `/api/stopAgent`.

Stop is idempotent: `Agent.stop` calls `session.stop()` on the in-memory session, or `self.client.stop_agent(agent_id)` when the session is not in memory (for example after a restart). A session that has already ended counts as stopped. If the stop request fails, the session is kept so the caller can retry.

`POST /interruptAgent { agentId }` calls `Agent.interrupt`, which sends the V3 `POST /sessions/{id}:interrupt`: through the in-memory session, or with `self.client.sessions.interrupt(agent_session_id=agent_id)` when the session is not in memory (another instance, a cold start or a restart). An unknown or ended session returns `400`. The web client calls it on barge-in alongside the toolkit's RTM interrupt (`useTurnController.ts`).

## Verification

`bun run verify:backend` runs `py_compile` so syntax errors surface, but it does not exercise behavior. `bun run verify:local:fastapi` runs the FastAPI app with `FakeAgent` patched in to ensure routes match expected shapes without touching the real Agora cloud.

After editing `agent.py`, run:

```bash
bun run verify:backend
bun run verify:local:fastapi
bun run verify:web:api
```

## Failure Modes

| Symptom                                                | Cause                                                                  |
| ------------------------------------------------------ | ---------------------------------------------------------------------- |
| Routes return `500 Service not properly configured`    | Missing `AGORA_APP_ID` or `AGORA_APP_CERTIFICATE`; `Agent()` raises `ValueError` at import and `agent` stays `None`. |
| `400` from `/startAgent` on a valid request            | `Agent.start` raised `ValueError` — usually missing UID fields.         |
| Agent joins but never speaks                           | TTS BYOK key missing or wrong `voice_id`.                                |
| Agent state stuck in `IDLE`                            | RTM not subscribed yet (RTM events are always on in V3).                 |
| `400 InvalidModuleParameter` on start                  | A sampling value off the 0.1 grid (for example `top_p=0.95`).            |
| Import error on `from agora_agent.agentkit import ...` | SDK version mismatch; `pip install -r server/requirements.txt`.          |

## See Also

- [Back to Architecture](../02_architecture.md)
- [Back to Workflows](../05_workflows.md)
- [Session Lifecycle](session_lifecycle.md)
