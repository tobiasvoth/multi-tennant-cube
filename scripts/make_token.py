#!/usr/bin/env python3
"""Erzeugt ein Test-Token (HS256) für die REST-API. Nur für Entwicklung.
In Produktion stellt der Identity Provider die Tokens aus.

Aufruf:
  python3 scripts/make_token.py <tenant> [gruppen] [sub]
  python3 scripts/make_token.py team_a analyst anna@example.com
  python3 scripts/make_token.py team_b admin,analyst

Der Schlüssel kommt aus CUBEJS_API_SECRET (Umgebung oder .env im Projektordner).
Nur Standardbibliothek, keine Abhängigkeiten.
"""
import base64
import hashlib
import hmac
import json
import os
import re
import sys
import time
from pathlib import Path


def read_secret():
    secret = os.environ.get("CUBEJS_API_SECRET")
    if secret:
        return secret
    env_file = Path(__file__).resolve().parent.parent / ".env"
    if env_file.exists():
        for line in env_file.read_text(encoding="utf-8").splitlines():
            match = re.match(r"^\s*CUBEJS_API_SECRET\s*=\s*(.*?)\s*$", line)
            if match and match.group(1):
                return re.sub(r"^[\"']|[\"']$", "", match.group(1))
    return None


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def b64url_json(value) -> str:
    return b64url(json.dumps(value, separators=(",", ":")).encode("utf-8"))


def main(argv):
    if not argv:
        print("Aufruf: python3 scripts/make_token.py <tenant> [gruppen] [sub]", file=sys.stderr)
        return 1
    tenant = argv[0]
    groups = argv[1] if len(argv) > 1 else "analyst"
    sub = argv[2] if len(argv) > 2 else f"test-user@{tenant}"

    secret = read_secret()
    if not secret:
        print("CUBEJS_API_SECRET nicht gefunden (Umgebung oder .env).", file=sys.stderr)
        return 1

    now = int(time.time())
    header = {"alg": "HS256", "typ": "JWT"}
    payload = {
        "sub": sub,
        "tenant": tenant,
        "groups": [g for g in groups.split(",") if g],
        "iat": now,
        "exp": now + 3600,  # kurze Laufzeit: 1 Stunde
    }
    unsigned = f"{b64url_json(header)}.{b64url_json(payload)}"
    signature = hmac.new(secret.encode("utf-8"), unsigned.encode("ascii"), hashlib.sha256).digest()
    sys.stdout.write(f"{unsigned}.{b64url(signature)}\n")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
