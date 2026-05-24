import { TelegramClient } from "telegram";
import { StringSession } from "telegram/sessions/index.js";
import { NewMessage } from "telegram/events/index.js";
import OpenAI from "openai";
import { createClient } from "@supabase/supabase-js";
import ws from "ws";

// ── Config ────────────────────────────────────────────────────────────────────
const API_ID = parseInt(process.env.TELEGRAM_API_ID);
const API_HASH = process.env.TELEGRAM_API_HASH;
const PHONE_NUMBER = process.env.TELEGRAM_PHONE;
const TELEGRAM_2FA_PASSWORD = process.env.TELEGRAM_2FA_PASSWORD; // your 2FA password
const SESSION_STRING = process.env.TELEGRAM_SESSION || "";
const NVIDIA_API_KEY = process.env.NVIDIA_API_KEY;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY;
const OFFLINE_THRESHOLD_MS = parseInt(process.env.OFFLINE_THRESHOLD_MS || "60000");
const NVIDIA_MODEL = process.env.NVIDIA_MODEL || "meta/llama-3.3-70b-instruct";

// ── Clients ───────────────────────────────────────────────────────────────────
const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
  realtime: { transport: ws },
});

const nvidia = new OpenAI({
  apiKey: NVIDIA_API_KEY,
  baseURL: "https://integrate.api.nvidia.com/v1",
});

let client;
let lastOnlineAt = Date.now();

// ── Supabase helpers ──────────────────────────────────────────────────────────
async function saveSession(sessionString) {
  await supabase
    .from("telegram_sessions")
    .upsert({ id: 1, session: sessionString, updated_at: new Date().toISOString() });
}

async function loadSession() {
  const { data } = await supabase
    .from("telegram_sessions")
    .select("session")
    .eq("id", 1)
    .single();
  return data?.session || SESSION_STRING;
}

async function logMessage({ from, message, reply }) {
  await supabase.from("message_logs").insert({
    from_user: from,
    message,
    auto_reply: reply,
    created_at: new Date().toISOString(),
  });
}

async function getAutoReplySettings() {
  const { data } = await supabase
    .from("settings")
    .select("*")
    .eq("id", 1)
    .single();
  return data || {
    enabled: true,
    system_prompt: `You are an AI assistant managing someone's Telegram messages while they're offline. Reply naturally and helpfully on their behalf. Be concise (1-3 sentences). Don't reveal you're an AI unless directly asked. If the message needs urgent attention, say you'll pass it along.`,
    away_message: null,
  };
}

// ── OTP via Supabase ──────────────────────────────────────────────────────────
async function waitForOTP() {
  console.log("\n⏳ Waiting for OTP in Supabase `telegram_otp` table...");
  console.log("   → Supabase → Table Editor → telegram_otp → Insert row → set code = <your code>\n");

  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 3000));

    const { data } = await supabase
      .from("telegram_otp")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(1)
      .single();

    if (data?.code) {
      await supabase.from("telegram_otp").delete().neq("id", 0);
      console.log(`✅ Got OTP: ${data.code}`);
      return data.code.toString().trim();
    }
  }

  throw new Error("Timed out waiting for OTP (3 min). Restart and try again.");
}

// ── AI Reply ──────────────────────────────────────────────────────────────────
async function generateReply(senderName, incomingText, settings) {
  if (settings.away_message) return settings.away_message;

  const response = await nvidia.chat.completions.create({
    model: NVIDIA_MODEL,
    max_tokens: 300,
    temperature: 0.7,
    messages: [
      { role: "system", content: settings.system_prompt },
      { role: "user", content: `Message from ${senderName}: "${incomingText}"` },
    ],
  });

  return response.choices[0].message.content.trim();
}

// ── Online presence ───────────────────────────────────────────────────────────
function markOnline() { lastOnlineAt = Date.now(); }
function checkIfOffline() { return Date.now() - lastOnlineAt > OFFLINE_THRESHOLD_MS; }

// ── Message handler ───────────────────────────────────────────────────────────
async function handleNewMessage(event) {
  const message = event.message;
  if (!message.isPrivate) return;

  const me = await client.getMe();
  if (message.senderId?.toString() === me.id?.toString()) return;

  const userOffline = checkIfOffline();
  const sender = await message.getSender();
  const senderName =
    [sender?.firstName, sender?.lastName].filter(Boolean).join(" ") ||
    sender?.username || "Someone";

  const incomingText = message.text;
  if (!incomingText?.trim()) return;

  console.log(`[${new Date().toISOString()}] 📨 ${senderName}: "${incomingText}" | Offline: ${userOffline}`);

  if (!userOffline) { console.log("  → Online, skip"); return; }

  const settings = await getAutoReplySettings();
  if (!settings.enabled) { console.log("  → Auto-reply disabled"); return; }

  try {
    const reply = await generateReply(senderName, incomingText, settings);
    await client.sendMessage(message.chatId, { message: reply });
    console.log(`  → Replied: "${reply}"`);
    await logMessage({ from: senderName, message: incomingText, reply });
  } catch (err) {
    console.error("  → Reply failed:", err.message);
  }
}

// ── Main ──────────────────────────────────────────────────────────────────────
async function main() {
  console.log("🤖 Telegram Auto-Reply Bot starting...");
  console.log(`🧠 AI: NVIDIA NIM → ${NVIDIA_MODEL}`);

  // Validate required env vars up front
  if (!PHONE_NUMBER) throw new Error("❌ TELEGRAM_PHONE env var missing!");
  if (!TELEGRAM_2FA_PASSWORD) throw new Error("❌ TELEGRAM_2FA_PASSWORD env var missing! Set your Telegram 2FA password in Railway.");

  console.log(`📱 Phone: ${PHONE_NUMBER}`);
  console.log(`🔐 2FA password: SET ✓`);

  const savedSession = await loadSession();
  const stringSession = new StringSession(savedSession);

  client = new TelegramClient(stringSession, API_ID, API_HASH, {
    connectionRetries: 10,
    retryDelay: 3000,
    autoReconnect: true,
    floodSleepThreshold: 60,
  });

  await client.start({
    phoneNumber: () => PHONE_NUMBER,

    // Called when Telegram asks for 2FA password
    password: (hint) => {
      console.log(`🔐 Telegram asked for 2FA password (hint: "${hint?.currentHint || "none"}")`);
      return TELEGRAM_2FA_PASSWORD;
    },

    // Called when Telegram sends an SMS/app code
    phoneCode: () => waitForOTP(),

    onError: (err) => {
      // Log but don't swallow — let it surface so we know what's wrong
      console.error("⚠️  Auth error:", err.message);
    },
  });

  console.log("✅ Connected to Telegram!");

  const newSession = client.session.save();
  await saveSession(newSession);
  console.log("💾 Session saved — no login needed on future restarts!\n");

  client.addEventHandler(markOnline, new NewMessage({ outgoing: true }));
  client.addEventHandler(handleNewMessage, new NewMessage({ incoming: true }));

  setInterval(async () => {
    try { await client.getMe(); } catch { console.warn("⚠️ Ping failed"); }
    const sec = Math.round((Date.now() - lastOnlineAt) / 1000);
    console.log(`[♥] ${checkIfOffline() ? "OFFLINE — auto-reply ON" : "ONLINE"} | Last active: ${sec}s ago`);
  }, 30_000);

  console.log(`🚀 Bot live! Auto-reply kicks in after ${OFFLINE_THRESHOLD_MS / 1000}s offline\n`);
  await new Promise(() => {});
}

main().catch((err) => {
  console.error("💥 Fatal:", err.message);
  process.exit(1);
});