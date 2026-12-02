"""DEMO DIRECTORY: every verified identity gets the demo-readers group.

Weldall performs identity verification and decides who may sign in: in the public
demo anyone, in a trial instance only the company's email domains (the login
provider's allowed domains). This directory never restricts login itself.

The listed members (PRAXIS_DEMO_MEMBERS) also get praxis-demo, which reads the
fictional dental practice used in customer demos. The members in
MODEL_DEMO_MEMBERS, and everyone whose email domain is in MODEL_DEMO_DOMAINS
(trial instances: the company domain), also get model-demo, which allows the
mobile app's model key. This Token-protected directory is not an identity
provider and must never be the group source for real company data.
"""

import hashlib
import hmac
import re

from email_validator import EmailNotValidError, validate_email
from fastapi import APIRouter, Depends, Header, HTTPException

GROUP = {
    "ou": "demo-readers",
    "cn": "Public demo readers",
    "description": "Read the fictional records of the demo company",
}
PRAXIS_GROUP = {
    "ou": "praxis-demo",
    "cn": "Dental practice demo",
    "description": "Read the fictional dental practice used in customer demos",
}
MODEL_GROUP = {
    "ou": "model-demo",
    "cn": "Model access for the mobile app",
    "description": "Fetch a model key for the mobile app",
}


def parse_members(value: str) -> frozenset[str]:
    # Commas or whitespace, like Weldall's list of allowed email domains.
    return frozenset(m.lower() for m in re.split(r"[\s,]+", value) if m)


def provider_router(
    redis,
    token: str,
    praxis_members: frozenset[str] = frozenset(),
    model_members: frozenset[str] = frozenset(),
    model_domains: frozenset[str] = frozenset(),
):
    if len(token) < 32:
        raise ValueError("DEMO_GROUP_PROVIDER_TOKEN must contain at least 32 characters")
    expected = hashlib.sha256(f"Token {token}".encode()).digest()

    def authenticate(authorization: str = Header(default="")):
        if not hmac.compare_digest(hashlib.sha256(authorization.encode()).digest(), expected):
            raise HTTPException(status_code=401, detail="Invalid provider credential")

    router = APIRouter(prefix="/api/management", dependencies=[Depends(authenticate)])

    known = {g["ou"]: g for g in (GROUP, PRAXIS_GROUP, MODEL_GROUP)}

    @router.get("/groups/")
    def groups():
        return list(known.values())

    @router.get("/groups/{group_id}/")
    def group(group_id: str):
        if group_id not in known:
            raise HTTPException(status_code=404, detail="Group not found")
        return known[group_id]

    @router.get("/users/")
    def users(mail: str):
        email = mail.strip().lower()
        try:
            validate_email(email, check_deliverability=False, test_environment=True)
        except EmailNotValidError:
            return []
        if len(email) > 320:
            return []
        username = hashlib.sha256(email.encode()).hexdigest()
        # IDs stay under Weldall's 191-char limit, even for long valid emails.
        # Only the immediate lookup/detail exchange needs this real identity.
        redis.set(f"mail:directory:{username}", email, ex=300)
        return [{"username": username, "email": email, "is_active": True}]

    @router.get("/users/{username}/")
    def user(username: str):
        if not re.fullmatch(r"[0-9a-f]{64}", username):
            raise HTTPException(status_code=404, detail="User not found")
        email = redis.get(f"mail:directory:{username}")
        if not email:
            raise HTTPException(status_code=404, detail="User lookup expired")
        groups = [GROUP["ou"]]
        if email in praxis_members:
            groups.append(PRAXIS_GROUP["ou"])
        if email in model_members or email.rpartition("@")[2] in model_domains:
            groups.append(MODEL_GROUP["ou"])
        return {"username": username, "email": email, "is_active": True, "groups": groups}

    return router
