#!/usr/bin/env bash
# Family Health on a real Android build against the live Supabase functions:
#  1) a medicine reminder rings   2) if the other phone gave it, this phone stays quiet and re-plans
#  3) "Given ✓" from the notification saves the dose to the server
set -x
mkdir -p smoke; R=smoke/health.txt; : > $R
P=com.dijaedadula.fitdad
API=https://qbubwemdvwflxvxwesrl.supabase.co/rest/v1/rpc
KEY=sb_publishable_zoqPKy4LSecdPN8d0M0mug_Rrejb0XR
rpc() { curl -sS -H "apikey: $KEY" -H "Content-Type: application/json" "$API/$1" -d "$2"; }
adb install -r android/app/build/outputs/apk/debug/app-debug.apk
adb shell pm grant $P android.permission.POST_NOTIFICATIONS
adb root >/dev/null 2>&1; adb wait-for-device; sleep 3
adb shell am start -n $P/.MainActivity; sleep 15
adb shell input keyevent KEYCODE_HOME; sleep 1

FAM=$(rpc hx_create_family2 '{"p_name":"CI health test","p_pin":"9137"}'); echo "family: $FAM" | tee -a $R
SECRET=$(echo "$FAM" | python3 -c 'import sys,json;print(json.load(sys.stdin)["secret"])')
CODE=$(echo "$FAM" | python3 -c 'import sys,json;print(json.load(sys.stdin)["code"])')
MEM=$(python3 -c 'import uuid;print(uuid.uuid4())'); MED=$(python3 -c 'import uuid;print(uuid.uuid4())')
NOW=$(python3 -c 'import time;print(int(time.time()*1000))')
START=$((NOW + 120000))
rpc hx_push "{\"p_secret\":\"$SECRET\",\"p_ops\":[{\"id\":\"$MEM\",\"kind\":\"member\",\"data\":{\"name\":\"Ayi\",\"emoji\":\"👧\",\"color\":\"#F472B6\"},\"by\":\"Mommy\"},{\"id\":\"$MED\",\"kind\":\"med\",\"data\":{\"memberId\":\"$MEM\",\"name\":\"Amoxicillin\",\"amount\":\"5\",\"unit\":\"ml\",\"form\":\"syrup\",\"type\":\"every\",\"everyH\":6,\"start\":$START,\"days\":7},\"by\":\"Mommy\"}]}" | tee -a $R; echo | tee -a $R

# this phone (Daddy) joins: write the family into the app's storage
adb shell am force-stop $P; sleep 1
F=/data/data/$P/shared_prefs/CapacitorStorage.xml
adb shell cat $F > /tmp/cs.xml
python3 - "$SECRET" "$CODE" <<'PY'
import json, html, sys, re
s = open('/tmp/cs.xml').read()
h = {"fam": {"secret": sys.argv[1], "code": sys.argv[2], "name": "CI health test"}, "me": "Daddy", "rows": {}, "cursor": None, "queue": [], "nq": []}
x = '<string name="upkeep_health">' + html.escape(json.dumps(h), quote=True) + '</string>'
s = re.sub(r'<string name="upkeep_health">.*?</string>', '', s, flags=re.S).replace('</map>', x + '\n</map>')
open('/tmp/cs2.xml', 'w').write(s)
PY
OWN=$(adb shell stat -c %u:%g $F | tr -d '\r'); adb push /tmp/cs2.xml $F >/dev/null; adb shell chown $OWN $F; adb shell restorecon $F

sched() { adb shell cat /data/data/$P/shared_prefs/upkeep_sched.xml | python3 -c "
import sys,re,html,json,time
s=sys.stdin.read(); m=re.search(r'<string name=\"items\">(.*?)</string>',s,re.S); d=json.loads(html.unescape(m.group(1))) if m else {}
for k,v in sorted(d.items()):
  if 30000<=int(k)<40000: print('  ', k, v.get('title'), '| in %+.1f min' % ((v['at']-time.time()*1000)/60000), '| follow' if v.get('follow') else '')"; }
echo "== 1) background sync builds the medicine plan" | tee -a $R
adb logcat -c
adb shell am broadcast -n $P/.HealthSync -a com.dijaedadula.fitdad.HEALTH_SYNC >/dev/null; sleep 10
sched | tee -a $R
echo "== 2) fire the reminder now (nothing given yet) -> expect a notification" | tee -a $R
adb shell cmd notification cancel_all >/dev/null 2>&1 || true
adb shell am broadcast -n $P/.ReminderGate -a com.dijaedadula.fitdad.REMINDER_FIRE.30000 --ei id 30000 >/dev/null; sleep 8
adb shell dumpsys notification --noredact | grep -E "android.title=|pkg=com.dijaedadula.fitdad.*id=3000" | grep -iE "amox|id=3000" | head -4 | sed 's/^/  /' | tee -a $R
adb exec-out screencap -p > smoke/h1-shade.png
adb shell cmd statusbar expand-notifications; sleep 2; adb exec-out screencap -p > smoke/h1-notification.png; adb shell cmd statusbar collapse
echo "== 3) Mommy gives it on her phone; Daddy's follow-up fires -> expect NO notification, plan moves +6 h" | tee -a $R
adb shell cmd notification cancel_all >/dev/null 2>&1 || true
DOSE=$(python3 -c 'import uuid;print(uuid.uuid4())'); T=$(python3 -c 'import time;print(int(time.time()*1000))')
rpc hx_push "{\"p_secret\":\"$SECRET\",\"p_ops\":[{\"id\":\"$DOSE\",\"kind\":\"dose\",\"data\":{\"memberId\":\"$MEM\",\"medId\":\"$MED\",\"medName\":\"Amoxicillin\",\"amount\":\"5\",\"unit\":\"ml\",\"t\":$T,\"status\":\"given\"},\"by\":\"Mommy\"}]}" | tee -a $R; echo
echo "  before: $(adb shell dumpsys notification --noredact | grep -oE 'pkg=com.dijaedadula.fitdad[^ ]* user=[^ ]* id=300[0-9]+' | grep -oE 'id=[0-9]+' | tr '\n' ' ')" | tee -a $R
adb shell am broadcast -n $P/.ReminderGate -a com.dijaedadula.fitdad.REMINDER_FIRE.30001 --ei id 30001 >/dev/null; sleep 12
echo "  after Mommy's dose (expect none left — the follow-up stays quiet and the shown one clears): $(adb shell dumpsys notification --noredact | grep -oE 'pkg=com.dijaedadula.fitdad[^ ]* user=[^ ]* id=300[0-9]+' | grep -oE 'id=[0-9]+' | tr '\n' ' ')" | tee -a $R
sched | tee -a $R
echo "== 4) Given ✓ from a notification on this phone -> dose saved to the server" | tee -a $R
ITEM="{\"id\":30000,\"kind\":\"med\",\"type\":\"MED\",\"title\":\"Test\",\"extra\":{\"medId\":\"$MED\",\"memberId\":\"$MEM\",\"dueAt\":$T}}"
adb shell "am broadcast -n $P/.NotifActionReceiver -a com.dijaedadula.fitdad.NOTIF_ACTION.30000.given --ei id 30000 --es action given --es kind med --es item '$ITEM'" >/dev/null; sleep 10
rpc hx_pull "{\"p_secret\":\"$SECRET\"}" | python3 -c "
import sys,json; d=json.load(sys.stdin)
for r in d['rows']:
  if r['kind']=='dose': print('   dose by', r['by'], '·', r['data'].get('medName'), r['data'].get('amount'), r['data'].get('unit'))" | tee -a $R
adb logcat -d | grep -E "UpkeepHealth|UpkeepGate|AndroidRuntime" | tail -20 | sed 's/^/  log: /' | tee -a $R
echo "family code to clean up: $CODE" | tee -a $R
exit 0
