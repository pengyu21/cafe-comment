/**
 * 카페 댓글 대시보드 (웹앱)
 * ------------------------------------------------------------
 * 댓글 감시기들이 채우는 구글 시트 3개 탭(성예사 · 카페 · 카페(자동))을 읽어서 보여준다.
 * 시트에 쓰는 것은 정지/실행 버튼뿐 — '감시제어' 탭에 [감시기 탭 | 실행/정지 | 바꾼 시각 | 바꾼 곳] 을 적는다.
 *   감시기(v1.0.10~)가 1분마다 이 값을 보고 일시정지하거나 이어서 실행한다.
 * 텔레그램 알림: watchMonitors() 가 5분마다 D1 상태를 보고 켜짐/꺼짐/멈춤이 바뀌면 알린다.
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
// cacheSec = 이 시간(초) 동안은 시트를 다시 읽지 않고 저장해 둔 값을 보여준다
const TABS = [
  { name: '성예사', label: '성예사', staleMin: 180, cacheSec: 600 },
  { name: '카페', label: '네이버 카페', staleMin: 15, cacheSec: 30 },
  { name: '카페(자동)', label: '네이버 카페(자동)', staleMin: 15, cacheSec: 30 }
];
// 정지/실행 버튼을 보여줄 탭 (성예사는 별도 Apps Script 가 수집 → 버튼 없음)
const CONTROL_TAB = '감시제어';
const CONTROLLABLE = ['카페', '카페(자동)'];

function doGet(e) {
  // 클라우드 감시 켜기/끄기/상태: ?cloud=start|stop|status&key=CLOUD_KEY (Secret.js — 깃허브에 안 올라감)
  const q = (e && e.parameter) || {};
  if (q.cloud && typeof CLOUD_KEY !== 'undefined' && q.key === CLOUD_KEY) {
    let out;
    if (q.cloud === 'start') out = cloudStart();
    else if (q.cloud === 'stop') out = cloudStop();
    else out = { trigger: cloudRunning_(), state: JSON.parse(PropertiesService.getScriptProperties().getProperty('cloud_state') || '{}') };
    return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
  }
  // 카페 자동 업로드 현황(navercafe_auto) — 업로드현황.js · Upload.html
  if (q.view === 'upload') {
    if (q.json) return ContentService.createTextOutput(getUploadData(false)).setMimeType(ContentService.MimeType.JSON);
    return uploadPage_();
  }
  return HtmlService.createHtmlOutputFromFile('Index')
    .setTitle('커뮤니티 댓글 대시보드')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

/** 화면에서 google.script.run.getData() 로 부른다. force=true 면 캐시 무시. */
function getData(force) {
  const cache = CacheService.getScriptCache();
  let ss = null;
  const parts = TABS.map(function (tab, i) {
    const key = 't' + i + '_';
    let s = force ? null : getCached_(cache, key);
    if (!s) {
      ss = ss || SpreadsheetApp.openById(SHEET_ID);
      s = JSON.stringify(readTab_(ss, tab));
      putCached_(cache, key, s, tab.cacheSec);
    }
    return s;
  });
  let control = force ? null : cache.get('control');
  if (!control) {
    ss = ss || SpreadsheetApp.openById(SHEET_ID);
    control = JSON.stringify(readControl_(ss));
    cache.put('control', control, 10);
  }
  return '{"generatedAt":' + JSON.stringify(new Date().toISOString()) + ',"control":' + control + ',"tabs":[' + parts.join(',') + ']}';
}

/** '감시제어' 탭 → { '카페': { cmd: '정지', at: '2026-12-14 17:02', by: '대시보드' }, … } */
function readControl_(ss) {
  const out = {};
  const sh = ss.getSheetByName(CONTROL_TAB);
  if (!sh || sh.getLastRow() < 2) return out;
  sh.getRange(2, 1, sh.getLastRow() - 1, 4).getDisplayValues().forEach(function (r) {
    if (r[0]) out[r[0]] = { cmd: String(r[1]).trim() === '정지' ? '정지' : '실행', at: r[2], by: r[3] };
  });
  return out;
}

/** 화면의 정지/실행 버튼 → google.script.run.setCommand('카페', '정지') */
function setCommand(tabName, cmd) {
  if (CONTROLLABLE.indexOf(tabName) < 0) throw new Error('버튼으로 바꿀 수 없는 탭: ' + tabName);
  if (cmd !== '정지' && cmd !== '실행') throw new Error('명령은 정지 또는 실행만 가능');
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const ss = SpreadsheetApp.openById(SHEET_ID);
    let sh = ss.getSheetByName(CONTROL_TAB);
    if (!sh) {
      sh = ss.insertSheet(CONTROL_TAB);
      sh.getRange(1, 1, 1, 4).setValues([['감시기 탭', '명령(실행/정지)', '바꾼 시각', '바꾼 곳']]);
    }
    const last = sh.getLastRow();
    const names = last >= 2 ? sh.getRange(2, 1, last - 1, 1).getDisplayValues().map(function (r) { return r[0]; }) : [];
    const i = names.indexOf(tabName);
    const row = i >= 0 ? i + 2 : Math.max(last, 1) + 1;
    const now = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm');
    sh.getRange(row, 1, 1, 4).setValues([[tabName, cmd, now, '대시보드']]);
    SpreadsheetApp.flush();
    CacheService.getScriptCache().remove('control');
    return readControl_(ss);
  } finally {
    lock.releaseLock();
  }
}

function readTab_(ss, tab) {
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
}

function toNum_(s) {
  const n = parseInt(String(s).replace(/[^0-9]/g, ''), 10);
  return isNaN(n) ? 0 : n;
}

// CacheService 는 값 하나에 100KB 제한 → 잘라서 저장한다.
function putCached_(cache, key, str, sec) {
  const size = 90000, parts = {};
  const n = Math.ceil(str.length / size);
  if (n > 20) return; // 너무 크면 캐시하지 않음
  for (let i = 0; i < n; i++) parts[key + 'd' + i] = str.slice(i * size, (i + 1) * size);
  parts[key + 'dn'] = String(n);
  cache.putAll(parts, sec);
}

function getCached_(cache, key) {
  const n = parseInt(cache.get(key + 'dn'), 10);
  if (!n) return null;
  const keys = [];
  for (let i = 0; i < n; i++) keys.push(key + 'd' + i);
  const got = cache.getAll(keys);
  let s = '';
  for (let i = 0; i < n; i++) {
    if (got[key + 'd' + i] == null) return null;
    s += got[key + 'd' + i];
  }
  return s;
}

/* ============================================================
 * 텔레그램 알림
 * ------------------------------------------------------------
 * 설정 (한 번만):
 *   1) 텔레그램 @BotFather 에서 봇을 만들고 토큰을 받는다
 *   2) Apps Script 편집기 → 프로젝트 설정 → 스크립트 속성 → TG_TOKEN = 토큰
 *   3) 텔레그램에서 만든 봇에게 아무 말이나 보낸다 (단톡방이면 봇을 초대하고 한마디)
 *   4) 편집기에서 tgSetup 실행 → 채팅방 저장 + 테스트 메시지 + 5분 트리거 설치
 * ============================================================ */
const WATCH_MIN = 5;

function tgSetup() {
  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty('TG_TOKEN') && typeof TG_TOKEN_DEFAULT !== 'undefined') props.setProperty('TG_TOKEN', TG_TOKEN_DEFAULT);
  if (!props.getProperty('TG_CHAT') && typeof TG_CHAT_DEFAULT !== 'undefined') props.setProperty('TG_CHAT', TG_CHAT_DEFAULT);
  const token = props.getProperty('TG_TOKEN');
  if (!token) throw new Error('스크립트 속성에 TG_TOKEN 을 먼저 넣어 주세요');
  const res = JSON.parse(UrlFetchApp.fetch('https://api.telegram.org/bot' + token + '/getUpdates', { muteHttpExceptions: true }).getContentText());
  if (!res.ok) throw new Error('토큰이 올바르지 않아요: ' + (res.description || ''));
  const ups = (res.result || []).filter(function (u) { return (u.message || u.my_chat_member || u.channel_post); });
  if (!props.getProperty('TG_CHAT')) {
    if (!ups.length) throw new Error('봇에게 먼저 아무 메시지나 보낸 뒤 다시 실행해 주세요');
    const last = ups[ups.length - 1];
    const chat = (last.message || last.my_chat_member || last.channel_post).chat;
    props.setProperty('TG_CHAT', String(chat.id));
  }
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'watchMonitors') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('watchMonitors').timeBased().everyMinutes(WATCH_MIN).create();
  props.deleteProperty('WATCH_STATE');
  tgSend_('✅ 댓글 감시기 알림이 연결됐어요.\n' + WATCH_MIN + '분마다 확인해서 켜짐 · 꺼짐 · 멈춤이 바뀌면 알려드려요.\n\n' + currentSummary_());
}

/** 알림 끄기 */
function tgStop() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'watchMonitors') ScriptApp.deleteTrigger(t);
  });
}

function tgSend_(text) {
  const props = PropertiesService.getScriptProperties();
  const token = props.getProperty('TG_TOKEN'), chat = props.getProperty('TG_CHAT');
  if (!token || !chat) return;
  UrlFetchApp.fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
    method: 'post', muteHttpExceptions: true,
    payload: { chat_id: chat, text: text, disable_web_page_preview: 'true' }
  });
}

// D1 → on(작동) / off(중지·종료) / chrome(크롬 재시도) / stale(멈춤 의심)
function monitorStatus_(d1, staleMin) {
  const text = String(d1 || '');
  const m = text.match(/(\d{4})-(\d{2})-(\d{2})\s+(\d{1,2}):(\d{2})/);
  const at = m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4] - 9, +m[5])) : null; // 서울 시간
  const mins = at ? Math.floor((Date.now() - at.getTime()) / 60000) : null;
  if (/중지됨|종료됨/.test(text)) return { st: 'off', why: text.split('\n')[0], mins: mins };
  if (mins == null || mins > staleMin) return { st: 'stale', mins: mins };
  if (/일시정지/.test(text)) return { st: 'off', why: '일시정지 (대시보드에서 정지)', mins: mins };
  if (/크롬 재시도|읽기 실패/.test(text)) return { st: 'chrome', why: text.split('\n')[0], mins: mins };
  return { st: 'on', mins: mins };
}

function agoText_(mins) {
  if (mins == null) return '기록 없음';
  if (mins < 60) return mins + '분';
  if (mins < 1440) return Math.floor(mins / 60) + '시간';
  return Math.floor(mins / 1440) + '일';
}

function describe_(tab, s) {
  if (s.st === 'on') return '🟢 ' + tab.label + ' — 작동 중';
  if (s.st === 'off') return '⚪ ' + tab.label + ' — 꺼짐 (' + s.why + ')';
  if (s.st === 'chrome') return '🟠 ' + tab.label + ' — ' + s.why;
  return '🔴 ' + tab.label + ' — 멈춤 의심 (' + agoText_(s.mins) + '째 기록 없음)';
}

function readStatuses_() {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  return TABS.map(function (tab) {
    const sh = ss.getSheetByName(tab.name);
    return sh ? monitorStatus_(sh.getRange('D1').getDisplayValue(), tab.staleMin) : { st: 'stale', mins: null };
  });
}

function currentSummary_() {
  const sts = readStatuses_();
  return TABS.map(function (t, i) { return describe_(t, sts[i]); }).join('\n');
}

// ⚠️ 2026-12-14 꺼 둠: 통합 대시보드(통합대시보드/appsscript/알림.js)가 같은 방에 같은 내용을
//    보내서 알림이 두 번씩 왔다 → 카페 감시기 상태 알림은 통합 대시보드 한 곳에서만 보낸다.
//    다시 켜려면 true 로 바꾸고 배포(python release.py --web).
const WATCH_ENABLED = false;

/** 5분마다 트리거로 실행: 상태가 바뀐 감시기만 알린다 */
function watchMonitors() {
  if (!WATCH_ENABLED) return;
  const props = PropertiesService.getScriptProperties();
  const prev = JSON.parse(props.getProperty('WATCH_STATE') || '{}');
  const sts = readStatuses_();
  const next = {}, lines = [];
  TABS.forEach(function (tab, i) {
    const s = sts[i], was = prev[tab.name];
    next[tab.name] = s.st;
    if (!was || was === s.st) return; // 처음 보거나 그대로면 조용히
    if (s.st === 'on') lines.push((was === 'off' ? '🟢 ' + tab.label + ' — 감시기 켜짐' : '🟢 ' + tab.label + ' — 정상으로 돌아왔어요'));
    else lines.push(describe_(tab, s));
  });
  props.setProperty('WATCH_STATE', JSON.stringify(next));
  if (lines.length) tgSend_('[댓글 감시기]\n' + lines.join('\n'));
}
