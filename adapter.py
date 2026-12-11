# Careplus EMR (phone edition) - runs the same server code as the clinic-computer app, inside the browser.
# The database lives only in this page's memory. The page encrypts snapshots and stores them on Google Drive;
# nothing is written to the phone in readable form.
import base64, io, json, os, sqlite3, sys, types

DATA = "/cpdata"
DB = DATA + "/careplus.db"
os.makedirs(DATA, exist_ok=True)
os.environ["CAREPLUS_DB"] = DB
if "ssl" not in sys.modules:
    try:
        import ssl  # noqa: F401
    except ImportError:  # only used for optional HTTPS in main(); not needed here
        sys.modules["ssl"] = types.ModuleType("ssl")

import hashlib as _hl
import hmac as _hm
if not hasattr(_hl, "pbkdf2_hmac"):            # browser Python has no OpenSSL; same algorithm in pure Python
    def _pbkdf2_hmac(name, password, salt, rounds, dklen=None):
        mac = _hm.new(password, digestmod=name)
        out, block = b"", 1
        size = dklen or mac.digest_size
        while len(out) < size:
            m = mac.copy(); m.update(salt + block.to_bytes(4, "big"))
            u = m.digest(); acc = int.from_bytes(u, "big")
            for _ in range(rounds - 1):
                m = mac.copy(); m.update(u); u = m.digest(); acc ^= int.from_bytes(u, "big")
            out += acc.to_bytes(mac.digest_size, "big"); block += 1
        return out[:size]
    _hl.pbkdf2_hmac = _pbkdf2_hmac

srv = types.ModuleType("careplus_server")
srv.__file__ = DATA + "/server.py"
JAR = {}
STATE = {"audit": None}


def start(db_bytes_b64, server_source):
    """Load the decrypted database (or start empty) and the server code."""
    for f in os.listdir(DATA):
        if f.startswith("careplus.db"):
            os.remove(os.path.join(DATA, f))
    if db_bytes_b64:
        raw = bytearray(base64.b64decode(db_bytes_b64))
        if len(raw) > 20 and raw[18] == 2:      # a WAL-mode file cannot be opened from memory: mark it rollback-journal
            raw[18] = raw[19] = 1
        raw = bytes(raw)
        mem = sqlite3.connect(":memory:")
        mem.deserialize(raw)
        ok = mem.execute("PRAGMA integrity_check").fetchone()[0]
        if ok != "ok":
            raise RuntimeError("The stored database failed its integrity check: " + ok)
        disk = sqlite3.connect(DB)
        mem.backup(disk)
        disk.close(); mem.close()
    exec(compile(server_source, "server.py", "exec"), srv.__dict__)
    srv.PBKDF2_ROUNDS = 100_000              # pure-Python hashing in the browser; the key on Drive is what protects the data
    # Backups are handled by the page (encrypted to Google Drive), not by the server's folder backup.
    srv.backup_warning = lambda s: None
    srv.init_db()
    STATE["audit"] = _audit_mark()
    return json.dumps({"ok": True})


def _audit_mark():
    con = sqlite3.connect(DB)
    try:
        return con.execute("SELECT COALESCE(MAX(id),0) FROM audit").fetchone()[0]
    finally:
        con.close()


def handle(method, url, headers_json, body):
    headers = json.loads(headers_json) if headers_json else {}
    if JAR:
        headers["Cookie"] = "; ".join(f"{k}={v}" for k, v in JAR.items())
    b = (body or "").encode("utf-8")
    headers["Content-Length"] = str(len(b))
    headers["Host"] = "careplus.local"
    raw = (f"{method} {url} HTTP/1.1\r\n" + "".join(f"{k}: {v}\r\n" for k, v in headers.items()) + "\r\n").encode() + b
    h = srv.Handler.__new__(srv.Handler)
    h.rfile, h.wfile = io.BytesIO(raw), io.BytesIO()
    h.client_address, h.server, h.request, h.close_connection = ("192.168.1.10", 50000), None, None, True
    h.handle_one_request()
    head, _, out = h.wfile.getvalue().partition(b"\r\n\r\n")
    lines = head.decode("latin-1").split("\r\n")
    status = int(lines[0].split()[1])
    hdrs = []
    for line in lines[1:]:
        k, _, v = line.partition(": ")
        if k.lower() == "set-cookie":
            name, _, rest = v.partition("=")
            if "Max-Age=0" in v:
                JAR.pop(name, None)
            else:
                JAR[name] = rest.split(";")[0]
            continue
        hdrs.append([k, v])
    mark = _audit_mark()
    changed = method != "GET" or mark != STATE["audit"]
    STATE["audit"] = mark
    return json.dumps({"status": status, "headers": hdrs, "body": base64.b64encode(out).decode(), "changed": changed})


def snapshot():
    """A consistent copy of the whole database as bytes (base64)."""
    src = sqlite3.connect(DB)
    mem = sqlite3.connect(":memory:")
    src.backup(mem)
    src.close()
    mem.execute("PRAGMA journal_mode=DELETE")
    data = mem.serialize()
    mem.close()
    return base64.b64encode(data).decode()


def settings_json():
    con = sqlite3.connect(DB)
    try:
        rows = con.execute("SELECT key, value FROM settings").fetchall()
    finally:
        con.close()
    out = {}
    for k, v in rows:
        try:
            out[k] = json.loads(v)
        except Exception:
            out[k] = v
    return json.dumps(out)


def reset_login(new_password, via):
    """Set a new chart login password after the page has checked the encryption passphrase or recovery key."""
    if len(new_password or "") < 10:
        return json.dumps({"ok": False, "error": "10자 이상으로 정해 주세요."})
    con = sqlite3.connect(DB)
    try:
        u = con.execute("SELECT id FROM users ORDER BY id LIMIT 1").fetchone()
        if not u:
            return json.dumps({"ok": False, "error": "아직 앱 계정이 없습니다. 처음 화면에서 계정을 만드세요."})
        salt, h = srv.hash_pw(new_password)
        con.execute("UPDATE users SET pw_salt=?, pw_hash=? WHERE id=?", (salt, h, u[0]))
        con.execute("INSERT INTO audit(ts,actor,ip,action,entity,entity_id,details) VALUES(?,?,?,?,?,?,?)",
                    (srv.now(), "practitioner (verified with " + ("recovery key" if via == "recovery" else "encryption passphrase") + ")",
                     "this device", "password_reset", "user", u[0], None))
        con.commit()
    finally:
        con.close()
    srv.FAILED.clear()
    with srv.SESSIONS_LOCK:
        srv.SESSIONS.clear()
    JAR.clear()
    return json.dumps({"ok": True})


def audit_note(action, note):
    con = sqlite3.connect(DB)
    try:
        con.execute("INSERT INTO audit(ts,actor,ip,action,details) VALUES(?,?,?,?,?)",
                    (srv.now(), "practitioner", "this device", action, json.dumps({"note": note}, ensure_ascii=False)))
        con.commit()
    finally:
        con.close()
