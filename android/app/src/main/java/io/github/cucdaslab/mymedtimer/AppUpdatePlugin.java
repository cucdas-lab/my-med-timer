package io.github.cucdaslab.mymedtimer;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.regex.Pattern;

/**
 * 앱 안 업데이트: 이 저장소 Releases의 APK만 받아서 안드로이드 설치 화면을 띄운다.
 * 설치는 사용자가 직접 누르고, 같은 서명 키로 만든 APK만 덮어 설치된다.
 */
@CapacitorPlugin(name = "AppUpdate")
public class AppUpdatePlugin extends Plugin {

    // 다운로드 주소는 앱 안에 고정 (웹 화면에서 임의 주소를 넘길 수 없음)
    private static final String RELEASE_URL = "https://github.com/cucdas-lab/my-med-timer/releases/download/%s/my-med-timer.apk";
    private static final Pattern TAG = Pattern.compile("^v\\d{1,3}\\.\\d{1,3}\\.\\d{1,6}$");

    private static final String LATEST_URL = "https://github.com/cucdas-lab/my-med-timer/releases/latest";

    /** 최신 릴리스 이름 (v1.0.x). GitHub API 대신 releases/latest의 리디렉션 주소를 읽는다 (사용량 제한 없음). */
    @PluginMethod
    public void latestTag(PluginCall call) {
        new Thread(() -> {
            HttpURLConnection con = null;
            try {
                con = (HttpURLConnection) new URL(LATEST_URL).openConnection();
                con.setInstanceFollowRedirects(false);
                con.setConnectTimeout(10000);
                con.setReadTimeout(10000);
                int code = con.getResponseCode();
                String loc = con.getHeaderField("Location");
                if (code < 300 || code >= 400 || loc == null) throw new Exception("HTTP " + code);
                String tag = loc.substring(loc.lastIndexOf('/') + 1);
                if (!TAG.matcher(tag).matches()) throw new Exception("알 수 없는 버전: " + tag);
                JSObject ret = new JSObject();
                ret.put("tag", tag);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("최신 버전 확인 실패: " + e.getMessage());
            } finally {
                if (con != null) con.disconnect();
            }
        }).start();
    }

    @PluginMethod
    public void canInstall(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("allowed", canRequestInstalls());
        call.resolve(ret);
    }

    @PluginMethod
    public void openInstallSettings(PluginCall call) {
        Context ctx = getContext();
        Intent i = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + ctx.getPackageName()));
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        ctx.startActivity(i);
        call.resolve();
    }

    @PluginMethod
    public void downloadAndInstall(PluginCall call) {
        String tag = call.getString("tag", "");
        if (tag == null || !TAG.matcher(tag).matches()) {
            call.reject("잘못된 버전 이름이에요.");
            return;
        }
        if (!canRequestInstalls()) {
            call.reject("NEED_INSTALL_PERMISSION");
            return;
        }
        Context ctx = getContext();
        new Thread(() -> {
            try {
                File dir = new File(ctx.getCacheDir(), "updates");
                if (!dir.exists() && !dir.mkdirs()) throw new Exception("폴더를 만들 수 없어요.");
                for (File old : dir.listFiles()) old.delete();
                File apk = new File(dir, "my-med-timer-" + tag + ".apk");
                download(String.format(RELEASE_URL, tag), apk);
                Uri uri = FileProvider.getUriForFile(ctx, ctx.getPackageName() + ".fileprovider", apk);
                Intent install = new Intent(Intent.ACTION_VIEW);
                install.setDataAndType(uri, "application/vnd.android.package-archive");
                install.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(install);
                call.resolve();
            } catch (Exception e) {
                call.reject("다운로드 실패: " + e.getMessage());
            }
        }).start();
    }

    private boolean canRequestInstalls() {
        return Build.VERSION.SDK_INT < Build.VERSION_CODES.O || getContext().getPackageManager().canRequestPackageInstalls();
    }

    // GitHub는 다른 https 주소로 넘겨주므로 리디렉션을 따라간다 (https만 허용)
    private static void download(String url, File out) throws Exception {
        for (int hop = 0; hop < 5; hop++) {
            URL u = new URL(url);
            if (!"https".equals(u.getProtocol())) throw new Exception("https가 아니에요.");
            HttpURLConnection con = (HttpURLConnection) u.openConnection();
            con.setInstanceFollowRedirects(false);
            con.setConnectTimeout(15000);
            con.setReadTimeout(60000);
            int code = con.getResponseCode();
            if (code >= 300 && code < 400) {
                url = con.getHeaderField("Location");
                con.disconnect();
                if (url == null) throw new Exception("리디렉션 주소가 없어요.");
                continue;
            }
            if (code != 200) throw new Exception("HTTP " + code);
            try (InputStream in = con.getInputStream(); OutputStream os = new FileOutputStream(out)) {
                byte[] buf = new byte[64 * 1024];
                int n;
                while ((n = in.read(buf)) > 0) os.write(buf, 0, n);
            } finally {
                con.disconnect();
            }
            return;
        }
        throw new Exception("리디렉션이 너무 많아요.");
    }
}
