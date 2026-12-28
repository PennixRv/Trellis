"""Native session identity and bounded filesystem addresses; no task state."""

from __future__ import annotations

import hashlib
import json
import re
from typing import TypedDict


PLATFORM_ALIASES = {"zcode": "claude", "factory": "droid"}
SESSION_ID_KEYS = ("session_id", "sessionId", "sessionID")
CONVERSATION_ID_KEYS = ("conversation_id", "conversationId", "conversationID")
TRANSCRIPT_ID_KEYS = ("transcript_path", "transcriptPath", "transcript")


class SessionIdentityError(ValueError):
    """An identity cannot be used without losing or contradicting its source."""

    def __init__(self, message: str, *, filename: str | None = None):
        super().__init__(message)
        self.filename = filename


class NativeSessionIdentity(TypedDict):
    platform: str
    kind: str
    value: str


def native_session_identity(platform: str, kind: str, value: str) -> NativeSessionIdentity:
    """Keep native IDs verbatim; session/conversation remain historical aliases."""
    if not isinstance(platform, str) or not platform or kind not in {"session", "conversation", "transcript"}:
        raise SessionIdentityError("Invalid native session identity platform or kind")
    if not isinstance(value, str) or not value:
        raise SessionIdentityError("Native session identity must be a nonempty string")
    try:
        platform.encode("utf-8")
        value.encode("utf-8")
    except UnicodeError as error:
        raise SessionIdentityError("Native session identity must be valid UTF-8") from error
    return {
        "platform": PLATFORM_ALIASES.get(platform, platform),
        "kind": "session" if kind == "conversation" else kind,
        "value": value,
    }


def read_native_session_identity(value: object) -> NativeSessionIdentity:
    """Validate persisted/forwarded identity once at its owning boundary."""
    if not isinstance(value, dict) or set(value) != {"platform", "kind", "value"}:
        raise SessionIdentityError("Invalid native_identity record; preserve the original session")
    if not all(isinstance(value[key], str) for key in ("platform", "kind", "value")):
        raise SessionIdentityError("Invalid native_identity fields; preserve the original session")
    identity = native_session_identity(value["platform"], value["kind"], value["value"])
    if identity != value:
        raise SessionIdentityError("Noncanonical native_identity record; preserve the original session")
    return identity


def native_session_key(identity: NativeSessionIdentity) -> str:
    """Address the full identity; writers must also retain and verify its original."""
    encoded = json.dumps(
        [identity["platform"], identity["kind"], identity["value"]],
        ensure_ascii=False, separators=(",", ":"),
    ).encode("utf-8")
    return "ctx2_" + hashlib.sha256(encoded).hexdigest()


def normalized_session_key(value: str) -> str:
    """A subprocess key is already encoded, not another native ID to sanitize."""
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,249}", value):
        raise SessionIdentityError(
            "Invalid normalized session key; use the exact TRELLIS_CONTEXT_ID supplied "
            "by the native host bridge, not a native ID or a path. No session was claimed."
        )
    return value


def legacy_session_key(identity: NativeSessionIdentity) -> str | None:
    """Reproduce the old address for proof-based reads only, never a new write."""
    value = identity["value"].strip()
    if not value:
        return None
    platform = re.sub(r"[^A-Za-z0-9._-]+", "_", identity["platform"]).strip("._-")[:160] or "session"
    platform = PLATFORM_ALIASES.get(platform, platform)
    digest = hashlib.sha256(value.encode("utf-8")).hexdigest()[:24]
    if identity["kind"] == "transcript":
        return f"{platform}_transcript_{digest}"
    safe = re.sub(r"[^A-Za-z0-9._-]+", "_", value).strip("._-")[:160]
    return f"{platform}_{safe or digest}"


def legacy_session_keys(identity: NativeSessionIdentity) -> tuple[str, ...]:
    """Include historical extension addresses as proof-only candidates."""
    key = legacy_session_key(identity)
    keys = [key] if key is not None else []
    if identity["platform"] == "pi" and identity["kind"] == "session":
        value = identity["value"].strip()
        if value:
            safe = re.sub(r"[^A-Za-z0-9._-]+", "_", value)
            suffix = "" if safe == value else "_" + hashlib.sha256(value.encode("utf-8")).hexdigest()[:24]
            previous = f"pi_{safe}{suffix}"
            if re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,249}", previous) and previous not in keys:
                keys.append(previous)
    if identity["platform"] == "omp":
        raw = identity["value"]
        digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:24]
        safe = re.sub(r"[^A-Za-z0-9._-]+", "_", raw.strip()).strip("._-")[:160]
        previous = f"omp_transcript_{digest}" if identity["kind"] == "transcript" else f"omp_{safe or digest}"
        if previous not in keys:
            keys.append(previous)
    return tuple(keys)


def recorded_session_identity(context: dict) -> NativeSessionIdentity | None:
    """Read original identity proof; an unknown old record is not an unset ID."""
    proofs: list[NativeSessionIdentity] = []
    if "native_identity" in context:
        proofs.append(read_native_session_identity(context["native_identity"]))
    platform = context.get("platform")
    if isinstance(platform, str) and platform:
        for kind, keys in (
            ("session", SESSION_ID_KEYS),
            ("conversation", CONVERSATION_ID_KEYS),
            ("transcript", TRANSCRIPT_ID_KEYS),
        ):
            value = next(
                (context[key] for key in keys if isinstance(context.get(key), str) and context[key]),
                None,
            )
            if value is not None:
                proofs.append(native_session_identity(platform, kind, value))
                break
    # Only Codex writes the versioned native turn record.
    turn = context.get("turn")
    if isinstance(turn, dict) and type(turn.get("schema_version")) is int and turn["schema_version"] == 1:
        value = turn.get("session_id")
        if isinstance(value, str) and value:
            proofs.append(native_session_identity("codex", "session", value))
    if not proofs:
        return None
    if any(proof != proofs[0] for proof in proofs[1:]):
        raise SessionIdentityError("Conflicting original session identity proofs; preserve the record")
    return proofs[0]
