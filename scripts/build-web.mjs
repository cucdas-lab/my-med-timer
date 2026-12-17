// 웹앱 파일을 www/로 복사한다 (안드로이드 앱에 넣을 파일).
// 웹 주소(GitHub Pages) 버전은 저장소 루트 파일을 그대로 쓴다.
import { cpSync, mkdirSync, rmSync } from "node:fs";
const FILES = ["index.html", "style.css", "app.js", "logic.js", "storage.js", "native.js", "manifest.webmanifest", "icon.svg", "sw.js"];
rmSync("www", { recursive: true, force: true });
mkdirSync("www");
for (const f of FILES) cpSync(f, `www/${f}`);
console.log("www/ ready:", FILES.length, "files");
