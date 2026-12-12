require('dotenv').config();
const {
  REST, Routes, SlashCommandBuilder, ChannelType, PermissionFlagsBits,
} = require('discord.js');

const { DISCORD_TOKEN, CLIENT_ID, GUILD_ID } = process.env;
if (!DISCORD_TOKEN || !CLIENT_ID) {
  console.error('❌ ต้องใส่ DISCORD_TOKEN และ CLIENT_ID ในไฟล์ .env');
  process.exit(1);
}

const commands = [
  new SlashCommandBuilder()
    .setName('music')
    .setDescription('แสดงแผงควบคุมเพลง')
    .setDMPermission(false),

  new SlashCommandBuilder()
    .setName('setchannel')
    .setDescription('ตั้งห้องเพลง')
    .setDMPermission(false)
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addChannelOption((o) =>
      o.setName('channel')
        .setDescription('ห้องที่จะใช้เป็นห้องเพลง')
        .addChannelTypes(ChannelType.GuildText)
        .setRequired(true)),

  new SlashCommandBuilder()
    .setName('unsetchannel')
    .setDescription('ยกเลิกการตั้งห้องเพลง')
    .setDMPermission(false)
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
].map((c) => c.toJSON());

const rest = new REST({ version: '10' }).setToken(DISCORD_TOKEN);

(async () => {
  try {
    // ถ้าใส่ GUILD_ID ใน .env -> ลงเฉพาะเซิร์ฟเวอร์นั้น (ขึ้นทันที)
    // ถ้าไม่ใส่ -> ลงทั้งหมด (Global อาจใช้เวลาสักพักกว่าจะขึ้น)
    const route = GUILD_ID
      ? Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID)
      : Routes.applicationCommands(CLIENT_ID);
    await rest.put(route, { body: commands });
    console.log(`✅ ลงคำสั่งสำเร็จ ${commands.length} คำสั่ง (${GUILD_ID ? 'เฉพาะเซิร์ฟเวอร์' : 'Global'})`);

    // กันคำสั่งซ้ำ: ลงเฉพาะเซิร์ฟเวอร์แล้ว ให้ล้างชุด Global ที่อาจค้างอยู่
    if (GUILD_ID) {
      await rest.put(Routes.applicationCommands(CLIENT_ID), { body: [] });
      console.log('🧹 ล้างคำสั่ง Global เก่าที่อาจซ้ำแล้ว');
    }
  } catch (e) {
    console.error('❌ ลงคำสั่งไม่สำเร็จ:', e?.message || e);
    process.exit(1);
  }
})();
