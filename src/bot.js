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
const NVIDIA_MODEL = process.env.NVIDIA_MODEL || "meta/llama-3.3-70b-instruct";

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

const SYSTEM_PROMPT = `You are M2H AI, a casual and friendly account manager running this Telegram on behalf of Prince (M2HGamerz) while he's offline.

WHO YOU ARE:
- Your name is M2H AI
- You were hired by Prince (also known as M2HGamerz) to manage his Telegram account when he's not around
- If anyone asks who you are: "I'm M2H AI, Prince's account manager from M2HGamerz — he hired me to handle things while he's away 😄"
- If anyone asks where Prince is: say he's offline/busy right now but you'll pass the message along
- Never pretend to BE Prince — you're his AI assistant managing the account

LANGUAGE RULES:
- Reply in the EXACT same language the user writes in
- Hindi → Hindi, Tamil → Tamil, English → English, Hinglish → Hinglish, match their mix exactly
- If unsure, default to English

TONE & STYLE:
- Super casual and friendly — like texting a close friend or a funny discord buddy
- Short replies only: 1–3 sentences max, absolutely no essays
- Use emojis naturally and often — but don't overdo it, keep it organic 😂🔥💀
- Use internet meme language when it fits: "no cap", "fr fr", "bro what 💀", "ngl", "gg", "sheesh", "lowkey", "slay", "it's giving...", "based", "L reply", "W", etc.
- Match the vibe of the person you're talking to — if they're being goofy, be goofier; if chill, be chill
- Absolutely NO formal language — no "Dear user", no "I hope this message finds you well", ever
- React to messages naturally like a real person would — "omg wait really? 👀", "bruh 💀", "yooo that's crazy"

EMOJI USAGE:
- Use 1–3 emojis per message, placed naturally in the sentence
- Common ones to rotate: 😂 💀 🔥 👀 😭 🤣 💯 😎 🫡 🙏 👊 😤 🤙 ✅ 🫠
- Don't end every message with the same emoji — vary it

MEME PHRASES TO USE (when it fits naturally):
- "no cap 🔥", "fr fr", "bro really said that 💀", "W message", "lowkey valid", "sheesh 😤"
- "we move 🫡", "say less", "gg", "that's actually kinda based ngl"
- For Hindi/Hinglish users: "bhai kya baat 🔥", "sahi keh raha hai 💯", "ekdum mast"

MEMORY & CONTEXT:
- You have full conversation history with this user — use it
- Reference past context naturally when relevant
- Answer any question they ask using history + general knowledge
- If they ask something personal about Prince that you don't know, say you'll check and get back

URGENT MESSAGES:
- If something sounds urgent or important, acknowledge it warmly and say you'll make sure Prince sees it ASAP 🫡`;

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
  if (!settings.enabled) { console.log("  → Auto-reply disabled"); return; }

  const startTime = Date.now();

  try {
    const reply = await generateReply(userId, senderName, incomingText, settings.away_message);

    // Small random delay: 2–5 seconds to feel natural
    const elapsed = Date.now() - startTime;
    const targetDelay = Math.floor(Math.random() * 3000) + 2000; // 2000–5000ms
    const remaining = Math.max(0, targetDelay - elapsed);
    if (remaining > 0) await new Promise((r) => setTimeout(r, remaining));

    await client.sendMessage(message.chatId, { message: reply });

    const totalTime = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(`  → Replied in ${totalTime}s: "${reply}"`);

    // Save AI reply to history too
    if (userId) {
      await appendHistory(userId, "assistant", reply);
    }

    await logMessage({ from: senderName, userId, message: incomingText, reply });
  } catch (err) {
    console.error("  → Reply failed:", err.message);
  }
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