// 복약 사이클(예: 2주 복약 + 1주 휴약) 규칙 테스트. 일차는 날짜 기준으로 센다.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  emptyState, normalizeState, recordDose, applyMissedCycles, adjustTarget, editDoseTime, setRegimen, normalizeRegimen, regimenPreview,
  cycleHistory, historyGroups, restFor, scheduleFor, upcomingAlerts, widgetPayload, statusFor, countdownFor, doseInputCheck, targetInputCheck, STATUS,
} from "../logic.js";

// 2027년 한국시간
const kst = (s) => new Date(`2027-${s}:00+09:00`).toISOString();
const at = (s) => new Date(kst(s)).getTime();
const day = (d) => `01-${String(d).padStart(2, "0")}`;
const REG = { enabled: true, onWeeks: 2, offWeeks: 1, startDate: "2027-01-04" };
// 1/4부터 매일 09:00 복약 (skip에 든 날은 기록 없음)
function run(from, to, { skip = [], time = "09:00", state = setRegimen(emptyState(), REG, at("01-04T00:00")) } = {}) {
  for (let d = from; d <= to; d++) if (!skip.includes(d)) state = recordDose(state, kst(`${day(d)}T${time}`), at(`${day(d)}T${time}`));
  return state;
}
const labels = (s, now = at("02-20T00:00")) => {
  const h = cycleHistory(s, now);
  return s.cycles.filter((c) => !c.voided).map((c) => h.labels[c.id]?.text);
};

test("사이클을 켜지 않으면 기존과 같이 동작한다", () => {
  const s = run(4, 17, { state: emptyState() });
  assert.equal(s.finalTargetDoseTime, kst("01-18T09:00"));
  assert.equal(restFor(s), null);
  assert.deepEqual(cycleHistory(s), { labels: {}, rests: [], cycles: [] });
  assert.equal(widgetPayload(s).cycles[0].rest, null);
});

test("D14까지는 +24시간, D14 복약 후 다음 목표는 휴약 7일을 건너뛴 C2 D1 같은 시각", () => {
  assert.equal(run(4, 16).finalTargetDoseTime, kst("01-17T09:00"));
  const s = run(4, 17);
  assert.equal(s.finalTargetDoseTime, kst("01-25T09:00"));
  const r = restFor(s);
  assert.equal(r.start, at("01-18T00:00"));
  assert.equal(r.end, at("01-25T00:00"));
  assert.equal(r.prepStart, at("01-24T09:00"));
  assert.deepEqual([r.cycle, r.nextCycle, r.days, r.onDays], [1, 2, 7, 14]);
  assert.equal(scheduleFor(s).fastingStart, kst("01-25T07:00"));
});

test("휴약기에는 미복약이 생기지 않는다", () => {
  const s = run(4, 17);
  assert.equal(applyMissedCycles(s, at("01-25T08:00")).cycles.length, 14);
});

test("기록 표기: C1 D1 ~ C1 D14, 휴약기, C2 D1", () => {
  const s = run(25, 26, { state: run(4, 17, { skip: [16] }) });
  assert.deepEqual(labels(s), [...Array(14)].map((_, i) => `C1 D${i + 1}`).concat("C2 D1", "C2 D2"));
  assert.equal(s.cycles[12].status, STATUS.SKIPPED); // 건너뛴 날도 하루로 센다 (C1 D13)
  const { rests } = cycleHistory(s, at("01-26T10:00"));
  assert.deepEqual(rests, [{ cycle: 1, start: at("01-18T00:00"), lastDay: at("01-24T00:00"), days: 7 }]);
  assert.deepEqual(cycleHistory(s, at("01-17T10:00")).rests, []); // 아직 시작 안 한 휴약기는 보이지 않는다
});

test("D14를 건너뛰어도 D15부터 휴약기, C2 D1는 같은 시각", () => {
  const s = applyMissedCycles(run(4, 16), at("01-19T12:00"));
  assert.equal(s.cycles.filter((c) => c.status === STATUS.SKIPPED).length, 1);
  assert.equal(s.finalTargetDoseTime, kst("01-25T09:00"));
  assert.equal(restFor(s).start, at("01-18T00:00"));
});

test("C2 첫 복약이 늦어지면 실제 첫 복약일이 D1이고 휴약기도 밀린다", () => {
  let s = applyMissedCycles(run(4, 17), at("01-26T08:00"));
  assert.equal(s.finalTargetDoseTime, kst("01-26T09:00"));
  assert.equal(labels(s).at(-1), "C2 대기");
  s = recordDose(s, kst("01-26T09:00"), at("01-26T09:00"));
  assert.equal(labels(s).at(-1), "C2 D1");
  s = run(27, 31, { state: s });
  for (let d = 1; d <= 8; d++) s = recordDose(s, kst(`02-0${d}T09:00`), at(`02-0${d}T09:00`));
  assert.equal(labels(s).at(-1), "C2 D14"); // 2/8
  assert.equal(s.finalTargetDoseTime, kst("02-16T09:00"));
});

test("휴약기 중 복약 기록은 남지만 다음 사이클 일정은 그대로", () => {
  const before = run(4, 17);
  const t = kst("01-20T14:00");
  assert.match(doseInputCheck(before, t, { now: at("01-20T14:00") }).warnings.join(), /휴약기/);
  const s = recordDose(before, t, at("01-20T14:00"));
  assert.equal(s.finalTargetDoseTime, before.finalTargetDoseTime);
  assert.equal(scheduleFor(s).postDoseFastingEnd, kst("01-20T15:00"));
  assert.equal(labels(s).at(-1), "C1 D17");
  assert.equal(cycleHistory(s).labels[s.cycles.at(-1).id].phase, "rest");
  // 이어서 C2를 시작해도 D1
  assert.equal(labels(recordDose(s, kst("01-25T09:00"), at("01-25T09:00"))).at(-1), "C2 D1");
});

test("휴약기 복약 뒤에 빠뜨린 D14를 입력하면 미복약이 복약으로 바로잡힌다", () => {
  let s = applyMissedCycles(run(4, 16), at("01-20T14:00"));
  s = recordDose(s, kst("01-20T14:00"), at("01-20T14:00"));
  s = recordDose(s, kst("01-17T09:30"), at("01-20T15:00"));
  assert.equal(s.cycles.some((c) => c.status === STATUS.SKIPPED), false);
  assert.equal(s.lastActualDoseTime, kst("01-20T14:00"));
  assert.equal(s.finalTargetDoseTime, kst("01-25T09:30"));
});

test("자정을 넘겨 복약한 D14는 휴약기가 아니라 D14", () => {
  let s = run(4, 16, { time: "23:30" });
  s = recordDose(s, kst("01-18T00:20"), at("01-18T00:20"));
  assert.equal(labels(s).at(-1), "C1 D14");
  assert.equal(s.finalTargetDoseTime, kst("01-25T00:20"));
});

test("목표를 자정 앞으로 당겨 복약해도 C2 D1로 시작한다", () => {
  let s = run(4, 17, { time: "01:00" });
  s = adjustTarget(s, kst("01-24T23:10"), at("01-24T10:00"));
  s = recordDose(s, kst("01-24T23:10"), at("01-24T23:10"));
  assert.equal(labels(s).at(-1), "C2 D1");
  assert.equal(s.finalTargetDoseTime, kst("01-25T23:10"));
});

test("상태와 큰 숫자: 휴약기 → 24시간 전부터 복약 준비 → 기존 단계", () => {
  const s = run(4, 17), sch = scheduleFor(s), ms = (v) => new Date(v).getTime();
  const p = { target: ms(sch.finalTargetDoseTime), fastingStart: ms(sch.fastingStart), windowStart: ms(sch.windowStart), windowEnd: ms(sch.windowEnd),
    postEnd: null, taken: false, afterSkip: false, rest: restFor(s) };
  assert.equal(statusFor(p, at("01-17T12:00")).label, "휴약기");
  assert.equal(statusFor({ ...p, afterSkip: true }, at("01-17T14:00")).label, "복약 금지 · 처방 지침 확인"); // D14를 놓쳤으면 미복약 안내 유지
  assert.equal(statusFor(p, at("01-18T00:00")).label, "휴약기 1일차 / 7일");
  assert.equal(statusFor(p, at("01-20T14:00")).label, "휴약기 3일차 / 7일");
  assert.equal(statusFor(p, at("01-24T09:00")).label, "C2 복약 준비");
  assert.equal(statusFor(p, at("01-25T06:00")).label, "금식 대기 중");
  assert.equal(statusFor(p, at("01-25T08:00")).label, "금식 중 (복약 전)");
  assert.equal(countdownFor(p, at("01-20T14:00"), "fast").key, "cycle");
  assert.equal(countdownFor(p, at("01-20T14:00")).at, p.target);
  assert.equal(countdownFor(p, at("01-24T09:00")).key, "fast");
});

test("알림: 휴약기에는 없고 24시간 전 준비 알림부터 다시 시작", () => {
  const a = upcomingAlerts(run(4, 17), at("01-17T12:00"));
  assert.equal(a[0].key, "prep");
  assert.equal(a[0].at, kst("01-24T09:00"));
  assert.equal(a[1].key, "fastStart");
  assert.equal(a[1].at, kst("01-25T07:00"));
  assert.equal(upcomingAlerts(run(4, 10), at("01-10T12:00")).some((x) => x.key === "prep"), false);
  assert.equal(targetInputCheck(run(4, 17), kst("01-25T10:00"), { now: at("01-17T12:00") }).warnings.length, 0);
});

test("위젯: D14를 놓친 채 앱을 열지 않아도 휴약기 정보가 넘어간다", () => {
  const w = widgetPayload(run(4, 16));
  assert.equal(w.cycles[0].rest, null);
  assert.equal(w.cycles[1].target, kst("01-25T09:00"));
  assert.equal(w.cycles[1].rest.start, kst("01-18T00:00"));
});

test("휴약기 도중에 설정을 켜면 휴약기 날짜의 미복약을 정리하고, 바꾸면 되돌린다", () => {
  const now = at("01-20T14:00");
  const plain = applyMissedCycles(run(4, 17, { state: emptyState() }), now);
  assert.equal(plain.cycles.filter((c) => c.status === STATUS.SKIPPED).length, 3); // 1/18, 1/19, 1/20
  const on = applyMissedCycles(setRegimen(plain, REG, now), now);
  assert.equal(on.cycles.filter((c) => c.status === STATUS.SKIPPED && !c.voided).length, 0);
  assert.equal(on.previousCycleStatus, STATUS.TAKEN);
  assert.equal(on.finalTargetDoseTime, kst("01-25T09:00"));
  const off = applyMissedCycles(setRegimen(on, { ...REG, enabled: false }, now), now);
  assert.equal(off.cycles.filter((c) => c.status === STATUS.SKIPPED && !c.voided).length, 3);
  assert.equal(off.finalTargetDoseTime, plain.finalTargetDoseTime);
});

test("설정 값 점검, 미리보기, 저장 데이터 호환", () => {
  assert.deepEqual(normalizeRegimen(null), { enabled: false, onWeeks: 2, offWeeks: 1, startDate: null });
  assert.equal(normalizeRegimen({ ...REG, startDate: "2027-02-31" }).startDate, null);
  assert.equal(normalizeRegimen({ ...REG, startDate: null }).enabled, false);
  assert.equal(normalizeRegimen({ ...REG, onWeeks: 0 }).onWeeks, 2);
  assert.deepEqual(regimenPreview(REG), { onStart: at("01-04T00:00"), onEnd: at("01-17T00:00"), offStart: at("01-18T00:00"), offEnd: at("01-24T00:00"), next: at("01-25T00:00") });
  const s = run(4, 17);
  assert.deepEqual(normalizeState(JSON.parse(JSON.stringify(s))), s);
  const old = JSON.parse(JSON.stringify(run(4, 6, { state: emptyState() }))); delete old.regimen; delete old.restGap;
  assert.equal(normalizeState(old).regimen.enabled, false);
});

test("복약시간 수정 후에도 휴약기 계산이 유지된다", () => {
  const s = run(4, 17);
  const e = editDoseTime(s, s.doses.at(-1).id, kst("01-17T10:00"), at("01-17T11:00"));
  assert.equal(e.finalTargetDoseTime, kst("01-25T10:00"));
});

test("복약 기록 묶음: 최근 3일(오늘 포함) + 사이클별, 사이클을 끄면 이전 기록", () => {
  const s = run(25, 28, { state: run(4, 17, { skip: [16] }) });
  const h = historyGroups(s, at("01-28T14:00"));
  assert.deepEqual(h.recent.map((r) => r.label.text), ["C2 D4", "C2 D3", "C2 D2"]);
  assert.deepEqual(h.groups.map((g) => [g.title, g.ongoing, g.taken, g.missed, g.rows.length]), [["C2", true, 4, 0, 4], ["C1", false, 13, 1, 15]]);
  assert.equal(h.groups[1].rows[0].rest.days, 7);
  assert.deepEqual([h.groups[1].start, h.groups[1].lastDay], [at("01-04T00:00"), at("01-24T00:00")]);
  // 휴약기에는 최근 3일에 휴약기 줄이 보인다
  assert.deepEqual(historyGroups(run(4, 17), at("01-22T10:00")).recent.map((r) => Boolean(r.rest)), [true]);
  // 다음 사이클 첫 복약 전
  const wait = historyGroups(applyMissedCycles(run(4, 17), at("01-25T14:00")), at("01-25T14:00")).groups[0];
  assert.deepEqual([wait.title, wait.start, wait.missed], ["C2", null, 1]);
  // C1 시작 전 기록
  const early = historyGroups(setRegimen(s, { ...REG, startDate: "2027-01-06" }, at("01-28T14:00")), at("01-28T14:00")).groups.at(-1);
  assert.deepEqual([early.title, early.taken], ["C1 이전", 2]);
  // 사이클을 쓰지 않음: 최근 3일보다 오래된 것만
  const off = historyGroups(run(4, 10, { state: emptyState() }), at("01-10T14:00"));
  assert.deepEqual([off.recent.length, off.groups.length, off.groups[0].title, off.groups[0].rows.length], [3, 1, "이전 기록", 4]);
  assert.deepEqual(historyGroups(emptyState()), { recent: [], groups: [] });
});
