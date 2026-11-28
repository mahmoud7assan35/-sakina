-- Online presence (Mahmoud, 2026-11-28): last heartbeat from the app.
ALTER TABLE users ADD COLUMN last_seen_at TEXT;
