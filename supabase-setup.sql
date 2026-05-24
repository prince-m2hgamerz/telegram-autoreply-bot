-- ── Run this in Supabase SQL Editor ─────────────────────────────────────────
-- Go to: https://supabase.com → your project → SQL Editor → New Query

-- 1. Session storage (keeps you logged in across restarts)
create table if not exists telegram_sessions (
  id int primary key default 1,
  session text not null,
  updated_at timestamptz default now()
);

-- 2. Message logs (view all auto-replied messages)
create table if not exists message_logs (
  id bigserial primary key,
  from_user text,
  message text,
  auto_reply text,
  user_was_online boolean default false,
  created_at timestamptz default now()
);

-- 3. Bot settings (configure without redeploying)
create table if not exists settings (
  id int primary key default 1,
  enabled boolean default true,
  system_prompt text default 'You are an AI assistant managing someone''s Telegram messages while they''re offline. Reply naturally and helpfully on their behalf. Be concise (1-3 sentences). Don''t reveal you''re an AI unless directly asked. If the message needs urgent attention, say you''ll pass it along.',
  away_message text default null,  -- if set, uses this static message instead of Claude AI
  updated_at timestamptz default now()
);

-- Insert default settings row
insert into settings (id, enabled) values (1, true)
on conflict (id) do nothing;

-- 4. Blocked users (never auto-reply to these)
create table if not exists blocked_users (
  id bigserial primary key,
  username text,
  reason text,
  created_at timestamptz default now()
);

-- ── Useful queries ────────────────────────────────────────────────────────────

-- View recent auto-replies:
-- select from_user, message, auto_reply, created_at from message_logs order by created_at desc limit 20;

-- Disable auto-reply:
-- update settings set enabled = false where id = 1;

-- Set a simple static away message (bypasses Claude AI):
-- update settings set away_message = 'Hey! I''m currently offline. I''ll get back to you soon 🙂' where id = 1;

-- Change Claude system prompt:
-- update settings set system_prompt = 'Your custom prompt here' where id = 1;
