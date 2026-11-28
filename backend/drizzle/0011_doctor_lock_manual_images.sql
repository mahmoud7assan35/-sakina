ALTER TABLE `image_analyses` ADD COLUMN `image_data` text;
--> statement-breakpoint
ALTER TABLE `image_analyses` ADD COLUMN `mime_type` text;
--> statement-breakpoint
ALTER TABLE `image_analyses` ADD COLUMN `status` text DEFAULT 'pending' NOT NULL;
--> statement-breakpoint
CREATE TABLE `allowed_doctors` (`email` text PRIMARY KEY NOT NULL);
--> statement-breakpoint
INSERT INTO `allowed_doctors` (`email`) VALUES ('asmaa2027@gmail.com');
