// 안드로이드 앱(Capacitor)에서만 쓰는 기능: 폰 시스템 알람 예약, 홈 화면 위젯 갱신.
// 웹 주소 버전에서는 isNative가 false라서 아무것도 하지 않는다.
// 번들러 없이 쓰기 때문에 @capacitor/core 대신 네이티브 브리지(Capacitor.nativePromise)를 직접 호출한다.
const cap = globalThis.Capacitor;
export const isNative = Boolean(cap?.isNativePlatform?.());
const plugin = (name) => new Proxy({}, { get: (_, method) => (options = {}) => cap.nativePromise(name, method, options) });
const LN = isNative ? plugin("LocalNotifications") : null;
const Widget = isNative ? plugin("WidgetBridge") : null;
const CHANNEL = "med-alerts";

export async function nativeSetup() {
  if (!LN) return;
  await LN.createChannel({
    id: CHANNEL, name: "복약·금식 알림", description: "금식 시작, 복약 가능시간 알림",
    importance: 5, visibility: 1, vibration: true,
  });
}

// { notifications: granted|denied|prompt, exactAlarm: granted|denied }
export async function nativePermissionStatus() {
  const [n, e] = await Promise.all([LN.checkPermissions(), LN.checkExactNotificationSetting()]);
  return { notifications: n.display, exactAlarm: e.exact_alarm };
}

export async function nativeRequestPermissions() {
  let s = await nativePermissionStatus();
  if (s.notifications !== "granted") {
    await LN.requestPermissions();
    s = await nativePermissionStatus();
  }
  if (s.notifications === "granted" && s.exactAlarm !== "granted") {
    await LN.changeExactNotificationSetting(); // "알람 및 리마인더" 설정 화면으로 이동
    s = await nativePermissionStatus();
  }
  return s;
}

const toNotification = (id, title, body, at) => ({
  id, title, body, channelId: CHANNEL,
  schedule: { at: new Date(at).toISOString(), allowWhileIdle: true },
});

// 예약된 알림을 모두 지우고 목록대로 다시 건다
export async function nativeSchedule(alerts) {
  const pending = await LN.getPending();
  if (pending.notifications?.length) {
    await LN.cancel({ notifications: pending.notifications.map((n) => ({ id: n.id })) });
  }
  const list = alerts.slice(0, 50).map((a, i) => toNotification(i + 1, a.title, a.body, a.at));
  if (list.length) await LN.schedule({ notifications: list });
  return list.length;
}

export async function nativeNotifyNow(title, body) {
  await LN.schedule({ notifications: [toNotification(900 + Math.floor(Math.random() * 99), title, body, Date.now() + 1000)] });
}

// 홈 화면 위젯에 다음 일정을 넘긴다
export async function nativeUpdateWidget(payload) {
  if (!Widget) return;
  await Widget.update(payload);
}

// 설치된 앱 버전 { versionName, versionCode }
export async function nativeAppInfo() {
  return Widget.info();
}

// 앱 안 업데이트
const Update = isNative ? plugin("AppUpdate") : null;
export async function nativeCanInstallUpdates() {
  return (await Update.canInstall()).allowed;
}
export async function nativeOpenInstallSettings() {
  return Update.openInstallSettings();
}
export async function nativeInstallUpdate(tag) {
  return Update.downloadAndInstall({ tag });
}
export async function nativeLatestTag() {
  return (await Update.latestTag()).tag;
}
