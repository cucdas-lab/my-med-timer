package io.github.cucdaslab.mymedtimer;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RectF;
import android.os.Bundle;
import android.os.SystemClock;
import android.text.SpannableString;
import android.text.Spanned;
import android.text.style.RelativeSizeSpan;
import android.util.TypedValue;
import android.widget.RemoteViews;
import java.text.SimpleDateFormat;
import java.time.Instant;
import java.util.Date;
import java.util.Locale;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * 홈 화면 위젯: 복약 전 금식 + 목표 복약시간 + 복약 후 금식을 막대로 보여주고, 현재시간 선이 움직인다.
 * 복약 기록은 위젯에서 하지 않는다 (누르면 앱이 열림).
 */
public class MedWidgetProvider extends AppWidgetProvider {

    static final String PREFS = "my_med_timer_widget";
    static final String KEY_PAYLOAD = "payload";
    static final String ACTION_TICK = "io.github.cucdaslab.mymedtimer.WIDGET_TICK";
    static final long TICK_MS = 5 * 60 * 1000L; // 현재시간 선 갱신 주기
    static final long HOUR = 3600 * 1000L;

    // 어두운 고대비 디자인 색
    static final int C_TRACK = 0xFF2E383D;
    static final int C_PRE = 0xFF5FBF94;   // 복약 전 금식 (초록)
    static final int C_POST = 0xFF6F9DE3;  // 복약 후 금식 (파랑)
    static final int C_POST_PLANNED = 0xFF4A6A9A;
    static final int C_TARGET = 0xFFF6C26B; // 목표/복약 (노랑)
    static final int C_NOW = 0xFFF08A6B;    // 지금 (주황)
    static final int C_WINDOW = 0x47F6C26B; // 복약 가능시간 (투명한 노랑)
    static final int C_REST = 0xFF5A68A8;       // 휴약기 막대
    static final int C_REST_TEXT = 0xFFA9B9E8;
    static final int C_TEXT = 0xFFFFFFFF;
    static final int C_MUTED = 0xFF9AA5A9;
    static final int C_SOFT = 0xFFC7CFD2;
    static final int C_WARN = 0xFFF08A6B;

    @Override
    public void onUpdate(Context ctx, AppWidgetManager mgr, int[] ids) {
        for (int id : ids) render(ctx, mgr, id);
        scheduleTick(ctx);
    }

    @Override
    public void onAppWidgetOptionsChanged(Context ctx, AppWidgetManager mgr, int id, Bundle opts) {
        render(ctx, mgr, id);
    }

    @Override
    public void onEnabled(Context ctx) {
        scheduleTick(ctx);
    }

    @Override
    public void onDisabled(Context ctx) {
        AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
        if (am != null) { am.cancel(tickIntent(ctx)); am.cancel(boundaryIntent(ctx)); }
    }

    @Override
    public void onReceive(Context ctx, Intent intent) {
        super.onReceive(ctx, intent);
        String a = intent.getAction();
        if (ACTION_TICK.equals(a)) {
            updateAll(ctx);
        } else if (Intent.ACTION_BOOT_COMPLETED.equals(a)
                || Intent.ACTION_MY_PACKAGE_REPLACED.equals(a)
                || Intent.ACTION_TIME_CHANGED.equals(a)
                || Intent.ACTION_TIMEZONE_CHANGED.equals(a)) {
            // 재부팅하면 갱신 예약이 사라지므로 바로 다시 그리고 다시 예약한다. 시간/시간대가 바뀌어도 바로 다시 그린다.
            updateAll(ctx);
            if (hasWidgets(ctx)) scheduleTick(ctx);
        }
    }

    static boolean hasWidgets(Context ctx) {
        return AppWidgetManager.getInstance(ctx).getAppWidgetIds(new ComponentName(ctx, MedWidgetProvider.class)).length > 0;
    }

    static void updateAll(Context ctx) {
        AppWidgetManager mgr = AppWidgetManager.getInstance(ctx);
        int[] ids = mgr.getAppWidgetIds(new ComponentName(ctx, MedWidgetProvider.class));
        for (int id : ids) render(ctx, mgr, id);
    }

    private static PendingIntent tickIntent(Context ctx) {
        Intent i = new Intent(ctx, MedWidgetProvider.class).setAction(ACTION_TICK);
        return PendingIntent.getBroadcast(ctx, 1, i, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    // 화면이 꺼져 있을 때는 깨우지 않는 반복 알람 (배터리 절약)
    private static void scheduleTick(Context ctx) {
        AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
        if (am == null) return;
        am.setInexactRepeating(AlarmManager.ELAPSED_REALTIME, SystemClock.elapsedRealtime() + TICK_MS, TICK_MS, tickIntent(ctx));
    }

    // ---- 그릴 내용 고르기 ----

    static final class View {
        String title = "";      // 왼쪽 위
        String phase = "";      // 오른쪽 위
        String big = "";        // 큰 숫자 (남은 시간)
        String bigSuffix = "";  // 큰 숫자 뒤 작은 글자 ("후")
        String caption = "";    // 큰 숫자 설명
        String day = "";        // 오른쪽 날짜
        String markText = "";   // 오른쪽 노란 글자 (08:00 복약)
        long rangeStart, rangeEnd;
        long preStart, mark, postEnd;
        long winStart = -1, winEnd = -1; // 복약 가능시간 (직전 복약 +22시간 ~ +28시간, 주기에 저장된 값)
        int phaseBg = R.drawable.pill_gray;
        int phaseColor = C_SOFT;
        boolean afterSkip = false; // 지난 주기를 놓쳤음
        boolean taken;          // true: 마지막 복약 기준, false: 다음 목표 기준
        boolean hasBar = false;
        // 다음 목표 앞의 휴약기 (logic.js restFor와 같은 값, 없으면 restStart = -1)
        long cycleStart = -1, restStart = -1, restEnd = -1, prepStart = -1;
        int restDays = 0, cycle = 0, nextCycle = 0;
        boolean resting = false; // 휴약기 화면(사이클 막대)으로 그린다
        long nextChange = -1;   // 큰 숫자의 단계가 바뀌는 시각 (이때 바로 다시 그림)
    }

    static long t(JSONObject o, String k) {
        String s = o.optString(k, "");
        if (s.isEmpty() || "null".equals(s)) return -1;
        // 보통은 "2026-12-18T23:00:00.000Z" 형식. 시간대가 붙은 형식이나 시간대 없는 형식(폰 시간대로 해석)도 읽는다.
        try {
            return Instant.parse(s).toEpochMilli();
        } catch (Exception ignored) {
        }
        try {
            return java.time.OffsetDateTime.parse(s).toInstant().toEpochMilli();
        } catch (Exception ignored) {
        }
        try {
            return java.time.LocalDateTime.parse(s).atZone(java.time.ZoneId.systemDefault()).toInstant().toEpochMilli();
        } catch (Exception ignored) {
        }
        return -1;
    }

    static String hm(long ms) {
        return new SimpleDateFormat("HH:mm", Locale.KOREAN).format(new Date(ms));
    }

    static String day(long ms) {
        return new SimpleDateFormat("M/d(E) HH:mm", Locale.KOREAN).format(new Date(ms));
    }

    static String left(long ms) {
        long m = Math.max(0, (ms + 59999) / 60000);
        if (m >= 60) return (m / 60) + "시간 " + (m % 60) + "분";
        return m + "분";
    }

    // "4일 19시간" (logic.js bigDuration byDay와 같은 규칙)
    static String leftDays(long ms) {
        long h = Math.max(0, (ms + 59999) / 60000) / 60;
        if (h < 24) return left(ms);
        return (h / 24) + "일" + (h % 24 > 0 ? " " + (h % 24) + "시간" : "");
    }

    static String md(long ms) {
        return new SimpleDateFormat("M/d", Locale.KOREAN).format(new Date(ms));
    }

    static String range(long a, long b) {
        return hm(a) + "–" + hm(b);
    }

    static String dayOnly(long ms) {
        return new SimpleDateFormat("M/d(E)", Locale.KOREAN).format(new Date(ms));
    }

    // 큰 숫자가 무엇을 셀지 (logic.js countdownFor와 같은 규칙).
    // 자동: 금식 시작 → 복약 → 금식 종료, 복약 못 하고 목표가 지나면 복약 가능시간 끝까지.
    // 앱에서 고른 항목이 있으면 그것을, 이미 지났으면 자동으로.
    static boolean setCount(View v, long now, String title, long at, String suffix, String cap) {
        if (at <= now) return false;
        v.title = title;
        v.big = left(at - now);
        v.bigSuffix = suffix;
        v.caption = hm(at) + cap;
        return true;
    }

    static boolean countMode(View v, long now, String mode) {
        switch (mode) {
            case "fast": return !v.taken && setCount(v, now, "금식 시작", v.preStart, "후", "에 금식 시작");
            case "window": return !v.taken && (setCount(v, now, "복약 가능시간", v.winStart, "후", "부터 복약 가능")
                    || setCount(v, now, "복약 가능시간", v.winEnd, "까지", "까지 복약 가능"));
            case "dose": return !v.taken && setCount(v, now, "복약", v.mark, "후", " 복약");
            case "post": return setCount(v, now, "금식 종료", v.postEnd, "후", "에 금식 종료");
            default: return false;
        }
    }

    // 오른쪽 위 상태 (logic.js statusFor와 같은 규칙)
    static void status(View v, long now) {
        String label = "금식 종료";
        int bg = R.drawable.pill_gray, fg = C_SOFT;
        if (v.taken && now < v.postEnd) {
            label = "금식 중 (복약 완료)"; bg = R.drawable.pill_blue; fg = 0xFF0D1D36;
        } else if (!v.taken && v.mark > 0) {
            long waitStart = v.preStart - 2 * HOUR;
            if (v.restStart > 0 && now < v.restStart && !v.afterSkip) { label = "휴약기"; bg = R.drawable.pill_rest; fg = 0xFFDFE5FF; }
            else if (v.restStart > 0 && now >= v.restStart && now < v.prepStart) {
                label = "휴약기 " + ((now - v.restStart) / (24 * HOUR) + 1) + "일차 / " + v.restDays + "일"; bg = R.drawable.pill_rest; fg = 0xFFDFE5FF;
            }
            else if (v.restStart > 0 && now >= v.prepStart && now < waitStart) { label = "C" + v.nextCycle + " 복약 준비"; }
            else if (now >= waitStart && now < v.preStart) { label = "금식 대기 중"; }
            else if (now >= v.preStart && now < v.mark) { label = "금식 중 (복약 전)"; bg = R.drawable.pill_green; fg = 0xFF0C2A20; }
            else if (now >= v.mark && (v.winEnd <= 0 || now < v.winEnd)) { label = "복약 시간 지남"; bg = R.drawable.pill_yellow; fg = 0xFF3A2A08; }
            else if (now < waitStart && v.afterSkip) { label = "복약 금지 · 처방 지침 확인"; bg = R.drawable.pill_orange; fg = 0xFF2A1208; }
        }
        v.phase = label; v.phaseBg = bg; v.phaseColor = fg;
    }

    static void countdown(View v, long now, String mode) {
        // 휴약기: 고른 항목과 상관없이 다음 사이클 첫 복약까지
        if (v.resting && v.mark > now) {
            v.title = "다음 사이클 복약";
            v.big = leftDays(v.mark - now);
            v.bigSuffix = "후";
            v.caption = "C" + v.nextCycle + " D1 복약까지";
            return;
        }
        if (!"auto".equals(mode) && countMode(v, now, mode)) return;
        if (v.taken) { countMode(v, now, "post"); return; }
        if (countMode(v, now, "fast") || countMode(v, now, "dose")) return;
        setCount(v, now, "복약 가능시간", v.winEnd, "까지", "까지 복약 가능");
    }

    static View pick(String payload, long now) {
        View v = new View();
        try {
            JSONObject p = new JSONObject(payload == null ? "{}" : payload);
            JSONArray cycles = p.optJSONArray("cycles");
            JSONObject last = p.optJSONObject("lastDose");
            long postMs = Math.round(p.optDouble("postFastHours", 1) * HOUR);
            JSONObject cur = null;
            if (cycles != null) {
                for (int i = 0; i < cycles.length(); i++) {
                    JSONObject c = cycles.getJSONObject(i);
                    if (t(c, "windowEnd") > now) { cur = c; break; }
                }
            }
            if (last != null && t(last, "postFastEnd") > now) {
                // 복약 직후: 마지막 복약 기준
                v.taken = true;
                v.preStart = t(last, "fastingStart");
                v.mark = t(last, "time");
                v.postEnd = t(last, "postFastEnd");
                v.day = dayOnly(v.mark);
                v.markText = hm(v.mark) + " 복약함";
                long lastTarget = t(last, "target");
                long lastWs = t(last, "windowStart"), lastWe = t(last, "windowEnd");
                if (lastWs > 0 && lastWe > lastWs) { v.winStart = lastWs; v.winEnd = lastWe; }
                else if (lastTarget > 0) { v.winStart = lastTarget - 2 * HOUR; v.winEnd = lastTarget + 4 * HOUR; }
            } else if (cur != null) {
                v.taken = false;
                v.preStart = t(cur, "fastingStart");
                v.mark = t(cur, "target");
                v.postEnd = v.mark + postMs;
                long windowEnd = t(cur, "windowEnd");
                v.winStart = t(cur, "windowStart");
                v.winEnd = windowEnd;
                v.day = dayOnly(v.mark);
                v.markText = hm(v.mark) + " 복약";
                v.afterSkip = cur.optBoolean("afterSkip", false) || cur.optBoolean("ifMissed", false);
                JSONObject rest = cur.optJSONObject("rest");
                if (rest != null) {
                    v.cycleStart = t(rest, "cycleStart");
                    v.restStart = t(rest, "start");
                    v.restEnd = t(rest, "end");
                    v.prepStart = t(rest, "prepStart");
                    v.restDays = rest.optInt("days");
                    v.cycle = rest.optInt("cycle");
                    v.nextCycle = rest.optInt("nextCycle");
                    v.resting = now < v.prepStart && v.cycleStart > 0 && v.restEnd > v.restStart && v.restStart > v.cycleStart;
                }
            } else {
                v.title = "My Med Timer";
                v.big = "—";
                v.caption = "앱에서 복약을 기록해 주세요";
                return v;
            }
            countdown(v, now, p.optString("countMode", "auto"));
            status(v, now);
            v.hasBar = v.preStart > 0 && v.mark > 0;
            // 다음 단계 경계: 금식 시작 → 복약 시간 → (금식 종료 / 복약 가능시간 끝)
            long[] bounds = v.taken ? new long[]{v.postEnd} : new long[]{v.preStart - 2 * HOUR, v.preStart, v.winStart, v.mark, v.winEnd, v.restStart, v.prepStart};
            for (long b : bounds) if (b > now && (v.nextChange < 0 || b < v.nextChange)) v.nextChange = b;
            long half = HOUR / 2;
            v.rangeStart = (v.winStart > 0 ? Math.min(v.preStart, v.winStart) : v.preStart) - half;
            v.rangeEnd = (v.winEnd > 0 ? Math.max(v.postEnd, v.winEnd) : v.postEnd) + half;
            if (v.resting) { v.rangeStart = v.cycleStart; v.rangeEnd = v.restEnd; }
        } catch (Exception e) {
            v = new View();
            v.title = "My Med Timer";
            v.big = "—";
            v.caption = "앱을 한 번 열어 주세요";
        }
        return v;
    }

    // ---- 그리기 ----

    static float dp(Context ctx, float v) {
        return TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, ctx.getResources().getDisplayMetrics());
    }

    static Bitmap drawBar(Context ctx, View v, long now, int widthPx) {
        int h = Math.round(dp(ctx, 40));
        Bitmap bmp = Bitmap.createBitmap(widthPx, h, Bitmap.Config.ARGB_8888);
        Canvas c = new Canvas(bmp);
        Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        float pad = dp(ctx, 2);
        float barTop = dp(ctx, 9), barBot = dp(ctx, 15);
        float x0 = pad, x1 = widthPx - pad;
        double span = Math.max(1, v.rangeEnd - v.rangeStart);
        java.util.function.LongFunction<Float> X = (ms) -> (float) (x0 + (x1 - x0) * Math.min(1, Math.max(0, (ms - v.rangeStart) / span)));

        // 휴약기: 이번 사이클 전체 (복약 기간 + 휴약 기간)와 오늘 일차
        if (v.resting) {
            Path rc = new Path();
            float rr = (barBot - barTop) / 2;
            rc.addRoundRect(new RectF(x0, barTop, x1, barBot), rr, rr, Path.Direction.CW);
            c.save();
            c.clipPath(rc);
            p.setColor(C_PRE);
            c.drawRect(x0, barTop, X.apply(v.restStart), barBot, p);
            p.setColor(C_REST);
            c.drawRect(X.apply(v.restStart), barTop, x1, barBot, p);
            c.restore();
            float cx = X.apply(now);
            p.setColor(C_NOW);
            c.drawRoundRect(new RectF(cx - dp(ctx, 1.5f), dp(ctx, 2), cx + dp(ctx, 1.5f), dp(ctx, 22)), dp(ctx, 1), dp(ctx, 1), p);
            Paint lp = new Paint(Paint.ANTI_ALIAS_FLAG);
            lp.setTextSize(dp(ctx, 12));
            lp.setTextAlign(Paint.Align.CENTER);
            lp.setColor(C_NOW);
            String label = "지금 C" + v.cycle + " D" + ((now - v.cycleStart) / (24 * HOUR) + 1);
            c.drawText(label, clampText(lp, label, cx, widthPx), dp(ctx, 36), lp);
            return bmp;
        }

        // 복약 가능시간: 막대 뒤 투명한 노란 띠
        if (v.winStart > 0 && v.winEnd > v.winStart) {
            p.setColor(C_WINDOW);
            float wr = dp(ctx, 5);
            c.drawRoundRect(new RectF(X.apply(v.winStart), barTop - dp(ctx, 5), X.apply(v.winEnd), barBot + dp(ctx, 5)), wr, wr, p);
        }

        // 얇은 둥근 막대
        Path clip = new Path();
        float r = (barBot - barTop) / 2;
        clip.addRoundRect(new RectF(x0, barTop, x1, barBot), r, r, Path.Direction.CW);
        c.save();
        c.clipPath(clip);
        p.setColor(C_TRACK);
        c.drawRect(x0, barTop, x1, barBot, p);
        p.setColor(C_PRE);
        c.drawRect(X.apply(v.preStart), barTop, X.apply(v.mark), barBot, p);
        p.setColor(v.taken ? C_POST : C_POST_PLANNED);
        c.drawRect(X.apply(v.mark), barTop, X.apply(v.postEnd), barBot, p);
        c.restore();

        // 목표(복약) 선과 지금 선
        float mx = X.apply(v.mark);
        float nx = X.apply(now);
        p.setColor(C_TARGET);
        c.drawRoundRect(new RectF(mx - dp(ctx, 1.5f), dp(ctx, 2), mx + dp(ctx, 1.5f), dp(ctx, 22)), dp(ctx, 1), dp(ctx, 1), p);
        p.setColor(C_NOW);
        c.drawRoundRect(new RectF(nx - dp(ctx, 1.5f), dp(ctx, 2), nx + dp(ctx, 1.5f), dp(ctx, 22)), dp(ctx, 1), dp(ctx, 1), p);

        // 아래 글자: 지금, 목표(복약)
        Paint tp = new Paint(Paint.ANTI_ALIAS_FLAG);
        tp.setTextSize(dp(ctx, 12));
        tp.setTextAlign(Paint.Align.CENTER);
        float ty = dp(ctx, 36);
        String nowLabel = (now < v.rangeStart ? "◀ " : "") + "지금 " + hm(now) + (now > v.rangeEnd ? " ▶" : "");
        String markLabel = hm(v.mark) + (v.taken ? " 복약함" : " 복약");
        float nxT = clampText(tp, nowLabel, nx, widthPx);
        float mxT = clampText(tp, markLabel, mx, widthPx);
        // 두 글자가 겹치면 서로 밀어낸다
        float need = (tp.measureText(nowLabel) + tp.measureText(markLabel)) / 2 + dp(ctx, 8);
        if (Math.abs(nxT - mxT) < need) {
            if (nxT <= mxT) { nxT = mxT - need; } else { nxT = mxT + need; }
            nxT = clampText(tp, nowLabel, nxT, widthPx);
            if (Math.abs(nxT - mxT) < need) mxT = nxT <= mxT ? nxT + need : nxT - need;
            mxT = clampText(tp, markLabel, mxT, widthPx);
        }
        tp.setColor(C_NOW);
        c.drawText(nowLabel, nxT, ty, tp);
        tp.setColor(C_TARGET);
        c.drawText(markLabel, mxT, ty, tp);
        return bmp;
    }

    // 글자가 위젯 밖으로 잘리지 않게 x 위치 조정 (가운데 정렬 기준)
    static float clampText(Paint tp, String s, float x, int w) {
        float half = tp.measureText(s) / 2 + 2;
        return Math.max(half, Math.min(w - half, x));
    }

    private static PendingIntent boundaryIntent(Context ctx) {
        Intent i = new Intent(ctx, MedWidgetProvider.class).setAction(ACTION_TICK);
        return PendingIntent.getBroadcast(ctx, 2, i, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    // 단계가 바뀌는 순간(금식 시작, 복약 시간, 금식 종료)에 한 번 다시 그린다.
    // 화면이 꺼져 있으면 깨우지 않고, 켜질 때 바로 갱신된다.
    private static void scheduleBoundary(Context ctx, long at) {
        AlarmManager am = (AlarmManager) ctx.getSystemService(Context.ALARM_SERVICE);
        if (am == null) return;
        PendingIntent pi = boundaryIntent(ctx);
        if (at <= 0) { am.cancel(pi); return; }
        am.setWindow(AlarmManager.RTC, at + 1000, 60 * 1000L, pi);
    }

    static void render(Context ctx, AppWidgetManager mgr, int id) {
        long now = System.currentTimeMillis();
        String payload = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY_PAYLOAD, null);
        View v = pick(payload, now);
        scheduleBoundary(ctx, v.nextChange);

        RemoteViews rv = new RemoteViews(ctx.getPackageName(), R.layout.widget_med);
        rv.setTextViewText(R.id.widget_title, v.title);
        rv.setTextViewText(R.id.widget_phase, v.phase);
        rv.setTextColor(R.id.widget_phase, v.phaseColor);
        rv.setInt(R.id.widget_phase, "setBackgroundResource", v.phaseBg);
        rv.setViewVisibility(R.id.widget_phase, v.phase.isEmpty() ? android.view.View.GONE : android.view.View.VISIBLE);
        if (v.bigSuffix.isEmpty()) {
            rv.setTextViewText(R.id.widget_big, v.big);
        } else {
            // "16분 후": 숫자는 크게, "후"는 작게
            SpannableString big = new SpannableString(v.big + " " + v.bigSuffix);
            big.setSpan(new RelativeSizeSpan(0.55f), v.big.length(), big.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            rv.setTextViewText(R.id.widget_big, big);
        }
        rv.setTextViewText(R.id.widget_caption, v.caption);
        rv.setTextViewText(R.id.widget_day, v.day);
        rv.setTextViewText(R.id.widget_mark, v.markText);

        if (v.hasBar) {
            Bundle opts = mgr.getAppWidgetOptions(id);
            int wDp = opts != null ? opts.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 0) : 0;
            if (wDp <= 0) wDp = 300;
            int wPx = Math.max(200, Math.round(dp(ctx, wDp - 32))); // 좌우 여백 제외
            rv.setImageViewBitmap(R.id.widget_bar, drawBar(ctx, v, now, wPx));
            rv.setViewVisibility(R.id.widget_bar, android.view.View.VISIBLE);
            rv.setViewVisibility(R.id.widget_legend, android.view.View.VISIBLE);
            rv.setTextViewText(R.id.widget_pre_label, v.preStart < v.mark ? "복약 전 금식 " + range(v.preStart, v.mark) : "");
            rv.setTextViewText(R.id.widget_post_label, v.mark < v.postEnd ? "복약 후 금식 " + range(v.mark, v.postEnd) : "");
            rv.setTextViewText(R.id.widget_win_label, v.winStart > 0 && v.winEnd > v.winStart ? "복약 가능 " + range(v.winStart, v.winEnd) : "");
            rv.setTextColor(R.id.widget_post_label, v.resting ? C_REST_TEXT : C_POST);
            if (v.resting) {
                rv.setTextViewText(R.id.widget_pre_label, "복약 " + md(v.cycleStart) + "–" + md(v.restStart - 1));
                rv.setTextViewText(R.id.widget_post_label, "휴약 " + md(v.restStart) + "–" + md(v.restEnd - 1));
                rv.setTextViewText(R.id.widget_win_label, "");
            }
        } else {
            rv.setViewVisibility(R.id.widget_bar, android.view.View.GONE);
            rv.setViewVisibility(R.id.widget_legend, android.view.View.GONE);
        }

        Intent open = new Intent(ctx, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        PendingIntent pi = PendingIntent.getActivity(ctx, 0, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        rv.setOnClickPendingIntent(R.id.widget_root, pi);
        mgr.updateAppWidget(id, rv);
    }
}
