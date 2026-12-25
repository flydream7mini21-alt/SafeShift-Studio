"""SafeShift Studio operations console, powered by Flask and SQLite."""
from __future__ import annotations

import hashlib
import json
import os
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

from flask import Flask, jsonify, request

ROOT = Path(__file__).parent
DB_PATH = Path(os.environ.get("SAFESHIFT_DB", ROOT / "safeshift_ops.sqlite3"))
app = Flask(__name__, static_folder="static", static_url_path="")
app.config["MAX_CONTENT_LENGTH"] = 2 * 1024 * 1024


@contextmanager
def connect():
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(DB_PATH)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys = ON")
    db.execute("PRAGMA busy_timeout = 5000")
    try:
        yield db
        db.commit()
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()


def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def canonical(payload):
    return json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def digest(payload):
    return hashlib.sha256(canonical(payload).encode("utf-8")).hexdigest()


def snapshot(db):
    return [dict(key=row["record_key"], payload=json.loads(row["payload_json"]),
                 stored_hash=row["payload_hash"], updated_at=row["updated_at"])
            for row in db.execute("SELECT * FROM records ORDER BY record_key")]


def init_db():
    with connect() as db:
        db.executescript("""
        CREATE TABLE IF NOT EXISTS records (
          record_key TEXT PRIMARY KEY, payload_json TEXT NOT NULL,
          payload_hash TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS incoming (
          record_key TEXT PRIMARY KEY, payload_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS plans (
          id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL,
          status TEXT NOT NULL, items_json TEXT NOT NULL, source_count INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS backups (
          id INTEGER PRIMARY KEY AUTOINCREMENT, plan_id INTEGER,
          kind TEXT NOT NULL, created_at TEXT NOT NULL, records_json TEXT NOT NULL,
          FOREIGN KEY(plan_id) REFERENCES plans(id)
        );
        CREATE TABLE IF NOT EXISTS audit_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL,
          action TEXT NOT NULL, detail TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS dlq (
          id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL,
          record_key TEXT NOT NULL, reason TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open'
        );
        """)
        if db.execute("SELECT COUNT(*) FROM records").fetchone()[0] == 0:
            target = [
                ("usr_1001", {"name": "佐藤 花子", "email": "hanako@example.test", "plan": "standard", "status": "active"}),
                ("usr_1002", {"name": "鈴木 陸", "email": "riku@example.test", "plan": "basic", "status": "active"}),
                ("usr_1004", {"name": "高橋 葵", "email": "aoi@example.test", "plan": "standard", "status": "active"}),
                ("usr_1005", {"name": "小林 蓮", "email": "ren@example.test", "plan": "pro", "status": "active"}),
            ]
            for key, payload in target:
                h = "f" * 64 if key == "usr_1005" else digest(payload)
                db.execute("INSERT INTO records VALUES (?,?,?,?)", (key, canonical(payload), h, now()))
            incoming = [
                ("usr_1001", {"name": "佐藤 花子", "email": "hanako@example.test", "plan": "standard", "status": "active"}),
                ("usr_1002", {"name": "鈴木 陸", "email": "riku@example.test", "plan": "premium", "status": "active"}),
                ("usr_1003", {"name": "田中 美咲", "email": "misaki@example.test", "plan": "basic", "status": "active"}),
                ("usr_1005", {"name": "小林 蓮", "email": "ren@example.test", "plan": "pro", "status": "active"}),
            ]
            db.executemany("INSERT INTO incoming VALUES (?,?)", [(k, canonical(v)) for k, v in incoming])
            db.execute("INSERT INTO audit_log(created_at,action,detail) VALUES (?,?,?)", (now(), "workspace_initialized", "サンプルデータを初期化しました。"))


def mask_value(key, value):
    sensitive = ("email", "mail", "phone", "tel", "address", "name", "氏名", "電話", "住所")
    if not any(token in key.lower() for token in sensitive) or value is None:
        return value
    raw = str(value)
    if "@" in raw:
        left, _, domain = raw.partition("@")
        return (left[:1] + "***@" + domain) if left else "***@" + domain
    if len(raw) <= 2:
        return "＊" * len(raw)
    return raw[:1] + "＊" * min(5, len(raw) - 2) + raw[-1:]


def masked_payload(payload):
    if isinstance(payload, dict):
        return {k: masked_payload(v) if isinstance(v, (dict, list)) else mask_value(k, v) for k, v in payload.items()}
    if isinstance(payload, list):
        return [masked_payload(v) for v in payload]
    return payload


def compare(db):
    source = {r["record_key"]: json.loads(r["payload_json"]) for r in db.execute("SELECT * FROM incoming")}
    target_rows = {r["record_key"]: r for r in db.execute("SELECT * FROM records")}
    items = []
    for key, after in source.items():
        row = target_rows.get(key)
        if row is None:
            status, before, before_hash = "new", None, None
        else:
            before = json.loads(row["payload_json"])
            before_hash = row["payload_hash"]
            if digest(before) != before_hash:
                status = "hash_mismatch"
            elif canonical(before) == canonical(after):
                status = "unchanged"
            else:
                status = "update"
        items.append({"key": key, "status": status, "before": before, "after": after,
                      "before_hash": before_hash, "after_hash": digest(after)})
    for key, row in target_rows.items():
        if key not in source:
            payload = json.loads(row["payload_json"])
            items.append({"key": key, "status": "missing", "before": payload, "after": None,
                          "before_hash": row["payload_hash"], "after_hash": None})
    order = {"hash_mismatch": 0, "new": 1, "update": 2, "missing": 3, "unchanged": 4}
    return sorted(items, key=lambda item: (order[item["status"]], item["key"]))


def counts(items):
    keys = ("new", "update", "missing", "hash_mismatch", "unchanged")
    return {key: sum(item["status"] == key for item in items) for key in keys}


@app.get("/")
def index():
    return app.send_static_file("index.html")


@app.get("/api/state")
def state():
    with connect() as db:
        items = compare(db)
        plans = [dict(row) for row in db.execute("SELECT id,created_at,status,source_count FROM plans ORDER BY id DESC LIMIT 8")]
        backups = [dict(row) for row in db.execute("SELECT id,plan_id,kind,created_at FROM backups ORDER BY id DESC LIMIT 8")]
        audit = [dict(row) for row in db.execute("SELECT id,created_at,action,detail FROM audit_log ORDER BY id DESC LIMIT 12")]
        dlq = [dict(row) for row in db.execute("SELECT id,created_at,record_key,reason,status FROM dlq ORDER BY id DESC LIMIT 12")]
        record_count = db.execute("SELECT COUNT(*) FROM records").fetchone()[0]
    items = [{**item, "before": masked_payload(item["before"]), "after": masked_payload(item["after"])} for item in items]
    return jsonify({"summary": counts(items), "record_count": record_count, "items": items,
                    "plans": plans, "backups": backups, "audit": audit, "dlq": dlq, "mask_pii": True})


@app.post("/api/dry-run")
def dry_run():
    with connect() as db:
        items = compare(db)
        cur = db.execute("INSERT INTO plans(created_at,status,items_json,source_count) VALUES (?,?,?,?)",
                         (now(), "ready", canonical(items), len([x for x in items if x["status"] != "missing"])))
        plan_id = cur.lastrowid
        db.execute("INSERT INTO audit_log(created_at,action,detail) VALUES (?,?,?)",
                   (now(), "dry_run", f"Plan #{plan_id}: {len(items)}件を比較しました。"))
    safe_items = [{**item, "before": masked_payload(item["before"]), "after": masked_payload(item["after"])} for item in items]
    return jsonify({"plan_id": plan_id, "summary": counts(items), "items": safe_items})


@app.post("/api/incoming")
def update_incoming():
    body = request.get_json(silent=True)
    records = body.get("records") if isinstance(body, dict) else body
    if not isinstance(records, list) or not records:
        return jsonify(error="JSONは {\"records\":[{\"key\":\"...\",\"payload\":{...}}]} の形式で指定してください。"), 400
    parsed = []
    seen = set()
    for entry in records:
        if not isinstance(entry, dict) or not isinstance(entry.get("key"), str) or not entry["key"].strip() or not isinstance(entry.get("payload"), dict):
            return jsonify(error="各レコードに文字列のkeyとオブジェクトのpayloadが必要です。"), 400
        key = entry["key"].strip()
        if len(key) > 160 or key in seen:
            return jsonify(error=f"IDが重複しているか長すぎます: {key[:80]}"), 400
        seen.add(key)
        parsed.append((key, canonical(entry["payload"])))
    with connect() as db:
        db.execute("DELETE FROM incoming")
        db.executemany("INSERT INTO incoming(record_key,payload_json) VALUES (?,?)", parsed)
        db.execute("INSERT INTO audit_log(created_at,action,detail) VALUES (?,?,?)", (now(), "source_imported", f"JSONから{len(parsed)}件を取り込みました。"))
    return jsonify({"ok": True, "count": len(parsed)})


@app.post("/api/plans/<int:plan_id>/execute")
def execute_plan(plan_id):
    with connect() as db:
        plan = db.execute("SELECT * FROM plans WHERE id=?", (plan_id,)).fetchone()
        if not plan:
            return jsonify(error="プランが見つかりません。"), 404
        if plan["status"] != "ready":
            return jsonify(error="このプランは実行済みか、実行できない状態です。再度Dry-Runしてください。"), 409
        items = json.loads(plan["items_json"])
        current = {r["record_key"]: r for r in db.execute("SELECT * FROM records")}
        stale = []
        for item in items:
            if item["status"] not in ("new", "update", "hash_mismatch"):
                continue
            row = current.get(item["key"])
            actual = row["payload_hash"] if row else None
            if actual != item["before_hash"]:
                stale.append(item["key"])
        if stale:
            db.execute("UPDATE plans SET status='stale' WHERE id=?", (plan_id,))
            for key in stale:
                db.execute("INSERT INTO dlq(created_at,record_key,reason) VALUES (?,?,?)", (now(), key, "Dry-Run後に対象データが変更されました。"))
            db.execute("INSERT INTO audit_log(created_at,action,detail) VALUES (?,?,?)", (now(), "preflight_blocked", f"Plan #{plan_id}: 変更を検知し実行を停止しました。"))
            return jsonify(error="Dry-Run後にデータが変わりました。事故防止のため停止しました。", stale_keys=stale), 409
        before = snapshot(db)
        before_id = db.execute("INSERT INTO backups(plan_id,kind,created_at,records_json) VALUES (?,?,?,?)", (plan_id, "before", now(), canonical(before))).lastrowid
        applied = 0
        for item in items:
            if item["status"] in ("new", "update", "hash_mismatch"):
                db.execute("INSERT INTO records(record_key,payload_json,payload_hash,updated_at) VALUES (?,?,?,?) ON CONFLICT(record_key) DO UPDATE SET payload_json=excluded.payload_json,payload_hash=excluded.payload_hash,updated_at=excluded.updated_at",
                           (item["key"], canonical(item["after"]), item["after_hash"], now()))
                applied += 1
        after = snapshot(db)
        after_id = db.execute("INSERT INTO backups(plan_id,kind,created_at,records_json) VALUES (?,?,?,?)", (plan_id, "after", now(), canonical(after))).lastrowid
        db.execute("UPDATE plans SET status='applied' WHERE id=?", (plan_id,))
        db.execute("INSERT INTO audit_log(created_at,action,detail) VALUES (?,?,?)", (now(), "plan_applied", f"Plan #{plan_id}: {applied}件を反映、Before #{before_id} / After #{after_id} を保全しました。"))
    return jsonify({"ok": True, "applied": applied, "before_backup_id": before_id, "after_backup_id": after_id})


@app.post("/api/backups/<int:backup_id>/restore")
def restore_backup(backup_id):
    with connect() as db:
        backup = db.execute("SELECT * FROM backups WHERE id=?", (backup_id,)).fetchone()
        if not backup:
            return jsonify(error="バックアップが見つかりません。"), 404
        data = json.loads(backup["records_json"])
        current = snapshot(db)
        reverse = db.execute("INSERT INTO backups(plan_id,kind,created_at,records_json) VALUES (?,?,?,?)", (backup["plan_id"], "before_restore", now(), canonical(current))).lastrowid
        db.execute("DELETE FROM records")
        for row in data:
            db.execute("INSERT INTO records VALUES (?,?,?,?)", (row["key"], canonical(row["payload"]), row["stored_hash"], now()))
        db.execute("INSERT INTO audit_log(created_at,action,detail) VALUES (?,?,?)", (now(), "backup_restored", f"Backup #{backup_id} を復元しました。復元直前の状態はBackup #{reverse}に保全しました。"))
    return jsonify({"ok": True, "restored_backup_id": backup_id, "safety_backup_id": reverse})


@app.post("/api/dlq/<int:item_id>/retry")
def retry_dlq(item_id):
    with connect() as db:
        row = db.execute("SELECT * FROM dlq WHERE id=?", (item_id,)).fetchone()
        if not row:
            return jsonify(error="DLQ項目が見つかりません。"), 404
        if row["status"] != "open":
            return jsonify(error="この項目は再送済みです。"), 409
        items = compare(db)
        plan_id = db.execute("INSERT INTO plans(created_at,status,items_json,source_count) VALUES (?,?,?,?)", (now(), "ready", canonical(items), len([x for x in items if x["status"] != "missing"]))).lastrowid
        db.execute("UPDATE dlq SET status='retry_planned' WHERE id=?", (item_id,))
        db.execute("INSERT INTO audit_log(created_at,action,detail) VALUES (?,?,?)", (now(), "dlq_revalidated", f"{row['record_key']} を再検証し、Plan #{plan_id} を作成しました。"))
    return jsonify({"ok": True, "plan_id": plan_id, "summary": counts(items), "message": "再検証が完了しました。新しい差分を確認してから反映してください。"})


@app.get("/api/export")
def export_data():
    with connect() as db:
        records = snapshot(db)
    for row in records:
        row["payload"] = masked_payload(row["payload"])
    return jsonify({"records": records, "exported_at": now(), "pii_masked": True})


@app.errorhandler(413)
def too_large(_error):
    return jsonify(error="リクエストが大きすぎます。2MB以内にしてください。"), 413


if __name__ == "__main__":
    init_db()
    app.run(host="127.0.0.1", port=int(os.environ.get("PORT", "8000")), debug=False)
else:
    init_db()
