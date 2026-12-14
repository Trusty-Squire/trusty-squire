CREATE TABLE "PlaybookRecord" (
    "id" TEXT NOT NULL,
    "domain" TEXT NOT NULL,
    "verb" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "notes" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "allowed_origins" TEXT[],
    "status" TEXT NOT NULL DEFAULT 'active',
    "runs_succeeded" INTEGER NOT NULL DEFAULT 0,
    "runs_failed" INTEGER NOT NULL DEFAULT 0,
    "consecutive_failures" INTEGER NOT NULL DEFAULT 0,
    "signature" TEXT NOT NULL,
    "signed_by" TEXT NOT NULL,
    "signed_at" TIMESTAMP(3) NOT NULL,
    "account_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PlaybookRecord_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "PlaybookOutcomeRecord" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "run_id" TEXT NOT NULL,
    "playbook_id" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PlaybookOutcomeRecord_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "PlaybookRecord_account_id_created_at_idx" ON "PlaybookRecord"("account_id", "created_at");
CREATE UNIQUE INDEX "PlaybookRecord_domain_verb_version_key" ON "PlaybookRecord"("domain", "verb", "version");
CREATE UNIQUE INDEX "PlaybookOutcomeRecord_account_id_run_id_key" ON "PlaybookOutcomeRecord"("account_id","run_id");
CREATE INDEX "PlaybookOutcomeRecord_playbook_id_created_at_idx" ON "PlaybookOutcomeRecord"("playbook_id", "created_at");
ALTER TABLE "PlaybookOutcomeRecord" ADD CONSTRAINT "PlaybookOutcomeRecord_playbook_id_fkey" FOREIGN KEY ("playbook_id") REFERENCES "PlaybookRecord"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE UNIQUE INDEX "PlaybookRecord_one_active" ON "PlaybookRecord"("domain","verb") WHERE "status" = 'active';
