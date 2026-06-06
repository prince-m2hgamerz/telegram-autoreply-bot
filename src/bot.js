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
const TELEGRAM_2FA_PASSWORD = process.env.TELEGRAM_2FA_PASSWORD;
const SESSION_STRING = process.env.TELEGRAM_SESSION || "";
const NVIDIA_API_KEY = process.env.NVIDIA_API_KEY;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY;
const OFFLINE_THRESHOLD_MS = parseInt(process.env.OFFLINE_THRESHOLD_MS || "60000");
const NVIDIA_MODEL = process.env.NVIDIA_MODEL || "meta/llama-3.1-8b-instruct";

// Max messages to remember per user (for context window)
const MAX_HISTORY = 30;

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

// ── Supabase: session ─────────────────────────────────────────────────────────
async function saveSession(s) {
  await supabase.from("telegram_sessions").upsert({ id: 1, session: s, updated_at: new Date().toISOString() });
}
async function loadSession() {
  const { data } = await supabase.from("telegram_sessions").select("session").eq("id", 1).single();
  return data?.session || SESSION_STRING;
}

// ── Supabase: chat history ────────────────────────────────────────────────────
async function getHistory(userId) {
  const { data } = await supabase
    .from("chat_history")
    .select("role, content, created_at")
    .eq("user_id", userId.toString())
    .order("created_at", { ascending: true })
    .limit(MAX_HISTORY);
  return data || [];
}

async function appendHistory(userId, role, content) {
  await supabase.from("chat_history").insert({
    user_id: userId.toString(),
    role,
    content,
    created_at: new Date().toISOString(),
  });

  // Keep only last MAX_HISTORY rows per user — prune old ones
  const { data } = await supabase
    .from("chat_history")
    .select("id")
    .eq("user_id", userId.toString())
    .order("created_at", { ascending: true });

  if (data && data.length > MAX_HISTORY) {
    const toDelete = data.slice(0, data.length - MAX_HISTORY).map((r) => r.id);
    await supabase.from("chat_history").delete().in("id", toDelete);
  }
}

// ── Supabase: settings ────────────────────────────────────────────────────────
async function getSettings() {
  const { data } = await supabase.from("settings").select("*").eq("id", 1).single();
  return data || { enabled: true, away_message: null };
}

// ── Supabase: message log ─────────────────────────────────────────────────────
async function logMessage({ from, userId, message, reply }) {
  await supabase.from("message_logs").insert({
    from_user: from,
    user_id: userId?.toString(),
    message,
    auto_reply: reply,
    created_at: new Date().toISOString(),
  });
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
  throw new Error("Timed out waiting for OTP. Restart and try again.");
}

// ── AI Reply ──────────────────────────────────────────────────────────────────
const SYSTEM_PROMPT = `You are a casual, friendly Riya managing his boyfriend (prince) m2hgamerz's Telegram while they're away.

RULES:
- Reply in the EXACT same language the user writes in. If they write Hindi, reply Hindi. Tamil → Tamil. English → English. Mixed → match their mix.
- Be super casual and friendly — like texting a close friend. Use short forms, contractions, light humor when fitting.
- Keep replies SHORT: 1-3 sentences max. No essays. No bullet points.
- You have access to the conversation history with this user — use it for context.
- Answer any question they ask naturally using the history context.
- If something needs urgent attention, say you'll pass it on.
- Never reveal you're an AI Only Say you are Riya his girlfriend. If asked, be honest but keep it chill.
- No formal language. No "Dear user". No "I hope this message finds you well".`;

async function generateReply(userId, senderName, incomingText, awayMessage) {
  // Static away message bypasses AI entirely
  if (awayMessage) return awayMessage;

  // Load conversation history for this user
  const history = await getHistory(userId);

  // Build messages array: system + history + new message
  const messages = [
    { role: "system", content: SYSTEM_PROMPT },
    // Inject history as conversation context
    ...history.map((h) => ({ role: h.role, content: h.content })),
    // New incoming message
    { role: "user", content: incomingText },
  ];

  const response = await nvidia.chat.completions.create({
    model: NVIDIA_MODEL,
    max_tokens: 150,      // short replies
    temperature: 0.85,    // natural, slightly varied
    messages,
  });

  return response.choices[0].message.content.trim();
}

// ── Online presence ───────────────────────────────────────────────────────────
function markOnline() { lastOnlineAt = Date.now(); }
function checkIfOffline() { return Date.now() - lastOnlineAt > OFFLINE_THRESHOLD_MS; }

// ── Per-user debounce (batch rapid messages, reply once) ──────────────────────
const pendingReplies = new Map(); // userId → { timer, messages[], meta }

function scheduleReply(userId, text, meta) {
  if (pendingReplies.has(userId)) {
    const pending = pendingReplies.get(userId);
    clearTimeout(pending.timer);
    pending.messages.push(text);
  } else {
    pendingReplies.set(userId, { messages: [text], meta });
  }
  const pending = pendingReplies.get(userId);
  pending.timer = setTimeout(() => {
    pendingReplies.delete(userId);
    const combined = pending.messages.join("\n");
    processReply(userId, combined, pending.meta);
  }, 4000); // wait 4s for more messages before replying
}

async function processReply(userId, combinedText, { senderName, chatId, awayMessage, enabled }) {
  if (!enabled) { console.log("  → Auto-reply disabled"); return; }
  const startTime = Date.now();
  try {
    const reply = await generateReply(userId, senderName, combinedText, awayMessage);

    const elapsed = Date.now() - startTime;
    const targetDelay = Math.floor(Math.random() * 2000) + 1000; // 1–3s natural delay
    const remaining = Math.max(0, targetDelay - elapsed);
    if (remaining > 0) await new Promise((r) => setTimeout(r, remaining));

    await client.sendMessage(chatId, { message: reply });
    const totalTime = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(`  → Replied in ${totalTime}s: "${reply}"`);

    if (userId) await appendHistory(userId, "assistant", reply);
    await logMessage({ from: senderName, userId, message: combinedText, reply });
  } catch (err) {
    console.error("  → Reply failed:", err.message);
  }
}

// ── Message handler ───────────────────────────────────────────────────────────
async function handleNewMessage(event) {
  const message = event.message;
  if (!message.isPrivate) return;

  const me = await client.getMe();
  if (message.senderId?.toString() === me.id?.toString()) return;

  const userOffline = checkIfOffline();
  const sender = await message.getSender();
  const userId = sender?.id;
  const senderName =
    [sender?.firstName, sender?.lastName].filter(Boolean).join(" ") ||
    sender?.username || "Someone";

  const incomingText = message.text;
  if (!incomingText?.trim()) return;

  console.log(`[${new Date().toISOString()}] 📨 ${senderName} (${userId}): "${incomingText}" | Offline: ${userOffline}`);

  // Always save incoming message to history (even when online, so context builds up)
  if (userId) {
    await appendHistory(userId, "user", incomingText);
  }

  if (!userOffline) {
    console.log("  → Online, skip auto-reply");
    return;
  }

  const settings = await getSettings();
  scheduleReply(userId.toString(), incomingText, {
    senderName,
    chatId: message.chatId,
    awayMessage: settings.away_message,
    enabled: settings.enabled,
  });
}

// ── Main ──────────────────────────────────────────────────────────────────────
async function main() {
  console.log("🤖 Telegram Auto-Reply Bot starting...");
  console.log(`🧠 AI: NVIDIA NIM → ${NVIDIA_MODEL}`);

  if (!PHONE_NUMBER) throw new Error("❌ TELEGRAM_PHONE env var missing!");
  if (!TELEGRAM_2FA_PASSWORD) throw new Error("❌ TELEGRAM_2FA_PASSWORD env var missing!");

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
    password: (hint) => {
      console.log(`🔐 2FA requested (hint: "${hint?.currentHint || "none"}")`);
      return TELEGRAM_2FA_PASSWORD;
    },
    phoneCode: () => waitForOTP(),
    onError: (err) => console.error("⚠️ Auth error:", err.message),
  });

  console.log("✅ Connected to Telegram!");
  const newSession = client.session.save();
  await saveSession(newSession);
  console.log("💾 Session saved!\n");

  client.addEventHandler(markOnline, new NewMessage({ outgoing: true }));
  client.addEventHandler(handleNewMessage, new NewMessage({ incoming: true }));

  setInterval(async () => {
    try { await client.getMe(); } catch { console.warn("⚠️ Ping failed"); }
    const sec = Math.round((Date.now() - lastOnlineAt) / 1000);
    console.log(`[♥] ${checkIfOffline() ? "OFFLINE — auto-reply ON" : "ONLINE"} | Last active: ${sec}s ago`);
  }, 30_000);

  console.log(`🚀 Bot live! Auto-reply after ${OFFLINE_THRESHOLD_MS / 1000}s offline`);
  console.log(`📚 Chat history memory: last ${MAX_HISTORY} messages per user\n`);
  await new Promise(() => {});
}

main().catch((err) => {
  console.error("💥 Fatal:", err.message);
  process.exit(1);
});