/**
 * 클라우드 댓글 감시 (exe 없이 구글 Apps Script 에서 실행)  — 2026-12-14
 * ------------------------------------------------------------
 * 감시기 exe(v1.0.10)가 하던 일을 그대로 한다: 각 탭 3행부터 C열 카페 글 주소를 읽어
 *   B 작성자 · D 작성일 · E 제목 · F~H 최신 댓글(작성자·시각·내용) · J 댓글 수 · K 조회 수 를 적고,
 *   D1 에 진행 상태를 남긴다. 한 바퀴를 다 돌면 INTERVAL_MIN 분 쉬었다가 3행부터 다시.
 * 네이버 카페 공개 글은 로그인 없이 카페 웹페이지가 쓰는 내부 API 로 읽힌다(구글 서버에서 시험 완료).
 *
 * 보수적인 간격 (크롤링에 지장 없도록)
 *   · 1분마다 글 ROWS_PER_RUN(6)개만 → 예전 exe(크롬, 1분에 약 12개)의 절반 속도, 평균 약 7초에 요청 1번
 *   · 댓글 수가 시트와 같으면 댓글 목록은 다시 받지 않는다
 *   · 네이버가 403/429 등 제한 응답을 주면 BACKOFF_MIN(30)분 동안 전부 쉰다
 *   · 트리거 실행 시간: 1회 약 3~6초 × 하루 1440회 ≈ 2시간 (회사 계정 한도 하루 6시간)
 *
 * 켜고 끄기
 *   · cloudStart(): 1분 트리거 설치 + '감시제어' 탭에 [운영 방식 | 클라우드] 기록 → exe(v1.0.11~)는 켜도 시트에 쓰지 않음
 *   · cloudStop():  트리거 삭제 + [운영 방식 | exe] → 다시 exe 로 감시 가능
 *   · 탭별 일시정지는 웹 대시보드의 정지/실행 버튼('감시제어' 탭의 명령)을 그대로 따른다
 */

const CLOUD_TABS = ['카페', '카페(기획자)', '카페(자동)'];
const INTERVAL_MIN = 60;     // 한 바퀴 다 돌면 쉬는 시간(분) — exe 설정값과 같음
const ROWS_PER_RUN = 6;      // 1분에 읽는 글 수(모든 탭 합계)
const BACKOFF_MIN = 30;      // 네이버 제한 응답 때 쉬는 시간(분)
const BEAT_MIN = 5;          // 대기·정지 중 D1 '확인' 시각을 남기는 간격(분)
const FAIL_SHOW = 5;         // 연속 실패가 이만큼 쌓이면 D1 에 '읽기 실패' 표시
const CLOUD_PC = '클라우드';
const NAVER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Referer': 'https://cafe.naver.com/'
};

// ── 켜기 / 끄기 ─────────────────────────────────────────────
function cloudStart() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'cloudTick') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('cloudTick').timeBased().everyMinutes(1).create();
  setRunMode_('클라우드');
  return '클라우드 감시 켬 (1분마다)';
}

function cloudStop() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'cloudTick') ScriptApp.deleteTrigger(t);
  });
  setRunMode_('exe');
  return '클라우드 감시 끔';
}

function cloudRunning_() {
  return ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'cloudTick'; });
}

function controlSheet_(ss) {
  let sh = ss.getSheetByName(CONTROL_TAB);
  if (!sh) {
    sh = ss.insertSheet(CONTROL_TAB);
    sh.getRange(1, 1, 1, 4).setValues([['감시기 탭', '명령(실행/정지)', '바꾼 시각', '바꾼 곳']]);
  }
  return sh;
}

function setRunMode_(mode) {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const sh = controlSheet_(ss);
  const last = sh.getLastRow();
  const names = last >= 2 ? sh.getRange(2, 1, last - 1, 1).getDisplayValues().map(function (r) { return r[0]; }) : [];
  const i = names.indexOf('운영 방식');
  const row = i >= 0 ? i + 2 : Math.max(last, 1) + 1;
  sh.getRange(row, 1, 1, 4).setValues([['운영 방식', mode, nowKst_(), '대시보드']]);
}

// ── 1분마다 ────────────────────────────────────────────────
function cloudTick() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(2000)) return;          // 앞 실행이 아직 안 끝났으면 이번은 건너뜀
  try { cloudTick_(); } finally { lock.releaseLock(); }
}

function cloudTick_() {
  const props = PropertiesService.getScriptProperties();
  const st = JSON.parse(props.getProperty('cloud_state') || '{}');
  st.tabs = st.tabs || {};
  const now = Date.now();
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const control = readControl_(ss);

  // 네이버 제한 응답 뒤 쉬는 중
  if (st.backoffUntil && st.backoffUntil > now) {
    const left = Math.ceil((st.backoffUntil - now) / 60000);
    CLOUD_TABS.forEach(function (tab) {
      const sh = ss.getSheetByName(tab);
      if (sh) beat_(sh, tabState_(st, tab), 'backoff', '대기 중... \n남은 시간: ' + left + '분 (네이버 응답 제한으로 쉼)');
    });
    return save_(props, st);
  }

  // 탭 분류: 정지 / 대기 / 작업
  const active = [];
  CLOUD_TABS.forEach(function (tab) {
    const sh = ss.getSheetByName(tab);
    if (!sh) return;
    const s = tabState_(st, tab);
    if ((control[tab] || {}).cmd === '정지') {
      return beat_(sh, s, 'pause', '일시정지 (대시보드에서 정지)');
    }
    if (s.waitUntil && s.waitUntil > now) {
      return beat_(sh, s, 'wait', '대기 중... \n남은 시간: ' + Math.ceil((s.waitUntil - now) / 60000) + '분');
    }
    if (s.waitUntil) { s.waitUntil = 0; s.row = 3; }
    // 이번에 쓸 만큼만 미리 읽는다 (A~K)
    const n = Math.min(ROWS_PER_RUN, sh.getMaxRows() - s.row + 1);
    const rows = n > 0 ? sh.getRange(s.row, 1, n, 11).getDisplayValues() : [['', '', '']];
    active.push({ tab: tab, sh: sh, s: s, rows: rows, i: 0, done: false });
  });

  // 탭을 번갈아 가며 최대 ROWS_PER_RUN 개
  const jobs = [];
  let progressed = true;
  while (jobs.length < ROWS_PER_RUN && progressed) {
    progressed = false;
    active.forEach(function (a) {
      if (a.done || jobs.length >= ROWS_PER_RUN || a.i >= a.rows.length) return;
      const r = a.rows[a.i];
      const rowNum = a.s.row + a.i;
      a.i++;
      if (!r[2]) {                       // C열 비었음 = 마지막 행 → 한 바퀴 끝
        a.done = true;
        a.s.waitUntil = now + INTERVAL_MIN * 60000;
        a.s.row = 3;
        beat_(a.sh, a.s, 'wait', '대기 중... \n남은 시간: ' + INTERVAL_MIN + '분', true);
        return;
      }
      jobs.push({ a: a, row: rowNum, url: r[2], prevCount: String(r[9]).replace(/[^0-9]/g, ''), prevNick: r[5] });
      progressed = true;
    });
  }
  if (!jobs.length) return save_(props, st);

  // 1) 글 정보 (한 번에)
  const cafeIds = JSON.parse(props.getProperty('cafe_ids') || '{}');
  jobs.forEach(function (j) {
    const p = parseCafeUrl_(j.url);
    if (!p) { j.err = '네이버 카페 글 주소가 아님'; return; }
    j.aid = p.aid;
    j.cid = p.cid || cafeIds[p.club] || resolveCafeId_(p.club, cafeIds);
    if (!j.cid) j.err = '카페 번호를 찾지 못함 (' + p.club + ')';
  });
  props.setProperty('cafe_ids', JSON.stringify(cafeIds));

  const artJobs = jobs.filter(function (j) { return !j.err; });
  const artRes = fetchAllSafe_(artJobs.map(function (j) {
    return 'https://apis.naver.com/cafe-web/cafe-articleapi/v2.1/cafes/' + j.cid + '/articles/' + j.aid + '?useCafeId=true&requestFrom=A';
  }));
  let limited = false;
  artJobs.forEach(function (j, k) {
    const res = artRes[k];
    if (res.limited) { limited = true; j.limited = true; return; }
    const body = res.json;
    const result = body && body.result || {};
    if (String(result.errorCode) === '4003') { j.gone = true; return; }
    const art = result.article;
    if (!art) { j.err = '글 정보 없음 (HTTP ' + res.code + (result.reason ? ', ' + String(result.reason).slice(0, 40) : '') + ')'; return; }
    const count = Number(art.commentCount || 0);
    j.data = {
      nick: (art.writer || {}).nick || '', title: art.subject || '',
      date: art.writeDate ? fmtMs_(art.writeDate) : '',
      hit: Number(art.readCount || 0).toLocaleString('en-US'),
      count: String(count)
    };
    if (count === 0) j.data.cmt = ['', '', '댓글이 없습니다.'];
    // 댓글 수가 시트와 같고 최신 댓글도 이미 적혀 있으면 댓글 목록은 다시 받지 않는다
    else j.needCmt = !(j.prevCount === String(count) && j.prevNick);
  });

  // 2) 최신 댓글 (필요한 글만)
  const cmtJobs = artJobs.filter(function (j) { return j.needCmt && !limited; });
  const cmtRes = fetchAllSafe_(cmtJobs.map(function (j) {
    return 'https://apis.naver.com/cafe-web/cafe-articleapi/v2/cafes/' + j.cid + '/articles/' + j.aid + '/comments/pages/1?requestFrom=A&orderBy=desc';
  }));
  cmtJobs.forEach(function (j, k) {
    const res = cmtRes[k];
    if (res.limited) { limited = true; j.limited = true; return; }
    const body = res.json || {};
    const items = (((body.result || body).comments || {}).items || []).filter(function (c) { return !c.isDeleted; });
    if (!items.length) { j.data.cmt = ['', '', '댓글이 없습니다.']; return; }
    // 대댓글이 부모 밑에 붙어 오므로 시각이 가장 늦은 댓글 (exe 와 같은 기준)
    let last = items[0];
    items.forEach(function (c) { if ((c.updateDate || 0) > (last.updateDate || 0)) last = c; });
    let text = last.content || '';
    if (!text && last.isSecret) text = '비밀댓글입니다.';
    j.data.cmt = [(last.writer || {}).nick || '', last.updateDate ? fmtMs_(last.updateDate) : '', text];
  });

  // 3) 시트에 쓰기 (C열은 수식이라 건드리지 않음)
  const lastDone = {};
  const retryFrom = {};   // 제한 응답 받은 글은 건너뛰지 않고 쉰 뒤 그 행부터 다시
  jobs.forEach(function (j) {
    const a = j.a;
    if (j.limited || retryFrom[a.tab]) { if (!retryFrom[a.tab]) retryFrom[a.tab] = j.row; return; }
    lastDone[a.tab] = j;
    if (j.gone) return;                                   // 삭제된 글: 건너뜀
    if (j.err || !j.data) { a.s.fail = (a.s.fail || 0) + 1; a.s.err = j.err || '알 수 없음'; return; }
    a.s.fail = 0;
    const d = j.data;
    a.sh.getRange(j.row, 2).setValue(txt_(d.nick));
    a.sh.getRange(j.row, 4, 1, 2).setValues([[txt_(d.date), txt_(d.title)]]);
    if (d.cmt) a.sh.getRange(j.row, 6, 1, 3).setValues([[txt_(d.cmt[0]), txt_(d.cmt[1]), txt_(d.cmt[2])]]);
    a.sh.getRange(j.row, 10, 1, 2).setValues([[txt_(d.count), txt_(d.hit)]]);
    j.ok = true;
  });

  // 4) 진행 위치 · D1 상태
  active.forEach(function (a) {
    if (retryFrom[a.tab]) { a.s.row = retryFrom[a.tab]; a.done = false; a.s.waitUntil = 0; }
    const j = lastDone[a.tab];
    if (!j) return;
    if (!a.done && !retryFrom[a.tab]) a.s.row = j.row + 1;
    if (a.done) return;
    let msg;
    if ((a.s.fail || 0) >= FAIL_SHOW) {
      msg = '읽기 실패 (' + a.s.fail + '회 연속)\n이유: ' + a.s.err + '\n확인: ' + nowKst_();
    } else {
      const nick = j.data ? j.data.nick : (j.gone ? '(삭제된 글)' : '');
      msg = j.row + '행 ' + nick + '\n업데이트 시각: ' + nowKst_();
    }
    a.sh.getRange('D1').setValue(txt_(msg + '\nPC: ' + CLOUD_PC));
    a.s.beatKey = 'work'; a.s.beatAt = now;
  });

  if (limited) st.backoffUntil = now + BACKOFF_MIN * 60000;
  save_(props, st);
}

// ── 도우미 ────────────────────────────────────────────────
function tabState_(st, tab) {
  if (!st.tabs[tab]) st.tabs[tab] = { row: 3, waitUntil: 0, fail: 0 };
  return st.tabs[tab];
}

function save_(props, st) { props.setProperty('cloud_state', JSON.stringify(st)); }

/** 대기·정지 중에는 상태가 바뀌었을 때와 BEAT_MIN 분마다만 D1 을 쓴다 */
function beat_(sh, s, key, text, force) {
  const now = Date.now();
  if (!force && s.beatKey === key && now - (s.beatAt || 0) < BEAT_MIN * 60000 - 20000) return;
  sh.getRange('D1').setValue(txt_(text + '\n확인: ' + nowKst_() + '\nPC: ' + CLOUD_PC));
  s.beatKey = key; s.beatAt = now;
}

/** 시트가 숫자·날짜로 바꾸지 않고 글자 그대로 저장하게 앞에 ' 를 붙인다(exe 의 RAW 쓰기와 같은 결과) */
function txt_(v) {
  v = v == null ? '' : String(v);
  return v === '' ? '' : "'" + v;
}

function nowKst_() { return Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm'); }
function fmtMs_(ms) { return Utilities.formatDate(new Date(ms), 'Asia/Seoul', 'yyyy.MM.dd. HH:mm'); }

function parseCafeUrl_(url) {
  let m = String(url).match(/cafe\.naver\.com\/(?:ca-fe\/cafes\/)?([A-Za-z0-9_\-]+)\/(?:articles\/)?(\d+)/);
  if (m) return /^\d+$/.test(m[1]) ? { cid: m[1], aid: m[2] } : { club: m[1], aid: m[2] };
  const c = String(url).match(/clubid=(\d+)/), a = String(url).match(/articleid=(\d+)/);
  return c && a ? { cid: c[1], aid: a[1] } : null;
}

function resolveCafeId_(club, cache) {
  try {
    const r = UrlFetchApp.fetch('https://apis.naver.com/cafe-web/cafe2/CafeGateInfo.json?cluburl=' + encodeURIComponent(club),
      { headers: NAVER_HEADERS, muteHttpExceptions: true });
    const id = JSON.parse(r.getContentText()).message.result.cafeInfoView.cafeId;
    if (id) cache[club] = id;
    return id;
  } catch (e) {
    return null;
  }
}

/** 여러 주소를 한 번에. 각 결과 { code, json, limited } */
function fetchAllSafe_(urls) {
  if (!urls.length) return [];
  let res;
  try {
    res = UrlFetchApp.fetchAll(urls.map(function (u) { return { url: u, headers: NAVER_HEADERS, muteHttpExceptions: true }; }));
  } catch (e) {
    return urls.map(function () { return { code: -1, json: null, limited: false }; });
  }
  return res.map(function (r) {
    const code = r.getResponseCode();
    let json = null;
    try { json = JSON.parse(r.getContentText()); } catch (e) {}
    // 403·429 이거나 JSON 이 아닌 응답(차단 페이지) = 제한으로 보고 쉰다. 404(삭제 글)는 정상 응답.
    const limited = code === 429 || code === 403 || (!json && code !== 404);
    return { code: code, json: json, limited: limited };
  });
}

/** 상태 점검용 (편집기에서 실행): 탭별 진행 행·대기·실패 */
function cloudStatus() {
  const st = JSON.parse(PropertiesService.getScriptProperties().getProperty('cloud_state') || '{}');
  Logger.log('트리거: ' + (cloudRunning_() ? '켜짐' : '꺼짐'));
  Logger.log(JSON.stringify(st, null, 1));
}
