// My Med Timer: 복약 주기 계산 규칙 (화면, 저장소와 분리된 순수 함수)
//
// 시간은 모두 ISO 문자열(UTC)로 저장한다.
// 이 규칙은 사용자가 정한 일정 관리 규칙이며, 의학적 복약 지침이 아니다.

export const HOUR = 60 * 60 * 1000;
const MIN = 60 * 1000;

// 복약 조건 (설정에서 바꿀 수 있고, 고정하면 잠긴다). 기본값은 사용자가 정한 값.
const CONDITION_FIELDS = {
  intervalHours: [24, 24, 72], // [기본값, 최소, 최대] 다음 목표까지의 간격 (복약했으면 실제 복약시간, 건너뛰었으면 놓친 목표시간 기준)
  windowBeforeHours: [2, 0, 12], // 복약 가능시간 시작: 기본 목표 -2시간
  windowAfterHours: [4, 0, 12], // 복약 가능시간 종료: 기본 목표 +4시간
  fastBeforeHours: [2, 0, 12], // 복약 전 금식: 목표 -2시간부터
  fastAfterHours: [1, 0, 12], // 복약 후 금식: 실제 복약 +1시간까지
};
export const conditionRange = (key) => CONDITION_FIELDS[key].slice(1);
export function defaultConditions() {
  return { locked: true, ...Object.fromEntries(Object.entries(CONDITION_FIELDS).map(([k, [def]]) => [k, def])) };
}
export function normalizeConditions(raw) {
  const c = defaultConditions();
  if (!raw || typeof raw !== "object") return c;
  if (typeof raw.locked === "boolean") c.locked = raw.locked;
  for (const [k, [, min, max]] of Object.entries(CONDITION_FIELDS)) if (Number.isInteger(raw[k]) && raw[k] >= min && raw[k] <= max) c[k] = raw[k];
  return c;
}
const rulesOf = (state) => state.conditions ?? defaultConditions();

export const STATUS = { TAKEN: "taken", SKIPPED: "skipped" };

export const SCHEMA_VERSION = 1;

const iso = (ms) => new Date(ms).toISOString();
const ms = (v) => (typeof v === "number" ? v : new Date(v).getTime());
const newId = () =>
  Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

export function emptyState() {
  return {
    schemaVersion: SCHEMA_VERSION,
    doses: [], // { id, time, recordedAt }
    cycles: [], // 주기 결과 이력 (삭제하지 않음)
    lastActualDoseTime: null,
    previousCycleStatus: null,
    nextCycleIntervalHours: null,
    consecutiveSkips: 0,
    nextTargetBaseTime: null, // 다음 기본 목표를 계산하는 기준시간 (복약시간 또는 마지막으로 놓친 목표시간)
    defaultTargetDoseTime: null,
    adjustedTargetDoseTime: null,
    finalTargetDoseTime: null,
    targetAdjustmentHistory: [],
    regimen: defaultRegimen(), // 복약 사이클 설정 (예: 2주 복약 + 1주 휴약)
    conditions: defaultConditions(), // 복약 조건
    intervalAnchor: null, // 건너뛴 뒤 간격을 바꿨을 때의 계산 기준 { from, skips, time }
    restGap: null, // 다음 목표 앞에 휴약기가 있으면 그 휴약기 { cycle, cycleStart, start, end }
    timingNotice: null, // 목표와 다른 시간에 복약했거나 목표시간을 바꿨을 때, 바뀐 금식시간 안내
  };
}

// ---- 복약 사이클 (복약 주수 + 휴약 주수) ----
// 일차는 날짜 기준: 건너뛴 날도 하루로 세고, 복약 기간 다음 날부터 휴약기.
// C1 D1은 설정한 날짜, C2부터는 휴약기가 끝난 뒤 실제로 처음 복약한 날이 D1.
export const MAX_ON_WEEKS = 12, MAX_OFF_WEEKS = 8;
const DAY = 24 * HOUR;
export function defaultRegimen() {
  return { enabled: false, onWeeks: 2, offWeeks: 1, startDate: null };
}
const dayStart = (t) => new Date(t).setHours(0, 0, 0, 0);
const addDays = (t, n) => { const d = new Date(t); d.setDate(d.getDate() + n); return d.getTime(); };
const dayDiff = (a, b) => Math.round((dayStart(b) - dayStart(a)) / DAY);
// "2027-01-04" → 그날 0시 (폰 시간대). 없는 날짜면 null
function parseDate(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v ?? "");
  if (!m) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3]);
  return d.getMonth() === +m[2] - 1 && d.getDate() === +m[3] ? d.getTime() : null;
}
export function normalizeRegimen(raw) {
  const r = defaultRegimen();
  if (!raw || typeof raw !== "object") return r;
  const weeks = (v, max, def) => (Number.isInteger(v) && v >= 1 && v <= max ? v : def);
  r.onWeeks = weeks(raw.onWeeks, MAX_ON_WEEKS, r.onWeeks);
  r.offWeeks = weeks(raw.offWeeks, MAX_OFF_WEEKS, r.offWeeks);
  r.startDate = parseDate(raw.startDate) == null ? null : raw.startDate;
  r.enabled = raw.enabled === true && r.startDate != null;
  return r;
}
// 설정 화면 미리보기 (각 날짜의 0시, ms)
export function regimenPreview(raw) {
  const r = normalizeRegimen(raw), start = parseDate(r.startDate);
  if (start == null) return null;
  const on = r.onWeeks * 7, len = on + r.offWeeks * 7;
  return { onStart: start, onEnd: addDays(start, on - 1), offStart: addDays(start, on), offEnd: addDays(start, len - 1), next: addDays(start, len) };
}

// 자정 근처 복약은 실제 시각 대신 그 주기의 기본 목표 날짜로 센다 (예: D14 23:30 목표를 00:20에 복약 → D14)
function doseDayTimes(state) {
  const planned = new Map();
  for (const c of state.cycles) if (c.doseId && !c.voided && (c.dayTime ?? c.targetTime)) planned.set(c.doseId, c);
  const reach = 6 * HOUR; // 복약 가능시간이 저장되지 않은 기록에만 쓴다
  return new Map(state.doses.map((d) => {
    const t = ms(d.time), c = planned.get(d.id);
    if (!c) return [d.id, t];
    const p = ms(c.dayTime ?? c.targetTime);
    const near = c.windowStart ? t >= ms(c.windowStart) && t <= ms(c.windowEnd) : Math.abs(t - p) <= reach;
    return [d.id, near ? p : t];
  }));
}

// 사이클 시작일 목록과 날짜별 위치. 사이클을 쓰지 않으면 null
function regimenTimeline(state) {
  const r = state.regimen;
  const first = r?.enabled ? parseDate(r.startDate) : null;
  if (first == null) return null;
  const on = r.onWeeks * 7, len = on + r.offWeeks * 7;
  const doseDays = doseDayTimes(state);
  const starts = [first];
  for (const t of [...doseDays.values()].sort((a, b) => a - b)) {
    if (t >= addDays(starts.at(-1), len)) starts.push(dayStart(t));
  }
  // phase: on 복약, rest 휴약, pending 휴약이 끝났지만 다음 사이클 첫 복약 전
  const at = (t) => {
    let i = starts.length - 1;
    while (i >= 0 && starts[i] > t) i--;
    if (i < 0) return null;
    const day = dayDiff(starts[i], t) + 1;
    if (day > len) return { cycle: i + 2, day: null, phase: "pending", start: null };
    return { cycle: i + 1, day, phase: day <= on ? "on" : "rest", start: starts[i] };
  };
  return { starts, on, len, doseDays, at };
}

// 다음 일정의 기준이 되는 마지막 복약 (휴약기 중 복약은 일정에 영향을 주지 않는다)
function baseDoseTime(state, tl = regimenTimeline(state)) {
  if (!tl || !state.lastActualDoseTime) return state.lastActualDoseTime;
  let best = null;
  for (const d of state.doses) {
    if (tl.at(tl.doseDays.get(d.id))?.phase === "rest") continue;
    if (best == null || ms(d.time) > ms(best)) best = d.time;
  }
  return best ?? state.lastActualDoseTime;
}

// 휴약기 중 복약인지 (복약 가능시간 안의 복약은 해당 주기의 복약으로 본다)
function isRestDose(state, t) {
  if (regimenTimeline(state)?.at(t)?.phase !== "rest") return false;
  const w = windowFor(state);
  const inside = (a, b) => a && t >= ms(a) && t <= ms(b);
  return !inside(w.windowStart, w.windowEnd) && !autoSkipsSinceLastDose(state).some((c) => inside(c.windowStart, c.windowEnd));
}

// 다음 목표 앞의 휴약기 (ms). 없으면 null. 다음 사이클 첫 목표 24시간 전(prepStart)부터 복약 준비.
export function restFor(state) {
  const g = state.restGap;
  if (!g || !state.finalTargetDoseTime) return null;
  const start = ms(g.start), end = ms(g.end), cycleStart = ms(g.cycleStart);
  return { cycle: g.cycle, nextCycle: g.cycle + 1, cycleStart, start, end, prepStart: ms(state.finalTargetDoseTime) - DAY,
    onDays: dayDiff(cycleStart, start), days: dayDiff(start, end) };
}

// 복약 기록 표기: labels[주기 id] = { text: "C1 D3", phase }, rests = 이미 시작한 휴약기 목록
export function cycleHistory(state, now = Date.now()) {
  const tl = regimenTimeline(state);
  const labels = {}, rests = [], cycles = [];
  if (!tl) return { labels, rests, cycles };
  for (const c of state.cycles) {
    const t = c.doseId ? tl.doseDays.get(c.doseId) : c.dayTime ?? c.targetTime;
    const p = t == null ? null : tl.at(ms(t));
    if (p) labels[c.id] = { text: `C${p.cycle} ${p.day ? `D${p.day}` : "대기"}`, phase: p.phase, cycle: p.cycle };
  }
  tl.starts.forEach((s, i) => {
    cycles.push({ cycle: i + 1, start: s, lastDay: addDays(s, tl.len - 1) });
    const start = addDays(s, tl.on);
    if (start <= ms(now)) rests.push({ cycle: i + 1, start, lastDay: addDays(s, tl.len - 1), days: tl.len - tl.on });
  });
  return { labels, rests, cycles };
}

// 복약 기록 목록: recent = 오늘을 포함한 최근 3일, groups = 접어 두는 묶음 (최근 사이클이 위).
// 사이클 묶음에는 최근 3일까지 포함한 그 사이클 전체가 들어간다. 사이클을 쓰지 않으면 3일보다 오래된 것을 "이전 기록"으로 묶는다.
export const RECENT_DAYS = 3;
export function historyGroups(state, now = Date.now()) {
  const { labels, rests, cycles } = cycleHistory(state, now);
  const doses = new Map(state.doses.map((d) => [d.id, d]));
  const rows = [
    ...state.cycles.filter((c) => !c.voided).map((c) => {
      const dose = doses.get(c.doseId) ?? null;
      return { t: ms(dose?.time ?? c.targetTime ?? c.recordedAt), entry: c, dose, label: labels[c.id] ?? null, cycle: labels[c.id]?.cycle ?? 0 };
    }),
    ...rests.map((r) => ({ t: r.start, rest: r, cycle: r.cycle })),
  ].sort((a, b) => b.t - a.t);
  const cutoff = addDays(dayStart(ms(now)), 1 - RECENT_DAYS);
  const isRecent = (r) => (r.rest ? r.rest.lastDay : r.t) >= cutoff;
  const group = (key, title, list, info) => ({
    key, title, start: info?.start ?? null, lastDay: info?.lastDay ?? null, ongoing: Boolean(info && ms(now) < addDays(info.lastDay, 1)),
    taken: list.filter((r) => r.entry?.status === STATUS.TAKEN).length, missed: list.filter((r) => r.entry?.status === STATUS.SKIPPED).length, rows: list,
  });
  const groups = [];
  if (state.regimen.enabled) {
    for (const n of [...new Set(rows.map((r) => r.cycle))].sort((a, b) => b - a)) {
      groups.push(group(n, n ? `C${n}` : "C1 이전", rows.filter((r) => r.cycle === n), cycles[n - 1]));
    }
  } else {
    const old = rows.filter((r) => !isRecent(r));
    if (old.length) groups.push(group("old", "이전 기록", old));
  }
  return { recent: rows.filter(isRecent), groups };
}

// 사이클 설정 변경. 휴약기 날짜에 자동으로 생긴 미복약은 무효 처리하고(이력은 남김), 더는 휴약기가 아니면 되돌린다.
export function setRegimen(prev, regimen, now = Date.now()) {
  const state = clone(prev);
  state.regimen = normalizeRegimen(regimen);
  const tl = regimenTimeline(state);
  for (const c of state.cycles) {
    if (c.status !== STATUS.SKIPPED || !c.targetTime) continue;
    const rest = tl?.at(ms(c.dayTime ?? c.targetTime))?.phase === "rest";
    if (rest && !c.voided) { c.voided = true; c.voidedReason = "rest_period"; c.voidedAt = iso(now); }
    else if (!rest && c.voidedReason === "rest_period") { delete c.voided; delete c.voidedReason; delete c.voidedAt; }
  }
  if (state.lastActualDoseTime) {
    state.consecutiveSkips = autoSkipsSinceLastDose(state).length;
    state.previousCycleStatus = state.consecutiveSkips ? STATUS.SKIPPED : STATUS.TAKEN;
  }
  const oldDefault = state.defaultTargetDoseTime;
  recomputeTargets(state);
  if (state.defaultTargetDoseTime !== oldDefault) {
    state.timingNotice = null;
    if (state.adjustedTargetDoseTime) {
      state.targetAdjustmentHistory.push({ id: newId(), changedAt: iso(now), defaultTargetDoseTime: state.defaultTargetDoseTime,
        from: state.adjustedTargetDoseTime, to: null, reason: "cleared_by_regimen_change" });
      state.adjustedTargetDoseTime = null;
      recomputeTargets(state);
    }
  }
  return state;
}

// 복약 조건 변경. 지난 기록은 그대로 두고 다음 일정만 다시 계산한다.
export function setConditions(prev, conditions, now = Date.now()) {
  const state = clone(prev);
  state.conditions = normalizeConditions(conditions);
  if (state.conditions.intervalHours !== rulesOf(prev).intervalHours) {
    state.intervalAnchor = state.consecutiveSkips && state.nextTargetBaseTime
      ? { from: baseDoseTime(state), skips: state.consecutiveSkips, time: state.nextTargetBaseTime } : null;
  }
  recomputeTargets(state);
  if (state.adjustedTargetDoseTime && state.defaultTargetDoseTime) {
    const w = windowFor(state), t = ms(state.adjustedTargetDoseTime);
    if (t < ms(w.windowStart) || t > ms(w.windowEnd)) {
      state.targetAdjustmentHistory.push({ id: newId(), changedAt: iso(now), defaultTargetDoseTime: state.defaultTargetDoseTime,
        from: state.adjustedTargetDoseTime, to: null, reason: "cleared_by_conditions_change" });
      state.adjustedTargetDoseTime = null;
      recomputeTargets(state);
    }
  }
  const a = scheduleFor(prev), b = scheduleFor(state);
  if (a.fastingStart !== b.fastingStart || a.postDoseFastingEnd !== b.postDoseFastingEnd) state.timingNotice = null; // 이전 조건으로 만든 안내
  return state;
}

// errors는 저장을 막고, warnings는 확인을 받은 뒤 저장한다
export function conditionsCheck(state, conditions, now = Date.now()) {
  const c = normalizeConditions(conditions), errors = [], warnings = [];
  if (c.windowBeforeHours + c.windowAfterHours === 0) errors.push("복약 가능시간은 1시간 이상이어야 해요.");
  if (c.windowBeforeHours + c.windowAfterHours >= c.intervalHours) errors.push("복약 가능시간이 다음 주기와 겹쳐요. 복약 가능시간의 합을 복약 간격보다 짧게 정해 주세요.");
  if (c.fastBeforeHours + c.fastAfterHours >= c.intervalHours) errors.push("복약 후 금식이 다음 복약 전 금식과 겹쳐요. 금식시간의 합을 복약 간격보다 짧게 정해 주세요.");
  if (!errors.length) {
    const skips = (s) => applyMissedCycles(s, now).cycles.length;
    if (skips(setConditions(state, c, now)) > skips(state)) warnings.push("이 값으로 저장하면 이번 주기의 복약 가능시간이 이미 지나서 바로 미복약으로 기록돼요.");
  }
  return { errors, warnings };
}

// 설정 화면의 예시: 이 조건이면 목표 하루에 울리는 알림 (목표시간에 복약했을 때의 복약 후 금식 종료 포함)
export function conditionAlerts(conditions, settings, targetTime) {
  const t = iso(ms(targetTime));
  const state = { ...emptyState(), conditions: normalizeConditions(conditions), lastActualDoseTime: t, defaultTargetDoseTime: t, finalTargetDoseTime: t };
  return alertsForCurrentCycle(state, -Infinity, settings);
}

// 다음 기본 목표와 그 기준시간.
// 복약했으면 그 실제 복약시간, 건너뛰었으면 마지막으로 놓친 목표시간이 기준이고, 목표는 기준 + 복약 간격(기본 24시간).
// 그래서 건너뛰어도 복약하던 시각이 다음 날로 그대로 넘어간다. 휴약기에 걸리면 휴약기가 끝난 날 같은 시각으로 미룬다.
function nextTargetPlan(state) {
  const tl = regimenTimeline(state);
  const from = baseDoseTime(state, tl);
  if (!from) return null;
  // 건너뛴 뒤 간격을 바꿨으면, 그때 마지막으로 놓친 목표부터 새 간격으로 센다
  const a = state.intervalAnchor;
  const anchored = a && a.from === from && state.consecutiveSkips >= a.skips;
  let base = null, target = ms(anchored ? a.time : from), gap = null;
  for (let i = anchored ? a.skips : 0; i <= state.consecutiveSkips; i++) {
    base = target; gap = null;
    target = base + rulesOf(state).intervalHours * HOUR;
    const p = tl?.at(target);
    if (p?.phase === "rest") {
      const end = addDays(p.start, tl.len);
      gap = { cycle: p.cycle, cycleStart: iso(p.start), start: iso(addDays(p.start, tl.on)), end: iso(end) };
      while (target < end) target += DAY;
    }
  }
  return { base: iso(base), target: iso(target), gap };
}
export function nextTargetBaseFor(state) {
  return nextTargetPlan(state)?.base ?? null;
}

// 4. 다음 복약시간 계산 우선순위 1~5
function recomputeTargets(state) {
  const plan = nextTargetPlan(state);
  state.nextTargetBaseTime = plan?.base ?? null;
  state.restGap = plan?.gap ?? null;
  if (!plan) {
    state.nextCycleIntervalHours = null;
    state.defaultTargetDoseTime = null;
    state.finalTargetDoseTime = state.adjustedTargetDoseTime;
    return state;
  }
  state.nextCycleIntervalHours = rulesOf(state).intervalHours;
  state.defaultTargetDoseTime = plan.target;
  state.finalTargetDoseTime = state.adjustedTargetDoseTime ?? state.defaultTargetDoseTime;
  return state;
}

// 6. 최종 목표시간 기준 금식 및 복약 가능시간
// 복약 가능시간은 자동 계산된 기본 목표시간 기준 -2 ~ +4시간
// (= 기준시간 +22 ~ +28시간). 목표시간을 직접 바꿔도 복약 가능시간은 움직이지 않는다.
export function windowFor(state) {
  const t = state.finalTargetDoseTime;
  const def = state.defaultTargetDoseTime;
  const base = def ? ms(def) : t ? ms(t) : null;
  if (base == null) return { windowStart: null, windowEnd: null };
  return {
    windowStart: iso(base - rulesOf(state).windowBeforeHours * HOUR),
    windowEnd: iso(base + rulesOf(state).windowAfterHours * HOUR),
  };
}

export function scheduleFor(state) {
  const t = state.finalTargetDoseTime;
  const lastDose = state.lastActualDoseTime;
  const w = t ? windowFor(state) : { windowStart: null, windowEnd: null };
  return {
    finalTargetDoseTime: t,
    fastingStart: t ? iso(ms(t) - rulesOf(state).fastBeforeHours * HOUR) : null,
    windowStart: w.windowStart,
    windowEnd: w.windowEnd,
    postDoseFastingEnd: lastDose ? iso(ms(lastDose) + rulesOf(state).fastAfterHours * HOUR) : null,
    isAdjusted: Boolean(state.adjustedTargetDoseTime),
    previousCycleStatus: state.previousCycleStatus,
    nextCycleIntervalHours: state.nextCycleIntervalHours,
  };
}

const clone = (s) => JSON.parse(JSON.stringify(s));

// 1. 정상 복약 기록. 사용자가 직접 기록할 때만 호출한다 (자동 완료 없음).
export function recordDose(prev, time, now = Date.now()) {
  // 복약시간 전에 이미 끝난 주기는 먼저 미복약으로 정리한다 (과거 기록을 몰아서 넣을 때 중간 주기 반영)
  const prevBase = baseDoseTime(prev);
  const isBackfill = prevBase && ms(time) < ms(prevBase);
  const state = clone(isBackfill ? prev : applyMissedCycles(prev, ms(time)));
  const sched = scheduleFor(state);
  const restDose = !isBackfill && isRestDose(state, ms(time));
  const autoSkips = autoSkipsSinceLastDose(state); // 이번 복약을 넣기 전 기준
  const dose = { id: newId(), time: iso(ms(time)), recordedAt: iso(now) };
  state.doses.push(dose);
  // 가장 최근 복약보다 예전 기록을 나중에 넣은 경우: 이력에만 추가하고 일정은 그대로 둔다
  // 휴약기 중 복약도 이력에 남기되 다음 사이클 일정은 그대로 둔다
  if (isBackfill || restDose) {
    state.cycles.push({
      id: newId(),
      status: STATUS.TAKEN,
      doseId: dose.id,
      targetTime: null,
      windowStart: null,
      windowEnd: null,
      ...(restDose ? { restDose: true } : { backfilled: true }),
      recordedAt: iso(now),
    });
    if (restDose) {
      if (!state.lastActualDoseTime || ms(dose.time) > ms(state.lastActualDoseTime)) state.lastActualDoseTime = dose.time;
      state.timingNotice = null;
    }
    if (state.regimen.enabled) recomputeTargets(state); // 예전 기록으로 사이클 시작일이 바뀔 수 있다
    return state;
  }
  // 앱이 자동으로 "미복약"으로 처리한 주기 중, 이번 복약시간이 그 복약 가능시간 안이면 복약으로 바로잡는다.
  // 이번 복약보다 뒤에 시작하는 자동 미복약 주기는 예전 기준으로 계산된 것이라 무효 처리한다 (이력은 남김).
  const t = ms(dose.time);
  let matched = null, firstVoided = null;
  for (const c of autoSkips) {
    if (t >= ms(c.windowStart) && t <= ms(c.windowEnd)) matched = c;
    else if (ms(c.windowStart) > t) {
      c.voided = true; c.voidedReason = "dose_recorded_before_window"; c.voidedAt = iso(now);
      firstVoided ??= c;
    }
  }
  let target = sched.finalTargetDoseTime;
  if (matched) {
    matched.status = STATUS.TAKEN;
    matched.doseId = dose.id;
    matched.correctedFromSkipped = true;
    matched.correctedAt = iso(now);
    target = matched.targetTime;
  } else {
    if (firstVoided) target = firstVoided.targetTime;
    const w = firstVoided
      ? { start: firstVoided.windowStart, end: firstVoided.windowEnd }
      : { start: sched.windowStart, end: sched.windowEnd };
    state.cycles.push({
      id: newId(),
      status: STATUS.TAKEN,
      doseId: dose.id,
      targetTime: target,
      dayTime: firstVoided ? firstVoided.dayTime ?? firstVoided.targetTime : state.defaultTargetDoseTime ?? target,
      windowStart: w.start,
      windowEnd: w.end,
      recordedAt: iso(now),
    });
  }
  if (!state.lastActualDoseTime || t > ms(state.lastActualDoseTime)) state.lastActualDoseTime = dose.time;
  state.previousCycleStatus = STATUS.TAKEN;
  state.consecutiveSkips = 0;
  state.adjustedTargetDoseTime = null; // 새 주기는 새 기본값에서 시작
  recomputeTargets(state);
  state.timingNotice = timingNoticeFor(state, dose.time, target, "recorded", now);
  return state;
}

// 마지막 실제 복약 이후 앱이 자동으로 기록한 미복약 주기 (무효 처리된 것 제외)
function autoSkipsSinceLastDose(state) {
  const base = baseDoseTime(state);
  const since = base ? ms(base) : -Infinity;
  return state.cycles.filter((c) => c.status === STATUS.SKIPPED && !c.voided && c.windowStart && ms(c.targetTime) > since);
}

// 복약 가능시간 안에 실제 복약 기록이 있는 미복약 주기는 무효 처리한다 (이전 버전에서 생긴 잘못된 표시 정리)
function voidSkipsCoveredByDoses(state) {
  for (const c of state.cycles) {
    if (c.status !== STATUS.SKIPPED || c.voided || !c.windowStart) continue;
    const covered = state.doses.some((d) => ms(d.time) >= ms(c.windowStart) && ms(d.time) <= ms(c.windowEnd));
    if (covered) { c.voided = true; c.voidedReason = "dose_in_window"; }
  }
  return state;
}

// 실제 복약시간이 목표와 다르면, 실제 시간 기준으로 바뀐 금식시간을 안내한다.
// (계산 자체는 항상 실제 복약시간 기준이며, 이 함수는 안내 문구만 만든다)
export function timingNoticeFor(state, doseTime, targetTime, kind, now = Date.now()) {
  if (!targetTime) return null;
  const deviationMinutes = Math.round((ms(doseTime) - ms(targetTime)) / 60000);
  if (kind === "recorded" && deviationMinutes === 0) return null;
  const s = scheduleFor(state);
  return {
    kind, // recorded: 복약 기록, edited: 복약시간 수정
    createdAt: iso(now),
    doseTime: iso(ms(doseTime)),
    targetTime,
    deviationMinutes,
    postDoseFastingEnd: iso(ms(doseTime) + rulesOf(state).fastAfterHours * HOUR),
    nextTargetDoseTime: s.finalTargetDoseTime,
    nextFastingStart: s.fastingStart,
  };
}

// "1시간 20분" 형식
export function formatDuration(minutes) {
  const m = Math.abs(minutes);
  const h = Math.floor(m / 60), r = m % 60;
  return [h ? `${h}시간` : "", r ? `${r}분` : ""].filter(Boolean).join(" ") || "0분";
}

export function deviationText(minutes) {
  if (minutes === 0) return "목표시간에 맞춰 복약했어요";
  return `목표보다 ${formatDuration(minutes)} ${minutes > 0 ? "늦게" : "일찍"} 복약했어요`;
}

// 2. 복약 가능시간이 끝났는데 기록이 없으면 미복약/건너뜀으로 기록.
// 복약 완료로 처리하지 않으며, 보충 복약을 만들지 않는다.
export function applyMissedCycles(prev, now = Date.now()) {
  let state = clone(prev);
  let guard = 0;
  while (state.finalTargetDoseTime && guard++ < 60) {
    const sched = scheduleFor(state);
    if (ms(now) <= ms(sched.windowEnd)) break;
    state.cycles.push({
      id: newId(),
      status: STATUS.SKIPPED,
      doseId: null,
      targetTime: sched.finalTargetDoseTime,
      dayTime: state.defaultTargetDoseTime ?? sched.finalTargetDoseTime,
      windowStart: sched.windowStart,
      windowEnd: sched.windowEnd,
      recordedAt: iso(now),
    });
    state.previousCycleStatus = STATUS.SKIPPED;
    state.consecutiveSkips += 1;
    state.adjustedTargetDoseTime = null;
    if (isTargetChangeNotice(state.timingNotice)) state.timingNotice = null; // 지난 주기의 목표 조정 안내
    state = recomputeTargets(state);
    if (!state.lastActualDoseTime) {
      state.finalTargetDoseTime = null;
      break;
    }
  }
  return state;
}

// 3. 목표시간 직접 수정 (기본값과 따로 저장, 이력 남김)
export function adjustTarget(prev, newTime, now = Date.now()) {
  const state = clone(prev);
  const to = newTime == null ? null : iso(ms(newTime));
  state.targetAdjustmentHistory.push({
    id: newId(),
    changedAt: iso(now),
    defaultTargetDoseTime: state.defaultTargetDoseTime,
    from: state.finalTargetDoseTime,
    to: to ?? state.defaultTargetDoseTime,
    reason: to ? "user_adjusted" : "reset_to_default",
  });
  state.adjustedTargetDoseTime = to;
  recomputeTargets(state);
  // 목표가 실제로 바뀌었으면 이전 복약 안내("목표보다 일찍 복약했어요")를 목표 조정 안내로 바꾼다
  const from = prev.finalTargetDoseTime;
  if (from && state.finalTargetDoseTime && ms(from) !== ms(state.finalTargetDoseTime)) {
    state.timingNotice = {
      kind: to ? "target_adjusted" : "target_reset",
      createdAt: iso(now),
      fromTargetTime: from,
      targetTime: state.finalTargetDoseTime,
      fastingStart: scheduleFor(state).fastingStart,
    };
  }
  return state;
}

// 복약이 아니라 목표시간을 바꿔서 생긴 안내인지
export function isTargetChangeNotice(notice) {
  return notice?.kind === "target_adjusted" || notice?.kind === "target_reset";
}

// 실제 복약시간 수정 → 이후 일정 전체 재계산
export function editDoseTime(prev, doseId, newTime, now = Date.now()) {
  const state = clone(prev);
  const dose = state.doses.find((d) => d.id === doseId);
  if (!dose) throw new Error("dose not found");
  dose.editedFrom = dose.editedFrom ?? dose.time;
  dose.time = iso(ms(newTime));
  const latest = state.doses.reduce((a, b) => (ms(a.time) >= ms(b.time) ? a : b));
  const baseChanged = state.lastActualDoseTime !== latest.time;
  state.lastActualDoseTime = latest.time;
  if (baseChanged && state.adjustedTargetDoseTime) {
    // 기준 복약시간이 바뀌면 이전 기준으로 수정한 목표는 해제하고 이력에 남긴다.
    state.targetAdjustmentHistory.push({
      id: newId(),
      changedAt: iso(now),
      defaultTargetDoseTime: state.defaultTargetDoseTime,
      from: state.adjustedTargetDoseTime,
      to: null,
      reason: "cleared_by_dose_time_edit",
    });
    state.adjustedTargetDoseTime = null;
  }
  recomputeTargets(state);
  const cycle = state.cycles.find((c) => c.doseId === doseId);
  state.timingNotice = timingNoticeFor(state, dose.time, cycle?.targetTime, "edited", now);
  return state;
}

export function dismissTimingNotice(prev) {
  return { ...clone(prev), timingNotice: null };
}

// 저장된 데이터를 읽을 때 빠진 항목을 채운다 (이전 버전 호환)
export function normalizeState(raw) {
  const base = emptyState();
  if (!raw || typeof raw !== "object") return base;
  const state = voidSkipsCoveredByDoses(clone({ ...base, ...raw, schemaVersion: SCHEMA_VERSION }));
  state.regimen = normalizeRegimen(state.regimen);
  state.conditions = normalizeConditions(state.conditions);
  // 예전 버전은 기준시간 없이 "마지막 복약 + 48시간"으로 저장했다. 목표시간 자체는 같으므로 기준시간만 채운다.
  if (state.lastActualDoseTime && !state.nextTargetBaseTime) {
    state.nextTargetBaseTime = nextTargetBaseFor(state);
    state.nextCycleIntervalHours = rulesOf(state).intervalHours;
  }
  return state;
}

// 알림 종류별 켜기/끄기와 금식 시작 미리 알림(분). 기본값은 모두 켜짐, 미리 알림 없음.
export const ALERT_KINDS = [
  { key: "fastStart", label: "금식 시작" },
  { key: "windowStart", label: "복약 가능시간 시작 (금식 시작과 다를 때)" },
  { key: "target", label: "목표 복약시간" },
  { key: "windowEndingSoon", label: "복약 가능시간 30분 남음" },
  { key: "windowEnd", label: "복약 가능시간 종료" },
  { key: "postFastEnd", label: "복약 후 금식 종료" },
  { key: "prep", label: "다음 사이클 복약 준비 (24시간 전)" },
];
export const PRE_FAST_OPTIONS = [0, 10, 30];

export function defaultAlertSettings() {
  return { ...Object.fromEntries(ALERT_KINDS.map((k) => [k.key, true])), preFastMinutes: 0 };
}
export function normalizeAlertSettings(raw) {
  const base = defaultAlertSettings();
  if (!raw || typeof raw !== "object") return base;
  for (const k of ALERT_KINDS) if (typeof raw[k.key] === "boolean") base[k.key] = raw[k.key];
  if (PRE_FAST_OPTIONS.includes(raw.preFastMinutes)) base.preFastMinutes = raw.preFastMinutes;
  return base;
}

// 현재 상태에서 예정된 알림 목록 (모두 다시 계산해서 재설정한다)
// lookaheadCycles: 앱이 꺼져 있는 동안 이번 주기를 놓치면 이어질 다음 주기(놓친 목표 +24시간) 알림도 미리 넣는다.
// 복약을 기록하면 전부 다시 계산되므로 이 미리 넣은 알림은 사라진다.
export function upcomingAlerts(state, now = Date.now(), settings = defaultAlertSettings(), lookaheadCycles = 0) {
  const own = alertsForCurrentCycle(state, now, settings);
  if (lookaheadCycles <= 0 || !state.finalTargetDoseTime) return own;
  const end = ms(scheduleFor(state).windowEnd);
  const next = applyMissedCycles(state, end + 1);
  const later = upcomingAlerts(next, now, settings, lookaheadCycles - 1)
    .filter((a) => a.key !== "postFastEnd" && ms(a.at) > end)
    .map((a) => ({ ...a, key: `${a.key}+`, ifMissed: true }));
  return [...own, ...later];
}

function alertsForCurrentCycle(state, now, settings) {
  const s = scheduleFor(state);
  const on = normalizeAlertSettings(settings);
  const list = [];
  const { fastBeforeHours, fastAfterHours } = rulesOf(state);
  if (s.postDoseFastingEnd && fastAfterHours) {
    list.push({ key: "postFastEnd", at: s.postDoseFastingEnd, title: "복약 후 금식 종료", body: `복약 후 ${fastAfterHours}시간 금식이 끝났어요.` });
  }
  if (s.finalTargetDoseTime) {
    const rest = restFor(state);
    if (rest) list.push({ key: "prep", at: iso(rest.prepStart), title: `C${rest.nextCycle} 복약 준비`, body: `24시간 뒤가 C${rest.nextCycle} D1 목표 복약시간이에요. 금식과 복약 알림이 다시 시작돼요.` });
    if (on.preFastMinutes && fastBeforeHours) {
      list.push({ key: "preFast", at: iso(ms(s.fastingStart) - on.preFastMinutes * MIN), title: `${on.preFastMinutes}분 뒤 금식 시작`, body: `${on.preFastMinutes}분 뒤부터 복약 전 금식 시간이에요. 필요하면 지금 식사를 마쳐 주세요.` });
    }
    // 금식 시작과 복약 가능시간 시작이 같은 시각이면 한 번만 알린다
    const together = fastBeforeHours > 0 && s.fastingStart === s.windowStart;
    if (fastBeforeHours) list.push({ key: "fastStart", at: s.fastingStart, title: "금식 시작", body: "지금부터 복약 전 금식 시간이에요." + (together ? " 복약 가능시간이 시작됐어요." : ""), together });
    if (!together && s.windowStart !== s.finalTargetDoseTime) list.push({ key: "windowStart", at: s.windowStart, title: "복약 가능시간 시작", body: "지금부터 복약 가능시간이에요." });
    list.push({ key: "target", at: s.finalTargetDoseTime, title: "목표 복약시간", body: "목표 복약시간이에요. 복약하셨다면 앱에서 직접 기록해 주세요." });
    list.push({ key: "windowEndingSoon", at: iso(ms(s.windowEnd) - 30 * MIN), title: "복약 가능시간 30분 남음", body: "복약 가능시간이 곧 끝나요." });
    list.push({ key: "windowEnd", at: s.windowEnd, title: "복약 가능시간 종료", body: "다음 복약 가능시간 전까지 복약 금지예요. 이번 주기는 미복약으로 기록돼요. 다음 복약은 처방 지침을 확인하세요." });
  }
  return list
    .filter((a) => a.key === "preFast" || on[a.key])
    .filter((a) => ms(a.at) > ms(now))
    .sort((a, b) => ms(a.at) - ms(b.at));
}

// 입력값 점검: 이상해 보이는 입력에 경고 문구를 만든다.
// errors는 저장을 막고, warnings는 확인을 받은 뒤 저장한다.
const CLOSE_DOSE_HOURS = 12; // 다른 복약 기록과 이보다 가까우면 중복 의심
const OLD_DAYS = 30;
const FAR_TARGET_DAYS = 7;

export function doseInputCheck(state, time, { now = Date.now(), editingDoseId = null, fmt = iso } = {}) {
  const t = ms(time);
  const errors = [], warnings = [];
  if (Number.isNaN(t)) return { errors: ["날짜와 시간을 입력해 주세요."], warnings };
  if (t > ms(now) + MIN) errors.push("미래 시간은 복약 기록으로 저장할 수 없어요.");
  if (ms(now) - t > OLD_DAYS * 24 * HOUR) warnings.push(`${OLD_DAYS}일 이상 지난 시간이에요. 날짜가 맞는지 확인해 주세요.`);
  const others = state.doses.filter((d) => d.id !== editingDoseId);
  const near = others.find((d) => Math.abs(ms(d.time) - t) < CLOSE_DOSE_HOURS * HOUR);
  if (near) {
    warnings.push(`다른 복약 기록(${fmt(near.time)})과 ${formatDuration(Math.round(Math.abs(ms(near.time) - t) / MIN))} 차이예요. 같은 복약을 두 번 기록하는 건 아닌지 확인해 주세요.`);
  }
  if (!editingDoseId) {
    const base = baseDoseTime(state);
    if (base && t < ms(base)) {
      warnings.push(`가장 최근 복약(${fmt(base)})보다 예전 시간이에요. 기록에만 추가되고 다음 일정은 바뀌지 않아요.`);
    } else if (isRestDose(state, t)) {
      warnings.push("지금 설정으로는 휴약기인 날짜예요. 기록에는 남지만 다음 사이클 일정은 바뀌지 않아요. 휴약기 복약 여부는 처방 지침을 확인하세요.");
    } else {
      const s = scheduleFor(state);
      const inSkippedWindow = autoSkipsSinceLastDose(state).some((c) => t >= ms(c.windowStart) && t <= ms(c.windowEnd));
      if (s.windowStart && !inSkippedWindow && (t < ms(s.windowStart) || t > ms(s.windowEnd))) {
        warnings.push(`복약 가능시간(${fmt(s.windowStart)} ~ ${fmt(s.windowEnd)}) 밖의 시간이에요. 다음 일정은 이 시간을 기준으로 다시 계산돼요.`);
      }
    }
  }
  return { errors, warnings };
}

export function targetInputCheck(state, time, { now = Date.now(), fmt = iso } = {}) {
  const t = ms(time);
  const errors = [], warnings = [];
  if (Number.isNaN(t)) return { errors: ["날짜와 시간을 입력해 주세요."], warnings };
  if (t + rulesOf(state).windowAfterHours * HOUR < ms(now)) {
    errors.push("복약 가능시간까지 이미 지난 시간이에요. 저장하면 바로 미복약으로 처리되므로 저장할 수 없어요.");
  } else if (t < ms(now)) {
    warnings.push("이미 지난 시간이에요. 복약 가능시간이 곧 끝날 수 있어요.");
  }
  const w = windowFor(state);
  if (!errors.length && state.lastActualDoseTime && w.windowStart && (t < ms(w.windowStart) || t > ms(w.windowEnd))) {
    errors.push(`목표시간은 복약 가능시간(${fmt(w.windowStart)} ~ ${fmt(w.windowEnd)}) 안에서만 정할 수 있어요. 복약 가능시간은 직전 복약시간 기준이에요.`);
  }
  if (state.lastActualDoseTime && t - ms(state.lastActualDoseTime) < CLOSE_DOSE_HOURS * HOUR) {
    warnings.push(`마지막 복약(${fmt(state.lastActualDoseTime)}) 후 ${formatDuration(Math.round((t - ms(state.lastActualDoseTime)) / MIN))}밖에 안 되는 시간이에요.`);
  }
  if (!state.restGap && t - ms(now) > FAR_TARGET_DAYS * 24 * HOUR) warnings.push(`${FAR_TARGET_DAYS}일 이상 뒤의 시간이에요. 날짜가 맞는지 확인해 주세요.`);
  return { errors, warnings };
}

// 홈 화면 위젯에 넘길 일정. 위젯은 현재시간에 맞는 주기를 골라 막대로 그린다.
// cycles[0]은 현재 주기, 그 뒤는 복약 기록 없이 지나가면 이어질 주기(놓친 목표 +24시간).
export function widgetPayload(state, lookaheadCycles = 2) {
  const cycles = [];
  let s = state;
  for (let i = 0; i <= lookaheadCycles && s.finalTargetDoseTime; i++) {
    const sch = scheduleFor(s);
    const r = restFor(s);
    cycles.push({
      rest: r && { ...r, cycleStart: iso(r.cycleStart), start: iso(r.start), end: iso(r.end), prepStart: iso(r.prepStart) },
      fastingStart: sch.fastingStart,
      target: sch.finalTargetDoseTime,
      windowStart: sch.windowStart,
      windowEnd: sch.windowEnd,
      intervalHours: s.nextCycleIntervalHours,
      ifMissed: i > 0,
      afterSkip: i > 0 || s.previousCycleStatus === STATUS.SKIPPED,
    });
    s = applyMissedCycles(s, ms(sch.windowEnd) + 1);
  }
  let lastDose = null;
  if (state.lastActualDoseTime) {
    const dose = state.doses.find((d) => d.time === state.lastActualDoseTime);
    const cycle = dose && state.cycles.find((c) => c.doseId === dose.id && !c.voided);
    const target = cycle?.targetTime ?? null;
    lastDose = {
      time: state.lastActualDoseTime,
      target,
      fastingStart: iso((target ? ms(target) : ms(state.lastActualDoseTime)) - rulesOf(state).fastBeforeHours * HOUR),
      postFastEnd: iso(ms(state.lastActualDoseTime) + rulesOf(state).fastAfterHours * HOUR),
      windowStart: cycle?.windowStart ?? null,
      windowEnd: cycle?.windowEnd ?? null,
    };
  }
  return { version: 1, cycles, lastDose, postFastHours: rulesOf(state).fastAfterHours };
}

// 업데이트 확인: "v1.0.12" 같은 릴리스 이름이 현재 버전("1.0.9")보다 새것인지
export function isNewerVersion(tag, current) {
  const parse = (v) => String(v ?? "").replace(/^v/, "").split(".").map((x) => parseInt(x, 10));
  const a = parse(tag), b = parse(current);
  if (a.some(Number.isNaN) || b.some(Number.isNaN)) return false;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d) return d > 0;
  }
  return false;
}

// 큰 숫자가 무엇을 셀지. mode: auto(단계별 자동) 또는 사용자가 고른 항목.
// p = { fastingStart, windowStart, windowEnd, target, postEnd, taken } (ms, 없으면 null)
// 반환 { key, title, at, suffix } 또는 null. 고른 항목이 이미 지났으면 자동으로 돌아간다.
export const COUNT_MODES = [
  ["auto", "자동"], ["fast", "금식 시작"], ["window", "복약 가능시간"], ["dose", "복약"], ["post", "금식 종료"],
];
export function countdownFor(p, now, mode = "auto") {
  const fut = (x) => x != null && x > now;
  const pick = {
    fast: () => !p.taken && fut(p.fastingStart) && { key: "fast", title: "금식 시작", at: p.fastingStart, suffix: "후" },
    window: () => !p.taken && (fut(p.windowStart)
      ? { key: "windowStart", title: "복약 가능시간", at: p.windowStart, suffix: "후" }
      : fut(p.windowEnd) && { key: "windowEnd", title: "복약 가능시간", at: p.windowEnd, suffix: "까지" }),
    dose: () => !p.taken && fut(p.target) && { key: "dose", title: "복약", at: p.target, suffix: "후" },
    post: () => fut(p.postEnd) && { key: "post", title: "금식 종료", at: p.postEnd, suffix: "후" },
  };
  // 휴약기: 고른 항목과 상관없이 다음 사이클 첫 복약까지
  if (!p.taken && p.rest && now < p.rest.prepStart && fut(p.target)) return { key: "cycle", title: "다음 사이클 복약", at: p.target, suffix: "후" };
  if (mode !== "auto" && pick[mode]) {
    const r = pick[mode]();
    if (r) return r;
  }
  if (p.taken) return pick.post() || null;
  // 자동: 금식 시작 → 복약 → (복약 못 하고 목표가 지나면) 복약 가능시간 끝까지
  return pick.fast() || pick.dose() || (fut(p.windowEnd) && { key: "windowEnd", title: "복약 가능시간", at: p.windowEnd, suffix: "까지" }) || null;
}

// 오른쪽 위 상태 (앱, 위젯 공통). p = { target, fastingStart, windowEnd, postEnd, taken, afterSkip } (ms)
// 금식 대기 중: 금식 시작 2시간 전 ~ 금식 시작 / 금식 중 (복약 전): 금식 시작 ~ 목표
// 복약 시간 지남: 목표 ~ 복약 가능시간 끝 (기록 없음) / 금식 중 (복약 완료): 복약 ~ 복약 후 1시간
// 휴약기 N일차: 복약 기간 다음 날 0시 ~ 다음 사이클 첫 목표 24시간 전 / CN 복약 준비: 그 뒤 ~ 금식 대기 중 전
// 복약 금지 · 처방 지침 확인: 지난 주기를 놓친 뒤 다음 대기 전까지 / 그 밖에는 금식 종료
export const WAIT_BEFORE_FAST_HOURS = 2;
export function statusFor(p, now) {
  if (p.taken && p.postEnd != null && now < p.postEnd) return { key: "post", label: "금식 중 (복약 완료)" };
  if (!p.taken && p.target != null) {
    const waitStart = p.fastingStart - WAIT_BEFORE_FAST_HOURS * HOUR;
    // 마지막 날 복약 후 금식이 끝나면 "금식 종료" 대신 바로 "휴약기" (일차는 다음 날부터 센다)
    if (p.rest && now < p.rest.start && !p.afterSkip) return { key: "rest", label: "휴약기" };
    if (p.rest && now >= p.rest.start && now < p.rest.prepStart) {
      return { key: "rest", label: `휴약기 ${Math.floor((now - p.rest.start) / DAY) + 1}일차 / ${p.rest.days}일` };
    }
    if (p.rest && now >= p.rest.prepStart && now < waitStart) return { key: "prep", label: `C${p.rest.nextCycle} 복약 준비` };
    if (now >= waitStart && now < p.fastingStart) return { key: "wait", label: "금식 대기 중" };
    if (now >= p.fastingStart && now < p.target) return { key: "pre", label: "금식 중 (복약 전)" };
    if (now >= p.target && (p.windowEnd == null || now < p.windowEnd)) return { key: "late", label: "복약 시간 지남" };
    if (now < waitStart && p.afterSkip) return { key: "miss", label: "복약 금지 · 처방 지침 확인" };
  }
  return { key: "end", label: "금식 종료" };
}
