CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT UNIQUE NOT NULL,
  firebase_uid TEXT UNIQUE,
  plan_tier TEXT NOT NULL DEFAULT 'free' CHECK (plan_tier IN ('free', 'starter', 'pro')),
  extra_seats INTEGER NOT NULL DEFAULT 0,
  monthly_sec_used INTEGER NOT NULL DEFAULT 0,
  paystack_customer_code TEXT,
  paystack_subscription_code TEXT,
  paystack_email_token TEXT,
  bachs_customer_id TEXT,
  bachs_subscription_id TEXT,
  subscription_status TEXT NOT NULL DEFAULT 'inactive',
  current_period_end TIMESTAMPTZ,
  valid_infringement_count INTEGER NOT NULL DEFAULT 0,
  repeat_infringer_flagged_at TIMESTAMPTZ,
  suspended_at TIMESTAMPTZ,
  suspension_reason TEXT,
  brand_kit JSONB NOT NULL DEFAULT '{
    "fontName": "Inter",
    "fontSize": 64,
    "primaryHex": "#C8F542",
    "secondaryHex": "#FFFFFF",
    "outlineHex": "#000000",
    "marginV": 340,
    "wordsPerLine": 4,
    "voiceSamples": []
  }'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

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

CREATE TABLE IF NOT EXISTS projects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  team_id UUID REFERENCES teams(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  source_type TEXT NOT NULL DEFAULT 'upload' CHECK (source_type IN ('upload', 'link', 'legacy_youtube')),
  source_url TEXT,
  lens TEXT NOT NULL DEFAULT 'auto' CHECK (lens IN ('auto', 'actionable_tip', 'best_hook', 'contrarian_take', 'custom_prompt')),
  custom_prompt TEXT,
  status TEXT NOT NULL DEFAULT 'uploading' CHECK (status IN ('uploading', 'ingesting', 'transcribing', 'analyzing', 'ready', 'failed')),
  source_r2_key TEXT,
  proxy_r2_key TEXT,
  audio_r2_key TEXT,
  duration_sec NUMERIC(10, 2),
  fps NUMERIC(8, 3) DEFAULT 30,
  width INT,
  height INT,
  error_message TEXT,
  face_track JSONB NOT NULL DEFAULT '[]'::jsonb,
  analysis_credits_charged INTEGER NOT NULL DEFAULT 0,
  analysis_charged_at TIMESTAMPTZ,
  edit_timeline JSONB,
  media_purged_at TIMESTAMPTZ,
  progress_percent INTEGER,
  progress_label TEXT,
  pipeline_run_id TEXT,
  stage_started_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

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

CREATE INDEX IF NOT EXISTS idx_projects_user_created ON projects(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_projects_team_created ON projects(team_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_projects_media_retention
  ON projects(created_at)
  WHERE media_purged_at IS NULL AND (source_r2_key IS NOT NULL OR proxy_r2_key IS NOT NULL);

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

CREATE TABLE IF NOT EXISTS transcripts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID UNIQUE NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  language TEXT NOT NULL DEFAULT 'en',
  full_text TEXT NOT NULL,
  words JSONB NOT NULL DEFAULT '[]'::jsonb,
  timing_granularity TEXT NOT NULL DEFAULT 'word' CHECK (timing_granularity IN ('word', 'segment', 'none'))
);

CREATE TABLE IF NOT EXISTS clips (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  hook_reason TEXT NOT NULL DEFAULT '',
  start_sec NUMERIC(10, 3) NOT NULL,
  end_sec NUMERIC(10, 3) NOT NULL,
  segments JSONB NOT NULL DEFAULT '[]'::jsonb,
  layout_mode TEXT NOT NULL DEFAULT 'crop_9_16' CHECK (layout_mode IN ('crop_9_16', 'fit_blur', 'split_screen')),
  crop_config JSONB NOT NULL DEFAULT '{"xOffsetRatio": 0.5}'::jsonb,
  caption_preset TEXT NOT NULL DEFAULT 'karaoke_lime',
  category TEXT,
  edit_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'queued', 'rendering', 'completed', 'failed')),
  output_r2_key TEXT,
  srt_r2_key TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_clips_project ON clips(project_id, start_sec ASC);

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

CREATE TABLE IF NOT EXISTS written_assets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  clip_id UUID REFERENCES clips(id) ON DELETE SET NULL,
  platform TEXT NOT NULL CHECK (platform IN ('x_thread', 'linkedin', 'yt_shorts_desc', 'newsletter')),
  content_md TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_written_assets_project ON written_assets(project_id);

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

-- Seeded local development user so uploads work immediately without blocking on auth
INSERT INTO users (id, email, plan_tier, monthly_sec_used, brand_kit)
VALUES (
  '00000000-0000-0000-0000-000000000001',
  'dev@clipstack.local',
  'pro',
  0,
  '{
    "fontName": "Inter",
    "fontSize": 64,
    "primaryHex": "#C8F542",
    "secondaryHex": "#FFFFFF",
    "outlineHex": "#000000",
    "marginV": 340,
    "wordsPerLine": 4,
    "voiceSamples": []
  }'::jsonb
)
ON CONFLICT (id) DO NOTHING;
