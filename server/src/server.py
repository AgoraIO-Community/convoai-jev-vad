# -*- coding: utf-8 -*-
"""
Agora Agent & Token Service

HTTP APIs:
- GET  /get_config     -> Agent.generate_config()
- POST /startAgent     -> Agent.start()
- POST /stopAgent      -> Agent.stop()
- POST /interruptAgent -> Agent.interrupt() (V3 session :interrupt)
- POST /judgeTurn      -> Jev turn judgment
- POST /clientLog      -> client turn timeline into the server log
"""
import json
import logging
import os
import random
import time
from typing import Any, Dict, Optional
from dotenv import load_dotenv

# The Agora CLI writes the Python quickstart environment to server/.env.
_base_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
load_dotenv(os.path.join(_base_dir, '.env'), override=True)

from fastapi import APIRouter, FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from agora_agent import generate_client_token
from agent import MAX_CHANNEL_NAME_BYTES, MAX_RTC_UID, Agent
from jev_eos import judge_turn

logger = logging.getLogger("uvicorn.error")


def _log_route_error(route: str, exc: Exception, **context) -> None:
    """Log route failures with safe request context and a traceback."""
    safe_context = {key: value for key, value in context.items() if value is not None}
    logger.exception(
        "Request failed route=%s context=%s error_type=%s error=%s",
        route,
        safe_context,
        type(exc).__name__,
        exc,
    )


def _to_http_error(exc: Exception) -> HTTPException:
    """Convert SDK exceptions to HTTP errors"""
    if isinstance(exc, ValueError):
        return HTTPException(status_code=400, detail=str(exc))
    if isinstance(exc, RuntimeError):
        return HTTPException(status_code=500, detail=str(exc))
    return HTTPException(status_code=500, detail=f"Internal error: {exc}")

try:
    agent = Agent()
except ValueError as e:
    logger.exception(
        "Failed to initialize Agora Agent SDK. Service will fail if endpoints are called without proper configuration: %s",
        e,
    )
    agent = None


# FastAPI application
app = FastAPI(
    title="Agora Agent & Token Service",
    version="2.0.0",
    description="Agora Conversational AI service",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

router = APIRouter()


# Request models
class StartAgentRequest(BaseModel):
    """Request body for POST /startAgent"""
    channelName: str
    rtcUid: int
    userUid: int
    # Accepted for compatibility with older clients. The V3 API has no
    # output_audio_codec setting, so these parameters are ignored.
    parameters: Optional[Dict[str, Any]] = None


class StopAgentRequest(BaseModel):
    """Request body for POST /stopAgent"""
    agentId: str


class InterruptAgentRequest(BaseModel):
    """Request body for POST /interruptAgent"""
    agentId: str


class JudgeTurnRequest(BaseModel):
    """Request body for POST /judgeTurn — all text-side Jev VAD judgments."""
    transcript: str
    # Role-tagged turns: [{"role": "user"|"assistant", "text": "..."}]
    recent_turns: Optional[list[Any]] = None
    # Mic silence since the last recognised word ended (soft-VAD re-judge).
    silence_ms: Optional[float] = None
    # Earlier partials of this turn: [{"text": "...", "ms_ago": 1200}, ...]
    trajectory: Optional[list[Dict[str, Any]]] = None
    turn_elapsed_ms: Optional[float] = None
    # ASR finality signals from the toolkit transcript item.
    asr_final: Optional[bool] = None
    stable_word_ratio: Optional[float] = None
    # "speaking"/"thinking" enables the taking_floor (barge-in) judgment.
    agent_state: Optional[str] = None
    assistant_current_speech: Optional[str] = None
    # Live overrides from the in-call config panel (fall back to env).
    thresholds: Optional[Dict[str, float]] = None


class ClientLogRequest(BaseModel):
    """Client-side Jev VAD timeline, batched — lands in the server log next to Jev verdicts."""
    entries: list[Dict[str, Any]]


# API endpoints
def _generate_channel_name() -> str:
    return f"ai-conversation-{int(time.time())}-{random.randint(1000, 9999)}"


@router.get("/get_config")
async def get_config(
    channel: Optional[str] = Query(default=None),
    uid: Optional[int] = Query(default=None),
):
    """Generate connection configuration"""
    if agent is None:
        raise HTTPException(
            status_code=500,
            detail="Service not properly configured. Please check environment variables.",
        )

    if uid is not None and uid > MAX_RTC_UID:
        raise HTTPException(status_code=400, detail=f"uid must be at most {MAX_RTC_UID}")
    if channel is not None and len(channel.encode("utf-8")) > MAX_CHANNEL_NAME_BYTES:
        raise HTTPException(
            status_code=400,
            detail=f"channel must be at most {MAX_CHANNEL_NAME_BYTES} bytes",
        )

    try:
        # Agora RTC accepts uid=0 as "auto assign", but RTM token subjects cannot
        # use 0. Replace missing, zero, or negative values with a generated UID.
        user_uid = random.randint(1000, 9999999) if uid is None or uid <= 0 else uid
        agent_uid = str(random.randint(10000000, 99999999))
        channel_name = channel or _generate_channel_name()

        # Get credentials from environment
        app_id = os.getenv("AGORA_APP_ID")
        app_certificate = os.getenv("AGORA_APP_CERTIFICATE")

        # One-hour RTC + RTM token for the client: it can join the channel and read
        # agent events over RTM, but cannot call the Conversational AI REST API.
        token = generate_client_token(
            app_id=app_id,
            app_certificate=app_certificate,
            channel_name=channel_name,
            uid=user_uid,
            token_expire=3600,
        )

        config_data = {
            "app_id": app_id,
            "token": token,
            "uid": str(user_uid),
            "channel_name": channel_name,
            "agent_uid": agent_uid,
        }

        return {
            "code": 0,
            "data": config_data,
            "msg": "success",
        }
    except Exception as e:
        _log_route_error("/get_config", e, channel=channel, uid=uid)
        raise _to_http_error(e)


@router.post("/startAgent")
async def start_agent(request: StartAgentRequest):
    """Start agent in a channel"""
    if agent is None:
        raise HTTPException(
            status_code=500,
            detail="Service not properly configured. Please check environment variables.",
        )

    try:
        result = await agent.start(
            channel_name=request.channelName,
            agent_uid=request.rtcUid,
            user_uid=request.userUid,
        )
        return {"code": 0, "msg": "success", "data": result}
    except Exception as e:
        _log_route_error(
            "/startAgent",
            e,
            channelName=request.channelName,
            rtcUid=request.rtcUid,
            userUid=request.userUid,
        )
        raise _to_http_error(e)


@router.post("/stopAgent")
async def stop_agent(request: StopAgentRequest):
    """Stop agent by ID"""
    if agent is None:
        raise HTTPException(
            status_code=500,
            detail="Service not properly configured. Please check environment variables.",
        )

    try:
        await agent.stop(request.agentId)
        return {"code": 0, "msg": "success"}
    except Exception as e:
        _log_route_error("/stopAgent", e, agentId=request.agentId)
        raise _to_http_error(e)


@router.post("/interruptAgent")
async def interrupt_agent(request: InterruptAgentRequest):
    """Interrupt a speaking agent (V3 `POST /sessions/{id}:interrupt`).

    REST counterpart of the toolkit's RTM interrupt. Interruption is off on the
    server, so an explicit interrupt is the only way to cut the agent off.
    """
    if agent is None:
        raise HTTPException(
            status_code=500,
            detail="Service not properly configured. Please check environment variables.",
        )

    try:
        await agent.interrupt(request.agentId)
        return {"code": 0, "msg": "success"}
    except Exception as e:
        _log_route_error("/interruptAgent", e, agentId=request.agentId)
        raise _to_http_error(e)


@router.post("/judgeTurn")
async def judge_turn_route(request: JudgeTurnRequest):
    """One Jev call: turn_complete, holding_floor, addressed_to_agent, taking_floor."""
    try:
        result = await judge_turn(
            request.transcript,
            recent_turns=request.recent_turns,
            silence_ms=request.silence_ms,
            trajectory=request.trajectory,
            turn_elapsed_ms=request.turn_elapsed_ms,
            asr_final=request.asr_final,
            stable_word_ratio=request.stable_word_ratio,
            agent_state=request.agent_state,
            assistant_current_speech=request.assistant_current_speech,
            thresholds=request.thresholds,
        )
        return {"code": 0, "msg": "success", "data": result}
    except RuntimeError as e:
        _log_route_error("/judgeTurn", e)
        raise HTTPException(status_code=503, detail=str(e))
    except Exception as e:
        _log_route_error(
            "/judgeTurn",
            e,
            transcript_len=len(request.transcript or ""),
            agent_state=request.agent_state,
        )
        raise _to_http_error(e)


@router.post("/clientLog")
async def client_log_route(request: ClientLogRequest):
    """Mirror the client's turn timeline into the server log for post-hoc analysis."""
    for entry in request.entries[:200]:
        at = entry.get("at")
        stamp = (
            time.strftime("%H:%M:%S", time.localtime(at / 1000)) + f".{int(at % 1000):03d}"
            if isinstance(at, (int, float))
            else "-"
        )
        detail = entry.get("detail")
        detail_s = "" if detail is None else json.dumps(detail, default=str)
        logger.info("client %s %s %s", stamp, entry.get("kind", "?"), detail_s[:400])
    return {"code": 0, "msg": "success"}


app.include_router(router)


if __name__ == "__main__":
    import uvicorn

    port = int(os.getenv("PORT", "8000"))
    uvicorn.run(app, host="0.0.0.0", port=port)
