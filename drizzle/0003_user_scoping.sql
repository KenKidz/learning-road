ALTER TABLE "courses" ADD COLUMN "user_id" integer;--> statement-breakpoint
ALTER TABLE "interview_checklist" ADD COLUMN "user_id" integer;--> statement-breakpoint
ALTER TABLE "interview_topics" ADD COLUMN "user_id" integer;--> statement-breakpoint
ALTER TABLE "job_applications" ADD COLUMN "user_id" integer;--> statement-breakpoint
ALTER TABLE "learning_notes" ADD COLUMN "user_id" integer;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "user_id" integer;--> statement-breakpoint
ALTER TABLE "study_sessions" ADD COLUMN "user_id" integer;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "user_id" integer;--> statement-breakpoint
ALTER TABLE "user_settings" ADD COLUMN "user_id" integer;--> statement-breakpoint
ALTER TABLE "courses" ADD CONSTRAINT "courses_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "interview_checklist" ADD CONSTRAINT "interview_checklist_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "interview_topics" ADD CONSTRAINT "interview_topics_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_applications" ADD CONSTRAINT "job_applications_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "learning_notes" ADD CONSTRAINT "learning_notes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "study_sessions" ADD CONSTRAINT "study_sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_settings" ADD CONSTRAINT "user_settings_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_courses_user" ON "courses" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_interview_checklist_user" ON "interview_checklist" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_interview_topics_user" ON "interview_topics" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_job_applications_user" ON "job_applications" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_learning_notes_user" ON "learning_notes" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_projects_user" ON "projects" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_study_sessions_user" ON "study_sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_tasks_user" ON "tasks" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_user_settings_user" ON "user_settings" USING btree ("user_id");