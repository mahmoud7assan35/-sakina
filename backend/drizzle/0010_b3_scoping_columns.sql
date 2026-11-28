ALTER TABLE `assessments` ADD COLUMN `user_id` integer;
--> statement-breakpoint
ALTER TABLE `image_analyses` ADD COLUMN `user_id` integer;
--> statement-breakpoint
ALTER TABLE `chat_messages` ADD COLUMN `user_id` integer;
--> statement-breakpoint
ALTER TABLE `sessions` ADD COLUMN `patient_id` integer;
--> statement-breakpoint
CREATE INDEX `assessments_user_id_idx` ON `assessments` (`user_id`);
--> statement-breakpoint
CREATE INDEX `image_analyses_user_id_idx` ON `image_analyses` (`user_id`);
--> statement-breakpoint
CREATE INDEX `chat_messages_user_id_idx` ON `chat_messages` (`user_id`);
--> statement-breakpoint
CREATE INDEX `sessions_patient_id_idx` ON `sessions` (`patient_id`);
