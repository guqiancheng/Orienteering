"""Event-admin PIN hashing and verification (scrypt, TECH_PLAN §2.1)."""

from __future__ import annotations

import hashlib
import hmac
import secrets

_PIN_SCRYPT_N = 2**14
_PIN_SCRYPT_R = 8
_PIN_SCRYPT_P = 1
_PIN_SCRYPT_MAXMEM = 64 * 1024 * 1024


def hash_admin_pin(pin: str) -> str:
    """Hash the event admin PIN so the plaintext is never persisted."""
    salt = secrets.token_bytes(16)
    digest = hashlib.scrypt(
        pin.encode("utf-8"),
        salt=salt,
        n=_PIN_SCRYPT_N,
        r=_PIN_SCRYPT_R,
        p=_PIN_SCRYPT_P,
        maxmem=_PIN_SCRYPT_MAXMEM,
        dklen=32,
    )
    return f"scrypt${_PIN_SCRYPT_N}${_PIN_SCRYPT_R}${_PIN_SCRYPT_P}${salt.hex()}${digest.hex()}"


def verify_admin_pin(encoded: str, pin: str) -> bool:
    try:
        scheme, n, r, p, salt_hex, digest_hex = encoded.split("$")
        if (scheme, n, r, p) != (
            "scrypt", str(_PIN_SCRYPT_N), str(_PIN_SCRYPT_R), str(_PIN_SCRYPT_P),
        ):
            return False
        salt, digest = bytes.fromhex(salt_hex), bytes.fromhex(digest_hex)
        if len(salt) != 16 or len(digest) != 32:
            return False
        candidate = hashlib.scrypt(
            pin.encode(), salt=salt, n=_PIN_SCRYPT_N, r=_PIN_SCRYPT_R,
            p=_PIN_SCRYPT_P, maxmem=_PIN_SCRYPT_MAXMEM, dklen=32,
        )
        return hmac.compare_digest(candidate, digest)
    except ValueError:
        return False
