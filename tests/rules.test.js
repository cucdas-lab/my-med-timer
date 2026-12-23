// 요구사항 6. 테스트 시나리오 A~F
// 실행: TZ=Asia/Seoul node --test tests/
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeState, emptyState, recordDose, applyMissedCycles, adjustTarget, editDoseTime,
  scheduleFor, upcomingAlerts, STATUS, deviationText, dismissTimingNotice, doseInputCheck, targetInputCheck, defaultAlertSettings, widgetPayload, isNewerVersion,
} from "../logic.js";
import { loadState, saveState, loadAlertSettings, saveAlertSettings } from "../storage.js";

// 한국시간 표기를 UTC ISO로 바꾼다
const kst = (s) => new Date(`2026-${s}:00+09:00`).toISOString();

function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) };
}

function afterA() {
  return recordDose(emptyState(), kst("12-17T08:00"), kst("12-17T08:01"));
}
function afterB() {
  return applyMissedCycles(afterA(), kst("12-18T12:01"));
}
function afterC() {
  return adjustTarget(afterB(), kst("12-19T10:00"), kst("12-18T20:00"));
}

test("A: 12/17 08:00 복약 → 기본 목표 12/18 08:00", () => {
  const s = afterA();
  assert.equal(s.lastActualDoseTime, kst("12-17T08:00"));
  assert.equal(s.defaultTargetDoseTime, kst("12-18T08:00"));
  assert.equal(s.finalTargetDoseTime, kst("12-18T08:00"));
  assert.equal(s.previousCycleStatus, STATUS.TAKEN);
  assert.equal(s.nextCycleIntervalHours, 24);
  const sch = scheduleFor(s);
  assert.equal(sch.windowStart, kst("12-18T06:00"));
  assert.equal(sch.windowEnd, kst("12-18T12:00"));
  assert.equal(sch.postDoseFastingEnd, kst("12-17T09:00"));
});

test("B: 12/18 복약 가능시간 종료 → 건너뜀, 기본 목표 12/19 08:00", () => {
  // 종료 직전에는 아직 건너뜀이 아니다
  const before = applyMissedCycles(afterA(), kst("12-18T12:00"));
  assert.equal(before.previousCycleStatus, STATUS.TAKEN);

  const s = afterB();
  assert.equal(s.previousCycleStatus, STATUS.SKIPPED);
  assert.equal(s.nextCycleIntervalHours, 24);
  // 놓친 목표(12/18 08:00) + 24시간 = 다음 날 같은 시각. 종료시간(12/18 12:00) 기준이 아님
  assert.equal(s.nextTargetBaseTime, kst("12-18T08:00"));
  assert.equal(s.defaultTargetDoseTime, kst("12-19T08:00"));
  assert.equal(s.finalTargetDoseTime, kst("12-19T08:00"));
  // 복약이 자동으로 기록되지 않음
  assert.equal(s.doses.length, 1);
  assert.equal(s.lastActualDoseTime, kst("12-17T08:00"));
  // 건너뛴 이력은 남아 있음
  const skipped = s.cycles.filter((c) => c.status === STATUS.SKIPPED);
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].targetTime, kst("12-18T08:00"));
  // 다시 확인해도 중복 기록되지 않음
  assert.equal(applyMissedCycles(s, kst("12-18T13:00")).cycles.length, s.cycles.length);
});

test("C: 건너뛴 뒤 목표를 12/19 10:00으로 수정 → 금식 08:00, 가능시간은 직전 복약 기준 06:00~12:00", () => {
  const s = afterC();
  assert.equal(s.defaultTargetDoseTime, kst("12-19T08:00")); // 기본값은 따로 유지
  assert.equal(s.adjustedTargetDoseTime, kst("12-19T10:00"));
  assert.equal(s.finalTargetDoseTime, kst("12-19T10:00"));
  assert.equal(s.targetAdjustmentHistory.length, 1);
  assert.equal(s.targetAdjustmentHistory[0].from, kst("12-19T08:00"));
  assert.equal(s.targetAdjustmentHistory[0].to, kst("12-19T10:00"));
  const sch = scheduleFor(s);
  assert.equal(sch.fastingStart, kst("12-19T08:00"));
  // 복약 가능시간은 직전 복약(12/17 08:00) +46 ~ +52시간 (사용자 결정으로 목표 기준에서 변경)
  assert.equal(sch.windowStart, kst("12-19T06:00"));
  assert.equal(sch.windowEnd, kst("12-19T12:00"));
  // 알림도 수정된 시간 기준
  const alerts = upcomingAlerts(s, kst("12-18T20:00"));
  assert.equal(alerts.find((a) => a.key === "fastStart").at, kst("12-19T08:00"));
  assert.equal(alerts.find((a) => a.key === "windowEnd").at, kst("12-19T12:00"));
});

test("D: 12/19 10:00 복약 → 다음 기본 목표 12/20 10:00", () => {
  const s = recordDose(afterC(), kst("12-19T10:00"), kst("12-19T10:00"));
  assert.equal(s.defaultTargetDoseTime, kst("12-20T10:00"));
  assert.equal(s.finalTargetDoseTime, kst("12-20T10:00"));
  assert.equal(s.adjustedTargetDoseTime, null);
  assert.equal(s.previousCycleStatus, STATUS.TAKEN);
  assert.equal(s.nextCycleIntervalHours, 24);
  assert.deepEqual(s.cycles.map((c) => c.status), [STATUS.TAKEN, STATUS.SKIPPED, STATUS.TAKEN]);
});

test("E: 건너뛴 뒤 목표가 있는 상태에서 실제 복약시간 수정 → 일정과 알림 전체 재계산", () => {
  const b = afterB();
  const doseId = b.doses[0].id;
  const s = editDoseTime(b, doseId, kst("12-17T09:00"), kst("12-18T20:00"));
  assert.equal(s.lastActualDoseTime, kst("12-17T09:00"));
  assert.equal(s.nextCycleIntervalHours, 24);
  assert.equal(s.nextTargetBaseTime, kst("12-18T09:00")); // 기준도 함께 다시 계산
  assert.equal(s.defaultTargetDoseTime, kst("12-19T09:00"));
  const sch = scheduleFor(s);
  assert.equal(sch.fastingStart, kst("12-19T07:00"));
  assert.equal(sch.windowEnd, kst("12-19T13:00"));
  const alerts = upcomingAlerts(s, kst("12-18T20:00"));
  assert.equal(alerts.find((a) => a.key === "target").at, kst("12-19T09:00"));
  assert.equal(s.doses[0].editedFrom, kst("12-17T08:00"));

  // 수정된 목표가 있던 경우: 기준이 바뀌면 수정값은 해제되고 이력에 남는다
  const c = afterC();
  const s2 = editDoseTime(c, c.doses[0].id, kst("12-17T09:00"), kst("12-18T21:00"));
  assert.equal(s2.adjustedTargetDoseTime, null);
  assert.equal(s2.finalTargetDoseTime, kst("12-19T09:00"));
  assert.equal(s2.targetAdjustmentHistory.at(-1).reason, "cleared_by_dose_time_edit");
});

test("F: 앱을 다시 열어도 주기 상태와 수정시간이 유지", () => {
  const storage = memoryStorage();
  const c = afterC();
  saveState(c, storage);
  const loaded = loadState(storage); // 재시작 후 다시 읽기
  assert.deepEqual(loaded, c);
  assert.equal(loaded.nextCycleIntervalHours, 24);
  assert.equal(loaded.nextTargetBaseTime, kst("12-18T08:00"));
  assert.equal(loaded.adjustedTargetDoseTime, kst("12-19T10:00"));
  assert.equal(scheduleFor(loaded).windowStart, kst("12-19T06:00")); // 직전 복약 기준 (목표를 바꿔도 그대로)

  const a = afterA();
  saveState(a, storage);
  assert.equal(loadState(storage).nextCycleIntervalHours, 24);
});

test("안전: 건너뛴 뒤 연속으로 놓쳐도 자동 복약 기록이나 보충 복약 일정이 생기지 않음", () => {
  const s = applyMissedCycles(afterA(), kst("12-19T12:01"));
  assert.equal(s.doses.length, 1);
  assert.equal(s.consecutiveSkips, 2);
  assert.equal(s.nextCycleIntervalHours, 24);
  assert.equal(s.nextTargetBaseTime, kst("12-19T08:00")); // 마지막으로 놓친 목표
  assert.equal(s.defaultTargetDoseTime, kst("12-20T08:00")); // 계속 같은 시각으로 하루씩
});

test("호환: 빈 저장소나 깨진 데이터도 빈 상태로 시작", () => {
  const storage = memoryStorage();
  assert.equal(loadState(storage).doses.length, 0);
  storage.setItem("myMedTimer.v1", "{broken");
  assert.equal(loadState(storage).doses.length, 0);
});

test("G: 목표 12/18 08:00보다 40분 늦게 복약 → 복약 후 금식과 다음 금식 시작이 실제 시간 기준으로 바뀌고 안내 생성", () => {
  const s = recordDose(afterA(), kst("12-18T08:40"), kst("12-18T08:41"));
  const n = s.timingNotice;
  assert.equal(n.kind, "recorded");
  assert.equal(n.deviationMinutes, 40);
  assert.equal(n.targetTime, kst("12-18T08:00"));
  assert.equal(n.postDoseFastingEnd, kst("12-18T09:40"));
  assert.equal(n.nextTargetDoseTime, kst("12-19T08:40"));
  assert.equal(n.nextFastingStart, kst("12-19T06:40"));
  assert.equal(deviationText(n.deviationMinutes), "목표보다 40분 늦게 복약했어요");
  const post = upcomingAlerts(s, kst("12-18T08:41")).find((a) => a.key === "postFastEnd");
  assert.equal(post.at, kst("12-18T09:40"));
  assert.equal(dismissTimingNotice(s).timingNotice, null);
});

test("G2: 일찍 복약 / 정확히 목표시간 복약 / 첫 복약", () => {
  const early = recordDose(afterA(), kst("12-18T06:30"), kst("12-18T06:31"));
  assert.equal(early.timingNotice.deviationMinutes, -90);
  assert.equal(deviationText(-90), "목표보다 1시간 30분 일찍 복약했어요");
  assert.equal(recordDose(afterA(), kst("12-18T08:00"), kst("12-18T08:01")).timingNotice, null);
  assert.equal(afterA().timingNotice, null);
});

test("G3: 실제 복약시간 수정 → 수정된 시간 기준 금식 안내", () => {
  const s1 = recordDose(afterA(), kst("12-18T08:00"), kst("12-18T08:01"));
  const dose = s1.doses.at(-1);
  const s2 = editDoseTime(s1, dose.id, kst("12-18T09:15"), kst("12-18T10:00"));
  const n = s2.timingNotice;
  assert.equal(n.kind, "edited");
  assert.equal(n.deviationMinutes, 75);
  assert.equal(n.postDoseFastingEnd, kst("12-18T10:15"));
  assert.equal(n.nextFastingStart, kst("12-19T07:15"));
});

test("H: 최근 기록 뒤에 예전 기록을 넣어도 가장 최근 복약 기준 유지", () => {
  const a = afterA(); // 12/17 08:00
  const s = recordDose(a, kst("12-16T08:00"), kst("12-18T08:30"));
  assert.equal(s.lastActualDoseTime, kst("12-17T08:00"));
  assert.equal(s.finalTargetDoseTime, kst("12-18T08:00"));
  assert.equal(s.nextCycleIntervalHours, 24);
  assert.equal(s.timingNotice, null);
  assert.equal(s.doses.length, 2);
  assert.equal(s.cycles.at(-1).backfilled, true);
  // 이후 정상 복약은 그대로 동작
  const t = recordDose(s, kst("12-18T08:10"), kst("12-18T08:31"));
  assert.equal(t.finalTargetDoseTime, kst("12-19T08:10"));
});

test("I: 이상한 입력 경고", () => {
  const a = afterA(); // 12/17 08:00 복약, 목표 12/18 08:00 (가능 06:00~12:00)
  const now = kst("12-18T09:00");
  const ok = doseInputCheck(a, kst("12-18T08:30"), { now });
  assert.deepEqual(ok, { errors: [], warnings: [] });
  assert.equal(doseInputCheck(a, kst("12-18T10:00"), { now }).errors.length, 1); // 미래
  assert.match(doseInputCheck(a, kst("12-17T10:00"), { now }).warnings.join(), /같은 복약을 두 번/);
  assert.match(doseInputCheck(a, kst("12-16T08:00"), { now }).warnings.join(), /예전 시간이에요/);
  assert.match(doseInputCheck(a, kst("12-18T05:00"), { now }).warnings.join(), /복약 가능시간/);
  assert.match(doseInputCheck(a, kst("11-01T08:00"), { now }).warnings.join(), /30일 이상/);
  // 복약시간 수정: 자기 자신과는 비교하지 않음
  assert.deepEqual(doseInputCheck(a, kst("12-17T08:30"), { now, editingDoseId: a.doses[0].id }), { errors: [], warnings: [] });
  // 목표시간
  assert.deepEqual(targetInputCheck(a, kst("12-18T10:00"), { now }), { errors: [], warnings: [] });
  assert.equal(targetInputCheck(a, kst("12-18T04:00"), { now }).errors.length, 1);
  assert.match(targetInputCheck(a, kst("12-18T08:30"), { now }).warnings.join(), /이미 지난/);
  assert.match(targetInputCheck(a, kst("12-17T15:00"), { now: kst("12-17T09:00") }).warnings.join(), /밖에 안 되는/);
  assert.match(targetInputCheck(a, kst("12-30T08:00"), { now }).warnings.join(), /7일 이상/);
});

test("J: 알림 종류 선택과 금식 시작 미리 알림", () => {
  const a = afterA(); // 목표 12/18 08:00, 금식 시작 06:00
  const now = kst("12-17T20:00");
  const keys = (st) => upcomingAlerts(a, now, st).map((x) => x.key);
  assert.deepEqual(keys(defaultAlertSettings()), ["fastStart", "target", "windowEndingSoon", "windowEnd"]);
  const pre = upcomingAlerts(a, now, { ...defaultAlertSettings(), preFastMinutes: 30 });
  assert.equal(pre[0].key, "preFast");
  assert.equal(pre[0].at, kst("12-18T05:30"));
  assert.deepEqual(keys({ ...defaultAlertSettings(), target: false, windowEndingSoon: false }), ["fastStart", "windowEnd"]);
  // 설정은 저장 후 다시 열어도 유지, 잘못된 값은 기본값으로
  const mem = memoryStorage();
  saveAlertSettings({ ...defaultAlertSettings(), fastStart: false, preFastMinutes: 10 }, mem);
  const back = loadAlertSettings(mem);
  assert.equal(back.fastStart, false);
  assert.equal(back.preFastMinutes, 10);
  mem.setItem("myMedTimer.alertSettings.v1", "{\"preFastMinutes\":999}");
  assert.equal(loadAlertSettings(mem).preFastMinutes, 0);
});

test("K: 앱이 꺼져 있어도 놓친 경우의 다음 주기(다음 날 같은 시각) 알림을 미리 예약", () => {
  const a = afterA(); // 12/17 08:00 복약 → 목표 12/18 08:00
  const all = upcomingAlerts(a, kst("12-17T20:00"), defaultAlertSettings(), 1);
  const later = all.filter((x) => x.ifMissed);
  assert.equal(later.find((x) => x.key === "fastStart+").at, kst("12-19T06:00"));
  assert.equal(later.find((x) => x.key === "target+").at, kst("12-19T08:00"));
  // 상태는 바뀌지 않음 (자동 기록 없음)
  assert.equal(a.cycles.length, 1);
  assert.equal(a.previousCycleStatus, STATUS.TAKEN);
  // 기본값(0)은 기존과 같음
  assert.equal(upcomingAlerts(a, kst("12-17T20:00")).some((x) => x.ifMissed), false);
});

test("L: 과거 기록 2개를 차례로 넣어도 중간 주기가 미복약으로 남지 않음", () => {
  // 12/18 10:00에 앱 처음 사용: 12/16 08:00 입력 → (자동 점검) → 12/17 08:00 입력
  let s = recordDose(emptyState(), kst("12-16T08:00"), kst("12-18T10:00"));
  s = applyMissedCycles(s, kst("12-18T10:01"));
  assert.equal(s.cycles.filter((c) => c.status === STATUS.SKIPPED).length, 1); // 12/17 주기 자동 미복약
  s = recordDose(s, kst("12-17T08:00"), kst("12-18T10:02"));
  const visible = s.cycles.filter((c) => !c.voided);
  assert.equal(visible.length, 2);
  assert.ok(visible.every((c) => c.status === STATUS.TAKEN));
  assert.equal(s.lastActualDoseTime, kst("12-17T08:00"));
  assert.equal(s.previousCycleStatus, STATUS.TAKEN);
  assert.equal(s.finalTargetDoseTime, kst("12-18T08:00"));
  assert.equal(s.timingNotice, null); // 목표시간(12/17 08:00)과 같아서 안내 없음
  // 입력 경고: 자동 미복약 주기의 가능시간 안이면 "가능시간 밖" 경고 없음
  let s2 = applyMissedCycles(recordDose(emptyState(), kst("12-16T08:00"), kst("12-18T10:00")), kst("12-18T10:01"));
  assert.deepEqual(doseInputCheck(s2, kst("12-17T08:00"), { now: kst("12-18T10:02") }).warnings, []);
});

test("L2: 이전 버전에서 잘못 남은 미복약 표시는 불러올 때 정리 (진짜 미복약은 유지)", () => {
  const s = applyMissedCycles(afterA(), kst("12-18T12:01")); // 12/18 진짜 미복약
  const bad = recordDose(s, kst("12-18T09:00"), kst("12-18T13:00")); // (구버전이면 미복약이 남음)
  bad.cycles.forEach((c) => { delete c.voided; if (c.correctedFromSkipped) { c.status = STATUS.SKIPPED; c.doseId = null; } });
  const fixed = normalizeState(JSON.parse(JSON.stringify(bad)));
  assert.equal(fixed.cycles.filter((c) => c.status === STATUS.SKIPPED && !c.voided).length, 0);
  const real = normalizeState(JSON.parse(JSON.stringify(s)));
  assert.equal(real.cycles.filter((c) => c.status === STATUS.SKIPPED && !c.voided).length, 1);
});

test("M: 위젯 데이터 - 현재 주기, 놓쳤을 때 이어질 주기, 마지막 복약", () => {
  const w = widgetPayload(afterA());
  assert.equal(w.cycles[0].fastingStart, kst("12-18T06:00"));
  assert.equal(w.cycles[0].target, kst("12-18T08:00"));
  assert.equal(w.cycles[0].windowEnd, kst("12-18T12:00"));
  assert.equal(w.cycles[1].target, kst("12-19T08:00")); // 놓치면 다음 날 같은 시각
  assert.equal(w.cycles[1].ifMissed, true);
  assert.equal(w.lastDose.time, kst("12-17T08:00"));
  assert.equal(w.lastDose.postFastEnd, kst("12-17T09:00"));
  assert.equal(widgetPayload(emptyState()).cycles.length, 0);
});

test("N: 업데이트 버전 비교", () => {
  assert.equal(isNewerVersion("v1.0.10", "1.0.9"), true);
  assert.equal(isNewerVersion("v1.0.9", "1.0.9"), false);
  assert.equal(isNewerVersion("v1.0.8", "1.0.9"), false);
  assert.equal(isNewerVersion("v1.1.0", "1.0.99"), true);
  assert.equal(isNewerVersion("latest", "1.0.9"), false);
  assert.equal(isNewerVersion(undefined, "1.0.9"), false);
});

test("O: 과거 기록을 몰아서 넣으면 빠진 날은 미복약, 그 다음 목표는 다음 날 같은 시각", () => {
  let s = recordDose(emptyState(), kst("12-13T11:00"), kst("12-18T10:00"));
  s = recordDose(s, kst("12-15T11:36"), kst("12-18T10:01")); // 12/14 빠짐
  const vis = s.cycles.filter((c) => !c.voided);
  assert.equal(vis.filter((c) => c.status === STATUS.SKIPPED).length, 1);
  assert.equal(vis.find((c) => c.status === STATUS.SKIPPED).targetTime, kst("12-14T11:00"));
  const taken = vis.find((c) => c.doseId === s.doses[1].id);
  assert.equal(taken.targetTime, kst("12-15T11:00")); // 놓친 목표(12/14 11:00) +24시간
  assert.equal(s.finalTargetDoseTime, kst("12-16T11:36"));
});

test("P: 복약 가능시간은 직전 복약 +22 ~ +28시간, 목표를 바꿔도 그대로", () => {
  const a = afterA(); // 12/17 08:00 복약
  let sch = scheduleFor(a);
  assert.equal(sch.windowStart, kst("12-18T06:00"));
  assert.equal(sch.windowEnd, kst("12-18T12:00"));
  const adj = adjustTarget(a, kst("12-18T10:30"), kst("12-17T20:00"));
  sch = scheduleFor(adj);
  assert.equal(sch.windowStart, kst("12-18T06:00"));
  assert.equal(sch.windowEnd, kst("12-18T12:00"));
  assert.equal(sch.fastingStart, kst("12-18T08:30")); // 금식은 목표 기준
  // 가능시간 밖 목표는 막음
  assert.equal(targetInputCheck(a, kst("12-18T13:00"), { now: kst("12-17T20:00") }).errors.length, 1);
  assert.equal(targetInputCheck(a, kst("12-18T11:00"), { now: kst("12-17T20:00") }).errors.length, 0);
});

test("큰 숫자: 자동은 금식 시작 → 복약 → 복약 가능시간 끝, 고른 항목은 지나면 자동", async () => {
  const { countdownFor } = await import("../logic.js");
  const H = 3600e3, T = Date.parse("2026-12-20T01:30:00Z");
  const p = { fastingStart: T - 2 * H, windowStart: T - 1.5 * H, windowEnd: T + 4.5 * H, target: T, postEnd: T + H, taken: false };
  assert.equal(countdownFor(p, T - 3 * H).key, "fast");
  assert.equal(countdownFor(p, T - H).key, "dose");
  const late = countdownFor(p, T + H);
  assert.deepEqual([late.key, late.suffix], ["windowEnd", "까지"]);
  assert.equal(countdownFor(p, T - 3 * H, "window").key, "windowStart");
  assert.equal(countdownFor(p, T - H, "window").key, "windowEnd");
  assert.equal(countdownFor(p, T - 3 * H, "post").at, T + H);
  assert.equal(countdownFor(p, T - H, "fast").key, "dose"); // 지났으면 자동
  const taken = { ...p, taken: true, postEnd: T + 1.2 * H };
  assert.equal(countdownFor(taken, T + 0.5 * H, "window").key, "post");
  assert.equal(countdownFor(taken, T + 2 * H), null);
});

test("상태: 금식 대기 중 → 금식 중(복약 전) → 복약 시간 지남 / 복약 완료 → 금식 종료, 미복약", async () => {
  const { statusFor } = await import("../logic.js");
  const H = 3600e3, T = Date.parse("2026-12-20T01:30:00Z");
  const p = { target: T, fastingStart: T - 2 * H, windowEnd: T + 4 * H, postEnd: T + H, taken: false, afterSkip: false };
  const k = (q, now) => statusFor(q, now).key;
  assert.equal(k(p, T - 5 * H), "end");
  assert.equal(k(p, T - 4 * H), "wait");
  assert.equal(k(p, T - 2 * H), "pre");
  assert.equal(k(p, T + H), "late");
  assert.equal(k({ ...p, afterSkip: true }, T - 5 * H), "miss");
  assert.equal(k({ ...p, afterSkip: true }, T - 3 * H), "wait");
  assert.equal(k({ ...p, taken: true, postEnd: T + 0.5 * H }, T), "post");
  assert.equal(k({ ...p, taken: true, postEnd: T + 0.5 * H }, T + H), "end");
});

test("Q: 건너뛰면 다음 목표는 놓친 목표의 다음 날 같은 시각 (늦게 복약한 경우도)", () => {
  // 12/17 11:00 복약 (목표 08:00보다 늦게) → 다음 목표 12/18 11:00
  let s = recordDose(emptyState(), kst("12-17T11:00"), kst("12-17T11:00"));
  assert.equal(s.defaultTargetDoseTime, kst("12-18T11:00"));
  // 12/18 복약 가능시간(09:00~15:00)이 끝남 → 다음 목표는 12/19 11:00
  s = applyMissedCycles(s, kst("12-18T15:01"));
  assert.equal(s.previousCycleStatus, STATUS.SKIPPED);
  assert.equal(s.nextCycleIntervalHours, 24);
  assert.equal(s.defaultTargetDoseTime, kst("12-19T11:00"));
  const sch = scheduleFor(s);
  assert.equal(sch.fastingStart, kst("12-19T09:00"));
  assert.equal(sch.windowStart, kst("12-19T09:00"));
  assert.equal(sch.windowEnd, kst("12-19T15:00"));
});

test("R: 48시간으로 저장된 예전 데이터를 읽어도 목표시간이 그대로", () => {
  const old = {
    schemaVersion: 1,
    doses: [{ id: "d1", time: kst("12-17T08:00"), recordedAt: kst("12-17T08:00") }],
    cycles: [{ id: "c1", status: STATUS.SKIPPED, doseId: null, targetTime: kst("12-18T08:00"),
      windowStart: kst("12-18T06:00"), windowEnd: kst("12-18T12:00"), recordedAt: kst("12-18T12:01") }],
    lastActualDoseTime: kst("12-17T08:00"),
    previousCycleStatus: STATUS.SKIPPED,
    nextCycleIntervalHours: 48, // 예전 버전이 저장한 값
    consecutiveSkips: 1,
    defaultTargetDoseTime: kst("12-19T08:00"),
    adjustedTargetDoseTime: null,
    finalTargetDoseTime: kst("12-19T08:00"),
    targetAdjustmentHistory: [],
  };
  const s = normalizeState(old);
  assert.equal(s.finalTargetDoseTime, kst("12-19T08:00")); // 목표는 바뀌지 않음
  assert.equal(s.nextCycleIntervalHours, 24);
  assert.equal(s.nextTargetBaseTime, kst("12-18T08:00"));
  const sch = scheduleFor(s);
  assert.equal(sch.windowStart, kst("12-19T06:00"));
  assert.equal(sch.windowEnd, kst("12-19T12:00"));
  // 기록은 그대로 남아 있음
  assert.equal(s.cycles.length, 1);
  assert.equal(s.doses.length, 1);
});

test("S: 금식 중 목표를 바꾸면 이전 복약 안내 대신 목표 조정 안내 (늦춤/앞당김/되돌리기)", () => {
  // 12/18 07:45 (15분 일찍) 복약 → 목표 12/19 07:45, 금식 05:45부터
  const s = recordDose(afterA(), kst("12-18T07:45"), kst("12-18T07:45"));
  assert.equal(s.timingNotice.kind, "recorded");
  const now = kst("12-19T06:30");
  for (const [to, fast] of [["12-19T08:30", "12-19T06:30"], ["12-19T07:15", "12-19T05:15"]]) {
    const n = adjustTarget(s, kst(to), now).timingNotice;
    assert.deepEqual(n, {
      kind: "target_adjusted", createdAt: now,
      fromTargetTime: kst("12-19T07:45"), targetTime: kst(to), fastingStart: kst(fast),
    });
  }
  const later = adjustTarget(s, kst("12-19T08:30"), now);
  const reset = adjustTarget(later, null, kst("12-19T06:40")).timingNotice;
  assert.equal(reset.kind, "target_reset");
  assert.equal(reset.targetTime, kst("12-19T07:45"));
  // 같은 시간으로 저장하면 바뀐 것이 없으므로 새 안내를 만들지 않는다
  assert.equal(adjustTarget(s, kst("12-19T07:45"), now).timingNotice.kind, "recorded");
  // 실제 복약 안내는 그대로: 바꾼 목표와 비교한다
  const taken = recordDose(later, kst("12-19T08:00"), kst("12-19T08:00"));
  assert.equal(taken.timingNotice.kind, "recorded");
  assert.equal(taken.timingNotice.deviationMinutes, -30);
  // 복약 없이 주기가 끝나면 지난 목표 조정 안내는 지운다
  assert.equal(applyMissedCycles(later, kst("12-19T11:46")).timingNotice, null);
  assert.equal(applyMissedCycles(s, kst("12-19T11:46")).timingNotice.kind, "recorded");
});

test("S2: 비교할 이전 목표가 없으면 (첫 목표 설정) 조정 안내를 만들지 않음", () => {
  assert.equal(adjustTarget(emptyState(), kst("12-19T08:00"), kst("12-18T20:00")).timingNotice, null);
});
