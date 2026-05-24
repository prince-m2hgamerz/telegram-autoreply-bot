# 🤖 Telegram Auto-Reply Bot

Auto-replies to your personal Telegram messages using Claude AI when you're offline. 24/7 persistent, instant replies, smart AI responses.

---

## ⚠️ IMPORTANT: Regenerate Your API Credentials

Your `API_ID` and `API_HASH` were shared publicly. Regenerate them immediately:
1. Go to [my.telegram.org](https://my.telegram.org)
2. Log in → **API development tools**
3. Delete the old app and create a new one (or regenerate hash)

---

## Architecture

```
Your Telegram ←→ GramJS (Node.js) ←→ Claude AI
                      ↕
                  Supabase DB
              (session + logs + settings)
```

**Why not Supabase Edge Functions?**
Telegram userbots need a **persistent TCP connection** (MTProto protocol). Edge Functions are stateless and time out after ~150 seconds. A long-running Node.js process on Railway (free tier) is the right tool.

---

## Setup (15 minutes)

### Step 1: Supabase Database

1. Create a project at [supabase.com](https://supabase.com) (free)
2. Go to **SQL Editor** → paste the contents of `supabase-setup.sql` → Run
3. Go to **Settings → API** → copy your `URL` and `service_role` key

### Step 2: Anthropic API Key

1. Go to [console.anthropic.com](https://console.anthropic.com)
2. Create an API key

### Step 3: Deploy to Railway (free, 24/7)

1. Push this folder to a GitHub repo
2. Go to [railway.app](https://railway.app) → **New Project → Deploy from GitHub**
3. Select your repo
4. Go to **Variables** tab and add:

```
TELEGRAM_API_ID      = your_new_api_id
TELEGRAM_API_HASH    = your_new_api_hash
ANTHROPIC_API_KEY    = sk-ant-...
SUPABASE_URL         = https://xxx.supabase.co
SUPABASE_SERVICE_KEY = eyJ...
OFFLINE_THRESHOLD_MS = 60000
```

5. Deploy → Open **Logs** tab
6. The bot will print: `📱 Enter your phone number` — use Railway's **shell** or logs to complete the one-time login
7. After login, session is saved to Supabase — **you'll never need to log in again**

### Step 4: First Login (one-time only)

In Railway logs/shell:
```
📱 Enter your phone number (with country code): +91XXXXXXXXXX
📲 Enter the Telegram code you received: 12345
✅ Connected to Telegram!
💾 Session saved to Supabase
🚀 Bot is live!
```

---

## Configuration

All settings live in your Supabase `settings` table. Change without redeploying:

| Setting | Default | Description |
|---|---|---|
| `enabled` | `true` | Master on/off switch |
| `system_prompt` | (smart default) | Claude's persona/instructions |
| `away_message` | `null` | Static reply (bypasses Claude AI) |

**Quick SQL commands:**

```sql
-- Temporarily disable bot
UPDATE settings SET enabled = false WHERE id = 1;

-- Set a simple away message
UPDATE settings SET away_message = 'Hey! Offline right now, back soon 🙂' WHERE id = 1;

-- Customize Claude's behavior
UPDATE settings SET system_prompt = 'Reply only in Hindi, be very brief' WHERE id = 1;
```

---

## How It Works

1. Bot connects using your Telegram account (MTProto, not Bot API)
2. When you send a message yourself → marked as "online"
3. After `OFFLINE_THRESHOLD_MS` of no outgoing messages → "offline"
4. Any incoming private message while offline → Claude generates a reply → sent instantly
5. All messages logged to `message_logs` table in Supabase

---

## View Logs

```sql
-- Recent auto-replies
SELECT from_user, message, auto_reply, created_at 
FROM message_logs 
ORDER BY created_at DESC 
LIMIT 20;
```

---

## Local Development

```bash
npm install
cp .env.example .env
# Fill in .env with your credentials
node src/bot.js
```

---

## Free Hosting Options

| Platform | Free Tier | Notes |
|---|---|---|
| **Railway** | $5 credit/mo (hobby) | Easiest, auto-deploys from GitHub |
| **Fly.io** | 3 shared VMs free | Use Dockerfile, great uptime |
| **Render** | 750 hrs/mo free | May sleep after inactivity |
| **Oracle Cloud** | Always free VM | Best for permanent hosting |
