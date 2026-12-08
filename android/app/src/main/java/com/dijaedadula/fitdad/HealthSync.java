package com.dijaedadula.fitdad;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.List;

/**
 * Family Health sync (Supabase) + medicine reminders.
 *
 * The app keeps a cache of the family's health records in CapacitorStorage key "upkeep_health".
 * This class owns the medicine reminder plan (ids 30000–38999, snoozes 39000–39999): it is rebuilt from
 * the cache whenever the app syncs, every ~15 minutes in the background (so a medicine Mommy adds or a
 * dose she gives reaches Daddy's phone even when his app is closed), and right after "Given ✓".
 * When a medicine reminder fires, ReminderGate asks the server first and stays quiet if someone already gave it.
 */
public class HealthSync extends BroadcastReceiver {

    static final String API = "https://qbubwemdvwflxvxwesrl.supabase.co/rest/v1/rpc/";
    static final String KEY = "sb_publishable_zoqPKy4LSecdPN8d0M0mug_Rrejb0XR";
    static final String PREF_KEY = "upkeep_health";
    static final String ACTION_SYNC = "com.dijaedadula.fitdad.HEALTH_SYNC";
    static final int MED_MIN = 30000, MED_MAX = 39000, SNOOZE_MIN = 39000, SNOOZE_MAX = 40000;
    static final long H = 3600000L, DAY = 86400000L;

    // ---------- cache ----------
    static synchronized JSONObject load(Context ctx) {
        try {
            String raw = ctx.getSharedPreferences(FitDadWidget.PREFS, Context.MODE_PRIVATE).getString(PREF_KEY, null);
            return raw == null ? new JSONObject() : new JSONObject(raw);
        } catch (Exception e) { return new JSONObject(); }
    }
    static synchronized void save(Context ctx, JSONObject c) {
        ctx.getSharedPreferences(FitDadWidget.PREFS, Context.MODE_PRIVATE).edit().putString(PREF_KEY, c.toString()).commit();
    }
    static String secret(JSONObject c) { JSONObject f = c.optJSONObject("fam"); return f == null ? null : f.optString("secret", null); }

    // ---------- network ----------
    static JSONObject rpc(String fn, JSONObject body, int timeoutMs) throws Exception {
        HttpURLConnection con = (HttpURLConnection) new URL(API + fn).openConnection();
        con.setConnectTimeout(timeoutMs); con.setReadTimeout(timeoutMs);
        con.setRequestMethod("POST"); con.setDoOutput(true);
        con.setRequestProperty("apikey", KEY);
        con.setRequestProperty("Content-Type", "application/json");
        try (OutputStream os = con.getOutputStream()) { os.write(body.toString().getBytes(StandardCharsets.UTF_8)); }
        int code = con.getResponseCode();
        InputStream is = code < 300 ? con.getInputStream() : con.getErrorStream();
        ByteArrayOutputStream bo = new ByteArrayOutputStream(); byte[] buf = new byte[8192]; int n;
        while (is != null && (n = is.read(buf)) > 0) bo.write(buf, 0, n);
        String txt = bo.toString("UTF-8");
        if (code >= 300) throw new Exception("HTTP " + code + " " + txt);
        return txt.startsWith("{") ? new JSONObject(txt) : new JSONObject().put("value", txt);
    }

    /** Pull new rows from the server into the cache (keeps the app's pending queue untouched). */
    static boolean pull(Context ctx) {
        try {
            JSONObject c = load(ctx); String s = secret(c); if (s == null) return false;
            JSONObject b = new JSONObject().put("p_secret", s);
            if (c.has("cursor") && !c.isNull("cursor")) b.put("p_since", c.getString("cursor"));
            JSONObject res = rpc("hx_pull", b, 10000);
            JSONObject fresh = load(ctx);                       // re-read: the app may have written meanwhile
            JSONObject rows = fresh.optJSONObject("rows"); if (rows == null) rows = new JSONObject();
            JSONArray in = res.optJSONArray("rows");
            for (int i = 0; in != null && i < in.length(); i++) { JSONObject r = in.getJSONObject(i); rows.put(r.getString("id"), r); }
            fresh.put("rows", rows); fresh.put("cursor", res.optString("cursor"));
            save(ctx, fresh);
            return true;
        } catch (Exception e) { android.util.Log.w("UpkeepHealth", "pull failed: " + e); return false; }
    }

    /** Send queued changes made by notification buttons while offline. */
    static void pushNativeQueue(Context ctx) {
        try {
            JSONObject c = load(ctx); String s = secret(c); JSONArray q = c.optJSONArray("nq");
            if (s == null || q == null || q.length() == 0) return;
            rpc("hx_push", new JSONObject().put("p_secret", s).put("p_ops", q), 10000);
            JSONObject fresh = load(ctx); fresh.put("nq", new JSONArray()); save(ctx, fresh);
        } catch (Exception e) { android.util.Log.w("UpkeepHealth", "push failed: " + e); }
    }

    static void syncAndSchedule(Context ctx) {
        pushNativeQueue(ctx);
        pull(ctx);
        schedule(ctx);
        WidgetBridgePlugin.emitChanged();
    }

    // ---------- background sync every ~15 min ----------
    static void armPeriodic(Context ctx) {
        try {
            AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
            Intent i = new Intent(ctx, HealthSync.class).setAction(ACTION_SYNC);
            PendingIntent pi = PendingIntent.getBroadcast(ctx, 29999, i, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            am.setInexactRepeating(AlarmManager.RTC_WAKEUP, System.currentTimeMillis() + 15 * 60000L, AlarmManager.INTERVAL_FIFTEEN_MINUTES, pi);
        } catch (Exception ignored) { }
    }

    @Override
    public void onReceive(Context ctx, Intent intent) {
        if (intent == null || !ACTION_SYNC.equals(intent.getAction())) return;
        final PendingResult pr = goAsync();
        new Thread(() -> { try { syncAndSchedule(ctx); } finally { pr.finish(); } }).start();
    }

    // ---------- medicine schedule (same rules as health.js) ----------
    static List<JSONObject> rowsOf(JSONObject c, String kind) {
        List<JSONObject> out = new ArrayList<>();
        JSONObject rows = c.optJSONObject("rows"); if (rows == null) return out;
        JSONArray ids = rows.names(); if (ids == null) return out;
        for (int i = 0; i < ids.length(); i++) {
            JSONObject r = rows.optJSONObject(ids.optString(i));
            if (r != null && kind.equals(r.optString("kind")) && !r.optBoolean("deleted", false)) out.add(r);
        }
        return out;
    }
    static long lastGiven(JSONObject c, String medId) {
        long last = 0;
        for (JSONObject r : rowsOf(c, "dose")) {
            JSONObject d = r.optJSONObject("data");
            if (d != null && medId.equals(d.optString("medId")) && !"skipped".equals(d.optString("status"))) last = Math.max(last, d.optLong("t"));
        }
        return last;
    }
    static boolean doseNear(JSONObject c, String medId, long slot, long before, long after) {
        for (JSONObject r : rowsOf(c, "dose")) {
            JSONObject d = r.optJSONObject("data");
            if (d == null || !medId.equals(d.optString("medId"))) continue;
            long t = d.optLong("t");
            if (t >= slot - before && t <= slot + after) return true;
        }
        return false;
    }
    static long courseEnd(JSONObject m) {
        int days = m.optInt("days", 0);
        return days > 0 ? m.optLong("start") + days * DAY : Long.MAX_VALUE;
    }

    /** Future dose times of one medicine within [now, until]. */
    static List<Long> slots(JSONObject c, String medId, JSONObject m, long now, long until) {
        List<Long> out = new ArrayList<>();
        String type = m.optString("type", "prn");
        long start = m.optLong("start", now), end = Math.min(courseEnd(m), until);
        if (m.optBoolean("stopped", false) || "prn".equals(type)) return out;
        if ("every".equals(type)) {
            long step = Math.round(m.optDouble("everyH", 6) * H); if (step < 15 * 60000L) return out;
            long last = lastGiven(c, medId);
            long t = last > 0 ? last + step : start;
            while (t < now) t += step;
            for (; t <= end && out.size() < 40; t += step) out.add(t);
        } else if ("times".equals(type)) {
            JSONArray times = m.optJSONArray("times"); if (times == null) return out;
            Calendar cal = Calendar.getInstance();
            for (int day = 0; day < 3; day++) {
                for (int k = 0; k < times.length(); k++) {
                    String[] hm = times.optString(k, "08:00").split(":");
                    cal.setTimeInMillis(now); cal.add(Calendar.DAY_OF_YEAR, day);
                    cal.set(Calendar.HOUR_OF_DAY, Integer.parseInt(hm[0])); cal.set(Calendar.MINUTE, Integer.parseInt(hm[1]));
                    cal.set(Calendar.SECOND, 0); cal.set(Calendar.MILLISECOND, 0);
                    long t = cal.getTimeInMillis();
                    if (t < now || t < start || t > end) continue;
                    if (doseNear(c, medId, t, 2 * H, 0)) continue;          // already given early for this slot
                    out.add(t);
                }
            }
        }
        return out;
    }

    static String memberName(JSONObject c, String memberId) {
        JSONObject rows = c.optJSONObject("rows");
        JSONObject r = rows == null ? null : rows.optJSONObject(memberId);
        return r == null ? "" : r.optJSONObject("data").optString("name", "");
    }
    static String fmtTime(long t) { return new java.text.SimpleDateFormat("h:mm a", java.util.Locale.getDefault()).format(new java.util.Date(t)); }

    // ---------- notifications in the shade: clear them once anyone gives the dose ----------
    static void markShown(Context ctx, JSONObject it) {
        try {
            SharedPreferences sp = ctx.getSharedPreferences(ReminderGate.STORE, Context.MODE_PRIVATE);
            JSONObject m = new JSONObject(sp.getString("med_shown", "{}"));
            JSONObject e = it.optJSONObject("extra");
            m.put(String.valueOf(it.optInt("id")), new JSONObject().put("medId", e.optString("medId")).put("dueAt", e.optLong("dueAt")).put("at", System.currentTimeMillis()));
            sp.edit().putString("med_shown", m.toString()).apply();
        } catch (Exception ignored) { }
    }
    static void clearAnswered(Context ctx, JSONObject c) {
        try {
            SharedPreferences sp = ctx.getSharedPreferences(ReminderGate.STORE, Context.MODE_PRIVATE);
            JSONObject m = new JSONObject(sp.getString("med_shown", "{}"));
            android.app.NotificationManager nm = (android.app.NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            JSONArray ids = m.names(); if (ids == null) return;
            long now = System.currentTimeMillis();
            for (int i = 0; i < ids.length(); i++) {
                String id = ids.getString(i); JSONObject e = m.getJSONObject(id);
                JSONObject mr = c.optJSONObject("rows") != null ? c.getJSONObject("rows").optJSONObject(e.optString("medId")) : null;
                JSONObject md = mr == null ? null : mr.optJSONObject("data");
                long window = md != null && "every".equals(md.optString("type")) ? Math.round(md.optDouble("everyH", 6) * H / 2) : 2 * H;
                boolean gone = mr == null || mr.optBoolean("deleted", false) || (md != null && md.optBoolean("stopped", false));
                if (gone || lastGiven(c, e.optString("medId")) >= e.optLong("dueAt") - window || now - e.optLong("at") > DAY) {
                    int n = Integer.parseInt(id); nm.cancel(n); nm.cancel(n % 2 == 1 ? n - 1 : n + 1); m.remove(id);
                }
            }
            sp.edit().putString("med_shown", m.toString()).apply();
        } catch (Exception ignored) { }
    }

    /** Rebuild this phone's medicine reminders from the cache. */
    static synchronized void schedule(Context ctx) {
        try {
            JSONObject c = load(ctx);
            clearAnswered(ctx, c);
            JSONArray items = new JSONArray();
            JSONObject off = c.optJSONObject("remindOff");     // medicines muted on this phone
            boolean on = secret(c) != null && c.optBoolean("remind", true);
            JSONObject root = FitDadWidget.load(ctx);
            JSONObject feats = root.optJSONObject("settings") != null ? root.optJSONObject("settings").optJSONObject("features") : null;
            if (feats != null && !feats.optBoolean("family", true)) on = false;
            int follow = FitDadWidget.setting(root, "followUp", 5);
            long now = System.currentTimeMillis();
            List<long[]> all = new ArrayList<>();             // [slot, index into meds]
            List<JSONObject> meds = rowsOf(c, "med");
            if (on) for (int i = 0; i < meds.size(); i++) {
                JSONObject r = meds.get(i); String id = r.getString("id");
                if (off != null && off.optBoolean(id, false)) continue;
                for (long t : slots(c, id, r.getJSONObject("data"), now + 30000, now + 36 * H)) all.add(new long[] { t, i });
            }
            all.sort((a, b) -> Long.compare(a[0], b[0]));
            int n = 0;
            for (long[] s : all) {
                if (MED_MIN + 2 * n + 1 >= MED_MAX) break;
                JSONObject r = meds.get((int) s[1]); JSONObject m = r.getJSONObject("data");
                String who = memberName(c, m.optString("memberId"));
                boolean neb = "nebule".equals(m.optString("form"));
                String dose = m.optString("amount", "") + (m.optString("unit", "").isEmpty() ? "" : " " + m.optString("unit"));
                String every = "every".equals(m.optString("type")) ? " · every " + trim(m.optDouble("everyH", 6)) + " h" : "";
                JSONObject it = new JSONObject();
                it.put("id", MED_MIN + 2 * n); it.put("at", s[0]);
                it.put("title", (neb ? "💨 " : "💊 ") + who + " · " + m.optString("name") + (dose.trim().isEmpty() ? "" : " " + dose.trim()));
                it.put("body", "Due " + fmtTime(s[0]) + every + (neb ? " · nebulizer" : "") + ". Tap Given ✓ once it's done.");
                it.put("channel", "upkeep-meds"); it.put("type", "MED"); it.put("kind", "med");
                it.put("follow", false); it.put("gap", Math.round(m.optDouble("everyH", 4) * H));
                JSONObject extra = new JSONObject().put("medId", r.getString("id")).put("memberId", m.optString("memberId")).put("dueAt", s[0]);
                it.put("extra", extra);
                items.put(it);
                if (follow > 0) {
                    JSONObject f = new JSONObject(it.toString());
                    f.put("id", MED_MIN + 2 * n + 1); f.put("at", s[0] + Math.max(10, follow * 2) * 60000L); f.put("follow", true); f.put("of", s[0]);
                    f.put("title", "Not confirmed yet: " + it.getString("title"));
                    items.put(f);
                }
                n++;
            }
            ReminderGate.replaceRange(ctx, MED_MIN, MED_MAX, items);
        } catch (Exception e) { android.util.Log.w("UpkeepHealth", "schedule failed: " + e); }
    }
    static String trim(double d) { return d == Math.floor(d) ? String.valueOf((long) d) : String.valueOf(d); }

    // ---------- fire-time check: was it already given (on any phone)? ----------
    /** Returns true if this medicine reminder should ring. Runs off the main thread (network). */
    static boolean medStillNeeded(Context ctx, JSONObject it) {
        try {
            JSONObject extra = it.optJSONObject("extra"); if (extra == null) return true;
            String medId = extra.optString("medId"); long due = extra.optLong("dueAt", it.optLong("at"));
            JSONObject c = load(ctx); String s = secret(c);
            JSONObject rows = c.optJSONObject("rows");
            JSONObject mr = rows == null ? null : rows.optJSONObject(medId);
            JSONObject m = mr == null ? null : mr.optJSONObject("data");
            long last = lastGiven(c, medId);
            // ask the server (other phone may have given it) — quick, and falls back to the cache offline
            if (s != null) try {
                JSONObject res = rpc("hx_med_last", new JSONObject().put("p_secret", s).put("p_med", medId), 5000);
                if (!res.isNull("last")) last = Math.max(last, res.optLong("last"));
                JSONObject sm = res.optJSONObject("med");
                if (sm != null) { if (sm.optBoolean("deleted", false)) return false; m = sm.optJSONObject("data"); }
            } catch (Exception e) { android.util.Log.w("UpkeepHealth", "check offline: " + e); }
            if (m == null || m.optBoolean("stopped", false)) return false;
            if (System.currentTimeMillis() > courseEnd(m) + H) return false;
            long window = "every".equals(m.optString("type")) ? Math.round(m.optDouble("everyH", 6) * H / 2) : 2 * H;
            boolean given = last >= due - window;
            if (given) { new Thread(() -> syncAndSchedule(ctx)).start(); return false; }   // refresh plan (rolling "every N h")
            return true;
        } catch (Exception e) { return true; }
    }

    // ---------- "Given ✓" from the notification ----------
    static String uuid() { return java.util.UUID.randomUUID().toString(); }
    static String giveFromNotification(Context ctx, JSONObject it) {
        try {
            JSONObject extra = it.optJSONObject("extra");
            String medId = extra.optString("medId");
            JSONObject c = load(ctx);
            JSONObject mr = c.optJSONObject("rows") != null ? c.getJSONObject("rows").optJSONObject(medId) : null;
            JSONObject m = mr == null ? new JSONObject() : mr.optJSONObject("data");
            String me = c.optString("me", "");
            JSONObject d = new JSONObject();
            d.put("memberId", m.optString("memberId", extra.optString("memberId")));
            d.put("medId", medId); d.put("medName", m.optString("name"));
            d.put("amount", m.optString("amount", "")); d.put("unit", m.optString("unit", ""));
            d.put("t", System.currentTimeMillis()); d.put("status", "given"); d.put("dueAt", extra.optLong("dueAt"));
            JSONArray ch = m.optJSONArray("choices"); if (ch != null && ch.length() == 1) d.put("choice", ch.optString(0));
            String id = uuid();
            JSONObject op = new JSONObject().put("id", id).put("kind", "dose").put("data", d).put("by", me);
            // local cache first (the app shows it at once), then the server; queue if offline
            JSONObject rows = c.optJSONObject("rows"); if (rows == null) rows = new JSONObject();
            rows.put(id, new JSONObject(op.toString()).put("u", "local"));
            c.put("rows", rows);
            JSONArray nq = c.optJSONArray("nq"); if (nq == null) nq = new JSONArray(); nq.put(op); c.put("nq", nq);
            save(ctx, c);
            pushNativeQueue(ctx);
            schedule(ctx);
            WidgetBridgePlugin.emitChanged();
            return "💊 Given — " + m.optString("name") + " for " + memberName(c, d.optString("memberId"));
        } catch (Exception e) { return "Couldn't save — open Upkeep to log it"; }
    }
}
