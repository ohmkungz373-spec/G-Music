#!/data/data/com.termux/files/usr/bin/sh
# รันบอทแบบรีสตาร์ทเองเมื่อดับ + กันเครื่องหลับ + เก็บ log ไว้ใน bot.log
# --expose-gc : ให้บอทสั่งเก็บขยะแรมเองได้ตอนแรมสูง (ramGuard ใช้)
termux-wake-lock 2>/dev/null
cd "$(dirname "$0")"
while true; do
  # log เกิน ~5MB ย้ายไปเป็น bot.log.1 (เก็บไว้ 1 ชุด) ไม่ให้ไฟล์โตไม่หยุด
  if [ -f bot.log ] && [ "$(wc -c < bot.log)" -gt 5000000 ]; then mv -f bot.log bot.log.1; fi
  node --expose-gc index.js 2>&1 | tee -a bot.log
  echo "[run] $(date) บอทหยุด รีสตาร์ทใน 5 วินาที" | tee -a bot.log
  sleep 5
done
