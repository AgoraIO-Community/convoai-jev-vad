"""V3 Platform API contract: the wire body the real Agent sends, arg limits, stop, routes.

The SDK's HTTP transport is monkeypatched, so no Agora cloud or real credentials are used.
"""
import asyncio
import json
import sys

import httpx
import pytest

SESSIONS_URL = "https://agents.api.agora.io/v1/projects/0123456789abcdef0123456789abcdef/sessions"
# Settings the real Agent needs to start in this recipe (fake values).
START_ENV = {}


def _fresh_agent_module():
    sys.modules.pop("agent", None)
    import agent

    return agent


def _mock_api(monkeypatch, stop_response=(200, {"agent_session_id": "session-id", "status": "stopping"})):
    """Answer the SDK's HTTP requests and record (method, url, json body)."""
    for key, value in START_ENV.items():
        monkeypatch.setenv(key, value)
    api = {"requests": [], "stop": stop_response}

    async def send(self, request, **kwargs):
        body = json.loads(request.content) if request.content else None
        api["requests"].append((request.method, str(request.url), body))
        path = request.url.path
        if path.endswith(":stop"):
            status_code, payload = api["stop"]
        elif request.method == "POST" and path.endswith("/sessions/ephemeral"):
            status_code, payload = 201, {"agent_session_id": "session-id", "create_ts": 1, "status": "starting"}
        else:
            status_code, payload = 200, {"agent_session_id": "session-id", "status": "running"}
        return httpx.Response(status_code, json=payload, request=request)

    monkeypatch.setattr(httpx.AsyncClient, "send", send)
    return api


def _start_body(monkeypatch, **start_kwargs):
    """Start the real Agent and return (agent module, instance, v3 start body)."""
    api = _mock_api(monkeypatch)
    agent = _fresh_agent_module()
    instance = agent.Agent()
    result = asyncio.run(instance.start("ch", 111, 222, **start_kwargs))
    assert result["agent_id"] == "session-id"
    assert result["channel_name"] == "ch" and result["status"] == "started"
    (method, url, body), = api["requests"]
    assert (method, url) == ("POST", f"{SESSIONS_URL}/ephemeral")
    return agent, instance, body


def _assert_v3_session_shape(body):
    """Fields every recipe session shares on the V3 API."""
    config = body["agent"]
    # V2-only fields are gone: RTM, metrics and error messages are always on in V3.
    assert {"advanced_features", "parameters"}.isdisjoint(config)
    assert isinstance(config["instructions"], str) and config["instructions"]
    # E11: Prod rejects angle brackets in instructions.
    assert "<" not in config["instructions"] and ">" not in config["instructions"]
    transport = body["transport"]
    assert transport["type"] == "rtc" and transport["channel"] == "ch"
    assert transport["uid"] == "111" and transport["subscribe_uids"] == ["222"]
    assert transport["audio_scenario"] == "chorus"
    assert transport["token"]
    assert "enable_string_uid" not in transport
    assert body["lifecycle"]["idle_timeout_ms"] == 30000
    assert body["lifecycle"]["max_duration_ms"] == 3600000


@pytest.mark.parametrize(
    "kwargs",
    [
        {"channel_name": "", "agent_uid": 1, "user_uid": 2},
        {"channel_name": "c", "agent_uid": 0, "user_uid": 2},
        {"channel_name": "c", "agent_uid": 1, "user_uid": 0},
        {"channel_name": "c" * 65, "agent_uid": 1, "user_uid": 2},
        {"channel_name": "é" * 33, "agent_uid": 1, "user_uid": 2},  # 66 UTF-8 bytes
        {"channel_name": "c", "agent_uid": 2147483648, "user_uid": 2},
        {"channel_name": "c", "agent_uid": 1, "user_uid": 2147483648},
    ],
)
def test_start_rejects_values_beyond_rtc_limits(fake_env, monkeypatch, kwargs):
    api = _mock_api(monkeypatch)
    with pytest.raises(ValueError):
        asyncio.run(_fresh_agent_module().Agent().start(**kwargs))
    assert api["requests"] == []


def test_start_accepts_rtc_limits(fake_env, monkeypatch):
    api = _mock_api(monkeypatch)
    result = asyncio.run(
        _fresh_agent_module().Agent().start(channel_name="c" * 64, agent_uid=2147483647, user_uid=2147483647)
    )
    assert result["agent_id"] == "session-id"
    assert len(api["requests"]) == 1


def test_stop_uses_session_or_agent_id(fake_env, monkeypatch):
    api = _mock_api(monkeypatch)
    instance = _fresh_agent_module().Agent()
    asyncio.run(instance.start("ch", 111, 222))
    asyncio.run(instance.stop("session-id"))
    asyncio.run(instance.stop("unknown-id"))
    stops = [(m, u) for m, u, _ in api["requests"] if u.endswith(":stop")]
    assert stops == [
        ("POST", f"{SESSIONS_URL}/session-id:stop"),
        ("POST", f"{SESSIONS_URL}/unknown-id:stop"),
    ]


@pytest.mark.parametrize("status_code, reason", [(404, "TaskNotFound"), (409, "TaskNotRunning")])
def test_stop_treats_finished_session_as_success(fake_env, monkeypatch, status_code, reason):
    _mock_api(monkeypatch, (status_code, {"reason": reason}))
    instance = _fresh_agent_module().Agent()
    asyncio.run(instance.start("ch", 111, 222))
    asyncio.run(instance.stop("session-id"))


def test_failed_stop_is_raised_and_can_be_retried(fake_env, monkeypatch):
    api = _mock_api(monkeypatch, (500, {"reason": "InternalError"}))
    instance = _fresh_agent_module().Agent()
    asyncio.run(instance.start("ch", 111, 222))
    with pytest.raises(Exception):
        asyncio.run(instance.stop("session-id"))
    api["stop"] = (200, {"agent_session_id": "session-id", "status": "stopping"})
    asyncio.run(instance.stop("session-id"))
    assert sum(1 for _, u, _ in api["requests"] if u.endswith("session-id:stop")) == 2


def test_get_config_returns_client_contract(client):
    r = client.get("/get_config", params={"uid": 0})
    assert r.status_code == 200
    data = r.json()["data"]
    assert set(data) == {"app_id", "token", "uid", "channel_name", "agent_uid"}
    assert int(data["uid"]) > 0 and int(data["agent_uid"]) > 0
    assert len(data["channel_name"].encode("utf-8")) <= 64


@pytest.mark.parametrize("params", [{"uid": 2147483648}, {"channel": "c" * 65}])
def test_get_config_rejects_values_beyond_rtc_limits(client, params):
    assert client.get("/get_config", params=params).status_code == 400


def test_start_and_stop_routes(client):
    r = client.post("/startAgent", json={"channelName": "ch", "rtcUid": 111, "userUid": 222})
    assert r.status_code == 200
    assert r.json()["data"]["agent_id"] == "fake-agent-111"
    r = client.post("/stopAgent", json={"agentId": "fake-agent-111"})
    assert r.status_code == 200 and r.json()["code"] == 0
    assert client.fake_agent.stopped == ["fake-agent-111"]


def test_start_route_tolerates_legacy_output_audio_codec(client):
    r = client.post(
        "/startAgent",
        json={"channelName": "ch", "rtcUid": 111, "userUid": 222, "parameters": {"output_audio_codec": "PCMU"}},
    )
    assert r.status_code == 200
    assert client.fake_agent.started[0][:3] == ("ch", 111, 222)
    assert "output_audio_codec" not in client.fake_agent.started[0][3]


def _assert_managed_cascade(pipeline, turn_detection):
    """Managed Deepgram nova-3 + MiniMax speech-2.6-turbo with the flat V3 turn detection."""
    assert pipeline["mode"] == "cascaded"
    assert pipeline["asr"]["vendor"] == "deepgram" and pipeline["asr"]["model"] == "nova-3"
    assert pipeline["tts"]["vendor"] == "minimax"
    assert pipeline["tts"]["params"]["model"] == "speech-2.6-turbo"
    assert pipeline["tts"]["params"]["voice_setting"]["voice_id"]
    for stage in ("asr", "tts"):
        assert pipeline[stage]["credential"] == {"mode": "managed"}
    assert pipeline["turn_detection"] == turn_detection
    llm = pipeline["llm"]
    assert "system_messages" not in llm and "greeting_message" not in llm
    for key in ("temperature", "top_p"):
        value = llm.get("params", {}).get(key)
        # Prod only accepts sampling values on 0.1 steps.
        assert value is None or round(value * 10, 6) == round(value * 10)


def test_start_sends_manual_turn_detection_with_interruption_off(fake_env, monkeypatch):
    agent, instance, body = _start_body(monkeypatch)
    _assert_v3_session_shape(body)
    config = body["agent"]
    assert config["greeting"] == {"mode": "text", "text": instance.greeting}
    assert config["instructions"] == agent.ADA_PROMPT
    pipeline = config["pipeline"]
    # Jev VAD in the browser owns turns: manual SoS/EoS, voice never interrupts.
    assert pipeline["turn_detection"] == {
        "start_of_speech": {"type": "manual"},
        "end_of_speech": {"type": "manual"},
        "interruption": {"mode": "off", "when_off": "append"},
    }
    _assert_managed_cascade(pipeline, agent.TURN_DETECTION)
    llm = pipeline["llm"]
    assert llm["vendor"] == "openai" and llm["model"] == "gpt-4o-mini"
    assert llm["credential"] == {"mode": "managed"}
    assert llm["params"] == {"max_tokens": 1024, "temperature": 0.7, "top_p": 0.9}
    assert llm["max_history"] == 15 and llm["failure_message"]
    # Idle reminders stay off: no silence_config is sent.
    assert "silence_config" not in pipeline


def test_interrupt_calls_v3_session_interrupt(fake_env, monkeypatch):
    api = _mock_api(monkeypatch)
    instance = _fresh_agent_module().Agent()
    asyncio.run(instance.start("ch", 111, 222))
    asyncio.run(instance.interrupt("session-id"))
    method, url, _ = api["requests"][-1]
    assert (method, url) == ("POST", f"{SESSIONS_URL}/session-id:interrupt")


def test_interrupt_without_in_memory_session_uses_session_id(fake_env, monkeypatch):
    # Another instance or a cold start: no local session, interrupt by ID.
    api = _mock_api(monkeypatch)
    instance = _fresh_agent_module().Agent()
    assert instance._sessions == {}
    asyncio.run(instance.interrupt("other-instance-session"))
    assert [(m, u) for m, u, _ in api["requests"]] == [
        ("POST", f"{SESSIONS_URL}/other-instance-session:interrupt"),
    ]


def test_interrupt_after_local_session_is_forgotten(fake_env, monkeypatch):
    api = _mock_api(monkeypatch)
    instance = _fresh_agent_module().Agent()
    asyncio.run(instance.start("ch", 111, 222))
    instance._sessions.clear()
    asyncio.run(instance.interrupt("session-id"))
    method, url, _ = api["requests"][-1]
    assert (method, url) == ("POST", f"{SESSIONS_URL}/session-id:interrupt")


def test_interrupt_rejects_empty_agent_id(fake_env, monkeypatch):
    api = _mock_api(monkeypatch)
    with pytest.raises(ValueError):
        asyncio.run(_fresh_agent_module().Agent().interrupt(""))
    assert api["requests"] == []


def _mock_interrupt_status(monkeypatch, status_code, payload):
    api = _mock_api(monkeypatch)
    send = httpx.AsyncClient.send

    async def send_interrupt(self, request, **kwargs):
        if request.url.path.endswith(":interrupt"):
            api["requests"].append((request.method, str(request.url), None))
            return httpx.Response(status_code, json=payload, request=request)
        return await send(self, request, **kwargs)

    monkeypatch.setattr(httpx.AsyncClient, "send", send_interrupt)
    return api


def test_interrupt_unknown_session_is_value_error(fake_env, monkeypatch):
    _mock_interrupt_status(monkeypatch, 404, {"code": "NotFound", "message": "session not found"})
    with pytest.raises(ValueError, match="No active session"):
        asyncio.run(_fresh_agent_module().Agent().interrupt("unknown"))


def test_interrupt_other_api_errors_propagate(fake_env, monkeypatch):
    from agora_agent import V3ApiError

    _mock_interrupt_status(monkeypatch, 500, {"code": "InternalError", "message": "boom"})
    with pytest.raises(V3ApiError):
        asyncio.run(_fresh_agent_module().Agent().interrupt("session-id"))


def test_interrupt_route_without_local_session_is_200(fake_env, monkeypatch, server_module):
    from fastapi.testclient import TestClient

    api = _mock_api(monkeypatch)
    server_module.agent = _fresh_agent_module().Agent()
    r = TestClient(server_module.app).post("/interruptAgent", json={"agentId": "session-id"})
    assert r.status_code == 200 and r.json() == {"code": 0, "msg": "success"}
    assert api["requests"][-1][:2] == ("POST", f"{SESSIONS_URL}/session-id:interrupt")


def test_interrupt_route_maps_unknown_session_to_400(fake_env, monkeypatch, server_module):
    from fastapi.testclient import TestClient

    _mock_interrupt_status(monkeypatch, 404, {"code": "NotFound", "message": "session not found"})
    server_module.agent = _fresh_agent_module().Agent()
    r = TestClient(server_module.app).post("/interruptAgent", json={"agentId": "unknown"})
    assert r.status_code == 400
