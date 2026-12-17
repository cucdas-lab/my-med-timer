// 안드로이드 앱(Capacitor)에서만 쓰는 기능: 폰 시스템 알람으로 알림 예약.
// 웹 주소 버전에서는 isNative가 false라서 아무것도 하지 않는다.
const cap = globalThis.Capacitor;
export const isNative = Boolean(cap?.isNativePlatform?.());
const LN = isNative ? cap.Plugins.LocalNotifications : null;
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

// 예약된 알림을 모두 지우고 목록대로 다시 건다
export async function nativeSchedule(alerts) {
  const pending = await LN.getPending();
  if (pending.notifications.length) {
    await LN.cancel({ notifications: pending.notifications.map((n) => ({ id: n.id })) });
  }
  const list = alerts.slice(0, 50).map((a, i) => ({
    id: i + 1,
    title: a.title,
    body: a.body,
    channelId: CHANNEL,
    schedule: { at: new Date(a.at), allowWhileIdle: true },
  }));
  if (list.length) await LN.schedule({ notifications: list });
  return list.length;
}

export async function nativeNotifyNow(title, body) {
  await LN.schedule({
    notifications: [{ id: 900 + Math.floor(Math.random() * 99), title, body, channelId: CHANNEL, schedule: { at: new Date(Date.now() + 1000), allowWhileIdle: true } }],
  });
}
