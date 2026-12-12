require('dotenv').config();
const { REST, Routes } = require('discord.js');

const { DISCORD_TOKEN, CLIENT_ID, GUILD_ID } = process.env;
if (!DISCORD_TOKEN || !CLIENT_ID) {
  console.error('❌ ต้องใส่ DISCORD_TOKEN และ CLIENT_ID ในไฟล์ .env');
  process.exit(1);
}

const rest = new REST({ version: '10' }).setToken(DISCORD_TOKEN);

(async () => {
  try {
    // ล้างคำสั่ง Global ทั้งหมดของบอทตัวนี้
    await rest.put(Routes.applicationCommands(CLIENT_ID), { body: [] });
    console.log('🧹 ล้างคำสั่ง Global แล้ว');

    // ล้างคำสั่งเฉพาะเซิร์ฟเวอร์ (ถ้าใส่ GUILD_ID ใน .env)
    if (GUILD_ID) {
      await rest.put(Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID), { body: [] });
      console.log('🧹 ล้างคำสั่งของเซิร์ฟเวอร์ GUILD_ID แล้ว');
    }
    console.log('✅ เสร็จ ตอนนี้บอทไม่มีคำสั่งเหลือ รัน npm run deploy เพื่อลงคำสั่งใหม่');
  } catch (e) {
    console.error('❌ ล้างคำสั่งไม่สำเร็จ:', e?.message || e);
    process.exit(1);
  }
})();
