import {
  recordDose, applyMissedCycles, adjustTarget, editDoseTime,
  scheduleFor, upcomingAlerts, STATUS, deviationText, dismissTimingNotice, doseInputCheck, targetInputCheck, ALERT_KINDS, widgetPayload, isNewerVersion,
} from "./logic.js";
import { loadState, saveState, loadAlertSettings, saveAlertSettings } from "./storage.js";
import { isNative, nativeSetup, nativePermissionStatus, nativeRequestPermissions, nativeSchedule, nativeNotifyNow, nativeUpdateWidget, nativeAppInfo,
  nativeCanInstallUpdates, nativeOpenInstallSettings, nativeInstallUpdate } from "./native.js";

const $ = (id) => document.getElementById(id);
const fmt = (v) => v ? new Date(v).toLocaleString("ko-KR", { month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit" }) : "-";
const fmtTime = (v) => v ? new Date(v).toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" }) : "-";
// datetime-local 입력값 <-> 시간
const toInput = (v) => { const d = new Date(v ?? Date.now()); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); };
const fromInput = (s) => (s ? new Date(s).toISOString() : null);

let state = loadState();
let alertTimers = [];
let alertSettings = loadAlertSettings();

function commit(next) {
  const hadSkips = state.cycles.filter((c) => c.status === STATUS.SKIPPED).length;
  const prevNotice = state.timingNotice?.createdAt;
  state = next;
  saveState(state);
  const nowSkips = state.cycles.filter((c) => c.status === STATUS.SKIPPED).length;
  if (nowSkips > hadSkips) notify("복약 가능시간 종료", "이번 주기는 미복약으로 기록됐어요. 다음 복약은 처방 지침을 확인하세요.");
  if (state.timingNotice && state.timingNotice.createdAt !== prevNotice) {
    const t = timingNoticeText(state.timingNotice);
    notify("금식시간이 바뀌었어요", t.join("\n"));
  }
  render();
  rescheduleAlerts();
}

// 목표와 다른 시간 복약 → 실제 복약시간 기준으로 바뀐 금식시간 안내 문구
function timingNoticeText(n) {
  const s = scheduleFor(state);
  const lines = [n.kind === "edited"
    ? `복약시간을 ${fmt(n.doseTime)}로 수정했어요. ${deviationText(n.deviationMinutes)}.`
    : `${deviationText(n.deviationMinutes)}.`];
  if (new Date(n.postDoseFastingEnd) > new Date()) lines.push(`복약 후 금식: ${fmtTime(n.postDoseFastingEnd)}까지`);
  if (s.fastingStart) lines.push(`다음 금식 시작: ${fmt(s.fastingStart)} (다음 목표 ${fmt(s.finalTargetDoseTime)})`);
  return lines;
}

function tick() {
  const next = applyMissedCycles(state);
  if (JSON.stringify(next) !== JSON.stringify(state)) commit(next);
  else renderCountdown();
}

function render() {
  const s = scheduleFor(state);
  $("target").textContent = fmt(s.finalTargetDoseTime);
  $("adjBadge").hidden = !s.isAdjusted;
  $("fastStart").textContent = fmt(s.fastingStart);
  $("window").textContent = s.windowStart ? `${fmt(s.windowStart)} ~ ${fmtTime(s.windowEnd)}` : "-";
  $("basis").textContent = state.lastActualDoseTime
    ? `마지막 복약 ${fmt(state.lastActualDoseTime)} + ${state.nextCycleIntervalHours}시간` +
      (s.isAdjusted ? ` (기본값 ${fmt(state.defaultTargetDoseTime)})` : "")
    : "첫 복약을 기록하거나 목표시간을 정해주세요";
  const pf = s.postDoseFastingEnd;
  $("postFast").textContent = pf && new Date(pf) > new Date() ? `복약 후 금식: ${fmtTime(pf)}까지` : "";
  $("skipNotice").hidden = state.previousCycleStatus !== STATUS.SKIPPED;
  $("timingNotice").hidden = !state.timingNotice;
  if (state.timingNotice) {
    $("timingNoticeText").innerHTML = "";
    timingNoticeText(state.timingNotice).forEach((t) => { const d = document.createElement("div"); d.textContent = t; $("timingNoticeText").append(d); });
  }
  $("adjustAt").value = toInput(s.finalTargetDoseTime);

  const doseById = Object.fromEntries(state.doses.map((d) => [d.id, d]));
  $("history").innerHTML = "";
  // 입력 순서가 아니라 시간순(최근이 위)으로 보여준다
  const cycleTime = (c) => new Date((c.doseId && doseById[c.doseId]?.time) || c.targetTime || c.recordedAt).getTime();
  [...state.cycles].filter((c) => !c.voided).sort((a, b) => cycleTime(b) - cycleTime(a)).forEach((c) => {
    const li = document.createElement("li");
    const dose = c.doseId && doseById[c.doseId];
    if (c.status === STATUS.TAKEN && dose) {
      li.innerHTML = `<span><span class="taken">복약</span> ${fmt(dose.time)}${dose.editedFrom ? " (수정됨)" : ""}</span>`;
      const b = document.createElement("button");
      b.className = "small"; b.textContent = "시간 수정";
      b.onclick = () => openEdit(dose);
      li.append(b);
    } else {
      li.innerHTML = `<span><span class="skipped">미복약·건너뜀</span> 목표 ${fmt(c.targetTime)}</span>`;
    }
    $("history").append(li);
  });
  if (!state.cycles.length) $("history").innerHTML = '<li class="muted">아직 기록이 없어요</li>';

  renderChart();
  renderCountdown();
}

// 복약 기록 그래프: 최근 14일, 날마다 몇 시에 복약했는지 (점), 목표 시각 (회색 짧은 선), 미복약 (빈 원)
const CHART_DAYS = 14;
function renderChart() {
  const el = $("doseChart");
  const dayKey = (d) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  const minutes = (d) => d.getHours() * 60 + d.getMinutes();
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const days = [...Array(CHART_DAYS)].map((_, i) => new Date(today.getTime() - (CHART_DAYS - 1 - i) * 86400e3));
  const index = Object.fromEntries(days.map((d, i) => [dayKey(d), i]));
  const doseById = Object.fromEntries(state.doses.map((d) => [d.id, d]));
  const pts = [];
  for (const c of state.cycles) {
    if (c.voided) continue;
    const dose = c.doseId && doseById[c.doseId];
    const t = new Date(dose ? dose.time : c.targetTime);
    if (!c.targetTime && !dose) continue;
    const i = index[dayKey(t)];
    if (i === undefined) continue;
    const target = c.targetTime ? new Date(c.targetTime) : null;
    pts.push({ i, kind: dose ? "taken" : "skipped", m: minutes(t), t, target, ti: target ? index[dayKey(target)] : undefined });
  }
  if (!pts.length) { el.innerHTML = ""; el.hidden = true; return; }
  el.hidden = false;
  const all = pts.flatMap((p) => [p.m, ...(p.target && p.ti === p.i ? [minutes(p.target)] : [])]);
  let lo = Math.floor((Math.min(...all) - 60) / 60) * 60, hi = Math.ceil((Math.max(...all) + 60) / 60) * 60;
  if (hi - lo < 240) { const mid = (hi + lo) / 2; lo = Math.max(0, mid - 120); hi = Math.min(1440, mid + 120); }
  lo = Math.max(0, lo); hi = Math.min(1440, hi);
  const W = 340, H = 170, L = 40, R = 8, T = 10, B = 24;
  const x = (i) => L + (i + 0.5) * (W - L - R) / CHART_DAYS;
  const y = (m) => T + (m - lo) / (hi - lo) * (H - T - B);
  const step = hi - lo > 480 ? 180 : hi - lo > 240 ? 120 : 60;
  let svg = "";
  for (let m = Math.ceil(lo / step) * step; m <= hi; m += step) {
    svg += `<line x1="${L}" x2="${W - R}" y1="${y(m)}" y2="${y(m)}" class="grid"/>`;
    svg += `<text x="${L - 6}" y="${y(m) + 4}" class="axis" text-anchor="end">${String(Math.floor(m / 60)).padStart(2, "0")}:00</text>`;
  }
  days.forEach((d, i) => {
    if (i % 2 === (CHART_DAYS - 1) % 2) svg += `<text x="${x(i)}" y="${H - 6}" class="axis" text-anchor="middle">${i === CHART_DAYS - 1 ? "오늘" : d.getDate()}</text>`;
  });
  const hhmm = (d) => d.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit", hour12: false });
  for (const p of pts) {
    if (p.target && p.ti === p.i) {
      svg += `<line x1="${x(p.i) - 7}" x2="${x(p.i) + 7}" y1="${y(minutes(p.target))}" y2="${y(minutes(p.target))}" class="target"/>`;
    }
    const tip = `${p.t.getMonth() + 1}/${p.t.getDate()} ${p.kind === "taken" ? `${hhmm(p.t)} 복약` : "미복약"}${p.target ? ` (목표 ${hhmm(p.target)})` : ""}`;
    svg += p.kind === "taken"
      ? `<g class="hit"><circle cx="${x(p.i)}" cy="${y(p.m)}" r="12" fill="transparent"/><circle cx="${x(p.i)}" cy="${y(p.m)}" r="5" class="taken-dot"/><title>${tip}</title></g>`
      : `<g class="hit"><circle cx="${x(p.i)}" cy="${y(p.m)}" r="12" fill="transparent"/><circle cx="${x(p.i)}" cy="${y(p.m)}" r="5" class="skipped-dot"/><title>${tip}</title></g>`;
  }
  el.innerHTML = `<div class="chart-legend"><span><i class="lg taken"></i>복약</span><span><i class="lg target"></i>목표</span><span><i class="lg skipped"></i>미복약</span></div>` +
    `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="최근 ${CHART_DAYS}일 복약 시각">${svg}</svg>` +
    `<div id="chartTip" class="muted chart-tip">점을 누르면 시각이 보여요</div>`;
  el.querySelectorAll(".hit").forEach((g) => { g.onclick = () => { $("chartTip").textContent = g.querySelector("title").textContent; }; });
}

function renderCountdown() {
  const s = scheduleFor(state);
  if (!s.finalTargetDoseTime) { $("countdown").textContent = ""; return; }
  const now = Date.now();
  const ws = new Date(s.windowStart).getTime(), we = new Date(s.windowEnd).getTime();
  const left = (t) => { const m = Math.max(0, Math.round((t - now) / 60000)); return `${Math.floor(m / 60)}시간 ${m % 60}분`; };
  $("countdown").textContent = now < ws ? `금식·복약 가능시간 시작까지 ${left(ws)}` : `지금 복약 가능시간이에요 (종료까지 ${left(we)})`;
}

// 알림: 상태가 바뀔 때마다 전부 지우고 다시 건다
async function notify(title, body) {
  if (isNative) {
    try { await nativeNotifyNow(title, body); } catch (e) { console.warn("알림 실패", e); }
    return;
  }
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  try {
    // 안드로이드 크롬은 서비스워커를 통해서만 알림을 띄울 수 있다
    const reg = navigator.serviceWorker &&
      await Promise.race([navigator.serviceWorker.ready, new Promise((r) => setTimeout(r, 3000))]);
    if (reg) await reg.showNotification(title, { body, icon: "icon.svg", tag: title });
    else new Notification(title, { body });
  } catch (e) {
    console.warn("알림 실패", e);
  }
}
function rescheduleAlerts() {
  alertTimers.forEach(clearTimeout);
  alertTimers = [];
  // 앱: 폰 시스템 알람에 예약 (앱이 꺼져도 울림). 놓쳤을 때 이어질 다음 주기까지 미리 예약한다.
  const alerts = upcomingAlerts(state, Date.now(), alertSettings, isNative ? 2 : 0);
  $("alertNext").textContent = alerts.length
    ? "다음 알림: " + alerts.slice(0, 3).map((a) => `${fmt(a.at)} ${a.title}`).join(", ")
    : "예정된 알림이 없어요";
  if (isNative) {
    nativeSchedule(alerts).catch((e) => console.warn("알림 예약 실패", e));
    nativeUpdateWidget(widgetPayload(state)).catch((e) => console.warn("위젯 갱신 실패", e));
    return;
  }
  alertTimers = alerts.map((a) => {
    const delay = new Date(a.at).getTime() - Date.now();
    return delay < 2 ** 31 ? setTimeout(() => { notify(a.title, a.body); tick(); }, delay) : null;
  });
}
// 알림 권한 상태를 버튼과 안내로 보여준다
const NOTIFY_HELP = {
  unsupported: "이 화면에서는 알림을 쓸 수 없어요. Claude나 GitHub 앱 안에서 열었다면 오른쪽 위 메뉴에서 <b>Chrome에서 열기</b>를 눌러 주세요.",
  denied: "알림이 차단돼 있어요. 크롬 주소창 왼쪽 아이콘 → <b>권한</b> → <b>알림</b>을 허용으로 바꾼 뒤 이 화면을 새로고침해 주세요.",
  default: "알림 허용 창이 뜨지 않았어요. 주소창 왼쪽 아이콘 → <b>권한</b> → <b>알림</b>을 허용해 주세요. Claude나 GitHub 앱 안에서 열었다면 <b>Chrome에서 열기</b>로 열어 주세요.",
  granted: "알림이 켜졌어요. 테스트 알림을 보냈어요.",
};
function notifyPermission() {
  if (!("Notification" in window) || !window.isSecureContext) return "unsupported";
  return Notification.permission;
}
// 앱: 알림 권한과 "알람 및 리마인더"(정확한 시간) 권한
const BATTERY_HELP = "정확히 울리게 하려면 폰 <b>설정 → 애플리케이션 → My Med Timer → 배터리</b>에서 <b>제한 없음</b>(삼성은 '최적화 안 함')으로 바꿔 주세요.";
function nativeHelp(s) {
  if (s.notifications !== "granted") return "알림이 꺼져 있어요. 폰 <b>설정 → 애플리케이션 → My Med Timer → 알림</b>을 켜 주세요.";
  if (s.exactAlarm !== "granted") return "<b>알람 및 리마인더</b> 권한이 꺼져 있어 알림이 몇 분 늦을 수 있어요. 폰 설정 → 애플리케이션 → My Med Timer에서 켜 주세요. " + BATTERY_HELP;
  return "알림이 켜졌어요. 테스트 알림을 보냈어요. " + BATTERY_HELP;
}
async function updateNativeNotifyBtn() {
  const s = await nativePermissionStatus();
  const ok = s.notifications === "granted" && s.exactAlarm === "granted";
  $("notifyBtn").hidden = ok;
  $("notifyBtn").textContent = "알림 권한 설정";
  return s;
}

function updateNotifyBtn() {
  if (isNative) { updateNativeNotifyBtn().catch(() => {}); return; }
  const p = notifyPermission();
  $("notifyBtn").hidden = p === "granted";
  $("notifyBtn").textContent = p === "denied" ? "알림 꺼짐" : "알림 켜기";
}
function showNotifyStatus(p) {
  $("notifyStatus").innerHTML = NOTIFY_HELP[p];
  $("notifyStatus").className = p === "granted" ? "notice info" : "notice";
  $("notifyStatus").hidden = false;
  if (p === "granted") setTimeout(() => { $("notifyStatus").hidden = true; }, 8000);
}

// 이상한 입력이면 경고를 보여주고 확인을 받는다. 저장해도 되면 true
function confirmInput({ errors, warnings }) {
  if (errors.length) { alert("⚠️ " + errors.join("\n\n")); return false; }
  if (!warnings.length) return true;
  return confirm("⚠️ 확인해 주세요\n\n" + warnings.map((w) => "• " + w).join("\n\n") + "\n\n그래도 저장할까요?");
}

function openEdit(dose) {
  $("editAt").value = toInput(dose.time);
  $("editDialog").returnValue = "";
  $("editDialog").showModal();
  $("editDialog").onclose = () => {
    if ($("editDialog").returnValue === "ok" && $("editAt").value) {
      const v = fromInput($("editAt").value);
      if (!confirmInput(doseInputCheck(state, v, { editingDoseId: dose.id, fmt }))) return;
      commit(applyMissedCycles(editDoseTime(state, dose.id, v)));
    }
  };
}

$("takeNow").onclick = () => {
  const v = new Date().toISOString();
  const { errors, warnings } = doseInputCheck(state, v, { fmt });
  const msg = `${fmt(v)}에 복약한 것으로 기록할까요?` + (warnings.length ? "\n\n⚠️ " + warnings.join("\n\n⚠️ ") : "");
  if (!errors.length && confirm(msg)) commit(recordDose(state, v));
};
$("takeAtBtn").onclick = () => {
  const v = fromInput($("takeAt").value);
  if (!v) return alert("복약한 날짜와 시간을 입력해 주세요.");
  if (!confirmInput(doseInputCheck(state, v, { fmt }))) return;
  commit(recordDose(state, v));
  $("takeAtDetails").open = false;
};
$("adjustBtn").onclick = () => {
  const v = fromInput($("adjustAt").value);
  if (!v) return alert("목표 날짜와 시간을 입력해 주세요.");
  if (!confirmInput(targetInputCheck(state, v, { fmt }))) return;
  commit(adjustTarget(state, v));
  $("adjustDetails").open = false;
};
$("resetAdjustBtn").onclick = () => {
  if (state.adjustedTargetDoseTime) commit(adjustTarget(state, null));
  $("adjustDetails").open = false;
};
// 알림 설정: 종류별 켜기/끄기, 금식 시작 미리 알림
function renderAlertSettings() {
  $("alertToggles").innerHTML = "";
  ALERT_KINDS.forEach((k) => {
    const label = document.createElement("label");
    label.className = "row";
    const cb = document.createElement("input");
    cb.type = "checkbox"; cb.checked = alertSettings[k.key];
    cb.onchange = () => { alertSettings = { ...alertSettings, [k.key]: cb.checked }; saveAlertSettings(alertSettings); rescheduleAlerts(); };
    label.append(k.label, cb);
    $("alertToggles").append(label);
  });
  $("preFast").value = String(alertSettings.preFastMinutes);
}
$("preFast").onchange = () => {
  alertSettings = { ...alertSettings, preFastMinutes: Number($("preFast").value) };
  saveAlertSettings(alertSettings);
  rescheduleAlerts();
};
renderAlertSettings();
$("timingNoticeClose").onclick = () => commit(dismissTimingNotice(state));
$("notifyBtn").onclick = async () => {
  if (isNative) {
    const st = await nativeRequestPermissions();
    await updateNativeNotifyBtn();
    $("notifyStatus").innerHTML = nativeHelp(st);
    $("notifyStatus").className = st.notifications === "granted" && st.exactAlarm === "granted" ? "notice info" : "notice";
    $("notifyStatus").hidden = false;
    if (st.notifications === "granted") await notify("My Med Timer", "알림이 켜졌어요. 앱이 꺼져 있어도 금식 시작과 복약 가능시간을 알려드릴게요.");
    rescheduleAlerts();
    return;
  }
  let p = notifyPermission();
  if (p === "default") {
    try { p = await Notification.requestPermission(); } catch { p = notifyPermission(); }
  }
  updateNotifyBtn();
  showNotifyStatus(p);
  if (p === "granted") {
    await notify("My Med Timer", "알림이 켜졌어요. 금식 시작과 복약 가능시간을 알려드릴게요.");
    rescheduleAlerts();
  }
};
document.addEventListener("visibilitychange", () => { if (!document.hidden) { tick(); updateNotifyBtn(); } });

// 앱 안 업데이트 확인: GitHub 최신 릴리스 번호만 확인한다 (앱을 열거나 돌아올 때, 30분에 한 번)
const UPDATE_KEY = "myMedTimer.updateCheck";
const RELEASES_API = "https://api.github.com/repos/cucdas-lab/my-med-timer/releases/latest";
async function checkForUpdate(current) {
  let cached = null;
  try { cached = JSON.parse(localStorage.getItem(UPDATE_KEY)); } catch {}
  let tag = cached?.tag;
  if (!cached || Date.now() - cached.at > 30 * 60e3) {
    try {
      const r = await fetch(RELEASES_API, { headers: { Accept: "application/vnd.github+json" } });
      if (r.ok) tag = (await r.json()).tag_name;
      localStorage.setItem(UPDATE_KEY, JSON.stringify({ at: Date.now(), tag }));
    } catch { /* 오프라인이면 다음에 */ }
  }
  if (!tag || !isNewerVersion(tag, current)) return;
  $("updateText").textContent = `새 버전(${tag})이 있어요 · 지금 v${current}`;
  $("updateHelp").textContent = "업데이트를 누르면 받아서 설치 화면을 열어요. 기록은 그대로 남아요.";
  $("updateNotice").hidden = false;
  $("updateBtn").onclick = async () => {
    if (!(await nativeCanInstallUpdates())) {
      $("updateHelp").textContent = "처음 한 번만: 다음 화면에서 'My Med Timer에서 설치 허용'을 켜고 돌아와서 업데이트를 다시 눌러 주세요.";
      await nativeOpenInstallSettings();
      return;
    }
    $("updateBtn").disabled = true;
    $("updateBtn").textContent = "받는 중...";
    try {
      await nativeInstallUpdate(tag);
      $("updateHelp").textContent = "설치 화면에서 '업데이트'(또는 '설치')를 눌러 주세요.";
    } catch (e) {
      $("updateHelp").textContent = `업데이트를 받지 못했어요: ${e?.message ?? e}. 잠시 뒤 다시 눌러 주세요.`;
    } finally {
      $("updateBtn").disabled = false;
      $("updateBtn").textContent = "업데이트";
    }
  };
}

// 제목 옆 버전 표시
if (isNative) {
  nativeAppInfo().then((i) => {
    $("version").textContent = `v${i.versionName}`;
    checkForUpdate(i.versionName);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) checkForUpdate(i.versionName); });
  })
    .catch(() => { $("version").textContent = ""; });
} else {
  $("version").textContent = "웹";
}

if (isNative) {
  // 처음 열면 알림 권한 안내를 보여준다
  nativeSetup().then(updateNativeNotifyBtn).then((st) => {
    if (st.notifications !== "granted" || st.exactAlarm !== "granted") {
      $("notifyStatus").innerHTML = "앱이 꺼져 있어도 알림을 받으려면 위의 <b>알림 권한 설정</b>을 눌러 알림과 <b>알람 및 리마인더</b>를 허용해 주세요.";
      $("notifyStatus").hidden = false;
    }
    rescheduleAlerts();
  }).catch((e) => console.warn(e));
} else if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js");
$("takeAt").value = toInput();
updateNotifyBtn();
state = applyMissedCycles(state); saveState(state);
render();
rescheduleAlerts();
setInterval(tick, 30_000);
