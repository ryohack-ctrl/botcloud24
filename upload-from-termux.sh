#!/bin/bash
# BotCloud24 — ارفع ملفات بوت التيليجرام من Termux إلى GitHub بأمر واحد
# التوكن يكون داخل ملف البوت نفسه (BOT_TOKEN = "...") — ما ينكتب في الموقع أبداً

set -e
clear
echo "☁️ BotCloud24 — رفع بوت تيليجرام من Termux إلى GitHub"
echo "=================================================="

for c in curl openssl; do
  command -v $c >/dev/null 2>&1 || { echo "جارٍ تثبيت $c ..."; pkg install $c -y >/dev/null 2>&1; }
done

read -p "👤 اسم مستخدم GitHub: " GH_USER
read -p "📦 اسم مستودع البوت (مثال: shadow-bot): " REPO
read -p "📄 مسار ملف البوت [bot.py]: " BOTFILE
BOTFILE=${BOTFILE:-bot.py}

[ -f "$BOTFILE" ] || { echo "❌ الملف غير موجود: $BOTFILE"; exit 1; }

echo ""
echo "🔑 ادخل توكن GitHub (Personal Access Token بصلاحية repo)"
echo "   يبين فقط في هذا السكربت على جوالك — لا يُحفظ ولا يُرسل لأي موقع"
read -s -p "🔑 التوكن: " TOKEN
echo ""
[ -n "$TOKEN" ] || { echo "❌ التوكن فاضي"; exit 1; }

API="https://api.github.com"
AUTH="Authorization: Bearer $TOKEN"

echo "⏳ إنشاء المستودع $GH_USER/$REPO (إذا ما كان موجود)..."
curl -s -X POST $API/user/repos -H "$AUTH" -H "Content-Type: application/json" \
  -d "{\"name\":\"$REPO\",\"private\":false}" >/dev/null || true

B64=$(openssl enc -base64 -A -in "$BOTFILE")
SHA=$(curl -s $API/repos/$GH_USER/$REPO/contents/bot.py -H "$AUTH" | grep -o '"sha": *"[^"]*"' | head -1 | cut -d'"' -f4 || true)

echo "⏳ رفع $BOTFILE إلى GitHub..."
if [ -n "$SHA" ]; then
  PAYLOAD="{\"message\":\"Update bot from Termux\",\"content\":\"$B64\",\"branch\":\"main\",\"sha\":\"$SHA\"}"
else
  PAYLOAD="{\"message\":\"Upload bot from Termux\",\"content\":\"$B64\",\"branch\":\"main\"}"
fi

RESP=$(curl -s -X PUT $API/repos/$GH_USER/$REPO/contents/bot.py -H "$AUTH" -H "Content-Type: application/json" -d "$PAYLOAD")
echo "$RESP" | grep -q '"content"' && echo "✅ تم رفع الملف بنجاح!" || { echo "❌ فشل الرفع:"; echo "$RESP"; exit 1; }

echo ""
echo "=================================================="
echo "🎉 خلاص! انسخ رابط المستودع وحطه في موقع BotCloud24:"
echo ""
echo "   https://github.com/$GH_USER/$REPO"
echo ""
echo "السحابة بتسحب ملفات البوت (وفيها التوكن) وتشغّله تلقائي 24 ساعة ✈️"
