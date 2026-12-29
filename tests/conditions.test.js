// 복약 조건 설정 (복약 간격, 복약 가능시간, 금식시간) 테스트
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  emptyState, normalizeState, recordDose, applyMissedCycles, adjustTarget, setConditions, setRegimen, defaultConditions, normalizeConditions,
  conditionsCheck, conditionAlerts, defaultAlertSettings, scheduleFor, upcomingAlerts, widgetPayload, statusFor, STATUS,
} from "../logic.js";

const kst = (s) => new Date(`2027-${s}:00+09:00`).toISOString();
const at = (s) => new Date(kst(s)).getTime();
const dosed = (t = "01-04T09:00") => recordDose(emptyState(), kst(t), at(t));
const C = (o) => ({ ...defaultConditions(), ...o });
const keys = (s, now) => upcomingAlerts(s, now).map((a) => [a.key, a.at]);

test("기본 조건: 24시간, 가능 -2/+4, 금식 -2/+1, 고정 상태. 이전 저장 데이터도 같다", () => {
  assert.deepEqual(defaultConditions(), { locked: true, intervalHours: 24, windowBeforeHours: 2, windowAfterHours: 4, fastBeforeHours: 2, fastAfterHours: 1 });
  const old = JSON.parse(JSON.stringify(dosed())); delete old.conditions; delete old.intervalAnchor;
  assert.deepEqual(normalizeState(old), dosed2(old));
  function dosed2(o) { return { ...emptyState(), ...o }; }
});

test("기본 조건 알림: 09:00 목표 → 07:00, 09:00, 12:30, 13:00, 복약 후 금식 10:00", () => {
  assert.deepEqual(keys(dosed(), at("01-04T09:01")), [
    ["postFastEnd", kst("01-04T10:00")], ["fastStart", kst("01-05T07:00")], ["target", kst("01-05T09:00")],
    ["windowEndingSoon", kst("01-05T12:30")], ["windowEnd", kst("01-05T13:00")],
  ]);
  assert.deepEqual(conditionAlerts(defaultConditions(), defaultAlertSettings(), kst("01-05T09:00")).map((a) => a.at),
    ["07:00", "09:00", "10:00", "12:30", "13:00"].map((h) => kst(`01-05T${h}`)));
});

test("값을 바꾸면 일정, 알림, 위젯이 새 값을 따른다", () => {
  const s = setConditions(dosed(), C({ intervalHours: 48, windowBeforeHours: 1, windowAfterHours: 3, fastBeforeHours: 3, fastAfterHours: 2 }), at("01-04T09:10"));
  const sch = scheduleFor(s);
  assert.equal(sch.finalTargetDoseTime, kst("01-06T09:00"));
  assert.equal(sch.fastingStart, kst("01-06T06:00"));
  assert.equal(sch.windowStart, kst("01-06T08:00"));
  assert.equal(sch.windowEnd, kst("01-06T12:00"));
  assert.deepEqual(keys(s, at("01-04T09:10")), [
    ["postFastEnd", kst("01-04T11:00")], ["fastStart", kst("01-06T06:00")], ["windowStart", kst("01-06T08:00")],
    ["target", kst("01-06T09:00")], ["windowEndingSoon", kst("01-06T11:30")], ["windowEnd", kst("01-06T12:00")],
  ]);
  const w = widgetPayload(s);
  assert.equal(w.postFastHours, 2);
  assert.equal(w.lastDose.postFastEnd, kst("01-04T11:00"));
  assert.equal(w.cycles[1].target, kst("01-08T09:00"));
  const f = upcomingAlerts(s, at("01-04T09:10"));
  assert.match(f[0].body, /2시간/);
  assert.doesNotMatch(f[1].body, /복약 가능시간/); // 아직 복약 가능시간 전
});

test("목표를 직접 바꿔 금식 시작과 복약 가능시간 시작이 달라지면 알림을 따로 보낸다", () => {
  const s = adjustTarget(dosed(), kst("01-05T10:00"), at("01-04T12:00"));
  assert.deepEqual(keys(s, at("01-04T12:00")).slice(0, 3), [["windowStart", kst("01-05T07:00")], ["fastStart", kst("01-05T08:00")], ["target", kst("01-05T10:00")]]);
});

test("0시간이면 해당 알림이 없다", () => {
  const s = setConditions(dosed(), C({ fastBeforeHours: 0, fastAfterHours: 0, windowBeforeHours: 0 }), at("01-04T09:00"));
  assert.deepEqual(keys(s, at("01-04T09:00")).map(([k]) => k), ["target", "windowEndingSoon", "windowEnd"]);
});

test("지난 기록은 바뀌지 않고, 건너뛴 뒤 간격을 바꿔도 마지막으로 놓친 목표가 기준이다", () => {
  let s = applyMissedCycles(dosed(), at("01-06T14:00")); // 1/5, 1/6 미복약
  const before = JSON.stringify(s.cycles);
  s = setConditions(s, C({ intervalHours: 48 }), at("01-06T14:00"));
  assert.equal(JSON.stringify(s.cycles), before);
  assert.equal(s.finalTargetDoseTime, kst("01-08T09:00"));
  s = applyMissedCycles(s, at("01-08T14:00"));
  assert.equal(s.finalTargetDoseTime, kst("01-10T09:00"));
  s = recordDose(s, kst("01-10T09:00"), at("01-10T09:00"));
  assert.equal(s.finalTargetDoseTime, kst("01-12T09:00"));
});

test("새 복약 가능시간 밖의 직접 설정 목표는 해제하고 이력에 남긴다", () => {
  let s = adjustTarget(dosed(), kst("01-05T12:00"), at("01-04T12:00"));
  assert.equal(setConditions(s, C({ fastAfterHours: 2 }), at("01-04T12:00")).finalTargetDoseTime, kst("01-05T12:00"));
  s = setConditions(s, C({ windowAfterHours: 2 }), at("01-04T12:00"));
  assert.equal(s.adjustedTargetDoseTime, null);
  assert.equal(s.finalTargetDoseTime, kst("01-05T09:00"));
  assert.equal(s.targetAdjustmentHistory.at(-1).reason, "cleared_by_conditions_change");
});

test("점검: 겹치는 값은 막고, 바로 미복약이 되면 경고한다", () => {
  const s = dosed(), now = at("01-05T11:30");
  assert.deepEqual(conditionsCheck(s, defaultConditions(), now), { errors: [], warnings: [] });
  assert.equal(conditionsCheck(s, C({ windowBeforeHours: 12, windowAfterHours: 12 }), now).errors.length, 1);
  assert.equal(conditionsCheck(s, C({ windowBeforeHours: 0, windowAfterHours: 0 }), now).errors.length, 1);
  assert.equal(conditionsCheck(s, C({ fastBeforeHours: 12, fastAfterHours: 12 }), now).errors.length, 1);
  assert.equal(conditionsCheck(s, C({ windowAfterHours: 1 }), now).warnings.length, 1);
  assert.deepEqual(normalizeConditions({ intervalHours: 12, windowAfterHours: 99, fastAfterHours: 1.5, locked: "x" }), defaultConditions());
});

test("금식 시간을 바꿔도 금식 대기 상태가 금식 시작 2시간 전부터 나온다", () => {
  const p = { target: at("01-05T09:00"), fastingStart: at("01-05T04:00"), windowEnd: at("01-05T13:00"), postEnd: null, taken: false };
  assert.equal(statusFor(p, at("01-05T02:30")).key, "wait");
  assert.equal(statusFor(p, at("01-05T04:30")).key, "pre");
});

test("사이클과 함께: 휴식기 뒤 첫 목표는 같은 시각", () => {
  let s = setRegimen(emptyState(), { enabled: true, onWeeks: 1, offWeeks: 1, startDate: "2027-01-04" }, 0);
  s = setConditions(s, C({ intervalHours: 48 }), 0);
  for (const d of ["04", "06", "08", "10"]) s = recordDose(s, kst(`01-${d}T09:00`), at(`01-${d}T09:00`));
  assert.equal(s.finalTargetDoseTime, kst("01-18T09:00"));
  assert.equal(s.cycles.some((c) => c.status === STATUS.SKIPPED), false);
});
