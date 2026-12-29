import {
  recordDose, applyMissedCycles, adjustTarget, editDoseTime,
  scheduleFor, upcomingAlerts, STATUS, deviationText, dismissTimingNotice, isTargetChangeNotice, doseInputCheck, targetInputCheck, ALERT_KINDS, widgetPayload, isNewerVersion, countdownFor, COUNT_MODES, statusFor,
  restFor, cycleHistory, historyGroups, setRegimen, regimenPreview, MAX_ON_WEEKS, MAX_OFF_WEEKS,
  setConditions, conditionsCheck, conditionAlerts, conditionRange, defaultConditions,
} from "./logic.js";
import { loadState, saveState, loadAlertSettings, saveAlertSettings } from "./storage.js";
import { isNative, nativeSetup, nativePermissionStatus, nativeRequestPermissions, nativeSchedule, nativeNotifyNow, nativeUpdateWidget, nativeAppInfo,
  nativeCanInstallUpdates, nativeOpenInstallSettings, nativeInstallUpdate, nativeLatestTag } from "./native.js";

const $ = (id) => document.getElementById(id);
const fmt = (v) => v ? new Date(v).toLocaleString("ko-KR", { month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit" }) : "-";
const fmtTime = (v) => v ? new Date(v).toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit", hour12: false }) : "-";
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
  if (nowSkips > hadSkips) notify("복약 가능시간 종료", "다음 복약 가능시간 전까지 복약 금지예요. 이번 주기는 미복약으로 기록됐어요. 다음 복약은 처방 지침을 확인하세요.");
  if (state.timingNotice && state.timingNotice.createdAt !== prevNotice) {
    const t = timingNoticeText(state.timingNotice);
    notify("금식시간이 바뀌었어요", t.join("\n"));
  }
  render();
  rescheduleAlerts();
}

// 바뀐 금식시간 안내 문구: 목표시간을 바꾼 경우, 또는 목표와 다른 시간에 복약한 경우 (실제 복약시간 기준)
function timingNoticeText(n) {
  if (isTargetChangeNotice(n)) {
    const sameDay = new Date(n.fromTargetTime).toDateString() === new Date(n.targetTime).toDateString();
    return [
      n.kind === "target_reset"
        ? "목표 복약시간을 기본 계산으로 되돌려서 금식시간도 조정됐어요."
        : "목표 복약시간을 조정해서 금식시간도 조정됐어요.",
      `목표: ${fmt(n.fromTargetTime)} → ${sameDay ? fmtTime(n.targetTime) : fmt(n.targetTime)}`,
      `복약 전 금식: ${fmt(n.fastingStart)}부터`,
    ];
  }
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
  else if (renderedDay !== new Date().toDateString()) render(); // 날짜가 바뀌면 "오늘"과 휴약기 표시도 갱신
  else renderCountdown();
}
let renderedDay = "";

function render() {
  renderedDay = new Date().toDateString();
  const s = scheduleFor(state);
  $("target").textContent = fmt(s.finalTargetDoseTime);
  $("adjBadge").hidden = !s.isAdjusted;
  $("fastStart").textContent = fmt(s.fastingStart);
  $("window").textContent = s.windowStart ? `${fmt(s.windowStart)} ~ ${fmtTime(s.windowEnd)}` : "-";
  $("basis").textContent = state.nextTargetBaseTime
    ? `${state.previousCycleStatus === STATUS.SKIPPED ? "건너뛴 목표" : "마지막 복약"} ` +
      `${fmt(state.nextTargetBaseTime)} + ${state.nextCycleIntervalHours}시간` +
      (state.restGap ? `, 휴약기 ${restFor(state).days}일 뒤로` : "") +
      (s.isAdjusted ? ` (기본값 ${fmt(state.defaultTargetDoseTime)})` : "")
    : "첫 복약을 기록하거나 목표시간을 정해주세요";
  const rest = restFor(state);
  $("skipNotice").hidden = state.previousCycleStatus !== STATUS.SKIPPED || Boolean(rest && Date.now() >= rest.start);
  $("timingNotice").hidden = !state.timingNotice;
  if (state.timingNotice) {
    $("timingNoticeText").innerHTML = "";
    timingNoticeText(state.timingNotice).forEach((t) => { const d = document.createElement("div"); d.textContent = t; $("timingNoticeText").append(d); });
  }
  $("adjustAt").value = toInput(s.finalTargetDoseTime);

  renderHistory();
  renderChart();
  renderCountdown();
}

// 복약 기록: 최근 3일은 항상 보이고, 그 아래는 사이클별로 접어 둔다. 시간순(최근이 위)
const openGroups = new Set();
function historyRow({ entry: c, dose, label, rest: r }) {
  const li = document.createElement("li");
  const md = (d) => `${d.getMonth() + 1}월 ${d.getDate()}일`;
  if (r) {
    li.className = "rest-row";
    const from = new Date(r.start), to = new Date(r.lastDay);
    li.innerHTML = `<span><span class="cd rest">C${r.cycle} 휴약</span>${md(from)} ~ ${from.getMonth() === to.getMonth() ? `${to.getDate()}일` : md(to)}</span><span>${r.days}일</span>`;
    return li;
  }
  const dayLabel = (t) => { const d = new Date(t); return d.toDateString() === new Date().toDateString() ? `오늘 · ${md(d)}` : md(d); };
  const when = document.createElement("span");
  when.className = "when";
  const right = document.createElement("span");
  right.className = "right";
  const resting = label?.phase === "rest";
  if (c.status === STATUS.TAKEN && dose) {
    when.textContent = dayLabel(dose.time);
    right.innerHTML = `<span class="time">${fmtTime(dose.time)}</span><span class="${resting ? "rest-tag" : "ok"}">${resting ? "휴약기 복약" : dose.editedFrom ? "수정됨" : "완료"}</span>`;
    const b = document.createElement("button");
    b.className = "small edit"; b.textContent = "수정";
    b.onclick = () => openEdit(dose);
    right.append(b);
  } else {
    when.textContent = dayLabel(c.targetTime);
    right.innerHTML = `<span class="miss">미복약</span><span class="muted">목표 ${fmtTime(c.targetTime)}</span>`;
  }
  // 사이클을 쓰면 날짜 앞에 "C1 D3"를 붙인다
  if (label) {
    const cd = document.createElement("span");
    cd.className = `cd ${resting ? "rest" : ""}`;
    cd.textContent = label.text;
    when.prepend(cd);
  }
  li.append(when, right);
  return li;
}
function renderHistory() {
  const { recent, groups } = historyGroups(state);
  $("history").replaceChildren(...recent.map(historyRow));
  if (!recent.length) $("history").innerHTML = `<li class="muted">${groups.length ? "최근 3일 기록이 없어요" : "아직 기록이 없어요"}</li>`;
  const md = (t) => { const d = new Date(t); return `${d.getMonth() + 1}/${d.getDate()}`; };
  $("historyGroups").replaceChildren(...groups.map((g) => {
    const el = document.createElement("details");
    el.className = "group";
    el.open = openGroups.has(g.key);
    el.ontoggle = () => { if (el.open) openGroups.add(g.key); else openGroups.delete(g.key); };
    const range = g.start ? `${md(g.start)} ~ ${g.ongoing ? "진행 중" : md(g.lastDay)}` : g.key === "old" || g.key === 0 ? "" : "첫 복약 전";
    el.innerHTML = `<summary><span class="gt">${g.title}</span><span class="gd">${range}</span><span class="gn">복약 ${g.taken} · 미복약 ${g.missed}</span></summary><ul class="list"></ul>`;
    el.querySelector("ul").append(...g.rows.map(historyRow));
    return el;
  }));
}

// 복약 기록 그래프: 최근 14일 실제 복약 시각 (점과 선, 빈 날은 끊김), 날짜별 목표 시각 (노란 점선), 미복약 (빈 원)
const CHART_DAYS = 14;
function renderChart() {
  const el = $("doseChart");
  const dayKey = (d) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  const minutes = (d) => d.getHours() * 60 + d.getMinutes();
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const days = [...Array(CHART_DAYS)].map((_, i) => new Date(today.getTime() - (CHART_DAYS - 1 - i) * 86400e3));
  const index = Object.fromEntries(days.map((d, i) => [dayKey(d), i]));
  const doseById = Object.fromEntries(state.doses.map((d) => [d.id, d]));
  const taken = {}, targets = {}, skipped = [];
  for (const c of state.cycles) {
    if (c.voided) continue;
    const dose = c.doseId && doseById[c.doseId];
    if (c.targetTime) {
      const tt = new Date(c.targetTime), ti = index[dayKey(tt)];
      if (ti !== undefined) targets[ti] = minutes(tt);
    }
    if (dose) {
      const t = new Date(dose.time), i = index[dayKey(t)];
      if (i !== undefined && (taken[i] === undefined || t > taken[i].t)) taken[i] = { m: minutes(t), t, target: c.targetTime ? new Date(c.targetTime) : null };
    } else if (c.targetTime) {
      const t = new Date(c.targetTime), i = index[dayKey(t)];
      if (i !== undefined) skipped.push({ i, m: minutes(t), t });
    }
  }
  const values = [...Object.values(taken).map((p) => p.m), ...Object.values(targets), ...skipped.map((p) => p.m)];
  if (!values.length) { el.innerHTML = ""; el.hidden = true; return; }
  el.hidden = false;
  let lo = Math.floor((Math.min(...values) - 30) / 30) * 30, hi = Math.ceil((Math.max(...values) + 30) / 30) * 30;
  if (hi - lo < 120) { const mid = (hi + lo) / 2; lo = mid - 60; hi = mid + 60; }
  lo = Math.max(0, lo); hi = Math.min(1440, hi);
  const W = 340, H = 190, L = 40, R = 10, T = 10, B = 24;
  const x = (i) => L + (i + 0.5) * (W - L - R) / CHART_DAYS;
  // 늦은 시각이 위로 가도록 (위에서 아래로 내림차순)
  const y = (m) => T + (hi - m) / (hi - lo) * (H - T - B);
  const span = hi - lo;
  const step = span > 720 ? 180 : span > 360 ? 120 : span > 180 ? 60 : span > 90 ? 30 : 15;
  const hm = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  let svg = "";
  // 휴약기 구간
  for (const r of cycleHistory(state).rests) {
    const inRest = days.map((d, i) => [d.getTime(), i]).filter(([t]) => t >= r.start && t <= r.lastDay).map(([, i]) => i);
    if (!inRest.length) continue;
    const w = (W - L - R) / CHART_DAYS, x0 = L + inRest[0] * w, x1 = L + (inRest.at(-1) + 1) * w;
    svg += `<rect x="${x0}" y="${T}" width="${x1 - x0}" height="${H - T - B}" class="rest-band"/>`;
    if (inRest.length > 1) svg += `<text x="${(x0 + x1) / 2}" y="${T + 12}" class="rest-text" text-anchor="middle">휴약기</text>`;
  }
  for (let m = Math.ceil(lo / step) * step; m <= hi; m += step) {
    svg += `<line x1="${L}" x2="${W - R}" y1="${y(m)}" y2="${y(m)}" class="grid"/>`;
    svg += `<text x="${L - 6}" y="${y(m) + 3.5}" class="axis" text-anchor="end">${hm(m)}</text>`;
  }
  days.forEach((d, i) => {
    if (i % 2 === (CHART_DAYS - 1) % 2) {
      const label = i === CHART_DAYS - 1 ? "오늘" : i === 1 || d.getDate() === 1 ? `${d.getMonth() + 1}/${d.getDate()}` : d.getDate();
      svg += `<text x="${x(i)}" y="${H - 6}" class="axis" text-anchor="middle">${label}</text>`;
    }
  });
  // 연속된 날끼리만 선으로 잇는다 (빈 날은 끊김)
  const path = (pts) => {
    let d = "", prev = null;
    for (const [i, m] of pts) { d += `${prev !== null && i === prev + 1 ? "L" : "M"}${x(i).toFixed(1)},${y(m).toFixed(1)} `; prev = i; }
    return d;
  };
  const tpts = Object.keys(targets).map(Number).sort((a, b) => a - b).map((i) => [i, targets[i]]);
  if (tpts.length) svg += `<path d="${path(tpts)}" class="target-line"/>`;
  tpts.filter(([i]) => !tpts.some(([j]) => j === i - 1 || j === i + 1)).forEach(([i, m]) => {
    svg += `<line x1="${x(i) - 8}" x2="${x(i) + 8}" y1="${y(m)}" y2="${y(m)}" class="target-line"/>`;
  });
  const dpts = Object.keys(taken).map(Number).sort((a, b) => a - b).map((i) => [i, taken[i].m]);
  if (dpts.length) svg += `<path d="${path(dpts)}" class="dose-line"/>`;
  const fmtMD = (t) => `${t.getMonth() + 1}/${t.getDate()}`;
  for (const [i] of dpts) {
    const p = taken[i];
    const tip = `${fmtMD(p.t)} ${fmtTime(p.t)} 복약${p.target ? ` · 목표 ${fmtTime(p.target)}` : ""}`;
    svg += `<g class="hit" data-tip="${tip}"><circle cx="${x(i)}" cy="${y(p.m)}" r="12" fill="transparent"/><circle cx="${x(i)}" cy="${y(p.m)}" r="4.5" class="taken-dot"/></g>`;
  }
  for (const p of skipped) {
    svg += `<g class="hit" data-tip="${fmtMD(p.t)} 미복약 · 목표 ${fmtTime(p.t)}"><circle cx="${x(p.i)}" cy="${y(p.m)}" r="12" fill="transparent"/><circle cx="${x(p.i)}" cy="${y(p.m)}" r="4.5" class="skipped-dot"/></g>`;
  }
  el.innerHTML = `<div class="chart-title">실제 복약 시간 · 최근 ${CHART_DAYS}일</div>` +
    `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="최근 ${CHART_DAYS}일 실제 복약 시간">${svg}</svg>` +
    `<div class="chart-foot"><span><i class="dash"></i>목표 복약시간</span><span><i class="ring"></i>미복약 · 빈 날은 기록 없음</span></div>` +
    `<div id="chartTip" class="chart-tip">점을 누르면 시각이 보여요</div>`;
  el.querySelectorAll(".hit").forEach((g) => { g.onclick = () => { $("chartTip").textContent = g.dataset.tip; }; });
}

// 위쪽 타이머 카드: 남은 시간 큰 숫자, 막대 (복약 전 금식, 목표, 복약 후 금식, 지금)
function bigDuration(ms, byDay = false) {
  const m = Math.max(0, Math.ceil(ms / 60000));
  const h = Math.floor(m / 60), r = m % 60;
  const days = Math.floor(h / 24);
  const part = (n, u) => `<span class="num">${n}</span><span class="unit">${u}</span>`;
  if (byDay && days) return part(days, "일") + (h % 24 ? part(h % 24, "시간") : "");
  return h ? part(h, "시간") + (r ? part(r, "분") : "") : part(r, "분");
}
const COUNT_MODE_KEY = "myMedTimer.countMode";
let countMode = localStorage.getItem(COUNT_MODE_KEY) || "auto";
const COUNT_CAPTION = { fast: "에 금식 시작", windowStart: "부터 복약 가능", windowEnd: "까지 복약 가능", dose: " 복약", post: "에 금식 종료" };
function renderCountModes() {
  const el = $("countModes");
  el.hidden = false;
  el.innerHTML = COUNT_MODES.map(([k, label]) => `<button type="button" data-mode="${k}" class="${k === countMode ? "on" : ""}">${label}</button>`).join("");
  el.querySelectorAll("button").forEach((b) => {
    b.onclick = () => {
      countMode = b.dataset.mode;
      localStorage.setItem(COUNT_MODE_KEY, countMode);
      renderHero();
      if (isNative) nativeUpdateWidget({ ...widgetPayload(state), countMode }).catch((e) => console.warn("위젯 갱신 실패", e));
    };
  });
}
const STATUS_PILL = { wait: "", pre: "fasting", late: "window", post: "post", rest: "rest", prep: "", miss: "warn", end: "" };
const AFTER = `<span class="unit">후</span>`, UNTIL = `<span class="unit">까지</span>`;
function renderHero() {
  const now = Date.now();
  const H = 3600e3;
  const cond = state.conditions, PRE = cond.fastBeforeHours * H, POST = cond.fastAfterHours * H;
  const s = scheduleFor(state);
  const t = (v) => (v ? new Date(v).getTime() : null);
  // 다음 복약 가능시간이 열리면 "복약 금지" 문장은 사라진다
  $("noDose").hidden = !(s.windowStart && now < t(s.windowStart));
  const last = t(state.lastActualDoseTime);
  let v = null;
  if (last && now < last + POST) {
    const dose = state.doses.find((d) => d.time === state.lastActualDoseTime);
    const cyc = dose && state.cycles.find((c) => c.doseId === dose.id && !c.voided);
    const pre = (t(cyc?.targetTime) ?? last) - PRE;
    const tg = t(cyc?.targetTime);
    v = { pre, mark: last, post: last + POST, taken: true, win: cyc?.windowStart ? [t(cyc.windowStart), t(cyc.windowEnd)] : tg ? [tg - cond.windowBeforeHours * H, tg + cond.windowAfterHours * H] : null,
      markLabel: `${fmtTime(last)} 복약` };
  } else if (s.finalTargetDoseTime) {
    const target = t(s.finalTargetDoseTime), pre = t(s.fastingStart), we = t(s.windowEnd);
    v = { pre, mark: target, post: target + POST, taken: false, rest: restFor(state), win: [t(s.windowStart), we], markLabel: `${fmtTime(target)} 목표` };
  }
  if (!v) {
    $("heroTitle").textContent = "다음 목표 복약시간";
    $("heroBig").innerHTML = "-";
    $("countModes").hidden = true; $("cycleBar").hidden = true;
    $("heroCaption").textContent = "첫 복약을 기록하거나 목표 복약시간을 설정해 주세요";
    $("phasePill").textContent = "기록 없음"; $("phasePill").className = "pill";
    $("timeline").hidden = true; $("timelineLegend").hidden = true;
    return;
  }
  // 큰 숫자: 자동(금식 시작 → 복약 → 금식 종료) 또는 고른 항목
  const c = countdownFor({ fastingStart: v.pre, windowStart: v.win?.[0] ?? null, windowEnd: v.win?.[1] ?? null,
    target: v.mark, postEnd: v.post, taken: v.taken, rest: v.rest }, now, countMode);
  $("heroTitle").textContent = c ? c.title : "복약 기록";
  $("heroBig").innerHTML = c ? bigDuration(c.at - now, c.key === "cycle") + (c.suffix === "까지" ? UNTIL : AFTER) : "-";
  $("heroCaption").innerHTML = c ? `<b>${fmtTime(c.at)}</b>${COUNT_CAPTION[c.key]}` : "";
  const resting = c?.key === "cycle";
  if (resting) $("heroCaption").innerHTML = `<b>${fmt(c.at)}</b> C${v.rest.nextCycle} D1 복약`;
  if (resting) $("countModes").hidden = true; else renderCountModes();
  // 오른쪽 위 상태 (위젯과 같은 문구)
  const st = statusFor({ target: v.mark, fastingStart: v.pre, windowEnd: v.win?.[1] ?? null, postEnd: v.post, taken: v.taken, rest: v.rest,
    afterSkip: state.previousCycleStatus === STATUS.SKIPPED }, now);
  $("phasePill").textContent = st.label;
  $("phasePill").className = `pill ${STATUS_PILL[st.key]}`;
  $("cycleBar").hidden = !resting;
  if (resting) { renderCycleBar(v.rest, now); $("timeline").hidden = true; $("timelineLegend").hidden = true; return; }
  // 복약 가능시간(투명한 노란 띠)까지 다 보이도록 범위를 잡는다
  const start = Math.min(v.pre, v.win?.[0] ?? v.pre) - 30 * 60e3, end = Math.max(v.post, v.win?.[1] ?? v.post) + 30 * 60e3;
  const pct = (ms) => Math.min(100, Math.max(0, ((ms - start) / (end - start)) * 100));
  const nowLabel = `${now < start ? "◀ " : ""}지금 ${fmtTime(now)}${now > end ? " ▶" : ""}`;
  const clampPct = (p) => Math.min(88, Math.max(12, p));
  $("timeline").innerHTML =
    (v.win ? `<div class="win" style="left:${pct(v.win[0])}%;width:${pct(v.win[1]) - pct(v.win[0])}%"></div>` : "") +
    `<div class="track"><div class="seg pre" style="left:${pct(v.pre)}%;width:${pct(v.mark) - pct(v.pre)}%"></div>` +
    `<div class="seg post${v.taken ? "" : " planned"}" style="left:${pct(v.mark)}%;width:${pct(v.post) - pct(v.mark)}%"></div></div>` +
    `<div class="now" style="left:${pct(now)}%"></div><div class="mark" style="left:${pct(v.mark)}%"></div>` +
    `<span class="tl nowl" style="left:${clampPct(pct(now))}%">${nowLabel}</span>` +
    `<span class="tl" style="left:${clampPct(pct(v.pre))}%">${fmtTime(v.pre)}</span>` +
    `<span class="tl markl" style="left:${clampPct(pct(v.mark))}%">${v.markLabel}</span>` +
    (() => {
      // 끝 글자: 복약 가능시간 끝 (없으면 복약 후 금식 끝). 목표 글자와 겹치면 생략
      const endMs = v.win ? v.win[1] : v.post;
      return Math.abs(pct(endMs) - pct(v.mark)) < 22 ? "" : `<span class="tl${v.win ? " winl" : ""}" style="left:${clampPct(pct(endMs))}%">${fmtTime(endMs)}</span>`;
    })();
  $("timeline").hidden = false; $("timelineLegend").hidden = false;
  $("winLegend").hidden = !v.win;
  if (v.win) $("winLegend").innerHTML = `<i class="dot win"></i>복약 가능 ${fmtTime(v.win[0])}–${fmtTime(v.win[1])}`;
}

// 휴약기: 이번 사이클 전체(복약 + 휴약) 막대와 오늘 일차
function renderCycleBar(r, now) {
  const DAY = 86400e3, md = (t) => new Date(t).toLocaleDateString("ko-KR", { month: "numeric", day: "numeric" }).replace(/\. /, "/").replace(/\.$/, "");
  const pct = Math.min(100, ((now - r.cycleStart) / (r.end - r.cycleStart)) * 100);
  const on = (r.onDays / (r.onDays + r.days)) * 100;
  $("cycleBar").innerHTML =
    `<div class="cycle-strip"><div class="bar"><div class="on" style="width:${on}%"></div><div class="off" style="width:${100 - on}%"></div></div>` +
    `<div class="n" style="left:${pct}%"></div><span class="nl" style="left:${Math.min(88, Math.max(12, pct))}%">지금 C${r.cycle} D${Math.floor((now - r.cycleStart) / DAY) + 1}</span></div>` +
    `<div class="cycle-ends"><span>복약 ${md(r.cycleStart)}–${md(r.start - DAY / 2)}</span><span class="off">휴약 ${md(r.start)}–${md(r.end - DAY / 2)}</span></div>` +
    `<div class="muted cycle-preview">복약 준비 시작: ${fmt(r.prepStart)}</div>`;
}

function renderCountdown() {
  renderHero();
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
    nativeUpdateWidget({ ...widgetPayload(state), countMode }).catch((e) => console.warn("위젯 갱신 실패", e));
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
// 복약 조건 설정: 고정(잠금) 중에는 값만 보여주고, 고정을 풀어야 바꿀 수 있다
const COND_FIELDS = [["condInterval", "intervalHours", ""], ["condWindow", "windowBeforeHours", "-"], ["condWindow", "windowAfterHours", "+"],
  ["condFastBefore", "fastBeforeHours", "-"], ["condFastAfter", "fastAfterHours", "+"]];
const condForm = () => Object.fromEntries(COND_FIELDS.map(([, k]) => [k, Number($(`cond_${k}`).value)]));
const condHours = (sign, n) => `${n ? sign : ""}${n}시간`;
function renderConditions(values = state.conditions) {
  const locked = state.conditions.locked;
  $("condLock").checked = locked;
  $("condLockText").textContent = locked ? "🔒 조건 고정" : "조건 고정";
  $("condLockHelp").textContent = locked ? "고정 중에는 값을 바꿀 수 없어요" : "켜면 지금 고른 값으로 저장하고 잠가요";
  $("condButtons").hidden = locked;
  if (locked) {
    $("condInterval").textContent = `${values.intervalHours}시간`;
    $("condWindow").textContent = `${condHours("-", values.windowBeforeHours)} ~ ${condHours("+", values.windowAfterHours)}`;
    $("condFastBefore").textContent = values.fastBeforeHours ? `-${values.fastBeforeHours}시간부터` : "없음";
    $("condFastAfter").textContent = values.fastAfterHours ? `+${values.fastAfterHours}시간까지` : "없음";
  } else {
    COND_FIELDS.forEach(([box]) => { $(box).innerHTML = ""; });
    COND_FIELDS.forEach(([box, k, sign]) => {
      const sel = document.createElement("select"), [min, max] = conditionRange(k);
      sel.id = `cond_${k}`;
      for (let n = min; n <= max; n++) sel.add(new Option(condHours(sign, n), n));
      sel.value = String(values[k]);
      sel.onchange = () => renderConditionAlerts(condForm());
      $(box).append(sel);
    });
  }
  renderConditionAlerts(values);
}
// 이 조건이면 언제 알림이 울리는지 (알림 설정에서 끈 것은 빠진다)
function renderConditionAlerts(values) {
  const target = state.finalTargetDoseTime ?? new Date().setHours(9, 0, 0, 0);
  const rows = conditionAlerts(values, alertSettings, target).map((a) =>
    `<b>${fmtTime(a.at)}</b> ${a.title}${a.together ? " · 복약 가능시간 시작" : ""}${a.key === "postFastEnd" ? ` (${fmtTime(target)} 복약 시)` : ""}`);
  $("condAlerts").innerHTML = `목표 ${fmtTime(target)}일 때 알림<br>` + (rows.length ? rows.join("<br>") : "켜진 알림이 없어요");
}
function saveConditions() {
  const next = { ...condForm(), locked: true };
  if (!confirmInput(conditionsCheck(state, next))) return false;
  commit(applyMissedCycles(setConditions(state, next)));
  renderConditions();
  return true;
}
$("condSettings").ontoggle = () => { if ($("condSettings").open) renderConditions(); };
$("condLock").onchange = () => {
  if ($("condLock").checked) { if (!saveConditions()) $("condLock").checked = false; return; }
  if (confirm("고정을 풀까요? 값을 바꾸면 다음 일정과 알림이 새 값으로 다시 계산돼요.")) commit(setConditions(state, { ...state.conditions, locked: false }));
  renderConditions();
};
$("condReset").onclick = () => renderConditions({ ...defaultConditions(), locked: false });
$("condSave").onclick = saveConditions;
// 복약 사이클 설정: 저장을 눌러야 적용된다
const DATE = (t) => new Date(t).toLocaleDateString("ko-KR", { month: "numeric", day: "numeric", weekday: "short" });
const cycleForm = () => ({ enabled: $("cycleOn").checked, onWeeks: Number($("cycleOnWeeks").value), offWeeks: Number($("cycleOffWeeks").value), startDate: $("cycleStart").value || null });
function renderCyclePreview() {
  const f = cycleForm(), p = f.enabled ? regimenPreview(f) : null;
  $("cyclePreview").innerHTML = !f.enabled ? "사이클을 쓰지 않으면 휴약기 없이 복약 간격대로 계산해요."
    : !p ? "C1 D1 날짜를 입력해 주세요."
    : `C1 복약 ${DATE(p.onStart)} ~ ${DATE(p.onEnd)}<br>C1 휴약 ${DATE(p.offStart)} ~ ${DATE(p.offEnd)}<br>C2 D1 ${DATE(p.next)}`;
}
function renderCycleSettings() {
  const options = (max) => [...Array(max)].map((_, i) => `<option value="${i + 1}">${i + 1}주</option>`).join("");
  $("cycleOnWeeks").innerHTML = options(MAX_ON_WEEKS);
  $("cycleOffWeeks").innerHTML = options(MAX_OFF_WEEKS);
  const r = state.regimen;
  $("cycleOn").checked = r.enabled;
  $("cycleOnWeeks").value = String(r.onWeeks);
  $("cycleOffWeeks").value = String(r.offWeeks);
  // 처음에는 가장 오래된 복약일(없으면 오늘)을 채워 둔다
  const first = state.doses.reduce((a, d) => (a == null || d.time < a ? d.time : a), null);
  $("cycleStart").value = r.startDate ?? toInput(first).slice(0, 10);
  renderCyclePreview();
}
["cycleOn", "cycleOnWeeks", "cycleOffWeeks", "cycleStart"].forEach((id) => { $(id).onchange = renderCyclePreview; });
$("cycleSettings").ontoggle = () => { if ($("cycleSettings").open) renderCycleSettings(); };
$("cycleSave").onclick = () => {
  const f = cycleForm();
  if (f.enabled && !regimenPreview(f)) return alert("C1 D1 날짜를 입력해 주세요.");
  const rest = restFor(state);
  if (rest && Date.now() >= rest.start && !f.enabled &&
    !confirm("지금은 휴약기예요. 사이클을 끄면 지난 휴약기 날짜가 미복약으로 기록되고 휴약기 없이 복약 간격대로 계산해요.\n\n그래도 끌까요?")) return;
  commit(applyMissedCycles(setRegimen(state, f)));
  $("cycleSettings").open = false;
};
// 알림 설정: 종류별 켜기/끄기, 금식 시작 미리 알림
function renderAlertSettings() {
  $("alertToggles").innerHTML = "";
  ALERT_KINDS.forEach((k) => {
    const label = document.createElement("label");
    label.className = "row";
    const cb = document.createElement("input");
    cb.type = "checkbox"; cb.checked = alertSettings[k.key];
    cb.onchange = () => { alertSettings = { ...alertSettings, [k.key]: cb.checked }; saveAlertSettings(alertSettings); rescheduleAlerts(); if ($("condSettings").open && state.conditions.locked) renderConditions(); };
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
async function fetchLatestTag() {
  try { return await nativeLatestTag(); } catch (e) { console.warn(e); }
  const r = await fetch(RELEASES_API, { headers: { Accept: "application/vnd.github+json" } });
  if (!r.ok) throw new Error(`GitHub ${r.status}`);
  return (await r.json()).tag_name;
}
// force: 제목 옆 버전을 눌렀을 때 (간격 무시하고 확인, 결과도 보여줌)
async function checkForUpdate(current, force = false) {
  let cached = null;
  try { cached = JSON.parse(localStorage.getItem(UPDATE_KEY)); } catch {}
  let tag = cached?.tag;
  if (force || !tag || Date.now() - cached.at > 30 * 60e3) {
    try {
      tag = await fetchLatestTag();
      localStorage.setItem(UPDATE_KEY, JSON.stringify({ at: Date.now(), tag })); // 성공했을 때만 저장
    } catch (e) {
      if (force) { showUpdateInfo(`업데이트를 확인하지 못했어요 (${e?.message ?? e}). 인터넷 연결을 확인해 주세요.`); }
      return;
    }
  }
  if (force && (!tag || !isNewerVersion(tag, current))) { showUpdateInfo(`최신 버전이에요 (v${current})`); return; }
  if (!tag || !isNewerVersion(tag, current)) return;
  $("updateText").textContent = `새 버전(${tag})이 있어요 · 지금 v${current}`;
  $("updateHelp").textContent = "업데이트를 누르면 받아서 설치 화면을 열어요. 기록은 그대로 남아요.";
  $("updateNotice").hidden = false;
  $("updateBtn").hidden = false;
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

function showUpdateInfo(text) {
  $("updateText").textContent = text;
  $("updateHelp").textContent = "";
  $("updateBtn").hidden = true;
  $("updateNotice").hidden = false;
  setTimeout(() => { if ($("updateText").textContent === text) { $("updateNotice").hidden = true; $("updateBtn").hidden = false; } }, 5000);
}

// 제목 옆 버전 표시 (누르면 업데이트 확인)
if (isNative) {
  nativeAppInfo().then((i) => {
    $("version").textContent = `v${i.versionName}`;
    $("version").onclick = () => checkForUpdate(i.versionName, true);
    checkForUpdate(i.versionName);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) checkForUpdate(i.versionName); });
  })
    .catch(() => { $("version").textContent = ""; });
} else {
  $("version").textContent = "웹";
}

if (isNative) document.body.classList.add("native");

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
