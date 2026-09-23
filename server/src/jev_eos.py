"""
Jev turn judgments (custom VAD, "open fast, decide late").

The client opens a turn (manualSOS) on a cheap acoustic gate. From then on the
streaming transcript is the evidence, and Jev — who only sees TEXT plus timing
— answers, in one call:

  turn_complete       has the user finished and handed the floor over?
  holding_floor       is the user explicitly asking for time ("let me think")?
  addressed_to_agent  is the user talking to the assistant at all?
  taking_floor        (agent speaking) is this a real interruption or a backchannel?

Agora stays fully manual — the client only calls manualSOS / manualEOS /
interrupt after combining these with mic silence and ASR finality.
"""
from __future__ import annotations

import logging
import os
import time
from typing import Any, Dict, List, Optional

from typesafe_sdk import AsyncTypeSafeClient, Noul

logger = logging.getLogger("uvicorn.error")


def _usage(result: Any, started: float) -> Dict[str, Any]:
    """Token + latency accounting for one Jev call."""
    usage = getattr(result, "usage", None)
    inp = getattr(usage, "input_tokens", None) if usage else None
    out = getattr(usage, "output_tokens", None) if usage else None
    return {
        "input_tokens": inp,
        "output_tokens": out,
        "total_tokens": (inp or 0) + (out or 0) if (inp is not None or out is not None) else None,
        "latency_ms": int((time.perf_counter() - started) * 1000),
        "model": getattr(result, "model", None),
    }


DEFAULT_THRESHOLD = 0.72

THRESHOLD_DEFAULTS = {
    "JEV_EOS_THRESHOLD": str(DEFAULT_THRESHOLD),
    # Below this the utterance is treated as side-talk and EoS is withheld.
    "JEV_ADDRESSEE_THRESHOLD": "0.5",
    # taking_floor must clear this before we cut the agent off.
    "JEV_BARGE_IN_THRESHOLD": "0.5",
}


def get_threshold(env_name: str = "JEV_EOS_THRESHOLD") -> float:
    default = THRESHOLD_DEFAULTS.get(env_name, str(DEFAULT_THRESHOLD))
    raw = os.getenv(env_name, default)
    try:
        value = float(raw)
    except ValueError:
        return float(default)
    return min(1.0, max(0.0, value))


def _pick_threshold(
    overrides: Optional[Dict[str, float]], key: str, env_name: str
) -> float:
    """Per-request override (in-call config panel) beats the env default."""
    if overrides and key in overrides:
        try:
            return min(1.0, max(0.0, float(overrides[key])))
        except (TypeError, ValueError):
            pass
    return get_threshold(env_name)


def _require_api_key() -> None:
    if not os.getenv("TYPESAFE_API_KEY"):
        raise RuntimeError(
            "TYPESAFE_API_KEY is not set. Add it to server/.env to enable Jev VAD."
        )


# ─── Prompts ────────────────────────────────────────────────────────────────

CONVERSATION_SETTING = (
    "Voice call between a person and an AI assistant named Ada, a developer "
    "advocate for Agora's Conversational AI platform. Turn-taking is natural "
    "speech, not push-to-talk; the user can talk freely and the assistant "
    "replies as soon as the user's turn is judged complete. The user may be "
    "in a room with other people, on speaker, or near a TV."
)

TRANSCRIPT_NOTES = (
    "Live partial from a streaming speech recognizer (Deepgram). What you see "
    "is its best guess so far, not a final transcript. Capitalisation and "
    "punctuation are inserted automatically: a trailing period or question "
    "mark appears whenever the recognizer closes a segment and is NOT evidence "
    "the user finished. Short partials are low confidence and are often "
    "revised or extended on the next update ('Yeah' → 'Yeah, so'). Fillers "
    "(um, uh, so, okay), repeated words and self-corrections are normal spoken "
    "behaviour, not signs the user is done. Hums, breaths, laughs and coughs "
    "are usually not transcribed at all. Word errors happen — judge the "
    "intent, not the exact wording."
)

TIMING_NOTES = (
    "silence_since_last_word_ms: how long the microphone has been quiet since "
    "the last recognised word ended (0 or absent = the user is still making "
    "sound). asr_final: the recognizer closed its segment (it detected a "
    "pause of its own); stable_word_ratio: share of words the recognizer is "
    "no longer revising. transcript_trajectory: how the text grew during this "
    "turn (oldest first, age in ms) — rapid recent growth means the user is "
    "in full flow. turn_elapsed_ms: time since the turn opened."
)

EOS_INSTRUCTIONS = (
    "You are the end-of-turn detector in a live, spoken conversation between a "
    "human user and a voice AI assistant. You do NOT hear audio. You see only "
    "the text a streaming speech recognizer has produced so far for the "
    "user's turn (current_user_transcript) plus client-measured timing (see "
    "timing_notes). Prosody, pitch, volume, breath, laughter and hums are "
    "invisible to you unless the recognizer rendered them as words. "
    "Decide whether the user has finished what they wanted to say and now "
    "expects the assistant to respond. Use conversation_history and "
    "assistant_last_message: if the assistant just asked a question, a short "
    "direct answer is a complete turn. Treat the transcript as speech, not "
    "writing: punctuation is guessed and often wrong, fillers and false starts "
    "are normal, and a sentence can be grammatically complete yet clearly a "
    "lead-in (e.g. 'I have a question.', 'So here's the thing.', 'Okay but'). "
    "Conversely, short replies are often complete: when the assistant asked "
    "something, answers like 'I don't know', 'not sure', 'yes', 'no', 'maybe "
    "later', 'the second one' fully hand the floor back — do not wait for "
    "elaboration that was never promised. "
    "Within-turn pauses are usually under ~800 ms, so longer mic silence after "
    "a plausible answer is strong evidence they are done, while silence after "
    "a dangling connector means they are still thinking. asr_final=true and a "
    "high stable_word_ratio support completion but are not sufficient alone. "
    "Worked examples — assistant asked 'Which platform are you on?': "
    "'Web.' → complete. 'Web, and' → not complete. 'Web. Actually' → not "
    "complete. 'I'm not sure yet' → complete (an answer). 'I'm not sure "
    "yet, because' → not complete. Assistant said 'Anything else?': 'No, "
    "that's all' → complete. 'Yeah' → ambiguous lead-in; complete only with "
    "clear silence. 'Yeah, one more thing' → not complete (announced content). "
    "'Can you explain how tokens' → not complete (question unfinished). "
    "'Can you explain how tokens work?' → complete. "
    "'Okay so I have two questions. First' → not complete. "
    "If you say the turn is complete, the assistant will start speaking "
    "immediately and cut the user off if they were about to continue."
)

EOS_CRITERIA = {
    "true": (
        "The user has said a complete thought, question, request, or answer "
        "that hands the floor to the assistant — including brief answers to "
        "the assistant's question ('I don't know', 'yes', 'not really'). "
        "Nothing signals more is coming: no trailing connector (and, but, so, "
        "because), no announced content still unsaid, no hedging "
        "mid-formulation. Sustained silence after such a reply confirms it."
    ),
    "false": (
        "The user is still going: mid-sentence, trailing off, thinking aloud, "
        "ended on a connector or lead-in, announced a question or point they "
        "have not yet stated, or gave only part of an answer the assistant's "
        "question calls for."
    ),
}

HOLDING_INSTRUCTIONS = (
    "Judging from the recognizer's TEXT only (you cannot hear tone or pauses "
    "inside the audio), is the user explicitly signalling that they need more "
    "time and intend to keep the floor — thinking aloud or stalling rather "
    "than handing over? Text cues: 'I'm thinking about it', 'let me think', "
    "'hmm', 'uh, give me a second', 'hold on', 'how do I put this', "
    "'yeah... so...', 'what was it'. This is about the user asking for "
    "patience in words, not merely being mid-sentence. Judge the MOST RECENT "
    "words, not the whole turn: a request for time is released the moment "
    "the user says something that hands over or moves on ('okay go ahead', "
    "'please continue', 'never mind', 'so my question is …', an actual "
    "question or answer). 'Hold on a second. Please continue.' is NOT "
    "holding — the latest words release the floor. Also use "
    "transcript_trajectory: if the holding phrase is old and the text has "
    "since grown into content, the user is no longer stalling."
)

HOLDING_CRITERIA = {
    "true": (
        "The LATEST words are a request for time or deliberation: hedges, "
        "transcribed fillers ('hmm', 'um', 'uh'), 'let me think', 'one sec', "
        "'hold on', or a bare acknowledgement ('yeah', 'okay', 'right') that "
        "reads as a lead-in to more, with nothing after it that hands over."
    ),
    "false": (
        "No such words at the end of the turn — the user is either clearly "
        "done, has released an earlier 'hold on' ('okay continue', 'go "
        "ahead'), has moved on to actual content, or is simply mid-way "
        "through a sentence with no request for time."
    ),
}

ADDRESSEE_INSTRUCTIONS = (
    "The microphone picks up everything in the room. Judging from the TEXT "
    "only, is this utterance directed at the voice assistant (Ada), as opposed "
    "to someone else in the room, a phone call, the user talking to themselves, "
    "or a TV/radio in the background? Use conversation_history and "
    "assistant_last_message: a reply that fits what the assistant just said or "
    "asked is almost certainly addressed to it, even if short or vague "
    "('yes', 'the first one', 'I don't know'). Questions about Agora, "
    "developer topics, the assistant itself, or generic assistant requests are "
    "addressed to it. Third-party cues — a different name being addressed "
    "('hey Mark'), household logistics ('dinner's ready', 'can you grab the "
    "door'), replying to something the assistant never said, or fragments of "
    "someone else's conversation — point away from the assistant. Absent any "
    "cue, assume the user is talking to the assistant: a single person on a "
    "call usually is. Also treat an unfinished partial as addressed unless "
    "there is a clear third-party cue; do not penalise incompleteness here. "
    "A turn can contain a mix (the user spoke to someone else, then turned to "
    "the assistant): judge by the MOST RECENT part — if the latest words are "
    "for the assistant, the turn is addressed to it."
)

ADDRESSEE_CRITERIA = {
    "true": (
        "The utterance plausibly continues the conversation with the "
        "assistant: it answers, follows up, asks, requests, or reacts to what "
        "the assistant said, or has no cue pointing to another listener."
    ),
    "false": (
        "The utterance is clearly meant for someone or something else: "
        "addresses another person by name or role, concerns the physical "
        "surroundings in a way that makes no sense for a voice assistant, "
        "responds to a question the assistant never asked, or reads like "
        "overheard background speech."
    ),
}

TAKING_FLOOR_INSTRUCTIONS = (
    "The assistant is currently speaking (assistant_current_speech is what it "
    "has said so far in this reply) and the user's microphone produced the "
    "words in current_user_transcript. From TEXT only, decide whether the user "
    "is genuinely trying to take the floor — so the assistant should stop "
    "talking right now — or merely reacting while continuing to listen. "
    "Backchannels and acknowledgements ('yeah', 'uh-huh', 'mm-hm', 'right', "
    "'okay', 'I see', 'got it', 'sure', 'nice', 'wow', laughter rendered as "
    "'haha') are NOT interruptions. Neither is a fragment that echoes what the "
    "assistant just said (residual echo of its own voice) or a single "
    "ambiguous word. Real interruptions: 'wait', 'stop', 'hold on', 'no no', "
    "'actually', 'sorry but', a new question, a correction, a request to "
    "repeat or slow down, or several words of new content that do not track "
    "the assistant's speech. "
    "IMPORTANT exception: if the assistant asked the user something — in "
    "assistant_current_speech or as its last message — and the user's words "
    "answer it ('pretty good', 'fine thanks', 'the second one', 'yes', 'no', "
    "'not yet'), the user IS taking the floor: they are replying, and the "
    "assistant should stop and listen rather than keep talking over the "
    "answer. Short evaluative replies only count as backchannels when there "
    "was no question to answer. "
    "Cutting the assistant off on a backchannel is worse than reacting a "
    "moment late to a real interruption."
)

TAKING_FLOOR_CRITERIA = {
    "true": (
        "The words are a deliberate attempt to stop the assistant or change "
        "course: a command to stop/wait, a correction, a new question or "
        "request, substantive new content while the assistant is talking, or "
        "an answer to a question the assistant just asked."
    ),
    "false": (
        "The words are a listener's backchannel, acknowledgement, laugh, a "
        "short ambiguous fragment, or text that mirrors the assistant's own "
        "speech — and they do not answer a question the assistant asked."
    ),
}


# ─── Helpers ────────────────────────────────────────────────────────────────

def _normalise_turns(recent_turns: Optional[List[Any]]) -> List[Dict[str, str]]:
    """Accept role-tagged dicts (preferred) or bare strings (legacy)."""
    out: List[Dict[str, str]] = []
    for item in recent_turns or []:
        if isinstance(item, dict):
            role = str(item.get("role", "unknown"))
            text = str(item.get("text", "")).strip()
        else:
            role, text = "unknown", str(item).strip()
        if text:
            out.append({"role": role, "text": text})
    return out


def _empty(threshold_eos: float, threshold_addr: float, threshold_barge: float) -> Dict[str, Any]:
    return {
        "turn_complete": 0.0,
        "holding_floor": 0.0,
        "addressed_to_agent": 0.0,
        "taking_floor": None,
        "should_end": False,
        "should_interrupt": False,
        "thresholds": {
            "turn_complete": threshold_eos,
            "addressed_to_agent": threshold_addr,
            "taking_floor": threshold_barge,
        },
        "reason": "empty_transcript",
    }


# ─── Main entry ─────────────────────────────────────────────────────────────

async def judge_turn(
    transcript: str,
    *,
    recent_turns: Optional[List[Any]] = None,
    silence_ms: Optional[float] = None,
    trajectory: Optional[List[Dict[str, Any]]] = None,
    turn_elapsed_ms: Optional[float] = None,
    asr_final: Optional[bool] = None,
    stable_word_ratio: Optional[float] = None,
    agent_state: Optional[str] = None,
    assistant_current_speech: Optional[str] = None,
    thresholds: Optional[Dict[str, float]] = None,
) -> Dict[str, Any]:
    """One Jev call → every text-side judgment the client VAD needs."""
    text = (transcript or "").strip()
    t_eos = _pick_threshold(thresholds, "turn_complete", "JEV_EOS_THRESHOLD")
    t_addr = _pick_threshold(thresholds, "addressed_to_agent", "JEV_ADDRESSEE_THRESHOLD")
    t_barge = _pick_threshold(thresholds, "taking_floor", "JEV_BARGE_IN_THRESHOLD")
    if not text:
        return _empty(t_eos, t_addr, t_barge)

    _require_api_key()

    agent_busy = (agent_state or "") in ("speaking", "thinking")
    history = _normalise_turns(recent_turns)
    assistant_last = next(
        (t["text"] for t in reversed(history) if t["role"] == "assistant"), None
    )

    state: Dict[str, Any] = {
        "setting": CONVERSATION_SETTING,
        "transcript_notes": TRANSCRIPT_NOTES,
        "timing_notes": TIMING_NOTES,
        "conversation_history": history,
        "assistant_last_message": assistant_last or "(none yet)",
        "assistant_state": agent_state or "unknown",
        "current_user_transcript": text,
    }
    if agent_busy:
        state["assistant_current_speech"] = (assistant_current_speech or "").strip() or "(not yet transcribed)"
    if silence_ms is not None and silence_ms > 0:
        state["silence_since_last_word_ms"] = int(silence_ms)
    if asr_final is not None:
        state["asr_final"] = bool(asr_final)
    if stable_word_ratio is not None:
        state["stable_word_ratio"] = round(float(stable_word_ratio), 2)
    if trajectory:
        prior = [
            {"text": str(t.get("text", "")), "ms_ago": int(t.get("ms_ago", 0))}
            for t in trajectory
            if str(t.get("text", "")).strip() and str(t.get("text", "")).strip() != text
        ]
        if prior:
            state["transcript_trajectory"] = prior[-6:]
    if turn_elapsed_ms is not None and turn_elapsed_ms > 0:
        state["turn_elapsed_ms"] = int(turn_elapsed_ms)

    nouls: Dict[str, Noul] = {
        "turn_complete": Noul(instructions=EOS_INSTRUCTIONS, criteria=EOS_CRITERIA),
        "holding_floor": Noul(instructions=HOLDING_INSTRUCTIONS, criteria=HOLDING_CRITERIA),
        "addressed_to_agent": Noul(instructions=ADDRESSEE_INSTRUCTIONS, criteria=ADDRESSEE_CRITERIA),
    }
    if agent_busy:
        nouls["taking_floor"] = Noul(
            instructions=TAKING_FLOOR_INSTRUCTIONS, criteria=TAKING_FLOOR_CRITERIA
        )

    started = time.perf_counter()
    async with AsyncTypeSafeClient() as client:
        result = await client.system_one(state, nouls)
    usage = _usage(result, started)

    complete = float(result.nouls["turn_complete"].noul)
    holding = float(result.nouls["holding_floor"].noul)
    addressed = float(result.nouls["addressed_to_agent"].noul)
    taking: Optional[float] = (
        float(result.nouls["taking_floor"].noul) if "taking_floor" in result.nouls else None
    )

    should_end = complete >= t_eos and addressed >= t_addr
    should_interrupt = bool(agent_busy and taking is not None and taking >= t_barge)

    logger.info(
        "Jev turn complete=%.2f/%.2f holding=%.2f addressed=%.2f taking=%s "
        "end=%s interrupt=%s silence=%s final=%s stable=%s tokens=%s/%s latency=%dms text=%r",
        complete,
        t_eos,
        holding,
        addressed,
        f"{taking:.2f}" if taking is not None else "-",
        should_end,
        should_interrupt,
        f"{int(silence_ms)}ms" if silence_ms else "-",
        asr_final,
        f"{stable_word_ratio:.2f}" if stable_word_ratio is not None else "-",
        usage["input_tokens"],
        usage["output_tokens"],
        usage["latency_ms"],
        text[:120],
    )

    return {
        "turn_complete": complete,
        "holding_floor": holding,
        "addressed_to_agent": addressed,
        "taking_floor": taking,
        "should_end": should_end,
        "should_interrupt": should_interrupt,
        "thresholds": {
            "turn_complete": t_eos,
            "addressed_to_agent": t_addr,
            "taking_floor": t_barge,
        },
        "usage": usage,
    }
