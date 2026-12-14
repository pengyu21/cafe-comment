/**
 * 카페 댓글 대시보드 (웹앱)
 * ------------------------------------------------------------
 * 댓글 감시기들이 채우는 구글 시트 3개 탭(성예사 · 카페 · 카페(자동))을 읽어서 보여준다.
 * 읽기 전용 — 시트에는 아무것도 쓰지 않는다.
 *
 * 시트 구조 (각 탭 공통)
 *   1행  D1 = 감시기 상태("N행 닉네임\n업데이트 시각: …" 또는 "대기 중…")
 *        E1 = "신규 댓글 (N개)", G1 = "스킵 개수 (N개)"
 *   2행  머리글
 *   3행~ A 이름 · B 닉네임 · C 카페 URL · D 업로드 날짜 · E 제목
 *        F 최신 댓글 닉네임 · G 최신 댓글 날짜 · H 최신 댓글 내용
 *        I 신규 댓글 여부(O/X) · J 댓글 수 · K 조회 수 · L 스킵 여부
 */

const SHEET_ID = 'YOUR_GOOGLE_ID';
// name = 시트 탭 이름, label = 화면 표시 이름,
// staleMin = D1 기록이 이 시간(분)보다 오래되면 '멈춤 의심'
//   (성예사는 별도 Apps Script 가 대략 1시간마다 기록 → 넉넉히 3시간)
const TABS = [
  { name: '성예사', label: '성예사', staleMin: 180 },
  { name: '카페', label: '네이버 카페', staleMin: 15 },
  { name: '카페(자동)', label: '네이버 카페(자동)', staleMin: 15 }
];
const CACHE_SEC = 60; // 여러 명이 동시에 열어도 시트를 1분에 한 번만 읽는다

function doGet() {
  return HtmlService.createHtmlOutputFromFile('Index')
    .setTitle('커뮤니티 댓글 대시보드')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

/** 화면에서 google.script.run.getData() 로 부른다. force=true 면 캐시 무시. */
function getData(force) {
  const cache = CacheService.getScriptCache();
  if (!force) {
    const hit = getCached_(cache);
    if (hit) return hit;
  }
  const data = JSON.stringify(readSheet_());
  putCached_(cache, data);
  return data;
}

function readSheet_() {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const tabs = TABS.map(function (tab) {
    const name = tab.name;
    const sh = ss.getSheetByName(name);
    if (!sh) return { name: name, label: tab.label, staleMin: tab.staleMin, missing: true, posts: [] };

    const head = sh.getRange(1, 1, 1, 8).getDisplayValues()[0];
    const last = sh.getLastRow();
    const rows = last >= 3 ? sh.getRange(3, 1, last - 2, 12).getDisplayValues() : [];
    const posts = [];
    rows.forEach(function (r, i) {
      if (!r[2]) return; // URL 없는 줄은 빈 줄
      posts.push({
        row: i + 3,
        name: r[0], nick: r[1], url: r[2], date: r[3], title: r[4],
        cNick: r[5], cDate: r[6], cText: r[7],
        isNew: r[8] === 'O',
        cCount: toNum_(r[9]), hit: toNum_(r[10]),
        skip: String(r[11]).toUpperCase() === 'TRUE'
      });
    });
    return { name: name, label: tab.label, staleMin: tab.staleMin, status: head[3], newLabel: head[4], skipLabel: head[6], posts: posts };
  });
  return { generatedAt: new Date().toISOString(), tabs: tabs };
}

function toNum_(s) {
  const n = parseInt(String(s).replace(/[^0-9]/g, ''), 10);
  return isNaN(n) ? 0 : n;
}

// CacheService 는 값 하나에 100KB 제한 → 잘라서 저장한다.
function putCached_(cache, str) {
  const size = 90000, parts = {};
  const n = Math.ceil(str.length / size);
  if (n > 20) return; // 너무 크면 캐시하지 않음
  for (let i = 0; i < n; i++) parts['d' + i] = str.slice(i * size, (i + 1) * size);
  parts.dn = String(n);
  cache.putAll(parts, CACHE_SEC);
}

function getCached_(cache) {
  const n = parseInt(cache.get('dn'), 10);
  if (!n) return null;
  const keys = [];
  for (let i = 0; i < n; i++) keys.push('d' + i);
  const got = cache.getAll(keys);
  let s = '';
  for (let i = 0; i < n; i++) {
    if (got['d' + i] == null) return null;
    s += got['d' + i];
  }
  return s;
}
