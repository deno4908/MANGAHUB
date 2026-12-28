import time
import threading
from types import SimpleNamespace
from unittest.mock import Mock

import jwt
from flask import Flask

import pytest
from redis.exceptions import ConnectionError, ResponseError

from config import config
import flask_app
from flask_app.auth import routes
import redis_runtime


def test_restore_does_not_wait_for_maintenance_but_me_stays_restricted(monkeypatch):
    monkeypatch.setattr(flask_app, "ensure_security_redis_available", lambda: None)
    monkeypatch.setattr(config, "REDIS_FALLBACK_URL", "")
    monkeypatch.setattr(flask_app, "is_admin_authorized", lambda auth: False)
    lookup = Mock(return_value={"enabled": True})
    monkeypatch.setattr(flask_app, "get_maintenance_state", lookup)
    app = flask_app.create_app()
    app.config.update(TESTING=True)
    monkeypatch.setattr(flask_app.limiter, "enabled", False)
    client = app.test_client()
    headers = {"Origin": config.FRONTEND_URL, "X-MangaHub-CSRF": "1"}
    assert client.post("/auth/refresh", json={}, headers=headers).status_code == 401
    lookup.assert_not_called()
    assert client.get("/auth/me").status_code == 503
    lookup.assert_called_once()


@pytest.mark.parametrize("case,status", [
    ("active", 200), ("banned", 403), ("revoked", 401), ("unavailable", 503),
])
def test_cookie_restore_reads_profile_once_alongside_settings(monkeypatch, case, status):
    clock = int(time.time())
    token = jwt.encode({"sub": "reader", "iat": clock}, "local-test-key-for-signed-session-only", algorithm="HS256")
    session = {"access_token": token, "refresh_token": "rotated-cookie"}
    gate = threading.Barrier(2, timeout=3)
    reads = []
    class Query:
        def __init__(self, table):
            self.name = table
        def select(self, fields):
            return self
        def eq(self, field, value):
            assert value == "reader"
            return self
        def single(self):
            return self
        def maybe_single(self):
            return self
        def execute(self):
            reads.append(self.name)
            gate.wait()
            if self.name == "user_settings":
                return SimpleNamespace(data={"image_fit": "width"})
            if case == "unavailable":
                raise RuntimeError("private failure")
            return SimpleNamespace(data={"id": "reader", "is_banned": case == "banned",
                "session_revoked_at": "2099-01-01T00:00:00Z" if case == "revoked" else None})
    monkeypatch.setattr(routes, "_get_sb_admin", lambda: SimpleNamespace(table=Query))
    monkeypatch.setattr(redis_runtime, "enforce_security_cutover", lambda token: None)
    monkeypatch.setattr(routes, "_refresh_session_singleflight", lambda token: session)
    app = Flask(__name__)
    app.config.update(TESTING=True, RATELIMIT_ENABLED=False)
    flask_app.limiter.init_app(app)
    app.register_blueprint(routes.auth_bp, url_prefix="/auth")
    response = app.test_client().post("/auth/refresh", json={"refresh_token": "test-only"},
        headers={"Origin": config.FRONTEND_URL, "X-MangaHub-CSRF": "1"})
    assert not gate.broken and sorted(reads) == ["profiles", "user_settings"]
    assert response.status_code == status
    if status == 200:
        assert response.json["settings"]["image_fit"] == "width"
        assert response.json["session"]["access_token"] == token
    else:
        assert "session" not in response.json and "profile" not in response.json
        assert "rotated-cookie" not in str(response.headers)


@pytest.mark.parametrize("failure,code", [
    (ResponseError("max requests limit exceeded. Limit: 500000, Usage: 500000. private-redis-detail"),
     "AUTH_REDIS_QUOTA_EXCEEDED"),
    (ConnectionError("private-redis-detail"), "AUTH_SECURITY_STORE_UNAVAILABLE"),
    (ResponseError("private-redis-detail"), "AUTH_SECURITY_STORE_UNAVAILABLE"),
])
def test_real_rate_limit_store_failure_rejects_before_oauth_without_leaking_details(monkeypatch, failure, code):
    monkeypatch.setattr(flask_app, "ensure_security_redis_available", lambda: None)
    monkeypatch.setattr(flask_app, "get_maintenance_state", lambda: {"enabled": False})
    monkeypatch.setattr(config, "FRONTEND_URL", "https://mangahub.art")
    monkeypatch.setattr(flask_app.limiter, "enabled", True)
    app = flask_app.create_app()
    app.config.update(TESTING=True, RATELIMIT_ENABLED=True)
    monkeypatch.setattr(flask_app.limiter, "_in_memory_fallback_enabled", False)
    monkeypatch.setattr(flask_app.limiter, "_storage_dead", False)
    start_oauth = Mock(side_effect=AssertionError("OAuth must not run without its rate limit"))
    monkeypatch.setattr(routes, "_start_oauth", start_oauth)
    storage_write = Mock(side_effect=failure)
    monkeypatch.setattr(flask_app.limiter.storage, "incr", storage_write)
    response = app.test_client().post("/auth/google", headers={
        "Origin": "https://mangahub.art", "X-MangaHub-CSRF": "1",
    })
    assert response.status_code == 503
    assert response.json["code"] == code
    assert "private-redis-detail" not in response.get_data(as_text=True)
    assert "no-store" in response.headers["Cache-Control"]
    assert response.headers["Access-Control-Allow-Origin"] == "https://mangahub.art"
    start_oauth.assert_not_called()
    assert storage_write.call_count == 1
    if code == "AUTH_REDIS_QUOTA_EXCEEDED":
        assert "Retry-After" not in response.headers


@pytest.mark.parametrize('reuse', [False, True])
@pytest.mark.parametrize('started,status', [(90, 401), (101, 200), (None, 401)])
def test_refresh_and_reuse_recovery_both_enforce_store_cutover(monkeypatch, reuse, started, status):
    monkeypatch.setattr(config, 'REDIS_FALLBACK_URL', 'rediss://content-fallback.invalid/0')
    monkeypatch.setattr(redis_runtime, 'security_cutover', lambda: 100)
    claims = {'sub': 'reader-id', 'iat': 200, 'amr': [] if started is None else [
        {'method': 'oauth', 'timestamp': started}, {'method': 'token_refresh', 'timestamp': 200}]}
    token = jwt.encode(claims, 'test-only-key-not-a-production-secret', algorithm='HS256')
    session = {'access_token': token, 'refresh_token': 'rotated-test-only', 'expires_at': time.time() + 3600}
    refresh = Mock(side_effect=RuntimeError('refresh token already used')) if reuse else Mock(return_value=session)
    monkeypatch.setattr(routes, '_refresh_session_singleflight', refresh)
    monkeypatch.setattr(routes, '_wait_for_cached_refresh_result', lambda key: session)
    monkeypatch.setattr(routes, '_fetch_session_profile', lambda user_id: {})
    monkeypatch.setattr(routes, '_is_access_token_revoked', lambda token, profile: False)
    profile_read = Mock(return_value=({}, {}))
    monkeypatch.setattr(routes, '_fetch_profile_and_settings', profile_read)
    app = Flask(__name__)
    app.config.update(TESTING=True, RATELIMIT_ENABLED=False)
    flask_app.limiter.init_app(app)
    app.register_blueprint(routes.auth_bp, url_prefix='/auth')
    response = app.test_client().post('/auth/refresh', json={
        'refresh_token': 'test-only-not-a-user-session', 'access_token': ''}, headers={
        'Origin': config.FRONTEND_URL, 'X-MangaHub-CSRF': '1'})
    assert response.status_code == status
    refresh.assert_called_once()
    if status == 401:
        assert 'session' not in response.json
        assert any('Max-Age=0' in value for value in response.headers.getlist('Set-Cookie'))
        profile_read.assert_not_called()
    else:
        assert response.json['session']['access_token'] == token
        assert 'refresh_token' not in response.json['session']


def test_transient_provider_failure_preserves_session_and_returns_specific_status(monkeypatch):
    refresh = Mock(side_effect=routes.AuthRetryableError('private-provider-detail', 503))
    monkeypatch.setattr(routes, '_refresh_session_singleflight', refresh)
    # Include the production after_request sanitizer, not only the blueprint.
    monkeypatch.setattr(flask_app, "ensure_security_redis_available", lambda: None)
    monkeypatch.setattr(redis_runtime, "security_cutover", lambda: 0)
    app = flask_app.create_app()
    app.config.update(TESTING=True)
    monkeypatch.setattr(flask_app.limiter, "enabled", False)
    response = app.test_client().post('/auth/refresh', json={'refresh_token': 'test-only'}, headers={
        'Origin': config.FRONTEND_URL, 'X-MangaHub-CSRF': '1'})
    assert response.status_code == 503
    assert response.json['code'] == 'AUTH_PROVIDER_TEMPORARY'
    assert 'private-provider-detail' not in response.get_data(as_text=True)
    assert 'session' not in response.json and not response.json.get('requires_relogin')
    assert not response.headers.getlist('Set-Cookie')
    refresh.assert_called_once()


@pytest.mark.parametrize("scenario", ["reuse", "peer", "local"])
def test_refresh_wait_is_bounded_and_only_rejected_rotation_requires_login(monkeypatch, scenario):
    monkeypatch.setattr(flask_app, "ensure_security_redis_available", lambda: None)
    monkeypatch.setattr(redis_runtime, "security_cutover", lambda: 0)
    monkeypatch.setattr(routes, "_load_cached_refresh_result", lambda key: None)
    monkeypatch.setattr(routes, "_acquire_redis_refresh_lock",
                        lambda key: (object(), "busy", "") if scenario == "peer" else (None, "", ""))
    lock = threading.Lock()
    if scenario == "local":
        lock.acquire()
    monkeypatch.setattr(routes, "_get_refresh_singleflight_lock", lambda key: lock)
    provider = Mock(side_effect=RuntimeError("Invalid refresh token: Already Used"))
    monkeypatch.setattr(routes, "_refresh_supabase_session", provider)
    app = flask_app.create_app()
    app.config.update(TESTING=True)
    monkeypatch.setattr(flask_app.limiter, "enabled", False)
    assert 0 < routes._REFRESH_SINGLEFLIGHT_WAIT_SECONDS <= 2
    monkeypatch.setattr(routes, "_REFRESH_SINGLEFLIGHT_WAIT_SECONDS", 0.01)
    response = app.test_client().post("/auth/refresh", json={"refresh_token": "test-only"}, headers={
        "Origin": config.FRONTEND_URL, "X-MangaHub-CSRF": "1"})
    assert "session" not in response.json and not response.headers.getlist("Set-Cookie")
    if scenario == "reuse":
        provider.assert_called_once()
        assert response.status_code == 401 and response.json.get("requires_relogin")
        assert not response.json.get("requires_retry")
    else:
        provider.assert_not_called()
        assert response.status_code == 409 and response.json.get("requires_retry")
        assert not response.json.get("requires_relogin")
    assert lock.locked() == (scenario == "local")
