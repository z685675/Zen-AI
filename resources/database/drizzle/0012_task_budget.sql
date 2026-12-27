CREATE TABLE root_task_budgets (
 owner_key TEXT NOT NULL, session_id TEXT NOT NULL, root_task_id TEXT NOT NULL,
 native_aliases TEXT NOT NULL DEFAULT '[]',
 status TEXT NOT NULL CHECK(status IN ('active','stopped')), deadline_at INTEGER NOT NULL,
 image_limit INTEGER NOT NULL DEFAULT 4, reserved_count INTEGER NOT NULL DEFAULT 0,
 revision INTEGER NOT NULL DEFAULT 0, CHECK(reserved_count BETWEEN 0 AND image_limit),
 PRIMARY KEY(owner_key,session_id,root_task_id)
);
--> statement-breakpoint
CREATE TABLE image_submissions (
 owner_key TEXT NOT NULL, session_id TEXT NOT NULL, root_task_id TEXT NOT NULL,
 submission_id TEXT NOT NULL, operation_key TEXT NOT NULL, fingerprint TEXT NOT NULL,
 count INTEGER NOT NULL CHECK(count=1), phase TEXT NOT NULL,
 claim TEXT UNIQUE, owner_node TEXT, model TEXT NOT NULL, updated_at INTEGER NOT NULL,
 PRIMARY KEY(owner_key,submission_id),
 FOREIGN KEY(owner_key,session_id,root_task_id) REFERENCES root_task_budgets(owner_key,session_id,root_task_id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX image_operation ON image_submissions(owner_key,session_id,root_task_id,operation_key);
--> statement-breakpoint
CREATE TABLE image_grants (
 owner_key TEXT NOT NULL, session_id TEXT NOT NULL, root_task_id TEXT NOT NULL,
 approval_id TEXT PRIMARY KEY NOT NULL, revision INTEGER NOT NULL, delta INTEGER NOT NULL,
 decision TEXT NOT NULL, consumed_at INTEGER NOT NULL,
 FOREIGN KEY(owner_key,session_id,root_task_id) REFERENCES root_task_budgets(owner_key,session_id,root_task_id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX image_approval_revision ON image_grants(owner_key,session_id,root_task_id,revision);
