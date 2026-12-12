require('dotenv').config();
const {
  Client, GatewayIntentBits, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  ModalBuilder, TextInputBuilder, TextInputStyle, StringSelectMenuBuilder,
  MessageFlags, PermissionFlagsBits, EmbedBuilder, AttachmentBuilder, Options,
} = require('discord.js');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const { monitorEventLoopDelay } = require('perf_hooks');
const { Player, useQueue, QueueRepeatMode } = require('discord-player');
const { DefaultExtractors } = require('@discord-player/extractor');
const { YoutubeExtractor } = require('discord-player-youtubei');

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMessages, // ใช้ลบข้อความในห้องเพลง (ไม่ต้องเปิด Message Content Intent)
  ],
  // ลดแรม/CPU: ไม่เก็บข้อความ/รีแอ็กชันไว้เกินจำเป็น และกวาดข้อความเก่าทิ้งเป็นระยะ
  ...(Options?.cacheWithLimits ? {
    makeCache: Options.cacheWithLimits({
      ...Options.DefaultMakeCacheSettings,
      MessageManager: 20, ReactionManager: 0, PresenceManager: 0,
      // แคชที่บอทเพลงไม่ได้ใช้ ปิดไว้ประหยัดแรม
      ThreadManager: 0, ThreadMemberManager: 0, GuildBanManager: 0, GuildInviteManager: 0, GuildStickerManager: 0,
      GuildScheduledEventManager: 0, StageInstanceManager: 0, AutoModerationRuleManager: 0, GuildEmojiManager: 0, BaseGuildEmojiManager: 0,
    }),
    sweepers: { ...Options.DefaultSweeperSettings, messages: { interval: 120, lifetime: 300 } },
  } : {}),
});

const player = new Player(client);

// ค่าเริ่มต้น = ปิด (เสียงตรงต้นฉบับ ไม่ปั๊มเสียงเบา/ดังกลางเพลง)
// ตัว normalizer (dynaudnorm) จะปรับความดังตลอดเวลา ทำให้เสียง "เดี๋ยวเบาเดี๋ยวดัง" ใส่ NORMALIZE=on ใน .env ถ้าอยากเปิด
const NORMALIZE = (process.env.NORMALIZE || 'off').toLowerCase() === 'on';
// LIGHT_AUDIO=on ปิดตัวประมวลผลเสียงใน JS (อีควอไลเซอร์/biquad/resampler) ลด CPU ได้อีก แต่เคยทำให้ปรับเสียง (volume) ใช้ไม่ได้ ลองเปิดแล้วเช็คปุ่มเสียงด้วย
const LIGHT_AUDIO = (process.env.LIGHT_AUDIO || 'off').toLowerCase() === 'on';

const searchCache = new Map(); // userId -> tracks[]
const EPHEMERAL = MessageFlags.Ephemeral;
const WHITE = 0xffffff;

// ---------- ค้นหา + จัดอันดับเพลง (v6: เจอเพลงมากขึ้น) ----------
// คำพวกนี้ "ลดอันดับ" ไม่ได้ตัดทิ้งแล้ว (ถ้าเพลงปกติมีน้อย ยังเห็นตัวเลือกพวกนี้อยู่ท้ายลิสต์)
const BAD_WORDS = [
  'remix', 'cover', 'nightcore', 'sped up', 'speed up', 'slowed', 'reverb',
  '8d', 'karaoke', 'instrumental', 'bass boosted', 'mashup', 'live',
  'loop', '1 hour', 'reaction', 'tutorial',
];
const OFFICIAL_AUTHOR = /(- topic$|vevo|official|records|recordings|entertainment|music group|music$|label|gmm|rs\b|bec|genie|warner|sony|universal)/;
const norm = (x) => (x || '').toLowerCase().replace(/[^a-z0-9\u0e00-\u0e7f]/g, '');
// หมดเวลา = คืน null (ล้างตัวจับเวลาทิ้งเมื่อเสร็จก่อน ไม่ให้ค้างในหน่วยความจำ)
const withTimeout = (p, ms) => {
  let t;
  return Promise.race([p, new Promise((r) => { t = setTimeout(() => r(null), ms); })]).finally(() => clearTimeout(t));
};

function isOfficial(t, query) {
  const author = (t.author || '').toLowerCase();
  if (OFFICIAL_AUTHOR.test(author)) return true;
  const a = norm(t.author);
  return a.length >= 3 && norm(query).includes(a); // ช่องของศิลปินเอง
}

function rankTracks(tracks, query) {
  const q = query.toLowerCase().trim();
  const qTokens = q.split(/\s+/).map(norm).filter((x) => x.length >= 2);
  const seen = new Set();
  const cands = [];

  tracks.forEach((t, idx) => {
    if (!t || !t.title) return;
    const title = t.title.toLowerCase();
    const author = (t.author || '').toLowerCase();
    const key = t.url || `${title}|${author}`;
    const key2 = `${norm(title)}|${norm(author)}`;
    if (seen.has(key) || seen.has(key2)) return;
    seen.add(key); seen.add(key2);

    const dur = t.durationMS || 0;
    if (dur && (dur > 20 * 60_000 || dur < 30_000)) return; // ตัดคลิปยาว/สั้นเกิน

    let bad = false;
    for (const w of BAD_WORDS) {
      const re = new RegExp(`(^|[^a-z0-9])${w}([^a-z0-9]|$)`);
      if (re.test(title) && !q.includes(w)) { bad = true; break; }
    }

    const off = isOfficial(t, query);
    let score = off ? 100 : 0;
    if (/- topic$/.test(author)) score += 10;
    if (title.includes('official')) score += 5;
    if (bad) score -= 150;

    // ความตรงกับคำค้น (ชื่อเพลง + ศิลปิน)
    if (qTokens.length) {
      const hay = norm(`${t.title} ${t.author}`);
      const hit = qTokens.filter((tok) => hay.includes(tok)).length;
      score += (hit / qTokens.length) * 40;
    }
    score += Math.min(15, Math.log10((Number(t.views) || 0) + 1) * 2);
    cands.push({ t, score, idx, off });
  });

  cands.sort((a, b) => b.score - a.score || a.idx - b.idx);
  const officialOnly = cands.some((c) => c.off && c.score > 0);
  return { tracks: cands.map((c) => ({ track: c.t, off: c.off })), officialOnly };
}

async function searchTracks(q, user) {
  await waitYtRefresh(); // กำลังสร้างเซสชัน YouTube ใหม่ รอให้เสร็จก่อน (ปกติแค่ไม่กี่วิ และเริ่มไปตั้งแต่กดปุ่มค้นหาแล้ว)
  if (/^https?:\/\//i.test(q)) { // ลิงก์ ไม่ต้องจัดอันดับ
    const r = await withTimeout(player.search(q, { requestedBy: user }).catch(() => null), 15_000);
    return { tracks: (r?.tracks || []).slice(0, 15).map((track) => ({ track, off: true })), officialOnly: true };
  }
  const queries = [q, `${q} official audio`]; // 2 คำค้นพอ (เดิม 4 หนักมือถือ)
  const results = await Promise.all(
    queries.map((x) => withTimeout(player.search(x, { requestedBy: user }).catch(() => null), 12_000)),
  );
  const all = results.flatMap((r) => r?.tracks || []);
  return rankTracks(all, q);
}

// ---------- ตั้งค่าห้อง (เก็บในไฟล์ settings.json) ----------
const SETTINGS_FILE = path.join(__dirname, 'settings.json');
let settings = {};
try { settings = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch { settings = {}; }
const getVol = (gid) => Number(settings[`vol:${gid}`]) || 100;
// เขียนไฟล์แบบหน่วงรวมหลายครั้งเป็นรอบเดียว และไม่บล็อก event loop (เดิมเขียนแบบ sync ทุกครั้งที่ปรับค่า)
let saveTimer = null;
const saveSettings = () => {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    fs.writeFile(SETTINGS_FILE, JSON.stringify(settings, null, 2), (e) => { if (e) console.error('[settings]', e.message); });
  }, 300);
  saveTimer.unref?.();
};
process.on('exit', () => { if (saveTimer) { try { fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2)); } catch { /* ไม่เป็นไร */ } } });

// ---------- อีโมจิปุ่ม (รูปไอคอนที่อัปโหลดเป็นอีโมจิของบอท) ----------
// รัน `node upload-emojis.js` ครั้งเดียวเพื่อสร้าง emojis.json ถ้ายังไม่มีไฟล์นี้ จะใช้อีโมจิมาตรฐานเดิมแทน
let EMOJI_IDS = {};
try { EMOJI_IDS = JSON.parse(fs.readFileSync(path.join(__dirname, 'emojis.json'), 'utf8')); } catch { EMOJI_IDS = {}; }
const btnEmoji = (name, fallback) => (EMOJI_IDS[name] ? { id: EMOJI_IDS[name], name } : fallback);
// อีโมจิในข้อความ embed: ใช้เฉพาะ custom emoji ถ้ายังไม่มี id จะไม่แสดงอะไร (ไม่ใช้อีโมจิมาตรฐาน)
const ANIMATED = new Set(['stplay', 'stload', 'stseek']); // อีโมจิขยับ (GIF) ใช้รูปแบบ <a:ชื่อ:id>
const icRaw = (name, fallback = '') => (EMOJI_IDS[name] ? `<${ANIMATED.has(name) ? 'a' : ''}:${name}:${EMOJI_IDS[name]}>` : fallback);
const ic = (name) => (EMOJI_IDS[name] ? `${icRaw(name)} ` : '');

// สีของ embed ตามสถานะ
const COLOR = { play: 0xe5e7eb, pause: 0xffb020, load: 0x7dd3fc, seek: 0xa78bfa, idle: 0x52525b };

// ---------- แผงควบคุม ----------
// แถวปุ่มของแผงมีแค่ไม่กี่แบบ (ขึ้นกับ busy/หยุด/ลูป/สุ่ม) สร้างครั้งเดียวแล้วใช้ซ้ำ ไม่ต้องสร้างปุ่มใหม่ทุกวินาที
const rowCache = new Map();
const panel = (queue, gidArg) => {
  const gid = queue?.guild?.id ?? gidArg;
  // กำลังโหลดเพลง/กรอเวลา/สลับลูป = ปิดทุกปุ่ม (กดไม่ได้ สีจาง) จนกว่าจะเสร็จ
  const sk = gid ? seekState.get(gid) : null;
  const busy = !!gid && (loadingGuilds.has(gid) || ctlOn(gid) || (!!sk && !sk.finishing));
  const loopOn = queue?.repeatMode === QueueRepeatMode.TRACK;
  // ปุ่มเล่น/หยุดสลับสัญลักษณ์: กำลังเล่น = ▐▐ (กดเพื่อหยุด) / หยุดอยู่ = ▶ (กดเพื่อเล่นต่อ)
  const ss = seekState.get(queue?.guild?.id); // ระหว่างกรอบอทหยุดเสียงชั่วคราว ให้ดูสถานะก่อนกรอแทน
  const paused = ss ? ss.wasPaused : !!queue?.node?.isPaused();
  const auto = !!gid && autoGuilds.has(gid);
  const key = `${busy ? 1 : 0}${paused ? 1 : 0}${loopOn ? 1 : 0}${auto ? 1 : 0}`;
  const hit = rowCache.get(key);
  if (hit) return hit;
  const rows = [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('search').setEmoji(btnEmoji('search', '🔍')).setLabel('ค้นหา').setStyle(ButtonStyle.Primary).setDisabled(busy),
      new ButtonBuilder().setCustomId('pause').setEmoji(paused ? btnEmoji('play', '▶️') : btnEmoji('pause', '⏸️')).setStyle(ButtonStyle.Secondary).setDisabled(busy),
      new ButtonBuilder().setCustomId('skip').setEmoji(btnEmoji('skip', '⏭️')).setStyle(ButtonStyle.Secondary).setDisabled(busy),
      // ลูปเพลงเปิดอยู่ = สีเขียว
      new ButtonBuilder().setCustomId('loop').setEmoji(btnEmoji('loop', '🔁')).setStyle(loopOn ? ButtonStyle.Success : ButtonStyle.Secondary).setDisabled(busy),
      new ButtonBuilder().setCustomId('volume').setEmoji(btnEmoji('volume', '🔊')).setStyle(ButtonStyle.Secondary).setDisabled(busy),
    ),
    // แถว 2: เมนูเลือก "เพิ่มเติม" (select menu ต้องอยู่แถวของตัวเอง) กดได้ตลอด ปิดเฉพาะตอนกำลังโหลด/กรอ
    new ActionRowBuilder().addComponents(moreMenu(auto, busy)),
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('stop').setEmoji(btnEmoji('stop', '⏹️')).setLabel('หยุดทั้งหมด').setStyle(ButtonStyle.Danger).setDisabled(busy),
    ),
  ];
  rowCache.set(key, rows);
  return rows;
};

// ตั้งเสียง: คืน true ถ้าสำเร็จจริง และจำค่าไว้ใช้เพลงต่อ ๆ ไป
function applyVolume(queue, n) {
  let ok = false;
  try { ok = queue.node.setVolume(n) !== false; } catch (e) { console.error('setVolume:', e); }
  if (!ok) { // ทางสำรอง: สั่งที่ audio resource ตรง ๆ
    try {
      const vol = queue.dispatcher?.audioResource?.volume;
      if (vol?.setVolume) { vol.setVolume(n / 100); ok = true; }
    } catch (e) { console.error('resource volume:', e); }
  }
  if (!ok) {
    console.error('[volume] ตั้งไม่สำเร็จ',
      'dispatcher:', !!queue.dispatcher,
      'resource:', !!queue.dispatcher?.audioResource,
      'resource.volume:', !!queue.dispatcher?.audioResource?.volume);
  }
  if (ok) { settings[`vol:${queue.guild.id}`] = n; saveSettings(); }
  return ok;
}

// ---------- แผงหลัก: แสดงเพลงที่เล่น / สถานะลูป / รูปเพลง ----------
const panels = new Map(); // guildId -> ข้อความแผงล่าสุด

const idleSent = new Set(); // ห้องที่แผงตอนนี้เป็นหน้าว่างอยู่แล้ว (ไม่ต้องส่งหน้าว่าง+อัปโหลดแบนเนอร์ซ้ำ)
function setPanel(gid, m) {
  idleSent.delete(gid);
  const old = panels.get(gid);
  if (old && old.id !== m.id) old.delete().catch(() => {}); // ลบแผงเก่า ไม่ให้มีซ้ำ
  panels.set(gid, m);
  panelOkAt.set(gid, Date.now());
  settings[`panel:${gid}`] = m.id; // จำไว้ลบตอนเปิดบอทรอบหน้า
  saveSettings();
}

// ตอนเปิดบอท: ล้างข้อความในห้องเพลง (ล่าสุด 100 ข้อความ, อายุไม่เกิน 14 วัน) + ลบแผงเก่า แล้วส่งแผงใหม่ 1 อัน
async function resetChannels() {
  for (const [gid, chId] of Object.entries(settings)) {
    if (gid.includes(':')) continue; // ข้ามคีย์ vol:/panel:
    try {
      const ch = await client.channels.fetch(chId);
      if (!ch?.isTextBased()) continue;
      const msgs = await ch.messages.fetch({ limit: 100 }).catch(() => null);
      if (msgs?.size) await ch.bulkDelete(msgs, true).catch(() => {});
      const oldId = settings[`panel:${gid}`];
      if (oldId) await ch.messages.delete(oldId).catch(() => {});
      const m = await withBannerFallback(() => ch.send(panelPayload(null, false, gid)));
      setPanel(gid, m);
    } catch (e) {
      console.error(`[reset] ห้อง ${chId}:`, e?.message || e);
    }
  }
}

// ตอนบอทถูกสั่งปิด: พยายามลบแผงก่อน (ถ้าโดนฆ่าทันทีจะทำไม่ทัน แต่ตอนเปิดใหม่จะล้างให้อยู่ดี)
async function deletePanels() {
  await Promise.all([...panels.values()].map((m) => m.delete().catch(() => {})));
}

function splitTitle(track) {
  const channel = (track.author || '').replace(/\s*-\s*Topic$/i, '');
  const title = track.title || '';
  const m = title.match(/^(.{1,60}?)\s[-\u2013\u2014]\s(.+)$/);
  if (!m) return { artist: channel, song: title, channel };
  // ถ้าชื่อช่องตรงกับท่อนหลังชื่อเพลง แปลว่าท่อนหลังคือศิลปิน (รูปแบบ "เพลง - ศิลปิน")
  const c = norm(channel);
  const r = norm(m[2]);
  if (r.length >= 3 && c.includes(r)) return { artist: m[2], song: m[1], channel };
  return { artist: m[1], song: m[2], channel };
}

// แปลง "1:30" หรือ "1:02:30" เป็นมิลลิวินาที (ผิดรูปแบบคืน null)
function parseTime(str) {
  const parts = String(str).trim().split(':');
  if (parts.length < 2 || parts.length > 3 || parts.some((x) => !/^\d{1,2}$/.test(x))) return null;
  const nums = parts.map(Number);
  if (nums.slice(1).some((x) => x > 59)) return null;
  const [h, m, sec] = nums.length === 3 ? nums : [0, nums[0], nums[1]];
  return ((h * 60 + m) * 60 + sec) * 1000;
}

const fmtMs = (ms) => {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const pad = (x) => String(x).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
};

// ---------- นาฬิกาบนแผง (ให้ตรงกับเสียงที่ได้ยินมากที่สุด) ----------
// เดิม: ส่งแผงทุก 1 วิแบบตั้งเวลาตายตัว ไม่สัมพันธ์กับจังหวะเพลง + ไม่ชดเชยเวลาที่ข้อความวิ่งไป Discord
//       เลขบนจอเลยช้ากว่าเสียงจริง 0.5–1.5 วิ และบางวิค้าง/กระโดด
// ตอนนี้:
// 1) ตำแหน่งเพลงเดินตามนาฬิกาจริงแบบนุ่ม (smoothPos) ค่อยๆ ตามค่าจริงจากตัวเล่น ซิงก์ใหม่ทันทีถ้าเพี้ยนเกิน 0.8 วิ (กรอ/เปลี่ยนเพลง)
// 2) วัดว่าแก้ข้อความใช้เวลาไป-กลับเท่าไร (RTT) แล้วส่งล่วงหน้าครึ่งหนึ่ง = ข้อความไปโผล่ตอนเพลงถึงวินาทีนั้นพอดี
//    ปรับเองได้ด้วย CLOCK_OFFSET_MS ใน .env (บวก = เลขขึ้นเร็วขึ้น, ลบ = ช้าลง)
// 3) ตัวส่งเช็กทุก 50 ms แล้วส่งตอน "ข้ามวินาที" พอดี (ไม่ใช่ทุก 1 วิตายตัว) ไม่ถอยหลัง ไม่ส่งซ้อน
//    และดูโควตาแก้ข้อความของ Discord ก่อนส่ง: ถ้าโควตาหมด รอรอบใหม่แล้วส่งเวลาล่าสุด (ไม่ส่งของเก่าที่ไปถึงช้า)
const CLOCK_OFFSET_MS = Number(process.env.CLOCK_OFFSET_MS) || 0;
const clockBase = new Map();  // gid -> { id, base, at } ตำแหน่งเพลงแบบนุ่ม
const clockShown = new Map(); // gid -> { id, sec } วินาทีที่ส่งขึ้นแผงล่าสุด
const editRtt = { ewma: 400, samples: [] }; // เวลาแก้ข้อความไป-กลับ (ms)

function smoothPos(queue) {
  const raw = currentMs(queue);
  const gid = queue?.guild?.id;
  const id = queue?.currentTrack?.id;
  if (!gid || !id) return raw;
  let paused = false;
  try { paused = queue.node.isPaused(); } catch { /* ไม่เป็นไร */ }
  if (paused) { clockBase.delete(gid); return raw; } // หยุดอยู่ = ค่าจริงนิ่งๆ
  const now = Date.now();
  const c = clockBase.get(gid);
  const exp = c && c.id === id ? c.base + (now - c.at) : null;
  if (exp == null || Math.abs(raw - exp) > 800) {
    clockBase.set(gid, { id, base: raw, at: now });
    return raw;
  }
  const diff = raw - exp; // ค่าดิบขยับทีละ 20 ms ตามเฟรมเสียง ตามทีละนิดไม่ให้เลขกระตุก
  if (Math.abs(diff) > 60) c.base += diff * 0.05;
  return c.base + (now - c.at);
}

// ใช้ค่ากลาง (median) ของ 30 ครั้งล่าสุด ไม่ให้ครั้งที่ช้าผิดปกติ (โดนจำกัดความถี่) ดึงค่าเพี้ยน
function recordRtt(ms) {
  if (!(ms >= 0)) return;
  editRtt.samples.push(ms);
  if (editRtt.samples.length > 30) editRtt.samples.shift();
  const ok = editRtt.samples.filter((x) => x < 3000).sort((a, b) => a - b);
  if (ok.length) editRtt.ewma = ok[Math.floor(ok.length / 2)];
}
const pctl = (arr, p) => { if (!arr.length) return 0; const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };

const clockLead = () => Math.max(0, Math.min(1500, editRtt.ewma * 0.5 + CLOCK_OFFSET_MS));

// คำนวณวินาทีที่ควรโชว์ตอนนี้ คืน { sec, changed }
function clockSec(queue) {
  const gid = queue.guild.id;
  const id = queue.currentTrack?.id;
  const pos = smoothPos(queue);
  let paused = false;
  try { paused = queue.node.isPaused(); } catch { /* ไม่เป็นไร */ }
  if (paused) { clockShown.delete(gid); return { sec: Math.floor(pos / 1000), changed: false }; }
  const target = Math.max(0, Math.floor((pos + clockLead()) / 1000));
  const s = clockShown.get(gid);
  if (!s || s.id !== id || Math.abs(target - s.sec) >= 3) { // เพลงใหม่/กรอ: ไปเวลาใหม่เลย
    clockShown.set(gid, { id, sec: target });
    return { sec: target, changed: true };
  }
  if (target > s.sec) { s.sec = target; return { sec: target, changed: true }; } // เดินหน้า (ถ้าตามหลังก็ตามทันทีเดียว)
  return { sec: s.sec, changed: false }; // เพี้ยนถอยหลังนิดหน่อย = ค้างเลขเดิมไว้ ไม่ถอยหลัง
}

// เวลาที่ใช้วาดแผง: ใช้วินาทีเดียวกับที่ตัวส่งเลือกไว้ (ปุ่มกดอื่นๆ ก็โชว์เลขเดียวกัน ไม่แกว่ง)
function shownMs(queue) {
  const s = clockShown.get(queue.guild.id);
  let paused = false;
  try { paused = queue.node.isPaused(); } catch { /* ไม่เป็นไร */ }
  if (!paused && s && s.id === queue.currentTrack?.id) {
    const chk = clockSec(queue); // กันกรณีกรอ/เปลี่ยนเพลงที่ตัวส่งยังไม่ทันเห็น
    return chk.sec * 1000;
  }
  return Math.floor(smoothPos(queue) / 1000) * 1000;
}

function durationLine(track, queue) {
  const dur = track.durationMS || 0;
  const total = dur ? fmtMs(dur) : (track.duration || '?');
  const len = 13;
  const barAt = (frac) => {
    const idx = Math.max(0, Math.min(len - 1, Math.round(frac * (len - 1))));
    return icRaw('barfill', '━').repeat(idx) + icRaw('barhead', '●') + icRaw('barempty', '─').repeat(len - 1 - idx);
  };

  // กำลังกรออยู่: โชว์เวลาเป้าหมายทันที ไม่ต้องรอสตรีมโหลดเสร็จ
  const ss = seekState.get(queue?.guild?.id);
  const ms = Math.max(0, Math.min(ss ? ss.target : shownMs(queue), dur || Infinity));
  return `${ic('clock')}**${fmtMs(ms)}** / ${total}${dur ? `\n${barAt(ms / dur)}` : ''}`;
}

// รูปแบนเนอร์ตอนยังไม่เล่นเพลง (ตั้งใน .env เป็น BANNER_URL เพื่อเปลี่ยนโดยไม่ต้องแก้โค้ด)
const BANNER_URL = process.env.BANNER_URL
  || 'https://cdn.discordapp.com/attachments/1461642889808314369/1560817474662826014/file_000000001b1082079b3cda02bc110cfe.png?ex=6ad4180c&is=6ad2c68c&hm=147e48efa50219ce78a4a448f9300c3b11551994ef25d9b3439524abe45d2baf&';

// ถ้ามีไฟล์ banner.png วางข้าง index.js จะแนบรูปเองจากเครื่อง (Discord โหลดได้แน่นอน)
const BANNER_FILE = path.join(__dirname, 'banner.png');
const HAS_BANNER = fs.existsSync(BANNER_FILE);
let bannerUploadOk = HAS_BANNER; // ถ้าอัปโหลดไฟล์แนบพัง จะสลับไปใช้ BANNER_URL อัตโนมัติ

// รันคำสั่งส่ง/แก้ข้อความแผง ถ้าพังเพราะแนบรูปไม่ได้ ให้ลองใหม่โดยใช้ลิงก์รูปแทน
async function withBannerFallback(fn) {
  try {
    return await fn();
  } catch (e) {
    if (!bannerUploadOk) throw e;
    console.error('[banner] แนบไฟล์ banner.png ไม่สำเร็จ ใช้ลิงก์ BANNER_URL แทน:', e?.code || '', e?.message || e);
    bannerUploadOk = false;
    return await fn();
  }
}

// หน้าเดียวใช้ทั้งตอนว่างและตอนเล่นเพลง (โครงเหมือนกัน แค่ข้อมูลเปลี่ยน)
function panelEmbed(queue, gid) {
  const e = new EmbedBuilder().setColor(COLOR.idle);
  const track = queue?.currentTrack;
  const icon = client.user?.displayAvatarURL?.();
  const by = (t) => (t.requestedBy ? `<@${t.requestedBy.id}>` : null);
  const emptyBar = icRaw('barhead', '●') + icRaw('barempty', '─').repeat(12);

  // ---------- ยังไม่เล่นเพลง ----------
  if (!track) {
    const vol = getVol(gid ?? queue?.guild?.id);
    return e
      .setAuthor({ name: 'G-MUSIC', iconURL: icon })
      .setTitle('ยังไม่มีเพลงเล่นอยู่')
      .setDescription(
        [
          `${ic('note')}**พร้อมใช้งาน**`,
          '',
          `${ic('clock')}**0:00** / 0:00`,
          emptyBar,
          '',
          `${ic('vol')}**${vol}%**   ${ic('loopoff')}ไม่ลูป`,
          '',
          'เข้าห้องเสียง แล้วกดปุ่ม **ค้นหา** เพื่อเริ่มฟัง',
        ].join('\n'),
      )
      .addFields({ name: `${ic('queue')}คิวถัดไป (0)`, value: '*ไม่มีเพลงถัดไป*' })
      .setImage(bannerUploadOk ? 'attachment://banner.png' : BANNER_URL)
      .setFooter({ text: 'G-MUSIC • พร้อมให้บริการ 24/7' });
  }

  // ---------- กำลังเล่นเพลง ----------
  const loop = queue.repeatMode === QueueRepeatMode.TRACK;
  const ss = seekState.get(queue.guild.id); // ระหว่างกรอเสียงถูกหยุดชั่วคราว ให้ดูสถานะก่อนกรอแทน (กันป้ายกระพริบ)
  const paused = ss ? ss.wasPaused : queue.node.isPaused();
  const seeking = !!ss && !ss.finishing; // กำลังกรออยู่ (ช่วงโชว์เวลาเป้าหมายก่อนปล่อยเสียง ไม่นับ)
  const { artist, song, channel } = splitTitle(track);
  const mode = loop
    ? `${ic('loopon')}ลูปเพลง`
    : autoGuilds.has(queue.guild.id) ? `${ic('autoon')}สุ่มเพลงต่อเนื่อง` : `${ic('loopoff')}ไม่ลูป`;

  e.setColor(seeking ? COLOR.seek : (coverColors.get(trackKey(track)) ?? (paused ? COLOR.pause : COLOR.play)))
    .setAuthor({ name: 'G-MUSIC', iconURL: icon })
    .setTitle(song.slice(0, 250))
    .setURL(track.url)
    .setDescription(
      [
        seeking ? `${ic('stseek')}**กำลังกรอ**` : paused ? `${ic('stpause')}**หยุดชั่วคราว**` : `${ic('stplay')}**กำลังเล่น**`,
        '',
        `${ic('artist')}**${artist}**${by(track) ? `   ${ic('req')}${by(track)}` : ''}`,
        '',
        durationLine(track, queue),
        '',
        `${ic('vol')}**${queue.node.volume ?? 100}%**   ${mode}`,
      ].join('\n'),
    );

  const upcoming = visibleTracks(queue); // ไม่รวมเพลงสุ่มที่เตรียมไว้ (ซ่อน)
  const qText = upcoming.length
    ? upcoming.slice(0, 5).map((t, n) => `\`${n + 1}\` ${t.title.slice(0, 55)}${by(t) ? ` • ${by(t)}` : ''}`).join('\n')
      + (upcoming.length > 5 ? `\n… และอีก ${upcoming.length - 5} เพลง` : '')
    : '*ไม่มีเพลงถัดไป*';
  e.addFields({ name: `${ic('queue')}คิวถัดไป (${upcoming.length})`, value: qText.slice(0, 1024) });
  e.setFooter({ text: `G-MUSIC • ${channel}`, iconURL: icon });
  if (track.thumbnail) e.setImage(track.thumbnail);
  return e;
}

// ชุดข้อมูลส่ง/แก้ข้อความแผง (หน้า idle แนบ banner.png ถ้ามีไฟล์, หน้าเล่นเพลงเคลียร์ไฟล์แนบ)
function panelPayload(queue, idle = false, gid) {
  const playing = !idle && queue?.currentTrack;
  const payload = {
    embeds: [panelEmbed(playing ? queue : null, gid ?? queue?.guild?.id)],
    components: panel(playing ? queue : null, gid ?? queue?.guild?.id),
    attachments: [],
  };
  if (!playing && bannerUploadOk) payload.files = [new AttachmentBuilder(BANNER_FILE, { name: 'banner.png' })];
  return payload;
}

// แก้ข้อความแผงทีละครั้งต่อเซิร์ฟเวอร์ ถ้ามีคำสั่งอัปเดตเข้ามาซ้อนจะรวมเป็นรอบถัดไป
// (กันการแก้ข้อความตีกันจนเวลาถอยหลัง/กระพริบ)
const refreshState = new Map();
// ---- กันแผงค้าง (สาเหตุ "เวลาไม่อัปเดต ต้องรีสตาร์ท") ----
// เดิม: แก้ข้อความพลาดครั้งเดียว (เน็ตมือถือสะดุด/Discord ตอบ error ชั่วคราว) บอทจะ "ลืม" แผงนั้นทิ้งถาวร
// เวลาเลยหยุดเดินจนกว่าจะเปลี่ยนเพลงหรือรีสตาร์ท และถ้าคำสั่งแก้ข้อความค้างไม่ตอบ ระบบส่งแผงจะค้างตามไปด้วย
// ตอนนี้: พลาดชั่วคราว = เก็บแผงไว้แล้วลองรอบหน้า / แก้ค้างเกิน 10 วิ = ปล่อยคิว / ไม่สำเร็จนานเกิน PANEL_STALE_MS = ส่งแผงใหม่แทนเอง
const PANEL_FATAL = new Set([10008, 10003, 50001, 50013]); // ข้อความ/ห้องถูกลบ หรือไม่มีสิทธิ์ = แผงนี้ใช้ต่อไม่ได้แล้ว
const PANEL_STALE_MS = Math.max(5_000, Number(process.env.PANEL_STALE_MS) || 8_000);
const panelOkAt = new Map();   // gid -> เวลาที่แก้แผงสำเร็จล่าสุด
const editPending = new Map(); // gid -> คำสั่งแก้ที่ค้างอยู่ (เกิน 10 วิ) ห้ามส่งซ้อน กันคิวพอกพูน
const panelFails = new Map();  // gid -> จำนวนครั้งที่พลาดติดกัน

async function refreshPanel(guildId, idle = false) {
  if (editPending.has(guildId)) return; // คำสั่งเก่ายังค้างใน Discord อยู่ รอให้จบก่อน (ตัวเฝ้าแผงจะส่งแผงใหม่ถ้าค้างนาน)
  const running = refreshState.get(guildId);
  if (running) {
    running.dirty = true;
    running.idle = idle;
    return running.promise;
  }
  const st = { dirty: false, idle, promise: null };
  refreshState.set(guildId, st);
  st.promise = (async () => {
    try {
      do {
        st.dirty = false;
        const msg = panels.get(guildId);
        if (!msg) break;
        const isIdle = st.idle || !useQueue(guildId)?.currentTrack;
        if (isIdle && idleSent.has(guildId)) break; // แผงเป็นหน้าว่างอยู่แล้ว ไม่ส่งซ้ำ
        try {
          const tSend = Date.now();
          const editP = withBannerFallback(() => msg.edit(panelPayload(useQueue(guildId), st.idle, guildId)));
          editP.then(() => recordRtt(Date.now() - tSend), () => {});
          const HANG = Symbol('hang');
          const r = await Promise.race([editP, sleep(10_000).then(() => HANG)]);
          if (r === HANG) { // Discord ไม่ตอบใน 10 วิ: ปล่อยคิวไว้ แต่ห้ามส่งซ้อนจนกว่าตัวนี้จะจบ
            editPending.set(guildId, editP);
            editP.then(() => panelOkAt.set(guildId, Date.now()), () => {}).finally(() => { if (editPending.get(guildId) === editP) editPending.delete(guildId); });
            console.warn('[panel] Discord ตอบช้าเกิน 10 วิ (เน็ตช้า/โดนจำกัดความถี่) ข้ามรอบนี้');
            break;
          }
          panelOkAt.set(guildId, Date.now());
          panelFails.delete(guildId);
          if (isIdle) idleSent.add(guildId); else idleSent.delete(guildId);
        } catch (e) {
          const n = (panelFails.get(guildId) || 0) + 1;
          panelFails.set(guildId, n);
          pushCap(panelFailTimes, Date.now(), 200);
          if (n <= 3 || n % 30 === 0) console.error(`[panel] แก้ข้อความแผงไม่สำเร็จ (ครั้งที่ ${n}):`, e?.code || e?.status || '', e?.message || e);
          if (e?.code === 50035 && Object.keys(EMOJI_IDS).length) {
            // id อีโมจิใน emojis.json ไม่ตรงกับที่มีในบอท -> สลับไปใช้อีโมจิสำรองแล้วลองใหม่ (แก้ถาวรด้วยการรัน upload-emojis.js all)
            console.error('[emoji] ใช้ emojis.json ไม่ได้ สลับไปใช้อีโมจิสำรองชั่วคราว');
            EMOJI_IDS = {};
            rowCache.clear();
            st.dirty = true;
            continue;
          }
          if (PANEL_FATAL.has(e?.code) && panels.get(guildId) === msg) { // แผงนี้ถูกลบ/ไม่มีสิทธิ์ (ถ้าเป็นแผงเก่าที่ถูกแทนแล้ว ไม่ต้องทำอะไร)
            panels.delete(guildId);
            idleSent.delete(guildId);
          }
          // error อื่น (เน็ตสะดุด, Discord 5xx, หมดเวลา) = ชั่วคราว เก็บแผงไว้ รอบหน้าลองใหม่
          break;
        }
      } while (st.dirty);
    } finally {
      refreshState.delete(guildId);
    }
  })();
  return st.promise;
}

// ---------- สถานะ "กำลังโหลดเพลง" (แสดงทันทีก่อนเสียงเริ่มเล่น) ----------
const loadingGuilds = new Set();

function loadingEmbed(track) {
  const { artist, song } = splitTitle(track);
  const e = new EmbedBuilder()
    .setColor(COLOR.load)
    .setAuthor({ name: 'G-MUSIC', iconURL: client.user?.displayAvatarURL?.() })
    .setTitle(song.slice(0, 250))
    .setDescription(
      [
        `${ic('stload')}**กำลังโหลดเพลง**`,
        '',
        `${ic('artist')}**${artist}**${track.requestedBy ? `   ${ic('req')}<@${track.requestedBy.id}>` : ''}`,
        '',
        'กำลังเตรียมเสียง... รอสักครู่',
      ].join('\n'),
    )
    .setFooter({ text: 'G-MUSIC' });
  if (track.url) e.setURL(track.url);
  if (track.thumbnail) e.setImage(track.thumbnail);
  return e;
}

async function showLoading(gid, track, i = null) {
  const msg = panels.get(gid);
  if (track) { startReq.set(gid, Date.now()); loadingTrack.set(gid, track); } // จับเวลาเริ่มเพลง (ดูใน /status) + จำไว้วาดหน้าโหลดตอนรีแผง
  if ((!msg && !i) || !track) return;
  loadingGuilds.add(gid);
  idleSent.delete(gid);
  ensureCover(track).catch(() => {}); // ดึงสีปกระหว่างโหลดเพลง
  // กันค้าง: ถ้า 15 วิแล้วยังไม่เริ่มเล่น ให้รีเฟรชแผงตามสถานะจริง
  setTimeout(() => {
    if (!loadingGuilds.delete(gid)) return;
    refreshPanel(gid, !useQueue(gid)?.currentTrack);
  }, 15_000).unref();
  const payload = { embeds: [loadingEmbed(track)], components: panel(useQueue(gid), gid), attachments: [] };
  // พลาดก็ไม่ทิ้งแผงแล้ว (เดิมทิ้งถาวร = เวลาค้าง) ตัวเฝ้าแผงจัดการต่อเอง
  const dropIfFatal = (e) => { if (PANEL_FATAL.has(e?.code) && panels.get(gid) === msg) panels.delete(gid); };
  try {
    if (i) await i.update(payload); // ตอบรับปุ่มและเปลี่ยนแผงเป็นหน้าโหลดในครั้งเดียว
    else await msg.edit(payload);
  } catch (e) {
    if (i && msg) await msg.edit(payload).catch(dropIfFatal);
    else dropIfFatal(e);
  }
}

// ---------- ไม่มีคนใช้ 10 นาที -> คืนค่าเริ่มต้น (ไม่ลูป / เสียง 100%) ----------
const IDLE_RESET_MS = 10 * 60 * 1000;
const lastActive = new Map(); // guildId -> เวลาที่มีการใช้งานล่าสุด
const touch = (gid) => { if (gid) lastActive.set(gid, Date.now()); };

setInterval(() => {
  const now = Date.now();
  for (const [gid, t] of lastActive) {
    if (now - t < IDLE_RESET_MS) continue;
    const q = useQueue(gid);
    // กำลังเล่นเพลงอยู่ ถือว่ามีคนใช้ ยังไม่รีเซ็ต
    if (q?.currentTrack && q.node.isPlaying() && !q.node.isPaused()) { lastActive.set(gid, now); continue; }

    let changed = false;
    if (settings[`vol:${gid}`] && Number(settings[`vol:${gid}`]) !== 100) {
      delete settings[`vol:${gid}`];
      saveSettings();
      changed = true;
    }
    if (q) {
      if (q.repeatMode !== QueueRepeatMode.OFF) { q.setRepeatMode(QueueRepeatMode.OFF); changed = true; }
      if ((q.node.volume ?? 100) !== 100) {
        try { q.node.setVolume(100); } catch (e) { console.error('reset volume:', e); }
        changed = true;
      }
    }
    if (q) removeAuto(q);
    if (autoGuilds.delete(gid)) changed = true;
    lastActive.delete(gid);
    if (changed) refreshPanel(gid, !q?.currentTrack);
  }
}, 30_000).unref();

// ---------- สุ่มเพลงต่อเนื่อง ----------
// ถ้ามีคิวจริงอยู่ = ไม่สุ่ม / ถ้าคิวว่าง = เตรียมเพลงคล้ายเพลงที่เล่นอยู่ไว้ล่วงหน้า (ซ่อนจากคิวที่โชว์)
// พอเพลงจบหรือกดข้าม เพลงที่เตรียมไว้จะเล่นต่อทันที
const autoGuilds = new Set();     // ห้องที่เปิดสุ่มอยู่
const autoTracks = new WeakSet(); // เพลงที่บอทเตรียมเอง (ซ่อน)
const autoJobs = new Map();       // gid -> promise ที่กำลังหาเพลง
const recentPlayed = new Map();   // gid -> key เพลงที่เล่นล่าสุด กันซ้ำ
const trackKey = (t) => t.url || `${norm(t.title)}|${norm(t.author)}`;
const isBadTitle = (title) => BAD_WORDS.some((w) => new RegExp(`(^|[^a-z0-9])${w}([^a-z0-9]|$)`).test((title || '').toLowerCase()));
const visibleTracks = (queue) => queue.tracks.toArray().filter((t) => !autoTracks.has(t));
function removeAuto(queue) {
  for (const t of queue.tracks.toArray()) if (autoTracks.has(t)) { try { queue.removeTrack(t); } catch { /* ไม่เป็นไร */ } }
}

async function findRelated(queue, cur) {
  const recent = recentPlayed.get(queue.guild.id) || [];
  const curKey = trackKey(cur);
  const ok = (t) => t && t.title && t.url && trackKey(t) !== curKey && !recent.includes(trackKey(t))
    && !isBadTitle(t.title) && (!t.durationMS || (t.durationMS >= 60_000 && t.durationMS <= 12 * 60_000));
  let list = [];
  try { // 1) เพลงแนะนำของ YouTube (คล้ายเพลงที่เพิ่งเล่น)
    const r = await withTimeout(Promise.resolve(cur.extractor?.getRelatedTracks?.(cur, queue.history)).catch(() => null), 10_000);
    list = (Array.isArray(r) ? r : r?.tracks || []).filter(ok);
  } catch (e) { console.error('[autoplay] related:', e?.message || e); }
  if (!list.length) { // 2) สำรอง: ค้นหาเพลงของศิลปินเดียวกัน
    try {
      const artist = splitTitle(cur).artist || cur.author;
      const r = await searchTracks(artist, cur.requestedBy);
      list = r.tracks.map((x) => x.track).filter(ok);
    } catch (e) { console.error('[autoplay] search:', e?.message || e); }
  }
  if (!list.length) return null;
  return list[Math.floor(Math.random() * Math.min(5, list.length))];
}

function prepareAuto(queue) {
  const gid = queue?.guild?.id;
  if (!gid || !autoGuilds.has(gid)) return Promise.resolve();
  if (autoJobs.has(gid)) return autoJobs.get(gid);
  const cur = queue.currentTrack;
  if (!cur) return Promise.resolve();
  if (visibleTracks(queue).length) { removeAuto(queue); return Promise.resolve(); } // มีคิวจริง = ไม่สุ่ม
  if (queue.tracks.size) return Promise.resolve(); // เตรียมไว้แล้ว
  const job = (async () => {
    try {
      const t = await findRelated(queue, cur);
      const q = useQueue(gid);
      if (!t || !q || q.currentTrack?.id !== cur.id || !autoGuilds.has(gid) || q.tracks.size) return;
      autoTracks.add(t);
      q.addTrack(t);
      prefetchUpcoming(q); // โหลดเพลงสุ่มที่เตรียมไว้ล่วงหน้าด้วย
    } catch (e) { console.error('[autoplay]', e?.message || e); }
  })().finally(() => autoJobs.delete(gid));
  autoJobs.set(gid, job);
  return job;
}

// ---------- ข้ามเพลงตอนเปิดลูปเพลง ----------
// ถ้าลูปเพลงอยู่ skip() อาจเล่นเพลงเดิมซ้ำ จึงปิดลูปชั่วคราว ข้ามไปเพลงถัดไป แล้วเปิดลูปกลับตอนเพลงใหม่เริ่ม
const loopRestore = new Set();
const skipLock = new Set();

function skipTrack(queue) {
  const gid = queue.guild.id;
  if (queue.repeatMode === QueueRepeatMode.TRACK) {
    queue.setRepeatMode(QueueRepeatMode.OFF);
    if (queue.tracks.size > 0) loopRestore.add(gid);
  }
  return queue.node.skip();
}

// ---------- กรอเวลา (รวมคำสั่งรัว ๆ เป็นรอบเดียว ไม่ซ้อนกัน) ----------
const seekingGuilds = new Set(); // กันแผงกระพริบ "เพลงจบ" ระหว่างกรอ
const seekState = new Map();     // gid -> { target, running, last }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// SEEK_BUFFER_MS ใน .env (ค่าเริ่มต้น 1500): bufferingTimeout ที่ใช้เฉพาะตอนกรอ ใส่ 0 = ใช้ค่าเดิม (BUFFERING_TIMEOUT)
const SEEK_BUFFER_MS = process.env.SEEK_BUFFER_MS === undefined ? 1500 : Math.max(0, Number(process.env.SEEK_BUFFER_MS) || 0);
const BUFFERING_TIMEOUT = Math.max(1000, Number(process.env.BUFFERING_TIMEOUT) || 10_000);
let seekTrace = null; // ข้อมูลจับเวลาของการกรอที่กำลังทำอยู่ (ดู log [seek])

// จุดอ้างอิงหลังกรอเสร็จ: 2 วิแรกสตรีมอาจยังรายงานเวลาเก่า/0:00 จึงนับต่อจากจุดที่กรอเอง
const seekAnchor = new Map(); // gid -> { ms, at, until, paused, trackId }

function currentMs(queue) {
  const gid = queue?.guild?.id;
  const a = seekAnchor.get(gid);
  if (a) {
    if (Date.now() < a.until && a.trackId === queue.currentTrack?.id) {
      return a.paused ? a.ms : a.ms + (Date.now() - a.at);
    }
    seekAnchor.delete(gid);
  }
  try {
    const ts = queue.node.getTimestamp();
    if (ts?.current?.value != null) return Number(ts.current.value) || 0;
  } catch { /* ใช้ค่าสำรองด้านล่าง */ }
  return queue.node.streamTime || 0;
}

// ยกเลิกการกรอที่ค้างอยู่ (เช่น กดข้ามเพลง) และคืนสถานะเล่นถ้าเราเป็นคนหยุดไว้
function cancelSeek(gid, queue) {
  const st = seekState.get(gid);
  if (!st) return;
  seekState.delete(gid);
  if (!st.wasPaused) { try { queue?.node.setPaused(false); } catch { /* ไม่เป็นไร */ } }
}

// ตำแหน่งฐานสำหรับ +/-10 วิ: ถ้ากำลังกรออยู่ให้ต่อจากเป้าหมายล่าสุด กดรัวแล้วบวกสะสมได้
const seekBase = (gid, queue) => seekState.get(gid)?.target ?? currentMs(queue);

async function runSeek(gid) {
  const st = seekState.get(gid);
  if (!st || st.running) return;
  st.running = true;
  let lastOk = false;
  try {
    while (true) {
      if (seekState.get(gid) !== st) return; // ถูกยกเลิก (เช่น กดข้าม) cancelSeek จัดการสถานะแล้ว
      const target = st.target;
      const q = useQueue(gid);
      if (!q?.currentTrack || q.currentTrack.id !== st.trackId) break; // เพลงเปลี่ยนแล้ว

      let ok = false;
      for (let attempt = 0; attempt < 2 && !ok; attempt++) {
        try {
          // discord-player v7 ใช้ seek (บางเวอร์ชันอาจเป็น seekTo) ลองทั้งคู่
          const fn = q.node.seek || q.node.seekTo;
          if (typeof fn !== 'function') throw new Error('ไม่พบเมธอด seek ใน queue.node');
          const t0 = Date.now();
          // จับเวลาแยกแต่ละช่วง: ขอสตรีม -> ffmpeg เริ่มอ่านข้อมูล -> เสียงพร้อมเล่น -> seek() คืนค่า
          seekTrace = { t0 };
          const ap = q.dispatcher?.audioPlayer;
          const onState = (o, n) => { if (n?.status === 'playing' && seekTrace && !seekTrace.tPlay) seekTrace.tPlay = Date.now(); };
          ap?.on?.('stateChange', onState);
          // ตัวต้องสงสัยหลัก: bufferingTimeout (10 วิ) ตรงกับเวลากรอเฉลี่ย ~10000 ms พอดี
          // ระหว่างกรอลดเหลือ SEEK_BUFFER_MS (เสียงอยู่ในแรมแล้ว ไม่ต้องรอนาน) แล้วคืนค่าเดิมหลังกรอเสร็จ
          const prevBT = q.options?.bufferingTimeout;
          try { if (q.options && SEEK_BUFFER_MS) q.options.bufferingTimeout = SEEK_BUFFER_MS; } catch { /* ไม่เป็นไร */ }
          try {
            ok = (await fn.call(q.node, target)) !== false;
          } finally {
            try { if (q.options && prevBT !== undefined) q.options.bufferingTimeout = prevBT; } catch { /* ไม่เป็นไร */ }
            ap?.off?.('stateChange', onState);
          }
          const tr = seekTrace; seekTrace = null;
          const at = (t) => (t ? `+${t - t0} ms` : 'ไม่เกิด');
          console.log(`[seek] ไปที่ ${fmtMs(target)} รวม ${Date.now() - t0} ms (${ok ? 'สำเร็จ' : 'ไม่สำเร็จ'})`
            + ` | ขอสตรีม ${at(tr.tStream)} (${tr.hit ? 'มีในแรม' : tr.waited ? 'รอโหลดที่ค้างอยู่' : 'ไม่มีในแรม ต้องโหลดใหม่'})`
            + ` | ffmpeg เริ่มอ่าน ${at(tr.tReq)} | เสียงพร้อมเล่น ${at(tr.tPlay)}`);
          if (ok) pushCap(seekStats, { ms: Date.now() - t0, where: tr.hit ? 'จากแรม' : tr.waited ? 'ระหว่างโหลด' : 'โหลดใหม่' });
        } catch (e) {
          seekTrace = null;
          console.error('seek:', e?.stack || e);
        }
        if (!ok && attempt === 0) await sleep(100);
      }

      lastOk = ok;
      if (ok) {
        try { q.node.setVolume(getVol(gid)); } catch { /* สตรีมใหม่อาจรีเซ็ตเสียง คืนค่าเดิม */ }
      } else {
        st.last?.followUp({ content: '⚠️ กรอเวลาไม่สำเร็จ ลองอีกครั้ง', flags: EPHEMERAL }).catch(() => {});
      }
      if (st.target === target) break; // ไม่มีคำสั่งกรอใหม่เข้ามาระหว่างนี้ -> จบ
    }
  } finally {
    if (seekState.get(gid) === st) {
      const q0 = useQueue(gid);
      if (lastOk && q0?.currentTrack && q0.currentTrack.id === st.trackId) {
        // ให้เวลาบนแผงขึ้นก่อน (เสียงยังหยุดอยู่) แล้วค่อยปล่อยเสียงให้เดินพร้อมกัน
        st.finishing = true;
        const doneTarget = st.target;
        seekAnchor.set(gid, { ms: doneTarget, at: Date.now(), until: Date.now() + 5000, paused: true, trackId: st.trackId });
        await Promise.race([refreshPanel(gid), sleep(300)]); // เดิมรอได้ถึง 1.5 วิ (บวกเพิ่มจากเวลากรอ) ลดเหลือ 0.3 วิ
        if (seekState.get(gid) === st && st.target !== doneTarget) {
          // มีคำสั่งกรอใหม่เข้ามาระหว่างรอ -> กรอต่อรอบใหม่ ยังไม่ปล่อยเสียง
          st.finishing = false;
          st.running = false;
          runSeek(gid);
          return;
        }
      }
      if (seekState.get(gid) === st) {
        seekState.delete(gid);
        const q = useQueue(gid);
        if (q?.currentTrack && q.currentTrack.id === st.trackId) {
          if (lastOk) {
            // เริ่มนับเวลาจากจุดที่กรอ ณ จังหวะที่ปล่อยเสียงพอดี
            seekAnchor.set(gid, {
              ms: st.target, at: Date.now(), until: Date.now() + 2000,
              paused: st.wasPaused, trackId: st.trackId,
            });
          }
          // กลับมาเล่นต่อ (ถ้าก่อนกรอไม่ได้หยุดไว้) แม้กรอล้มเหลวก็ต้องคืนเสียง
          if (!st.wasPaused) { try { q.node.setPaused(false); } catch { /* ไม่เป็นไร */ } }
        }
      }
    }
    setTimeout(() => seekingGuilds.delete(gid), 2000).unref();
    clockShown.delete(gid);
    clockBase.delete(gid);
    refreshPanel(gid); // เวลาจริง + รีเซ็ตเมนู
  }
}

// กรอไปที่ ms (เกินความยาวเพลง = ไปเพลงถัดไป) ไม่ส่งข้อความตอบ ยกเว้นตอนล้มเหลว
function seekOrSkip(i, gid, queue, ms) {
  if (loadingGuilds.has(gid)) return; // เพลงกำลังโหลด ยังกรอไม่ได้
  const dur = queue.currentTrack?.durationMS || 0;
  ms = Math.max(0, ms);

  if (dur && ms >= dur) {
    cancelSeek(gid, queue);
    const next = queue.tracks.toArray()[0];
    if (next) showLoading(gid, next);
    else refreshPanel(gid, true);
    skipTrack(queue);
    return;
  }

  seekingGuilds.add(gid);
  clockShown.delete(gid); // กรอ = นาฬิกาเริ่มนับใหม่จากจุดที่กรอ (กรอถอยหลังนิดเดียวก็ไม่ค้างเลขเดิม)
  clockBase.delete(gid);
  const st = seekState.get(gid);
  if (st) { // กำลังกรออยู่ -> แค่อัปเดตเป้าหมาย ลูปในรอบเดิมจะกรอต่อให้เอง
    st.target = ms;
    st.last = i;
  } else {
    // หยุดเสียงทันทีที่กด (กันได้ยินเสียงเก่าก่อนกระโดด) แล้วค่อยกรอและเล่นต่อให้เอง
    const wasPaused = queue.node.isPaused();
    if (!wasPaused) { try { queue.node.setPaused(true); } catch { /* ไม่เป็นไร */ } }
    seekAnchor.delete(gid);
    seekState.set(gid, { target: ms, running: false, last: i, trackId: queue.currentTrack?.id, wasPaused });
    runSeek(gid); // เริ่มทันที ไม่มีหน่วง
  }
  refreshPanel(gid); // โชว์เวลาเป้าหมายทันที
}

player.events.on('playerStart', async (queue) => {
  const gid = queue.guild.id;
  loadingGuilds.delete(gid);
  touch(gid);
  const sr = startReq.get(gid);
  if (sr) { startReq.delete(gid); if (Date.now() - sr < 120_000) pushCap(startStats, Date.now() - sr); }
  if (loopRestore.delete(gid)) queue.setRepeatMode(QueueRepeatMode.TRACK);
  const curT = queue.currentTrack;
  const vt = votes.get(gid); // เพลงเปลี่ยนแล้ว โหวตข้ามของเพลงเก่าไม่มีความหมาย (ยกเว้นกำลังข้ามจากโหวตเอง)
  if (vt && !vt.passing && vt.trackId !== curT?.id) closeVote(gid, 'changed');
  try { queue.node.setVolume(getVol(gid)); } catch (e) { console.error('setVolume:', e); } // เซ็ตเสียงซ้ำทุกเพลง กันค่าเสียงหลุด
  // แผงขึ้นก่อนเสมอ ไม่รอสีปก/การเตรียมเพลงถัดไป (กำลังรีแผงอยู่ = ตัวรีแผงจะอัปเดตให้เองหลังส่งเสร็จ ไม่ส่งซ้ำ)
  if (panels.has(gid) || recreating.has(gid)) {
    refreshPanel(gid).catch(() => {});
  } else {
    const chId = settings[gid];
    const target = (chId && queue.guild.channels.cache.get(chId)) || queue.metadata;
    const m = await target?.send(panelPayload(queue)).catch(() => null);
    if (m) setPanel(gid, m);
  }
  // งานเบื้องหลัง (หลังแผงขึ้นแล้ว)
  if (curT) { const r = recentPlayed.get(gid) || []; r.push(trackKey(curT)); if (r.length > 30) r.shift(); recentPlayed.set(gid, r); }
  setTimeout(() => pruneCache(), 3000).unref();
  prepareAuto(queue).catch(() => {}); // เตรียมเพลงต่อไปไว้ล่วงหน้า (ถ้าเปิดสุ่มและไม่มีคิว)
  prefetchUpcoming(queue); // โหลดเสียงเพลงถัดไปเก็บไว้ล่วงหน้า
  if (curT && !coverColors.has(trackKey(curT))) { // สีปกมาทีหลัง -> รีเฟรชแผงอีกครั้งเมื่อได้สี (ปกติได้ตั้งแต่ช่วงโหลดเพลงแล้ว)
    ensureCover(curT).then((c) => { if (c != null && useQueue(gid)?.currentTrack?.id === curT.id) refreshPanel(gid).catch(() => {}); }).catch(() => {});
  }
  for (const t of queue.tracks.toArray().slice(0, 2)) ensureCover(t).catch(() => {});
});

// เลิกใช้บอท (หยุดทั้งหมด / เพลงหมดคิว / ออกจากห้อง) -> คืนค่าเริ่มต้นทันที: เสียง 100%, ไม่ลูป, ปิดสุ่มเพลง
function resetDefaults(queue) {
  const gid = queue.guild.id;
  if (settings[`vol:${gid}`] !== undefined) { delete settings[`vol:${gid}`]; saveSettings(); }
  autoGuilds.delete(gid);
  loopRestore.delete(gid);
  if (votes.get(gid) && !votes.get(gid).passing) closeVote(gid, 'ended'); // หยุดเล่น/ออกจากห้อง -> ปิดโหวตที่ค้างอยู่ (โหวตที่กำลังข้ามอยู่ปล่อยให้ผู้เรียกปิดเอง)
  try {
    removeAuto(queue);
    if (queue.repeatMode !== QueueRepeatMode.OFF) queue.setRepeatMode(QueueRepeatMode.OFF);
    if ((queue.node.volume ?? 100) !== 100) queue.node.setVolume(100);
  } catch { /* คิวถูกลบไปแล้ว ไม่เป็นไร */ }
}

for (const ev of ['emptyQueue', 'queueDelete', 'disconnect']) {
  player.events.on(ev, (queue) => {
    resetDefaults(queue);
    loadingGuilds.delete(queue.guild.id);
    loopRestore.delete(queue.guild.id);
    touch(queue.guild.id);
    setTimeout(() => pruneCache(), 3000).unref();
    refreshPanel(queue.guild.id, true);
  });
}

// เพลงจบ -> อัปเดตแผงทันที (มีเพลงถัดไปให้ขึ้น "กำลังโหลด" ไม่มีก็กลับหน้าแบนเนอร์)
player.events.on('playerFinish', (queue) => {
  const gid = queue.guild.id;
  if (queue.repeatMode === QueueRepeatMode.TRACK || seekingGuilds.has(gid)) return;
  const next = queue.tracks.toArray()[0];
  if (next) showLoading(gid, next);
  else refreshPanel(gid, true);
});

player.events.on('error', (queue, err) => console.error('[player error]', err?.message || err));
player.events.on('playerError', (queue, err) => {
  console.error('[playerError]', err?.message || err);
  try {
    // เพลงที่เล่นไม่ได้ + ลูปเพลงอยู่ = พังซ้ำไม่จบ จึงปิดลูปก่อนข้าม
    if (queue.repeatMode === QueueRepeatMode.TRACK) queue.setRepeatMode(QueueRepeatMode.OFF);
    loopRestore.delete(queue.guild.id);
    queue.node.skip();
    refreshPanel(queue.guild.id, !queue.currentTrack);
  } catch { /* ข้ามเพลงที่เล่นไม่ได้ */ }
});

// คนสุดท้ายออกจากห้องเสียง -> บอทออกจากห้องทันที + แผงกลับหน้าหลัก
client.on('voiceStateUpdate', (oldState, newState) => {
  const gid = oldState.guild.id;
  const queue = useQueue(gid);
  const botCh = queue?.channel;
  if (!botCh) return;
  // สนใจเฉพาะกรณีมีคนออก/ย้ายจากห้องที่บอทอยู่
  if (oldState.channelId !== botCh.id || newState.channelId === botCh.id) return;
  if (botCh.members.some((m) => !m.user.bot)) return; // ยังมีคนอยู่
  loadingGuilds.delete(gid);
  try { queue.delete(); } catch (e) { console.error('leave-empty:', e); }
  refreshPanel(gid, true);
});

// 2) ห้องที่ setchannel: ใครพิมพ์/ส่งอะไรก็ลบ (ยกเว้นข้อความของบอทเอง)
client.on('messageCreate', (m) => {
  if (!m.guild || m.author?.id === client.user.id) return;
  if (settings[m.guild.id] !== m.channelId) return;
  m.delete().catch(() => {}); // ถ้าบอทไม่มีสิทธิ์ Manage Messages จะข้ามเงียบ ๆ
});

// ---------- แคชเสียงไว้ในหน่วยความจำ (variable) เพื่อให้กรอ/ย้อน/ข้ามเวลาเร็ว ----------
// ตอนเริ่มเพลง บอทโหลดเสียงทั้งเพลงเก็บใน audioStore แล้วเปิดเซิร์ฟเวอร์เล็กๆ ในเครื่อง (127.0.0.1)
// ให้ ffmpeg อ่านผ่าน HTTP แบบรองรับ Range ffmpeg จึงกระโดดไปตำแหน่งที่กรอได้ทันที
// ไม่ต้องขอ YouTube ใหม่และไม่ต้องถอดเสียงจากต้นเพลง ปิดได้ด้วย SEEK_CACHE=off ใน .env
const SEEK_CACHE = (process.env.SEEK_CACHE || 'on').toLowerCase() !== 'off';
const CACHE_MAX_DEFAULT = 120 * 1024 * 1024;
let cacheMax = CACHE_MAX_DEFAULT; // ลดอัตโนมัติเมื่อแรมสูง (ดู ramGuard) // เพดานแรมที่ใช้เก็บเสียง
const audioStore = new Map(); // key -> Buffer
const loading = new Map();    // key -> promise ที่กำลังโหลดเพลงนี้ (กันโหลดซ้ำเมื่อโหลดล่วงหน้าชนกับการเล่นจริง)
let cachePort = 0;

const cacheKey = (track) =>
  crypto.createHash('sha1').update(String(track.url || track.id || track.title)).digest('hex').slice(0, 20);

let uncacheableWarned = false;
const cacheServer = http.createServer((req, res) => {
  if (seekTrace && !seekTrace.tReq) seekTrace.tReq = Date.now(); // ffmpeg เริ่มอ่านเสียงจากแรมแล้ว
  const key = (req.url || '').split('?')[0].split('/').pop();
  const buf = audioStore.get(key);
  if (!buf) { res.writeHead(404); return res.end(); }
  const total = buf.length;
  const headers = { 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes' };
  let start = 0;
  let end = total - 1;
  let status = 200;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (m) {
    if (m[1] !== '') {
      start = Number(m[1]);
      if (m[2] !== '') end = Math.min(Number(m[2]), total - 1);
    } else if (m[2] !== '') {
      start = Math.max(0, total - Number(m[2])); // ขอท้ายไฟล์
    }
    if (start > end || start >= total) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      return res.end();
    }
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${total}`;
  }
  headers['Content-Length'] = end - start + 1;
  res.writeHead(status, headers);
  if (req.method === 'HEAD') return res.end();
  res.end(buf.subarray(start, end + 1));
});
cacheServer.on('error', (e) => console.error('[cache] server:', e?.message || e));
const cacheReady = SEEK_CACHE
  ? new Promise((resolve) => cacheServer.listen(0, '127.0.0.1', () => { cachePort = cacheServer.address().port; resolve(); }))
  : Promise.resolve();

// เก็บตามลำดับล่าสุดใช้ (Map จำลำดับการใส่) เกินเพดานแล้วทิ้งตัวเก่าสุดก่อน
// ห้ามทิ้งเพลงที่กำลังเล่น + เพลงถัดไป (เดิมป้องกันแค่เพลงที่เพิ่งใส่ เพลงที่เล่นอยู่โดนทิ้งได้ -> กรอทีต้องโหลดจาก YouTube ใหม่ทั้งเพลง)
function trimStore(protectKey) {
  const keep = protectedKeys();
  if (protectKey) keep.add(protectKey);
  let total = cacheBytes();
  for (const k of [...audioStore.keys()]) {
    if (total <= cacheMax) break;
    if (keep.has(k)) continue;
    total -= audioStore.get(k).length;
    audioStore.delete(k);
  }
}

// ---------- เริ่มเพลงทันที (FAST_START, ค่าเริ่มต้น on) ----------
// เดิม: ต้องโหลดทั้งเพลงลงแรมให้เสร็จก่อนถึงจะเริ่มเล่น (เน็ตมือถือ = รอหลายวิ)
// ตอนนี้: ส่งเสียงให้เล่นทันทีที่ข้อมูลก้อนแรกมาถึง ระหว่างนั้นโหลดทั้งเพลงลงแรมเต็มความเร็วเบื้องหลัง (ไม่รอให้เล่นทัน)
// โหลดเสร็จแล้วกรอเวลาใช้ของในแรมเหมือนเดิม ถ้าเน็ตหลุดกลางเพลง จะต่อโหลดจากจุดเดิม (ตรวจว่าเป็นไฟล์เดียวกันก่อน)
const { PassThrough, Readable } = require('stream');
const FAST_START = (process.env.FAST_START || 'on').toLowerCase() !== 'off';
const DL_IDLE_MS = 20_000; // ไม่มีข้อมูลเข้ามาเลยนานเท่านี้ = เน็ตค้าง (แทนการตัดที่ 60 วิ ซึ่งเพลงยาว+เน็ตช้าโดนตัดทั้งที่ยังโหลดอยู่)
const HEAD_CHECK = 16 * 1024;
const dlStats = []; // [{ ms, mb }] เวลาโหลดทั้งเพลง ล่าสุด 20 ครั้ง (ดูใน /status)

function wakeReaders(st) {
  if (!st.waiters.size) return;
  const ws = [...st.waiters];
  st.waiters.clear();
  for (const w of ws) w();
}

// ตัวอ่านเพลงที่ "ยังโหลดไม่เสร็จ": ปล่อยส่วนที่โหลดมาแล้วจากแรมทันที แล้วรอส่วนใหม่ไปเรื่อยๆ จนจบเพลง
// ใช้ตอนเริ่มเพลงที่กำลังโหลดล่วงหน้าอยู่ และตอนกรอระหว่างโหลด (ffmpeg อ่านจากแรมเร็วมาก ข้ามไปถึงเวลาที่กรอได้เลย
// ไม่ต้องรอโหลดทั้งเพลงเสร็จเหมือนเดิม ถ้ากรอไปเกินส่วนที่โหลดมา ก็รอแค่จนข้อมูลช่วงนั้นมาถึง)
function growingReader(st) {
  let off = 0;  // ไบต์ที่ส่งไปแล้ว
  let ci = 0;   // ก้อนข้อมูลที่กำลังอ่าน
  let base = 0; // ตำแหน่งไบต์เริ่มต้นของก้อน ci
  let waiting = false;
  const r = new Readable({ highWaterMark: 1 << 20, read() { pump(); } });
  const onData = () => { waiting = false; pump(); };
  function pump() {
    if (r.destroyed) return;
    for (;;) {
      let piece = null;
      if (st.final) {
        if (off < st.final.length) piece = st.final.subarray(off, Math.min(st.final.length, off + 256 * 1024));
      } else {
        while (ci < st.chunks.length && base + st.chunks[ci].length <= off) { base += st.chunks[ci].length; ci++; }
        if (ci < st.chunks.length) piece = st.chunks[ci].subarray(off - base);
      }
      if (piece && piece.length) {
        off += piece.length;
        if (!r.push(piece)) return; // ผู้อ่านยังไม่พร้อม รอ read() เรียกใหม่
        continue;
      }
      if (st.final || st.ended) { r.push(null); return; } // ไม่มีข้อมูลมาเพิ่มแล้ว
      if (!waiting) { waiting = true; st.waiters.add(onData); }
      return;
    }
  }
  r.on('close', () => st.waiters.delete(onData));
  return r;
}

// อ่านสตรีมจาก YouTube ต่อท้าย st.chunks (ถ้าเป็นการต่อโหลด จะข้ามไบต์ที่มีแล้ว + ตรวจว่าตรงกับของเดิม)
function pumpInto(src, st) {
  return new Promise((resolve, reject) => {
    const skipTo = st.got;
    let pos = 0;
    let done = false;
    let idle = null;
    const fail = (e) => { if (done) return; done = true; clearTimeout(idle); try { src.destroy(); } catch { /* ไม่เป็นไร */ } reject(e); };
    const arm = () => { clearTimeout(idle); idle = setTimeout(() => fail(new Error(`ไม่มีข้อมูลเข้ามา ${DL_IDLE_MS / 1000} วินาที`)), DL_IDLE_MS); };
    arm();
    src.on('data', (c) => {
      if (done) return;
      arm();
      if (pos < skipTo) { // ต่อโหลด: ทิ้งส่วนที่มีแล้ว แต่ตรวจหัวไฟล์ว่าตรงกันก่อน
        const take = Math.min(c.length, skipTo - pos);
        if (st.head && pos < st.head.length) {
          const n = Math.min(take, st.head.length - pos);
          if (!c.subarray(0, n).equals(st.head.subarray(pos, pos + n))) return fail(new Error('ไฟล์ที่ต่อโหลดไม่ตรงกับของเดิม'));
        }
        pos += take;
        if (take === c.length) return;
        c = c.subarray(take);
      }
      pos += c.length;
      st.chunks.push(c);
      st.got += c.length;
      if (st.tee && !st.tee.destroyed && !st.tee.writableEnded) st.tee.write(c); // ไม่รอผู้เล่น: โหลดเต็มความเร็ว
      st.markFirst(true);
      wakeReaders(st);
    });
    src.once('end', () => { if (done) return; done = true; clearTimeout(idle); resolve(); });
    src.once('error', fail);
    src.once('close', () => fail(new Error('สตรีมปิดก่อนโหลดครบ')));
  });
}

class CachedYoutubeExtractor extends YoutubeExtractor {
  // ขอสตรีมจาก YouTube (จำกัดเวลา 20 วิ) คืน { live: ของที่ได้มาตามจริง, src: ตัวสตรีมที่อ่านได้ หรือ null }
  async _openLive(info) {
    const liveP = Promise.resolve(super.stream(info));
    const live = await withTimeout(liveP, 20_000);
    if (live == null) {
      liveP.then((s) => (s?.stream ?? s)?.destroy?.()).catch(() => {}); // มาช้าทีหลังก็ปิดทิ้ง ไม่ให้ค้าง
      throw new Error('ขอสตรีมจาก YouTube นานเกิน 20 วินาที');
    }
    let src = live;
    // บางเวอร์ชันคืนเป็น { stream, $fmt } แทนตัวสตรีม: แกะออกมาเก็บแคชได้
    if (typeof src?.pipe !== 'function' && src?.stream && typeof src.stream.pipe === 'function') src = src.stream;
    return { live, src: typeof src?.pipe === 'function' ? src : null };
  }

  // โหลดทั้งเพลงลงแรม (1 งานต่อเพลง ใครขอซ้ำได้งานเดิม) tee = ส่งข้อมูลให้ผู้เล่นไปด้วยระหว่างโหลด
  // คืน { done: Promise<true=อยู่ในแรมแล้ว/false=เก็บไม่ได้>, first: Promise<true=ข้อมูลก้อนแรกมาแล้ว/false=พังก่อนมีข้อมูล>, live }
  fill(info, tee = null) {
    const key = cacheKey(info);
    const cur = loading.get(key);
    if (cur) return cur;
    let markFirst;
    const first = new Promise((r) => { markFirst = r; }); // ต้องสร้างก่อน st (st ใช้ markFirst)
    const st = { chunks: [], got: 0, head: null, tee, markFirst, waiters: new Set(), final: null, ended: false };
    const job = { first, live: null, cacheable: true, done: null, st };
    loading.set(key, job);
    const t0 = Date.now();
    job.done = (async () => {
      let lastErr = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        let opened;
        try { opened = await this._openLive(info); } catch (e) { lastErr = e; if (!st.got) break; continue; }
        if (attempt === 0) job.live = opened.live;
        if (!opened.src) { // ไม่ใช่สตรีม (เช่น ได้เป็นลิงก์) เก็บแคชไม่ได้
          job.cacheable = false;
          if (!uncacheableWarned) {
            uncacheableWarned = true;
            console.warn(`[cache] YouTube คืนข้อมูลเสียงแบบ ${typeof opened.live === 'string' ? 'ลิงก์' : typeof opened.live} เก็บลงแรมไม่ได้ กรอเวลาจะช้า (ส่ง log นี้มาดู)`);
          }
          return false;
        }
        if (st.got && !st.head) st.head = Buffer.concat(st.chunks).subarray(0, HEAD_CHECK);
        try {
          await pumpInto(opened.src, st);
          if (!st.got) throw new Error('ไฟล์เสียงว่างเปล่า');
          const buf = Buffer.concat(st.chunks);
          st.final = buf; // ตัวอ่านที่ค้างอยู่อ่านต่อจากก้อนนี้
          st.chunks = [];
          wakeReaders(st);
          audioStore.set(key, buf);
          trimStore(key);
          dlStats.push({ ms: Date.now() - t0, mb: buf.length / MB });
          if (dlStats.length > 20) dlStats.shift();
          return true;
        } catch (e) {
          lastErr = e;
          if (!st.got) break; // ยังไม่ได้อะไรเลย ไม่ต้องต่อ
          if (attempt < 2) console.warn(`[cache] โหลดหลุดที่ ${(st.got / MB).toFixed(1)}MB ต่อโหลดจากจุดเดิม (${attempt + 1}/2): ${e?.message || e}`);
        }
      }
      throw lastErr || new Error('โหลดเสียงไม่สำเร็จ');
    })();
    job.done.then(
      () => { if (tee && !tee.destroyed && !tee.writableEnded) tee.end(); },
      (e) => {
        console.error(`[cache] โหลดเสียงไม่สำเร็จ${st.got ? ` (ได้ไป ${(st.got / MB).toFixed(1)}MB)` : ''}:`, e?.message || e);
        if (tee && !tee.destroyed && !tee.writableEnded) tee.end(); // จบเพลงแบบปกติ ไม่โยน error ใส่ผู้เล่น
      },
    ).finally(() => {
      st.ended = true;
      wakeReaders(st);
      markFirst(false);
      if (loading.get(key) === job) loading.delete(key);
    });
    return job;
  }

  async stream(info) {
    if (!SEEK_CACHE) return super.stream(info);
    await cacheReady;
    const key = cacheKey(info);
    const url = () => `http://127.0.0.1:${cachePort}/a/${key}`;

    if (seekTrace && !seekTrace.tStream) { // กำลังกรอ: จดว่าเสียงอยู่ในแรมไหม
      seekTrace.tStream = Date.now();
      seekTrace.hit = audioStore.has(key);
      seekTrace.waited = !seekTrace.hit && loading.has(key);
    }
    if (audioStore.has(key)) { // มีในแรมแล้ว: ใช้เลย และขยับเป็นตัวล่าสุด
      const b = audioStore.get(key);
      audioStore.delete(key);
      audioStore.set(key, b);
      return url();
    }

    const pending = loading.get(key);
    if (pending) { // กำลังโหลดเพลงนี้อยู่ (โหลดล่วงหน้า / กรอระหว่างโหลด): ไม่โหลดซ้ำ
      if (FAST_START && await pending.first) { // อ่านส่วนที่โหลดมาแล้วได้ทันที ไม่ต้องรอโหลดทั้งเพลง
        const live = pending.live;
        const rd = growingReader(pending.st);
        return live && typeof live.pipe !== 'function' && typeof live === 'object' ? { ...live, stream: rd } : rd;
      }
      const ok = await pending.done.catch(() => false);
      if (ok && audioStore.has(key)) return url();
      return super.stream(info);
    }

    if (!FAST_START) {
      const ok = await this.fill(info).done.catch(() => false);
      if (ok && audioStore.has(key)) return url();
      return super.stream(info);
    }

    // เริ่มเล่นทันทีที่ข้อมูลก้อนแรกมาถึง ส่วนที่เหลือโหลดลงแรมต่อเบื้องหลัง
    const tee = new PassThrough({ highWaterMark: 1 << 20 });
    tee.on('error', () => {}); // ผู้เล่นปิดสตรีมเอง (ข้ามเพลง) ไม่ต้องโวยวาย
    const job = this.fill(info, tee);
    if (await job.first) {
      const live = job.live;
      return live && typeof live.pipe !== 'function' && typeof live === 'object' ? { ...live, stream: tee } : tee;
    }
    tee.destroy();
    const ok = await job.done.catch(() => false);
    if (ok && audioStore.has(key)) return url();
    if (!job.cacheable && job.live) return job.live; // ได้มาเป็นแบบที่เก็บไม่ได้ (เช่นลิงก์) ใช้ตัวนั้นเลย ไม่ต้องขอ YouTube ซ้ำ
    return super.stream(info); // โหลดลงแรมไม่ได้ ใช้สตรีมสดตรงๆ แบบเดิม
  }
}

// โหลดเพลงถัดไปในคิว (2 เพลงแรก) ไว้ล่วงหน้าตอนเพลงปัจจุบันเล่นอยู่ ทีละเพลง พอถึงคิวจะเริ่มทันทีและกรอได้เร็วตั้งแต่วินาทีแรก
let prefetching = false;
async function prefetchUpcoming(queue, n = 2) {
  if (!SEEK_CACHE || !queue || prefetching || ramPressure) return;
  prefetching = true;
  try {
    for (const t of queue.tracks.toArray().slice(0, n)) {
      const key = cacheKey(t);
      if (audioStore.has(key) || loading.has(key)) continue;
      const ex = t.extractor instanceof CachedYoutubeExtractor ? t.extractor : player.extractors.get?.(ytExtractorId());
      if (!(ex instanceof CachedYoutubeExtractor)) continue;
      // จำกัดเวลาต่อเพลง: เพลงไหนค้างก็ข้ามไป ไม่ให้ prefetching ค้างเป็น true ตลอด
      try {
        const r = await withTimeout(ex.fill(t).done.then(() => true), 120_000);
        if (r == null) console.warn('[cache] โหลดล่วงหน้านานเกิน 2 นาที ข้ามเพลงนี้');
      } catch (e) { console.error('[cache] โหลดล่วงหน้าไม่สำเร็จ:', e?.message || e); }
    }
  } finally { prefetching = false; }
}

// ลบเสียงที่เพลงไม่อยู่ในคิวแล้ว (ประหยัดแรม)
function pruneCache() {
  if (!SEEK_CACHE) return;
  const keep = new Set();
  for (const gid of client.guilds.cache.keys()) {
    const q = useQueue(gid);
    if (!q) continue;
    if (q.currentTrack) keep.add(cacheKey(q.currentTrack));
    for (const t of q.tracks.toArray()) keep.add(cacheKey(t));
  }
  for (const k of [...audioStore.keys()]) if (!keep.has(k)) audioStore.delete(k);
}

// โหลดรายการอีโมจิของแอปจาก Discord ตอนบอทออนไลน์ (อัปโหลดในหน้า Developer Portal > Emojis ได้เลย ไม่ต้องมี emojis.json)
// ชื่ออีโมจิต้องตรงกับชื่อไฟล์ใน icons/ เช่น pause, play, loop, stplay (GIF จะถูกตรวจว่าเป็นอีโมจิขยับให้เอง)
async function loadAppEmojis() {
  try {
    const res = await client.rest.get(`/applications/${client.application.id}/emojis`);
    const items = res?.items || [];
    if (!items.length) { console.log('[emoji] ยังไม่มีอีโมจิของแอปในบอท ใช้อีโมจิสำรอง'); return; }
    const ids = {};
    for (const e of items) {
      ids[e.name] = e.id;
      if (e.animated) ANIMATED.add(e.name); else ANIMATED.delete(e.name);
    }
    EMOJI_IDS = { ...EMOJI_IDS, ...ids };
    rowCache.clear(); // ปุ่มที่เก็บไว้ใช้ซ้ำสร้างด้วยอีโมจิชุดเก่า ล้างให้สร้างใหม่
    console.log(`[emoji] โหลดอีโมจิของแอป ${items.length} ตัว`);
  } catch (e) {
    console.error('[emoji] โหลดอีโมจิของแอปไม่สำเร็จ (ใช้ emojis.json/อีโมจิสำรองแทน):', e?.message || e);
  }
}

// =====================================================================
// ระบบเพิ่มเติม: สีตามปกเพลง • ลดแคชตามแรม • /status • /blacklist
// =====================================================================
async function fetchTimeout(url, ms = 5000, opts = {}) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try { return await fetch(url, { ...opts, signal: ctl.signal }); } finally { clearTimeout(t); }
}

// ---------- 1) สีของ embed ตามปกเพลง ----------
// ใช้ ffmpeg ตัวเดียวกับที่เล่นเสียง ย่อปกเหลือ 48x27 พิกเซลแล้วหาสีเด่น (ไม่ต้องติดตั้งแพ็กเกจเพิ่ม)
const { spawn } = require('child_process');
const coverColors = new Map(); // trackKey -> สี (เลข) หรือ null ถ้าไม่มีสีเด่น/ดึงไม่ได้
const coverJobs = new Map();
const ytId = (url) => String(url || '').match(/(?:[?&]v=|youtu\.be\/|shorts\/)([\w-]{11})/)?.[1];

let ffmpegBin = null;
function findFfmpeg() {
  if (ffmpegBin) return ffmpegBin;
  for (const get of [() => require('ffmpeg-static'), () => require('prism-media').FFmpeg.getInfo().command]) {
    try { const p = get(); if (p) return (ffmpegBin = p); } catch { /* ลองตัวถัดไป */ }
  }
  return (ffmpegBin = 'ffmpeg');
}

function rawPixels(buf, w, h) { // ภาพ -> พิกเซล RGB ดิบ (w*h*3 ไบต์) หรือ null
  return new Promise((resolve) => {
    let p;
    try {
      p = spawn(findFfmpeg(), ['-v', 'error', '-threads', '1', '-i', 'pipe:0', '-frames:v', '1', '-vf', `scale=${w}:${h}:flags=area`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { stdio: ['pipe', 'pipe', 'ignore'] });
    } catch { return resolve(null); }
    const chunks = [];
    const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch { /* ไม่เป็นไร */ } resolve(null); }, 6000);
    p.stdout.on('data', (d) => chunks.push(d));
    p.on('error', () => { clearTimeout(timer); resolve(null); });
    p.on('close', () => { clearTimeout(timer); const out = Buffer.concat(chunks); resolve(out.length >= w * h * 3 ? out : null); });
    p.stdin.on('error', () => {});
    p.stdin.end(buf);
  });
}

function dominantColor(px) {
  const n = Math.floor(px.length / 3);
  const bins = Array.from({ length: 24 }, () => ({ w: 0, r: 0, g: 0, b: 0 }));
  for (let k = 0; k < n; k++) {
    const r = px[k * 3], g = px[k * 3 + 1], b = px[k * 3 + 2];
    const mx = Math.max(r, g, b), d = mx - Math.min(r, g, b);
    const v = mx / 255, s = mx ? d / mx : 0;
    if (s < 0.25 || v < 0.25) continue; // ข้ามสีเทา/ดำ/ขาว
    let hue = d === 0 ? 0 : mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    hue = (hue * 60 + 360) % 360;
    const wt = s * v, bin = bins[Math.floor(hue / 15) % 24];
    bin.w += wt; bin.r += r * wt; bin.g += g * wt; bin.b += b * wt;
  }
  let best = -1, bestScore = 0;
  for (let k = 0; k < 24; k++) {
    const sc = bins[k].w + 0.5 * (bins[(k + 23) % 24].w + bins[(k + 1) % 24].w);
    if (sc > bestScore) { bestScore = sc; best = k; }
  }
  if (best < 0 || bins[best].w < n * 0.03) return null; // ปกขาวดำ/ไม่มีสีเด่น -> ใช้สีเดิม
  const bn = bins[best];
  let r = bn.r / bn.w, g = bn.g / bn.w, b = bn.b / bn.w;
  const top = Math.max(r, g, b);
  if (top < 190) { const f = 190 / top; r *= f; g *= f; b *= f; } // ทำให้สว่างพอมองเห็นบนพื้นเข้ม
  return (Math.min(255, Math.round(r)) << 16) | (Math.min(255, Math.round(g)) << 8) | Math.min(255, Math.round(b));
}

async function loadCover(track) {
  const id = ytId(track.url);
  const url = id ? `https://i.ytimg.com/vi/${id}/mqdefault.jpg` : track.thumbnail;
  if (!url) return null;
  const res = await fetchTimeout(url, 4000);
  if (!res.ok) {
    try { await res.body?.cancel(); } catch { /* ไม่เป็นไร */ } // ปิด body ที่ไม่ได้อ่าน ไม่งั้นการเชื่อมต่อค้างสะสม
    throw new Error(`โหลดรูปปกไม่ได้ (HTTP ${res.status})`);
  }
  const px = await rawPixels(Buffer.from(await res.arrayBuffer()), 48, 27);
  if (!px) throw new Error('ffmpeg ถอดรูปปกไม่สำเร็จ (หา ffmpeg ไม่เจอ หรือรูปเสีย)');
  return dominantColor(px);
}

function ensureCover(track) {
  const k = trackKey(track);
  if (coverColors.has(k)) return Promise.resolve(coverColors.get(k));
  if (coverJobs.has(k)) return coverJobs.get(k);
  const job = loadCover(track)
    .catch((e) => { console.warn(`[cover] ดึงสีปกไม่สำเร็จ: ${e?.message || e}`); return null; })
    .then((c) => {
      console.log(`[cover] ${String(track.title).slice(0, 40)} -> ${c == null ? 'ไม่มีสีเด่น ใช้สีเดิม' : '#' + c.toString(16).padStart(6, '0')}`);
      coverColors.set(k, c);
      coverJobs.delete(k);
      if (coverColors.size > 60) coverColors.delete(coverColors.keys().next().value);
      return c;
    });
  coverJobs.set(k, job);
  return job;
}

const escMd = (t) => String(t).replace(/([\\*_~|`>])/g, '\\$1');
// เมนูเลือก "เพิ่มเติม" บนแผงหลัก (select menu ต้องอยู่แถวของตัวเอง)
// placeholder ใส่อีโมจิคัสตอมไม่ได้ (Discord จำกัด) จึงใช้ ⚙️ ธรรมดา ส่วนตัวเลือกด้านในยังใช้ไอคอนคัสตอมได้
function moreMenu(autoOn, disabled = false) {
  return new StringSelectMenuBuilder()
    .setCustomId('moreSel')
    .setPlaceholder('⚙️ เพิ่มเติม')
    .setDisabled(disabled)
    .addOptions(
      { label: 'กรอเวลา', description: 'พิมพ์เวลา เช่น 1:30', value: 'seek', emoji: btnEmoji('seek', '🎯') },
      autoOn
        ? { label: 'ปิดสุ่มเพลงต่อเนื่อง', description: 'เล่นเฉพาะเพลงในคิว', value: 'autoplay', emoji: btnEmoji('stop', '🛑') }
        : { label: 'เปิดสุ่มเพลงต่อเนื่อง', description: 'เล่นเพลงคล้ายเพลงก่อนหน้าไปเรื่อย ๆ เมื่อคิวหมด', value: 'autoplay', emoji: btnEmoji('auto', '🎲') },
    );
}

// ---------- 3) ลดแคชตามแรมอัตโนมัติ ----------
// RAM_LIMIT_MB ใน .env (ค่าเริ่มต้น 350) เกินแล้วบอทจะลดเพดานแคชเสียง ทิ้งเพลงที่ไม่ได้ใช้ และหยุดโหลดล่วงหน้าชั่วคราว
const RAM_LIMIT_MB = Number(process.env.RAM_LIMIT_MB) || 350;
let ramPressure = false;

function protectedKeys() { // เพลงที่กำลังเล่น + เพลงถัดไป ห้ามทิ้ง
  const keep = new Set();
  for (const gid of client.guilds.cache.keys()) {
    const q = useQueue(gid);
    if (!q) continue;
    if (q.currentTrack) keep.add(cacheKey(q.currentTrack));
    const nx = q.tracks.toArray()[0];
    if (nx) keep.add(cacheKey(nx));
  }
  return keep;
}

// ปัญหาเดิม: ตัดสินจาก RSS อย่างเดียว แต่ Node แทบไม่คืน RSS ให้ระบบหลังลบแคช (หน่วยความจำแตกเป็นชิ้น)
// พอเกินเพดานครั้งเดียว ramPressure จะค้างเป็น true ตลอด -> หยุดโหลดล่วงหน้าถาวร + แคชเหลือ 16MB
// -> ทุกเพลงต้องรอโหลดทั้งเพลงก่อนเล่น = "ยิ่งเปิดนานยิ่งช้า" จนกว่าจะรีสตาร์ท
// ตอนนี้ดูหน่วยความจำที่ "ใช้อยู่จริง" (heap + Buffer) ประกอบด้วย ถ้าของจริงลดแล้วก็กลับมาทำงานปกติ
const MB = 1048576;
const cacheBytes = () => { let t = 0; for (const b of audioStore.values()) t += b.length; return t; };
let ramFragWarnAt = 0;
function memInfo() {
  const m = process.memoryUsage();
  return { rss: Math.round(m.rss / MB), live: Math.round((m.heapUsed + (m.arrayBuffers || 0)) / MB), heap: Math.round(m.heapUsed / MB), buf: Math.round((m.arrayBuffers || 0) / MB) };
}
function ramGuard() {
  let { rss, live } = memInfo();
  if (rss > RAM_LIMIT_MB && typeof global.gc === 'function') { global.gc(); ({ rss, live } = memInfo()); } // run.sh ใส่ --expose-gc ให้แล้ว
  const liveHigh = live > RAM_LIMIT_MB * 0.55;
  if (rss > RAM_LIMIT_MB && liveHigh) {
    if (!ramPressure) console.warn(`[ram] แรม ${rss}MB (ใช้จริง ${live}MB) เกิน ${RAM_LIMIT_MB}MB เริ่มลดแคชและหยุดโหลดล่วงหน้า`);
    ramPressure = true;
    cacheMax = Math.max(16 * MB, Math.floor(Math.min(cacheMax, cacheBytes()) * 0.6)); // ลดจากขนาดแคชจริง ไม่คูณ 0.6 ซ้ำทุก 15 วิ
    const keep = protectedKeys();
    let total = cacheBytes();
    for (const k of [...audioStore.keys()]) {
      if (total <= cacheMax) break;
      if (keep.has(k)) continue;
      total -= audioStore.get(k).length;
      audioStore.delete(k);
    }
    if (rss > RAM_LIMIT_MB * 1.15) console.warn(`[mem] ใช้แรม ${rss}MB (สูง เสี่ยงโดนโฮสต์ปิดเพราะแรมเต็ม)`);
  } else if (ramPressure && (rss < RAM_LIMIT_MB * 0.85 || live < RAM_LIMIT_MB * 0.45)) {
    ramPressure = false;
    console.log(`[ram] แรม ${rss}MB (ใช้จริง ${live}MB) กลับมาโหลดล่วงหน้าตามปกติ`);
  } else if (!ramPressure && rss > RAM_LIMIT_MB && Date.now() - ramFragWarnAt > 30 * 60_000) {
    // RSS สูงแต่ของที่ใช้จริงน้อย = แค่ Node ยังไม่คืนแรมให้ระบบ ไม่ต้องหยุดโหลดล่วงหน้า
    ramFragWarnAt = Date.now();
    console.log(`[ram] RSS ${rss}MB แต่ใช้จริงแค่ ${live}MB (Node ยังไม่คืนแรม) ทำงานต่อตามปกติ`);
  }
  if (!ramPressure && cacheMax < CACHE_MAX_DEFAULT) {
    cacheMax = Math.min(CACHE_MAX_DEFAULT, Math.round(cacheMax * 1.25));
  }
}
setInterval(ramGuard, 15_000).unref();

// ---------- 4) /status ----------
const fmtUptime = (sec) => {
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  return [d && `${d} วัน`, (d || h) && `${h} ชม.`, `${m} นาที`].filter(Boolean).join(' ');
};

// ---------- สถิติความเร็ว (ดูใน /status) ----------
const startStats = []; // ms จากกดเล่น/ข้าม -> เพลงเริ่มจริง (20 ครั้งล่าสุด)
const seekStats = [];  // { ms, where } การกรอ 20 ครั้งล่าสุด
const panelFailTimes = []; // เวลาที่แก้แผงไม่สำเร็จ
const startReq = new Map(); // gid -> เวลาที่สั่งเล่นเพลงถัดไป
const pushCap = (arr, v, n = 20) => { arr.push(v); if (arr.length > n) arr.shift(); };
const median = (arr) => { if (!arr.length) return 0; const s = [...arr].sort((a, b) => a - b); return s[Math.floor((s.length - 1) / 2)]; };
const fmtSec = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)} วิ` : `${Math.round(ms)} ms`);

// ตัวเข้ารหัสเสียงที่ "โหลดได้จริง" (เดิมเช็กแค่ว่ามีไฟล์ แต่บนมือถือตัว native อาจโหลดไม่ขึ้นแล้วตกไปใช้ตัว JS ที่กิน CPU)
let opusInfo = null;
function detectOpus() {
  if (opusInfo) return opusInfo;
  const loads = (m) => { try { require(m); return true; } catch { return false; } };
  const native = ['mediaplex', '@discordjs/opus', '@evan/opus'].find(loads) || null;
  opusInfo = { native, js: !native && loads('opusscript') };
  return opusInfo;
}

function statusEmbed() {
  let playing = 0;
  for (const gid of client.guilds.cache.keys()) {
    const q = useQueue(gid);
    if (q?.currentTrack && q.node.isPlaying()) playing++;
  }
  const now = Date.now();
  const cb = cacheBytes();
  const mem = memInfo();
  const ytAge = fmtUptime((now - ytSessionAt) / 1000);
  const lag = loopLagMs();
  const rl = rateHits.filter((t) => now - t < 3_600_000).length;
  const pf = panelFailTimes.filter((t) => now - t < 3_600_000).length;
  const rtt50 = median(editRtt.samples), rtt95 = pctl(editRtt.samples, 0.95);
  const st50 = median(startStats);
  const sk = seekStats.map((x) => x.ms);
  const sk50 = median(sk);
  const lastSeek = seekStats[seekStats.length - 1];
  const dl = dlStats.length ? dlStats.reduce((a, x) => a + x.mb, 0) / (dlStats.reduce((a, x) => a + x.ms, 0) / 1000) : 0;
  const op = detectOpus();

  // สรุปอัตโนมัติว่าตอนนี้อะไรทำให้ช้า (ถ้ามี)
  const warn = [];
  if (cpuPct >= 85) warn.push(`CPU ${cpuPct}% เครื่องทำงานเต็มกำลัง (เสียงอาจกระตุก ทุกอย่างช้า)`);
  if (lag >= 100) warn.push(`event loop หน่วง ${lag} ms (บอทตอบสนองช้า)`);
  if (!op.native) warn.push(op.js ? 'ใช้ตัวเข้ารหัสเสียงแบบ JS (opusscript) กิน CPU มาก' : 'หาตัวเข้ารหัสเสียงไม่เจอ');
  if (rl >= 20) warn.push(`โดน Discord จำกัดความถี่ ${rl} ครั้ง/ชม. (เวลาบนแผงจะกระตุก)`);
  if (rtt50 >= 900) warn.push(`แก้ข้อความไป Discord ช้า (${fmtSec(rtt50)}) เน็ตช้า`);
  if (sk50 >= 2000) warn.push(`กรอเวลาช้า (${fmtSec(sk50)})`);
  if (st50 >= 4000) warn.push(`เริ่มเพลงช้า (${fmtSec(st50)})`);
  if (dl && dl < 0.3) warn.push(`โหลดเพลงจาก YouTube ช้า (${dl.toFixed(2)} MB/วิ)`);
  if (ramPressure) warn.push('แรมเกินเพดาน กำลังลดแคช');

  return new EmbedBuilder()
    .setColor(warn.length ? COLOR.pause : COLOR.play)
    .setAuthor({ name: 'G-MUSIC', iconURL: client.user?.displayAvatarURL?.() })
    .setTitle('📊 สถานะบอท')
    .setDescription(warn.length ? `⚠️ **สิ่งที่ทำให้ช้าตอนนี้**\n${warn.map((w) => `• ${w}`).join('\n')}` : '✅ ไม่พบอะไรผิดปกติ')
    .addFields(
      { name: 'Ping', value: `${Math.round(client.ws.ping)} ms`, inline: true },
      { name: 'CPU (1 นาที)', value: `${cpuPct}%`, inline: true },
      { name: 'Event loop (1 นาที)', value: `${lag} ms`, inline: true },
      { name: 'เริ่มเพลง (ค่ากลาง)', value: startStats.length ? `${fmtSec(st50)} (${startStats.length} ครั้ง)` : '-', inline: true },
      { name: 'กรอเวลา (ค่ากลาง)', value: sk.length ? `${fmtSec(sk50)}${lastSeek ? `\nล่าสุด ${fmtSec(lastSeek.ms)} (${lastSeek.where})` : ''}` : '-', inline: true },
      { name: 'แก้แผงไป Discord', value: editRtt.samples.length ? `${fmtSec(rtt50)} (ช้าสุด ${fmtSec(rtt95)})` : '-', inline: true },
      { name: 'โหลดเพลงจาก YouTube', value: dl ? `${dl.toFixed(2)} MB/วิ` : '-', inline: true },
      { name: 'จำกัดความถี่ / แผงพลาด (1 ชม.)', value: `${rl} / ${pf} ครั้ง`, inline: true },
      { name: 'ตัวเข้ารหัสเสียง', value: op.native || (op.js ? 'opusscript (JS)' : 'ไม่พบ'), inline: true },
      { name: 'แรม', value: `${mem.rss} / ${RAM_LIMIT_MB} MB (ใช้จริง ${mem.live})`, inline: true },
      { name: 'แคชเสียง', value: `${audioStore.size} เพลง • ${(cb / MB).toFixed(0)} / ${(cacheMax / MB).toFixed(0)} MB`, inline: true },
      { name: 'กำลังเล่น', value: `${playing} / ${client.guilds.cache.size} เซิร์ฟ`, inline: true },
      { name: 'ทำงานมาแล้ว', value: fmtUptime(process.uptime()), inline: true },
      { name: 'เซสชัน YouTube', value: `รีเฟรช ${ytAge} ที่แล้ว`, inline: true },
      { name: 'นาฬิกาแผง', value: `ส่งล่วงหน้า ${Math.round(clockLead())} ms`, inline: true },
    );
}

// ---------- 5) /blacklist (ผู้ใช้ + คำค้น ต่อเซิร์ฟเวอร์) ----------
const getBL = (gid) => { const b = settings[`bl:${gid}`] || {}; return { users: b.users || [], words: b.words || [] }; };
function saveBL(gid, bl) {
  if (!bl.users.length && !bl.words.length) delete settings[`bl:${gid}`];
  else settings[`bl:${gid}`] = bl;
  saveSettings();
}
const isBlockedUser = (gid, uid) => !!gid && getBL(gid).users.includes(uid);
const blockedWord = (gid, text) => {
  if (!gid) return null;
  const t = String(text || '').toLowerCase();
  return getBL(gid).words.find((w) => t.includes(w)) || null;
};
function purgeQueued(gid, pred) { // เอาเพลงที่ตรงเงื่อนไขออกจากคิว (ไม่แตะเพลงที่กำลังเล่น)
  const q = useQueue(gid);
  if (!q) return 0;
  let n = 0;
  for (const t of q.tracks.toArray()) {
    if (!pred(t)) continue;
    try { q.node.remove(t); n++; } catch { /* ข้าม */ }
  }
  return n;
}

// ---------- 6) ประวัติการกด (/log) + ต้องอยู่ห้องเสียงเดียวกับบอท ----------
const LOG_FILE = path.join(__dirname, 'actionlog.json');
const LOG_MAX = 300; // เก็บล่าสุดต่อเซิร์ฟเวอร์
let actionLog = {};
try { actionLog = JSON.parse(fs.readFileSync(LOG_FILE, 'utf8')); } catch { actionLog = {}; }
let logDirty = false;
const flushLog = (sync) => {
  if (!logDirty) return;
  logDirty = false;
  try {
    if (sync) fs.writeFileSync(LOG_FILE, JSON.stringify(actionLog));
    else fs.writeFile(LOG_FILE, JSON.stringify(actionLog), (e) => { if (e) console.error('[log] เขียนไฟล์ไม่สำเร็จ:', e.message); });
  } catch (e) { console.error('[log] เขียนไฟล์ไม่สำเร็จ:', e?.message || e); }
};
setInterval(() => flushLog(false), 10_000).unref();
process.on('exit', () => flushLog(true));

const VC_GUARDED = new Set(['search', 'searchModal', 'pickTrack', 'pause', 'skip', 'stop', 'loop', 'volume', 'volumeModal', 'more', 'moreSel', 'seekModal', 'voteSel']);
const BTN_LABEL = { search: '🔍 กดค้นหา', pause: '⏯️ หยุด/เล่นต่อ', skip: '⏭️ ข้ามเพลง/เริ่มโหวตข้าม', loop: '🔁 สลับลูปเพลง', volume: '🔊 เปิดช่องตั้งเสียง', more: '⚙️ เปิดเมนูเพิ่มเติม', stop: '⏹️ หยุดทั้งหมด' };
const MORE_LABEL = { seek: 'กรอเวลา', autoplay: 'สลับสุ่มเพลงต่อเนื่อง' };

function describeAction(i) { // คืนข้อความสั้น ๆ ว่าคนนี้ทำอะไร (null = ไม่ต้องบันทึก)
  try {
    if (i.isChatInputCommand()) {
      if (i.commandName === 'log') return null;
      const sub = i.options.getSubcommand(false);
      return `/${i.commandName}${sub ? ` ${sub}` : ''}`;
    }
    if (i.isButton()) return BTN_LABEL[i.customId] ?? null;
    if (i.isStringSelectMenu()) {
      if (i.customId === 'pickTrack') return `🎵 เลือกเล่น: ${searchCache.get(i.user.id)?.[Number(i.values[0])]?.title ?? '?'}`;
      if (i.customId === 'moreSel') return `⚙️ เมนูเพิ่มเติม: ${MORE_LABEL[i.values[0]] ?? i.values[0]}`;
      if (i.customId === 'voteSel') return `🗳️ โหวต: ${i.values[0] === 'skip' ? 'ข้ามเพลง' : 'ไม่ข้าม'}`;
    }
    if (i.isModalSubmit()) {
      if (i.customId === 'searchModal') return `🔎 ค้นหา: ${i.fields.getTextInputValue('query')}`;
      if (i.customId === 'volumeModal') return `🔊 ตั้งเสียง: ${i.fields.getTextInputValue('vol')}`;
      if (i.customId === 'seekModal') return `🎯 กรอเวลา: ${i.fields.getTextInputValue('time')}`;
    }
  } catch { /* ไม่เป็นไร */ }
  return null;
}

function logAct(i, note) {
  if (!i.guildId) return;
  const what = describeAction(i);
  if (!what) return;
  const arr = (actionLog[i.guildId] ||= []);
  arr.push({ t: Date.now(), u: i.user.id, w: what.slice(0, 120), ...(note ? { x: note } : {}) });
  if (arr.length > LOG_MAX) arr.splice(0, arr.length - LOG_MAX);
  logDirty = true;
}

// ---------- ลงทะเบียนคำสั่ง /status /blacklist /log อัตโนมัติตอนบอทออนไลน์ ----------
const NEW_COMMANDS = [
  { name: 'status', description: 'ดูสถานะบอท (ping, แรม, เวลาทำงาน)', dm_permission: false },
  { name: 'reset', description: 'รีแผงเพลง: ล้างข้อความในห้องเพลงแล้วส่งแผงใหม่ (พิมพ์ในห้องเพลง)', dm_permission: false },
  {
    name: 'log',
    description: 'ดูประวัติว่าใครกดอะไรบ้าง ต้องมีสิทธิ์จัดการเซิร์ฟเวอร์',
    dm_permission: false,
    default_member_permissions: String(PermissionFlagsBits.ManageGuild),
    options: [
      { type: 6, name: 'user', description: 'ดูเฉพาะคนนี้' },
      { type: 4, name: 'count', description: 'จำนวนรายการล่าสุด (1-40 ค่าเริ่มต้น 20)', min_value: 1, max_value: 40 },
    ],
  },
  {
    name: 'blacklist',
    description: 'จัดการรายชื่อบล็อก (ผู้ใช้/คำค้น) ต้องมีสิทธิ์จัดการเซิร์ฟเวอร์',
    dm_permission: false,
    default_member_permissions: String(PermissionFlagsBits.ManageGuild),
    options: [
      { type: 1, name: 'add', description: 'เพิ่มผู้ใช้หรือคำค้นต้องห้าม', options: [
        { type: 6, name: 'user', description: 'ผู้ใช้ที่จะบล็อก' },
        { type: 3, name: 'word', description: 'คำที่ห้ามค้น/ห้ามเล่น', max_length: 50 },
      ] },
      { type: 1, name: 'remove', description: 'เอาผู้ใช้หรือคำค้นออกจากรายการบล็อก', options: [
        { type: 6, name: 'user', description: 'ผู้ใช้ที่จะปลดบล็อก' },
        { type: 3, name: 'word', description: 'คำที่จะปลดบล็อก', max_length: 50 },
      ] },
      { type: 1, name: 'list', description: 'ดูรายการบล็อกทั้งหมด' },
    ],
  },
];
async function registerNewCommands() {
  try {
    const existing = await client.application.commands.fetch();
    for (const def of NEW_COMMANDS) {
      const cur = existing.find((c) => c.name === def.name);
      if (!cur) await client.application.commands.create(def);
      else if (!cur.equals(def)) await client.application.commands.edit(cur.id, def);
    }
  } catch (e) { console.error('[cmd] ลงทะเบียนคำสั่ง /status /blacklist ไม่สำเร็จ:', e?.message || e); }
}

// ตรวจแพ็กเกจเสริมที่ช่วยลด CPU/ปิง แล้วแนะนำใน log (ไม่บังคับ)
function perfHints() {
  const has = (m) => { try { require.resolve(m); return true; } catch { return false; } };
  const op = detectOpus();
  const opus = op.native || (op.js ? 'opusscript' : null);
  console.log(`[perf] node ${process.version} | ตัวเข้ารหัสเสียง (โหลดได้จริง): ${opus || 'ไม่พบ'} | FAST_START=${FAST_START ? 'on' : 'off'} | LIGHT_AUDIO=${LIGHT_AUDIO ? 'on' : 'off'}`);
  if (!op.native) console.warn('[perf] ตัวเข้ารหัสเสียงเป็น JS ล้วน (opusscript) กิน CPU มาก ถ้าติดตั้งได้ ลอง npm i mediaplex หรือ @discordjs/opus');
  const miss = ['zlib-sync', 'bufferutil'].filter((m) => !has(m));
  if (miss.length) console.log(`[perf] ลด CPU/ปิงของการเชื่อมต่อได้ด้วย: npm i ${miss.join(' ')} (ไม่บังคับ)`);
}

client.once('clientReady', async () => {
  // โหมดประหยัดแรม (ค่าเริ่มต้น): โหลดเฉพาะ YouTube ไม่โหลด Spotify/SoundCloud/ฯลฯ ถ้าอยากได้ครบใส่ LITE=off ใน .env
  if ((process.env.LITE || 'on').toLowerCase() === 'off') await player.extractors.loadMulti(DefaultExtractors);
  await player.extractors.register(CachedYoutubeExtractor, {});
  ytSessionAt = Date.now();
  console.log(`✅ ออนไลน์ในชื่อ ${client.user.tag}`);
  perfHints();
  await loadAppEmojis();
  registerNewCommands().catch(() => {}); // ลงทะเบียน /status และ /blacklist
  // เปิดบอท/โหลดใหม่: คืนค่าเริ่มต้นทุกอย่าง (เสียง 100%, ไม่ลูป, ปิดสุ่มเพลง) ก่อนวาดแผงใหม่
  for (const k of Object.keys(settings)) if (k.startsWith('vol:')) delete settings[k];
  saveSettings();
  autoGuilds.clear();
  await resetChannels();
});

client.on('interactionCreate', async (i) => {
  try {
    if (i.guildId) touch(i.guildId);
    // ผู้ใช้ที่ถูก /blacklist: ใช้บอทไม่ได้ (คนมีสิทธิ์จัดการเซิร์ฟเวอร์ไม่ถูกบล็อก กันล็อกตัวเอง)
    if (i.guildId && i.isRepliable() && isBlockedUser(i.guildId, i.user.id) && !i.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      logAct(i, '⛔ ถูกบล็อก (blacklist)');
      return i.reply({ content: '🚫 คุณถูกบล็อกจากการใช้บอทในเซิร์ฟเวอร์นี้', flags: EPHEMERAL });
    }
    // ต้องอยู่ห้องเสียงเดียวกับบอทถึงจะกดปุ่ม/เมนู/ฟอร์มของแผงได้ (ถ้าบอทยังไม่ได้เข้าห้อง ผ่านได้ตามปกติ)
    if (i.guildId && !i.isChatInputCommand() && VC_GUARDED.has(i.customId)) {
      const botVc = i.guild.members.me?.voice?.channelId;
      if (botVc && i.member?.voice?.channelId !== botVc) {
        logAct(i, '⛔ ไม่ได้อยู่ห้องเสียงเดียวกับบอท');
        return i.reply({ content: `❌ ต้องอยู่ห้องเสียงเดียวกับบอท (<#${botVc}>) ถึงจะใช้ได้`, flags: EPHEMERAL });
      }
    }
    // กำลังทำคำสั่งหยุด/เล่นต่อ/ข้าม/ลูป: ปุ่ม/เมนูอื่นที่กดซ้อนเข้ามาไม่ทำงาน
    if (i.guildId && !i.isChatInputCommand() && ctlOn(i.guildId) && VC_GUARDED.has(i.customId)) {
      logAct(i, '⏳ ถูกปฏิเสธ (กำลังทำคำสั่งก่อนหน้า)');
      return i.reply({ content: '⏳ กำลังดำเนินการ รอสักครู่', flags: EPHEMERAL });
    }
    logAct(i); // บันทึกว่าใครกดอะไร (ดูได้ด้วย /log)

    // /log
    if (i.isChatInputCommand() && i.commandName === 'log') {
      if (!i.inGuild()) return i.reply({ content: '❌ ใช้ได้เฉพาะในเซิร์ฟเวอร์', flags: EPHEMERAL });
      if (!i.memberPermissions?.has(PermissionFlagsBits.ManageGuild))
        return i.reply({ content: '❌ ต้องมีสิทธิ์ "จัดการเซิร์ฟเวอร์" ถึงจะใช้คำสั่งนี้ได้', flags: EPHEMERAL });
      const lu = i.options.getUser('user');
      const ln = i.options.getInteger('count') ?? 20;
      let rows = actionLog[i.guildId] || [];
      if (lu) rows = rows.filter((r) => r.u === lu.id);
      rows = rows.slice(-ln).reverse();
      if (!rows.length) return i.reply({ content: 'ยังไม่มีประวัติการใช้งาน', flags: EPHEMERAL });
      let desc = '';
      for (const r of rows) {
        const ts = Math.floor(r.t / 1000);
        const line = `<t:${ts}:${Date.now() - r.t < 86_400_000 ? 'T' : 'f'}> <@${r.u}> ${escMd(r.w)}${r.x ? ` — ${r.x}` : ''}\n`;
        if (desc.length + line.length > 3900) break;
        desc += line;
      }
      return i.reply({
        embeds: [new EmbedBuilder().setColor(COLOR.play).setTitle(`📜 ประวัติการใช้งาน${lu ? ` ของ ${lu.username}` : ''}`).setDescription(desc).setFooter({ text: `ล่าสุดก่อน • เก็บไว้ไม่เกิน ${LOG_MAX} รายการต่อเซิร์ฟเวอร์` })],
        flags: EPHEMERAL,
      });
    }

    // /status
    // /reset -> รีแผงเพลง (ใช้ได้เฉพาะในห้องเพลง) เพลงที่เล่นอยู่ไม่สะดุด
    if (i.isChatInputCommand() && i.commandName === 'reset') {
      if (!i.inGuild()) return i.reply({ content: '❌ ใช้ได้เฉพาะในเซิร์ฟเวอร์', flags: EPHEMERAL });
      const gid = i.guildId;
      const musicCh = settings[gid] || panels.get(gid)?.channelId;
      if (!musicCh) return i.reply({ content: '❌ ยังไม่ได้ตั้งห้องเพลง ใช้ /setchannel ก่อน', flags: EPHEMERAL });
      if (i.channelId !== musicCh) return i.reply({ content: `❌ ใช้คำสั่งนี้ในห้อง <#${musicCh}> เท่านั้นนะ`, flags: EPHEMERAL });
      const last = resetCooldown.get(gid) || 0;
      if (Date.now() - last < 10_000) return i.reply({ content: '⏳ เพิ่งรีแผงไป รอสักครู่แล้วลองใหม่', flags: EPHEMERAL });
      resetCooldown.set(gid, Date.now());
      await i.deferReply({ flags: EPHEMERAL });
      const m = await resetPanel(gid, `/reset โดย ${i.user.tag}`);
      // ล้างข้อความอื่นในห้องเพลง (ล่าสุด 100 ข้อความ อายุไม่เกิน 14 วัน) เหมือนตอนเปิดบอท เว้นแผงใหม่ไว้
      try {
        const msgs = await i.channel.messages.fetch({ limit: 100 });
        const keep = new Set([m?.id, panels.get(gid)?.id, votes.get(gid)?.msg?.id].filter(Boolean));
        const del = msgs.filter((x) => !keep.has(x.id));
        if (del.size) await i.channel.bulkDelete(del, true);
      } catch (e) { console.error('[reset] ล้างข้อความไม่สำเร็จ:', e?.message || e); }
      return i.editReply(m ? '✅ รีแผงเรียบร้อย' : '⚠️ ส่งแผงใหม่ไม่สำเร็จ ตรวจสิทธิ์ส่งข้อความของบอทในห้องนี้');
    }

    if (i.isChatInputCommand() && i.commandName === 'status') {
      return i.reply({ embeds: [statusEmbed()], flags: EPHEMERAL });
    }

    // /blacklist add | remove | list
    if (i.isChatInputCommand() && i.commandName === 'blacklist') {
      if (!i.inGuild()) return i.reply({ content: '❌ ใช้ได้เฉพาะในเซิร์ฟเวอร์', flags: EPHEMERAL });
      if (!i.memberPermissions?.has(PermissionFlagsBits.ManageGuild))
        return i.reply({ content: '❌ ต้องมีสิทธิ์ "จัดการเซิร์ฟเวอร์" ถึงจะใช้คำสั่งนี้ได้', flags: EPHEMERAL });
      const gid = i.guildId, sub = i.options.getSubcommand();
      const bl = getBL(gid);
      if (sub === 'list') {
        return i.reply({
          embeds: [new EmbedBuilder().setColor(COLOR.pause).setTitle('🚫 รายการบล็อก').addFields(
            { name: `ผู้ใช้ (${bl.users.length})`, value: (bl.users.map((id) => `<@${id}>`).join(' ') || '*ไม่มี*').slice(0, 1024) },
            { name: `คำค้น (${bl.words.length})`, value: (bl.words.map((x) => `\`${x}\``).join(' ') || '*ไม่มี*').slice(0, 1024) },
          )],
          flags: EPHEMERAL,
        });
      }
      const u = i.options.getUser('user');
      const w = (i.options.getString('word') || '').trim().toLowerCase();
      if (!u && !w) return i.reply({ content: '❌ ระบุผู้ใช้หรือคำค้นอย่างน้อยหนึ่งอย่าง', flags: EPHEMERAL });
      const out = [];
      if (sub === 'add') {
        if (u) {
          const mem = i.options.getMember('user');
          if (u.bot) out.push('❌ บล็อกบอทไม่ได้');
          else if (u.id === i.user.id) out.push('❌ บล็อกตัวเองไม่ได้');
          else if (mem?.permissions?.has(PermissionFlagsBits.ManageGuild)) out.push(`❌ <@${u.id}> มีสิทธิ์จัดการเซิร์ฟเวอร์ บล็อกไม่ได้`);
          else if (bl.users.includes(u.id)) out.push(`⚠️ <@${u.id}> ถูกบล็อกอยู่แล้ว`);
          else if (bl.users.length >= 100) out.push('❌ รายชื่อผู้ใช้เต็ม (100)');
          else {
            bl.users.push(u.id);
            const n = purgeQueued(gid, (t) => t.requestedBy?.id === u.id);
            out.push(`✅ บล็อก <@${u.id}> แล้ว${n ? ` (เอาเพลงของเขาออกจากคิว ${n} เพลง)` : ''}`);
          }
        }
        if (w) {
          if (w.length < 2) out.push('❌ คำค้นสั้นเกินไป (อย่างน้อย 2 ตัวอักษร)');
          else if (bl.words.includes(w)) out.push(`⚠️ คำว่า \`${w}\` ถูกบล็อกอยู่แล้ว`);
          else if (bl.words.length >= 50) out.push('❌ รายการคำเต็ม (50)');
          else {
            bl.words.push(w);
            const n = purgeQueued(gid, (t) => `${t.title} ${t.author}`.toLowerCase().includes(w));
            out.push(`✅ บล็อกคำว่า \`${w}\` แล้ว${n ? ` (เอาเพลงที่ตรงออกจากคิว ${n} เพลง)` : ''}`);
          }
        }
      } else {
        if (u) {
          const k = bl.users.indexOf(u.id);
          if (k >= 0) { bl.users.splice(k, 1); out.push(`✅ ปลดบล็อก <@${u.id}> แล้ว`); } else out.push(`⚠️ <@${u.id}> ไม่ได้ถูกบล็อก`);
        }
        if (w) {
          const k = bl.words.indexOf(w);
          if (k >= 0) { bl.words.splice(k, 1); out.push(`✅ ปลดบล็อกคำว่า \`${w}\` แล้ว`); } else out.push(`⚠️ ไม่พบคำว่า \`${w}\` ในรายการ`);
        }
      }
      saveBL(gid, bl);
      return i.reply({ content: out.join('\n'), flags: EPHEMERAL });
    }

    // /setchannel -> ตั้งห้องเพลง
    if (i.isChatInputCommand() && i.commandName === 'setchannel') {
      if (!i.memberPermissions?.has(PermissionFlagsBits.ManageGuild))
        return i.reply({ content: '❌ ต้องมีสิทธิ์จัดการเซิร์ฟเวอร์ถึงจะตั้งห้องได้', flags: EPHEMERAL });

      await i.deferReply({ flags: EPHEMERAL });
      const ch = i.options.getChannel('channel');
      if (!ch)
        return i.editReply('⚠️ คำสั่ง /setchannel ใน Discord ยังเป็นเวอร์ชันเก่า (ไม่มีช่องเลือกห้อง) ให้รัน npm run deploy ใหม่ แล้วลองอีกครั้ง');

      settings[i.guild.id] = ch.id;
      saveSettings();

      try {
        const m = await withBannerFallback(() => ch.send(panelPayload(useQueue(i.guild.id), false, i.guild.id)));
        setPanel(i.guild.id, m);
      } catch (e) {
        console.error('[setchannel] ส่งแผงไม่สำเร็จ:', e?.code || '', e?.message || e);
        const perm = e?.code === 50013 || e?.code === 50001;
        return i.editReply(perm
          ? `⚠️ ตั้งห้อง <#${ch.id}> แล้ว แต่บอทส่งข้อความในห้องนั้นไม่ได้ ตรวจสิทธิ์ View Channel / Send Messages ของบอท`
          : `⚠️ ตั้งห้อง <#${ch.id}> แล้ว แต่ส่งแผงไม่สำเร็จ (${e?.code || e?.message || 'unknown'}) ดู log ในคอนโซล`);
      }
      return i.editReply(`✅ ตั้งห้องเพลงเป็น <#${ch.id}> แล้ว`);
    }

    // /unsetchannel -> ยกเลิกการตั้งห้อง
    if (i.isChatInputCommand() && i.commandName === 'unsetchannel') {
      if (!i.memberPermissions?.has(PermissionFlagsBits.ManageGuild))
        return i.reply({ content: '❌ ต้องมีสิทธิ์จัดการเซิร์ฟเวอร์ถึงจะยกเลิกห้องได้', flags: EPHEMERAL });
      if (!settings[i.guild.id])
        return i.reply({ content: 'ℹ️ ยังไม่ได้ตั้งห้องไว้', flags: EPHEMERAL });
      delete settings[i.guild.id];
      saveSettings();
      return i.reply({ content: '✅ ยกเลิกการตั้งห้องแล้ว ตอนนี้ใช้ /music ได้ทุกห้อง', flags: EPHEMERAL });
    }

    // /music -> แสดงแผง (ถ้าตั้งห้องไว้ ใช้ได้เฉพาะห้องนั้น)
    if (i.isChatInputCommand() && i.commandName === 'music') {
      const setCh = settings[i.guild.id];
      if (setCh && i.channelId !== setCh)
        return i.reply({ content: `❌ ใช้คำสั่งนี้ในห้อง <#${setCh}> เท่านั้นนะ`, flags: EPHEMERAL });
      await withBannerFallback(() => i.reply(panelPayload(useQueue(i.guild.id), false, i.guild.id)));
      setPanel(i.guild.id, await i.fetchReply());
      return;
    }

    // ปุ่ม: ค้นหา -> เปิด Modal (ห้าม defer ก่อน showModal)
    if (i.isButton() && i.customId === 'search') {
      if (!i.member.voice.channel)
        return i.reply({ content: '❌ เข้าห้องเสียงก่อนนะ', flags: EPHEMERAL });
      refreshBeforeJoin(); // บอทยังไม่อยู่ห้องไหน -> สร้างเซสชัน YouTube ใหม่เบื้องหลังระหว่างพิมพ์ชื่อเพลง

      const modal = new ModalBuilder()
        .setCustomId('searchModal')
        .setTitle('ค้นหาเพลง')
        .addComponents(
          new ActionRowBuilder().addComponents(
            new TextInputBuilder()
              .setCustomId('query')
              .setLabel('ชื่อเพลง / ศิลปิน / ลิงก์')
              .setStyle(TextInputStyle.Short)
              .setMaxLength(200)
              .setRequired(true),
          ),
        );
      return i.showModal(modal);
    }

    // Modal ส่งแล้ว -> ค้นหา -> Select Menu
    if (i.isModalSubmit() && i.customId === 'searchModal') {
      await i.deferReply({ flags: EPHEMERAL });
      const q = i.fields.getTextInputValue('query');
      if (blockedWord(i.guildId, q)) return i.editReply('❌ คำค้นนี้ถูกบล็อกในเซิร์ฟเวอร์นี้');
      const ranked = await busyRun(i.guildId, () => searchTracks(q, i.user), 20_000);
      const found = ranked.tracks.filter((x) => !blockedWord(i.guildId, `${x.track.title} ${x.track.author}`)).slice(0, 15);
      const tracks = found.map((x) => x.track);

      if (!tracks.length) return i.editReply(`❌ ไม่พบผลลัพธ์สำหรับ "${q}" ลองพิมพ์ชื่อเพลง + ชื่อศิลปิน หรือวางลิงก์ YouTube`);
      searchCache.set(i.user.id, tracks);
      setTimeout(() => searchCache.delete(i.user.id), 5 * 60_000).unref();

      const menu = new StringSelectMenuBuilder()
        .setCustomId('pickTrack')
        .setPlaceholder('เลือกเพลงที่ต้องการ')
        .addOptions(
          found.map(({ track: t, off }, n) => ({
            label: `${off ? '✅ ' : ''}${t.title}`.slice(0, 100),
            description: `${t.author || '-'} • ${t.duration || '-'}`.slice(0, 100),
            value: String(n),
          })),
        );

      return i.editReply({
        content: ranked.officialOnly
          ? `✅ ผลการค้นหา **${q}** (✅ = ช่องทางการ/ศิลปิน)`
          : `⚠️ ไม่พบช่องทางการสำหรับ **${q}** แสดงผลที่ใกล้เคียงที่สุด`,
        components: [new ActionRowBuilder().addComponents(menu)],
      });
    }

    // เลือกเพลงจาก Select Menu -> เล่น
    if (i.isStringSelectMenu() && i.customId === 'pickTrack') {
      const channel = i.member.voice.channel;
      if (!channel) return i.update({ content: '❌ เข้าห้องเสียงก่อนนะ', components: [] });

      const track = searchCache.get(i.user.id)?.[Number(i.values[0])];
      if (!track) return i.update({ content: '❌ ผลค้นหาหมดอายุ ลองค้นใหม่', components: [] });
      if (blockedWord(i.guildId, `${track.title} ${track.author}`)) return i.update({ content: '❌ เพลงนี้ถูกบล็อกในเซิร์ฟเวอร์นี้', components: [] });

      // ไม่ส่งข้อความตอบกลับ: ปิดเมนูทันที แล้วให้แผงหลักแสดงสถานะเอง
      const gid = i.guild.id;
      // ยังไม่มีเพลงเล่นอยู่ -> ขึ้นสถานะ "กำลังโหลด" บนแผงก่อนเป็นอย่างแรก (ขนานไปกับการตอบรับเมนู)
      { const q0 = useQueue(gid); if (q0) removeAuto(q0); } // มีคิวจริงแล้ว ไม่สุ่ม
      if (!useQueue(gid)?.currentTrack) showLoading(gid, track);
      await i.deferUpdate();
      i.deleteReply().catch(() => {});
      await waitYtRefresh();
      rebindExtractor(track); // ค้นไว้ก่อนรีเฟรช -> ย้ายไปใช้เซสชันใหม่
      const doPlay = () => player.play(channel, track, {
        nodeOptions: {
          metadata: i.channel,
          selfDeaf: true,
          bufferingTimeout: BUFFERING_TIMEOUT, // ปรับได้ใน .env (ค่าเดิม 10000)
          connectionTimeout: 30_000,
          // ปิดตัวประมวลผลเสียงใน JS เพื่อลดภาระ CPU บนมือถือ (v7: ไม่ปิดตัวประมวลผลเสียงแล้ว เพราะปิดแล้ว volume ใช้ไม่ได้)
          volume: getVol(i.guild.id),
          ffmpegFilters: NORMALIZE ? ['normalizer'] : [],
          ...(LIGHT_AUDIO ? { disableEqualizer: true, disableBiquad: true, disableResampler: true } : {}),
          leaveOnEmpty: false, // ใช้ตัวจับ voiceStateUpdate ด้านบนแทน (ออกทันที)
          leaveOnEnd: true,
          leaveOnEndCooldown: 30_000,
          maxHistorySize: 20, // เดิมไม่จำกัด: เปิดสุ่มเพลงทั้งวัน ประวัติเพลง (พร้อมข้อมูลดิบจาก YouTube) สะสมไม่หยุด
        },
      });
      if (useQueue(gid)?.currentTrack) await busyRun(gid, doPlay, 20_000); // เพิ่มเข้าคิวระหว่างเล่น
      else await doPlay(); // เพลงแรก: หน้า "กำลังโหลด" ล็อกให้อยู่แล้ว
      searchCache.delete(i.user.id);
      prefetchUpcoming(useQueue(gid)); // เพิ่มเพลงเข้าคิวแล้ว โหลดเสียงล่วงหน้า
      // ถ้ามีเพลงเล่นอยู่แล้ว (เพิ่งเข้าคิว) อัปเดตช่องคิวบนแผงทันที
      if (useQueue(gid)?.currentTrack) {
        loadingGuilds.delete(gid);
        refreshPanel(gid);
      }
      return;
    }

    // ปุ่มปรับเสียง -> เปิด Modal
    if (i.isButton() && i.customId === 'volume') {
      const queue = useQueue(i.guild.id);
      if (!queue) return await i.reply({ content: '❌ ตอนนี้ไม่มีเพลงเล่นอยู่', flags: EPHEMERAL });
      const modal = new ModalBuilder()
        .setCustomId('volumeModal')
        .setTitle('ปรับระดับเสียง')
        .addComponents(
          new ActionRowBuilder().addComponents(
            new TextInputBuilder()
              .setCustomId('vol')
              .setLabel('ระดับเสียง (1-150, ปกติ 100)')
              .setStyle(TextInputStyle.Short)
              .setValue(String(queue.node.volume ?? 100))
              .setMinLength(1)
              .setMaxLength(3)
              .setRequired(true),
          ),
        );
      return await i.showModal(modal);
    }

    // Modal ปรับเสียงส่งแล้ว
    if (i.isModalSubmit() && i.customId === 'volumeModal') {
      const queue = useQueue(i.guild.id);
      if (!queue) return await i.reply({ content: '❌ ตอนนี้ไม่มีเพลงเล่นอยู่', flags: EPHEMERAL });
      const n = Number(i.fields.getTextInputValue('vol').trim());
      if (!Number.isInteger(n) || n < 1 || n > 150)
        return await i.reply({ content: '❌ ใส่ตัวเลข 1-150 เท่านั้น', flags: EPHEMERAL });
      const volOk = applyVolume(queue, n); // ตั้งเสียงเป็นงานสั้นๆ ทำก่อน แล้วแผงโชว์ค่าใหม่ทันที
      if (!volOk)
        return await i.reply({ content: '⚠️ ตั้งเสียงไม่สำเร็จ (เพลงนี้ยังโหลดไม่เสร็จ ลองอีกครั้ง)', flags: EPHEMERAL });
      if (i.isFromMessage?.()) return await ackPanel(i, queue, i.guild.id); // ฟอร์มเปิดจากปุ่มบนแผง แก้แผงในการตอบรับครั้งเดียว
      await i.reply({ content: `🔊 ตั้งเสียงเป็น ${n}% แล้ว`, flags: EPHEMERAL });
      return await refreshPanel(i.guild.id);
    }

    // เมนู "⚙️ เพิ่มเติม" (select menu อยู่บนแผงหลัก): กรอเวลา / สุ่มเพลงต่อเนื่อง
    // กฎของทุกปุ่ม: ทำงานสั้นๆ ให้เสร็จก่อน แล้วแก้แผงทันทีด้วยการตอบรับครั้งเดียว (ackPanel) ส่วนงานช้า/ข้อความอื่นทำทีหลังเสมอ
    if (i.isStringSelectMenu() && i.customId === 'moreSel') {
      const gid = i.guild.id;
      const queue = useQueue(gid);
      const choice = i.values[0];
      if (!i.member?.voice?.channel) {
        await i.reply({ content: '🎧 เข้าห้องเสียงก่อนนะ แล้วค่อยกลับมากดเมนูนี้', flags: EPHEMERAL });
        return await refreshPanel(gid, !queue?.currentTrack);
      }
      if (!queue?.currentTrack) {
        await i.reply({ content: '🎵 ยังไม่มีเพลงเล่นอยู่เลย กด 🔍 ค้นหา แล้วเลือกเพลงก่อน เมนูนี้ถึงจะใช้ได้', flags: EPHEMERAL });
        return await refreshPanel(gid, true);
      }
      if (choice === 'seek') {
        const total = queue.currentTrack.durationMS ? fmtMs(queue.currentTrack.durationMS) : '?';
        const modal = new ModalBuilder()
          .setCustomId('seekModal')
          .setTitle('กรอเวลา')
          .addComponents(
            new ActionRowBuilder().addComponents(
              new TextInputBuilder()
                .setCustomId('time')
                .setLabel(`เวลา เช่น 1:30 (เพลงยาว ${total})`.slice(0, 45))
                .setStyle(TextInputStyle.Short)
                .setPlaceholder('00:00')
                .setMinLength(3)
                .setMaxLength(8)
                .setRequired(true),
            ),
          );
        await i.showModal(modal);
        refreshPanel(gid).catch(() => {}); // รีเซ็ตเมนูกลับเป็น "⚙️ เพิ่มเติม" (เผื่อผู้ใช้ปิดฟอร์มโดยไม่ส่ง)
        return;
      }
      if (choice === 'autoplay') {
        loopRestore.delete(gid);
        if (autoGuilds.delete(gid)) removeAuto(queue);
        else {
          autoGuilds.add(gid);
          if (queue.repeatMode !== QueueRepeatMode.OFF) queue.setRepeatMode(QueueRepeatMode.OFF); // เปิดสุ่มจะปิดลูปเพลง
        }
        await ackPanel(i, queue, gid); // แผงเปลี่ยนก่อน
        if (autoGuilds.has(gid)) prepareAuto(queue).catch(() => {}); // แล้วค่อยหาเพลงสุ่มเบื้องหลัง
        return;
      }
      return await ackPanel(i, queue, gid);
    }

    // Modal กรอเวลาส่งแล้ว
    if (i.isModalSubmit() && i.customId === 'seekModal') {
      const gid = i.guild.id;
      const queue = useQueue(gid);
      if (!queue?.currentTrack) return await i.reply({ content: '❌ ตอนนี้ไม่มีเพลงเล่นอยู่', flags: EPHEMERAL });
      const ms = parseTime(i.fields.getTextInputValue('time'));
      if (ms === null)
        return await i.reply({ content: '❌ รูปแบบเวลาไม่ถูก ใช้แบบ 1:30 หรือ 1:02:30', flags: EPHEMERAL });
      const dur = queue.currentTrack.durationMS || 0;
      if (dur && ms >= dur)
        return await i.reply({ content: `❌ เวลาเกินความยาวเพลง (${fmtMs(dur)})`, flags: EPHEMERAL });
      if (i.isFromMessage?.()) await i.deferUpdate(); // ฟอร์มเปิดจากเมนูบนแผงหลัก แค่รับทราบ ห้าม deleteReply (จะลบแผงทิ้ง)
      else { await i.deferReply({ flags: EPHEMERAL }); i.deleteReply().catch(() => {}); }
      return seekOrSkip(i, gid, queue, ms);
    }

    // โหวตข้ามเพลง: เลือกจากเมนูในข้อความโหวต (DJ โหวตข้าม = ข้ามทันที / DJ โหวตไม่ข้าม = ยกเลิกโหวตทันที)
    if (i.isStringSelectMenu() && i.customId === 'voteSel') {
      const gid = i.guild.id;
      const v = votes.get(gid);
      if (!v || v.msg?.id !== i.message.id) return await i.update({ components: [] }).catch(() => {}); // โหวตเก่า/จบไปแล้ว
      const queue = useQueue(gid);
      if (!queue?.currentTrack || queue.currentTrack.id !== v.trackId) { await i.deferUpdate().catch(() => {}); return closeVote(gid, 'changed'); }
      const choice = i.values[0];
      if (isDJ(i.member)) {
        await i.deferUpdate().catch(() => {});
        if (choice === 'skip') {
          v.passing = true;
          await skipNow(queue, null); // แผงก่อน
          closeVote(gid, 'dj', { by: i.user.id });
        } else {
          closeVote(gid, 'cancel', { by: i.user.id });
        }
        return;
      }
      if (choice === 'skip') { v.against.delete(i.user.id); v.voters.add(i.user.id); }
      else { v.voters.delete(i.user.id); v.against.add(i.user.id); }
      const t = voteTally(gid, v);
      if (choice === 'skip' && t.votes >= t.need) {
        v.passing = true;
        await i.deferUpdate().catch(() => {});
        await skipNow(queue, null); // แผงก่อน
        closeVote(gid, 'pass', { t });
        return;
      }
      if (t.votes === 0) { await i.deferUpdate().catch(() => {}); return closeVote(gid, 'cancel'); }
      if (t.against >= t.cancelAt) { await i.deferUpdate().catch(() => {}); return closeVote(gid, 'fail', { reason: 'against' }); }
      return await i.update({ embeds: [voteEmbed(v, t, 'open')], components: [voteSelect()] }); // ตอบรับพร้อมอัปเดตตัวนับในครั้งเดียว
    }

    // ปุ่มควบคุม: ทำงานสั้นๆ ก่อน แล้วแผงอัปเดตทันทีด้วยการตอบรับครั้งเดียว
    if (i.isButton() && ['pause', 'skip', 'stop', 'loop'].includes(i.customId)) {
      const queue = useQueue(i.guild.id);
      if (!queue) return i.reply({ content: '❌ ตอนนี้ไม่มีเพลงเล่นอยู่', flags: EPHEMERAL });
      const gid = i.guild.id;

      if (i.customId === 'stop' && !isDJ(i.member)) { // หยุดทั้งหมด: เฉพาะยศ DJ
        logAct(i, '⛔ ไม่มียศ DJ');
        return i.reply({ content: `${icRaw('lock', '🔒')} ปุ่ม **หยุดทั้งหมด** ใช้ได้เฉพาะผู้ที่มียศ **DJ** เท่านั้น`, flags: EPHEMERAL });
      }

      if (i.customId === 'pause') {
        if (seekState.has(gid) || ctlOn(gid)) return await i.deferUpdate(); // กำลังกรอ/กำลังทำคำสั่งอื่นอยู่
        const want = !queue.node.isPaused();
        try { queue.node.setPaused(want); } catch (e) { console.error('[pause] setPaused:', e?.message || e); }
        const ok = queue.node.isPaused() === want;
        await ackPanel(i, queue, gid); // แผงขึ้นสถานะใหม่ทันที (ครั้งเดียว ไม่ต้องรอ ไม่ต้องจางปุ่ม)
        if (!ok) { // เกิดน้อยมาก: สั่งซ้ำอีกรอบแล้วค่อยแจ้ง
          await sleep(250);
          try { queue.node.setPaused(want); } catch { /* ไม่เป็นไร */ }
          refreshPanel(gid).catch(() => {});
          if (queue.node.isPaused() !== want) i.followUp({ content: '⚠️ สั่งหยุด/เล่นต่อไม่สำเร็จ ลองกดใหม่อีกครั้ง', flags: EPHEMERAL }).catch(() => {});
        }
        return;
      }
      if (i.customId === 'loop') {
        if (ctlOn(gid)) return await i.deferUpdate();
        const turnOn = queue.repeatMode !== QueueRepeatMode.TRACK;
        const want = turnOn ? QueueRepeatMode.TRACK : QueueRepeatMode.OFF;
        if (turnOn && autoGuilds.delete(gid)) removeAuto(queue); // ลูปเพลงกับสุ่มเพลงใช้พร้อมกันไม่ได้
        try { queue.setRepeatMode(want); } catch (e) { console.error('[loop] setRepeatMode:', e?.message || e); }
        const ok = queue.repeatMode === want;
        await ackPanel(i, queue, gid);
        if (!ok) i.followUp({ content: '⚠️ เปลี่ยนโหมดลูปไม่สำเร็จ ลองกดใหม่อีกครั้ง', flags: EPHEMERAL }).catch(() => {});
        return;
      }
      if (i.customId === 'skip') {
        if (skipLock.has(gid) || ctlOn(gid)) return await i.deferUpdate(); // กดรัวเกินไป รอให้เพลงเปลี่ยนก่อน
        const dj = isDJ(i.member);
        const open = votes.get(gid);
        // DJ ข้ามทันที / อยู่คนเดียวข้ามทันที
        if (dj || humansInVc(i.guild).length <= 1) {
          if (open) open.passing = true;
          await skipNow(queue, i); // แผงก่อนเสมอ
          if (open) closeVote(gid, 'dj', { by: i.user.id }); // DJ/อยู่คนเดียวกดข้าม: ไม่ขึ้นข้อความอะไร
          return;
        }
        // คนอื่น: เริ่มโหวต (ส่งข้อความใหม่) แผงไม่ต้องเปลี่ยนอะไร ตอบรับทันทีแล้วค่อยส่งข้อความโหวต
        if (open && open.trackId === queue.currentTrack?.id) {
          return i.reply({ content: `${ic('vote')}มีโหวตข้ามเพลงนี้เปิดอยู่แล้ว ไปโหวตได้ที่ ${open.msg?.url ?? 'ข้อความโหวตด้านล่าง'}`, flags: EPHEMERAL });
        }
        await i.deferUpdate();
        startVote(gid, queue, i.user).catch((e) => console.error('[vote]', e?.message || e));
        return;
      }
      // หยุดทั้งหมด (DJ)
      if (ctlOn(gid)) return await i.deferUpdate();
      cancelSeek(gid, queue);
      loadingGuilds.delete(gid);
      autoGuilds.delete(gid);
      resetDefaults(queue); // คืนค่าเริ่มต้นก่อนวาดหน้าว่าง เพื่อให้หน้าว่างถูกต้องตั้งแต่ครั้งแรก
      try { await i.update(panelPayload(null, true, gid)); idleSent.add(gid); } catch { /* ตอบไปแล้ว/หมดอายุ ไม่เป็นไร */ } // แผงก่อน
      try { queue.node.stop(true); } catch (e) { console.error('[stop] node.stop:', e?.message || e); }
      try { queue.delete(); } catch (e) { console.error('[stop] queue.delete:', e?.message || e); }
      console.log(`[stop] หยุดทั้งหมด guild=${gid}`);
      return;
    }
  } catch (err) {
    console.error(err);
    const msg = { content: '⚠️ เกิดข้อผิดพลาด ลองใหม่อีกครั้ง', flags: EPHEMERAL };
    if (i.deferred || i.replied) i.followUp(msg).catch(() => {});
    else i.reply(msg).catch(() => {});
  }
});

// =====================================================================
// โหวตข้ามเพลง (ส่งข้อความใหม่ + เมนูเลือกโหวต) • สิทธิ์ DJ
// ไอคอนที่ใช้ (อัปโหลดเป็นอีโมจิของแอปชื่อตามนี้): vote, voteno, lock (อยู่ในโฟลเดอร์ icons/)
// =====================================================================
// คนจริงในห้องเสียงที่บอทอยู่ (ไม่นับบอท)
function humansInVc(guild) {
  const vcId = guild?.members?.me?.voice?.channelId;
  if (!vcId) return [];
  return guild.voiceStates.cache
    .filter((s) => s.channelId === vcId && s.id !== client.user?.id && !s.member?.user?.bot)
    .map((s) => s.id);
}

// ---------- สิทธิ์ DJ ----------
// ยศที่ชื่อ "DJ" หรือใส่ไอดียศใน .env: DJ_ROLE_ID=123,456 ผู้ดูแล (Administrator) ผ่านได้ด้วย ปิดได้ด้วย DJ_ALLOW_ADMIN=off
// DJ มีอำนาจสูงสุด: กดข้ามเพลง/โหวตข้าม = ข้ามทันที กดไม่ข้ามบนโหวต = ยกเลิกโหวตทันที และกดหยุดทั้งหมดได้
const DJ_ROLE_IDS = (process.env.DJ_ROLE_ID || '').split(',').map((x) => x.trim()).filter(Boolean);
const DJ_ALLOW_ADMIN = (process.env.DJ_ALLOW_ADMIN || 'on').toLowerCase() !== 'off';
function isDJ(member) {
  if (!member) return false;
  if (DJ_ALLOW_ADMIN && member.permissions?.has(PermissionFlagsBits.Administrator)) return true;
  return !!member.roles?.cache?.some((r) => DJ_ROLE_IDS.includes(r.id) || String(r.name).trim().toLowerCase() === 'dj');
}

// ---------- โหวตข้ามเพลง ----------
// กดปุ่มข้ามบนแผง -> (อยู่คนเดียว/DJ = ข้ามทันที) ไม่งั้นบอทส่ง "ข้อความใหม่" (ไม่แท็กใคร) พร้อมเมนูเลือก ข้าม / ไม่ข้าม
// ต้องมีคนโหวตเกินครึ่งของคนในห้องเสียง ภายใน VOTE_SECONDS (ค่าเริ่มต้น 30) เวลานับถอยหลังใช้ <t:..:R> ของ Discord (ไม่ต้องแก้ข้อความทุกวินาที)
// ผลลัพธ์จะแก้ข้อความโหวตเป็น embed สรุป แล้วลบทิ้งเองหลัง VOTE_MSG_TTL วินาที (ค่าเริ่มต้น 3, ใส่ 0 = ไม่ลบ)
const VOTE_SECS = Math.max(10, Number(process.env.VOTE_SECONDS) || 30);
const RESULT_TTL = (process.env.VOTE_MSG_TTL === undefined ? 3 : Math.max(0, Number(process.env.VOTE_MSG_TTL) || 0)) * 1000;
const votes = new Map(); // gid -> { trackId, title, msg, voters:Set, against:Set, expiresAt, timer, passing }

function voteTally(gid, v) {
  const guild = useQueue(gid)?.guild ?? client.guilds.cache.get(gid);
  const humans = humansInVc(guild);
  const need = Math.floor(humans.length / 2) + 1;
  return {
    humans: humans.length, need,
    votes: [...v.voters].filter((id) => humans.includes(id)).length,
    against: [...v.against].filter((id) => humans.includes(id)).length,
    cancelAt: Math.max(1, humans.length - need + 1), // ฝ่ายไม่ข้ามเท่านี้ = คะแนนข้ามไม่มีทางถึงเกณฑ์แล้ว
  };
}

function voteEmbed(v, t, state, ex = {}) {
  const e = new EmbedBuilder().setAuthor({ name: 'G-MUSIC', iconURL: client.user?.displayAvatarURL?.() });
  if (state === 'open') {
    return e.setColor(COLOR.load)
      .setDescription([
        `${ic('vote')}**โหวตข้ามเพลง**`,
        `**${v.title}**`,
        '',
        `${ic('vote')}ข้าม **${t.votes}/${t.need}**   ${ic('voteno')}ไม่ข้าม **${t.against}**`,
        `หมดเวลา <t:${Math.floor(v.expiresAt / 1000)}:R>`,
      ].join('\n'))
      .setFooter({ text: 'เลือกจากเมนูด้านล่าง • ต้องมีคนโหวตเกินครึ่งของคนในห้องเสียง • DJ โหวตครั้งเดียวชี้ขาด' });
  }
  const R = {
    pass: [0x34d399, 'skip', 'ข้ามเพลงแล้ว', `ผ่านโหวต ${t?.votes}/${t?.need}`],
    dj: [0x34d399, 'skip', 'ข้ามเพลงแล้ว', `DJ <@${ex.by}> สั่งข้าม`],
    alone: [0x34d399, 'skip', 'ข้ามเพลงแล้ว', `อยู่คนเดียวในห้อง ข้ามทันที`],
    fail: [0x71717a, 'voteno', 'โหวตไม่ผ่าน', ex.reason === 'against' ? 'เสียงไม่ข้ามมากพอ เล่นเพลงนี้ต่อ' : 'หมดเวลา เล่นเพลงนี้ต่อ'],
    cancel: [0xffb020, 'voteno', 'ยกเลิกโหวต', ex.by ? `DJ <@${ex.by}> ยกเลิกโหวต เล่นเพลงนี้ต่อ` : 'ไม่มีคนโหวตข้ามเหลือแล้ว'],
    changed: [0x71717a, 'voteno', 'ปิดโหวต', 'เพลงเปลี่ยนแล้ว'],
    ended: [0x71717a, 'voteno', 'ปิดโหวต', 'หยุดเล่นแล้ว'],
  }[state];
  return e.setColor(R[0]).setDescription([`${ic(R[1])}**${R[2]}**`, `**${v.title}**`, R[3]].join('\n'));
}

const voteSelect = () => new ActionRowBuilder().addComponents(
  new StringSelectMenuBuilder()
    .setCustomId('voteSel')
    .setPlaceholder('โหวตข้ามเพลง')
    .addOptions(
      { label: 'ข้ามเพลง', description: 'ให้เล่นเพลงถัดไป', value: 'skip', emoji: btnEmoji('vote', '✅') },
      { label: 'ไม่ข้าม', description: 'ฟังเพลงนี้ต่อ', value: 'no', emoji: btnEmoji('voteno', '✖️') },
    ),
);

const dropLater = (m) => { if (m && RESULT_TTL) setTimeout(() => m.delete().catch(() => {}), RESULT_TTL).unref(); };

async function startVote(gid, queue, user) {
  if (votes.has(gid)) return;
  const track = queue.currentTrack;
  if (!track) return;
  const v = {
    trackId: track.id, title: splitTitle(track).song.slice(0, 100), msg: null,
    voters: new Set([user.id]), against: new Set(), expiresAt: Date.now() + VOTE_SECS * 1000, timer: null, passing: false,
  };
  votes.set(gid, v);
  const ch = panels.get(gid)?.channel ?? queue.metadata;
  try {
    v.msg = await ch.send({
      embeds: [voteEmbed(v, voteTally(gid, v), 'open')],
      components: [voteSelect()],
      allowedMentions: { parse: [] }, // ไม่แท็กใคร
    });
  } catch (e) {
    votes.delete(gid);
    console.error('[vote] ส่งข้อความโหวตไม่สำเร็จ:', e?.message || e);
    return;
  }
  if (votes.get(gid) !== v) { v.msg.delete().catch(() => {}); return; } // ปิดโหวตไปแล้วระหว่างส่ง
  v.timer = setTimeout(() => closeVote(gid, 'fail'), VOTE_SECS * 1000);
  v.timer.unref?.();
}

// ปิดโหวต: แก้ข้อความโหวตเป็น embed สรุป (ไม่มีเมนู) แล้วลบทิ้งเองตามเวลา
function closeVote(gid, state, ex = {}) {
  const v = votes.get(gid);
  if (!v) return;
  votes.delete(gid);
  clearTimeout(v.timer);
  const msg = v.msg;
  if (!msg) return;
  // DJ กดเอง (ข้าม/ยกเลิกโหวต) = ลบข้อความโหวตทิ้งทันที ไม่โชว์อะไรเลย
  if (state === 'dj' || (state === 'cancel' && ex.by)) { msg.delete().catch(() => {}); return; }
  const t = ex.t ?? voteTally(gid, v);
  msg.edit({ content: '', embeds: [voteEmbed(v, t, state, ex)], components: [], allowedMentions: { parse: [] } })
    .catch(() => {}).finally(() => dropLater(msg)); // แก้ข้อความไม่สำเร็จก็ยังลบทิ้งตามเวลา กันข้อความโหวตค้างในห้อง
}

// ตอบรับปุ่มบนแผงพร้อมวาดแผงใหม่ในครั้งเดียว (เร็วที่สุด) ถ้ามีรอบอัปเดตเวลาค้างอยู่ จะสั่งให้ส่งซ้ำอีกรอบด้วยข้อมูลล่าสุด กันของเก่ามาทับ
function ackPanel(i, queue, gid) {
  const st = refreshState.get(gid);
  if (st) st.dirty = true;
  return i.update(panelPayload(queue, false, gid)).then((r) => { panelOkAt.set(gid, Date.now()); return r; });
}

// ข้ามเพลง: แผงขึ้นก่อนเสมอ (ถ้ามีเพลงถัดไป = ตอบรับด้วยหน้า "กำลังโหลด" ครั้งเดียว) แล้วค่อยสั่งข้ามจริง
// i = ปุ่มบนแผงที่ต้องตอบรับ (null = ไม่มี เช่นข้ามจากโหวต แผงแก้ผ่านข้อความแผงตรงๆ)
async function skipNow(queue, i) {
  const gid = queue.guild.id;
  ctlLock(gid);
  skipLock.add(gid);
  setTimeout(() => skipLock.delete(gid), 800).unref();
  try {
    cancelSeek(gid, queue);
    let next = queue.tracks.toArray()[0];
    if (!next && autoGuilds.has(gid)) { // ต้องรอหาเพลงสุ่ม: จางปุ่มบนแผงก่อน แล้วค่อยรอ
      if (i) { await ackPanel(i, queue, gid).catch(() => {}); i = null; }
      await withTimeout(prepareAuto(queue), 8_000);
      next = queue.tracks.toArray()[0];
    }
    if (next) {
      await showLoading(gid, next, i);
    } else { // ไม่มีเพลงถัดไป -> หน้าว่างเลย
      resetDefaults(queue);
      ctlUnlock(gid);
      if (i) { await i.update(panelPayload(null, true, gid)).catch(() => {}); idleSent.add(gid); }
      else refreshPanel(gid, true);
    }
    skipTrack(queue);
  } finally { ctlUnlock(gid); }
}

// คนเข้า/ออกห้องเสียงระหว่างมีโหวต: นับใหม่ (ผ่าน/ยกเลิก/อัปเดตตัวนับ)
const voteVcTimers = new Map();
client.on('voiceStateUpdate', (oldState, newState) => {
  const gid = (newState.guild ?? oldState.guild)?.id;
  if (!gid || !votes.has(gid)) return;
  clearTimeout(voteVcTimers.get(gid));
  voteVcTimers.set(gid, setTimeout(async () => {
    voteVcTimers.delete(gid);
    const v = votes.get(gid);
    const q = useQueue(gid);
    if (!v || v.passing || !q?.currentTrack || q.currentTrack.id !== v.trackId) return;
    const t = voteTally(gid, v);
    if (t.votes > 0 && t.votes >= t.need) { v.passing = true; await skipNow(q, null); closeVote(gid, 'pass', { t }); return; }
    if (t.votes === 0) { closeVote(gid, 'cancel'); return; }
    if (t.against >= t.cancelAt) { closeVote(gid, 'fail', { reason: 'against' }); return; }
    v.msg?.edit({ embeds: [voteEmbed(v, t, 'open')], components: [voteSelect()] }).catch(() => {});
  }, 800).unref());
});

// รอบตัวเฝ้าแผง (นาฬิกาบนแผงส่งตามจังหวะเพลงเอง ดู clockSec / ตัวส่งท้ายไฟล์)
const PANEL_TICK_MS = 1_000;
const CLOCK_POLL_MS = 50;
// CPU ที่บอทใช้ (% ของ 1 คอร์) เฉลี่ย 1 นาทีล่าสุด ดูใน /status
let cpuPct = 0;
let cpuPrev = process.cpuUsage();
let cpuPrevAt = Date.now();
setInterval(() => {
  const d = process.cpuUsage(cpuPrev);
  const el = Date.now() - cpuPrevAt;
  cpuPct = el > 0 ? Math.round(((d.user + d.system) / 1000 / el) * 100) : 0;
  cpuPrev = process.cpuUsage();
  cpuPrevAt = Date.now();
}, 60_000).unref();
// วัดความหน่วงของ event loop: เดิมไม่เคย reset ค่าที่โชว์ใน /status เลยเป็นค่าสะสมตั้งแต่เปิดบอท (ดูไม่ออกว่าตอนนี้ช้าจริงไหม)
// ตอนนี้สรุปทุก 1 นาทีแล้วเริ่มนับใหม่ ถ้าหน่วงเกิน 200 ms จะเขียนลง log พร้อมข้อมูลแรม ไว้ดูว่าช้าเพราะอะไร
const lagH = monitorEventLoopDelay({ resolution: 20 });
lagH.enable();
let lastLag = 0;
let lagWarnAt = 0;
setInterval(() => {
  const v = lagH.percentile(99) / 1e6;
  lastLag = Number.isFinite(v) ? Math.round(v) : 0;
  lagH.reset();
  if (lastLag > 200 && Date.now() - lagWarnAt > 10 * 60_000) {
    lagWarnAt = Date.now();
    const m = memInfo();
    console.warn(`[lag] event loop หน่วง ${lastLag} ms | แรม ${m.rss}MB heap ${m.heap}MB buffer ${m.buf}MB | แคช ${audioStore.size} เพลง | ทำงานมา ${fmtUptime(process.uptime())}`);
  }
}, 60_000).unref();
function loopLagMs() {
  if (lastLag) return lastLag;
  const v = lagH.percentile(99) / 1e6;
  return Number.isFinite(v) ? Math.round(v) : 0;
}
// ล็อกปุ่มควบคุม: กด หยุด/เล่นต่อ, ข้าม หรือ ลูป ปุ่มใดปุ่มหนึ่ง ปุ่มอื่นทั้งหมดจางและกดไม่ได้จนกว่าจะทำสำเร็จ
const ctlBusy = new Map(); // gid -> เวลาที่ล็อกหมดอายุ (หมดเองใน 10 วิ ถ้าไม่ระบุ กันค้าง)
const ctlOn = (gid) => { const t = ctlBusy.get(gid); return !!t && Date.now() < t; };
const ctlLock = (gid, ms = 10_000) => ctlBusy.set(gid, Date.now() + ms);
const ctlUnlock = (gid) => ctlBusy.delete(gid);

// ทำงานอะไรก็ตามที่ใช้เวลา (ค้นหา เพิ่มเพลง ปรับเสียง ล้างคิว สุ่มเพลง เอฟเฟกต์ ฯลฯ):
// ล็อกทั้งแผงทันที (ทุกปุ่ม/เมนูจางและกดไม่ได้) จนงานเสร็จ แล้วปลดล็อกและรีเฟรชแผง
async function busyRun(gid, fn, ms = 15_000) {
  const paint = () => (loadingGuilds.has(gid) ? Promise.resolve() : refreshPanel(gid, !useQueue(gid)?.currentTrack).catch(() => {}));
  ctlLock(gid, ms);
  paint(); // ไม่รอ: ให้แผงจางขนานไปกับงาน ปุ่มจะตอบสนองเร็วขึ้น
  try {
    return await fn();
  } finally {
    ctlUnlock(gid);
    paint();
  }
}
// ตัวส่งแผง: รอบ 1 วิคงที่ตัวเดียวสำหรับทุกห้อง (ไม่ชดเชย/ไม่รอจังหวะ/ไม่เว้นรอบตามความหน่วง จึงเดินสม่ำเสมอ)
// ถ้ารอบก่อนของห้องนั้นยังส่งไม่เสร็จ ก็ข้ามรอบนั้น (refreshPanel ไม่ซ้อนคิวสะสม) แล้วรอบถัดไปส่งเวลาล่าสุดเลย
// ตัวเฝ้าแผง: ระหว่างเล่นเพลง ถ้าแผงหาย หรือแก้ไม่สำเร็จติดกันเกิน PANEL_STALE_MS (ค่าเริ่มต้น 8 วิ)
// -> ส่งแผงใหม่แทน + ลบอันเก่า (เหมือนที่รีสตาร์ทแล้วหาย แต่ไม่ต้องรีสตาร์ท) เว้นอย่างน้อย 15 วิต่อครั้ง กันส่งรัว
const recreating = new Set();
const recreateAt = new Map();
const loadingTrack = new Map(); // gid -> เพลงที่กำลังโหลด (ใช้วาดหน้า "กำลังโหลด" ตอนรีแผง)
const resetCooldown = new Map(); // gid -> เวลาที่ใช้ /reset ล่าสุด (กันกดรัว)
// force = รีแผงตามคำสั่ง (บอทเข้า/ออกห้อง, /reset) ไม่ต้องรอ 15 วิ  คืนข้อความแผงใหม่ (หรือ null)
async function recreatePanel(gid, reason, force = false) {
  if (recreating.has(gid)) return null;
  if (!force && Date.now() - (recreateAt.get(gid) || 0) < 15_000) return null;
  recreating.add(gid);
  recreateAt.set(gid, Date.now());
  const old = panels.get(gid);
  const oldId = settings[`panel:${gid}`];
  try {
    const q = useQueue(gid);
    const chId = settings[gid];
    // ห้องเพลงที่ตั้งไว้มาก่อน แล้วค่อยห้องของแผงเดิม / ห้องที่สั่งเล่น
    const ch = (chId ? await Promise.resolve(client.channels?.fetch?.(chId)).catch(() => null) : null) || old?.channel || q?.metadata;
    if (!ch?.send) return null;
    console.warn(`[panel] ส่งแผงใหม่แทนอันเดิม (${reason})`);
    editPending.delete(gid); // คำสั่งค้างของแผงเก่าไม่เกี่ยวกับแผงใหม่แล้ว
    // วาดตามสถานะตอนนี้: เล่นอยู่ / กำลังโหลดเพลง / ว่าง
    const lt = loadingGuilds.has(gid) ? loadingTrack.get(gid) : null;
    const mode = q?.currentTrack ? 'play' : lt ? 'load' : 'idle';
    const payload = mode === 'load'
      ? { embeds: [loadingEmbed(lt)], components: panel(q, gid), attachments: [] }
      : panelPayload(q, mode === 'idle', gid);
    const m = await withBannerFallback(() => ch.send(payload));
    setPanel(gid, m); // ลบแผงเก่าให้เองถ้ายังอยู่ในรายการ
    if (oldId && oldId !== m.id && oldId !== old?.id) ch.messages?.delete(oldId).catch(() => {}); // แผงเก่าที่หลุดจากรายการไปแล้ว
    panelFails.delete(gid);
    // ระหว่างส่ง สถานะอาจเปลี่ยน (เช่น เพลงเริ่มเล่นแล้ว) -> อัปเดตให้ตรงอีกรอบ
    const q2 = useQueue(gid);
    const lt2 = loadingGuilds.has(gid) ? loadingTrack.get(gid) : null;
    const mode2 = q2?.currentTrack ? 'play' : lt2 ? 'load' : 'idle';
    if (mode2 === 'play') { if (mode !== 'play') refreshPanel(gid).catch(() => {}); }
    else if (mode2 === 'idle') { if (mode === 'idle') idleSent.add(gid); else refreshPanel(gid, true).catch(() => {}); }
    else if (mode !== 'load') m.edit({ embeds: [loadingEmbed(lt2)], components: panel(q2, gid), attachments: [] }).catch(() => {});
    return m;
  } catch (e) {
    console.error('[panel] ส่งแผงใหม่ไม่สำเร็จ:', e?.code || '', e?.message || e);
    return null;
  } finally {
    recreating.delete(gid);
  }
}

// รีแผง (ส่งแผงใหม่ ลบอันเก่า) ถ้ากำลังรีอยู่ จะรีซ้ำให้อีกรอบหลังเสร็จ (สถานะล่าสุด)
const resetQueued = new Map();
async function resetPanel(gid, reason) {
  if (recreating.has(gid)) { resetQueued.set(gid, reason); return null; }
  const m = await recreatePanel(gid, reason, true);
  const again = resetQueued.get(gid);
  if (again) { resetQueued.delete(gid); return resetPanel(gid, again); }
  return m;
}

// บอทเข้าห้องเสียง / ออกจากห้องเสียง -> รีแผง (ย้ายห้องเฉยๆ ไม่นับ)
client.on('voiceStateUpdate', (oldState, newState) => {
  if (newState.id !== client.user?.id) return;
  const gid = newState.guild?.id ?? oldState.guild?.id;
  if (!gid) return;
  if (!oldState.channelId && newState.channelId) resetPanel(gid, 'บอทเข้าห้องเสียง');
  else if (oldState.channelId && !newState.channelId) {
    loadingGuilds.delete(gid);
    setTimeout(() => resetPanel(gid, 'บอทออกจากห้องเสียง'), 300).unref(); // รอให้คิวถูกล้างก่อน แผงจะได้เป็นหน้าว่าง
  }
});

setInterval(() => {
  const now = Date.now();
  for (const gid of client.guilds.cache.keys()) {
    const q = useQueue(gid);
    if (!q?.currentTrack) continue;
    // ช่วงที่ไม่ต้องอัปเดตเวลา (หยุดชั่วคราว/กำลังโหลด/กรอ/กดปุ่ม): เริ่มนับเวลาค้างใหม่ ไม่ถือว่าแผงค้าง
    if (!q.node.isPlaying() || q.node.isPaused() || loadingGuilds.has(gid) || ctlOn(gid) || seekState.has(gid)) {
      panelOkAt.set(gid, now);
      continue;
    }
    if (!panels.has(gid)) { recreatePanel(gid, 'แผงหายจากรายการ'); continue; }
    const okAt = panelOkAt.get(gid) ?? now;
    if (!panelOkAt.has(gid)) panelOkAt.set(gid, now);
    if (now - okAt > PANEL_STALE_MS) { recreatePanel(gid, `เวลาไม่ได้อัปเดตมา ${Math.round((now - okAt) / 1000)} วิ`); continue; }
  }
}, PANEL_TICK_MS).unref();

// โควตาแก้ข้อความของ Discord ต่อห้อง (อ่านจาก header ที่ Discord ตอบกลับมา) ใช้ตัดสินว่าส่งนาฬิการอบนี้ได้ไหม
const editBucket = new Map(); // channelId -> { remaining, resetAt }
client.rest.on('response', (req, res) => {
  try {
    if (String(req?.method || '').toUpperCase() !== 'PATCH') return;
    const m = /\/channels\/(\d+)\/messages\/\d+/.exec(String(req?.path || ''));
    const h = res?.headers;
    if (!m || typeof h?.get !== 'function') return;
    const rem = Number(h.get('x-ratelimit-remaining'));
    const after = Number(h.get('x-ratelimit-reset-after'));
    if (Number.isFinite(rem) && Number.isFinite(after)) editBucket.set(m[1], { remaining: rem, resetAt: Date.now() + after * 1000 });
  } catch { /* ไม่มีข้อมูลก็ส่งตามปกติ */ }
});
const bucketOk = (chId) => { const b = editBucket.get(chId); return !b || b.remaining > 0 || Date.now() >= b.resetAt; };

// ตัวส่งนาฬิกา: เช็กทุก 50 ms ส่งเฉพาะตอนเลขวินาทีเปลี่ยน (ตรงจังหวะเพลง) ไม่ส่งซ้อนกับที่ยังส่งไม่เสร็จ
setInterval(() => {
  for (const [gid, msg] of panels) {
    const q = useQueue(gid);
    if (!q?.currentTrack) continue;
    let playing = false;
    try { playing = q.node.isPlaying() && !q.node.isPaused(); } catch { /* ไม่เป็นไร */ }
    if (!playing || loadingGuilds.has(gid) || ctlOn(gid) || seekState.has(gid)) continue;
    if (refreshState.has(gid) || editPending.has(gid) || recreating.has(gid)) continue; // ตัวก่อนยังไม่เสร็จ
    if (!bucketOk(msg.channelId)) continue; // โควตาหมด รอรีเซ็ตแล้วค่อยส่งเวลาล่าสุด
    if (!clockSec(q).changed) continue;
    refreshPanel(gid).catch(() => {});
  }
}, CLOCK_POLL_MS).unref();

// =====================================================================
// บำรุงรักษาตัวเองตอนว่าง (แทนการรีสตาร์ทเอง)
// - YT_REFRESH_ON_JOIN (ค่าเริ่มต้น on): ก่อนบอทเข้าห้องเสียงทุกรอบ สร้างเซสชัน YouTube ใหม่ (เหมือนเปิดบอทใหม่)
//   เริ่มตอนกดปุ่ม "ค้นหา" ตอนบอทยังไม่อยู่ในห้อง ทำเบื้องหลังระหว่างพิมพ์ชื่อเพลง (ไม่ต้องรอเพิ่ม)
//   YT_REFRESH_MIN_GAP_MIN (ค่าเริ่มต้น 3) = ไม่รีเฟรชถี่กว่านี้ กันกดค้นหารัวๆ
// - YT_REFRESH_HOURS (ค่าเริ่มต้น 0 = ปิด): รีเฟรชตามเวลาตอนว่าง (ไม่จำเป็นแล้วเพราะรีเฟรชก่อนเข้าห้องทุกรอบ)
// - IDLE_RESTART_HOURS (ค่าเริ่มต้น 0 = ปิด): ทางสุดท้าย ถ้าเปิดมาเกินกี่ชั่วโมงและไม่มีใครใช้ ให้รีสตาร์ทตัวเองเงียบๆ
//   (run.sh จะเปิดให้ใหม่ใน 5 วิ แผงจะถูกวาดใหม่เอง) เช่นใส่ 24 = วันละครั้งตอนว่าง
// =====================================================================
const YT_REFRESH_HOURS = Number(process.env.YT_REFRESH_HOURS) || 0;
const YT_REFRESH_ON_JOIN = (process.env.YT_REFRESH_ON_JOIN || 'on').toLowerCase() !== 'off';
const YT_REFRESH_MIN_GAP_MS = (Number(process.env.YT_REFRESH_MIN_GAP_MIN ?? 3) || 0) * 60_000;
const IDLE_RESTART_HOURS = Number(process.env.IDLE_RESTART_HOURS) || 0;
let ytSessionAt = Date.now();
let ytRefreshP = null; // promise ของการรีเฟรชที่กำลังทำ (null = ไม่ได้รีเฟรชอยู่)
const ytExtractorId = () => CachedYoutubeExtractor.identifier
  || [...(player.extractors.store?.keys?.() || [])].find((k) => /youtube/i.test(k));

// รอให้รีเฟรชเสร็จก่อน (ใช้ก่อนค้นหา/เล่น จะได้ไม่เจอช่วงที่ไม่มีตัวค้นหา YouTube)
const waitYtRefresh = () => (ytRefreshP ? ytRefreshP.catch(() => {}) : Promise.resolve());

// รีเฟรชก่อนบอทเข้าห้อง: ทำเฉพาะตอนบอทไม่ได้อยู่ห้องไหนเลย (รีเฟรชแล้วกระทบทุกเซิร์ฟเวอร์)
function refreshBeforeJoin() {
  if (!YT_REFRESH_ON_JOIN || ytRefreshP || !client.isReady()) return;
  if (Date.now() - ytSessionAt < YT_REFRESH_MIN_GAP_MS) return; // เพิ่งรีเฟรชไป
  for (const gid of client.guilds.cache.keys()) if (useQueue(gid)) return; // มีห้องเล่นอยู่
  if (loading.size || prefetching || seekState.size) return;
  refreshYoutube();
}

// เพลงที่ค้นไว้ก่อนรีเฟรช ยังผูกกับตัวค้นหาเก่า ให้ย้ายไปใช้ตัวใหม่
function rebindExtractor(track) {
  const cur = player.extractors.get?.(ytExtractorId());
  if (cur && track?.extractor && track.extractor !== cur && track.extractor instanceof CachedYoutubeExtractor) track.extractor = cur;
}

// นับครั้งที่ Discord จำกัดความถี่ (แผงแก้ข้อความทุก 1 วิ ถ้าโดนบ่อยแผงจะอัปเดตช้า/กระตุก) ดูได้ใน /status
const rateHits = [];
client.rest.on('rateLimited', (info) => {
  const now = Date.now();
  rateHits.push(now);
  while (rateHits.length && now - rateHits[0] > 3_600_000) rateHits.shift();
  if (rateHits.length % 20 === 1) {
    console.warn(`[ratelimit] Discord จำกัดความถี่ ${info?.method || ''} ${info?.route || ''} รอ ${info?.retryAfter ?? info?.timeToReset ?? '?'} ms (ชั่วโมงนี้ ${rateHits.length} ครั้ง)`);
  }
});

function botIdle() {
  for (const gid of client.guilds.cache.keys()) if (useQueue(gid)) return false;
  if (loading.size || prefetching || seekState.size || loadingGuilds.size) return false;
  const now = Date.now();
  for (const t of lastActive.values()) if (now - t < 5 * 60_000) return false; // มีคนเพิ่งกดอะไรไป
  return true;
}

function refreshYoutube() {
  if (ytRefreshP) return ytRefreshP;
  ytRefreshP = (async () => {
    const id = ytExtractorId();
    const t0 = Date.now();
    try {
      if (!id) { console.warn('[maint] หา extractor YouTube ไม่เจอ ข้ามการรีเฟรช'); return; }
      await player.extractors.unregister(id);
      await player.extractors.register(CachedYoutubeExtractor, {});
      ytSessionAt = Date.now();
      console.log(`[maint] สร้างเซสชัน YouTube ใหม่แล้ว (${Date.now() - t0} ms)`);
    } catch (e) {
      console.error('[maint] รีเฟรช YouTube ไม่สำเร็จ:', e?.message || e);
    } finally {
      // กันบอทค้นเพลงไม่ได้: ถ้าถอดไปแล้วแต่ลงใหม่ไม่ติด ให้ลงใหม่อีกรอบ
      try { if (id && !player.extractors.get?.(id)) await player.extractors.register(CachedYoutubeExtractor, {}); } catch (e) { console.error('[maint] ลง extractor ใหม่ไม่สำเร็จ:', e?.message || e); }
      if (typeof global.gc === 'function') global.gc();
    }
  })().finally(() => { ytRefreshP = null; });
  return ytRefreshP;
}

setInterval(() => {
  if (!client.isReady() || !botIdle()) return;
  if (IDLE_RESTART_HOURS && process.uptime() > IDLE_RESTART_HOURS * 3600) {
    console.log(`[maint] เปิดมา ${fmtUptime(process.uptime())} และไม่มีใครใช้ รีสตาร์ทตัวเอง (run.sh จะเปิดใหม่ให้)`);
    process.kill(process.pid, 'SIGTERM');
    return;
  }
  if (YT_REFRESH_HOURS && Date.now() - ytSessionAt > YT_REFRESH_HOURS * 3_600_000) {
    audioStore.clear(); // ไม่มีใครเล่นอยู่ ทิ้งแคชเสียงทั้งหมดได้
    refreshYoutube();
  }
}, 10 * 60_000).unref();

client.on('error', console.error);
client.on('warn', (m) => console.warn('[client warn]', m));
client.on('shardError', (e) => console.error('[shardError]', e?.message || e));
client.on('shardDisconnect', (ev, id) => console.warn(`[shard ${id}] หลุดการเชื่อมต่อ code ${ev?.code}`));
player.on('error', (e) => console.error('[player]', e?.message || e));

// ---- log วินิจฉัย: ดูจากบรรทัดสุดท้ายก่อนบอทดับ ----
let shuttingDown = false;
for (const sig of ['SIGTERM', 'SIGHUP', 'SIGINT', 'SIGQUIT']) {
  process.on(sig, async () => {
    console.error(`[exit] ถูกสั่งปิดด้วยสัญญาณ ${sig}`);
    if (shuttingDown) process.exit(0); // ถูกสั่งซ้ำ = ปิดทันที
    shuttingDown = true;
    // กันค้าง: ถ้าปิดเองไม่ทันใน 4 วินาที ให้ฆ่าตัวเองเลย
    setTimeout(() => { try { process.kill(process.pid, 'SIGKILL'); } catch { process.exit(1); } }, 4000).unref();
    try { await Promise.race([deletePanels(), new Promise((r) => setTimeout(r, 2000))]); } catch { /* ไม่เป็นไร */ }
    try { client.destroy(); } catch { /* ไม่เป็นไร */ }
    process.exit(0);
  });
}
process.on('exit', (code) => console.error(`[exit] โปรเซสจบ code=${code}`));
// (เฝ้าระวังแรมย้ายไปอยู่ใน ramGuard() แล้ว)
process.on('uncaughtException', (e) => console.error('uncaughtException:', e));
process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e));

client.login(process.env.DISCORD_TOKEN);
