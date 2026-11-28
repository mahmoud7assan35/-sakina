-- Tappable notifications + notify the doctor about literally everything
-- the patient does (Mahmoud, 2026-11-26): notifications now carry who did
-- it (patient_id) and what to open on tap (ref_type/ref_id), and new
-- notifications were added for patient session cancel/done, call
-- decline/end, journal delete, and profile name/photo changes.
ALTER TABLE `notifications` ADD COLUMN `patient_id` integer;
ALTER TABLE `notifications` ADD COLUMN `ref_type` text;
ALTER TABLE `notifications` ADD COLUMN `ref_id` integer;
