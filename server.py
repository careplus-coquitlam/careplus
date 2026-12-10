#!/usr/bin/env python3
"""
Careplus EMR - local clinic server (single practitioner).

Runs on the clinic computer (desktop or laptop); the iPad connects over the clinic Wi-Fi with a web browser.
Python 3.9+ standard library only - no packages to install.

    python3 server.py

Data is stored in ./data/careplus.db (SQLite). Daily backups go to ./backups/.
"""
import datetime as dt
import hashlib
import hmac
import http.cookies
import http.server
import ipaddress
import json
import mimetypes
import os
import re
import secrets
import socket
import sqlite3
import ssl
import threading
import time
import urllib.parse

try:  # AES-256-GCM for backups that leave this computer (e.g. Google Drive). Installed by the start script.
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    HAVE_CRYPTO = True
except ImportError:  # pragma: no cover
    AESGCM = None
    HAVE_CRYPTO = False

APP_VERSION = "0.5.0"
BASE = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(BASE, "data")
BACKUP_DIR = os.path.join(BASE, "backups")
STATIC_DIR = os.path.join(BASE, "static")
CERT_DIR = os.path.join(BASE, "certs")
DB_PATH = os.environ.get("CAREPLUS_DB", os.path.join(DATA_DIR, "careplus.db"))
PORT = int(os.environ.get("CAREPLUS_PORT", "8080"))
HOST = os.environ.get("CAREPLUS_HOST", "0.0.0.0")
MAX_BODY = 30 * 1024 * 1024          # document uploads (photos / PDFs) arrive as base64
DOC_MAX = 20 * 1024 * 1024           # largest stored document
TAILNET = ipaddress.ip_network("100.64.0.0/10")   # Tailscale VPN addresses (remote access, optional)
LINK_SECRET = secrets.token_bytes(32)              # signs short-lived document links; resets on restart
PBKDF2_ROUNDS = 310_000

# ---------------------------------------------------------------- schema
# Append-only tables are protected by triggers so that history cannot be
# rewritten even by a bug in the application code (Record-Keeping 1.3.4).
SCHEMA = """
PRAGMA journal_mode=WAL;

CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, credentials TEXT, licence_no TEXT,
  pw_salt TEXT NOT NULL, pw_hash TEXT NOT NULL, created_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE IF NOT EXISTS patients(
  id INTEGER PRIMARY KEY, data TEXT NOT NULL,
  first_name TEXT, last_name TEXT, dob TEXT, phone TEXT,
  archived INTEGER NOT NULL DEFAULT 0, health_updated_at TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS patient_versions(
  id INTEGER PRIMARY KEY, patient_id INTEGER NOT NULL REFERENCES patients(id),
  data TEXT NOT NULL, replaced_at TEXT NOT NULL, replaced_by TEXT, changed_fields TEXT);

CREATE TABLE IF NOT EXISTS notes(
  id INTEGER PRIMARY KEY, patient_id INTEGER NOT NULL REFERENCES patients(id),
  note_type TEXT NOT NULL, visit_date TEXT NOT NULL, data TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'draft', version INTEGER NOT NULL DEFAULT 1,
  amend_reason TEXT, signed_at TEXT, signed_by TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS note_versions(
  id INTEGER PRIMARY KEY, note_id INTEGER NOT NULL REFERENCES notes(id),
  version INTEGER NOT NULL, visit_date TEXT, data TEXT NOT NULL,
  signed_at TEXT NOT NULL, signed_by TEXT NOT NULL, amend_reason TEXT);

CREATE TABLE IF NOT EXISTS consents(
  id INTEGER PRIMARY KEY, patient_id INTEGER NOT NULL REFERENCES patients(id),
  title TEXT NOT NULL, body TEXT NOT NULL, discussion TEXT NOT NULL,
  status TEXT NOT NULL, practitioner TEXT,
  signer_name TEXT, signer_role TEXT, acknowledgements TEXT, signature TEXT,
  signed_at TEXT, outcome_note TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS consent_events(
  id INTEGER PRIMARY KEY, consent_id INTEGER NOT NULL REFERENCES consents(id),
  event_type TEXT NOT NULL, event_date TEXT, details TEXT,
  recorded_at TEXT NOT NULL, recorded_by TEXT);

CREATE TABLE IF NOT EXISTS comms(
  id INTEGER PRIMARY KEY, patient_id INTEGER NOT NULL REFERENCES patients(id),
  kind TEXT NOT NULL, comm_date TEXT, party TEXT, method TEXT, summary TEXT, purpose TEXT,
  recorded_at TEXT NOT NULL, recorded_by TEXT);

-- Record-Keeping 1.5.1: daily appointment log, kept separately from the health record
CREATE TABLE IF NOT EXISTS appointments(
  id INTEGER PRIMARY KEY, appt_date TEXT NOT NULL, appt_time TEXT,
  patient_id INTEGER REFERENCES patients(id), patient_name TEXT NOT NULL,
  treatment TEXT, status TEXT NOT NULL DEFAULT 'scheduled', status_note TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);

-- Record-Keeping 1.5.2: billing records and receipts, kept separately
CREATE TABLE IF NOT EXISTS receipts(
  id INTEGER PRIMARY KEY, receipt_no TEXT NOT NULL UNIQUE,
  patient_id INTEGER REFERENCES patients(id), patient_name TEXT NOT NULL,
  service_date TEXT NOT NULL, location TEXT NOT NULL, items TEXT NOT NULL,
  subtotal_cents INTEGER NOT NULL, tax_cents INTEGER NOT NULL DEFAULT 0, total_cents INTEGER NOT NULL,
  paid_cents INTEGER NOT NULL DEFAULT 0, payment_method TEXT, payer TEXT,
  practitioner_name TEXT NOT NULL, licence_no TEXT NOT NULL, notes TEXT,
  status TEXT NOT NULL DEFAULT 'issued', void_reason TEXT,
  issued_at TEXT NOT NULL);

-- Patient self-assessment entered on the iPad in patient mode (source = patient). Immutable once submitted.
CREATE TABLE IF NOT EXISTS self_assessments(
  id INTEGER PRIMARY KEY, note_id INTEGER NOT NULL REFERENCES notes(id),
  patient_id INTEGER NOT NULL REFERENCES patients(id), phase TEXT NOT NULL,
  lang TEXT, data TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'patient',
  submitted_at TEXT NOT NULL, UNIQUE(note_id, phase));

CREATE TABLE IF NOT EXISTS self_assessment_addenda(
  id INTEGER PRIMARY KEY, assessment_id INTEGER NOT NULL REFERENCES self_assessments(id),
  text TEXT NOT NULL, recorded_at TEXT NOT NULL, recorded_by TEXT);

-- iPad patient station: a device registered once, with access ONLY to the task currently sent to it
CREATE TABLE IF NOT EXISTS stations(
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL, last_seen TEXT, revoked_at TEXT);

CREATE TABLE IF NOT EXISTS station_tasks(
  id INTEGER PRIMARY KEY, kind TEXT NOT NULL, patient_id INTEGER REFERENCES patients(id), ref_id INTEGER,
  status TEXT NOT NULL DEFAULT 'queued', created_at TEXT NOT NULL, created_by TEXT,
  started_at TEXT, completed_at TEXT, station_id INTEGER, result_id INTEGER,
  verified INTEGER NOT NULL DEFAULT 0, verify_fails INTEGER NOT NULL DEFAULT 0);

-- Patient-entered intake forms (snapshot kept as submitted; practitioner marks reviewed)
CREATE TABLE IF NOT EXISTS intake_submissions(
  id INTEGER PRIMARY KEY, patient_id INTEGER NOT NULL REFERENCES patients(id), task_id INTEGER,
  kind TEXT NOT NULL, lang TEXT, data TEXT NOT NULL, privacy_ack INTEGER NOT NULL,
  possible_duplicate INTEGER NOT NULL DEFAULT 0, submitted_at TEXT NOT NULL,
  reviewed_at TEXT, reviewed_by TEXT);

-- Scanned / uploaded documents (insurance consents, ICBC forms, reports). Stored as PDF inside the database,
-- so encrypted backups include them. Never deleted; a wrong upload is marked 'entered in error'.
CREATE TABLE IF NOT EXISTS documents(
  id INTEGER PRIMARY KEY, patient_id INTEGER NOT NULL REFERENCES patients(id),
  doc_type TEXT NOT NULL, title TEXT NOT NULL, doc_date TEXT, note TEXT,
  pages INTEGER, size INTEGER NOT NULL, sha256 TEXT NOT NULL, source TEXT NOT NULL, pdf BLOB NOT NULL,
  uploaded_at TEXT NOT NULL, uploaded_by TEXT, voided_at TEXT, voided_by TEXT, void_reason TEXT);

CREATE TABLE IF NOT EXISTS audit(
  id INTEGER PRIMARY KEY, ts TEXT NOT NULL, actor TEXT, ip TEXT, action TEXT NOT NULL,
  entity TEXT, entity_id INTEGER, patient_id INTEGER, details TEXT);

CREATE INDEX IF NOT EXISTS ix_notes_patient ON notes(patient_id);
CREATE INDEX IF NOT EXISTS ix_consents_patient ON consents(patient_id);
CREATE INDEX IF NOT EXISTS ix_audit_patient ON audit(patient_id);
CREATE INDEX IF NOT EXISTS ix_appt_date ON appointments(appt_date);
CREATE INDEX IF NOT EXISTS ix_sa_patient ON self_assessments(patient_id);
CREATE INDEX IF NOT EXISTS ix_docs_patient ON documents(patient_id);
CREATE INDEX IF NOT EXISTS ix_receipts_patient ON receipts(patient_id);

-- append-only tables
CREATE TRIGGER IF NOT EXISTS t_audit_nu BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT,'audit log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS t_audit_nd BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT,'audit log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS t_nv_nu BEFORE UPDATE ON note_versions BEGIN SELECT RAISE(ABORT,'signed note versions cannot be changed'); END;
CREATE TRIGGER IF NOT EXISTS t_nv_nd BEFORE DELETE ON note_versions BEGIN SELECT RAISE(ABORT,'signed note versions cannot be deleted'); END;
CREATE TRIGGER IF NOT EXISTS t_pv_nu BEFORE UPDATE ON patient_versions BEGIN SELECT RAISE(ABORT,'profile history cannot be changed'); END;
CREATE TRIGGER IF NOT EXISTS t_pv_nd BEFORE DELETE ON patient_versions BEGIN SELECT RAISE(ABORT,'profile history cannot be deleted'); END;
CREATE TRIGGER IF NOT EXISTS t_ce_nu BEFORE UPDATE ON consent_events BEGIN SELECT RAISE(ABORT,'consent events cannot be changed'); END;
CREATE TRIGGER IF NOT EXISTS t_ce_nd BEFORE DELETE ON consent_events BEGIN SELECT RAISE(ABORT,'consent events cannot be deleted'); END;
CREATE TRIGGER IF NOT EXISTS t_cm_nu BEFORE UPDATE ON comms BEGIN SELECT RAISE(ABORT,'communication records cannot be changed'); END;
CREATE TRIGGER IF NOT EXISTS t_cm_nd BEFORE DELETE ON comms BEGIN SELECT RAISE(ABORT,'communication records cannot be deleted'); END;
CREATE TRIGGER IF NOT EXISTS t_sa_nu BEFORE UPDATE ON self_assessments BEGIN SELECT RAISE(ABORT,'patient self-assessments cannot be changed; add a note instead'); END;
CREATE TRIGGER IF NOT EXISTS t_sa_nd BEFORE DELETE ON self_assessments BEGIN SELECT RAISE(ABORT,'patient self-assessments cannot be deleted'); END;
CREATE TRIGGER IF NOT EXISTS t_saa_nu BEFORE UPDATE ON self_assessment_addenda BEGIN SELECT RAISE(ABORT,'notes on self-assessments cannot be changed'); END;
CREATE TRIGGER IF NOT EXISTS t_saa_nd BEFORE DELETE ON self_assessment_addenda BEGIN SELECT RAISE(ABORT,'notes on self-assessments cannot be deleted'); END;
CREATE TRIGGER IF NOT EXISTS t_in_nd BEFORE DELETE ON intake_submissions BEGIN SELECT RAISE(ABORT,'intake submissions cannot be deleted'); END;
CREATE TRIGGER IF NOT EXISTS t_in_nu BEFORE UPDATE ON intake_submissions WHEN NEW.data IS NOT OLD.data OR
  NEW.submitted_at IS NOT OLD.submitted_at OR NEW.patient_id IS NOT OLD.patient_id OR NEW.privacy_ack IS NOT OLD.privacy_ack
  BEGIN SELECT RAISE(ABORT,'a submitted intake form cannot be changed'); END;
CREATE TRIGGER IF NOT EXISTS t_st_nd BEFORE DELETE ON station_tasks BEGIN SELECT RAISE(ABORT,'iPad tasks are kept; cancel instead'); END;
CREATE TRIGGER IF NOT EXISTS t_doc_nd BEFORE DELETE ON documents BEGIN SELECT RAISE(ABORT,'documents cannot be deleted; mark them entered in error'); END;
CREATE TRIGGER IF NOT EXISTS t_doc_nu BEFORE UPDATE ON documents WHEN NEW.pdf IS NOT OLD.pdf OR NEW.sha256 IS NOT OLD.sha256
  OR NEW.patient_id IS NOT OLD.patient_id OR NEW.uploaded_at IS NOT OLD.uploaded_at
  BEGIN SELECT RAISE(ABORT,'a stored document cannot be changed'); END;
CREATE TRIGGER IF NOT EXISTS t_pt_nd BEFORE DELETE ON patients BEGIN SELECT RAISE(ABORT,'patients cannot be deleted (16-year retention); archive instead'); END;
CREATE TRIGGER IF NOT EXISTS t_cs_nd BEFORE DELETE ON consents BEGIN SELECT RAISE(ABORT,'consent records cannot be deleted'); END;
CREATE TRIGGER IF NOT EXISTS t_rc_nd BEFORE DELETE ON receipts BEGIN SELECT RAISE(ABORT,'receipts cannot be deleted; void instead'); END;
CREATE TRIGGER IF NOT EXISTS t_ap_nd BEFORE DELETE ON appointments BEGIN SELECT RAISE(ABORT,'appointment log entries cannot be deleted; cancel instead'); END;
CREATE TRIGGER IF NOT EXISTS t_notes_nd BEFORE DELETE ON notes WHEN OLD.status <> 'draft' OR OLD.version <> 1
  BEGIN SELECT RAISE(ABORT,'only never-signed drafts can be discarded'); END;
CREATE TRIGGER IF NOT EXISTS t_cs_lock BEFORE UPDATE ON consents WHEN OLD.status <> 'pending' AND (
  NEW.body IS NOT OLD.body OR NEW.discussion IS NOT OLD.discussion OR NEW.signature IS NOT OLD.signature OR
  NEW.signer_name IS NOT OLD.signer_name OR NEW.signer_role IS NOT OLD.signer_role OR
  NEW.signed_at IS NOT OLD.signed_at OR NEW.acknowledgements IS NOT OLD.acknowledgements)
  BEGIN SELECT RAISE(ABORT,'a completed consent record cannot be changed'); END;
CREATE TRIGGER IF NOT EXISTS t_rc_lock BEFORE UPDATE ON receipts WHEN
  NEW.items IS NOT OLD.items OR NEW.total_cents IS NOT OLD.total_cents OR NEW.receipt_no IS NOT OLD.receipt_no OR
  NEW.patient_name IS NOT OLD.patient_name OR NEW.service_date IS NOT OLD.service_date OR NEW.issued_at IS NOT OLD.issued_at
  BEGIN SELECT RAISE(ABORT,'an issued receipt cannot be changed; void it and issue a new one'); END;
"""

DEFAULT_CONSENT_TA = """I, the undersigned, consent to assessment and treatment by {practitioner} at {clinic_name}.

1. Nature of assessment and treatment
Assessment may include questions about my health, observation (including the tongue), pulse taking, palpation, and range-of-motion or other physical tests. Treatment may include one or more of: acupuncture (insertion of sterile, single-use, disposable needles), electro-acupuncture, cupping, moxibustion (heat therapy), gua sha, Tui Na (therapeutic massage), and dietary or lifestyle advice. Chinese herbal medicine will be discussed and consented to separately before it is prescribed.

2. Expected benefits
The purpose of treatment is to relieve my presenting complaint(s) and support my health. Results vary between individuals, and no specific outcome is guaranteed.

3. Risks and side effects
Common and usually minor: soreness, bruising or minor bleeding at needle sites, temporary tiredness or light-headedness, and a temporary increase in symptoms. Cupping and gua sha commonly leave skin marks or discolouration that can last several days.
Uncommon: fainting, nausea, skin irritation, or a burn or blister from moxibustion or other heat.
Rare but serious: infection, a broken needle, nerve injury, and pneumothorax (collapsed lung) when needles are placed over the chest, upper back or shoulders.
I will tell my practitioner if I am or may be pregnant; have a pacemaker or other implanted electrical device; have a bleeding disorder or take blood thinners; have diabetes, epilepsy or a weakened immune system; or have a metal, latex or skin allergy.

4. Alternatives
Alternatives include other forms of health care (for example, my family physician, physiotherapy, chiropractic, massage therapy, or medication), self-care, or no treatment.

5. If I choose not to be treated
My condition may stay the same, improve on its own, or get worse.

6. Clothing, draping and touch
If treatment needs access to areas covered by clothing, the practitioner will explain why and how much clothing needs to be adjusted, and will provide draping and privacy. I may keep some or all of my clothing on and may ask for an alternative. Touch will be for therapeutic purposes only and only with my consent.

7. My rights
I have had the opportunity to ask questions, and they have been answered to my satisfaction. I may withdraw or change my consent at any time, including during a treatment, and my decision will be respected. My consent will be reviewed if my treatment plan changes.

8. Privacy
My personal health information is collected to provide my care, to meet legal and regulatory obligations, and for billing. It will be kept confidential and disclosed only with my consent or as permitted or required by law."""

DEFAULT_CONSENT_HERB = """I, the undersigned, consent to the use of Chinese herbal medicine prescribed by {practitioner} at {clinic_name}.

1. Nature of treatment
Chinese herbal medicine may be given as raw herbs, granules, powders, pills, tinctures or topical preparations. The practitioner will explain the formula, how to take it, and for how long.

2. Expected benefits
The purpose is to relieve my presenting complaint(s) and support my health. Results vary, and no specific outcome is guaranteed.

3. Risks and side effects
Possible side effects include digestive upset, nausea, loose stools, headache, and skin rash. Allergic reactions are possible. Some herbs can interact with prescription or over-the-counter medications and supplements, and some are not suitable in pregnancy or while breastfeeding.
I will tell my practitioner about all medications and supplements I take, any allergies, and if I am or may be pregnant or am breastfeeding. I will stop taking the herbs and contact my practitioner (or seek urgent care if severe) if I have an unexpected reaction.

4. Alternatives
Alternatives include other forms of health care, self-care, or no treatment.

5. If I choose not to take herbal medicine
My condition may stay the same, improve on its own, or get worse.

6. My rights
I have had the opportunity to ask questions, and they have been answered to my satisfaction. I may withdraw or change my consent at any time."""

DEFAULT_SETTINGS = {
    "clinic_name": "Coquitlam Careplus Acupuncture Clinic",
    "clinic_address": "",
    "clinic_phone": "",
    "idle_minutes": 15,
    "tax_rate_percent": 0,
    "receipt_prefix": "CP",
    "backup_external_dir": "",
    "backup_time": "19:00",
    "backup_enabled": True,
    "backup_daily_days": 30,
    "backup_keep_monthly": True,
    "consent_templates": [
        {"key": "tcm_acupuncture", "title": "Consent to Assessment and Treatment - TCM & Acupuncture",
         "text": DEFAULT_CONSENT_TA},
        {"key": "herbal", "title": "Consent to Chinese Herbal Medicine", "text": DEFAULT_CONSENT_HERB},
    ],
    "services": [
        {"name": "Initial assessment and acupuncture treatment", "price": 0},
        {"name": "Follow-up acupuncture treatment", "price": 0},
    ],
}
SETTING_KEYS = set(DEFAULT_SETTINGS)

PATIENT_FIELDS = [
    "first_name", "last_name", "preferred_name", "sex", "gender", "pronouns", "dob",
    "phone", "email", "address", "emergency_name", "emergency_relationship", "emergency_phone",
    "referring_practitioner", "referring_details", "family_physician",
    "medical_history", "surgeries", "allergies", "medications", "risk_factors",
    "current_conditions", "pregnancy_status", "insurance_notes", "admin_notes",
]
HEALTH_FIELDS = {"medical_history", "surgeries", "allergies", "medications",
                 "risk_factors", "current_conditions", "pregnancy_status"}


# ---------------------------------------------------------------- helpers
def now():
    return dt.datetime.now().astimezone().isoformat(timespec="seconds")


def connect():
    con = sqlite3.connect(DB_PATH, timeout=15)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA foreign_keys=ON")
    return con


def init_db():
    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    os.makedirs(BACKUP_DIR, exist_ok=True)
    con = connect()
    con.executescript(SCHEMA)
    for k, v in DEFAULT_SETTINGS.items():
        con.execute("INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)", (k, json.dumps(v)))
    con.commit()
    con.close()
    try:
        os.chmod(DB_PATH, 0o600)
    except OSError:
        pass


def get_settings(con):
    return {r["key"]: json.loads(r["value"]) for r in con.execute("SELECT key,value FROM settings")}


def hash_pw(password, salt_field=None):
    """PBKDF2-SHA256. New hashes record their round count ("r<rounds>$<salt>") so a database opened by the
    phone edition (fewer rounds, pure-Python hashing) still verifies on the clinic-computer app and back."""
    rounds = PBKDF2_ROUNDS
    if salt_field and "$" in salt_field:
        r, _, salt_hex = salt_field.partition("$")
        rounds = int(r[1:])
    elif salt_field:
        salt_hex, rounds = salt_field, 310_000          # hashes made before the round count was recorded
    else:
        salt_hex = secrets.token_bytes(16).hex()
    h = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), bytes.fromhex(salt_hex), rounds)
    return f"r{rounds}${salt_hex}", h.hex()


def check_pw(user_row, password):
    _, h = hash_pw(password or "", user_row["pw_salt"])
    return hmac.compare_digest(h, user_row["pw_hash"])


def make_backup(tag="manual"):
    """Consistent copy of the live database into ./backups (this computer only; protected by disk encryption)."""
    os.makedirs(BACKUP_DIR, exist_ok=True)
    stamp = dt.datetime.now().strftime("%Y%m%d-%H%M%S")
    dest = os.path.join(BACKUP_DIR, f"careplus-{stamp}-{tag}.db")
    src = connect()
    dst = sqlite3.connect(dest)
    with dst:
        src.backup(dst)
    dst.close()
    src.close()
    try:
        os.chmod(dest, 0o600)
    except OSError:
        pass
    return dest


# ---------------------------------------------------------------- encrypted off-site backups
# File format (.cpbk): b"CPBK1" | salt(16) | nonce(12) | AES-256-GCM(ciphertext + 16-byte tag)
# Key = scrypt(passphrase, salt). The passphrase is never stored; the derived key is kept in data/backup-key.json
# so nightly backups can run unattended. Restoring on another computer needs only the passphrase.
BK_MAGIC = b"CPBK1"
KEY_FILE = os.path.join(os.path.dirname(DB_PATH), "backup-key.json")
BACKUP_LOCK = threading.Lock()
BK_NAME = re.compile(r"^careplus-(\d{8})-(\d{6})-[a-z]+\.(db|cpbk)$")


def derive_key(passphrase, salt):
    return hashlib.scrypt(passphrase.encode("utf-8"), salt=salt, n=2 ** 15, r=8, p=1, maxmem=128 * 1024 * 1024, dklen=32)


def load_key():
    try:
        with open(KEY_FILE) as f:
            k = json.load(f)
        return bytes.fromhex(k["salt"]), bytes.fromhex(k["key"]), k.get("created")
    except (OSError, ValueError, KeyError):
        return None


def save_key(passphrase):
    salt = secrets.token_bytes(16)
    key = derive_key(passphrase, salt)
    tmp = KEY_FILE + ".tmp"
    with open(tmp, "w") as f:
        json.dump({"salt": salt.hex(), "key": key.hex(), "created": now()}, f)
    os.replace(tmp, KEY_FILE)
    try:
        os.chmod(KEY_FILE, 0o600)
    except OSError:
        pass


def encrypt_backup(src_path, dest_path, salt, key):
    with open(src_path, "rb") as f:
        data = f.read()
    nonce = secrets.token_bytes(12)
    header = BK_MAGIC + salt
    blob = header + nonce + AESGCM(key).encrypt(nonce, data, header)
    tmp = dest_path + ".partial"
    with open(tmp, "wb") as f:      # write then rename, so a sync client never uploads half a file
        f.write(blob)
    os.replace(tmp, dest_path)


def decrypt_backup(blob, passphrase=None, key=None):
    if blob[:5] != BK_MAGIC:
        raise ValueError("Not a Careplus encrypted backup")
    header, salt, nonce, ct = blob[:21], blob[5:21], blob[21:33], blob[33:]
    if key is None:
        key = derive_key(passphrase, salt)
    return AESGCM(key).decrypt(nonce, ct, header)   # raises InvalidTag on a wrong passphrase or a damaged file


def check_sqlite_bytes(data):
    """True if the bytes are a healthy Careplus database."""
    import tempfile
    fd, tmp = tempfile.mkstemp(suffix=".db")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        c = sqlite3.connect(tmp)
        ok = c.execute("PRAGMA quick_check").fetchone()[0] == "ok"
        ok = ok and c.execute("SELECT COUNT(*) FROM sqlite_master WHERE name='patients'").fetchone()[0] == 1
        c.close()
        return ok
    finally:
        try:
            os.remove(tmp)
        except OSError:
            pass


def prune(folder, days=30, monthly=True):
    """Keep every backup from the last `days` days; older ones keep the first backup of each month if `monthly`."""
    try:
        names = [n for n in os.listdir(folder) if BK_NAME.match(n)]
    except OSError:
        return []
    cutoff = (dt.date.today() - dt.timedelta(days=days)).strftime("%Y%m%d")
    keep_month, removed = set(), []
    for n in sorted(names):
        day = BK_NAME.match(n).group(1)
        if day >= cutoff:
            continue
        month = day[:6]
        if monthly and month not in keep_month:
            keep_month.add(month)
            continue
        try:
            os.remove(os.path.join(folder, n))
            removed.append(n)
        except OSError:
            pass
    return removed


def get_status(con):
    r = con.execute("SELECT value FROM settings WHERE key='backup_status'").fetchone()
    return jload(r["value"], {}) if r else {}


def set_status(con, **kw):
    st = get_settings(con).get("backup_status") or {}
    st.update(kw)
    con.execute("INSERT OR REPLACE INTO settings(key,value) VALUES('backup_status',?)", (json.dumps(st),))
    con.commit()
    return st


def run_backup(reason="daily"):
    """Local copy, then (if configured) an encrypted, verified copy in the off-site folder. Returns the status."""
    with BACKUP_LOCK:
        con = connect()
        try:
            s = get_settings(con)
            t = now()
            days = int(s.get("backup_daily_days") or 30)
            monthly = bool(s.get("backup_keep_monthly", True))
            try:
                local = make_backup(reason)
                prune(BACKUP_DIR, days, monthly)
                set_status(con, last_local=t, last_local_file=os.path.basename(local), last_attempt=t)
            except Exception as e:
                return set_status(con, last_error=f"Local backup failed: {e}", last_error_at=t, last_attempt=t)
            ext = (s.get("backup_external_dir") or "").strip()
            if not ext:
                return set_status(con, last_error=None)
            try:
                if not HAVE_CRYPTO:
                    raise RuntimeError("the encryption module is not installed (run the start script once with internet)")
                k = load_key()
                if not k:
                    raise RuntimeError("no backup passphrase has been set")
                if not os.path.isdir(ext):
                    raise RuntimeError(f"folder not found: {ext} (is Google Drive running and signed in?)")
                salt, key, _ = k
                name = os.path.basename(local)[:-3] + ".cpbk"
                dest = os.path.join(ext, name)
                encrypt_backup(local, dest, salt, key)
                with open(dest, "rb") as f:   # verify: decrypt what was written and check the database
                    if not check_sqlite_bytes(decrypt_backup(f.read(), key=key)):
                        raise RuntimeError("verification failed after writing")
                prune(ext, days, monthly)
                return set_status(con, last_external=t, last_external_file=name, last_verified=t, last_error=None)
            except Exception as e:
                return set_status(con, last_error=f"Off-site backup failed: {e}", last_error_at=t)
        finally:
            con.close()


def backup_due(s, st, at=None):
    at = at or dt.datetime.now().astimezone()
    hh, mm = (s.get("backup_time") or "19:00").split(":")
    today_slot = at.replace(hour=int(hh), minute=int(mm), second=0, microsecond=0)
    last = st.get("last_local")
    if not last:
        return True
    last = dt.datetime.fromisoformat(last)
    if at - last > dt.timedelta(hours=26):          # missed (computer was off) - catch up now
        return True
    return at >= today_slot and last < today_slot


def backup_loop():
    while True:
        try:
            con = connect()
            s = get_settings(con)
            st = s.get("backup_status") or {}
            con.close()
            if s.get("backup_enabled", True) and backup_due(s, st):
                run_backup("daily")
        except Exception as e:  # never crash the server because of a backup
            print("Backup failed:", e)
        time.sleep(300)


class ApiError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


def need(cond, msg, status=400):
    if not cond:
        raise ApiError(status, msg)


HANGUL_RX = re.compile("[\u3131-\u318e\uac00-\ud7a3]")
ENGLISH_ONLY = "Please write your answers in English \u00b7 \ub2f5\uc740 \uc601\uc5b4\ub85c \uc801\uc5b4 \uc8fc\uc138\uc694"


def need_english(*values):
    """Patient answers are kept in English (CCHPBC 1.4); questions are shown in English and Korean."""
    need(not any(HANGUL_RX.search(str(v or "")) for v in values), ENGLISH_ONLY)


def row(r):
    return dict(r) if r is not None else None


def jload(s, default=None):
    try:
        return json.loads(s) if s else default
    except ValueError:
        return default


def to_cents(v):
    try:
        return int(round(float(v) * 100))
    except (TypeError, ValueError):
        raise ApiError(400, "Invalid amount")


# ---------------------------------------------------------------- sessions
SESSIONS = {}
SESSIONS_LOCK = threading.Lock()
FAILED = {}  # ip -> [count, first_ts]


def create_session(user_id):
    tok = secrets.token_urlsafe(32)
    with SESSIONS_LOCK:
        SESSIONS[tok] = {"user_id": user_id, "last": time.time()}
    return tok


def check_rate(ip):
    rec = FAILED.get(ip)
    if rec and rec[0] >= 5 and time.time() - rec[1] < 300:
        raise ApiError(429, "Too many failed attempts. Wait 5 minutes and try again.")


def note_fail(ip):
    rec = FAILED.get(ip)
    if not rec or time.time() - rec[1] > 300:
        FAILED[ip] = [1, time.time()]
    else:
        rec[0] += 1


# ---------------------------------------------------------------- routing
ROUTES = []


def route(method, pattern, public=False, station=False):
    """public: no login needed. station: callable ONLY by a registered iPad station (not by a practitioner login)."""
    def deco(fn):
        ROUTES.append((method, re.compile("^" + pattern + "$"), fn, "station" if station else public))
        return fn
    return deco


class Ctx:
    def __init__(self, handler, con, body, query, user, ip):
        self.h, self.con, self.body, self.query, self.user, self.ip = handler, con, body, query, user, ip
        self.set_cookie = None
        self.station = None
        self.station_cookie = None
        self.file = None  # (filename, bytes, content_type)

    @property
    def actor(self):
        if self.user:
            return self.user["name"]
        if self.station:
            return f"Patient via iPad station '{self.station['name']}'"
        return None

    def audit(self, action, entity=None, entity_id=None, patient_id=None, details=None):
        self.con.execute(
            "INSERT INTO audit(ts,actor,ip,action,entity,entity_id,patient_id,details) VALUES(?,?,?,?,?,?,?,?)",
            (now(), self.actor, self.ip, action, entity, entity_id, patient_id,
             json.dumps(details, ensure_ascii=False) if details is not None else None))

    def q(self, key, default=None):
        v = self.query.get(key)
        return v[0] if v else default


def signer_label(user):
    parts = [user["name"]]
    if user["credentials"]:
        parts.append(user["credentials"])
    label = ", ".join(parts)
    if user["licence_no"]:
        label += f" (Licence #{user['licence_no']})"
    return label


# ---------------------------------------------------------------- auth API
@route("GET", "/api/state", public=True)
def api_state(ctx):
    has_user = ctx.con.execute("SELECT COUNT(*) FROM users").fetchone()[0] > 0
    s = get_settings(ctx.con)
    out = {"setup_needed": not has_user, "logged_in": bool(ctx.user), "version": APP_VERSION,
           "clinic_name": s.get("clinic_name"), "idle_minutes": s.get("idle_minutes", 15)}
    if ctx.user:
        out["user"] = {k: ctx.user[k] for k in ("id", "name", "credentials", "licence_no")}
        out["backup_warning"] = backup_warning(s)
    return out


def backup_warning(s):
    st = s.get("backup_status") or {}
    if not s.get("backup_enabled", True):
        return "Automatic backup is turned off."
    if st.get("last_error") and (st.get("last_error_at") or "") >= (st.get("last_external") or st.get("last_local") or ""):
        return st["last_error"]
    if not (s.get("backup_external_dir") or "").strip():
        return "Off-site backup is not set up (Settings → Backups)."
    last = st.get("last_external")
    if not last or dt.datetime.now().astimezone() - dt.datetime.fromisoformat(last) > dt.timedelta(hours=48):
        return "No successful off-site backup in the last 2 days."
    return None


@route("POST", "/api/setup", public=True)
def api_setup(ctx):
    need(ctx.con.execute("SELECT COUNT(*) FROM users").fetchone()[0] == 0, "Setup already completed", 409)
    b = ctx.body
    name = (b.get("name") or "").strip()
    pw = b.get("password") or ""
    need(name, "Name is required")
    need((b.get("licence_no") or "").strip(), "CCHPBC licence number is required (used on signatures and receipts)")
    need(len(pw) >= 10, "Password must be at least 10 characters")
    salt, h = hash_pw(pw)
    cur = ctx.con.execute(
        "INSERT INTO users(name,credentials,licence_no,pw_salt,pw_hash,created_at) VALUES(?,?,?,?,?,?)",
        (name, (b.get("credentials") or "").strip(), b.get("licence_no").strip(), salt, h, now()))
    if b.get("clinic_name"):
        ctx.con.execute("UPDATE settings SET value=? WHERE key='clinic_name'", (json.dumps(b["clinic_name"].strip()),))
    ctx.user = row(ctx.con.execute("SELECT * FROM users WHERE id=?", (cur.lastrowid,)).fetchone())
    ctx.set_cookie = create_session(cur.lastrowid)
    ctx.audit("setup", "user", cur.lastrowid)
    return {"ok": True}


@route("POST", "/api/login", public=True)
def api_login(ctx):
    check_rate(ctx.ip)
    u = ctx.con.execute("SELECT * FROM users ORDER BY id LIMIT 1").fetchone()
    if not u or not check_pw(u, ctx.body.get("password")):
        note_fail(ctx.ip)
        ctx.audit("login_failed")
        raise ApiError(401, "Incorrect password")
    FAILED.pop(ctx.ip, None)
    ctx.user = row(u)
    ctx.set_cookie = create_session(u["id"])
    ctx.audit("login")
    return {"ok": True}


@route("POST", "/api/logout")
def api_logout(ctx):
    tok = ctx.h.session_token()
    with SESSIONS_LOCK:
        SESSIONS.pop(tok, None)
    ctx.audit("logout")
    ctx.set_cookie = ""
    return {"ok": True}


@route("POST", "/api/verify-password")
def api_verify(ctx):
    check_rate(ctx.ip)
    if not check_pw(ctx.user, ctx.body.get("password")):
        note_fail(ctx.ip)
        ctx.audit("password_check_failed")
        raise ApiError(403, "Incorrect password")
    return {"ok": True}


@route("POST", "/api/password")
def api_password(ctx):
    need(check_pw(ctx.user, ctx.body.get("current")), "Current password is incorrect", 403)
    new = ctx.body.get("new") or ""
    need(len(new) >= 10, "New password must be at least 10 characters")
    salt, h = hash_pw(new)
    ctx.con.execute("UPDATE users SET pw_salt=?, pw_hash=? WHERE id=?", (salt, h, ctx.user["id"]))
    ctx.audit("password_changed")
    return {"ok": True}


@route("PUT", "/api/profile")
def api_profile(ctx):
    b = ctx.body
    need((b.get("name") or "").strip() and (b.get("licence_no") or "").strip(), "Name and licence number are required")
    ctx.con.execute("UPDATE users SET name=?, credentials=?, licence_no=? WHERE id=?",
                    (b["name"].strip(), (b.get("credentials") or "").strip(), b["licence_no"].strip(), ctx.user["id"]))
    ctx.audit("practitioner_profile_updated")
    return {"ok": True}


# ---------------------------------------------------------------- settings
@route("GET", "/api/settings")
def api_settings(ctx):
    s = get_settings(ctx.con)
    s["practitioner"] = {k: ctx.user[k] for k in ("name", "credentials", "licence_no")}
    return s


@route("PUT", "/api/settings")
def api_settings_put(ctx):
    for k, v in ctx.body.items():
        if k not in SETTING_KEYS:
            continue
        if k == "idle_minutes":
            v = max(5, min(240, int(v)))
        if k in ("backup_enabled", "backup_keep_monthly"):
            v = bool(v)
        if k == "backup_daily_days":
            need(int(v) in (30, 90, 365), "Daily retention must be 30, 90 or 365 days")
            v = int(v)
        if k == "backup_time":
            need(re.match(r"^([01]\d|2[0-3]):[0-5]\d$", str(v)), "Backup time must be HH:MM")
        if k == "backup_external_dir":
            v = str(v or "").strip()
            if v:
                need(os.path.isdir(v), f"Folder not found on this computer: {v}")
                test = os.path.join(v, ".careplus-write-test")
                try:
                    with open(test, "w") as f:
                        f.write("ok")
                    os.remove(test)
                except OSError:
                    raise ApiError(400, "Careplus cannot write to that folder")
        if k == "consent_templates":
            need(isinstance(v, list) and all(t.get("title") and t.get("text") for t in v),
                 "Each consent template needs a title and text")
            for i, t in enumerate(v):
                t["key"] = t.get("key") or f"tpl{i}_{secrets.token_hex(3)}"
        ctx.con.execute("INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)", (k, json.dumps(v)))
    ctx.audit("settings_updated", details=sorted(k for k in ctx.body if k in SETTING_KEYS))
    return {"ok": True}


# ---------------------------------------------------------------- patients
def load_patient(con, pid):
    p = con.execute("SELECT * FROM patients WHERE id=?", (pid,)).fetchone()
    need(p, "Patient not found", 404)
    d = jload(p["data"], {})
    d.update(id=p["id"], archived=bool(p["archived"]), health_updated_at=p["health_updated_at"],
             created_at=p["created_at"], updated_at=p["updated_at"])
    return d


def clean_patient(b):
    d = {k: (str(b.get(k) or "").strip()) for k in PATIENT_FIELDS}
    need(d["first_name"] and d["last_name"], "First and last name are required")
    need(d["dob"], "Date of birth is required")
    need(re.match(r"^\d{4}-\d{2}-\d{2}$", d["dob"]), "Date of birth must be YYYY-MM-DD")
    return d


@route("GET", "/api/patients")
def api_patients(ctx):
    qtext = (ctx.q("q") or "").strip().lower()
    show_all = ctx.q("all") == "1"
    rows = ctx.con.execute(
        "SELECT p.*, (SELECT MAX(visit_date) FROM notes n WHERE n.patient_id=p.id) AS last_visit,"
        " (SELECT COUNT(*) FROM consents c WHERE c.patient_id=p.id AND c.status='signed') AS signed_consents"
        " FROM patients p ORDER BY p.last_name COLLATE NOCASE, p.first_name COLLATE NOCASE").fetchall()
    out = []
    for r in rows:
        if r["archived"] and not show_all:
            continue
        d = jload(r["data"], {})
        hay = " ".join([d.get("first_name", ""), d.get("last_name", ""), d.get("preferred_name", ""),
                        d.get("phone", ""), d.get("dob", ""), d.get("email", "")]).lower()
        if qtext and qtext not in hay:
            continue
        out.append({"id": r["id"], "first_name": d.get("first_name"), "last_name": d.get("last_name"),
                    "preferred_name": d.get("preferred_name"), "dob": d.get("dob"), "phone": d.get("phone"),
                    "allergies": d.get("allergies"), "archived": bool(r["archived"]),
                    "last_visit": r["last_visit"], "signed_consents": r["signed_consents"]})
    return {"patients": out}


@route("POST", "/api/patients")
def api_patient_create(ctx):
    d = clean_patient(ctx.body)
    t = now()
    cur = ctx.con.execute(
        "INSERT INTO patients(data,first_name,last_name,dob,phone,health_updated_at,created_at,updated_at)"
        " VALUES(?,?,?,?,?,?,?,?)",
        (json.dumps(d, ensure_ascii=False), d["first_name"], d["last_name"], d["dob"], d["phone"], t, t, t))
    ctx.audit("patient_created", "patient", cur.lastrowid, cur.lastrowid)
    return {"id": cur.lastrowid}


@route("GET", r"/api/patients/(\d+)")
def api_patient_get(ctx, pid):
    pid = int(pid)
    p = load_patient(ctx.con, pid)
    notes = []
    for n in ctx.con.execute("SELECT * FROM notes WHERE patient_id=? ORDER BY visit_date DESC, id DESC", (pid,)):
        d = jload(n["data"], {})
        notes.append({"id": n["id"], "note_type": n["note_type"], "visit_date": n["visit_date"],
                      "status": n["status"], "version": n["version"], "signed_at": n["signed_at"],
                      "amend_reason": n["amend_reason"],
                      "adverse_open": adverse_reported(ctx.con, n["id"]) and not str(d.get("adverse") or "").strip(),
                      "summary": d.get("chief_complaint") or d.get("interval_history") or ""})
    consents = [row(c) for c in ctx.con.execute(
        "SELECT id,title,status,signer_name,signer_role,signed_at,created_at,updated_at,outcome_note"
        " FROM consents WHERE patient_id=? ORDER BY id DESC", (pid,))]
    comms = [row(c) for c in ctx.con.execute(
        "SELECT * FROM comms WHERE patient_id=? ORDER BY comm_date DESC, id DESC", (pid,))]
    intakes = [dict(row(i), data=jload(i["data"], {})) for i in ctx.con.execute(
        "SELECT * FROM intake_submissions WHERE patient_id=? ORDER BY id DESC", (pid,))]
    tasks = [row(t) for t in ctx.con.execute(
        "SELECT * FROM station_tasks WHERE patient_id=? AND status IN ('queued','active') ORDER BY id", (pid,))]
    ctx.audit("patient_viewed", "patient", pid, pid)
    return {"patient": p, "notes": notes, "consents": consents, "comms": comms, "intakes": intakes, "open_tasks": tasks}


@route("PUT", r"/api/patients/(\d+)")
def api_patient_update(ctx, pid):
    return apply_patient_update(ctx, int(pid), clean_patient(ctx.body))


def apply_patient_update(ctx, pid, d):
    old = ctx.con.execute("SELECT * FROM patients WHERE id=?", (pid,)).fetchone()
    need(old, "Patient not found", 404)
    old_d = jload(old["data"], {})
    changed = sorted(k for k in PATIENT_FIELDS if (old_d.get(k) or "") != (d.get(k) or ""))
    if not changed:
        return {"ok": True, "changed": []}
    t = now()
    ctx.con.execute("INSERT INTO patient_versions(patient_id,data,replaced_at,replaced_by,changed_fields)"
                    " VALUES(?,?,?,?,?)", (pid, old["data"], t, ctx.actor, json.dumps(changed)))
    health_ts = t if HEALTH_FIELDS.intersection(changed) else old["health_updated_at"]
    ctx.con.execute("UPDATE patients SET data=?, first_name=?, last_name=?, dob=?, phone=?, health_updated_at=?,"
                    " updated_at=? WHERE id=?",
                    (json.dumps(d, ensure_ascii=False), d["first_name"], d["last_name"], d["dob"], d["phone"],
                     health_ts, t, pid))
    ctx.audit("patient_updated", "patient", pid, pid, {"fields": changed})
    return {"ok": True, "changed": changed}


@route("POST", r"/api/patients/(\d+)/health-reviewed")
def api_health_reviewed(ctx, pid):
    pid = int(pid)
    load_patient(ctx.con, pid)
    ctx.con.execute("UPDATE patients SET health_updated_at=? WHERE id=?", (now(), pid))
    ctx.audit("health_info_reviewed", "patient", pid, pid)
    return {"ok": True}


@route("POST", r"/api/patients/(\d+)/archive")
def api_patient_archive(ctx, pid):
    pid = int(pid)
    load_patient(ctx.con, pid)
    flag = 1 if ctx.body.get("archived") else 0
    ctx.con.execute("UPDATE patients SET archived=? WHERE id=?", (flag, pid))
    ctx.audit("patient_archived" if flag else "patient_unarchived", "patient", pid, pid)
    return {"ok": True}


@route("GET", r"/api/patients/(\d+)/history")
def api_patient_history(ctx, pid):
    pid = int(pid)
    rows = ctx.con.execute("SELECT * FROM patient_versions WHERE patient_id=? ORDER BY id DESC", (pid,)).fetchall()
    return {"versions": [dict(row(r), data=jload(r["data"], {}), changed_fields=jload(r["changed_fields"], []))
                         for r in rows]}


@route("GET", r"/api/patients/(\d+)/full")
def api_patient_full(ctx, pid):
    """Complete record for printing / providing a copy to the patient (Record-Keeping 3.2)."""
    pid = int(pid)
    p = load_patient(ctx.con, pid)
    notes = []
    for n in ctx.con.execute("SELECT * FROM notes WHERE patient_id=? ORDER BY visit_date, id", (pid,)):
        vers = [dict(row(v), data=jload(v["data"], {})) for v in ctx.con.execute(
            "SELECT * FROM note_versions WHERE note_id=? ORDER BY version", (n["id"],))]
        notes.append(dict(row(n), data=jload(n["data"], {}), versions=vers,
                          assessments=load_assessments(ctx.con, n["id"])))
    consents = []
    for c in ctx.con.execute("SELECT * FROM consents WHERE patient_id=? ORDER BY id", (pid,)):
        ev = [row(e) for e in ctx.con.execute("SELECT * FROM consent_events WHERE consent_id=? ORDER BY id", (c["id"],))]
        consents.append(dict(row(c), discussion=jload(c["discussion"], {}),
                             acknowledgements=jload(c["acknowledgements"], []), events=ev))
    comms = [row(c) for c in ctx.con.execute("SELECT * FROM comms WHERE patient_id=? ORDER BY comm_date, id", (pid,))]
    hist = [dict(row(r), data=jload(r["data"], {}), changed_fields=jload(r["changed_fields"], []))
            for r in ctx.con.execute("SELECT * FROM patient_versions WHERE patient_id=? ORDER BY id", (pid,))]
    docs = doc_rows(ctx.con, pid)
    ctx.audit("record_exported", "patient", pid, pid)
    s = get_settings(ctx.con)
    return {"patient": p, "notes": notes, "consents": consents, "comms": comms, "profile_history": hist, "documents": docs,
            "clinic": {k: s.get(k) for k in ("clinic_name", "clinic_address", "clinic_phone")},
            "practitioner": signer_label(ctx.user), "generated_at": now()}


# ---------------------------------------------------------------- notes
def load_note(con, nid):
    n = con.execute("SELECT * FROM notes WHERE id=?", (nid,)).fetchone()
    need(n, "Note not found", 404)
    return n


@route("POST", r"/api/patients/(\d+)/notes")
def api_note_create(ctx, pid):
    pid = int(pid)
    load_patient(ctx.con, pid)
    ntype = ctx.body.get("note_type")
    need(ntype in ("initial", "followup"), "note_type must be initial or followup")
    vdate = ctx.body.get("visit_date") or dt.date.today().isoformat()
    need(re.match(r"^\d{4}-\d{2}-\d{2}$", vdate), "Visit date must be YYYY-MM-DD")
    data = ctx.body.get("data") if isinstance(ctx.body.get("data"), dict) else {}
    t = now()
    cur = ctx.con.execute("INSERT INTO notes(patient_id,note_type,visit_date,data,created_at,updated_at)"
                          " VALUES(?,?,?,?,?,?)", (pid, ntype, vdate, json.dumps(data, ensure_ascii=False), t, t))
    ctx.audit("note_created", "note", cur.lastrowid, pid, {"type": ntype, "visit_date": vdate})
    return {"id": cur.lastrowid}


@route("GET", r"/api/notes/(\d+)")
def api_note_get(ctx, nid):
    n = load_note(ctx.con, int(nid))
    vers = [dict(row(v), data=jload(v["data"], {})) for v in ctx.con.execute(
        "SELECT * FROM note_versions WHERE note_id=? ORDER BY version DESC", (n["id"],))]
    p = load_patient(ctx.con, n["patient_id"])
    ctx.audit("note_viewed", "note", n["id"], n["patient_id"])
    return {"note": dict(row(n), data=jload(n["data"], {})), "versions": vers, "patient": p,
            "assessments": load_assessments(ctx.con, n["id"])}


@route("PUT", r"/api/notes/(\d+)")
def api_note_update(ctx, nid):
    n = load_note(ctx.con, int(nid))
    need(n["status"] == "draft", "This note is signed. Use 'Amend' to make a correction.", 409)
    data = ctx.body.get("data")
    need(isinstance(data, dict), "data is required")
    vdate = ctx.body.get("visit_date") or n["visit_date"]
    need(re.match(r"^\d{4}-\d{2}-\d{2}$", vdate), "Visit date must be YYYY-MM-DD")
    ctx.con.execute("UPDATE notes SET data=?, visit_date=?, updated_at=? WHERE id=?",
                    (json.dumps(data, ensure_ascii=False), vdate, now(), n["id"]))
    return {"ok": True}


@route("POST", r"/api/notes/(\d+)/sign")
def api_note_sign(ctx, nid):
    n = load_note(ctx.con, int(nid))
    need(n["status"] == "draft", "Note is already signed", 409)
    check_rate(ctx.ip)
    if not check_pw(ctx.user, ctx.body.get("password")):
        note_fail(ctx.ip)
        raise ApiError(403, "Incorrect password")
    if adverse_reported(ctx.con, n["id"]) and not str(jload(n["data"], {}).get("adverse") or "").strip():
        raise ApiError(409, "The patient reported discomfort after treatment. Record what happened and the action taken "
                            "in 'Adverse events' before signing.")
    t = now()
    by = signer_label(ctx.user)
    ctx.con.execute("UPDATE notes SET status='signed', signed_at=?, signed_by=?, updated_at=? WHERE id=?",
                    (t, by, t, n["id"]))
    ctx.con.execute("INSERT INTO note_versions(note_id,version,visit_date,data,signed_at,signed_by,amend_reason)"
                    " VALUES(?,?,?,?,?,?,?)", (n["id"], n["version"], n["visit_date"], n["data"], t, by, n["amend_reason"]))
    ctx.audit("note_signed", "note", n["id"], n["patient_id"], {"version": n["version"]})
    return {"ok": True}


@route("POST", r"/api/notes/(\d+)/amend")
def api_note_amend(ctx, nid):
    n = load_note(ctx.con, int(nid))
    need(n["status"] == "signed", "Only a signed note can be amended", 409)
    reason = (ctx.body.get("reason") or "").strip()
    need(reason, "A reason for the amendment is required")
    ctx.con.execute("UPDATE notes SET status='draft', version=version+1, amend_reason=?, updated_at=? WHERE id=?",
                    (reason, now(), n["id"]))
    ctx.audit("note_amendment_started", "note", n["id"], n["patient_id"], {"reason": reason})
    return {"ok": True}


@route("POST", r"/api/notes/(\d+)/cancel-amend")
def api_note_cancel_amend(ctx, nid):
    n = load_note(ctx.con, int(nid))
    need(n["status"] == "draft" and n["version"] > 1, "No amendment in progress", 409)
    last = ctx.con.execute("SELECT * FROM note_versions WHERE note_id=? ORDER BY version DESC LIMIT 1",
                           (n["id"],)).fetchone()
    ctx.con.execute("UPDATE notes SET status='signed', version=?, data=?, visit_date=?, amend_reason=?, signed_at=?,"
                    " signed_by=?, updated_at=? WHERE id=?",
                    (last["version"], last["data"], last["visit_date"], last["amend_reason"], last["signed_at"],
                     last["signed_by"], now(), n["id"]))
    ctx.audit("note_amendment_cancelled", "note", n["id"], n["patient_id"])
    return {"ok": True}


@route("DELETE", r"/api/notes/(\d+)")
def api_note_discard(ctx, nid):
    n = load_note(ctx.con, int(nid))
    need(n["status"] == "draft" and n["version"] == 1, "Only a draft that was never signed can be discarded", 409)
    need(not ctx.con.execute("SELECT 1 FROM self_assessments WHERE note_id=?", (n["id"],)).fetchone(),
         "This visit has a patient self-assessment, so it cannot be discarded", 409)
    ctx.con.execute("DELETE FROM notes WHERE id=?", (n["id"],))
    ctx.audit("draft_discarded", "note", n["id"], n["patient_id"], {"visit_date": n["visit_date"]})
    return {"ok": True}


# ---------------------------------------------------------------- patient self-assessment
ADVERSE_CODES = {"needle_site_pain", "bruising_bleeding", "dizziness", "fatigue_drowsiness",
                 "nausea", "symptom_worse", "other"}
SEVERITY_CODES = {"mild", "moderate", "severe"}
CHANGE_CODES = {"much_better", "better", "same", "worse"}


def adverse_reported(con, note_id):
    for r in con.execute("SELECT data FROM self_assessments WHERE note_id=? AND phase='post'", (note_id,)):
        if jload(r["data"], {}).get("adverse") == "yes":
            return True
    return False


def load_assessments(con, note_id):
    out = []
    for a in con.execute("SELECT * FROM self_assessments WHERE note_id=? ORDER BY id", (note_id,)):
        add = [row(x) for x in con.execute("SELECT * FROM self_assessment_addenda WHERE assessment_id=? ORDER BY id",
                                           (a["id"],))]
        out.append(dict(row(a), data=jload(a["data"], {}), addenda=add))
    return out


def self_assess_context(ctx, n):
    """Minimal data for the patient-facing screen: no chart content."""
    p = load_patient(ctx.con, n["patient_id"])
    done = [r["phase"] for r in ctx.con.execute("SELECT phase FROM self_assessments WHERE note_id=?", (n["id"],))]
    has_prev = ctx.con.execute("SELECT 1 FROM notes WHERE patient_id=? AND id<>? AND visit_date<=?",
                               (n["patient_id"], n["id"], n["visit_date"])).fetchone() is not None
    return {"first_name": p.get("preferred_name") or p.get("first_name"), "visit_date": n["visit_date"],
            "note_type": n["note_type"], "done": done, "has_previous_visit": has_prev,
            "clinic_name": get_settings(ctx.con).get("clinic_name")}


def do_self_assessment(ctx, n, phase):
    b = ctx.body
    need(phase in ("pre", "post"), "Invalid phase")
    need(not ctx.con.execute("SELECT 1 FROM self_assessments WHERE note_id=? AND phase=?", (n["id"], phase)).fetchone(),
         "This questionnaire has already been submitted for this visit", 409)
    try:
        nrs = int(b.get("nrs"))
    except (TypeError, ValueError):
        raise ApiError(400, "Please choose a number from 0 to 10")
    need(0 <= nrs <= 10, "Please choose a number from 0 to 10")
    data = {"nrs": nrs}
    change = b.get("change")
    if change is not None and change != "":
        need(change in CHANGE_CODES, "Invalid change value")
        data["change"] = change
    if phase == "post":
        adverse = b.get("adverse")
        need(adverse in ("no", "yes"), "Please answer the question about discomfort")
        data["adverse"] = adverse
        if adverse == "yes":
            items = b.get("adverse_items") or []
            need(isinstance(items, list) and items and set(items) <= ADVERSE_CODES, "Please choose at least one item")
            need(b.get("severity") in SEVERITY_CODES, "Please choose how strong it was")
            data["adverse_items"] = sorted(set(items))
            data["severity"] = b["severity"]
            if "other" in items:
                other = (b.get("adverse_other") or "").strip()[:500]
                need(other, "Please describe 'other'")
                need_english(other)
                data["adverse_other"] = other
    marks = b.get("body_map") or []
    need(isinstance(marks, list) and len(marks) <= 40, "Too many marks on the body chart")
    clean = []
    for m in marks:
        need(isinstance(m, dict) and m.get("view") in ("front", "back", "right", "left"), "Invalid body chart mark")
        try:
            x, y = float(m.get("x")), float(m.get("y"))
        except (TypeError, ValueError):
            raise ApiError(400, "Invalid body chart mark")
        need(0 <= x <= 1 and 0 <= y <= 1, "Invalid body chart mark")
        kind = m.get("kind") if m.get("kind") in ("pain", "numbness", "tingling", "stiffness") else "pain"
        clean.append({"view": m["view"], "x": round(x, 4), "y": round(y, 4), "kind": kind})
    if clean:
        data["body_map"] = clean
    lang = b.get("lang") if b.get("lang") in ("en", "ko", "bi") else "en"
    cur = ctx.con.execute("INSERT INTO self_assessments(note_id,patient_id,phase,lang,data,source,submitted_at)"
                          " VALUES(?,?,?,?,?, 'patient', ?)",
                          (n["id"], n["patient_id"], phase, lang, json.dumps(data, ensure_ascii=False), now()))
    ctx.audit("self_assessment_submitted", "self_assessment", cur.lastrowid, n["patient_id"],
              {"note_id": n["id"], "phase": phase, "adverse": data.get("adverse")})
    return {"id": cur.lastrowid}


@route("POST", r"/api/self-assessments/(\d+)/addenda")
def api_self_assessment_addendum(ctx, aid):
    a = ctx.con.execute("SELECT * FROM self_assessments WHERE id=?", (int(aid),)).fetchone()
    need(a, "Not found", 404)
    text = (ctx.body.get("text") or "").strip()
    need(text, "Note text is required")
    ctx.con.execute("INSERT INTO self_assessment_addenda(assessment_id,text,recorded_at,recorded_by) VALUES(?,?,?,?)",
                    (a["id"], text, now(), ctx.actor))
    ctx.audit("self_assessment_note_added", "self_assessment", a["id"], a["patient_id"])
    return {"ok": True}


@route("GET", r"/api/patients/(\d+)/trend")
def api_patient_trend(ctx, pid):
    pid = int(pid)
    load_patient(ctx.con, pid)
    rows = []
    for n in ctx.con.execute("SELECT id, visit_date, note_type FROM notes WHERE patient_id=? ORDER BY visit_date, id", (pid,)):
        entry = {"note_id": n["id"], "visit_date": n["visit_date"], "note_type": n["note_type"]}
        for a in ctx.con.execute("SELECT phase, data, submitted_at FROM self_assessments WHERE note_id=?", (n["id"],)):
            d = jload(a["data"], {})
            entry[a["phase"]] = d.get("nrs")
            if a["phase"] == "post":
                entry["change"] = d.get("change")
                entry["adverse"] = d.get("adverse")
                entry["adverse_items"] = d.get("adverse_items")
                entry["severity"] = d.get("severity")
            elif "change" in d and "change" not in entry:
                entry["change"] = d.get("change")
        if "pre" in entry or "post" in entry:
            rows.append(entry)
    return {"trend": rows}


# ---------------------------------------------------------------- iPad patient station
STATION_KINDS = {"intake_new", "intake_update", "consent", "selfassess_pre", "selfassess_post"}
INTAKE_FIELDS = ["first_name", "last_name", "preferred_name", "sex", "gender", "pronouns", "dob", "phone", "email",
                 "address", "emergency_name", "emergency_relationship", "emergency_phone", "family_physician",
                 "referring_practitioner", "allergies", "medications", "current_conditions", "medical_history",
                 "surgeries", "risk_factors", "pregnancy_status", "insurance_notes"]


def tok_hash(tok):
    return hashlib.sha256(tok.encode()).hexdigest()


def cancel_open_tasks(ctx, kind, ref_id):
    ctx.con.execute("UPDATE station_tasks SET status='cancelled', completed_at=? WHERE kind=? AND ref_id=?"
                    " AND status IN ('queued','active')", (now(), kind, ref_id))


def finish_task(ctx, t, result_id=None, patient_id=None):
    ctx.con.execute("UPDATE station_tasks SET status='done', completed_at=?, result_id=COALESCE(?,result_id),"
                    " patient_id=COALESCE(?,patient_id) WHERE id=?", (now(), result_id, patient_id, t["id"]))


@route("POST", "/api/station/pair", public=True)
def api_station_pair(ctx):
    """Run ON the iPad once. The practitioner's password authorises the device; the device never gets a login."""
    check_rate(ctx.ip)
    u = ctx.con.execute("SELECT * FROM users ORDER BY id LIMIT 1").fetchone()
    if not u or not check_pw(u, ctx.body.get("password")):
        note_fail(ctx.ip)
        ctx.audit("station_pair_failed")
        raise ApiError(403, "Incorrect password")
    name = (ctx.body.get("name") or "iPad").strip()[:40]
    tok = secrets.token_urlsafe(32)
    cur = ctx.con.execute("INSERT INTO stations(name,token_hash,created_at,last_seen) VALUES(?,?,?,?)",
                          (name, tok_hash(tok), now(), now()))
    ctx.user = row(u)
    ctx.audit("station_paired", "station", cur.lastrowid, details={"name": name})
    ctx.user = None
    ctx.station_cookie = tok
    return {"ok": True}


def task_view(ctx, t):
    """What the iPad is allowed to see for one task."""
    s = get_settings(ctx.con)
    out = {"id": t["id"], "kind": t["kind"], "clinic_name": s.get("clinic_name")}
    if t["kind"] == "consent":
        c = ctx.con.execute("SELECT * FROM consents WHERE id=?", (t["ref_id"],)).fetchone()
        if not c or c["status"] != "pending":
            return None
        p = load_patient(ctx.con, c["patient_id"])
        disc = jload(c["discussion"], {})
        out.update(title=c["title"], body=c["body"], first_name=p.get("first_name"), last_name=p.get("last_name"),
                   dob=p.get("dob"), sdm=disc.get("capacity") == "sdm",
                   minor=bool(p.get("dob")) and (dt.date.today() - dt.date.fromisoformat(p["dob"])).days < 19 * 365.25)
    elif t["kind"].startswith("selfassess"):
        n = ctx.con.execute("SELECT * FROM notes WHERE id=?", (t["ref_id"],)).fetchone()
        phase = t["kind"].split("_")[1]
        if not n:
            return None
        sc = self_assess_context(ctx, n)
        if phase in sc["done"]:
            return None
        out.update(sc, phase=phase)
    elif t["kind"] == "intake_update":
        p = load_patient(ctx.con, t["patient_id"])
        out.update(first_name=p.get("preferred_name") or p.get("first_name"), verified=bool(t["verified"]))
        if t["verified"]:
            out["profile"] = {k: p.get(k, "") for k in INTAKE_FIELDS}
    return out


@route("GET", "/api/station/state", public=True)
def api_station_state(ctx):
    st = ctx.h.current_station(ctx.con)
    if not st:
        return {"paired": False}
    ctx.con.execute("UPDATE stations SET last_seen=? WHERE id=?", (now(), st["id"]))
    ctx.station = st
    for t in ctx.con.execute("SELECT * FROM station_tasks WHERE status IN ('queued','active') ORDER BY id").fetchall():
        v = task_view(ctx, t)
        if v is None:  # underlying item already completed elsewhere
            ctx.con.execute("UPDATE station_tasks SET status='cancelled', completed_at=? WHERE id=?", (now(), t["id"]))
            continue
        if t["status"] == "queued":
            ctx.con.execute("UPDATE station_tasks SET status='active', started_at=?, station_id=? WHERE id=?",
                            (now(), st["id"], t["id"]))
        return {"paired": True, "name": st["name"], "task": v}
    return {"paired": True, "name": st["name"], "task": None,
            "clinic_name": get_settings(ctx.con).get("clinic_name")}


def load_task_for_station(ctx, tid):
    t = ctx.con.execute("SELECT * FROM station_tasks WHERE id=?", (int(tid),)).fetchone()
    need(t and t["status"] in ("queued", "active"), "This form is no longer available. Please return the iPad.", 409)
    return t


@route("POST", r"/api/station/tasks/(\d+)/verify", station=True)
def api_station_verify(ctx, tid):
    t = load_task_for_station(ctx, tid)
    need(t["kind"] == "intake_update", "Not needed for this form")
    p = load_patient(ctx.con, t["patient_id"])
    if (ctx.body.get("dob") or "") == p.get("dob"):
        ctx.con.execute("UPDATE station_tasks SET verified=1 WHERE id=?", (t["id"],))
        return {"ok": True}
    fails = t["verify_fails"] + 1
    if fails >= 3:
        ctx.con.execute("UPDATE station_tasks SET verify_fails=?, status='failed', completed_at=? WHERE id=?",
                        (fails, now(), t["id"]))
        ctx.audit("station_identity_check_failed", "station_task", t["id"], t["patient_id"])
        ctx.con.commit()
        raise ApiError(403, "The date of birth did not match. Please return the iPad to your practitioner.")
    ctx.con.execute("UPDATE station_tasks SET verify_fails=? WHERE id=?", (fails, t["id"]))
    ctx.con.commit()
    raise ApiError(403, "The date of birth did not match. Please try again.")


@route("POST", r"/api/station/tasks/(\d+)/submit", station=True)
def api_station_submit(ctx, tid):
    t = load_task_for_station(ctx, tid)
    kind = t["kind"]
    if kind == "consent":
        c = load_consent(ctx.con, t["ref_id"])
        if ctx.body.get("decline"):
            need(c["status"] == "pending", "This consent has already been completed", 409)
            note = "Patient selected 'I do not consent' on the iPad."
            tm = now()
            ctx.con.execute("UPDATE consents SET status='refused', outcome_note=?, updated_at=? WHERE id=?", (note, tm, c["id"]))
            ctx.con.execute("INSERT INTO consent_events(consent_id,event_type,event_date,details,recorded_at,recorded_by)"
                            " VALUES(?,?,?,?,?,?)", (c["id"], "refused", tm[:10], note, tm, ctx.actor))
            ctx.audit("consent_refused", "consent", c["id"], c["patient_id"])
        else:
            do_consent_sign(ctx, c)
        finish_task(ctx, t, c["id"])
        return {"ok": True}
    if kind.startswith("selfassess"):
        n = load_note(ctx.con, t["ref_id"])
        res = do_self_assessment(ctx, n, kind.split("_")[1])
        finish_task(ctx, t, res["id"])
        return {"ok": True}
    # intake forms
    need(ctx.body.get("privacy_ack") is True, "Please read and accept the privacy notice")
    fields = ctx.body.get("fields") or {}
    need(isinstance(fields, dict), "Invalid form")
    lang = ctx.body.get("lang") if ctx.body.get("lang") in ("en", "ko", "bi") else "en"
    snapshot = {"fields": {k: str(fields.get(k) or "").strip()[:4000] for k in INTAKE_FIELDS},
                "risk_codes": [str(x)[:40] for x in (ctx.body.get("risk_codes") or [])][:30]}
    need_english(*snapshot["fields"].values())
    if kind == "intake_new":
        d = clean_patient(snapshot["fields"])
        dup = ctx.con.execute("SELECT id FROM patients WHERE lower(first_name)=lower(?) AND lower(last_name)=lower(?) AND dob=?",
                              (d["first_name"], d["last_name"], d["dob"])).fetchone()
        tm = now()
        cur = ctx.con.execute(
            "INSERT INTO patients(data,first_name,last_name,dob,phone,health_updated_at,created_at,updated_at)"
            " VALUES(?,?,?,?,?,?,?,?)",
            (json.dumps(d, ensure_ascii=False), d["first_name"], d["last_name"], d["dob"], d["phone"], tm, tm, tm))
        pid = cur.lastrowid
        ctx.audit("patient_created_by_intake", "patient", pid, pid, {"possible_duplicate_of": dup["id"] if dup else None})
    else:
        need(t["verified"], "Please confirm your date of birth first", 403)
        pid = t["patient_id"]
        cur_d = load_patient(ctx.con, pid)
        merged = {k: cur_d.get(k, "") for k in PATIENT_FIELDS}
        merged.update(snapshot["fields"])
        apply_patient_update(ctx, pid, clean_patient(merged))
        dup = None
    ins = ctx.con.execute("INSERT INTO intake_submissions(patient_id,task_id,kind,lang,data,privacy_ack,possible_duplicate,"
                          "submitted_at) VALUES(?,?,?,?,?,1,?,?)",
                          (pid, t["id"], kind, lang, json.dumps(snapshot, ensure_ascii=False), 1 if dup else 0, now()))
    ctx.audit("intake_submitted", "intake", ins.lastrowid, pid, {"kind": kind, "lang": lang})
    finish_task(ctx, t, ins.lastrowid, pid)
    return {"ok": True}


# ---- practitioner side
@route("POST", "/api/station-tasks")
def api_task_create(ctx):
    b = ctx.body
    kind = b.get("kind")
    need(kind in STATION_KINDS, "Invalid task")
    pid, ref = b.get("patient_id"), b.get("ref_id")
    if kind == "consent":
        c = load_consent(ctx.con, int(ref))
        need(c["status"] == "pending", "This consent is already completed", 409)
        pid = c["patient_id"]
    elif kind.startswith("selfassess"):
        n = load_note(ctx.con, int(ref))
        pid = n["patient_id"]
        need(not ctx.con.execute("SELECT 1 FROM self_assessments WHERE note_id=? AND phase=?",
                                 (n["id"], kind.split("_")[1])).fetchone(), "Already completed for this visit", 409)
    elif kind == "intake_update":
        load_patient(ctx.con, int(pid))
    else:
        pid = None
    ref = int(ref) if ref else None
    pid = int(pid) if pid else None
    if kind != "intake_new":
        need(not ctx.con.execute("SELECT 1 FROM station_tasks WHERE kind=? AND COALESCE(ref_id,0)=COALESCE(?,0)"
                                 " AND COALESCE(patient_id,0)=COALESCE(?,0) AND status IN ('queued','active')",
                                 (kind, ref, pid)).fetchone(), "Already sent to the iPad", 409)
    cur = ctx.con.execute("INSERT INTO station_tasks(kind,patient_id,ref_id,status,created_at,created_by) VALUES(?,?,?,?,?,?)",
                          (kind, pid, ref, "queued", now(), ctx.actor))
    ctx.audit("sent_to_ipad", "station_task", cur.lastrowid, pid, {"kind": kind})
    return {"id": cur.lastrowid}


@route("GET", "/api/station-tasks")
def api_task_list(ctx):
    rows = ctx.con.execute(
        "SELECT t.*, p.first_name, p.last_name FROM station_tasks t LEFT JOIN patients p ON p.id=t.patient_id"
        " WHERE t.status IN ('queued','active') OR t.completed_at >= ? ORDER BY t.id DESC LIMIT 50",
        ((dt.datetime.now().astimezone() - dt.timedelta(hours=12)).isoformat(timespec="seconds"),)).fetchall()
    stations = [row(r) for r in ctx.con.execute(
        "SELECT id,name,created_at,last_seen,revoked_at FROM stations ORDER BY id")]
    return {"tasks": [row(r) for r in rows], "stations": stations}


@route("POST", r"/api/station-tasks/(\d+)/cancel")
def api_task_cancel(ctx, tid):
    t = ctx.con.execute("SELECT * FROM station_tasks WHERE id=?", (int(tid),)).fetchone()
    need(t, "Not found", 404)
    need(t["status"] in ("queued", "active"), "Already finished", 409)
    ctx.con.execute("UPDATE station_tasks SET status='cancelled', completed_at=? WHERE id=?", (now(), t["id"]))
    ctx.audit("ipad_task_cancelled", "station_task", t["id"], t["patient_id"])
    return {"ok": True}


@route("POST", r"/api/stations/(\d+)/revoke")
def api_station_revoke(ctx, sid):
    ctx.con.execute("UPDATE stations SET revoked_at=? WHERE id=? AND revoked_at IS NULL", (now(), int(sid)))
    ctx.audit("station_revoked", "station", int(sid))
    return {"ok": True}


@route("GET", "/api/intakes")
def api_intakes(ctx):
    rows = ctx.con.execute("SELECT i.*, p.first_name, p.last_name, p.dob FROM intake_submissions i JOIN patients p"
                           " ON p.id=i.patient_id WHERE i.reviewed_at IS NULL ORDER BY i.id").fetchall()
    return {"pending": [row(r) for r in rows]}


@route("POST", r"/api/intakes/(\d+)/review")
def api_intake_review(ctx, iid):
    i = ctx.con.execute("SELECT * FROM intake_submissions WHERE id=?", (int(iid),)).fetchone()
    need(i, "Not found", 404)
    ctx.con.execute("UPDATE intake_submissions SET reviewed_at=?, reviewed_by=? WHERE id=?", (now(), ctx.actor, i["id"]))
    ctx.con.execute("UPDATE patients SET health_updated_at=? WHERE id=?", (now(), i["patient_id"]))
    ctx.audit("intake_reviewed", "intake", i["id"], i["patient_id"])
    return {"ok": True}


# ---------------------------------------------------------------- documents (photos -> PDF, or uploaded PDFs)
DOC_TYPES = ["Insurance consent / authorization", "ICBC form", "Extended health / insurer form", "Referral letter",
             "Imaging / lab report", "Identification / insurance card", "Other"]


def jpeg_info(b):
    """(width, height, components) of a baseline/progressive JPEG, or raise."""
    if b[:2] != b"\xff\xd8":
        raise ValueError("not a JPEG")
    i = 2
    while i + 9 < len(b):
        if b[i] != 0xFF:
            i += 1
            continue
        m = b[i + 1]
        if m in (0xD8, 0x01) or 0xD0 <= m <= 0xD7:
            i += 2
            continue
        seg = int.from_bytes(b[i + 2:i + 4], "big")
        if 0xC0 <= m <= 0xCF and m not in (0xC4, 0xC8, 0xCC):
            h = int.from_bytes(b[i + 5:i + 7], "big")
            w = int.from_bytes(b[i + 7:i + 9], "big")
            return w, h, b[i + 9]
        i += 2 + seg
    raise ValueError("JPEG size not found")


def jpegs_to_pdf(images):
    """Minimal PDF with one JPEG per page, each page 612 pt wide (US Letter width)."""
    objs = {1: b"<< /Type /Catalog /Pages 2 0 R >>"}
    kids = []
    for n, img in enumerate(images):
        w, h, comps = jpeg_info(img)
        cs = {1: "/DeviceGray", 3: "/DeviceRGB", 4: "/DeviceCMYK"}.get(comps)
        if not cs:
            raise ValueError("unsupported JPEG colour format")
        pw, ph = 612.0, round(612.0 * h / w, 2)
        page, content, image = 3 + 3 * n, 4 + 3 * n, 5 + 3 * n
        kids.append(f"{page} 0 R")
        stream = f"q {pw} 0 0 {ph} 0 0 cm /Im0 Do Q".encode()
        objs[page] = (f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {pw} {ph}] "
                      f"/Resources << /XObject << /Im0 {image} 0 R >> >> /Contents {content} 0 R >>").encode()
        objs[content] = b"<< /Length %d >>\nstream\n" % len(stream) + stream + b"\nendstream"
        objs[image] = (f"<< /Type /XObject /Subtype /Image /Width {w} /Height {h} /ColorSpace {cs} "
                       f"/BitsPerComponent 8 /Filter /DCTDecode /Length {len(img)} >>\nstream\n").encode() + img + b"\nendstream"
    objs[2] = f"<< /Type /Pages /Kids [{' '.join(kids)}] /Count {len(kids)} >>".encode()
    out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = {}
    for num in sorted(objs):
        offsets[num] = len(out)
        out += f"{num} 0 obj\n".encode() + objs[num] + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode()
    for num in sorted(objs):
        out += f"{offsets[num]:010d} 00000 n \n".encode()
    out += f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    return bytes(out)


def b64_payload(data_url, prefix):
    import base64
    need(isinstance(data_url, str) and data_url.startswith(prefix), "Unsupported file")
    try:
        return base64.b64decode(data_url[len(prefix):], validate=True)
    except ValueError:
        raise ApiError(400, "The file could not be read")


def doc_link(doc_id, minutes=15):
    exp = int(time.time()) + minutes * 60
    sig = hmac.new(LINK_SECRET, f"{doc_id}.{exp}".encode(), hashlib.sha256).hexdigest()[:32]
    return f"/api/documents/{doc_id}/file?e={exp}&s={sig}"


def doc_rows(con, pid):
    rows = con.execute("SELECT id,doc_type,title,doc_date,note,pages,size,source,uploaded_at,uploaded_by,voided_at,"
                       "voided_by,void_reason FROM documents WHERE patient_id=? ORDER BY COALESCE(doc_date,uploaded_at) DESC, id DESC",
                       (pid,)).fetchall()
    return [dict(row(r), url=doc_link(r["id"])) for r in rows]


@route("GET", r"/api/patients/(\d+)/documents")
def api_docs(ctx, pid):
    pid = int(pid)
    load_patient(ctx.con, pid)
    return {"documents": doc_rows(ctx.con, pid), "types": DOC_TYPES}


@route("POST", r"/api/patients/(\d+)/documents")
def api_doc_upload(ctx, pid):
    pid = int(pid)
    load_patient(ctx.con, pid)
    b = ctx.body
    doc_type = b.get("doc_type")
    need(doc_type in DOC_TYPES, "Choose a document type")
    title = (b.get("title") or doc_type).strip()[:200]
    doc_date = b.get("doc_date") or dt.date.today().isoformat()
    need(re.match(r"^\d{4}-\d{2}-\d{2}$", doc_date), "Date must be YYYY-MM-DD")
    if b.get("pdf"):
        pdf = b64_payload(b["pdf"], "data:application/pdf;base64,")
        need(pdf[:5] == b"%PDF-", "That file is not a PDF")
        pages, source = None, "uploaded PDF"
    else:
        imgs = b.get("pages") or []
        need(isinstance(imgs, list) and 1 <= len(imgs) <= 40, "Add 1 to 40 photos")
        jpgs = [b64_payload(x, "data:image/jpeg;base64,") for x in imgs]
        try:
            pdf = jpegs_to_pdf(jpgs)
        except ValueError as e:
            raise ApiError(400, f"A photo could not be used ({e})")
        pages, source = len(jpgs), "photographed"
    need(len(pdf) <= DOC_MAX, "The document is larger than 20 MB")
    cur = ctx.con.execute(
        "INSERT INTO documents(patient_id,doc_type,title,doc_date,note,pages,size,sha256,source,pdf,uploaded_at,uploaded_by)"
        " VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
        (pid, doc_type, title, doc_date, (b.get("note") or "").strip()[:1000], pages, len(pdf),
         hashlib.sha256(pdf).hexdigest(), source, sqlite3.Binary(pdf), now(), ctx.actor))
    ctx.audit("document_added", "document", cur.lastrowid, pid, {"type": doc_type, "pages": pages, "source": source})
    return {"id": cur.lastrowid}


@route("POST", r"/api/documents/(\d+)/void")
def api_doc_void(ctx, did):
    d = ctx.con.execute("SELECT id,patient_id,voided_at FROM documents WHERE id=?", (int(did),)).fetchone()
    need(d, "Document not found", 404)
    need(not d["voided_at"], "Already marked as entered in error", 409)
    reason = (ctx.body.get("reason") or "").strip()
    need(reason, "A reason is required")
    ctx.con.execute("UPDATE documents SET voided_at=?, voided_by=?, void_reason=? WHERE id=?", (now(), ctx.actor, reason, d["id"]))
    ctx.audit("document_entered_in_error", "document", d["id"], d["patient_id"], {"reason": reason})
    return {"ok": True}


@route("GET", r"/api/documents/(\d+)/file", public=True)
def api_doc_file(ctx, did):
    """Served with a short-lived signed link (works from a home-screen app, a new tab or a PDF viewer)."""
    did = int(did)
    exp, sig = ctx.q("e") or "0", ctx.q("s") or ""
    good = hmac.new(LINK_SECRET, f"{did}.{exp}".encode(), hashlib.sha256).hexdigest()[:32]
    if not (exp.isdigit() and int(exp) >= time.time() and hmac.compare_digest(good, sig)) and not ctx.user:
        raise ApiError(403, "This link has expired. Open the document again from the patient's Documents tab.")
    d = ctx.con.execute("SELECT id,patient_id,title,pdf FROM documents WHERE id=?", (did,)).fetchone()
    need(d, "Document not found", 404)
    ctx.audit("document_opened", "document", did, d["patient_id"])
    safe = re.sub(r"[^A-Za-z0-9 ._-]", "", d["title"])[:60].strip() or "document"
    ctx.file = (f"{safe}.pdf", bytes(d["pdf"]), "application/pdf", "inline")
    return None


# ---------------------------------------------------------------- consents
def load_consent(con, cid):
    c = con.execute("SELECT * FROM consents WHERE id=?", (cid,)).fetchone()
    need(c, "Consent record not found", 404)
    return c


@route("POST", r"/api/patients/(\d+)/consents")
def api_consent_create(ctx, pid):
    pid = int(pid)
    load_patient(ctx.con, pid)
    b = ctx.body
    need((b.get("title") or "").strip() and (b.get("body") or "").strip(), "Consent title and text are required")
    disc = b.get("discussion") or {}
    need(isinstance(disc, dict), "discussion must be an object")
    need((disc.get("substance") or "").strip(), "Record what was discussed (Informed Consent 1.9)")
    t = now()
    cur = ctx.con.execute(
        "INSERT INTO consents(patient_id,title,body,discussion,status,practitioner,created_at,updated_at)"
        " VALUES(?,?,?,?, 'pending', ?,?,?)",
        (pid, b["title"].strip(), b["body"], json.dumps(disc, ensure_ascii=False), signer_label(ctx.user), t, t))
    ctx.audit("consent_prepared", "consent", cur.lastrowid, pid, {"title": b["title"]})
    return {"id": cur.lastrowid}


@route("GET", r"/api/consents/(\d+)")
def api_consent_get(ctx, cid):
    c = load_consent(ctx.con, int(cid))
    ev = [row(e) for e in ctx.con.execute("SELECT * FROM consent_events WHERE consent_id=? ORDER BY id", (c["id"],))]
    p = load_patient(ctx.con, c["patient_id"])
    s = get_settings(ctx.con)
    return {"consent": dict(row(c), discussion=jload(c["discussion"], {}),
                            acknowledgements=jload(c["acknowledgements"], [])),
            "events": ev, "patient": p, "clinic_name": s.get("clinic_name")}


def do_consent_sign(ctx, c):
    need(c["status"] == "pending", "This consent has already been completed", 409)
    b = ctx.body
    sig = b.get("signature") or ""
    need(sig.startswith("data:image/png;base64,") and len(sig) < 2_000_000, "A signature is required")
    name = (b.get("signer_name") or "").strip()
    need(name, "Please print your name")
    need_english(name)
    role = b.get("signer_role") or "patient"
    need(role in ("patient", "substitute_decision_maker", "parent_guardian"), "Invalid signer role")
    acks = b.get("acknowledgements") or []
    need(isinstance(acks, list) and len(acks) >= 3, "Please confirm each statement before signing")
    t = now()
    ctx.con.execute("UPDATE consents SET status='signed', signer_name=?, signer_role=?, acknowledgements=?,"
                    " signature=?, signed_at=?, updated_at=? WHERE id=?",
                    (name, role, json.dumps(acks, ensure_ascii=False), sig, t, t, c["id"]))
    ctx.con.execute("INSERT INTO consent_events(consent_id,event_type,event_date,details,recorded_at,recorded_by)"
                    " VALUES(?,?,?,?,?,?)", (c["id"], "signed", t[:10], f"Signed electronically by {name} ({role})",
                                             t, ctx.actor))
    ctx.audit("consent_signed", "consent", c["id"], c["patient_id"], {"signer_role": role})
    return {"ok": True}


@route("POST", r"/api/consents/(\d+)/decline")
def api_consent_decline(ctx, cid):
    """Patient declines on the signing screen, or practitioner records refusal / non-completion."""
    c = load_consent(ctx.con, int(cid))
    need(c["status"] == "pending", "This consent has already been completed", 409)
    kind = ctx.body.get("kind") or "cancelled"
    need(kind in ("refused", "cancelled"), "Invalid kind")
    note = (ctx.body.get("note") or "").strip() or (
        "Patient selected 'I do not consent' on the signing screen." if kind == "refused" else "")
    need(note, "Please record the reason")
    t = now()
    ctx.con.execute("UPDATE consents SET status=?, outcome_note=?, updated_at=? WHERE id=?", (kind, note, t, c["id"]))
    ctx.con.execute("INSERT INTO consent_events(consent_id,event_type,event_date,details,recorded_at,recorded_by)"
                    " VALUES(?,?,?,?,?,?)", (c["id"], kind, t[:10], note, t, ctx.actor))
    ctx.audit("consent_" + kind, "consent", c["id"], c["patient_id"])
    cancel_open_tasks(ctx, "consent", c["id"])
    return {"ok": True}


@route("POST", r"/api/consents/(\d+)/events")
def api_consent_event(ctx, cid):
    c = load_consent(ctx.con, int(cid))
    et = ctx.body.get("event_type")
    need(et in ("withdrawn", "modified", "renewed", "discussion"), "Invalid event type")
    details = (ctx.body.get("details") or "").strip()
    need(details, "Details are required")
    edate = ctx.body.get("event_date") or dt.date.today().isoformat()
    t = now()
    ctx.con.execute("INSERT INTO consent_events(consent_id,event_type,event_date,details,recorded_at,recorded_by)"
                    " VALUES(?,?,?,?,?,?)", (c["id"], et, edate, details, t, ctx.actor))
    if et == "withdrawn" and c["status"] == "signed":
        ctx.con.execute("UPDATE consents SET status='withdrawn', updated_at=? WHERE id=?", (t, c["id"]))
    ctx.audit("consent_event_" + et, "consent", c["id"], c["patient_id"])
    return {"ok": True}


# ---------------------------------------------------------------- communications / disclosures
@route("POST", r"/api/patients/(\d+)/comms")
def api_comm_create(ctx, pid):
    pid = int(pid)
    load_patient(ctx.con, pid)
    b = ctx.body
    kind = b.get("kind")
    need(kind in ("correspondence", "disclosure"), "Invalid type")
    need((b.get("summary") or "").strip(), "Summary is required")
    need((b.get("party") or "").strip(), "Who was it with / disclosed to?")
    if kind == "disclosure":
        need((b.get("purpose") or "").strip(), "Record the purpose and authority for the disclosure (Record-Keeping 4.5)")
    cur = ctx.con.execute(
        "INSERT INTO comms(patient_id,kind,comm_date,party,method,summary,purpose,recorded_at,recorded_by)"
        " VALUES(?,?,?,?,?,?,?,?,?)",
        (pid, kind, b.get("comm_date") or dt.date.today().isoformat(), b["party"].strip(),
         (b.get("method") or "").strip(), b["summary"].strip(), (b.get("purpose") or "").strip(), now(), ctx.actor))
    ctx.audit("comm_" + kind, "comm", cur.lastrowid, pid)
    return {"id": cur.lastrowid}


# ---------------------------------------------------------------- appointment log (1.5.1)
@route("GET", "/api/appointments")
def api_appts(ctx):
    start = ctx.q("from") or dt.date.today().isoformat()
    end = ctx.q("to") or start
    pid = ctx.q("patient_id")
    sql, args = "SELECT * FROM appointments WHERE appt_date BETWEEN ? AND ?", [start, end]
    if pid:
        sql, args = "SELECT * FROM appointments WHERE patient_id=?", [int(pid)]
    rows = ctx.con.execute(sql + " ORDER BY appt_date, appt_time, id", args).fetchall()
    return {"appointments": [row(r) for r in rows]}


@route("POST", "/api/appointments")
def api_appt_create(ctx):
    b = ctx.body
    need(re.match(r"^\d{4}-\d{2}-\d{2}$", b.get("appt_date") or ""), "Date is required")
    need(re.match(r"^\d{2}:\d{2}$", b.get("appt_time") or ""), "Time is required")
    pid = b.get("patient_id")
    if pid:
        p = load_patient(ctx.con, int(pid))
        name = f"{p.get('first_name')} {p.get('last_name')}"
    else:
        name = (b.get("patient_name") or "").strip()
    need(name, "Patient is required")
    t = now()
    cur = ctx.con.execute("INSERT INTO appointments(appt_date,appt_time,patient_id,patient_name,treatment,status,"
                          "created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)",
                          (b["appt_date"], b["appt_time"], int(pid) if pid else None, name,
                           (b.get("treatment") or "").strip(), "scheduled", t, t))
    ctx.audit("appointment_logged", "appointment", cur.lastrowid, int(pid) if pid else None)
    return {"id": cur.lastrowid}


@route("POST", r"/api/appointments/(\d+)/status")
def api_appt_status(ctx, aid):
    a = ctx.con.execute("SELECT * FROM appointments WHERE id=?", (int(aid),)).fetchone()
    need(a, "Appointment not found", 404)
    st = ctx.body.get("status")
    need(st in ("scheduled", "completed", "cancelled", "no_show"), "Invalid status")
    treatment = ctx.body.get("treatment")
    ctx.con.execute("UPDATE appointments SET status=?, status_note=?, treatment=COALESCE(?,treatment), updated_at=?"
                    " WHERE id=?", (st, (ctx.body.get("note") or "").strip(), treatment, now(), a["id"]))
    ctx.audit("appointment_" + st, "appointment", a["id"], a["patient_id"])
    return {"ok": True}


# ---------------------------------------------------------------- receipts (1.5.2)
@route("GET", "/api/receipts")
def api_receipts(ctx):
    pid = ctx.q("patient_id")
    if pid:
        rows = ctx.con.execute("SELECT * FROM receipts WHERE patient_id=? ORDER BY id DESC", (int(pid),)).fetchall()
    else:
        start = ctx.q("from") or (dt.date.today() - dt.timedelta(days=30)).isoformat()
        end = ctx.q("to") or dt.date.today().isoformat()
        rows = ctx.con.execute("SELECT * FROM receipts WHERE service_date BETWEEN ? AND ? ORDER BY id DESC",
                               (start, end)).fetchall()
    return {"receipts": [dict(row(r), items=jload(r["items"], [])) for r in rows]}


@route("GET", r"/api/receipts/(\d+)")
def api_receipt_get(ctx, rid):
    r = ctx.con.execute("SELECT * FROM receipts WHERE id=?", (int(rid),)).fetchone()
    need(r, "Receipt not found", 404)
    s = get_settings(ctx.con)
    return {"receipt": dict(row(r), items=jload(r["items"], [])),
            "clinic": {k: s.get(k) for k in ("clinic_name", "clinic_address", "clinic_phone")}}


@route("POST", "/api/receipts")
def api_receipt_create(ctx):
    b = ctx.body
    need(re.match(r"^\d{4}-\d{2}-\d{2}$", b.get("service_date") or ""), "Service date is required")
    pid = b.get("patient_id")
    need(pid, "Patient is required")
    p = load_patient(ctx.con, int(pid))
    items_in = b.get("items") or []
    need(isinstance(items_in, list) and items_in, "Add at least one service or product")
    items, subtotal = [], 0
    for it in items_in:
        desc = (it.get("description") or "").strip()
        need(desc, "Each line needs a description")
        qty = max(1, int(it.get("qty") or 1))
        unit = to_cents(it.get("unit_price") or 0)
        need(unit >= 0, "Prices cannot be negative")
        kind = it.get("kind") if it.get("kind") in ("service", "product") else "service"
        items.append({"kind": kind, "description": desc, "qty": qty, "unit_cents": unit, "line_cents": qty * unit})
        subtotal += qty * unit
    s = get_settings(ctx.con)
    tax = int(round(subtotal * float(b.get("tax_rate_percent", s.get("tax_rate_percent", 0)) or 0) / 100))
    total = subtotal + tax
    paid = to_cents(b.get("paid", total / 100))
    loc = (b.get("location") or "").strip() or ", ".join(x for x in (s.get("clinic_name"), s.get("clinic_address")) if x)
    need(loc, "Treatment location is required")
    n = ctx.con.execute("SELECT COUNT(*) FROM receipts").fetchone()[0] + 1
    receipt_no = f"{s.get('receipt_prefix') or 'CP'}-{dt.date.today().year}-{n:05d}"
    cur = ctx.con.execute(
        "INSERT INTO receipts(receipt_no,patient_id,patient_name,service_date,location,items,subtotal_cents,tax_cents,"
        "total_cents,paid_cents,payment_method,payer,practitioner_name,licence_no,notes,issued_at)"
        " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (receipt_no, int(pid), f"{p.get('first_name')} {p.get('last_name')}", b["service_date"], loc,
         json.dumps(items, ensure_ascii=False), subtotal, tax, total, paid, (b.get("payment_method") or "").strip(),
         (b.get("payer") or "").strip(), signer_label(ctx.user).split(" (Licence")[0], ctx.user["licence_no"],
         (b.get("notes") or "").strip(), now()))
    ctx.audit("receipt_issued", "receipt", cur.lastrowid, int(pid), {"receipt_no": receipt_no, "total_cents": total})
    return {"id": cur.lastrowid, "receipt_no": receipt_no}


@route("POST", r"/api/receipts/(\d+)/void")
def api_receipt_void(ctx, rid):
    r = ctx.con.execute("SELECT * FROM receipts WHERE id=?", (int(rid),)).fetchone()
    need(r, "Receipt not found", 404)
    need(r["status"] == "issued", "Receipt is already void", 409)
    reason = (ctx.body.get("reason") or "").strip()
    need(reason, "A reason is required")
    ctx.con.execute("UPDATE receipts SET status='void', void_reason=? WHERE id=?", (reason, r["id"]))
    ctx.audit("receipt_voided", "receipt", r["id"], r["patient_id"], {"reason": reason})
    return {"ok": True}


# ---------------------------------------------------------------- audit / backup
@route("GET", "/api/audit")
def api_audit(ctx):
    pid = ctx.q("patient_id")
    limit = min(2000, int(ctx.q("limit") or 500))
    if pid:
        rows = ctx.con.execute("SELECT * FROM audit WHERE patient_id=? ORDER BY id DESC LIMIT ?", (int(pid), limit))
    else:
        rows = ctx.con.execute("SELECT * FROM audit ORDER BY id DESC LIMIT ?", (limit,))
    return {"audit": [row(r) for r in rows]}


@route("GET", "/api/backup/status")
def api_backup_status(ctx):
    s = get_settings(ctx.con)
    ext = (s.get("backup_external_dir") or "").strip()
    def listing(folder):
        try:
            names = sorted((n for n in os.listdir(folder) if BK_NAME.match(n)), reverse=True)
        except OSError:
            return []
        return [{"name": n, "size": os.path.getsize(os.path.join(folder, n))} for n in names[:60]]
    k = load_key()
    return {"have_crypto": HAVE_CRYPTO, "key_set": bool(k), "key_created": k[2] if k else None,
            "enabled": s.get("backup_enabled", True), "daily_days": int(s.get("backup_daily_days") or 30),
            "keep_monthly": s.get("backup_keep_monthly", True),
            "external_dir": ext, "backup_time": s.get("backup_time") or "19:00", "local_dir": BACKUP_DIR,
            "status": s.get("backup_status") or {}, "warning": backup_warning(s),
            "local": listing(BACKUP_DIR), "external": listing(ext) if ext else []}


@route("POST", "/api/backup/passphrase")
def api_backup_passphrase(ctx):
    need(HAVE_CRYPTO, "The encryption module is not installed. Run the start script once while connected to the internet.")
    need(check_pw(ctx.user, ctx.body.get("password")), "Your login password is incorrect", 403)
    pp = ctx.body.get("passphrase") or ""
    need(len(pp) >= 12, "The backup passphrase must be at least 12 characters")
    need(pp == ctx.body.get("confirm"), "The two passphrases do not match")
    need(pp != ctx.body.get("password"), "Use a passphrase that is different from your login password")
    save_key(pp)
    ctx.audit("backup_passphrase_set")
    return {"ok": True}


@route("POST", "/api/backup/run")
def api_backup_run(ctx):
    ctx.con.commit()
    st = run_backup("manual")
    ctx.audit("backup_run", details={"error": st.get("last_error")})
    return {"status": st}


@route("GET", "/api/backup")
def api_backup(ctx):
    path = make_backup("download")
    with open(path, "rb") as f:
        data = f.read()
    ctx.audit("backup_downloaded", details={"file": os.path.basename(path)})
    ctx.file = (os.path.basename(path), data, "application/octet-stream")
    return None


# ---------------------------------------------------------------- HTTP handler
SECURITY_HEADERS = {
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; "
                               "script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
}


class Handler(http.server.BaseHTTPRequestHandler):
    server_version = "CareplusEMR/" + APP_VERSION
    sys_version = ""
    protocol_version = "HTTP/1.1"
    use_tls = False

    def log_message(self, fmt, *args):
        pass  # request lines are not logged to the console; the audit table is the access log

    def ip(self):
        return self.client_address[0]

    def allowed(self):
        try:
            ip = ipaddress.ip_address(self.ip())
            if ip.version == 6 and ip.ipv4_mapped:
                ip = ip.ipv4_mapped
            return ip.is_private or ip.is_loopback or ip.is_link_local or ip in TAILNET
        except ValueError:
            return False

    def session_token(self):
        c = http.cookies.SimpleCookie(self.headers.get("Cookie", ""))
        return c["cp_session"].value if "cp_session" in c else None

    def current_station(self, con):
        c = http.cookies.SimpleCookie(self.headers.get("Cookie", ""))
        if "cp_station" not in c:
            return None
        return row(con.execute("SELECT * FROM stations WHERE token_hash=? AND revoked_at IS NULL",
                               (tok_hash(c["cp_station"].value),)).fetchone())

    def current_user(self, con):
        tok = self.session_token()
        if not tok:
            return None
        idle = get_settings(con).get("idle_minutes", 15) * 60
        with SESSIONS_LOCK:
            s = SESSIONS.get(tok)
            if not s:
                return None
            if time.time() - s["last"] > idle:
                SESSIONS.pop(tok, None)
                return None
            s["last"] = time.time()
            uid = s["user_id"]
        return row(con.execute("SELECT * FROM users WHERE id=?", (uid,)).fetchone())

    def send(self, status, body, ctype, extra=None):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        for k, v in SECURITY_HEADERS.items():
            self.send_header(k, v)
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def send_json(self, status, obj, cookie=None, station_cookie=None):
        extra = {"Cache-Control": "no-store"}
        attrs = "HttpOnly; SameSite=Strict; Path=/" + ("; Secure" if self.use_tls else "")
        if cookie is not None:
            extra["Set-Cookie"] = (f"cp_session={cookie}; {attrs}" if cookie
                                   else f"cp_session=; Max-Age=0; {attrs}")
        if station_cookie:
            # long-lived; revoke from Settings on the desktop
            extra["Set-Cookie"] = f"cp_station={station_cookie}; Max-Age=315360000; {attrs}"
        self.send(status, json.dumps(obj, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8", extra)

    def do_GET(self):
        self.dispatch("GET")

    def do_POST(self):
        self.dispatch("POST")

    def do_PUT(self):
        self.dispatch("PUT")

    def do_DELETE(self):
        self.dispatch("DELETE")

    def dispatch(self, method):
        if not self.allowed():
            return self.send_json(403, {"error": "Access is allowed only from the clinic network."})
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path.startswith("/api/"):
            return self.api(method, parsed)
        if method != "GET":
            return self.send_json(405, {"error": "Method not allowed"})
        return self.static(parsed.path)

    def api(self, method, parsed):
        for m, rx, fn, public in ROUTES:
            mt = rx.match(parsed.path)
            if m == method and mt:
                break
        else:
            return self.send_json(404, {"error": "Not found"})
        if method != "GET" and self.headers.get("X-Requested-With") != "careplus":
            return self.send_json(403, {"error": "Bad request origin"})
        body = {}
        length = int(self.headers.get("Content-Length") or 0)
        if length > MAX_BODY:
            return self.send_json(413, {"error": "Request too large"})
        if length:
            try:
                body = json.loads(self.rfile.read(length).decode("utf-8"))
            except ValueError:
                return self.send_json(400, {"error": "Invalid JSON"})
            if not isinstance(body, dict):
                return self.send_json(400, {"error": "Invalid JSON"})
        con = connect()
        try:
            if public == "station":
                user = None
                station = self.current_station(con)
                if not station:
                    return self.send_json(401, {"error": "This iPad is not registered as a patient station"})
            else:
                station = None
                user = self.current_user(con)
                if not public and not user:
                    return self.send_json(401, {"error": "Please sign in"})
            ctx = Ctx(self, con, body, urllib.parse.parse_qs(parsed.query), user, self.ip())
            ctx.station = station
            try:
                result = fn(ctx, *mt.groups())
                con.commit()
            except ApiError as e:
                # failed password checks only write an audit row, so keep it; otherwise undo
                if e.status in (401, 403, 429):
                    con.commit()
                else:
                    con.rollback()
                return self.send_json(e.status, {"error": e.message})
            except sqlite3.IntegrityError as e:
                con.rollback()
                return self.send_json(409, {"error": str(e)})
            except sqlite3.DatabaseError as e:
                con.rollback()
                msg = str(e)
                return self.send_json(409 if "cannot" in msg or "append-only" in msg else 500, {"error": msg})
            if ctx.file:
                name, data, ctype = ctx.file[:3]
                disp = ctx.file[3] if len(ctx.file) > 3 else "attachment"
                return self.send(200, data, ctype, {"Content-Disposition": f'{disp}; filename="{name}"',
                                                    "Cache-Control": "no-store"})
            return self.send_json(200, result if result is not None else {"ok": True}, ctx.set_cookie,
                                  ctx.station_cookie)
        except Exception as e:  # pragma: no cover
            import traceback
            traceback.print_exc()
            return self.send_json(500, {"error": "Server error: " + str(e)})
        finally:
            con.close()

    def static(self, path):
        if path in ("/", "/index.html"):
            path = "/index.html"
        rel = os.path.normpath(urllib.parse.unquote(path).lstrip("/"))
        full = os.path.join(STATIC_DIR, rel)
        if not full.startswith(STATIC_DIR + os.sep) or not os.path.isfile(full):
            full = os.path.join(STATIC_DIR, "index.html")
        with open(full, "rb") as f:
            data = f.read()
        ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype in ("application/javascript", "application/json"):
            ctype += "; charset=utf-8"
        self.send(200, data, ctype, {"Cache-Control": "no-cache"})


class Server(http.server.ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def lan_addresses():
    addrs = set()
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("10.255.255.255", 1))
        addrs.add(s.getsockname()[0])
        s.close()
    except OSError:
        pass
    return sorted(a for a in addrs if not a.startswith("127."))


def main():
    init_db()
    threading.Thread(target=backup_loop, daemon=True).start()
    srv = Server((HOST, PORT), Handler)
    scheme = "http"
    cert, key = os.path.join(CERT_DIR, "cert.pem"), os.path.join(CERT_DIR, "key.pem")
    if os.path.isfile(cert) and os.path.isfile(key):
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.minimum_version = ssl.TLSVersion.TLSv1_2
        ctx.load_cert_chain(cert, key)
        srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
        Handler.use_tls = True
        scheme = "https"
    print("=" * 60)
    print(f" Careplus EMR {APP_VERSION} is running")
    print(f"  On this computer: {scheme}://localhost:{PORT}")
    host = socket.gethostname()
    if host and not host.endswith(".local"):
        host += ".local"
    print(f"  On the iPad    : {scheme}://{host}:{PORT}")
    for a in lan_addresses():
        print(f"                   {scheme}://{a}:{PORT}")
    print(f"  Data file      : {DB_PATH}")
    print("  Keep this window open. Press Ctrl+C to stop.")
    print("=" * 60)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping...")
    finally:
        srv.server_close()


if __name__ == "__main__":
    main()
