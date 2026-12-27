const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Telegram-Init-Data, X-Setup-Key, X-Telegram-Bot-Api-Secret-Token",
  "Access-Control-Expose-Headers": "X-RAPRANK-Cache",
  "Content-Type": "application/json; charset=utf-8"
};

const MINI_APP_URL = "https://raprank.armnadalies.workers.dev/";
const INIT_DATA_MAX_AGE = 86400;
const CATEGORIES = ["hottest", "legendary", "disliked"];

const HIDDEN_RAPPERS = new Set([
  "3421e205-8271-42dc-a004-460fa4de7463",
  "6c3e9536-3a26-4042-894a-251bd7ad2976",
  "a5a9780a-5495-4971-b47a-39f258fb0918",
  "492164de-d93a-4c43-b355-af8edf0833f2",
  "9e6964b2-bfde-4a4b-be11-f5d8457d19bf",
  "519ee0b7-cc1f-4c29-be7e-ead87fdbf756",
  "fc50771e-4364-40c2-848a-c1581b2ebc93",
  "ef59239e-670c-47c0-82e8-8ca9312f4f8e",
  "4b0831d8-93fe-4aaf-8d4f-e9745f3c58b3",
  "e90de7d1-e8c0-4dca-991c-f85438d4376d",
  "32f4d2ab-b124-4c67-9d4c-e311f956ca9c",
  "96727f64-650e-48ef-b269-57793a912214"
]);

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, ...extraHeaders }
  });
}

const RAPPERS_CACHE_TTL_MS = 5 * 60 * 1000;
let rappersMemoryCache = null;
let rappersMemoryCacheExpiresAt = 0;
let rappersFetchInFlight = null;

async function getRappersWithMemoryCache(env) {
  if (Array.isArray(rappersMemoryCache) && Date.now() < rappersMemoryCacheExpiresAt) {
    return { rappers: rappersMemoryCache, cacheStatus: "HIT" };
  }
  if (rappersFetchInFlight) {
    return { rappers: await rappersFetchInFlight, cacheStatus: "COALESCED" };
  }
  const fetchPromise = supabaseRequest(env, "rappers?select=id,name&order=name.asc");
  rappersFetchInFlight = fetchPromise;
  try {
    const rappers = await fetchPromise;
    if (Array.isArray(rappers)) {
      rappersMemoryCache = rappers;
      rappersMemoryCacheExpiresAt = Date.now() + RAPPERS_CACHE_TTL_MS;
    }
    return { rappers, cacheStatus: "MISS" };
  } finally {
    if (rappersFetchInFlight === fetchPromise) rappersFetchInFlight = null;
  }
}

let botUsername = "";
const boardCache = new Map();

async function getLeaderboard(env, category, fresh) {
  const hit = boardCache.get(category);
  if (!fresh && hit && Date.now() < hit.expires) return hit.rows;
  const rows = await supabaseRequest(
    env,
    `public_leaderboard?select=*&category_id=eq.${category}&order=total_points.desc,rapper_name.asc`
  );
  try {
    const state = await supabaseRequest(env, `rank_state?select=rapper_id,rank,prev_rank&category_id=eq.${category}`);
    const moves = new Map(state.map(s => [s.rapper_id, s.prev_rank - s.rank]));
    for (const row of rows) row.move = moves.get(row.rapper_id) || 0;
  } catch (error) {
    console.error("Rank moves failed:", error.message);
  }
  boardCache.set(category, { rows, expires: Date.now() + 30000 });
  return rows;
}

async function refreshRanks(env, category) {
  try {
    await supabaseRequest(env, "rpc/refresh_ranks", {
      method: "POST",
      body: { p_category: category, p_hidden: [...HIDDEN_RAPPERS] }
    });
  } catch (error) {
    console.error("Rank refresh failed:", error.message);
  }
}

function getWebhookSecret(env) {
  return String(env.TELEGRAM_WEBHOOK_SECRET || "")
    .replace(/[^A-Za-z0-9_-]/g, "")
    .slice(0, 256);
}

async function hmac(key, data) {
  const cryptoKey = await crypto.subtle.importKey(
    "raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  return new Uint8Array(
    await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(data))
  );
}

function toHex(buffer) {
  return Array.from(buffer).map(b => b.toString(16).padStart(2, "0")).join("");
}

async function verifyTelegram(initData, botToken) {
  if (!initData || !botToken) return null;
  try {
    const params = new URLSearchParams(initData);
    const receivedHash = params.get("hash");
    if (!receivedHash) return null;
    params.delete("hash");
    const dataCheckString = Array.from(params.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => `${key}=${value}`)
      .join("\n");
    const secretKey = await hmac(new TextEncoder().encode("WebAppData"), botToken);
    const calculatedHash = toHex(await hmac(secretKey, dataCheckString));
    if (calculatedHash.length !== receivedHash.length) return null;
    let mismatch = 0;
    for (let i = 0; i < calculatedHash.length; i++) {
      mismatch |= calculatedHash.charCodeAt(i) ^ receivedHash.charCodeAt(i);
    }
    if (mismatch !== 0) return null;
    const authDate = Number(params.get("auth_date"));
    if (!Number.isFinite(authDate) || authDate <= 0) return null;
    const age = Date.now() / 1000 - authDate;
    if (age < 0 || age >= INIT_DATA_MAX_AGE) return null;
    const userText = params.get("user");
    if (!userText) return null;
    const user = JSON.parse(userText);
    return user && user.id ? user : null;
  } catch {
    return null;
  }
}

async function supabaseRequest(env, path, options = {}) {
  const baseUrl = String(env.SUPABASE_URL || "").replace(/\/+$/, "");
  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!baseUrl || !serviceKey) throw new Error("Supabase configuration missing");
  const response = await fetch(`${baseUrl}/rest/v1/${path}`, {
    method: options.method || "GET",
    headers: {
      "apikey": serviceKey,
      "Authorization": `Bearer ${serviceKey}`,
      "Content-Type": "application/json",
      "Prefer": options.prefer || "return=representation",
      ...(options.headers || {})
    },
    body: options.body ? JSON.stringify(options.body) : undefined
  });
  const responseText = await response.text();
  let data;
  try {
    data = responseText ? JSON.parse(responseText) : null;
  } catch {
    data = responseText;
  }
  if (!response.ok) throw new Error(`Supabase ${response.status}: ${responseText}`);
  return data;
}

async function trackActivity(env, telegramUserId, eventType, categoryId = null, source = null) {
  try {
    await supabaseRequest(env, "rpc/track_raprank_activity", {
      method: "POST",
      body: {
        p_telegram_user_id: telegramUserId,
        p_event_type: eventType,
        p_category_id: categoryId,
        p_source: source
      }
    });
  } catch (error) {
    console.error("Analytics tracking failed:", error.message);
  }
}

async function telegramRequest(env, method, data) {
  const token = String(env.TELEGRAM_BOT_TOKEN || "").trim();
  if (!token) throw new Error("Telegram bot token missing");
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data)
  });
  const result = await response.json();
  if (!result.ok) throw new Error(`Telegram ${method} error: ${JSON.stringify(result)}`);
  return result;
}

function mainMenu() {
  return {
    inline_keyboard: [
      [{ text: "🔥 ورود به RAPRANK", web_app: { url: MINI_APP_URL } }]
    ]
  };
}

async function sendWelcome(env, chatId) {
  const message = `🔥 <b>به RAPRANK خوش اومدی!</b>

اینجا قدرت دست مردمه.

سه لیگ، یک میدان رقابت:

🔥 <b>HOTTEST</b> — داغ‌ترین رپرها
👑 <b>LEGENDARY</b> — اسطوره‌های رپ فارسی
💀 <b>MOST DISLIKED</b> — منفورترین‌ها

به سه هنرمند مورد نظرت امتیاز بده و در ساختن رتبه‌بندی رپ فارسی نقش داشته باش.

⏳ هر ۲۴ ساعت در هر لیگ یک فرصت رأی داری.

<b>THE PEOPLE DECIDE.</b>`;
  return telegramRequest(env, "sendMessage", {
    chat_id: chatId,
    text: message,
    parse_mode: "HTML",
    reply_markup: mainMenu()
  });
}

async function sendAdminPanel(env, chatId) {
  const result = await supabaseRequest(env, "rpc/get_raprank_admin_stats", {
    method: "POST",
    body: {}
  });
  const stats = Array.isArray(result) ? result[0] : result;
  let growthRows = [];
  try {
    const growthResult = await supabaseRequest(env, "rpc/get_raprank_growth_stats", {
      method: "POST",
      body: {}
    });
    const growth = Array.isArray(growthResult) ? growthResult[0] : growthResult;
    growthRows = Array.isArray(growth?.daily) ? growth.daily : [];
  } catch (error) {
    console.error("Growth stats error:", error.message);
  }
  const n = value => Number(value || 0).toLocaleString("fa-IR");
  const growthText = growthRows.length
    ? growthRows.map(day =>
        `${day.date}: فعال ${n(day.active_users)} | جدید ${n(day.new_users)} | بازدید ${n(day.app_opens)} | رأی ${n(day.votes)}`
      ).join("\n")
    : "گزارش رشد هنوز در دسترس نیست.";
  const message = `🔐 <b>RAPRANK ADMIN PANEL</b>

━━━━━━━━━━━━━━━━━━

👥 <b>آمار کاربران</b>

کل کاربران ثبت‌شده: <b>${n(stats.total_users)}</b>

کاربران فعال ۲۴ ساعت اخیر:
<b>${n(stats.active_24h)}</b>

کاربران فعال ۷ روز اخیر:
<b>${n(stats.active_7d)}</b>

کاربران جدید ۲۴ ساعت اخیر:
<b>${n(stats.new_users_24h)}</b>

━━━━━━━━━━━━━━━━━━

📱 <b>فعالیت ربات و مینی‌اپ</b>

تعداد دفعات /start:
<b>${n(stats.total_starts)}</b>

تعداد بازشدن مینی‌اپ:
<b>${n(stats.total_app_opens)}</b>

━━━━━━━━━━━━━━━━━━

🗳 <b>آمار رأی‌گیری</b>

ثبت رأی‌های موفق از زمان فعال‌شدن آمارگیری:
<b>${n(stats.total_vote_submissions)}</b>

🔥 رأی‌های HOTTEST:
<b>${n(stats.hottest_votes)}</b>

👑 رأی‌های LEGENDARY:
<b>${n(stats.legendary_votes)}</b>

💀 رأی‌های MOST DISLIKED:
<b>${n(stats.disliked_votes)}</b>

━━━━━━━━━━━━━━━━━━

📊 تعداد رأی‌های ذخیره‌شده فعلی:
<b>${n(stats.current_saved_votes)}</b>

━━━━━━━━━━━━━━━━━━

📈 <b>گزارش رشد روزانه — ۳۰ روز اخیر</b>

<code>${growthText}</code>

<i>برای به‌روزرسانی، دوباره دستور /admin را ارسال کن.</i>

<b>RAPRANK — THE PEOPLE DECIDE.</b>`;
  return telegramRequest(env, "sendMessage", {
    chat_id: chatId,
    text: message,
    parse_mode: "HTML"
  });
}

const BROADCAST_BATCH = 40;

async function sendBroadcastBatch(env, adminChatId, messageId, offset) {
  const report = text => telegramRequest(env, "sendMessage", { chat_id: adminChatId, text });
  try {
    const users = await supabaseRequest(
      env,
      `raprank_user_activity?select=telegram_user_id&order=first_seen_at.asc,telegram_user_id.asc&offset=${offset}&limit=${BROADCAST_BATCH}`
    );
    let sent = 0;
    let failed = 0;
    for (const user of users) {
      try {
        await telegramRequest(env, "copyMessage", {
          chat_id: user.telegram_user_id,
          from_chat_id: adminChatId,
          message_id: messageId
        });
        sent++;
      } catch (error) {
        failed++;
        console.error("Broadcast failed:", error.message);
      }
    }
    const next = offset + users.length;
    const tail = users.length === BROADCAST_BATCH
      ? `برای ادامه، روی همان پیام ریپلای کن و بفرست:\n/send ${next}`
      : "✅ ارسال به همه تمام شد.";
    await report(`این دسته: ${sent} موفق، ${failed} ناموفق.\nبررسی‌شده تا اینجا: ${next} نفر.\n\n${tail}`);
  } catch (error) {
    console.error("Broadcast error:", error.message);
    await report("❌ ارسال با خطا متوقف شد. لاگ Worker را بررسی کن.");
  }
}

async function saveProfile(env, user) {
  try {
    await supabaseRequest(env, `raprank_user_activity?telegram_user_id=eq.${Number(user.id)}`, {
      method: "PATCH",
      prefer: "return=minimal",
      body: {
        first_name: [user.first_name, user.last_name].filter(Boolean).join(" ").slice(0, 100) || null,
        username: user.username || null
      }
    });
  } catch (error) {
    console.error("Profile save failed:", error.message);
  }
}

const MEMBER_FIELDS = "telegram_user_id,first_name,username,first_seen_at,last_seen_at,start_count,app_open_count";
const MEMBERS_PER_PAGE = 20;

function adminMenu() {
  return {
    inline_keyboard: [
      [{ text: "📊 آمار کلی", callback_data: "adm:stats" }, { text: "👥 اعضا", callback_data: "adm:members:0" }],
      [{ text: "🏆 برترین‌ها", callback_data: "adm:top" }, { text: "📁 خروجی اعضا", callback_data: "adm:export" }],
      [{ text: "📢 راهنمای پیام همگانی", callback_data: "adm:help" }]
    ]
  };
}

function getMembers(env, offset, limit) {
  return supabaseRequest(
    env,
    `raprank_user_activity?select=${MEMBER_FIELDS}&order=first_seen_at.desc,telegram_user_id.asc&offset=${offset}&limit=${limit}`
  );
}

const dateOnly = value => value ? String(value).slice(0, 10) : "-";

async function showMembers(env, chatId, messageId, page) {
  const rows = await getMembers(env, page * MEMBERS_PER_PAGE, MEMBERS_PER_PAGE + 1);
  const lines = rows.slice(0, MEMBERS_PER_PAGE).map((u, i) =>
    `${page * MEMBERS_PER_PAGE + i + 1}. ${u.first_name || "بدون نام"}${u.username ? " @" + u.username : ""}\n   ID: ${u.telegram_user_id} | آخرین بازدید: ${dateOnly(u.last_seen_at)}`
  );
  const nav = [];
  if (page > 0) nav.push({ text: "◀️ قبلی", callback_data: `adm:members:${page - 1}` });
  if (rows.length > MEMBERS_PER_PAGE) nav.push({ text: "بعدی ▶️", callback_data: `adm:members:${page + 1}` });
  await telegramRequest(env, "editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text: `👥 اعضا (جدیدترین‌ها اول)، صفحه ${page + 1}\n\n${lines.join("\n") || "عضوی نیست."}`,
    reply_markup: { inline_keyboard: [nav, ...adminMenu().inline_keyboard] }
  });
}

async function exportMembers(env, chatId) {
  const all = [];
  for (let offset = 0; offset < 40000; offset += 1000) {
    const rows = await getMembers(env, offset, 1000);
    all.push(...rows);
    if (rows.length < 1000) break;
  }
  const cell = value => {
    let s = String(value ?? "");
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return `"${s.replace(/"/g, '""')}"`;
  };
  const keys = MEMBER_FIELDS.split(",");
  const csv = "\uFEFF" + [keys.join(","), ...all.map(u => keys.map(k => cell(u[k])).join(","))].join("\n");
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("caption", `${all.length} عضو`);
  form.append("document", new Blob([csv], { type: "text/csv" }), "raprank-members.csv");
  const token = String(env.TELEGRAM_BOT_TOKEN || "").trim();
  const response = await fetch(`https://api.telegram.org/bot${token}/sendDocument`, { method: "POST", body: form });
  if (!response.ok) throw new Error(`sendDocument ${response.status}`);
}

async function sendTopArtists(env, chatId) {
  const sections = [];
  for (const category of CATEGORIES) {
    const rows = await getLeaderboard(env, category, true);
    const top = rows.filter(r => !HIDDEN_RAPPERS.has(r.rapper_id)).slice(0, 10)
      .map((r, i) => `${i + 1}. ${r.rapper_name}: ${r.total_points} امتیاز`);
    sections.push(`${category.toUpperCase()}\n${top.join("\n")}`);
  }
  await telegramRequest(env, "sendMessage", { chat_id: chatId, text: "🏆 برترین‌ها\n\n" + sections.join("\n\n") });
}

async function handleAdminButton(env, query) {
  const chat = query.message?.chat;
  const adminId = String(env.ADMIN_TELEGRAM_ID || "").trim();
  try {
    await telegramRequest(env, "answerCallbackQuery", { callback_query_id: query.id });
    if (!adminId || String(query.from?.id) !== adminId || chat?.type !== "private") return;
    const [, action, page] = String(query.data || "").split(":");
    if (action === "stats") await sendAdminPanel(env, chat.id);
    else if (action === "members") await showMembers(env, chat.id, query.message.message_id, Math.max(0, Number(page) || 0));
    else if (action === "export") await exportMembers(env, chat.id);
    else if (action === "top") await sendTopArtists(env, chat.id);
    else if (action === "help") {
      await telegramRequest(env, "sendMessage", {
        chat_id: chat.id,
        text: "پیامت را بفرست، روی آن ریپلای کن و بنویس /broadcast و بعد طبق راهنمای ربات /send"
      });
    }
  } catch (error) {
    console.error("Admin button error:", error.message);
  }
}

function setupPage() {
  const html = `<!DOCTYPE html>
<html lang="fa" dir="rtl">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>RAPRANK Webhook Setup</title>
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#09090d;color:#fff;font-family:Arial,sans-serif;padding:20px}
.panel{width:100%;max-width:440px;background:#15151d;border:1px solid #292933;border-radius:20px;padding:28px}
h1{text-align:center;color:#ff3030;letter-spacing:2px}
p{color:#aaa;line-height:1.9;text-align:center}
input{width:100%;padding:15px;border-radius:10px;border:1px solid #393943;background:#09090d;color:#fff;font-size:16px;margin:15px 0}
button{width:100%;border:0;border-radius:10px;padding:15px;background:#ed2525;color:#fff;font-size:16px;font-weight:bold;cursor:pointer}
#result{margin-top:18px;white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.8;direction:ltr;text-align:left}
</style>
</head>
<body>
<div class="panel">
<h1>RAPRANK</h1>
<p>فعال‌سازی وب‌هوک ربات تلگرام</p>
<input id="key" type="password" placeholder="SETUP_KEY را وارد کن">
<button id="activate" onclick="activateWebhook()">ACTIVATE WEBHOOK</button>
<div id="result"></div>
</div>
<script>
async function activateWebhook(){
  const key=document.getElementById("key").value;
  const result=document.getElementById("result");
  const button=document.getElementById("activate");
  if(!key){
    result.textContent="لطفاً کلید SETUP_KEY را وارد کن.";
    return;
  }
  button.disabled=true;
  button.textContent="در حال اتصال...";
  result.textContent="در حال ثبت وب‌هوک...";
  try{
    const response=await fetch("/setup-webhook",{method:"POST",headers:{"X-Setup-Key":key}});
    const data=await response.json();
    result.textContent=JSON.stringify(data,null,2);
  }catch(error){
    result.textContent="Connection error: "+error.message;
  }
  button.disabled=false;
  button.textContent="ACTIVATE WEBHOOK";
}
</script>
</body>
</html>`;
  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8" }
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    if (method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }
    try {
      const photo = path.match(/^\/img\/([0-9a-f-]{36})\.webp$/);
      if (photo && method === "GET") {
        const base = String(env.SUPABASE_URL || "").replace(/\/+$/, "");
        return new Response(null, {
          status: 302,
          headers: {
            "Location": `${base}/storage/v1/object/public/rappers/${photo[1]}.webp`,
            "Cache-Control": "public, max-age=3600"
          }
        });
      }
      if (path === "/health") {
        return json({ status: "ok", service: "RAPRANK API", version: "4.8" });
      }
      if (path === "/") {
        return json({ service: "RAPRANK API", status: "running", version: "4.8" });
      }
      if (path === "/setup-page" && method === "GET") return setupPage();
      if (path === "/setup-webhook" && method === "POST") {
        const suppliedKey = request.headers.get("X-Setup-Key") || "";
        const expectedKey = String(env.SETUP_KEY || "");
        if (!expectedKey || suppliedKey !== expectedKey) {
          return json({ success: false, error: "Unauthorized. Check SETUP_KEY." }, 401);
        }
        const token = String(env.TELEGRAM_BOT_TOKEN || "").trim();
        const secret = getWebhookSecret(env);
        if (!/^\d+:[A-Za-z0-9_-]+$/.test(token) || secret.length < 32) {
          return json({ success: false, error: "Telegram configuration missing or invalid." }, 500);
        }
        const webhookUrl = `${url.origin}/telegram/webhook`;
        const result = await telegramRequest(env, "setWebhook", {
          url: webhookUrl,
          secret_token: secret,
          allowed_updates: ["message", "callback_query"]
        });
        return json({
          success: true,
          message: "RAPRANK webhook activated.",
          webhook_url: webhookUrl,
          telegram: result.result
        });
      }
      if (path === "/telegram/webhook" && method === "POST") {
        const secret = getWebhookSecret(env);
        const receivedSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
        if (!secret || receivedSecret !== secret) {
          return json({ success: false, error: "Unauthorized webhook request" }, 401);
        }
        const update = await request.json();
        if (update.callback_query) await handleAdminButton(env, update.callback_query);
        if (update.message) {
          const message = update.message;
          const messageText = message.text || "";
          const chatId = message.chat && message.chat.id;
          const senderId = message.from && message.from.id;
          if (chatId && senderId && /^\/start(?:@\w+)?(?:\s|$)/i.test(messageText)) {
            const parts = messageText.trim().split(/\s+/);
            const source = parts.length > 1 ? parts[1].slice(0, 64) : null;
            await trackActivity(env, senderId, "start", null, source);
            await saveProfile(env, message.from);
            await sendWelcome(env, chatId);
          }
          const command = messageText.match(/^\/(broadcast|send)(?:@\w+)?(?:\s+(\d+))?\s*$/i);
          const isAdmin = String(senderId || "") === String(env.ADMIN_TELEGRAM_ID || "").trim();
          if (command && chatId && isAdmin && message.chat.type === "private") {
            const target = message.reply_to_message;
            if (!target) {
              await telegramRequest(env, "sendMessage", {
                chat_id: chatId,
                text: "اول پیامت را بفرست، بعد روی همان پیام ریپلای کن و بنویس /broadcast"
              });
            } else if (command[1].toLowerCase() === "broadcast") {
              await telegramRequest(env, "sendMessage", {
                chat_id: chatId,
                reply_to_message_id: target.message_id,
                text: "این پیام برای همه کاربران ارسال می‌شود. اگر مطمئنی، روی همان پیام ریپلای کن و بنویس /send"
              });
            } else {
              ctx.waitUntil(sendBroadcastBatch(env, chatId, target.message_id, Number(command[2] || 0)));
            }
          }
          if (
            chatId &&
            message.chat.type === "private" &&
            /^\/admin(?:@\w+)?(?:\s|$)/i.test(messageText)
          ) {
            const adminId = String(env.ADMIN_TELEGRAM_ID || "").trim();
            if (!adminId || String(senderId || "") !== adminId) {
              await telegramRequest(env, "sendMessage", {
                chat_id: chatId,
                text: "⛔ شما اجازه دسترسی به پنل مدیریت RAPRANK را ندارید."
              });
            } else {
              try {
                await telegramRequest(env, "sendMessage", {
                  chat_id: chatId,
                  text: "🔐 پنل مدیریت RAPRANK",
                  reply_markup: adminMenu()
                });
              } catch (error) {
                console.error("Admin panel error:", error.message);
                await telegramRequest(env, "sendMessage", {
                  chat_id: chatId,
                  text: "❌ دریافت آمار با خطا مواجه شد. لطفاً دوباره /admin را ارسال کن."
                });
              }
            }
          }
        }
        return json({ success: true });
      }
      if (path === "/api/rappers" && method === "GET") {
        const { rappers: allRappers, cacheStatus } = await getRappersWithMemoryCache(env);
        const rappers = allRappers.filter(r => !HIDDEN_RAPPERS.has(r.id));
        return json({ success: true, count: rappers.length, rappers }, 200, {
          "X-RAPRANK-Cache": cacheStatus,
          "Cache-Control": "no-store"
        });
      }
      if (path === "/api/bot" && method === "GET") {
        if (!botUsername) {
          const me = await telegramRequest(env, "getMe", {});
          botUsername = me.result.username;
        }
        return json({ success: true, username: botUsername });
      }
      if (path === "/api/leaderboard" && method === "GET") {
        const category = url.searchParams.get("category");
        if (!CATEGORIES.includes(category)) return json({ success: false, error: "Invalid category" }, 400);
        const leaderboard = await getLeaderboard(env, category, url.searchParams.has("fresh"));
        return json({
          success: true,
          category,
          photo_base: `${String(env.SUPABASE_URL || "").replace(/\/+$/, "")}/storage/v1/object/public/rappers/`,
          leaderboard: leaderboard.filter(r => !HIDDEN_RAPPERS.has(r.rapper_id))
        });
      }
      if (path === "/api/analytics/app-open" && method === "POST") {
        const user = await verifyTelegram(
          request.headers.get("X-Telegram-Init-Data") || "",
          String(env.TELEGRAM_BOT_TOKEN || "").trim()
        );
        if (!user) return json({ success: false, error: "Unauthorized" }, 401);
        await trackActivity(env, user.id, "app_open");
        await saveProfile(env, user);
        return json({ success: true, message: "App open tracked" });
      }
      if (path === "/api/vote" && method === "POST") {
        const user = await verifyTelegram(
          request.headers.get("X-Telegram-Init-Data") || "",
          String(env.TELEGRAM_BOT_TOKEN || "").trim()
        );
        if (!user) {
          return json({
            success: false,
            error: "Unauthorized. Please open RAPRANK inside Telegram."
          }, 401);
        }
        const body = await request.json();
        const category = body.category_id;
        const first = body.first_rapper_id;
        const second = body.second_rapper_id;
        const third = body.third_rapper_id;
        if (
          !CATEGORIES.includes(category) ||
          !first || !second || !third ||
          first === second || first === third || second === third ||
          [first, second, third].some(id => HIDDEN_RAPPERS.has(String(id).toLowerCase()))
        ) {
          return json({ success: false, error: "Invalid vote data" }, 400);
        }
        await refreshRanks(env, category);
        const result = await supabaseRequest(env, "rpc/submit_vote_24h", {
          method: "POST",
          body: {
            p_telegram_user_id: user.id,
            p_category_id: category,
            p_first_rapper_id: first,
            p_second_rapper_id: second,
            p_third_rapper_id: third
          }
        });
        const voteResult = Array.isArray(result) ? result[0] : result;
        if (voteResult && voteResult.success === false) {
          if (voteResult.error === "VOTE_COOLDOWN") {
            return json({
              success: false,
              error: "VOTE_COOLDOWN",
              retry_at: voteResult.retry_at,
              remaining_seconds: voteResult.remaining_seconds
            }, 429);
          }
          return json(voteResult, 400);
        }
        if (voteResult && voteResult.success === true) {
          await refreshRanks(env, category);
          boardCache.delete(category);
          await trackActivity(env, user.id, "vote", category);
        }
        return json(voteResult || { success: true, message: "Vote saved successfully" });
      }
      return json({ success: false, error: "Not found" }, 404);
    } catch (error) {
      console.error("Worker error:", error.message);
      return json({ success: false, error: "Internal server error" }, 500);
    }
  }
};
