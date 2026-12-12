// อัปโหลดไอคอนในโฟลเดอร์ icons/ (.png และ .gif ขยับ) เป็น "อีโมจิของแอป" แล้วเขียน id ลง emojis.json
// วิธีใช้:
//   node upload-emojis.js            อัปโหลดเฉพาะชื่อที่ยังไม่มีในบอท
//   node upload-emojis.js all        ลบอีโมจิชื่อเดิมทั้งหมดแล้วอัปโหลดชุดใหม่ทับ (ใช้ตอนเปลี่ยนดีไซน์ไอคอน)
//   node upload-emojis.js loop note  เปลี่ยนเฉพาะบางชื่อ
// ต้องมี DISCORD_TOKEN ใน .env และใช้ Node 18+
require('dotenv').config();
const fs = require('fs');
const path = require('path');

const API = 'https://discord.com/api/v10';
const headers = { Authorization: `Bot ${process.env.DISCORD_TOKEN}`, 'Content-Type': 'application/json' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, url, body) {
  for (let i = 0; i < 4; i++) {
    const r = await fetch(API + url, { method, headers, body: body ? JSON.stringify(body) : undefined });
    if (r.status === 429) { // โดน rate limit: รอตามที่ Discord บอกแล้วลองใหม่
      const j = await r.json().catch(() => ({}));
      const wait = Math.ceil((j.retry_after || 2) * 1000) + 300;
      console.log(`รอ ${Math.ceil(wait / 1000)} วินาที (rate limit)`);
      await sleep(wait);
      continue;
    }
    if (r.status === 204) return {};
    return r.json().catch(() => ({}));
  }
  return { rate_limited: true };
}

(async () => {
  const me = await call('GET', '/oauth2/applications/@me');
  if (me.rate_limited) throw new Error('Discord ยังจำกัดการเรียกจาก IP นี้ (rate limit) รอ 15-30 นาทีแล้วลองใหม่ครั้งเดียว หรือรันจากเครื่อง/เน็ตอื่นแทน');
  if (!me.id) throw new Error('เรียก Discord ไม่ได้ (เช็ค DISCORD_TOKEN): ' + JSON.stringify(me));
  const list = await call('GET', `/applications/${me.id}/emojis`);
  const have = Object.fromEntries((list.items || []).map((e) => [e.name, e.id]));
  const args = process.argv.slice(2);
  const all = args.includes('all');
  const dir = path.join(__dirname, 'icons');
  const out = {};
  for (const f of fs.readdirSync(dir).filter((x) => /\.(png|gif)$/.test(x))) {
    const name = f.replace(/\.(png|gif)$/, '');
    const mime = f.endsWith('.gif') ? 'image/gif' : 'image/png';
    if (have[name] && (all || args.includes(name))) {
      await call('DELETE', `/applications/${me.id}/emojis/${have[name]}`);
      delete have[name];
      await sleep(400);
    }
    if (have[name]) { out[name] = have[name]; console.log('มีแล้ว', name); continue; }
    const image = `data:${mime};base64,` + fs.readFileSync(path.join(dir, f)).toString('base64');
    const j = await call('POST', `/applications/${me.id}/emojis`, { name, image });
    if (!j.id) { console.error('ล้มเหลว', name, JSON.stringify(j)); continue; }
    out[name] = j.id; console.log('อัปโหลด', name);
    await sleep(600);
  }
  fs.writeFileSync(path.join(__dirname, 'emojis.json'), JSON.stringify(out, null, 2));
  console.log('เสร็จ -> emojis.json แล้วรีสตาร์ทบอท (ตั้งไฟล์เริ่มต้นกลับเป็น index.js)');
})();
