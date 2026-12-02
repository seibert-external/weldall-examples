import json
import threading
import time
from datetime import UTC, datetime, timedelta

import pytest
from fastapi.testclient import TestClient
from weldall import create_dpop_proof, generate_es256_key_pair, issue_access_token

from app import create_app
from config import public_origin
from replay import RedisReplayStore

ORIGIN = "https://mail.weldall.example.com"
TOKEN = "test-provider-token-" + "a" * 32


class MemoryRedis:
    """Redis transport double only; route auth runs the actual published SDK."""

    def __init__(self):
        self.values = {}
        self.lock = threading.Lock()
        self.offline = False

    def ping(self):
        if self.offline:
            raise ConnectionError("offline")
        return True

    def set(self, key, value, nx=False, pxat=None, ex=None):
        self.ping()
        with self.lock:
            self.values = {k: v for k, v in self.values.items() if v[1] > time.time()}
            if nx and key in self.values:
                return False
            self.values[key] = (value, pxat / 1000 if pxat else time.time() + (ex or 300))
            return True

    def get(self, key):
        self.ping()
        value = self.values.get(key)
        return value[0] if value and value[1] > time.time() else None


@pytest.fixture
def fixture():
    key = generate_es256_key_pair()
    device = generate_es256_key_pair()
    redis = MemoryRedis()
    app = create_app(
        {
            "issuer": "https://weldall.example.com",
            "origin": ORIGIN,
            "signing_key": {"kid": "test", **key},
            "provider_token": TOKEN,
        },
        redis,
    )
    client = TestClient(app, base_url="http://internal:8000")

    def headers(path, method="GET", scopes=None, proof_origin=ORIGIN):
        token = issue_access_token(
            issuer=ORIGIN,
            subject="user-1",
            email="visitor@example.com",
            resource=f"{ORIGIN}/api",
            client_id="weldall-cli-at-mail",
            scopes=scopes if scopes is not None else ["mail:read"],
            jkt=device["jkt"],
            kid="test",
            private_jwk=key["private_jwk"],
        )
        proof = create_dpop_proof(
            {**device, "method": method, "url": f"{proof_origin}{path}", "access_token": token}
        )
        return {
            "authorization": f"DPoP {token}",
            "dpop": proof,
            "x-forwarded-host": "attacker.example",
            "x-forwarded-proto": "http",
        }

    return client, headers, redis


def test_health_metadata_and_missing_auth(fixture):
    client, _, _ = fixture
    assert client.get("/health").status_code == 200
    metadata = client.get("/.well-known/oauth-authorization-server").json()
    assert metadata["issuer"] == ORIGIN
    assert metadata["token_endpoint"] == f"{ORIGIN}/oauth/token"
    resource = client.get("/.well-known/oauth-protected-resource").json()
    assert resource["weldall_skills_endpoint"] == f"{ORIGIN}/.well-known/weldall-skills"
    assert "d" not in client.get("/.well-known/jwks.json").json()["keys"][0]
    assert client.get("/.well-known/weldall-skills").status_code == 401
    assert client.get("/api/messages").status_code == 401
    assert client.get("/api/mailbox").status_code == 401


def test_real_sdk_scope_proof_replay_and_reads(fixture):
    client, headers, _ = fixture
    path = "/api/messages?customerId=org-200"
    # Only mail:read is supported; a token with solely another scope is invalid.
    assert client.get(path, headers=headers(path, scopes=["other:read"])).status_code == 401
    assert (
        client.get(path, headers=headers(path, proof_origin="https://attacker.example")).status_code
        == 401
    )
    auth = headers(path)
    result = client.get(path, headers=auth)
    assert result.status_code == 200
    items = result.json()["items"]
    assert [m["id"] for m in items] == ["msg-1018", "msg-1007"]
    assert "body" not in items[0] and items[0]["excerpt"]
    assert client.get(path, headers=auth).status_code == 401
    for path in [
        "/api/mailbox",
        "/api/messages/msg-1017",
        "/api/threads/thr-kornfeld-verlaengerung",
        "/api/messages?unread=true",
        "/api/messages?q=frist",
    ]:
        assert client.get(path, headers=headers(path)).status_code == 200
    path = "/api/messages/missing"
    assert client.get(path, headers=headers(path)).status_code == 404


def test_dates_move_with_the_calendar():
    from datetime import UTC, datetime

    from data import MESSAGES
    from dates import shift, shift_all

    assert shift(datetime(2026, 10, 28, tzinfo=UTC)) == 0
    days = shift(datetime(2027, 2, 3, tzinfo=UTC))
    assert days == 98
    kornfeld = next(m for m in shift_all(MESSAGES, days) if m["id"] == "msg-1017")
    # By whole days, as in the contract register (31.10. + 98 days).
    assert "06.02.2027" in kornfeld["body"]
    assert kornfeld["receivedAt"].startswith("2027-02-02")


def test_english_with_lang_en_and_german_by_default(fixture):
    from datetime import date

    from dates import shift

    client, headers, _ = fixture

    def get(path):
        response = client.get(path, headers=headers(path))
        assert response.status_code == 200
        return response.json()

    path = "/api/messages?folder=Posteingang&customerId=org-300&lang=en"
    items = get(path)["items"]
    assert items[0]["id"] == "msg-1017"
    assert items[0]["subject"] == "RE: Maintenance contract renewal: deadline this week"
    assert items[0]["folder"] == "Posteingang"
    deadline = date(2026, 10, 31) + timedelta(days=shift(datetime.now(UTC)))
    english = get("/api/messages/msg-1017?lang=en")["item"]["body"]
    assert f"notice by {deadline.day} {deadline:%b %Y}" in english
    german = get("/api/messages/msg-1017")["item"]
    assert german["subject"] == "AW: Verlängerung Wartungsvertrag – Frist diese Woche"
    assert f"{deadline:%d.%m.%Y}" in german["body"]
    assert get("/api/messages/msg-1017?lang=fr")["item"]["subject"] == german["subject"]
    mailbox = get("/api/mailbox?lang=en")
    assert mailbox["name"] == "Brakenstedt Sales"
    assert [f["name"] for f in mailbox["folders"]] == ["Posteingang", "Gesendet"]
    assert mailbox["folders"] == get("/api/mailbox")["folders"]
    path = "/api/threads/missing?lang=en"
    assert client.get(path, headers=headers(path)).json()["detail"] == "No thread with this ID."


def test_english_dates_have_no_leading_zero():
    from datetime import date

    from dates import local_date, shift_all

    assert local_date(date(2026, 12, 31), "en") == "31 Dec 2026"
    assert shift_all("by [[2026-10-31]]", 98, "en") == "by 6 Feb 2027"
    assert shift_all("by [[2026-10-31]]", 98) == "by 06.02.2027"


def test_write_is_authenticated_friendly_and_does_not_mutate(fixture):
    client, headers, _ = fixture
    path = "/api/messages/msg-1018"
    before = client.get(path, headers=headers(path)).json()
    assert client.delete(path).status_code == 401
    result = client.delete(path, headers=headers(path, "DELETE"))
    assert result.status_code == 405
    assert result.json()["changed"] is False
    assert client.get(path, headers=headers(path)).json() == before


def test_provider_is_separate_token_authenticated_and_grants_only_readers(fixture):
    client, headers, redis = fixture
    auth = {"authorization": f"Token {TOKEN}"}
    assert client.get("/api/management/groups/").status_code == 401
    assert (
        client.get(
            "/api/management/groups/", headers=headers("/api/management/groups/")
        ).status_code
        == 401
    )
    assert client.get("/api/messages", headers=auth).status_code == 401
    groups = client.get("/api/management/groups/", headers=auth).json()
    assert [g["ou"] for g in groups] == ["demo-readers", "praxis-demo", "model-demo"]
    for email in [
        "visitor@example.com",
        "a" * 64 + "@" + ".".join(["b" * 60, "c" * 60, "d" * 55, "com"]),
    ]:
        result = client.get(
            "/api/management/users/", params={"mail": f" {email.upper()} "}, headers=auth
        )
        user = result.json()[0]
        assert user["email"] == email
        assert len(user["username"]) <= 191
        detail = client.get(f"/api/management/users/{user['username']}/", headers=auth).json()
        assert detail["email"] == email
        assert detail["groups"] == ["demo-readers"]
        assert all(expiry <= time.time() + 300 for _, expiry in redis.values.values())
    assert (
        client.get("/api/management/users/", params={"mail": "invalid"}, headers=auth).json() == []
    )
    assert client.get("/api/management/users/not-valid/", headers=auth).status_code == 404


def test_praxis_group_only_for_listed_members():
    redis = MemoryRedis()
    key = generate_es256_key_pair()
    app = create_app(
        {
            "issuer": "https://weldall.example.com",
            "origin": ORIGIN,
            "signing_key": {"kid": "test", **key},
            "provider_token": TOKEN,
            "praxis_members": " Member@Example.com , second@example.com",
        },
        redis,
    )
    client = TestClient(app, base_url="http://internal:8000")
    auth = {"authorization": f"Token {TOKEN}"}

    def groups_of(email):
        user = client.get("/api/management/users/", params={"mail": email}, headers=auth).json()[0]
        return client.get(f"/api/management/users/{user['username']}/", headers=auth).json()[
            "groups"
        ]

    assert groups_of("member@example.com") == ["demo-readers", "praxis-demo"]
    assert groups_of("visitor@example.com") == ["demo-readers"]
    assert (
        client.get("/api/management/groups/praxis-demo/", headers=auth).json()["ou"]
        == "praxis-demo"
    )
    assert client.get("/api/management/groups/other/", headers=auth).status_code == 404


def test_replay_expiry_concurrency_and_outage_fail_closed(fixture):
    client, headers, redis = fixture
    store = RedisReplayStore(redis)
    assert store.consume("old", datetime.now(UTC) - timedelta(seconds=1)) is False
    assert store.consume("proof", datetime.now(UTC) + timedelta(minutes=1)) is True
    assert store.consume("proof", datetime.now(UTC) + timedelta(minutes=1)) is False
    assert next(iter(redis.values)).startswith("mail:replay:")
    from concurrent.futures import ThreadPoolExecutor

    with ThreadPoolExecutor(max_workers=10) as pool:
        assert (
            sum(
                pool.map(
                    lambda _: store.consume("parallel", datetime.now(UTC) + timedelta(minutes=1)),
                    range(20),
                )
            )
            == 1
        )
    auth = headers("/api/messages")
    redis.offline = True
    assert client.get("/health").status_code == 503
    assert client.get("/api/messages", headers=auth).status_code == 503


def test_real_id_jag_exchange_and_skill_catalog(monkeypatch):
    from weldall import JWT_DPOP_GRANT, issue_id_jag, sign_es256
    from weldall.discovery import WeldallDiscovery

    issuer = "https://weldall.example.com"
    issuer_key = generate_es256_key_pair()
    key = generate_es256_key_pair()
    device = generate_es256_key_pair()

    def fetch_json(self, url):
        if url == f"{issuer}/.well-known/oauth-authorization-server":
            return {"issuer": issuer, "jwks_uri": f"{issuer}/jwks"}
        assert url == f"{issuer}/jwks"
        return {
            "keys": [{**issuer_key["public_jwk"], "kid": "issuer", "alg": "ES256", "use": "sig"}]
        }

    monkeypatch.setattr(WeldallDiscovery, "_fetch_json", fetch_json)
    app = create_app(
        {
            "issuer": issuer,
            "origin": ORIGIN,
            "signing_key": {"kid": "local", **key},
            "provider_token": TOKEN,
        },
        MemoryRedis(),
    )
    client = TestClient(app, base_url="http://internal:8000")
    assertion = issue_id_jag(
        issuer=issuer,
        subject="user-1",
        email="visitor@example.com",
        audience=ORIGIN,
        client_id="weldall-cli-at-mail",
        resource=f"{ORIGIN}/api",
        scopes=["mail:read"],
        jkt=device["jkt"],
        kid="issuer",
        private_jwk=issuer_key["private_jwk"],
    )
    proof = create_dpop_proof({**device, "method": "POST", "url": f"{ORIGIN}/oauth/token"})
    response = client.post(
        "/oauth/token",
        data={"grant_type": JWT_DPOP_GRANT, "assertion": assertion},
        headers={"dpop": proof},
    )
    assert response.status_code == 200
    token = response.json()["access_token"]
    proof = create_dpop_proof(
        {**device, "method": "GET", "url": f"{ORIGIN}/api/messages", "access_token": token}
    )
    assert (
        client.get(
            "/api/messages", headers={"authorization": f"DPoP {token}", "dpop": proof}
        ).status_code
        == 200
    )
    now = int(time.time())
    assertion = sign_es256(
        {
            "iss": issuer,
            "sub": issuer,
            "aud": f"{ORIGIN}/.well-known/weldall-skills",
            "resource": f"{ORIGIN}/api",
            "purpose": "skills:read",
            "iat": now,
            "exp": now + 60,
            "jti": "skill-test",
        },
        kid="issuer",
        private_jwk=issuer_key["private_jwk"],
        typ="weldall-skills+jwt",
    )
    auth = {"authorization": f"Bearer {assertion}"}
    response = client.get("/.well-known/weldall-skills", headers=auth)
    assert response.status_code == 200
    skills = response.json()["skills"]
    assert [skill["id"] for skill in skills] == ["start-postfach", "search"]
    assert all(skill["requiredScopes"] == ["mail:read"] for skill in skills)
    # Published skills are read by agents; keep them free of demo framing.
    published = json.dumps(skills)
    for tell in ["demo", "Demo", "fictional", "Fictional", "mock", "synthetic"]:
        assert tell not in published, f"skill catalog leaks {tell!r}"
    assert client.get("/.well-known/weldall-skills", headers=auth).status_code == 401


def test_invalid_origin_rejected():
    for value in ["http://example.com", f"{ORIGIN}/", f"{ORIGIN}/path", f"{ORIGIN}?x=1"]:
        with pytest.raises(ValueError):
            public_origin(value)


def test_model_group_only_for_listed_members():
    def groups_for(model_members, email, model_domains=""):
        client = TestClient(
            create_app(
                {
                    "issuer": "https://weldall.example.com",
                    "origin": ORIGIN,
                    "signing_key": {"kid": "test", **generate_es256_key_pair()},
                    "provider_token": TOKEN,
                    "model_members": model_members,
                    "model_domains": model_domains,
                },
                MemoryRedis(),
            ),
            base_url="http://internal:8000",
        )
        auth = {"authorization": f"Token {TOKEN}"}
        user = client.get("/api/management/users/", params={"mail": email}, headers=auth).json()[0]
        return client.get(f"/api/management/users/{user['username']}/", headers=auth).json()[
            "groups"
        ], client.get("/api/management/groups/model-demo/", headers=auth).json()

    listed, group = groups_for(" Member@Example.com , second@example.com", "member@example.com")
    assert listed == ["demo-readers", "model-demo"]
    assert group["cn"] == "Model access for the mobile app"
    assert groups_for("member@example.com", "visitor@example.com")[0] == ["demo-readers"]
    assert groups_for("", "member@example.com")[0] == ["demo-readers"]
    # Trial instances: every person of the company domain, nobody from a lookalike domain.
    trial = " Example.com "
    assert groups_for("", "Anyone@example.com", trial)[0] == ["demo-readers", "model-demo"]
    assert groups_for("", "anyone@sub.example.com", trial)[0] == ["demo-readers"]
    assert groups_for("", "anyone@example.com.evil.test", trial)[0] == ["demo-readers"]
    assert groups_for("", "anyone@example.org", "example.com example.org")[0] == ["demo-readers", "model-demo"]
