#!/usr/bin/env python3
"""Kleine Verwaltungsoberfläche für users.csv (Benutzer, Mandant, Gruppen, aktiv).

Nur Standardbibliothek. Die Datei wird direkt gelesen und geschrieben; Cube liest sie bei
jeder Anmeldung neu (Änderung wirkt sofort, kein Neustart).

Schutz:
  - HTTP Basic Auth (ADMIN_AUTH=on, ADMIN_USER / ADMIN_PASSWORD mind. 12 Zeichen); mit ADMIN_AUTH=off
    (nur Test) entfällt die Anmeldung, dann ist der Host-Check umso wichtiger
  - Host-Check (ALLOWED_HOSTS, Standard localhost,127.0.0.1) gegen DNS-Rebinding
  - Änderungen nur mit Header X-Requested-With (verhindert CSRF aus fremden Seiten)
  - Mandanten nur aus dem Ordner model/, Felder streng validiert (kein Komma, kein Zeilenumbruch)
"""
import base64
import hashlib
import hmac
import json
import os
import re
import sys
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

USERS_FILE = Path(os.environ.get("USERS_FILE", "/data/users.csv"))
MODEL_DIR = Path(os.environ.get("MODEL_DIR", "/model"))
PORT = int(os.environ.get("PORT", "9999"))
ADMIN_USER = os.environ.get("ADMIN_USER", "admin")
ADMIN_PASSWORD = os.environ.get("ADMIN_PASSWORD", "")
AUTH_ENABLED = os.environ.get("ADMIN_AUTH", "off").strip().lower() == "on"
API_SECRET = os.environ.get("CUBEJS_API_SECRET", "")
ALLOWED_HOSTS = {h.strip().lower() for h in os.environ.get("ALLOWED_HOSTS", "localhost,127.0.0.1").split(",") if h.strip()}
MAX_TOKEN_HOURS = 24 * 30
DEFAULT_TOKEN_HOURS = 1
STATIC_DIR = Path(__file__).resolve().parent / "static"
STATIC_FILES = {  # feste Liste, kein Dateizugriff über den Pfad
    "/static/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/static/style.css": ("style.css", "text/css; charset=utf-8"),
}

KNOWN_GROUPS = ["admin", "analyst"]  # Vorschläge in der Oberfläche, weitere sind erlaubt
USER_RE = re.compile(r"^[A-Za-z0-9._%+@-]{1,254}$")
GROUP_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
HEADER_ROW = "user,tenant,groups,active"
DEFAULT_PREAMBLE = ["# Benutzer für REST-API und SQL-API. Verwaltet über die Weboberfläche (Port 9999)."]
MAX_BODY = 10_000
CSRF_HEADER = "X-Requested-With"
CSRF_VALUE = "user-admin"

LOCK = threading.Lock()


class ApiError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


# --- Datei lesen/schreiben ------------------------------------------------------------

def read_store():
    """Liest users.csv wie cube.js. Gibt (Kommentarkopf, Benutzerliste) zurück."""
    preamble, users, seen_header = [], [], False
    if USERS_FILE.exists():
        for raw in USERS_FILE.read_text(encoding="utf-8").splitlines():
            line = raw.strip()
            if not line:
                continue
            if line.startswith("#"):
                if not seen_header and not users:
                    preamble.append(raw.rstrip())
                continue
            parts = [p.strip() for p in line.split(",")]
            if parts[0] == "user" and len(parts) > 1 and parts[1] == "tenant":
                seen_header = True
                continue
            if len(parts) < 2 or not parts[0] or not parts[1]:
                continue
            users.append(
                {
                    "user": parts[0],
                    "tenant": parts[1],
                    "groups": [g for g in (parts[2] if len(parts) > 2 else "").split("|") if g],
                    "active": (parts[3].lower() == "true") if len(parts) > 3 else True,
                }
            )
    return (preamble or list(DEFAULT_PREAMBLE)), users


def write_store(preamble, users):
    """Schreibt in dieselbe Datei (gleicher Inode, damit der Docker-Bind-Mount gültig bleibt)."""
    rows = [
        f"{u['user']},{u['tenant']},{'|'.join(u['groups'])},{'true' if u['active'] else 'false'}"
        for u in users
    ]
    data = ("\n".join(preamble + [HEADER_ROW] + rows) + "\n").encode("utf-8")
    with open(USERS_FILE, "r+b" if USERS_FILE.exists() else "wb") as f:
        f.write(data)  # ein Schreibvorgang, danach kürzen: kein Moment mit leerer Datei
        f.truncate()
        f.flush()
        os.fsync(f.fileno())


def list_tenants():
    if not MODEL_DIR.is_dir():
        return []
    return sorted(p.name for p in MODEL_DIR.iterdir() if p.is_dir())


# --- Validierung ----------------------------------------------------------------------

def clean_user(value):
    if not isinstance(value, str) or not USER_RE.match(value.strip()):
        raise ApiError(400, "Benutzername: 1-254 Zeichen aus Buchstaben, Ziffern und . _ % + @ -")
    return value.strip()


def clean_tenant(value):
    if value not in list_tenants():
        raise ApiError(400, "Unbekannter Mandant (es gibt nur Ordner unter model/)")
    return value


def clean_groups(value):
    if not isinstance(value, list) or not value:
        raise ApiError(400, "Mindestens eine Gruppe angeben")
    groups = []
    for g in value:
        if not isinstance(g, str) or not GROUP_RE.match(g.strip()):
            raise ApiError(400, "Gruppe: 1-64 Zeichen aus Buchstaben, Ziffern, _ und -")
        if g.strip() not in groups:
            groups.append(g.strip())
    return groups


def clean_active(value):
    if not isinstance(value, bool):
        raise ApiError(400, "active muss true oder false sein")
    return value


# --- Aktionen -------------------------------------------------------------------------

def audit(action, user, extra=None):
    entry = {"event": "user_admin", "ts": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "by": ADMIN_USER if AUTH_ENABLED else "-", "action": action, "user": user}
    entry.update(extra or {})
    print(json.dumps(entry), flush=True)


def b64url(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def mint_token(entry, hours):
    """HS256-JWT wie scripts/make_token.py. Mandant kommt aus der CSV, sub = Benutzername."""
    now = int(time.time())
    header = {"alg": "HS256", "typ": "JWT"}
    payload = {"sub": entry["user"], "tenant": entry["tenant"], "groups": entry["groups"], "iat": now, "exp": now + int(hours * 3600)}
    part = lambda obj: b64url(json.dumps(obj, separators=(",", ":")).encode("utf-8"))
    unsigned = part(header) + "." + part(payload)
    signature = hmac.new(API_SECRET.encode("utf-8"), unsigned.encode("ascii"), hashlib.sha256).digest()
    return unsigned + "." + b64url(signature), payload["exp"]


def api_token(user, body):
    if not API_SECRET:
        raise ApiError(503, "CUBEJS_API_SECRET ist im Container nicht gesetzt")
    hours = body.get("hours", DEFAULT_TOKEN_HOURS)
    if isinstance(hours, bool) or not isinstance(hours, (int, float)) or not 0 < hours <= MAX_TOKEN_HOURS:
        raise ApiError(400, "Laufzeit: mehr als 0 und höchstens %d Stunden" % MAX_TOKEN_HOURS)
    _, users = read_store()
    entry = next((u for u in users if u["user"] == user), None)
    if entry is None:
        raise ApiError(404, "Benutzer nicht gefunden")
    if not entry["active"]:
        raise ApiError(409, "Benutzer ist gesperrt, Cube würde das Token ablehnen")
    token, exp = mint_token(entry, hours)
    audit("token", user, {"hours": hours})
    return {"token": token, "user": user, "tenant": entry["tenant"], "groups": entry["groups"], "expires_at": exp}


def api_list():
    _, users = read_store()
    return {"users": users, "tenants": list_tenants(), "groups": KNOWN_GROUPS}


def api_create(body):
    user = clean_user(body.get("user"))
    entry = {
        "user": user,
        "tenant": clean_tenant(body.get("tenant")),
        "groups": clean_groups(body.get("groups")),
        "active": clean_active(body.get("active", True)),
    }
    with LOCK:
        preamble, users = read_store()
        if any(u["user"] == user for u in users):
            raise ApiError(409, "Benutzer existiert bereits")
        users.append(entry)
        write_store(preamble, users)
    audit("create", user)
    return entry


def api_update(user, body):
    with LOCK:
        preamble, users = read_store()
        entry = next((u for u in users if u["user"] == user), None)
        if entry is None:
            raise ApiError(404, "Benutzer nicht gefunden")
        if "tenant" in body:
            entry["tenant"] = clean_tenant(body["tenant"])
        if "groups" in body:
            entry["groups"] = clean_groups(body["groups"])
        if "active" in body:
            entry["active"] = clean_active(body["active"])
        write_store(preamble, users)
    audit("update", user)
    return entry


def api_delete(user):
    with LOCK:
        preamble, users = read_store()
        remaining = [u for u in users if u["user"] != user]
        if len(remaining) == len(users):
            raise ApiError(404, "Benutzer nicht gefunden")
        write_store(preamble, remaining)
    audit("delete", user)
    return {"deleted": user}


# --- HTTP -----------------------------------------------------------------------------

class Handler(BaseHTTPRequestHandler):
    server_version = "user-admin"
    sys_version = ""

    def log_message(self, fmt, *args):  # kein Zugriffslog mit Authorization-Daten
        pass

    def _send(self, status, body, content_type, extra=None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def _json(self, status, payload):
        self._send(status, json.dumps(payload).encode("utf-8"), "application/json; charset=utf-8")

    def _authorized(self):
        header = self.headers.get("Authorization", "")
        if not header.startswith("Basic "):
            return False
        try:
            user, _, password = base64.b64decode(header[6:]).decode("utf-8").partition(":")
        except Exception:
            return False
        ok_user = hmac.compare_digest(user.encode(), ADMIN_USER.encode())
        ok_pass = hmac.compare_digest(password.encode(), ADMIN_PASSWORD.encode())
        return ok_user and ok_pass

    def _check_request(self, mutating):
        host = self.headers.get("Host", "").rsplit(":", 1)[0].strip("[]").lower()
        if host not in ALLOWED_HOSTS:
            self._json(403, {"error": "Host nicht erlaubt (ALLOWED_HOSTS)"})
            return False
        if AUTH_ENABLED and not self._authorized():
            time.sleep(0.5)  # bremst Raten
            self._send(
                HTTPStatus.UNAUTHORIZED,
                b"Anmeldung erforderlich",
                "text/plain; charset=utf-8",
                {"WWW-Authenticate": 'Basic realm="Benutzerverwaltung", charset="UTF-8"'},
            )
            return False
        if mutating:
            if self.headers.get(CSRF_HEADER) != CSRF_VALUE:
                self._json(403, {"error": "Header fehlt"})
                return False
            origin = self.headers.get("Origin")
            if origin and urlsplit(origin).netloc != self.headers.get("Host"):
                self._json(403, {"error": "Fremder Origin"})
                return False
        return True

    def _read_raw(self):
        """Body immer zuerst lesen, auch wenn die Anfrage danach abgelehnt wird (sonst bricht die Verbindung ab)."""
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = -1
        if length < 0 or length > MAX_BODY:
            self.close_connection = True
            return None
        return self.rfile.read(length) if length else b""

    def _body(self):
        if self._raw is None:
            raise ApiError(413, "Anfrage ungültig oder zu groß")
        try:
            body = json.loads(self._raw or b"{}")
        except ValueError:
            raise ApiError(400, "Kein gültiges JSON")
        if not isinstance(body, dict):
            raise ApiError(400, "JSON-Objekt erwartet")
        return body

    def _user_from_path(self, path):
        prefix = "/api/users/"
        if not path.startswith(prefix) or len(path) == len(prefix):
            return None
        return unquote(path[len(prefix):])

    def _dispatch(self, method):
        path = urlsplit(self.path).path
        mutating = method != "GET"
        self._raw = self._read_raw()
        if not self._check_request(mutating):
            return
        try:
            if method == "GET" and path in ("/", "/index.html"):
                html = (STATIC_DIR / "index.html").read_bytes()
                return self._send(200, html, "text/html; charset=utf-8")
            if method == "GET" and path in STATIC_FILES:
                name, ctype = STATIC_FILES[path]
                return self._send(200, (STATIC_DIR / name).read_bytes(), ctype)
            if method == "GET" and path == "/api/users":
                return self._json(200, api_list())
            if method == "POST" and path == "/api/users":
                return self._json(201, api_create(self._body()))
            token_suffix = "/token"
            if method == "POST" and path.startswith("/api/users/") and path.endswith(token_suffix):
                return self._json(200, api_token(unquote(path[len("/api/users/"):-len(token_suffix)]), self._body()))
            user = self._user_from_path(path)
            if user is not None and method == "PUT":
                return self._json(200, api_update(user, self._body()))
            if user is not None and method == "DELETE":
                return self._json(200, api_delete(user))
            raise ApiError(404, "Nicht gefunden")
        except ApiError as err:
            self._json(err.status, {"error": err.message})
        except Exception as err:  # unerwartet: Details nur ins Log
            print(f"Fehler: {err!r}", file=sys.stderr, flush=True)
            self._json(500, {"error": "Interner Fehler"})

    def do_GET(self):
        self._dispatch("GET")

    def do_POST(self):
        self._dispatch("POST")

    def do_PUT(self):
        self._dispatch("PUT")

    def do_DELETE(self):
        self._dispatch("DELETE")


def main():
    if AUTH_ENABLED and len(ADMIN_PASSWORD) < 12:
        sys.exit("ADMIN_AUTH=on, aber ADMIN_PASSWORD fehlt oder ist kürzer als 12 Zeichen.")
    if not AUTH_ENABLED:
        print("ACHTUNG: Anmeldung ist AUS (ADMIN_AUTH=off). Nur für Tests, Port nicht nach außen öffnen.", flush=True)
    if not API_SECRET:
        print("Hinweis: CUBEJS_API_SECRET fehlt, Token können nicht erzeugt werden.", flush=True)
    if not USERS_FILE.exists():
        sys.exit(f"{USERS_FILE} nicht gefunden (Bind-Mount prüfen).")
    print(f"Benutzerverwaltung auf Port {PORT}, Datei {USERS_FILE}", flush=True)
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
