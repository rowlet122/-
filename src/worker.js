// Lab cleaning roster API — Cloudflare Worker + D1
// No external account needed: a device picks one of the 10 fixed names once,
// gets a random bearer token back, and keeps it in localStorage from then on.

import { buildPushPayload } from "@block65/webcrypto-web-push";

const MEMBERS = [
  { id: "takai", name: "高井" },
  { id: "yamamoto", name: "山本" },
  { id: "takahashi", name: "高橋" },
  { id: "kakihara", name: "柿原" },
  { id: "sao", name: "竿" },
  { id: "seyama", name: "瀬山" },
  { id: "yuki", name: "優希" },
  { id: "masaya", name: "まさや" },
  { id: "koike", name: "小池" },
  { id: "tsunoda", name: "角田" },
];
const MEMBER_IDS = new Set(MEMBERS.map((m) => m.id));
function memberName(id) {
  const m = MEMBERS.find((x) => x.id === id);
  return m ? m.name : id;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

async function getAuthMemberId(req, env) {
  const auth = req.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!token) return { token: "", memberId: null };
  const row = await env.DB.prepare("SELECT member_id FROM devices WHERE token = ?")
    .bind(token)
    .first();
  return { token, memberId: row ? row.member_id : null };
}

async function ensureDevice(env, token) {
  if (!token) return null;
  const row = await env.DB.prepare("SELECT token FROM devices WHERE token = ?").bind(token).first();
  if (!row) return null;
  return token;
}

function newToken() {
  return crypto.randomUUID();
}

async function handleMe(req, env) {
  const { memberId } = await getAuthMemberId(req, env);
  return json({ memberId: memberId || null });
}

async function handleClaim(req, env) {
  const body = await req.json().catch(() => ({}));
  const memberId = body.memberId;
  if (!MEMBER_IDS.has(memberId)) return json({ error: "invalid_member" }, 400);

  let { token } = await getAuthMemberId(req, env);
  const now = new Date().toISOString();
  if (!token || !(await ensureDevice(env, token))) {
    token = newToken();
    await env.DB.prepare("INSERT INTO devices (token, member_id, created_at) VALUES (?, NULL, ?)")
      .bind(token, now)
      .run();
  }

  const existing = await env.DB.prepare("SELECT token FROM claims WHERE member_id = ?")
    .bind(memberId)
    .first();
  // Same person often opens the app from two separate browser contexts (e.g. a
  // LINE in-app browser and Safari), which look like two different devices —
  // each has its own isolated localStorage/token. Don't permanently lock them
  // out of their own name; just require an explicit confirmation (force) to
  // take over a name already claimed by a different device.
  if (existing && existing.token !== token && !body.force) {
    return json({ error: "already_claimed" }, 409);
  }

  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO claims (member_id, token, claimed_at) VALUES (?, ?, ?) " +
        "ON CONFLICT(member_id) DO UPDATE SET token = excluded.token, claimed_at = excluded.claimed_at"
    ).bind(memberId, token, now),
    env.DB.prepare("UPDATE devices SET member_id = ? WHERE token = ?").bind(memberId, token),
  ]);

  return json({ token, memberId });
}

async function handleRelease(req, env) {
  const { token, memberId } = await getAuthMemberId(req, env);
  if (!token || !memberId) return json({ error: "not_logged_in" }, 400);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM claims WHERE member_id = ? AND token = ?").bind(memberId, token),
    env.DB.prepare("UPDATE devices SET member_id = NULL WHERE token = ?").bind(token),
  ]);
  return json({ ok: true });
}

async function getConfig(env) {
  const { results } = await env.DB.prepare(
    "SELECT key, value FROM config WHERE key IN ('period','holidays','appName')"
  ).all();
  const map = {};
  for (const r of results) {
    try {
      map[r.key] = JSON.parse(r.value);
    } catch (e) {
      /* ignore corrupt row */
    }
  }
  return {
    period: map.period || { start: "2026-10-01", end: "2027-03-31", label: "2026年度後期" },
    holidays: map.holidays || {},
    appName: map.appName || "掃除当番カレンダー",
  };
}

async function handleConfig(env) {
  const cfg = await getConfig(env);
  return json(cfg);
}

async function handleManifest(env) {
  const { appName } = await getConfig(env);
  return json({
    name: appName,
    short_name: appName.length > 10 ? appName.slice(0, 10) : appName,
    description: "研究室の平日掃除当番を立候補制で登録・管理するアプリ",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#f5f2ea",
    theme_color: "#1f7a6c",
    lang: "ja",
    icons: [
      { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/icons/icon-512-maskable.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  });
}

function isAdmin(req, env) {
  const given = req.headers.get("x-admin-password") || "";
  return !!env.ADMIN_PASSWORD && given === env.ADMIN_PASSWORD;
}

async function handleAdminPeriod(req, env) {
  if (!isAdmin(req, env)) return json({ error: "forbidden" }, 403);
  const body = await req.json().catch(() => ({}));
  const { start, end, label } = body;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) {
    return json({ error: "bad_date" }, 400);
  }
  const period = { start, end, label: label || "" };
  await env.DB.prepare(
    "INSERT INTO config (key, value) VALUES ('period', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  )
    .bind(JSON.stringify(period))
    .run();
  return json({ ok: true, period });
}

async function handleAdminAppName(req, env) {
  if (!isAdmin(req, env)) return json({ error: "forbidden" }, 403);
  const body = await req.json().catch(() => ({}));
  const appName = (body.appName || "").trim();
  if (!appName) return json({ error: "bad_name" }, 400);
  await env.DB.prepare(
    "INSERT INTO config (key, value) VALUES ('appName', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  )
    .bind(JSON.stringify(appName))
    .run();
  return json({ ok: true, appName });
}

async function replyLine(env, replyToken, text) {
  if (!env.LINE_CHANNEL_ACCESS_TOKEN) return;
  try {
    const res = await fetch("https://api.line.me/v2/bot/message/reply", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + env.LINE_CHANNEL_ACCESS_TOKEN,
      },
      body: JSON.stringify({ replyToken, messages: [{ type: "text", text }] }),
    });
    if (!res.ok) console.error("line reply failed", res.status, await res.text());
  } catch (e) {
    console.error("line reply failed", e);
  }
}

// Normalizes common full-width/typo variants (全角数字・記号、複数スペース
// など) before parsing, so people don't have to think about exact
// half-width punctuation when typing a command on a phone.
function normalizeCommandText(text) {
  return text
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)) // zenkaku digits
    .replace(/[／]/g, "/")
    .replace(/[：]/g, ":")
    .replace(/[~〜]/g, "-")
    .replace(/[\s　]+/g, " ") // any run of half/full-width whitespace -> one space
    .trim();
}

// "見学 12/5 1400" (or with a year: "2026/12/5 1400", or "14:00" with a
// colon), optionally followed by a free-text name/group:
// "見学 12/5 1400 ○○高校". "見学" alone (or "見学予定"/"見学一覧") queries
// the upcoming list instead. Returns null if `text` isn't a registration
// command.
function parseTourCommand(rawText) {
  const text = normalizeCommandText(rawText);
  const m = text.match(/^見学\s+(\S+)\s+(\d{1,2}:\d{2}|\d{3,4})(?:\s+(.+))?\s*$/);
  if (!m) return null;
  const dateParts = m[1].split(/[\/-]/).map(Number);
  let y, mo, d;
  if (dateParts.length === 3) [y, mo, d] = dateParts;
  else if (dateParts.length === 2) {
    [mo, d] = dateParts;
    const todayJst = new Date(Date.now() + 9 * 3600 * 1000);
    y = todayJst.getUTCFullYear();
    const candidate = Date.UTC(y, mo - 1, d);
    const todayOnly = Date.UTC(todayJst.getUTCFullYear(), todayJst.getUTCMonth(), todayJst.getUTCDate());
    if (candidate < todayOnly) y += 1;
  } else return null;
  if (!mo || !d || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const hhmm = m[2].includes(":") ? m[2].replace(":", "").padStart(4, "0") : m[2].padStart(4, "0");
  const hh = +hhmm.slice(0, 2);
  const min = +hhmm.slice(2);
  if (hh > 23 || min > 59) return null;
  return {
    targetDate: y + "-" + String(mo).padStart(2, "0") + "-" + String(d).padStart(2, "0"),
    startTime: String(hh).padStart(2, "0") + ":" + String(min).padStart(2, "0"),
    name: m[3] ? m[3].trim().slice(0, 60) : "",
  };
}

// Handles three things from the LINE webhook:
// 1. (setup helper) remembers every distinct group id seen (up to 10, most
//    recent first), since there's no API to list them — read back via
//    GET /api/admin/line-debug. LINE_TARGET_ID can hold several, comma-
//    separated, so the Bot can notify more than one group at once.
// 2. (account linking) a 1:1 text message whose content exactly matches one
//    of the fixed member names links that member_id to the sender's LINE
//    userId, so sendIndividual() can DM them directly afterward.
// 3. (lab-tour booking) "見学 ..." commands, from either a group or 1:1 chat
//    — see parseTourCommand above.
async function handleLineWebhook(req, env) {
  try {
    const body = await req.json();
    for (const event of body.events || []) {
      if (event.source && event.source.type === "group" && event.source.groupId) {
        const row = await env.DB.prepare("SELECT value FROM config WHERE key = 'line_debug'").first();
        let seen = [];
        if (row) {
          try {
            seen = JSON.parse(row.value);
            if (!Array.isArray(seen)) seen = [];
          } catch (e) {
            seen = [];
          }
        }
        seen = seen.filter((g) => g.groupId !== event.source.groupId);
        seen.unshift({ groupId: event.source.groupId, capturedAt: new Date().toISOString() });
        seen = seen.slice(0, 10);
        await env.DB.prepare(
          "INSERT INTO config (key, value) VALUES ('line_debug', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
        )
          .bind(JSON.stringify(seen))
          .run();
      }

      if (event.type === "message" && event.message && event.message.type === "text" && event.source) {
        const text = event.message.text.trim();
        const isTourQuery = text === "見学" || text === "見学予定" || text === "見学一覧";
        const tourBooking = text.startsWith("見学") ? parseTourCommand(text) : null;

        if (isTourQuery) {
          const { results } = await env.DB
            .prepare(
              "SELECT target_date, start_time, items FROM reservations WHERE kind='tour' AND done=0 AND target_date >= ? ORDER BY target_date, start_time"
            )
            .bind(jstDateStr(0))
            .all();
          const replyText = results.length
            ? "📋 研究室見学の予定\n" +
              results
                .map((r) => {
                  let name = "";
                  try {
                    name = JSON.parse(r.items).name || "";
                  } catch (e) {
                    /* ignore corrupt row */
                  }
                  return formatDateLabel(r.target_date) + " " + r.start_time + (name ? "（" + name + "）" : "");
                })
                .join("\n")
            : "予定されている研究室見学はありません。";
          if (event.replyToken) await replyLine(env, event.replyToken, replyText);
        } else if (tourBooking) {
          const tourItems = { name: tourBooking.name };
          const message = buildReservationMessage(
            "tour",
            tourBooking.targetDate,
            tourBooking.startTime,
            tourBooking.startTime,
            tourItems,
            false
          );
          await env.DB.prepare(
            "INSERT INTO reservations (kind, target_date, start_time, end_time, items, message, done, created_at) VALUES ('tour', ?, ?, ?, ?, ?, 0, ?)"
          )
            .bind(
              tourBooking.targetDate,
              tourBooking.startTime,
              tourBooking.startTime,
              JSON.stringify(tourItems),
              message,
              new Date().toISOString()
            )
            .run();
          await sendToAllLinkedMembers(env, message);
          // The bot's reply below is already visible to the group if that's
          // where the command came from — only push to the group separately
          // when booked from a 1:1 chat, so it doesn't post the same thing twice.
          if (event.source.type !== "group") await sendNotification(env, message);
          if (event.replyToken) await replyLine(env, event.replyToken, "登録しました！\n" + message);
        } else if (text.startsWith("見学")) {
          if (event.replyToken) {
            await replyLine(
              env,
              event.replyToken,
              "形式が正しくありません。「見学 12/5 1400」（名前を付けるなら「見学 12/5 1400 ○○高校」）のように送ってください。予定確認は「見学」とだけ送ってください。"
            );
          }
        } else if (event.source.type === "user" && event.source.userId) {
          const member = MEMBERS.find((m) => m.name === text);
          if (member) {
            await env.DB.prepare(
              "INSERT INTO line_links (member_id, line_user_id, created_at) VALUES (?, ?, ?) ON CONFLICT(member_id) DO UPDATE SET line_user_id = excluded.line_user_id"
            )
              .bind(member.id, event.source.userId, new Date().toISOString())
              .run();
            if (event.replyToken) {
              await replyLine(env, event.replyToken, member.name + "さんとして登録しました。以後、個別の通知はここに届きます。");
            }
          } else if (event.replyToken) {
            await replyLine(
              env,
              event.replyToken,
              "名前が見つかりませんでした。掃除当番カレンダーに登録されている名前（高井・山本など）をそのまま送ってください。"
            );
          }
        }
      }
    }
  } catch (e) {
    /* LINE still needs a 200 even if the payload was unexpected */
  }
  return json({ ok: true });
}

async function pushLineUser(env, lineUserId, text) {
  try {
    const res = await fetch("https://api.line.me/v2/bot/message/push", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + env.LINE_CHANNEL_ACCESS_TOKEN,
      },
      body: JSON.stringify({ to: lineUserId, messages: [{ type: "text", text }] }),
    });
    if (!res.ok) {
      console.error("line individual push failed", res.status, await res.text());
      return false;
    }
    return true;
  } catch (e) {
    console.error("line individual push failed", e);
    return false;
  }
}

async function sendIndividual(env, memberId, text) {
  if (!env.LINE_CHANNEL_ACCESS_TOKEN || !memberId) return false;
  const row = await env.DB.prepare("SELECT line_user_id FROM line_links WHERE member_id = ?").bind(memberId).first();
  if (!row) return false;
  return pushLineUser(env, row.line_user_id, text);
}

// Reservation reminders (廃液・付着/汲み出し) also go individually to every
// member who has linked their LINE account (line_links), in addition to the
// group message, so linking in gets you a personal nudge even if you don't
// check the group chat.
async function sendToAllLinkedMembers(env, text) {
  if (!env.LINE_CHANNEL_ACCESS_TOKEN) return;
  const { results } = await env.DB.prepare("SELECT line_user_id FROM line_links").all();
  for (const row of results) await pushLineUser(env, row.line_user_id, text);
}

async function handleLineDebug(req, env) {
  if (!isAdmin(req, env)) return json({ error: "forbidden" }, 403);
  const row = await env.DB.prepare("SELECT value FROM config WHERE key = 'line_debug'").first();
  if (!row) return json({ groups: [] });
  let seen = JSON.parse(row.value);
  if (!Array.isArray(seen)) seen = [seen]; // tolerate the old single-object shape
  return json({ groups: seen });
}

async function handleAdminHolidays(req, env) {
  if (!isAdmin(req, env)) return json({ error: "forbidden" }, 403);
  const body = await req.json().catch(() => ({}));
  const holidays = body.holidays && typeof body.holidays === "object" ? body.holidays : {};
  await env.DB.prepare(
    "INSERT INTO config (key, value) VALUES ('holidays', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  )
    .bind(JSON.stringify(holidays))
    .run();
  return json({ ok: true, holidays });
}

async function handleState(env) {
  const [{ results: dayRows }, { results: claimRows }] = await Promise.all([
    env.DB.prepare("SELECT date, data FROM days").all(),
    env.DB.prepare("SELECT member_id FROM claims").all(),
  ]);
  const days = {};
  for (const r of dayRows) {
    try {
      days[r.date] = JSON.parse(r.data);
    } catch (e) {
      /* skip corrupt row */
    }
  }
  const claimed = claimRows.map((r) => r.member_id);
  const cfg = await getConfig(env);
  const reservations = await handleListReservations(env);
  return json({
    days,
    claimed,
    members: MEMBERS,
    period: cfg.period,
    holidays: cfg.holidays,
    appName: cfg.appName,
    reservations,
  });
}

async function loadDay(env, date) {
  const row = await env.DB.prepare("SELECT data, version FROM days WHERE date = ?").bind(date).first();
  if (!row) return { data: {}, version: -1 };
  let data = {};
  try {
    data = JSON.parse(row.data);
  } catch (e) {
    data = {};
  }
  return { data, version: row.version };
}

async function saveDay(env, date, data, expectedVersion) {
  const serialized = JSON.stringify(data);
  if (expectedVersion === -1) {
    const res = await env.DB.prepare(
      "INSERT INTO days (date, data, version) VALUES (?, ?, 0) ON CONFLICT(date) DO NOTHING"
    )
      .bind(date, serialized)
      .run();
    return res.meta.changes > 0;
  }
  const res = await env.DB.prepare(
    "UPDATE days SET data = ?, version = version + 1 WHERE date = ? AND version = ?"
  )
    .bind(serialized, date, expectedVersion)
    .run();
  return res.meta.changes > 0;
}

function emptySlot() {
  return null;
}

function applyOp(data, op, memberId, payload) {
  data.slot1 = data.slot1 || emptySlot();
  data.slot2 = data.slot2 || emptySlot();
  data.req1 = data.req1 || [];
  data.req2 = data.req2 || [];
  data.checklist = data.checklist || {};

  const result = { error: null };
  const slotKey = payload.slot;
  const reqKey = slotKey === "slot1" ? "req1" : "req2";
  const otherKey = slotKey === "slot1" ? "slot2" : "slot1";

  switch (op) {
    case "join": {
      if (data[otherKey] && data[otherKey].memberId === memberId && data[otherKey].status !== "absent") {
        result.error = "同じ日に2枠は登録できません";
        break;
      }
      if (data[slotKey] && data[slotKey].memberId && data[slotKey].status !== "absent") {
        result.error = "すでに埋まっています";
        break;
      }
      data[slotKey] = { memberId, name: memberName(memberId), status: "active" };
      data[reqKey] = [];
      break;
    }
    case "leave": {
      if (!data[slotKey] || data[slotKey].memberId !== memberId) {
        result.error = "すでに変更されています";
        break;
      }
      data[slotKey] = null;
      break;
    }
    case "absent": {
      if (!data[slotKey] || !data[slotKey].memberId) {
        result.error = "対象がありません";
        break;
      }
      data[slotKey].status = data[slotKey].status === "absent" ? "active" : "absent";
      break;
    }
    case "request": {
      const list = data[reqKey];
      if (list.some((r) => r.memberId === memberId)) {
        result.error = "送信済みです";
        break;
      }
      list.push({ memberId, name: memberName(memberId), at: new Date().toISOString() });
      break;
    }
    case "approve": {
      if (!data[slotKey] || data[slotKey].memberId !== memberId) {
        result.error = "操作できません";
        break;
      }
      const target = payload.targetMemberId;
      data[slotKey] = { memberId: target, name: memberName(target), status: "active" };
      data[reqKey] = [];
      break;
    }
    case "decline": {
      data[reqKey] = data[reqKey].filter((r) => r.memberId !== payload.targetMemberId);
      break;
    }
    case "task": {
      const done = !!payload.done;
      data.checklist[payload.taskId] = done
        ? { done: true, by: memberName(memberId), at: new Date().toISOString() }
        : { done: false };
      break;
    }
    case "taskAll": {
      const done = !!payload.done;
      for (const id of payload.taskIds || []) {
        data.checklist[id] = done
          ? { done: true, by: memberName(memberId), at: new Date().toISOString() }
          : { done: false };
      }
      break;
    }
    default:
      result.error = "unknown_op";
  }
  return result;
}

// ---------- notifications (LINE Messaging API or a generic/Discord/Slack webhook) ----------
async function sendNotification(env, text) {
  try {
    if (env.LINE_CHANNEL_ACCESS_TOKEN && env.LINE_TARGET_ID) {
      // LINE_TARGET_ID can hold several group/user ids separated by commas,
      // so the Bot can notify more than one group at once.
      const targets = env.LINE_TARGET_ID.split(",").map((s) => s.trim()).filter(Boolean);
      for (const to of targets) {
        const res = await fetch("https://api.line.me/v2/bot/message/push", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer " + env.LINE_CHANNEL_ACCESS_TOKEN,
          },
          body: JSON.stringify({ to, messages: [{ type: "text", text }] }),
        });
        if (!res.ok) console.error("line push failed", to, res.status, await res.text());
      }
      return;
    }
    if (env.NOTIFY_WEBHOOK_URL) {
      const isDiscord = env.NOTIFY_WEBHOOK_URL.includes("discord.com");
      const body = isDiscord ? { content: text } : { text, content: text };
      const res = await fetch(env.NOTIFY_WEBHOOK_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) console.error("webhook notify failed", res.status, await res.text());
    }
  } catch (e) {
    console.error("notify failed", e);
  }
}

// ---------- waste-disposal / solvent-pickup reservations ----------
// kind "waste": 廃液・付着 (residue + the three waste-liquid categories).
// kind "pickup": 溶媒汲み出し (solvent draw-out), just a free-text solvent name.
const WASTE_ITEM_LABELS = [
  ["residue", "有機付着"],
  ["organic", "有機廃液"],
  ["water", "含水"],
  ["flammable", "難燃(黄1)"],
];
const WEEKDAY_KANJI = ["日", "月", "火", "水", "木", "金", "土"];

function formatDateLabel(dateStr) {
  const d = new Date(dateStr + "T00:00:00Z");
  const md = dateStr.slice(5).replace(/^0?(\d+)-0?(\d+)$/, "$1/$2");
  return md + "(" + WEEKDAY_KANJI[d.getUTCDay()] + ")";
}

// A little easter egg for whoever is currently a "ドタキャン常習者" (joined a
// slot, then flipped it to absent, too many times in the trailing window):
// their composed messages get flooded with chaotic emoji, and they get
// access to a slot machine that auto-reports a win to the notification
// channel. Tied to recent behavior, not a fixed member — eligibility is
// re-checked on every request.
const CHAOS_ABSENCE_WINDOW_DAYS = 30;
const CHAOS_ABSENCE_THRESHOLD = 3;
const CHAOS_EMOJI = [
  "🌈", "🥳", "🫪", "😹", "👊", "👹", "🥵", "👶", "💋", "👰🏻‍♂️",
  "🧌", "🧜🏿‍♂️", "🫃🏻", "👨🏻‍❤️‍💋‍👨🏿", "✨", "👙", "🩱", "👑", "🌝", "🏩", "💕",
];
function pickChaosEmoji() {
  return CHAOS_EMOJI[Math.floor(Math.random() * CHAOS_EMOJI.length)];
}
function chaosLine(line) {
  const pre = Array.from({ length: 2 + Math.floor(Math.random() * 3) }, pickChaosEmoji).join("");
  const post = Array.from({ length: 2 + Math.floor(Math.random() * 3) }, pickChaosEmoji).join("");
  return pre + " " + line + " " + post;
}

async function countRecentAbsences(env, memberId) {
  if (!memberId) return 0;
  const cutoff = new Date(Date.now() - CHAOS_ABSENCE_WINDOW_DAYS * 86400000).toISOString().slice(0, 10);
  const { results } = await env.DB.prepare("SELECT data FROM days WHERE date >= ?").bind(cutoff).all();
  let count = 0;
  for (const row of results) {
    let data;
    try {
      data = JSON.parse(row.data);
    } catch (e) {
      continue;
    }
    for (const key of ["slot1", "slot2"]) {
      const s = data[key];
      if (s && s.memberId === memberId && s.status === "absent") count++;
    }
  }
  return count;
}

// True if this member's most recent 2 assigned slots (across all of
// `days`, newest first) were BOTH marked absent with no successful
// attendance in between — i.e. they're currently on a 2-in-a-row streak,
// even if that's not (yet) 3 within the trailing 30 days.
async function hasTwoConsecutiveAbsences(env, memberId) {
  if (!memberId) return false;
  const { results } = await env.DB.prepare("SELECT data FROM days ORDER BY date DESC").all();
  let consecutive = 0;
  for (const row of results) {
    let data;
    try {
      data = JSON.parse(row.data);
    } catch (e) {
      continue;
    }
    const slots = [data.slot1, data.slot2].filter((s) => s && s.memberId === memberId);
    for (const s of slots) {
      if (s.status === "absent") {
        consecutive++;
        if (consecutive >= 2) return true;
      } else {
        return false; // most recent-so-far assignment wasn't absent — streak already broken
      }
    }
  }
  return false;
}

// Temporary manual overrides, per request: force chaos-mode on for these
// members through the end of this month regardless of their actual recent
// dotakyan count. `slot` controls the slot machine specifically — 山本
// wants the chaos look/emoji flooding but not the slot machine or its
// win-report notification. Remove (or move the date) after 2026-12-31.
const CHAOS_MANUAL_OVERRIDES = [
  { memberId: "takahashi", until: "2026-12-31", slot: true },
  { memberId: "yamamoto", until: "2026-12-31", slot: false },
];

function findChaosOverride(memberId) {
  const today = jstDateStr(0);
  return CHAOS_MANUAL_OVERRIDES.find((o) => o.memberId === memberId && today <= o.until) || null;
}

async function isChaosEligible(env, memberId) {
  if (!memberId) return false;
  if (findChaosOverride(memberId)) return true;
  if (await hasTwoConsecutiveAbsences(env, memberId)) return true;
  return (await countRecentAbsences(env, memberId)) >= CHAOS_ABSENCE_THRESHOLD;
}

async function isSlotEligible(env, memberId) {
  if (!memberId) return false;
  const override = findChaosOverride(memberId);
  if (override) return override.slot;
  if (await hasTwoConsecutiveAbsences(env, memberId)) return true;
  return (await countRecentAbsences(env, memberId)) >= CHAOS_ABSENCE_THRESHOLD;
}

function buildReservationMessage(kind, targetDate, startTime, endTime, items, chaos) {
  const lines = [formatDateLabel(targetDate)];
  if (kind === "pickup") {
    lines.push((items.solvent || "溶媒") + "汲み出し");
  } else if (kind === "tour") {
    lines.push(items.name ? "🏫 研究室見学（" + items.name + "）" : "🏫 研究室見学");
  } else {
    for (const [key, label] of WASTE_ITEM_LABELS) {
      const n = Number(items[key]) || 0;
      if (n > 0) lines.push(label + "×" + n);
    }
  }
  lines.push(kind === "tour" ? startTime : startTime + "-" + endTime);
  lines.push("お願いします！");
  if (chaos) return lines.map(chaosLine).join("\n");
  return lines.join("\n");
}

async function handleSlotSpin(req, env) {
  const { memberId } = await getAuthMemberId(req, env);
  if (!(await isSlotEligible(env, memberId))) return json({ error: "forbidden" }, 403);
  const win = Math.random() < 0.5;
  let emojis;
  if (win) {
    const e = pickChaosEmoji();
    emojis = [e, e, e];
  } else {
    emojis = [pickChaosEmoji(), pickChaosEmoji(), pickChaosEmoji()];
    if (emojis[0] === emojis[1] && emojis[1] === emojis[2]) emojis[2] = pickChaosEmoji();
  }
  if (win) {
    const text = chaosLine(
      "🎰🎉当たり〜！！" +
        memberName(memberId) +
        "が引いた絵文字: " +
        emojis.join("") +
        "🎉🎰\n掃除頑張ろうとして偉い！"
    );
    await sendNotification(env, text);
  }
  return json({ ok: true, win, emojis });
}

async function handleListReservations(env) {
  const { results } = await env.DB.prepare(
    "SELECT id, kind, target_date, start_time, end_time, items, message, done FROM reservations ORDER BY target_date, start_time"
  ).all();
  const reservations = results.map((r) => ({
    id: r.id,
    kind: r.kind,
    targetDate: r.target_date,
    startTime: r.start_time,
    endTime: r.end_time,
    items: JSON.parse(r.items),
    message: r.message,
    done: !!r.done,
  }));
  return reservations;
}

async function handleCreateReservation(req, env) {
  const { memberId } = await getAuthMemberId(req, env);
  const body = await req.json().catch(() => ({}));
  const { kind, targetDate, startTime, endTime, items } = body;
  if (kind !== "waste" && kind !== "pickup" && kind !== "tour") return json({ error: "bad_kind" }, 400);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(targetDate || "")) return json({ error: "bad_date" }, 400);
  if (!/^\d{2}:\d{2}$/.test(startTime || "") || !/^\d{2}:\d{2}$/.test(endTime || "")) {
    return json({ error: "bad_time" }, 400);
  }
  let safeItems = {};
  if (kind === "pickup") {
    safeItems = { solvent: String(items && items.solvent ? items.solvent : "").slice(0, 60) };
    if (!safeItems.solvent) return json({ error: "bad_items" }, 400);
  } else if (kind === "waste") {
    safeItems = WASTE_ITEM_LABELS.reduce((acc, [key]) => {
      acc[key] = Math.max(0, Math.min(99, Number(items && items[key]) || 0));
      return acc;
    }, {});
    if (WASTE_ITEM_LABELS.every(([key]) => safeItems[key] === 0)) return json({ error: "bad_items" }, 400);
  } else if (kind === "tour") {
    safeItems = { name: String(items && items.name ? items.name : "").slice(0, 60) };
  }
  const chaos = await isChaosEligible(env, memberId);
  const message = buildReservationMessage(kind, targetDate, startTime, endTime, safeItems, chaos);
  const res = await env.DB.prepare(
    "INSERT INTO reservations (kind, target_date, start_time, end_time, items, message, done, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)"
  )
    .bind(kind, targetDate, startTime, endTime, JSON.stringify(safeItems), message, new Date().toISOString())
    .run();
  // Announce every reservation to the group as soon as it's made (the
  // in-app day-of popup, further down, is the separate same-day reminder
  // for whoever opens the app that day), plus a personal DM to everyone
  // who's linked their LINE account.
  await sendNotification(env, message);
  await sendToAllLinkedMembers(env, message);
  return json({ ok: true, id: res.meta.last_row_id, message });
}

async function handleReservationDone(req, env, id) {
  const body = await req.json().catch(() => ({}));
  const done = body.done === false ? 0 : 1;
  const res = await env.DB.prepare("UPDATE reservations SET done = ? WHERE id = ?").bind(done, id).run();
  if (res.meta.changes === 0) return json({ error: "not_found" }, 404);
  return json({ ok: true });
}

async function handleDeleteReservation(env, id) {
  const res = await env.DB.prepare("DELETE FROM reservations WHERE id = ?").bind(id).run();
  if (res.meta.changes === 0) return json({ error: "not_found" }, 404);
  return json({ ok: true });
}

async function handleDayOp(req, env, date) {
  const { memberId } = await getAuthMemberId(req, env);
  const body = await req.json().catch(() => ({}));
  const op = body.op;
  if (!memberId) return json({ error: "not_logged_in" }, 401);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: "bad_date" }, 400);

  for (let attempt = 0; attempt < 3; attempt++) {
    const { data, version } = await loadDay(env, date);
    const result = applyOp(data, op, memberId, body);
    if (result.error) return json({ error: result.error }, 409);
    const ok = await saveDay(env, date, data, version);
    if (ok) {
      if (op === "request") {
        const slotKey = body.slot;
        const occupant = data[slotKey];
        if (occupant) {
          const md = date.slice(5).replace("-", "/");
          const text =
            "🔄 " +
            md +
            "の交代リクエスト: " +
            memberName(memberId) +
            "さん → " +
            (occupant.name || memberName(occupant.memberId)) +
            "さんへ。アプリで承認/却下してください。";
          await sendIndividual(env, occupant.memberId, text);
        }
      }
      return json({ ok: true, day: data });
    }
    // version conflict: retry
  }
  return json({ error: "busy" }, 409);
}

// ---------- Web Push (native "allow notifications" push to the phone) ----------
async function handlePushPublicKey(env) {
  return json({ publicKey: env.VAPID_PUBLIC_KEY || null });
}

async function handlePushSubscribe(req, env) {
  const { memberId } = await getAuthMemberId(req, env);
  const body = await req.json().catch(() => ({}));
  const sub = body.subscription;
  if (!sub || !sub.endpoint || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) {
    return json({ error: "invalid_subscription" }, 400);
  }
  await env.DB.prepare(
    "INSERT INTO push_subscriptions (endpoint, p256dh, auth, member_id, created_at) VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, member_id = excluded.member_id"
  )
    .bind(sub.endpoint, sub.keys.p256dh, sub.keys.auth, memberId || null, new Date().toISOString())
    .run();
  return json({ ok: true });
}

async function handlePushUnsubscribe(req, env) {
  const body = await req.json().catch(() => ({}));
  if (!body.endpoint) return json({ error: "invalid_subscription" }, 400);
  await env.DB.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").bind(body.endpoint).run();
  return json({ ok: true });
}

async function sendPushToAll(env, title, body) {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY) return; // not configured — no-op
  const vapid = {
    subject: env.VAPID_SUBJECT,
    publicKey: env.VAPID_PUBLIC_KEY,
    privateKey: env.VAPID_PRIVATE_KEY,
  };
  const { results } = await env.DB.prepare("SELECT endpoint, p256dh, auth FROM push_subscriptions").all();
  const message = { data: { title, body }, options: { ttl: 3600 } };
  await Promise.all(
    results.map(async (row) => {
      const subscription = {
        endpoint: row.endpoint,
        expirationTime: null,
        keys: { p256dh: row.p256dh, auth: row.auth },
      };
      try {
        const payload = await buildPushPayload(message, subscription, vapid);
        const res = await fetch(subscription.endpoint, payload);
        if (res.status === 404 || res.status === 410) {
          await env.DB.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").bind(row.endpoint).run();
        }
      } catch (e) {
        console.error("push failed", e);
      }
    })
  );
}

// ---------- scheduled reminders (cron) ----------
function jstDateStr(offsetDays) {
  const d = new Date(Date.now() + 9 * 3600 * 1000 + offsetDays * 86400000);
  return d.toISOString().slice(0, 10);
}

async function runReminder(cronExpr, env) {
  if (cronExpr === "0 22 * * 6") {
    // Sunday 07:00 JST — nudge everyone to plan next week's roster
    await sendPushToAll(
      env,
      "🧹 来週の掃除当番を決めましょう",
      "まだ空いている日があれば、アプリから参加登録をお願いします。"
    );
    return;
  }
  const isMorningCheck = cronExpr === "0 22 * * *"; // 07:00 JST — check today
  const targetDate = isMorningCheck ? jstDateStr(0) : jstDateStr(1); // evening cron checks tomorrow

  // Lab-tour bookings get a same-day reminder too, regardless of when they
  // were made (weekend-eligible, unlike the cleaning-staffing check below).
  if (isMorningCheck) {
    const { results: tours } = await env.DB
      .prepare("SELECT message FROM reservations WHERE kind = 'tour' AND target_date = ? AND done = 0")
      .bind(targetDate)
      .all();
    for (const row of tours) {
      await sendNotification(env, "⏰ 本日の予定です\n" + row.message);
      await sendToAllLinkedMembers(env, "⏰ 本日の予定です\n" + row.message);
    }
  }

  const dow = new Date(targetDate + "T00:00:00Z").getUTCDay();
  if (dow === 0 || dow === 6) return; // weekend, nothing scheduled

  const row = await env.DB.prepare("SELECT data FROM days WHERE date = ?").bind(targetDate).first();
  let data = {};
  if (row) {
    try {
      data = JSON.parse(row.data);
    } catch (e) {
      /* ignore */
    }
  }
  const names = [];
  for (const key of ["slot1", "slot2"]) {
    const s = data[key];
    if (s && s.memberId && s.status !== "absent") names.push(s.name || memberName(s.memberId));
  }
  if (names.length >= 2) return; // fully staffed already

  const label = isMorningCheck ? "本日" : "明日";
  const md = targetDate.slice(5).replace("-", "/");
  const text =
    names.length === 0
      ? "🧹 " + label + "(" + md + ")の掃除当番がまだ誰も登録されていません。参加できる人はアプリから登録してください。"
      : "🧹 " + label + "(" + md + ")の掃除当番は" + names[0] + "さんのみです。もう1人募集中です。";
  await sendNotification(env, text);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;

    if (path === "/api/me" && req.method === "GET") return handleMe(req, env);
    if (path === "/api/claim" && req.method === "POST") return handleClaim(req, env);
    if (path === "/api/release" && req.method === "POST") return handleRelease(req, env);
    if (path === "/api/state" && req.method === "GET") return handleState(env);
    if (path === "/api/config" && req.method === "GET") return handleConfig(env);
    if (path === "/api/admin/period" && req.method === "POST") return handleAdminPeriod(req, env);
    if (path === "/api/admin/holidays" && req.method === "POST") return handleAdminHolidays(req, env);
    if (path === "/api/admin/appname" && req.method === "POST") return handleAdminAppName(req, env);
    if (path === "/api/line/webhook" && req.method === "POST") return handleLineWebhook(req, env);
    if (path === "/api/admin/line-debug" && req.method === "GET") return handleLineDebug(req, env);
    if (path === "/api/push/public-key" && req.method === "GET") return handlePushPublicKey(env);
    if (path === "/api/push/subscribe" && req.method === "POST") return handlePushSubscribe(req, env);
    if (path === "/api/push/unsubscribe" && req.method === "POST") return handlePushUnsubscribe(req, env);

    const dayMatch = path.match(/^\/api\/day\/(\d{4}-\d{2}-\d{2})$/);
    if (dayMatch && req.method === "POST") return handleDayOp(req, env, dayMatch[1]);

    if (path === "/api/reservations" && req.method === "POST") return handleCreateReservation(req, env);
    const reservationMatch = path.match(/^\/api\/reservations\/(\d+)$/);
    if (reservationMatch && req.method === "DELETE") return handleDeleteReservation(env, reservationMatch[1]);
    const reservationDoneMatch = path.match(/^\/api\/reservations\/(\d+)\/done$/);
    if (reservationDoneMatch && req.method === "POST") return handleReservationDone(req, env, reservationDoneMatch[1]);
    if (path === "/api/slot/spin" && req.method === "POST") return handleSlotSpin(req, env);

    if (path.startsWith("/api/")) return json({ error: "not_found" }, 404);

    if (path === "/manifest.json" && req.method === "GET") return handleManifest(env);

    const assetRes = await env.ASSETS.fetch(req);
    if (path === "/" || path === "/index.html") {
      // Belt-and-suspenders against iOS WKWebView's home-screen "Web Clip"
      // launch path reusing a stale cached copy of the shell even after the
      // icon is deleted and re-added (that only clears the web-clip itself,
      // not Safari's shared HTTP cache) — never let this document be cached
      // at all, by the CDN or the device.
      const res = new Response(assetRes.body, assetRes);
      res.headers.set("cache-control", "no-store");
      return res;
    }
    return assetRes;
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runReminder(event.cron, env));
  },
};
