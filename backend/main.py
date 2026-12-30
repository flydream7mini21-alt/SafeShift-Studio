"""FastAPI service and production static-file host for SafeShift Studio."""
from __future__ import annotations

import hashlib
import json
import os
import secrets
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path

from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

ROOT = Path(__file__).resolve().parent.parent
DB_PATH = Path(os.environ.get("SAFESHIFT_DB", ROOT / "safeshift_ops.sqlite3"))
DIST = ROOT / "frontend" / "dist"

app = FastAPI(title="SafeShift Studio API", version="0.2.0")
app.add_middleware(CORSMiddleware, allow_origins=["http://localhost:5173", "http://127.0.0.1:5173"], allow_credentials=False, allow_methods=["GET", "POST"], allow_headers=["Content-Type", "X-Demo-Role"])


class IncomingRecord(BaseModel):
    key: str = Field(min_length=1, max_length=160)
    payload: dict


class IncomingBatch(BaseModel):
    records: list[IncomingRecord] = Field(min_length=1, max_length=10000)


class ProxyGrantRequest(BaseModel):
    node_key: str = Field(min_length=1, max_length=40)
    reason: str = Field(min_length=4, max_length=240)
    minutes: int = Field(ge=30, le=120)


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def canonical(value) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def digest(value) -> str:
    return hashlib.sha256(canonical(value).encode("utf-8")).hexdigest()


@contextmanager
def connect():
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(DB_PATH, timeout=5)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys=ON")
    try:
        yield db
        db.commit()
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()


def init_db():
    with connect() as db:
        db.executescript("""
        CREATE TABLE IF NOT EXISTS records(record_key TEXT PRIMARY KEY,payload_json TEXT NOT NULL,payload_hash TEXT NOT NULL,updated_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS incoming(record_key TEXT PRIMARY KEY,payload_json TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS plans(id INTEGER PRIMARY KEY AUTOINCREMENT,created_at TEXT NOT NULL,status TEXT NOT NULL,items_json TEXT NOT NULL,source_count INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS backups(id INTEGER PRIMARY KEY AUTOINCREMENT,plan_id INTEGER,kind TEXT NOT NULL,created_at TEXT NOT NULL,records_json TEXT NOT NULL,FOREIGN KEY(plan_id) REFERENCES plans(id));
        CREATE TABLE IF NOT EXISTS audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT,created_at TEXT NOT NULL,action TEXT NOT NULL,detail TEXT NOT NULL,actor TEXT NOT NULL DEFAULT 'system',target_key TEXT,before_json TEXT,after_json TEXT);
        CREATE TABLE IF NOT EXISTS dlq(id INTEGER PRIMARY KEY AUTOINCREMENT,created_at TEXT NOT NULL,record_key TEXT NOT NULL,reason TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'open');
        CREATE TABLE IF NOT EXISTS proxy_grants(id INTEGER PRIMARY KEY AUTOINCREMENT,token_hash TEXT NOT NULL,node_key TEXT NOT NULL,reason TEXT NOT NULL,created_at TEXT NOT NULL,expires_at TEXT NOT NULL,revoked_at TEXT,actor TEXT NOT NULL);
        """)
        existing_columns = {row["name"] for row in db.execute("PRAGMA table_info(audit_log)")}
        for name, definition in (("actor", "TEXT NOT NULL DEFAULT 'system'"), ("target_key", "TEXT"), ("before_json", "TEXT"), ("after_json", "TEXT")):
            if name not in existing_columns:
                db.execute(f"ALTER TABLE audit_log ADD COLUMN {name} {definition}")
        if db.execute("SELECT COUNT(*) FROM records").fetchone()[0] == 0:
            target = [
                ("usr_1001", {"name": "佐藤 花子", "email": "hanako@example.test", "plan": "standard", "status": "active"}),
                ("usr_1002", {"name": "鈴木 陸", "email": "riku@example.test", "plan": "basic", "status": "active"}),
                ("usr_1004", {"name": "高橋 葵", "email": "aoi@example.test", "plan": "standard", "status": "active"}),
                ("usr_1005", {"name": "小林 蓮", "email": "ren@example.test", "plan": "pro", "status": "active"}),
            ]
            for key, payload in target:
                db.execute("INSERT INTO records VALUES(?,?,?,?)", (key, canonical(payload), "f" * 64 if key == "usr_1005" else digest(payload), now()))
            source = [
                ("usr_1001", {"name": "佐藤 花子", "email": "hanako@example.test", "plan": "standard", "status": "active"}),
                ("usr_1002", {"name": "鈴木 陸", "email": "riku@example.test", "plan": "premium", "status": "active"}),
                ("usr_1003", {"name": "田中 美咲", "email": "misaki@example.test", "plan": "basic", "status": "active"}),
                ("usr_1005", {"name": "小林 蓮", "email": "ren@example.test", "plan": "pro", "status": "active"}),
            ]
            db.executemany("INSERT INTO incoming VALUES(?,?)", [(k, canonical(v)) for k, v in source])
            db.execute("INSERT INTO audit_log(created_at,action,detail) VALUES(?,?,?)", (now(), "workspace_initialized", "サンプルデータを初期化しました。"))
        if not db.execute("SELECT 1 FROM audit_log WHERE action='demo_story_handoff'").fetchone():
            db.execute("INSERT INTO audit_log(created_at,action,detail,actor,target_key,before_json,after_json) VALUES(?,?,?,?,?,?,?)",
                       (now(), "demo_story_handoff", "サンプル: 工程Bの確認作業を30分の代理パスで引き継ぎました。", "demo_admin", "node-B", canonical({"role": "viewer"}), canonical({"role": "proxy", "ttl_minutes": 30})))
            db.execute("INSERT INTO audit_log(created_at,action,detail,actor,target_key,before_json,after_json) VALUES(?,?,?,?,?,?,?)",
                       (now(), "demo_story_restore", "サンプル: 反映後にBeforeスナップショットへ復元しました。", "demo_admin", "usr_1002", canonical({"plan": "basic"}), canonical({"plan": "standard"})))
            db.execute("INSERT INTO audit_log(created_at,action,detail,actor,target_key,before_json,after_json) VALUES(?,?,?,?,?,?,?)",
                       (now(), "demo_story_hash", "サンプル: ハッシュ不一致を検知し、反映前レビューへ保留しました。", "system", "usr_1005", canonical({"stored_hash": "ffffffff…ffff"}), canonical({"computed_hash": "mismatch"})))


def mask_value(key: str, value):
    if value is None or not any(part in key.lower() for part in ("email", "mail", "phone", "tel", "address", "name", "氏名", "電話", "住所")):
        return value
    text = str(value)
    if "@" in text:
        left, _, domain = text.partition("@")
        return (left[:1] + "***@" + domain) if left else "***@" + domain
    return text if len(text) < 3 else text[:1] + "＊" * min(len(text) - 2, 5) + text[-1:]


def mask(payload):
    if isinstance(payload, dict):
        return {key: mask(value) if isinstance(value, (dict, list)) else mask_value(key, value) for key, value in payload.items()}
    if isinstance(payload, list):
        return [mask(value) for value in payload]
    return payload


def snapshot(db):
    return [dict(key=row["record_key"], payload=json.loads(row["payload_json"]), stored_hash=row["payload_hash"], updated_at=row["updated_at"]) for row in db.execute("SELECT * FROM records ORDER BY record_key")]


def compare(db):
    source = {r["record_key"]: json.loads(r["payload_json"]) for r in db.execute("SELECT * FROM incoming")}
    target = {r["record_key"]: r for r in db.execute("SELECT * FROM records")}
    items = []
    for key, after in source.items():
        row = target.get(key)
        before = json.loads(row["payload_json"]) if row else None
        before_hash = row["payload_hash"] if row else None
        status = "new" if row is None else "hash_mismatch" if digest(before) != before_hash else "unchanged" if canonical(before) == canonical(after) else "update"
        items.append(dict(key=key, status=status, before=before, after=after, before_hash=before_hash,
                          before_computed_hash=digest(before) if before is not None else None, after_hash=digest(after)))
    for key, row in target.items():
        if key not in source:
            before = json.loads(row["payload_json"])
            items.append(dict(key=key, status="missing", before=before, after=None, before_hash=row["payload_hash"], before_computed_hash=digest(before), after_hash=None))
    order = {"hash_mismatch": 0, "new": 1, "update": 2, "missing": 3, "unchanged": 4}
    return sorted(items, key=lambda item: (order[item["status"]], item["key"]))


def count_items(items):
    return {key: sum(item["status"] == key for item in items) for key in ("new", "update", "missing", "hash_mismatch", "unchanged")}


def public_items(items):
    return [{**item, "before": mask(item["before"]), "after": mask(item["after"])} for item in items]


def require_demo_admin(x_demo_role: str = Header(default="viewer", alias="X-Demo-Role")) -> str:
    if x_demo_role != "admin":
        raise HTTPException(403, "この操作にはデモ管理者ロールが必要です。")
    return "demo_admin"


def require_editor(x_demo_role: str = Header(default="viewer", alias="X-Demo-Role"),
                   x_proxy_token: str | None = Header(default=None, alias="X-Proxy-Token")) -> str:
    if x_demo_role == "admin":
        return "demo_admin"
    if x_demo_role != "proxy" or not x_proxy_token:
        raise HTTPException(403, "閲覧ロールでは実行できません。代理パスを発行してください。")
    token_hash = hashlib.sha256(x_proxy_token.encode()).hexdigest()
    with connect() as db:
        grant = db.execute("SELECT * FROM proxy_grants WHERE token_hash=? AND revoked_at IS NULL ORDER BY id DESC LIMIT 1", (token_hash,)).fetchone()
    if not grant:
        raise HTTPException(403, "代理パスが無効です。")
    if datetime.fromisoformat(grant["expires_at"]) <= datetime.now(timezone.utc):
        raise HTTPException(403, "代理パスの期限が切れています。403でブロックしました。")
    return f"proxy:{grant['id']}"


def audit(db, action: str, detail: str, actor: str, target_key: str | None = None, before=None, after=None):
    db.execute("INSERT INTO audit_log(created_at,action,detail,actor,target_key,before_json,after_json) VALUES(?,?,?,?,?,?,?)",
               (now(), action, detail, actor, target_key, canonical(before) if before is not None else None, canonical(after) if after is not None else None))


init_db()


@app.get("/api/health")
def health():
    return {"status": "ok", "service": "safeshift-api"}


@app.get("/api/state")
def get_state():
    with connect() as db:
        items = compare(db)
        plans = [dict(row) for row in db.execute("SELECT id,created_at,status,source_count FROM plans ORDER BY id DESC LIMIT 8")]
        backups = [dict(row) for row in db.execute("SELECT id,plan_id,kind,created_at FROM backups ORDER BY id DESC LIMIT 8")]
        audit_rows = [dict(row) for row in db.execute("SELECT id,created_at,action,detail,actor,target_key,before_json,after_json FROM audit_log ORDER BY id DESC LIMIT 500")]
        dlq = [dict(row) for row in db.execute("SELECT id,created_at,record_key,reason,status FROM dlq ORDER BY id DESC LIMIT 12")]
        grants = [dict(row) for row in db.execute("SELECT id,node_key,reason,created_at,expires_at,actor FROM proxy_grants WHERE revoked_at IS NULL ORDER BY id DESC LIMIT 10")]
        record_count = db.execute("SELECT COUNT(*) FROM records").fetchone()[0]
    for row in audit_rows:
        row["before"] = mask(json.loads(row.pop("before_json"))) if row.get("before_json") else None
        row["after"] = mask(json.loads(row.pop("after_json"))) if row.get("after_json") else None
    return dict(summary=count_items(items), record_count=record_count, items=public_items(items), plans=plans, backups=backups, audit=audit_rows, dlq=dlq, grants=grants, mask_pii=True)


@app.post("/api/proxy-grants")
def create_proxy_grant(payload: ProxyGrantRequest, x_demo_role: str = Header(default="viewer", alias="X-Demo-Role")):
    if x_demo_role not in ("admin", "viewer"):
        raise HTTPException(403, "新しい代理パスは閲覧またはデモ管理者ロールから発行してください。")
    if payload.minutes not in (30, 120):
        raise HTTPException(400, "期限は30分または2時間を選んでください。")
    token = secrets.token_urlsafe(32)
    created = datetime.now(timezone.utc)
    expires = created + timedelta(minutes=payload.minutes)
    actor = "demo_admin" if x_demo_role == "admin" else "demo_viewer"
    with connect() as db:
        grant_id = db.execute("INSERT INTO proxy_grants(token_hash,node_key,reason,created_at,expires_at,actor) VALUES(?,?,?,?,?,?)",
                              (hashlib.sha256(token.encode()).hexdigest(), payload.node_key, payload.reason, created.isoformat(timespec="seconds"), expires.isoformat(timespec="seconds"), actor)).lastrowid
        audit(db, "proxy_grant_issued", f"{payload.node_key} の代理パスを{payload.minutes}分発行しました。", actor, payload.node_key,
              {"role": x_demo_role}, {"role": "proxy", "expires_at": expires.isoformat(timespec="seconds"), "reason": payload.reason})
    return dict(id=grant_id, token=token, node_key=payload.node_key, reason=payload.reason,
                created_at=created.isoformat(timespec="seconds"), expires_at=expires.isoformat(timespec="seconds"), minutes=payload.minutes)


@app.post("/api/proxy-grants/{grant_id}/expire")
def expire_proxy_grant(grant_id: int, actor: str = Depends(require_editor)):
    with connect() as db:
        grant = db.execute("SELECT * FROM proxy_grants WHERE id=? AND revoked_at IS NULL", (grant_id,)).fetchone()
        if not grant:
            raise HTTPException(404, "代理パスが見つかりません。")
        if actor != "demo_admin" and actor != f"proxy:{grant_id}":
            raise HTTPException(403, "自分の代理パスだけ期限切れにできます。")
        old_expiry = grant["expires_at"]
        expired_at = now()
        db.execute("UPDATE proxy_grants SET expires_at=? WHERE id=?", (expired_at, grant_id))
        audit(db, "proxy_grant_expired_test", "期限切れテストを実行し、代理パスを失効させました。", actor, grant["node_key"],
              {"expires_at": old_expiry}, {"expires_at": expired_at, "expected_result": "403"})
    return dict(ok=True, grant_id=grant_id, expired_at=expired_at)


@app.post("/api/reset")
def reset_demo(actor: str = Depends(require_demo_admin)):
    target = [
        ("usr_1001", {"name": "佐藤 花子", "email": "hanako@example.test", "plan": "standard", "status": "active"}),
        ("usr_1002", {"name": "鈴木 陸", "email": "riku@example.test", "plan": "basic", "status": "active"}),
        ("usr_1004", {"name": "高橋 葵", "email": "aoi@example.test", "plan": "standard", "status": "active"}),
        ("usr_1005", {"name": "小林 蓮", "email": "ren@example.test", "plan": "pro", "status": "active"}),
    ]
    source = [
        ("usr_1001", {"name": "佐藤 花子", "email": "hanako@example.test", "plan": "standard", "status": "active"}),
        ("usr_1002", {"name": "鈴木 陸", "email": "riku@example.test", "plan": "premium", "status": "active"}),
        ("usr_1003", {"name": "田中 美咲", "email": "misaki@example.test", "plan": "basic", "status": "active"}),
        ("usr_1005", {"name": "小林 蓮", "email": "ren@example.test", "plan": "pro", "status": "active"}),
    ]
    with connect() as db:
        db.execute("BEGIN IMMEDIATE")
        safety_id = db.execute("INSERT INTO backups(plan_id,kind,created_at,records_json) VALUES(NULL,?,?,?)", ("before_demo_reset", now(), canonical(snapshot(db)))).lastrowid
        db.execute("DELETE FROM records")
        db.execute("DELETE FROM incoming")
        db.execute("UPDATE proxy_grants SET revoked_at=? WHERE revoked_at IS NULL", (now(),))
        for key, payload in target:
            db.execute("INSERT INTO records VALUES(?,?,?,?)", (key, canonical(payload), "f" * 64 if key == "usr_1005" else digest(payload), now()))
        db.executemany("INSERT INTO incoming VALUES(?,?)", [(key, canonical(payload)) for key, payload in source])
        audit(db, "demo_reset", f"デモの比較データを初期状態へ戻しました。直前のデータはBackup #{safety_id}へ保全しました。", actor,
              after={"safety_backup_id": safety_id, "record_count": len(target)})
    return {"ok": True, "safety_backup_id": safety_id}


@app.post("/api/incoming")
def import_incoming(batch: IncomingBatch, actor: str = Depends(require_editor)):
    keys = [entry.key.strip() for entry in batch.records]
    if any(not key for key in keys) or len(set(keys)) != len(keys):
        raise HTTPException(400, "レコードIDが空か重複しています。")
    with connect() as db:
        db.execute("DELETE FROM incoming")
        db.executemany("INSERT INTO incoming VALUES(?,?)", [(entry.key.strip(), canonical(entry.payload)) for entry in batch.records])
        audit(db, "source_imported", f"JSONから{len(batch.records)}件を取り込みました。", actor, after={"record_count": len(batch.records)})
    return {"ok": True, "count": len(batch.records)}


@app.post("/api/dry-run")
def dry_run(actor: str = Depends(require_editor)):
    with connect() as db:
        items = compare(db)
        plan_id = db.execute("INSERT INTO plans(created_at,status,items_json,source_count) VALUES(?,?,?,?)", (now(), "ready", canonical(items), sum(x["status"] != "missing" for x in items))).lastrowid
        audit(db, "dry_run", f"Plan #{plan_id}: {len(items)}件を比較しました。", actor, after=count_items(items))
    return dict(plan_id=plan_id, summary=count_items(items), items=public_items(items))


@app.post("/api/plans/{plan_id}/execute")
def execute_plan(plan_id: int, actor: str = Depends(require_editor)):
    stale = []
    with connect() as db:
        db.execute("BEGIN IMMEDIATE")
        plan = db.execute("SELECT * FROM plans WHERE id=?", (plan_id,)).fetchone()
        if not plan:
            raise HTTPException(404, "プランが見つかりません。")
        if plan["status"] != "ready":
            raise HTTPException(409, "このプランは実行できません。再度Dry-Runしてください。")
        items = json.loads(plan["items_json"])
        current = {r["record_key"]: r["payload_hash"] for r in db.execute("SELECT record_key,payload_hash FROM records")}
        stale = [x["key"] for x in items if x["status"] in ("new", "update", "hash_mismatch") and current.get(x["key"]) != x["before_hash"]]
        if stale:
            db.execute("UPDATE plans SET status='stale' WHERE id=?", (plan_id,))
            db.executemany("INSERT INTO dlq(created_at,record_key,reason) VALUES(?,?,?)", [(now(), key, "Dry-Run後に対象データが変更されました。") for key in stale])
            audit(db, "preflight_blocked", f"Plan #{plan_id}: 変更を検知し実行を停止しました。", actor, after={"stale_keys": stale})
        else:
            before = snapshot(db)
            before_id = db.execute("INSERT INTO backups(plan_id,kind,created_at,records_json) VALUES(?,?,?,?)", (plan_id, "before", now(), canonical(before))).lastrowid
            applied = 0
            for item in items:
                if item["status"] in ("new", "update", "hash_mismatch"):
                    db.execute("INSERT INTO records VALUES(?,?,?,?) ON CONFLICT(record_key) DO UPDATE SET payload_json=excluded.payload_json,payload_hash=excluded.payload_hash,updated_at=excluded.updated_at", (item["key"], canonical(item["after"]), item["after_hash"], now()))
                    applied += 1
                    audit(db, "record_applied", f"Plan #{plan_id}: {item['status']} のレコードを反映しました。", actor, item["key"], item["before"], item["after"])
            after_id = db.execute("INSERT INTO backups(plan_id,kind,created_at,records_json) VALUES(?,?,?,?)", (plan_id, "after", now(), canonical(snapshot(db)))).lastrowid
            db.execute("UPDATE plans SET status='applied' WHERE id=?", (plan_id,))
            audit(db, "plan_applied", f"Plan #{plan_id}: {applied}件を反映、Before #{before_id} / After #{after_id} を保全しました。", actor, after={"applied": applied, "before_backup_id": before_id, "after_backup_id": after_id})
    if stale:
        raise HTTPException(409, {"message": "Dry-Run後にデータが変わりました。安全のため停止しました。", "stale_keys": stale})
    return dict(ok=True, applied=applied, before_backup_id=before_id, after_backup_id=after_id)


@app.post("/api/backups/{backup_id}/restore")
def restore_backup(backup_id: int, actor: str = Depends(require_editor)):
    with connect() as db:
        db.execute("BEGIN IMMEDIATE")
        backup = db.execute("SELECT * FROM backups WHERE id=?", (backup_id,)).fetchone()
        if not backup:
            raise HTTPException(404, "バックアップが見つかりません。")
        data = json.loads(backup["records_json"])
        current = snapshot(db)
        safety_id = db.execute("INSERT INTO backups(plan_id,kind,created_at,records_json) VALUES(?,?,?,?)", (backup["plan_id"], "before_restore", now(), canonical(current))).lastrowid
        db.execute("DELETE FROM records")
        db.executemany("INSERT INTO records VALUES(?,?,?,?)", [(row["key"], canonical(row["payload"]), row["stored_hash"], now()) for row in data])
        current_map = {row["key"]: row["payload"] for row in current}
        restored_map = {row["key"]: row["payload"] for row in data}
        for key in sorted(set(current_map) | set(restored_map)):
            before, after = current_map.get(key), restored_map.get(key)
            if canonical(before) != canonical(after):
                audit(db, "record_restored", f"Backup #{backup_id} からレコードを復元しました。", actor, key, before, after)
        audit(db, "backup_restored", f"Backup #{backup_id} を復元しました。復元直前の状態はBackup #{safety_id}に保全しました。", actor, after={"restored_backup_id": backup_id, "safety_backup_id": safety_id})
    return dict(ok=True, restored_backup_id=backup_id, safety_backup_id=safety_id)


@app.post("/api/dlq/{item_id}/retry")
def retry_dlq(item_id: int, actor: str = Depends(require_editor)):
    with connect() as db:
        row = db.execute("SELECT * FROM dlq WHERE id=?", (item_id,)).fetchone()
        if not row:
            raise HTTPException(404, "DLQ項目が見つかりません。")
        if row["status"] != "open":
            raise HTTPException(409, "この項目は再確認済みです。")
        items = compare(db)
        plan_id = db.execute("INSERT INTO plans(created_at,status,items_json,source_count) VALUES(?,?,?,?)", (now(), "ready", canonical(items), sum(x["status"] != "missing" for x in items))).lastrowid
        db.execute("UPDATE dlq SET status='retry_planned' WHERE id=?", (item_id,))
        audit(db, "dlq_revalidated", f"{row['record_key']} を再検証し、Plan #{plan_id} を作成しました。", actor, row["record_key"], after=count_items(items))
    return dict(ok=True, plan_id=plan_id, summary=count_items(items), message="再検証が完了しました。新しい差分を確認してから反映してください。")


@app.get("/api/export")
def export_data():
    with connect() as db:
        records = snapshot(db)
    for record in records:
        record["payload"] = mask(record["payload"])
    return dict(records=records, exported_at=now(), pii_masked=True)


@app.get("/{path:path}", include_in_schema=False)
def serve_frontend(path: str):
    candidate = (DIST / path).resolve()
    if path and candidate.is_relative_to(DIST.resolve()) and candidate.is_file():
        return FileResponse(candidate)
    index = DIST / "studio.html"
    if index.is_file():
        return FileResponse(index)
    raise HTTPException(404, "Frontend build not found. Run npm run build in frontend/.")


if DIST.is_dir():
    app.mount("/assets", StaticFiles(directory=DIST / "assets"), name="assets")
