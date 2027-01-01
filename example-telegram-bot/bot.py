# ✈️ مثال بوت تيليجرام — ارفعه على GitHub وخلّ السحابة تشغّله
# 1) غيّر BOT_TOKEN إلى توكن بوتك (من @BotFather)
# 2) ارفع هذا الملف على مستودع Public في GitHub
# 3) أضف رابط المستودع في BotCloud24 — وخلاص، يشتغل 24 ساعة

BOT_TOKEN = "ضع_توكن_بوتك_هنا"

import json
import urllib.request

API = f"https://api.telegram.org/bot{BOT_TOKEN}"

def send(chat_id, text):
    data = json.dumps({"chat_id": chat_id, "text": text}).encode()
    req = urllib.request.Request(API + "/sendMessage", data=data,
                                 headers={"Content-Type": "application/json"})
    urllib.request.urlopen(req, timeout=10).read()

def main():
    offset = 0
    print("Bot started OK")
    while True:
        try:
            with urllib.request.urlopen(
                    f"{API}/getUpdates?timeout=25&offset={offset}", timeout=35) as r:
                updates = json.loads(r.read())["result"]
            for u in updates:
                offset = u["update_id"] + 1
                msg = u.get("message") or {}
                text = (msg.get("text") or "").strip()
                chat = (msg.get("chat") or {}).get("id")
                if not chat:
                    continue
                if text == "/start":
                    send(chat, "👋 أهلاً! أنا بوتك الشغال 24 ساعة على BotCloud24 ☁️\nاكتب /help")
                elif text == "/help":
                    send(chat, "الأوامر:\n/start — ترحيب\n/ping — اختبار\n/time — الوقت")
                elif text == "/ping":
                    send(chat, "🏓 Pong! شغال 24 ساعة ✅")
                elif text == "/time":
                    import datetime
                    send(chat, "⏰ " + str(datetime.datetime.now()))
                elif text:
                    send(chat, f"🤖 وصلتني: {text}")
        except Exception as e:
            print("Error:", e)

if __name__ == "__main__":
    main()
