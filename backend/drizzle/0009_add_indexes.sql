CREATE INDEX `call_signals_call_id_idx` ON `call_signals` (`call_id`);
--> statement-breakpoint
CREATE INDEX `direct_messages_sender_idx` ON `direct_messages` (`sender_id`);
--> statement-breakpoint
CREATE INDEX `direct_messages_receiver_idx` ON `direct_messages` (`receiver_id`);
--> statement-breakpoint
CREATE INDEX `mood_logs_user_date_idx` ON `mood_logs` (`user_id`, `date`);
--> statement-breakpoint
CREATE INDEX `notifications_target_role_idx` ON `notifications` (`target_role`);
--> statement-breakpoint
CREATE INDEX `sessions_status_idx` ON `sessions` (`status`);
--> statement-breakpoint
CREATE INDEX `chat_messages_created_idx` ON `chat_messages` (`created_at`);
