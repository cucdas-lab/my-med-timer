// 휴대폰 브라우저 안(localStorage)에만 저장한다. 서버로 보내지 않는다.
import { normalizeState } from "./logic.js";

export const STORAGE_KEY = "myMedTimer.v1";

export function loadState(storage = globalThis.localStorage) {
  try {
    const raw = storage.getItem(STORAGE_KEY);
    return normalizeState(raw ? JSON.parse(raw) : null);
  } catch {
    return normalizeState(null);
  }
}

export function saveState(state, storage = globalThis.localStorage) {
  storage.setItem(STORAGE_KEY, JSON.stringify(state));
}
