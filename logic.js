// My Med Timer: 복약 주기 계산 규칙 (화면, 저장소와 분리된 순수 함수)
//
// 시간은 모두 ISO 문자열(UTC)로 저장한다.
// 이 규칙은 사용자가 정한 일정 관리 규칙이며, 의학적 복약 지침이 아니다.

export const HOUR = 60 * 60 * 1000;
const MIN = 60 * 1000;

export const RULES = {
  normalIntervalHours: 24, // 다음 목표까지의 간격 (복약했을 때는 실제 복약시간 기준, 건너뛰었을 때는 놓친 목표시간 기준)
  windowBeforeHours: 2, // 복약 가능시간 시작: 목표 -2시간
  windowAfterHours: 4, // 복약 가능시간 종료: 목표 +4시간
  fastBeforeHours: 2, // 복약 전 금식: 목표 -2시간부터
  fastAfterHours: 1, // 복약 후 금식: 실제 복약 +1시간까지
};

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
    timingNotice: null, // 목표와 다른 시간에 복약했거나 목표시간을 바꿨을 때, 바뀐 금식시간 안내
  };
}

// 다음 기본 목표의 기준시간.
// 복약했으면 그 실제 복약시간, 건너뛰었으면 마지막으로 놓친 목표시간 (= 복약시간 + 건너뛴 날 수 x 24시간).
// 어느 쪽이든 다음 목표는 기준시간 + 24시간이라서, 건너뛰어도 복약하던 시각이 다음 날로 그대로 넘어간다.
export function nextTargetBaseFor(state) {
  if (!state.lastActualDoseTime) return null;
  return iso(ms(state.lastActualDoseTime) + state.consecutiveSkips * RULES.normalIntervalHours * HOUR);
}

// 4. 다음 복약시간 계산 우선순위 1~5
function recomputeTargets(state) {
  state.nextTargetBaseTime = nextTargetBaseFor(state);
  if (!state.nextTargetBaseTime) {
    state.nextCycleIntervalHours = null;
    state.defaultTargetDoseTime = null;
    state.finalTargetDoseTime = state.adjustedTargetDoseTime;
    return state;
  }
  state.nextCycleIntervalHours = RULES.normalIntervalHours;
  state.defaultTargetDoseTime = iso(ms(state.nextTargetBaseTime) + RULES.normalIntervalHours * HOUR);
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
    windowStart: iso(base - RULES.windowBeforeHours * HOUR),
    windowEnd: iso(base + RULES.windowAfterHours * HOUR),
  };
}

export function scheduleFor(state) {
  const t = state.finalTargetDoseTime;
  const lastDose = state.lastActualDoseTime;
  const w = t ? windowFor(state) : { windowStart: null, windowEnd: null };
  return {
    finalTargetDoseTime: t,
    fastingStart: t ? iso(ms(t) - RULES.fastBeforeHours * HOUR) : null,
    windowStart: w.windowStart,
    windowEnd: w.windowEnd,
    postDoseFastingEnd: lastDose ? iso(ms(lastDose) + RULES.fastAfterHours * HOUR) : null,
    isAdjusted: Boolean(state.adjustedTargetDoseTime),
    previousCycleStatus: state.previousCycleStatus,
    nextCycleIntervalHours: state.nextCycleIntervalHours,
  };
}

const clone = (s) => JSON.parse(JSON.stringify(s));

// 1. 정상 복약 기록. 사용자가 직접 기록할 때만 호출한다 (자동 완료 없음).
export function recordDose(prev, time, now = Date.now()) {
  // 복약시간 전에 이미 끝난 주기는 먼저 미복약으로 정리한다 (과거 기록을 몰아서 넣을 때 중간 주기 반영)
  const isBackfill = prev.lastActualDoseTime && ms(time) < ms(prev.lastActualDoseTime);
  const state = clone(isBackfill ? prev : applyMissedCycles(prev, ms(time)));
  const sched = scheduleFor(state);
  const dose = { id: newId(), time: iso(ms(time)), recordedAt: iso(now) };
  state.doses.push(dose);
  // 가장 최근 복약보다 예전 기록을 나중에 넣은 경우: 이력에만 추가하고 일정은 그대로 둔다
  if (state.lastActualDoseTime && ms(dose.time) < ms(state.lastActualDoseTime)) {
    state.cycles.push({
      id: newId(),
      status: STATUS.TAKEN,
      doseId: dose.id,
      targetTime: null,
      windowStart: null,
      windowEnd: null,
      backfilled: true,
      recordedAt: iso(now),
    });
    return state;
  }
  // 앱이 자동으로 "미복약"으로 처리한 주기 중, 이번 복약시간이 그 복약 가능시간 안이면 복약으로 바로잡는다.
  // 이번 복약보다 뒤에 시작하는 자동 미복약 주기는 예전 기준으로 계산된 것이라 무효 처리한다 (이력은 남김).
  const t = ms(dose.time);
  let matched = null, firstVoided = null;
  for (const c of autoSkipsSinceLastDose(state)) {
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
      windowStart: w.start,
      windowEnd: w.end,
      recordedAt: iso(now),
    });
  }
  state.lastActualDoseTime = dose.time;
  state.previousCycleStatus = STATUS.TAKEN;
  state.consecutiveSkips = 0;
  state.adjustedTargetDoseTime = null; // 새 주기는 새 기본값에서 시작
  recomputeTargets(state);
  state.timingNotice = timingNoticeFor(state, dose.time, target, "recorded", now);
  return state;
}

// 마지막 실제 복약 이후 앱이 자동으로 기록한 미복약 주기 (무효 처리된 것 제외)
function autoSkipsSinceLastDose(state) {
  const since = state.lastActualDoseTime ? ms(state.lastActualDoseTime) : -Infinity;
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
    postDoseFastingEnd: iso(ms(doseTime) + RULES.fastAfterHours * HOUR),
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
  // 예전 버전은 기준시간 없이 "마지막 복약 + 48시간"으로 저장했다. 목표시간 자체는 같으므로 기준시간만 채운다.
  if (state.lastActualDoseTime && !state.nextTargetBaseTime) {
    state.nextTargetBaseTime = nextTargetBaseFor(state);
    state.nextCycleIntervalHours = RULES.normalIntervalHours;
  }
  return state;
}

// 알림 종류별 켜기/끄기와 금식 시작 미리 알림(분). 기본값은 모두 켜짐, 미리 알림 없음.
export const ALERT_KINDS = [
  { key: "fastStart", label: "금식 시작 (복약 가능시간 시작)" },
  { key: "target", label: "목표 복약시간" },
  { key: "windowEndingSoon", label: "복약 가능시간 30분 남음" },
  { key: "windowEnd", label: "복약 가능시간 종료" },
  { key: "postFastEnd", label: "복약 후 금식 종료" },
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
  if (s.postDoseFastingEnd) {
    list.push({ key: "postFastEnd", at: s.postDoseFastingEnd, title: "복약 후 금식 종료", body: "복약 후 1시간 금식이 끝났어요." });
  }
  if (s.finalTargetDoseTime) {
    if (on.preFastMinutes) {
      list.push({ key: "preFast", at: iso(ms(s.fastingStart) - on.preFastMinutes * MIN), title: `${on.preFastMinutes}분 뒤 금식 시작`, body: `${on.preFastMinutes}분 뒤부터 복약 전 금식 시간이에요. 필요하면 지금 식사를 마쳐 주세요.` });
    }
    list.push({ key: "fastStart", at: s.fastingStart, title: "금식 시작", body: "지금부터 복약 전 금식 시간이에요. 복약 가능시간이 시작됐어요." });
    list.push({ key: "target", at: s.finalTargetDoseTime, title: "목표 복약시간", body: "목표 복약시간이에요. 복약하셨다면 앱에서 직접 기록해 주세요." });
    list.push({ key: "windowEndingSoon", at: iso(ms(s.windowEnd) - 30 * MIN), title: "복약 가능시간 30분 남음", body: "복약 가능시간이 곧 끝나요." });
    list.push({ key: "windowEnd", at: s.windowEnd, title: "복약 가능시간 종료", body: "이번 주기는 미복약으로 기록돼요. 다음 복약은 처방 지침을 확인하세요." });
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
    if (state.lastActualDoseTime && t < ms(state.lastActualDoseTime)) {
      warnings.push(`가장 최근 복약(${fmt(state.lastActualDoseTime)})보다 예전 시간이에요. 기록에만 추가되고 다음 일정은 바뀌지 않아요.`);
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
  if (t + RULES.windowAfterHours * HOUR < ms(now)) {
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
  if (t - ms(now) > FAR_TARGET_DAYS * 24 * HOUR) warnings.push(`${FAR_TARGET_DAYS}일 이상 뒤의 시간이에요. 날짜가 맞는지 확인해 주세요.`);
  return { errors, warnings };
}

// 홈 화면 위젯에 넘길 일정. 위젯은 현재시간에 맞는 주기를 골라 막대로 그린다.
// cycles[0]은 현재 주기, 그 뒤는 복약 기록 없이 지나가면 이어질 주기(놓친 목표 +24시간).
export function widgetPayload(state, lookaheadCycles = 2) {
  const cycles = [];
  let s = state;
  for (let i = 0; i <= lookaheadCycles && s.finalTargetDoseTime; i++) {
    const sch = scheduleFor(s);
    cycles.push({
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
      fastingStart: iso((target ? ms(target) : ms(state.lastActualDoseTime)) - RULES.fastBeforeHours * HOUR),
      postFastEnd: iso(ms(state.lastActualDoseTime) + RULES.fastAfterHours * HOUR),
      windowStart: cycle?.windowStart ?? null,
      windowEnd: cycle?.windowEnd ?? null,
    };
  }
  return { version: 1, cycles, lastDose, postFastHours: RULES.fastAfterHours };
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
  if (mode !== "auto" && pick[mode]) {
    const r = pick[mode]();
    if (r) return r;
  }
  if (p.taken) return pick.post() || null;
  // 자동: 금식 시작 → 복약 → (복약 못 하고 목표가 지나면) 복약 가능시간 끝까지
  return pick.fast() || pick.dose() || (fut(p.windowEnd) && { key: "windowEnd", title: "복약 가능시간", at: p.windowEnd, suffix: "까지" }) || null;
}

// 오른쪽 위 상태 (앱, 위젯 공통). p = { target, fastingStart, windowEnd, postEnd, taken, afterSkip } (ms)
// 금식 대기 중: 목표 4시간 전 ~ 금식 시작 / 금식 중 (복약 전): 금식 시작 ~ 목표
// 복약 시간 지남: 목표 ~ 복약 가능시간 끝 (기록 없음) / 금식 중 (복약 완료): 복약 ~ 복약 후 1시간
// 미복약 · 처방 지침 확인: 지난 주기를 놓친 뒤 다음 대기 전까지 / 그 밖에는 금식 종료
export const WAIT_BEFORE_HOURS = 4;
export function statusFor(p, now) {
  if (p.taken && p.postEnd != null && now < p.postEnd) return { key: "post", label: "금식 중 (복약 완료)" };
  if (!p.taken && p.target != null) {
    const waitStart = p.target - WAIT_BEFORE_HOURS * HOUR;
    if (now >= waitStart && now < p.fastingStart) return { key: "wait", label: "금식 대기 중" };
    if (now >= p.fastingStart && now < p.target) return { key: "pre", label: "금식 중 (복약 전)" };
    if (now >= p.target && (p.windowEnd == null || now < p.windowEnd)) return { key: "late", label: "복약 시간 지남" };
    if (now < waitStart && p.afterSkip) return { key: "miss", label: "미복약 · 처방 지침 확인" };
  }
  return { key: "end", label: "금식 종료" };
}
