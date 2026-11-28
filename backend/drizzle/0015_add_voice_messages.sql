-- Voice notes in direct doctor–patient chat (Mahmoud, 2026-11-28).
-- Audio is stored inline as raw base64 (like manual images — no R2 yet).
ALTER TABLE direct_messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'text';
ALTER TABLE direct_messages ADD COLUMN audio_data TEXT;
ALTER TABLE direct_messages ADD COLUMN audio_mime TEXT;
ALTER TABLE direct_messages ADD COLUMN audio_duration_sec INTEGER;
