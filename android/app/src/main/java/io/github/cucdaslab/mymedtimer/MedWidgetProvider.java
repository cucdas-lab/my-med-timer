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
import android.graphics.Typeface;
import android.os.Bundle;
import android.os.SystemClock;
import android.text.SpannableStringBuilder;
import android.text.Spanned;
import android.text.style.ForegroundColorSpan;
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
 * 복용 기록은 위젯에서 하지 않는다 (누르면 앱이 열림).
 */
public class MedWidgetProvider extends AppWidgetProvider {

    static final String PREFS = "my_med_timer_widget";
    static final String KEY_PAYLOAD = "payload";
    static final String ACTION_TICK = "io.github.cucdaslab.mymedtimer.WIDGET_TICK";
    static final long TICK_MS = 5 * 60 * 1000L; // 현재시간 선 갱신 주기
    static final long HOUR = 3600 * 1000L;

    static final int C_TRACK = 0xFFEEF0EF;
    static final int C_PRE = 0xFFF3B58A;
    static final int C_POST = 0xFF8FC9B5;
    static final int C_POST_PLANNED = 0xFFC9E6DC;
    static final int C_TARGET = 0xFF1F6F5C;
    static final int C_NOW = 0xFFD32F2F;
    static final int C_MUTED = 0xFF66706C;
    static final int C_WARN = 0xFFB0552B;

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
        if (am != null) am.cancel(tickIntent(ctx));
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
        String title = "";
        String status = "";
        boolean warn = false;
        long rangeStart, rangeEnd;
        long preStart, mark, postEnd;
        boolean taken; // true: 마지막 복용 기준, false: 다음 목표 기준
        boolean hasBar = false;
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

    static View pick(String payload, long now) {
        View v = new View();
        try {
            JSONObject p = new JSONObject(payload == null ? "{}" : payload);
            JSONArray cycles = p.optJSONArray("cycles");
            JSONObject last = p.optJSONObject("lastDose");
            JSONObject cur = null;
            if (cycles != null) {
                for (int i = 0; i < cycles.length(); i++) {
                    JSONObject c = cycles.getJSONObject(i);
                    if (t(c, "windowEnd") > now) { cur = c; break; }
                }
            }
            // 복용 직후: 마지막 복용 기준 막대
            if (last != null && t(last, "postFastEnd") > now) {
                v.taken = true;
                v.preStart = t(last, "fastingStart");
                v.mark = t(last, "time");
                v.postEnd = t(last, "postFastEnd");
                v.title = "복용 후 금식 " + hm(v.postEnd) + "까지";
                v.status = "남은 금식 " + left(v.postEnd - now);
                v.warn = true;
            } else if (cur != null) {
                v.taken = false;
                v.preStart = t(cur, "fastingStart");
                v.mark = t(cur, "target");
                v.postEnd = v.mark + Math.round(p.optDouble("postFastHours", 1) * HOUR);
                long windowEnd = t(cur, "windowEnd");
                v.title = "다음 복약 " + day(v.mark);
                // 놓친 경우: 다음 금식이 시작되기 전까지만 미복용 안내, 그 뒤로는 평소처럼 표시
                if (cur.optBoolean("ifMissed", false) && now < v.preStart) {
                    v.status = "지난 복약 미복용 · 처방 지침 확인";
                    v.warn = true;
                } else if (now < v.preStart) {
                    v.status = "금식 시작까지 " + left(v.preStart - now);
                } else if (now < v.mark) {
                    v.status = "금식 중 · 목표까지 " + left(v.mark - now);
                    v.warn = true;
                } else {
                    v.status = "복약 가능 " + hm(windowEnd) + "까지";
                    v.warn = true;
                }
            } else {
                v.title = "My Med Timer";
                v.status = "앱에서 복용을 기록해 주세요";
                return v;
            }
            v.hasBar = v.preStart > 0 && v.mark > 0;
            v.rangeStart = v.preStart - HOUR;
            v.rangeEnd = v.postEnd + HOUR;
        } catch (Exception e) {
            v.title = "My Med Timer";
            v.status = "앱을 한 번 열어 주세요";
            v.hasBar = false;
        }
        return v;
    }

    // ---- 그리기 ----

    static float dp(Context ctx, float v) {
        return TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, ctx.getResources().getDisplayMetrics());
    }

    static Bitmap drawBar(Context ctx, View v, long now, int widthPx) {
        int h = Math.round(dp(ctx, 58));
        Bitmap bmp = Bitmap.createBitmap(widthPx, h, Bitmap.Config.ARGB_8888);
        Canvas c = new Canvas(bmp);
        Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        float pad = dp(ctx, 4);
        float barTop = dp(ctx, 18), barBot = dp(ctx, 36);
        float x0 = pad, x1 = widthPx - pad;
        double span = Math.max(1, v.rangeEnd - v.rangeStart);
        java.util.function.LongFunction<Float> X = (ms) -> (float) (x0 + (x1 - x0) * Math.min(1, Math.max(0, (ms - v.rangeStart) / span)));

        // 둥근 막대 영역 안에만 칠한다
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

        // 목표(또는 복용) 시각 선
        p.setColor(C_TARGET);
        float mx = X.apply(v.mark);
        c.drawRect(mx - dp(ctx, 1.5f), barTop - dp(ctx, 2), mx + dp(ctx, 1.5f), barBot + dp(ctx, 2), p);

        // 시간 글자
        Paint tp = new Paint(Paint.ANTI_ALIAS_FLAG);
        tp.setTextSize(dp(ctx, 11));
        tp.setTextAlign(Paint.Align.CENTER);
        float ty = barBot + dp(ctx, 15);
        tp.setColor(C_MUTED);
        c.drawText(hm(v.preStart), clampText(tp, hm(v.preStart), X.apply(v.preStart), widthPx), ty, tp);
        c.drawText(hm(v.postEnd), clampText(tp, hm(v.postEnd), X.apply(v.postEnd), widthPx), ty, tp);
        tp.setColor(C_TARGET);
        tp.setTypeface(Typeface.DEFAULT_BOLD);
        String markLabel = (v.taken ? "복용 " : "") + hm(v.mark);
        c.drawText(markLabel, clampText(tp, markLabel, mx, widthPx), ty, tp);

        // 지금 선 (범위 밖이면 가장자리에 화살표)
        float nx = X.apply(now);
        p.setColor(C_NOW);
        c.drawRect(nx - dp(ctx, 1.2f), dp(ctx, 13), nx + dp(ctx, 1.2f), barBot + dp(ctx, 1), p);
        Paint np = new Paint(Paint.ANTI_ALIAS_FLAG);
        np.setColor(C_NOW);
        np.setTextSize(dp(ctx, 11));
        np.setTypeface(Typeface.DEFAULT_BOLD);
        np.setTextAlign(Paint.Align.CENTER);
        String nowLabel = now < v.rangeStart ? "◀ 지금" : now > v.rangeEnd ? "지금 ▶" : "지금";
        c.drawText(nowLabel, clampText(np, nowLabel, nx, widthPx), dp(ctx, 11), np);
        return bmp;
    }

    // 글자가 위젯 밖으로 잘리지 않게 x 위치 조정 (가운데 정렬 기준)
    static float clampText(Paint tp, String s, float x, int w) {
        float half = tp.measureText(s) / 2 + 2;
        return Math.max(half, Math.min(w - half, x));
    }

    static void render(Context ctx, AppWidgetManager mgr, int id) {
        long now = System.currentTimeMillis();
        String payload = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY_PAYLOAD, null);
        View v = pick(payload, now);

        RemoteViews rv = new RemoteViews(ctx.getPackageName(), R.layout.widget_med);
        rv.setTextViewText(R.id.widget_title, v.title);
        rv.setTextViewText(R.id.widget_status, v.status);
        rv.setTextColor(R.id.widget_status, v.warn ? C_WARN : C_MUTED);

        if (v.hasBar) {
            Bundle opts = mgr.getAppWidgetOptions(id);
            int wDp = opts != null ? opts.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 0) : 0;
            if (wDp <= 0) wDp = 300;
            int wPx = Math.max(200, Math.round(dp(ctx, wDp - 28))); // 좌우 여백 제외
            rv.setImageViewBitmap(R.id.widget_bar, drawBar(ctx, v, now, wPx));
            rv.setViewVisibility(R.id.widget_bar, android.view.View.VISIBLE);
            rv.setViewVisibility(R.id.widget_legend, android.view.View.VISIBLE);
            rv.setTextViewText(R.id.widget_legend, legend(v.taken));
        } else {
            rv.setViewVisibility(R.id.widget_bar, android.view.View.GONE);
            rv.setViewVisibility(R.id.widget_legend, android.view.View.GONE);
        }

        Intent open = new Intent(ctx, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        PendingIntent pi = PendingIntent.getActivity(ctx, 0, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        rv.setOnClickPendingIntent(R.id.widget_root, pi);
        mgr.updateAppWidget(id, rv);
    }

    static CharSequence legend(boolean taken) {
        SpannableStringBuilder b = new SpannableStringBuilder();
        append(b, "■ ", C_PRE);
        b.append("복약 전 금식   ");
        append(b, "| ", C_TARGET);
        b.append(taken ? "복용   " : "목표   ");
        append(b, "■ ", taken ? C_POST : C_POST_PLANNED);
        b.append("복약 후 금식   ");
        append(b, "| ", C_NOW);
        b.append("지금");
        return b;
    }

    static void append(SpannableStringBuilder b, String s, int color) {
        int start = b.length();
        b.append(s);
        b.setSpan(new ForegroundColorSpan(color), start, b.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
    }
}
