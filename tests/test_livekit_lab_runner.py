
async def test_fetch_observer_credentials_main_interview_mode_uses_main_endpoint():
    from app import livekit_lab_runner as runner

    client = FakeClient(FakeResponse({
        "success": True,
        "sessionId": "int-1",
        "interviewSessionId": "int-1",
        "screenObservationSessionId": "obs-1",
        "roomName": "room-main",
        "status": "in-progress",
        "observer": {"identity": "observer-int-1", "token": "tok", "wsUrl": "wss://lk.example"},
    }))

    # Patch httpx.AsyncClient to return our fake
    class FakeAsyncClient:
        def __init__(self, *args, **kwargs):
            pass
        async def __aenter__(self):
            return client
        async def __aexit__(self, exc_type, exc, tb):
            return False

    orig = runner.httpx.AsyncClient
    runner.httpx.AsyncClient = FakeAsyncClient
    try:
        result = await runner.fetch_observer_credentials(
            backend_url="http://localhost:4010",
            session_id="int-1",
            observer_secret="secret",
            mode="main_interview",
        )
    finally:
        runner.httpx.AsyncClient = orig

    assert client.calls[0]["url"] == "http://localhost:4010/api/ai-video-interview/observer/session/int-1/token"
    assert result["session_id"] == "int-1"
    assert result["screen_observation_session_id"] == "obs-1"
    assert result["room_name"] == "room-main"
    assert result["mode"] == "main_interview"


async def test_fetch_session_status_main_interview_treats_observation_not_permitted_as_terminal():
    from app import livekit_lab_runner as runner

    client = FakeClient(FakeResponse({"session": {"sessionId": "int-1", "status": "in-progress", "observationPermitted": False, "endedAt": None}}))
    result = await runner.fetch_session_status(
        backend_url="http://localhost:4010",
        session_id="int-1",
        observer_secret="secret",
        client=client,
        mode="main_interview",
    )
    assert result["terminal"] is True
    assert result["observation_permitted"] is False
    assert client.calls[0]["url"] == "http://localhost:4010/api/ai-video-interview/observer/session/int-1/status"


async def test_run_livekit_lab_main_interview_uses_canonical_observation_session_id(monkeypatch):
    from app import livekit_lab_runner as runner

    class FakeSource:
        def __init__(self, *args, **kwargs):
            self.kwargs = kwargs
        async def start(self): return None
        async def stop(self): return None
        def is_active(self): return False
        @property
        def session_id(self): return self.kwargs.get("session_id")

    class FakeService:
        def __init__(self, *args, **kwargs):
            self._running = False
        async def start(self): self._running = True
        async def stop(self): self._running = False
        def snapshot(self):
            return {"running": self._running, "source_active": False, "last_frame_at": None, "last_observation_at": None,
                    "counters": {"frames_received":0,"frames_sampled":0,"frames_skipped_unchanged":0,"observations_produced":0,"frames_dropped":0}}

    class FakeSettings:
        service_name = "screen-intelligence"
        max_queue_size = 2
        active_sample_interval_ms = 1000
        idle_sample_interval_ms = 1000
        change_boost_interval_ms = 1000
        change_threshold = 0.12
        change_downscale_width = 160
        change_downscale_height = 90

    captured = {}
    async def fake_fetch_creds(**kwargs):
        captured["creds_mode"] = kwargs.get("mode")
        return {"session_id": "int-1", "interview_session_id": "int-1", "screen_observation_session_id": "obs-1", "room_name": "room", "ws_url": "ws://x", "token": "tok", "identity": "obs", "status": "in-progress", "mode": "main_interview"}

    async def fake_fetch_status(**kwargs):
        captured["status_mode"] = kwargs.get("mode")
        return {"session_id": "int-1", "status": "completed", "ended_at": "now", "observation_permitted": False, "terminal": True}

    source_holder = {}
    def fake_source(*args, **kwargs):
        s = FakeSource(*args, **kwargs)
        source_holder["source"] = s
        return s

    fake_store = type("S", (), {"registered": None, "ended": None, "screen_share_active": None, "screen_share_inactive": None,
        "register_session": lambda self, sid, screen_share_active=False: setattr(self, "registered", (sid, screen_share_active)),
        "end_session": lambda self, sid, clear_observations=True: setattr(self, "ended", (sid, clear_observations)),
        "mark_screen_share_active": lambda self, sid: setattr(self, "screen_share_active", sid),
        "mark_screen_share_inactive": lambda self, sid: setattr(self, "screen_share_inactive", sid),
    })()

    monkeypatch.setattr(runner, "get_settings", lambda: FakeSettings())
    monkeypatch.setattr(runner, "LiveKitFrameSource", fake_source)
    monkeypatch.setattr(runner, "ScreenIntelligenceService", lambda **kwargs: FakeService())
    monkeypatch.setattr(runner, "fetch_observer_credentials", fake_fetch_creds)
    monkeypatch.setattr(runner, "fetch_session_status", fake_fetch_status)

    await runner.run_livekit_lab(
        session_id="int-1",
        backend_url="http://localhost:4010",
        observer_secret="secret",
        status_poll_seconds=1.0,
        mode="main_interview",
        observation_store=fake_store,
    )

    assert captured["creds_mode"] == "main_interview"
    assert captured["status_mode"] == "main_interview"
    assert source_holder["source"].kwargs["session_id"] == "obs-1"
    assert fake_store.registered[0] == "obs-1"
    assert fake_store.ended[0] == "obs-1"
