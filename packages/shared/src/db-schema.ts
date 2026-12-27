export const APP_SCHEMA_MIGRATION_SQL = `
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'users_plan_tier_check'
  ) THEN
    ALTER TABLE users DROP CONSTRAINT users_plan_tier_check;
  END IF;
END $$;

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS firebase_uid TEXT UNIQUE,
  ADD COLUMN IF NOT EXISTS extra_seats INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS paystack_customer_code TEXT,
  ADD COLUMN IF NOT EXISTS paystack_subscription_code TEXT,
  ADD COLUMN IF NOT EXISTS paystack_email_token TEXT,
  ADD COLUMN IF NOT EXISTS bachs_customer_id TEXT,
  ADD COLUMN IF NOT EXISTS bachs_subscription_id TEXT,
  ADD COLUMN IF NOT EXISTS subscription_status TEXT NOT NULL DEFAULT 'inactive',
  ADD COLUMN IF NOT EXISTS current_period_end TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS valid_infringement_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS repeat_infringer_flagged_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS suspension_reason TEXT;

ALTER TABLE users
  ADD CONSTRAINT users_plan_tier_check CHECK (plan_tier IN ('free', 'starter', 'pro'));

CREATE TABLE IF NOT EXISTS teams (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  owner_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  brand_kit JSONB NOT NULL DEFAULT '{
    "fontName": "Inter",
    "fontSize": 64,
    "primaryHex": "#C8F542",
    "secondaryHex": "#FFFFFF",
    "outlineHex": "#000000",
    "marginV": 340,
    "wordsPerLine": 4,
    "voiceSamples": [],
    "logoR2Key": null,
    "logoPosition": "top_right",
    "logoScale": 0.14,
    "logoOpacity": 0.9,
    "customStyles": []
  }'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS team_members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'editor' CHECK (role IN ('owner', 'editor', 'viewer')),
  monthly_credit_cap INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(team_id, user_id)
);

CREATE TABLE IF NOT EXISTS team_invites (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'editor' CHECK (role IN ('editor', 'viewer')),
  invited_by UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token TEXT UNIQUE NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'revoked')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE projects
  ADD COLUMN IF NOT EXISTS team_id UUID REFERENCES teams(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS source_type TEXT NOT NULL DEFAULT 'upload',
  ADD COLUMN IF NOT EXISTS source_url TEXT,
  ADD COLUMN IF NOT EXISTS fps NUMERIC(8, 3) DEFAULT 30,
  ADD COLUMN IF NOT EXISTS analysis_credits_charged INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS analysis_charged_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS edit_timeline JSONB,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS progress_percent INTEGER,
  ADD COLUMN IF NOT EXISTS progress_label TEXT,
  ADD COLUMN IF NOT EXISTS pipeline_run_id TEXT,
  ADD COLUMN IF NOT EXISTS stage_started_at TIMESTAMPTZ;

UPDATE projects SET updated_at = created_at WHERE updated_at IS NULL;
ALTER TABLE projects ALTER COLUMN updated_at SET DEFAULT NOW();
ALTER TABLE projects ALTER COLUMN updated_at SET NOT NULL;

CREATE INDEX IF NOT EXISTS idx_projects_processing_heartbeat
  ON projects(status, updated_at)
  WHERE status IN ('ingesting', 'transcribing', 'analyzing');

ALTER TABLE clips
  ADD COLUMN IF NOT EXISTS edit_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS category TEXT;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'projects_lens_check'
  ) THEN
    ALTER TABLE projects DROP CONSTRAINT projects_lens_check;
  END IF;
END $$;

ALTER TABLE projects
  ALTER COLUMN lens SET DEFAULT 'auto';

ALTER TABLE projects
  ADD CONSTRAINT projects_lens_check CHECK (lens IN ('auto', 'actionable_tip', 'best_hook', 'contrarian_take', 'custom_prompt'));

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'clips_layout_mode_check'
  ) THEN
    ALTER TABLE clips DROP CONSTRAINT clips_layout_mode_check;
  END IF;
END $$;

ALTER TABLE clips
  ADD CONSTRAINT clips_layout_mode_check CHECK (layout_mode IN ('crop_9_16', 'fit_blur', 'split_screen'));

ALTER TABLE transcripts
  ADD COLUMN IF NOT EXISTS timing_granularity TEXT NOT NULL DEFAULT 'word';

CREATE TABLE IF NOT EXISTS credit_ledger (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  team_id UUID REFERENCES teams(id) ON DELETE SET NULL,
  project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
  amount INTEGER NOT NULL,
  reason TEXT NOT NULL,
  period_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_credit_ledger_user_period ON credit_ledger(user_id, period_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_credit_ledger_team_period ON credit_ledger(team_id, period_key, created_at DESC);

CREATE TABLE IF NOT EXISTS export_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  team_id UUID REFERENCES teams(id) ON DELETE SET NULL,
  project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
  clip_id UUID REFERENCES clips(id) ON DELETE SET NULL,
  resolution TEXT NOT NULL,
  aspect_ratio TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_export_events_user_created ON export_events(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_projects_team_created ON projects(team_id, created_at DESC);

CREATE TABLE IF NOT EXISTS rights_confirmations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
  source_type TEXT NOT NULL CHECK (source_type IN ('upload', 'link')),
  source_url TEXT,
  checkbox_text_version TEXT NOT NULL,
  checkbox_text TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_rights_confirmations_user_type_created
  ON rights_confirmations(user_id, source_type, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_rights_confirmations_project
  ON rights_confirmations(project_id);

CREATE TABLE IF NOT EXISTS content_reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
  reported_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  reporter_name TEXT NOT NULL,
  reporter_email TEXT NOT NULL,
  content_reference TEXT NOT NULL,
  rights_claim TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'valid_removed', 'dismissed')),
  admin_notes TEXT,
  resolved_by UUID REFERENCES users(id) ON DELETE SET NULL,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_content_reports_status_created
  ON content_reports(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_content_reports_reported_user
  ON content_reports(reported_user_id);

CREATE TABLE IF NOT EXISTS billing_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider TEXT NOT NULL DEFAULT 'paystack',
  event_key TEXT UNIQUE NOT NULL,
  event_type TEXT NOT NULL,
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  plan_tier TEXT,
  amount_kobo INTEGER,
  currency TEXT DEFAULT 'NGN',
  reference TEXT,
  subscription_code TEXT,
  raw_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_billing_events_user_created
  ON billing_events(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS founder_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  sender_name TEXT NOT NULL,
  sender_email TEXT NOT NULL,
  subject TEXT,
  message TEXT NOT NULL,
  source_page TEXT,
  status TEXT NOT NULL DEFAULT 'unread' CHECK (status IN ('unread', 'read', 'replied', 'archived')),
  admin_notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_founder_messages_status_created
  ON founder_messages(status, created_at DESC);

CREATE TABLE IF NOT EXISTS pipeline_stage_timings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
  pipeline_run_id TEXT,
  stage TEXT NOT NULL CHECK (stage IN ('ingesting', 'transcribing', 'analyzing')),
  video_duration_sec NUMERIC(10, 2),
  queue_wait_ms INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL,
  outcome TEXT NOT NULL DEFAULT 'completed' CHECK (outcome IN ('completed', 'failed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pipeline_stage_timings_stage_created
  ON pipeline_stage_timings(stage, outcome, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pipeline_stage_timings_stage_duration
  ON pipeline_stage_timings(stage, outcome, video_duration_sec);
`;
