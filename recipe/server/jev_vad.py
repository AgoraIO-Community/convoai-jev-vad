"""
Jev VAD — server side (FastAPI router).

One endpoint, POST /judgeTurn, that asks TypeSafe's Jev model two questions
about the live transcript of the user's current turn:

  turn_complete  Has the user finished and handed the floor to the agent?
  taking_floor   (only while the agent is talking) Are these words a real
                 interruption, or just a backchannel like "uh-huh"?

Jev never hears audio — it only sees the streaming ASR text plus a little
client-measured timing — so the prompts say so explicitly.

Requirements:
    pip install fastapi typesafe-sdk
    export TYPESAFE_API_KEY=...

Mount it:
    from jev_vad import router as jev_router
    app.include_router(jev_router)
"""

from __future__ import annotations

import os
import time
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel
from typesafe_sdk import AsyncTypeSafeClient, Noul

router = APIRouter()

# ─── Thresholds (override via env; the client can also pass them per request) ──

EOS_THRESHOLD = float(os.getenv("JEV_EOS_THRESHOLD", "0.72"))
BARGE_IN_THRESHOLD = float(os.getenv("JEV_BARGE_IN_THRESHOLD", "0.5"))

# ─── Prompts ────────────────────────────────────────────────────────────────

SETTING = (
    "Voice call between a person and an AI voice assistant. Turn-taking is "
    "natural speech, not push-to-talk. The assistant replies as soon as the "
    "user's turn is judged complete."
)

TRANSCRIPT_NOTES = (
    "current_user_transcript is a live partial from a streaming speech "
    "recognizer: its best guess so far, not a final transcript. Punctuation "
    "is inserted automatically — a trailing period or question mark is NOT "
    "evidence the user finished. Fillers (um, uh, so), repeated words and "
    "self-corrections are normal speech. Hums, breaths and coughs are usually "
    "not transcribed at all. silence_since_last_word_ms is how long the "
    "microphone has been quiet since the last recognised word (absent = the "
    "user is still making sound)."
)

EOS_INSTRUCTIONS = (
    "You are the end-of-turn detector. You do NOT hear audio; you only see the "
    "recognizer's text so far and the client-measured silence. Decide whether "
    "the user has finished what they wanted to say and now expects the "
    "assistant to respond. Use conversation_history: if the assistant just "
    "asked a question, a short direct answer ('yes', 'I don't know', 'the "
    "second one') is a complete turn — do not wait for elaboration that was "
    "never promised. A sentence can be grammatically complete yet clearly a "
    "lead-in ('I have a question.', 'So here's the thing.'). Trailing "
    "connectors (and, but, so, because) and announced-but-unsaid content mean "
    "not complete. Within-turn pauses are usually under ~800 ms, so longer "
    "silence after a plausible answer is strong evidence they are done, while "
    "silence after a dangling connector means they are still thinking. If you "
    "say complete, the assistant starts speaking immediately."
)

EOS_CRITERIA = {
    "true": (
        "A complete thought, question, request or answer that hands the floor "
        "over; nothing signals more is coming."
    ),
    "false": (
        "Still going: mid-sentence, trailing off, ended on a connector or "
        "lead-in, or gave only part of an answer."
    ),
}

TAKING_FLOOR_INSTRUCTIONS = (
    "The assistant is currently speaking (assistant_current_speech is what it "
    "has said so far) and the user's microphone produced the words in "
    "current_user_transcript. From TEXT only, decide whether the user is "
    "genuinely trying to take the floor — so the assistant should stop right "
    "now — or merely reacting while listening. Backchannels ('yeah', 'uh-huh', "
    "'right', 'okay', 'I see', 'got it', 'wow') are NOT interruptions, nor is "
    "a fragment that echoes the assistant's own words, nor a single ambiguous "
    "word. Real interruptions: 'wait', 'stop', 'hold on', 'no no', 'actually', "
    "a new question, a correction, or several words of new content. Exception: "
    "if the assistant asked the user something and the words answer it "
    "('pretty good', 'the first one'), the user IS taking the floor. Cutting "
    "the assistant off on a backchannel is worse than reacting a moment late."
)

TAKING_FLOOR_CRITERIA = {
    "true": (
        "A deliberate attempt to stop the assistant or change course, or an "
        "answer to a question the assistant just asked."
    ),
    "false": (
        "A listener's backchannel, acknowledgement, laugh, short ambiguous "
        "fragment, or text mirroring the assistant's speech."
    ),
}


# ─── Request / response ─────────────────────────────────────────────────────

class JudgeTurnRequest(BaseModel):
    transcript: str
    # [{"role": "user"|"assistant", "text": "..."}], oldest first
    recent_turns: Optional[List[Dict[str, str]]] = None
    # Mic silence since the last recognised word (ms); omit while the user is talking
    silence_ms: Optional[float] = None
    # "speaking" / "thinking" enables the taking_floor judgment
    agent_state: Optional[str] = None
    assistant_current_speech: Optional[str] = None
    # Optional per-request threshold overrides
    eos_threshold: Optional[float] = None
    barge_in_threshold: Optional[float] = None


@router.post("/judgeTurn")
async def judge_turn(req: JudgeTurnRequest) -> Dict[str, Any]:
    text = (req.transcript or "").strip()
    t_eos = req.eos_threshold if req.eos_threshold is not None else EOS_THRESHOLD
    t_barge = req.barge_in_threshold if req.barge_in_threshold is not None else BARGE_IN_THRESHOLD
    if not text:
        return {"turn_complete": 0.0, "taking_floor": None, "should_end": False, "should_interrupt": False}
    if not os.getenv("TYPESAFE_API_KEY"):
        raise HTTPException(status_code=503, detail="TYPESAFE_API_KEY is not set")

    agent_busy = (req.agent_state or "") in ("speaking", "thinking")
    history = [t for t in (req.recent_turns or []) if t.get("text")]
    assistant_last = next((t["text"] for t in reversed(history) if t.get("role") == "assistant"), None)

    state: Dict[str, Any] = {
        "setting": SETTING,
        "transcript_notes": TRANSCRIPT_NOTES,
        "conversation_history": history[-6:],
        "assistant_last_message": assistant_last or "(none yet)",
        "assistant_state": req.agent_state or "unknown",
        "current_user_transcript": text,
    }
    if req.silence_ms and req.silence_ms > 0:
        state["silence_since_last_word_ms"] = int(req.silence_ms)
    if agent_busy:
        state["assistant_current_speech"] = (req.assistant_current_speech or "").strip() or "(not yet transcribed)"

    nouls: Dict[str, Noul] = {
        "turn_complete": Noul(instructions=EOS_INSTRUCTIONS, criteria=EOS_CRITERIA),
    }
    if agent_busy:
        nouls["taking_floor"] = Noul(instructions=TAKING_FLOOR_INSTRUCTIONS, criteria=TAKING_FLOOR_CRITERIA)

    started = time.perf_counter()
    async with AsyncTypeSafeClient() as client:
        result = await client.system_one(state, nouls)
    latency_ms = int((time.perf_counter() - started) * 1000)

    complete = float(result.nouls["turn_complete"].noul)
    taking = float(result.nouls["taking_floor"].noul) if "taking_floor" in result.nouls else None

    return {
        "turn_complete": complete,
        "taking_floor": taking,
        "should_end": complete >= t_eos,
        "should_interrupt": bool(agent_busy and taking is not None and taking >= t_barge),
        "thresholds": {"turn_complete": t_eos, "taking_floor": t_barge},
        "latency_ms": latency_ms,
    }
