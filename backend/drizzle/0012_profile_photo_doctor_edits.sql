-- Profile photo + doctor edit/delete (Mahmoud, 2026-11-26):
-- users.photo stores the profile picture inline as a data URI (client
-- downscales it), same approach as manual image analyses — no R2 yet.
-- New actions setProfilePhoto / deleteProfilePhoto / updateProfile /
-- updateSlot / updateSessionNote / deleteSessionNote / deleteAnalysisReply
-- are implemented in src/actions.ts; replyToAnalysis and getAnalysisImage
-- also accept `id` (mirror contract) in addition to `analysisId`.
ALTER TABLE `users` ADD COLUMN `photo` text;
