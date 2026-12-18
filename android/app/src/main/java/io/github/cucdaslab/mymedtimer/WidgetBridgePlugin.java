package io.github.cucdaslab.mymedtimer;

import android.content.Context;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/** 앱(웹 화면)이 다음 일정을 위젯에 넘겨주는 연결부. 일정 계산은 앱의 logic.js가 하고, 위젯은 그리기만 한다. */
@CapacitorPlugin(name = "WidgetBridge")
public class WidgetBridgePlugin extends Plugin {

    @PluginMethod
    public void update(PluginCall call) {
        Context ctx = getContext();
        ctx.getSharedPreferences(MedWidgetProvider.PREFS, Context.MODE_PRIVATE)
            .edit()
            .putString(MedWidgetProvider.KEY_PAYLOAD, call.getData().toString())
            .apply();
        MedWidgetProvider.updateAll(ctx);
        call.resolve();
    }

    /** 설치된 앱 버전 (화면 아래 표시용) */
    @PluginMethod
    public void info(PluginCall call) {
        JSObject ret = new JSObject();
        try {
            Context ctx = getContext();
            android.content.pm.PackageInfo pi = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
            ret.put("versionName", pi.versionName);
            ret.put("versionCode", pi.getLongVersionCode());
        } catch (Exception e) {
            ret.put("versionName", "?");
        }
        call.resolve(ret);
    }
}
