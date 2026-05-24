import { TelegramClient } from "telegram";
import { StringSession } from "telegram/sessions/index.js";
import { NewMessage } from "telegram/events/index.js";
import OpenAI from "openai";
import { createClient } from "@supabase/supabase-js";
import * as readline from "readline";

// ── Config ────────────────────────────────────────────────────────────────────
const API_ID = parseInt(process.env.TELEGRAM_API_ID);
const API_HASH = process.env.TELEGRAM_API_HASH;
const SESSION_STRING = process.env.TELEGRAM_SESSION || "";
const NVIDIA_API_KEY = process.env.NVIDIA_API_KEY;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY;

// How long (ms) without outgoing message before bot considers you offline
const OFFLINE_THRESHOLD_MS = parseInt(process.env.OFFLINE_THRESHOLD_MS || "60000");

// NVIDIA NIM model — llama-3.3-70b is fast, smart, and free-tier friendly
// Other options: "mistralai/mistral-7b-instruct", "nvidia/llama-3.1-nemotron-70b-instruct"
const NVIDIA_MODEL = process.env.NVIDIA_MODEL || "meta/llama-3.3-70b-instruct";

// ── Clients ───────────────────────────────────────────────────────────────────
const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

// NVIDIA NIM is OpenAI-compatible — no extra SDK needed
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

async function logMessage({ from, message, reply, wasOnline }) {
  await supabase.from("message_logs").insert({
    from_user: from,
    message,
    auto_reply: reply,
    user_was_online: wasOnline,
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

// ── AI Reply via NVIDIA NIM ───────────────────────────────────────────────────
async function generateReply(senderName, incomingText, settings) {
  // Static away message overrides AI
  if (settings.away_message) {
    return settings.away_message;
  }

  const response = await nvidia.chat.completions.create({
    model: NVIDIA_MODEL,
    max_tokens: 300,
    temperature: 0.7,
    messages: [
      {
        role: "system",
        content: settings.system_prompt,
      },
      {
        role: "user",
        content: `Message from ${senderName}: "${incomingText}"`,
      },
    ],
  });

  return response.choices[0].message.content.trim();
}

// ── Online presence tracking ──────────────────────────────────────────────────
function markOnline() {
  lastOnlineAt = Date.now();
}

function checkIfOffline() {
  return Date.now() - lastOnlineAt > OFFLINE_THRESHOLD_MS;
}

// ── Message handler ───────────────────────────────────────────────────────────
async function handleNewMessage(event) {
  const message = event.message;

  // Only personal (private) chats — skip groups and channels
  if (!message.isPrivate) return;

  // Don't reply to yourself
  const me = await client.getMe();
  if (message.senderId?.toString() === me.id?.toString()) return;

  const userOffline = checkIfOffline();

  // Get sender display name
  const sender = await message.getSender();
  const senderName =
    [sender?.firstName, sender?.lastName].filter(Boolean).join(" ") ||
    sender?.username ||
    "Someone";

  const incomingText = message.text;
  if (!incomingText?.trim()) return; // skip stickers/media with no caption

  console.log(
    `[${new Date().toISOString()}] 📨 ${senderName}: "${incomingText}" | Offline: ${userOffline}`
  );

  if (!userOffline) {
    console.log("  → User is online, skipping auto-reply");
    return;
  }

  const settings = await getAutoReplySettings();
  if (!settings.enabled) {
    console.log("  → Auto-reply disabled in settings");
    return;
  }

  try {
    const reply = await generateReply(senderName, incomingText, settings);
    await client.sendMessage(message.chatId, { message: reply });
    console.log(`  → Auto-replied via NVIDIA (${NVIDIA_MODEL}): "${reply}"`);

    await logMessage({
      from: senderName,
      message: incomingText,
      reply,
      wasOnline: !userOffline,
    });
  } catch (err) {
    console.error("  → Failed to auto-reply:", err.message);
  }
}

// ── Auth prompt helper ────────────────────────────────────────────────────────
async function promptInput(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question, (ans) => { rl.close(); resolve(ans); }));
}

// ── Main ──────────────────────────────────────────────────────────────────────
async function main() {
  console.log("🤖 Telegram Auto-Reply Bot starting...");
  console.log(`🧠 AI: NVIDIA NIM → ${NVIDIA_MODEL}`);

  const savedSession = await loadSession();
  const stringSession = new StringSession(savedSession);

  client = new TelegramClient(stringSession, API_ID, API_HASH, {
    connectionRetries: 10,
    retryDelay: 3000,
    autoReconnect: true,
    floodSleepThreshold: 60,
  });

  // First-run: prompts for phone + code. After that, session is reused from Supabase.
  await client.start({
    phoneNumber: async () => promptInput("📱 Enter your phone number (with country code): "),
    password: async () => promptInput("🔐 Enter your 2FA password (if any): "),
    phoneCode: async () => promptInput("📲 Enter the Telegram code you received: "),
    onError: (err) => console.error("Auth error:", err),
  });

  console.log("✅ Connected to Telegram!");

  // Persist session so restarts don't require re-login
  const newSession = client.session.save();
  await saveSession(newSession);
  console.log("💾 Session saved to Supabase");

  // Any outgoing message = you're online
  client.addEventHandler(markOnline, new NewMessage({ outgoing: true }));

  // Handle all incoming private messages
  client.addEventHandler(handleNewMessage, new NewMessage({ incoming: true }));

  // Heartbeat: keep connection alive + log status
  setInterval(async () => {
    try {
      await client.getMe();
    } catch {
      console.warn("⚠️  Ping failed — reconnecting...");
    }
    const secSince = Math.round((Date.now() - lastOnlineAt) / 1000);
    const offline = checkIfOffline();
    console.log(`[♥ Heartbeat] Status: ${offline ? "OFFLINE (auto-reply ON)" : "ONLINE"} | Last active: ${secSince}s ago`);
  }, 30_000);

  console.log("🚀 Bot is live — listening 24/7!");
  console.log(`📍 Auto-reply kicks in after ${OFFLINE_THRESHOLD_MS / 1000}s of inactivity\n`);

  // Keep process alive forever
  await new Promise(() => {});
}

main().catch((err) => {
  console.error("💥 Fatal error:", err);
  process.exit(1);
});
