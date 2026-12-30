/**
 * 카페 자동 업로드 현황 (navercafe_auto PC 프로그램의 작업 상태를 웹으로)  — 2026-12-15
 * ------------------------------------------------------------
 * 보기 전용. PC 프로그램(C:\antigravity\navercafe_auto)이 쓰는 '카페작업리스트' · '작업로그' 탭을 읽기만 한다.
 * 주소: 이 웹앱 주소 + ?view=upload   (JSON: ?view=upload&json=1 → 통합 대시보드가 읽음)
 * 아이디·비밀번호는 화면/JSON 어디에도 내보내지 않는다(웹앱이 로그인 없이 열리므로).
 *
 * 분류 기준은 프로그램의 sheet_manager.get_tasks() 와 같다.
 *   · 단계 수 = max(G열 단계를 쉼표로 나눈 수, H열 업로드 수)
 *   · J~M(1~4차) 칸에 '완료' → 완료한 단계
 *   · 모든 단계 완료 또는 N열 남은 업로드 수 = 0 → 완료된 작업
 *   · 그 외: 날짜가 적힌 미완료 단계 = 예약된 작업, 날짜 없는 첫 미완료 단계 = 대기중인 작업
 *   · 화면 집계는 프로그램 화면과 같게, 예약 시각이 이미 지난 작업은 '대기중' 에 넣는다(밀림 표시)
 *   · 칸에 '에러' = 업로드 2회 실패(프로그램이 기록), 칸 메모에 '캡챠' = 사전 로그인 중 캡차(수동 로그인 필요)
 *
 * 판정 (2026-12-15 사용자와 정한 기준)
 *   이상(빨강)    : 예약 시각이 60분 넘게 지났는데 처리 안 된 작업이 있고, 최근 30분 동안 업로드 기록도 없음
 *                  → 프로그램이 꺼졌거나 예약 모드가 꺼졌거나 멈춤 (프로그램은 1분마다 예약을 확인함)
 *   확인 필요(노랑): 캡차 수동 로그인 필요 / 업로드 에러 / 예약이 밀렸지만 최근 30분 안에 업로드가 있음(처리 중)
 *   정상(초록)    : 그 외
 *   (캡차·에러가 있는 예약은 '밀린 예약' 에서 뺀다 — 이미 따로 알리므로)
 */

const UP_TAB = '카페작업리스트';
const UP_LOG_TAB = '작업로그';
const UP_OVERDUE_MIN = 60;    // 예약이 이 시간(분) 넘게 밀리면 '밀린 예약'
const UP_ACTIVE_MIN = 30;     // 최근 이 시간(분) 안에 작업로그가 있으면 프로그램이 살아서 처리 중
const UP_CACHE_SEC = 30;
// 열 위치(0부터) — 프로그램 기본값과 같다. 머리글은 2행.
// 프로그램 살아 있음 신호(v1.60~): 1행 Q1 = 'PC이름|YYYY-MM-DD HH:MM:SS|예약모드 ON/OFF|v버전' 2분마다, 닫으면 '종료'
const UP_BEAT_COL = 16;       // Q (0부터)
const UP_BEAT_STALE_MIN = 6;  // 2분마다 쓰므로 6분(3번 연속) 없으면 꺼진 것으로 봄
const UC = { no: 0, name: 1, cafe: 4, board: 5, preset: 6, count: 7, sched: [9, 10, 11, 12], remain: 13 };

function uploadPage_() {
  return HtmlService.createHtmlOutputFromFile('Upload')
    .setTitle('카페 자동 업로드 현황')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

/** 화면(google.script.run) · JSON 주소 공용 */
function getUploadData(force) {
  const cache = CacheService.getScriptCache();
  if (!force) {
    const hit = cache.get('upload');
    if (hit) return hit;
  }
  const out = JSON.stringify(uploadStatus_());
  try { cache.put('upload', out, UP_CACHE_SEC); } catch (e) {}
  return out;
}

/* 시트 읽기 — { v: 작업리스트 글자들, notes: 줄마다 J~M 메모, logs: 작업로그 마지막 15줄(B~H) }
   2026-12-30 구글 서버 안에서 잰 시간: 시트 API 를 주소로 직접 받기 0.4초 / SpreadsheetApp 3~4초 / 고급 서비스(Sheets.…) 8초.
   그래서 직접 받는다. 실패하면 SpreadsheetApp 으로 읽는다.
   appsscript.json 의 Sheets 고급 서비스는 코드에서 부르지 않지만, 시트 API 를 켜 두는 역할이라 지우지 말 것. */
const UP_LOG_ROWS = 15;

function readUpload_() {
  const t0 = Date.now();
  let r;
  try { r = readUploadApi_(); r.via = 'api'; }
  catch (e) {
    console.warn('시트 API 읽기 실패 → 예전 방식으로 읽음: ' + e);
    r = readUploadApp_(); r.via = 'app';
  }
  r.ms = Date.now() - t0;
  return r;
}

function readUploadApi_() {
  const url = 'https://sheets.googleapis.com/v4/spreadsheets/' + SHEET_ID +
    '?ranges=' + encodeURIComponent("'" + UP_TAB + "'!A1:Q") + '&ranges=' + encodeURIComponent("'" + UP_LOG_TAB + "'!B1:H") +
    '&fields=' + encodeURIComponent('sheets(properties.title,data.rowData.values(formattedValue,note))');
  const got = UrlFetchApp.fetch(url, { headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, muteHttpExceptions: true });
  if (got.getResponseCode() !== 200) throw new Error('HTTP ' + got.getResponseCode() + ' ' + got.getContentText().slice(0, 200));
  const res = JSON.parse(got.getContentText());
  const rowsOf = function (title) {
    const s = (res.sheets || []).filter(function (x) { return x.properties.title === title; })[0];
    if (!s) throw new Error("'" + title + "' 탭을 받지 못함");
    return ((s.data || [])[0] || {}).rowData || [];
  };
  const cells = function (row, width, key) {
    const out = [];
    for (let i = 0; i < width; i++) out.push(((row.values || [])[i] || {})[key] || '');
    return out;
  };
  const list = rowsOf(UP_TAB);
  if (!list.length) throw new Error('작업리스트가 비어 있음');
  return {
    v: list.map(function (r) { return cells(r, UP_BEAT_COL + 1, 'formattedValue'); }),
    notes: list.map(function (r) { return cells(r, UP_BEAT_COL + 1, 'note').slice(UC.sched[0], UC.sched[0] + 4); }),
    logs: lastLogs_(rowsOf(UP_LOG_TAB).map(function (r) { return cells(r, 7, 'formattedValue'); }))
  };
}

function readUploadApp_() {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const sh = ss.getSheetByName(UP_TAB);
  if (!sh) throw new Error("'" + UP_TAB + "' 탭이 없습니다");
  const last = sh.getLastRow();
  const lg = ss.getSheetByName(UP_LOG_TAB);
  return {
    v: sh.getRange(1, 1, last, UP_BEAT_COL + 1).getDisplayValues(),
    notes: sh.getRange(1, UC.sched[0] + 1, last, 4).getNotes(),
    logs: lg && lg.getLastRow() >= 1 ? lastLogs_(lg.getRange(1, 2, lg.getLastRow(), 7).getDisplayValues()) : []
  };
}

/** 수식 칸 때문에 마지막 줄이 실제 기록보다 아래로 잡힌다 → 프로그램처럼 이름(B열) 기준으로 마지막 기록을 찾는다. 1행은 뺀다 */
function lastLogs_(rows) {
  let n = rows.length;
  while (n && !String(rows[n - 1][0]).trim()) n--;
  return rows.slice(Math.max(1, n - UP_LOG_ROWS), Math.max(1, n));
}

function uploadStatus_() {
  const src = readUpload_();
  const v = src.v;
  const start = findHeader_(v) + 1;                              // 0부터 센 첫 데이터 줄
  const now = Date.now();

  const ready = [], reserved = [], done = [];
  for (let i = start; i < v.length; i++) {
    const row = v[i];
    if (!row[UC.no] && !row[UC.name] && !row[2]) continue;      // No·이름·아이디 모두 비면 빈 줄
    const presetStr = String(row[UC.preset] || '').trim();
    const stages = presetStr ? presetStr.split(',').map(function (s) { return s.trim(); }) : [''];
    const total = totalStages_(row[UC.count], stages.length);

    let completed = 0, lastUpload = '';
    const incomplete = [];
    for (let s = 0; s < total && s < UC.sched.length; s++) {
      const cell = String(row[UC.sched[s]] || '');
      if (cell.replace(/\s/g, '').indexOf('완료') >= 0) {
        completed++;
        const d = parseUpDate_(cell.trim().split('\n')[0]);
        if (d && d > lastUpload) lastUpload = d;
        continue;
      }
      incomplete.push({ idx: s, date: parseUpDate_(cell), cell: cell.trim(),
                        captcha: /캡챠|캡차/.test((src.notes[i] || [])[s] || '') });
    }
    const remainRaw = String(row[UC.remain] || '').trim();
    const base = { row: i + 1, no: row[UC.no], name: row[UC.name], cafe: row[UC.cafe], board: row[UC.board],
                   period: presetStr, total: total };

    if (completed >= total || remainRaw === '0') {
      done.push(Object.assign({}, base, { lastUpload: lastUpload }));
      continue;
    }
    let firstPending = false;
    incomplete.forEach(function (st) {
      const err = st.cell.indexOf('에러') >= 0 ? st.cell.replace(/\n/g, ' ') : '';
      const t = Object.assign({}, base, {
        stage: stages[st.idx] || presetStr, stageNo: st.idx + 1, remain: total - completed,
        nextRun: st.date, error: err, captcha: st.captcha
      });
      if (st.date) {
        const due = kstMs_(st.date);
        t.lateMin = due != null && due < now ? Math.floor((now - due) / 60000) : 0;
        reserved.push(t);
      } else if (!firstPending) {
        firstPending = true;
        ready.push(t);
      }
    });
  }
  // 프로그램 화면(on_tasks_loaded)과 같게: 예약 시각이 이미 지난 작업은 '예약됨' 이 아니라 '대기중' 표에 넣는다
  for (let k = reserved.length - 1; k >= 0; k--) {
    if (kstMs_(reserved[k].nextRun) <= now) { reserved[k].pastDue = true; ready.unshift(reserved[k]); reserved.splice(k, 1); }
  }
  reserved.sort(function (a, b) { return a.nextRun < b.nextRun ? -1 : a.nextRun > b.nextRun ? 1 : 0; });
  done.sort(function (a, b) { return a.lastUpload > b.lastUpload ? -1 : a.lastUpload < b.lastUpload ? 1 : 0; });

  // 작업로그 최근 기록 (B 이름 · C 아이디(안 보냄) · D 카페 · E 게시판 · F 남은 수 · G URL 또는 실패 이유 · H 시각)
  const logs = [];
  let lastLogAt = null;
  if (src.logs.length) {
    src.logs.forEach(function (r) {
      if (!r[0] && !r[6]) return;
      const ok = /^https?:\/\//.test(String(r[5]).trim());
      logs.push({ name: r[0], cafe: r[2], board: r[3], ok: ok, url: ok ? String(r[5]).trim() : '', reason: ok ? '' : r[5], at: r[6] });
    });
    logs.reverse();
    for (let k = 0; k < logs.length; k++) {
      const ms = kstMs_(logs[k].at);
      if (ms != null && (lastLogAt == null || ms > lastLogAt)) lastLogAt = ms;
    }
  }

  // 프로그램 켜짐/꺼짐 (Q1)
  const beatRaw = String((v[0] || [])[UP_BEAT_COL] || '').trim();
  const bp = beatRaw.split('|');
  const program = { raw: beatRaw, pc: (bp[0] || '').trim(), at: (bp[1] || '').trim(), state: (bp[2] || '').trim(), version: (bp[3] || '').trim() };
  const beatMs = kstMs_(program.at);
  program.ageMin = beatMs == null ? null : Math.floor((now - beatMs) / 60000);
  if (!beatRaw) program.status = 'unknown';
  else if (/종료/.test(program.state)) program.status = 'closed';
  else if (program.ageMin == null || program.ageMin > UP_BEAT_STALE_MIN) program.status = 'stale';
  else if (/OFF/i.test(program.state)) program.status = 'modeOff';
  else program.status = 'on';

  // 판정
  const captcha = reserved.concat(ready).filter(function (t) { return t.captcha; });
  const errors = reserved.concat(ready).filter(function (t) { return t.error; });
  const overdue = ready.filter(function (t) { return t.pastDue && !t.error && !t.captcha && t.lateMin > UP_OVERDUE_MIN; });
  const activeMin = lastLogAt == null ? null : Math.floor((now - lastLogAt) / 60000);
  const active = activeMin != null && activeMin <= UP_ACTIVE_MIN;
  const reasons = [];
  let level = 'ok';
  const at5 = function (t) { return t ? t.slice(5, 16) : '시각 미상'; };
  if (program.status === 'closed') {
    level = 'bad';
    reasons.push({ level: 'bad', text: '프로그램 꺼짐 — ' + program.pc + ' 에서 ' + at5(program.at) + ' 에 종료' });
  } else if (program.status === 'stale') {
    level = 'bad';
    reasons.push({ level: 'bad', text: '프로그램 꺼진 것 같음 — ' + program.pc + ' 에서 ' + minText_(program.ageMin || 0) + '째 신호 없음 (PC 꺼짐·멈춤)' });
  } else if (program.status === 'modeOff') {
    level = 'warn';
    reasons.push({ level: 'warn', text: '프로그램은 켜져 있지만 예약 모드가 꺼져 있어요 (' + program.pc + ')' });
  } else if (program.status === 'unknown') {
    level = 'warn';
    reasons.push({ level: 'warn', text: '프로그램 켜짐 여부를 알 수 없음 — PC 프로그램을 v1.60 이상으로 업데이트하면 표시돼요' });
  }
  const names = function (list) {
    return list.slice(0, 3).map(function (t) { return t.name; }).join(', ') + (list.length > 3 ? ' 외 ' + (list.length - 3) + '명' : '');
  };
  if (overdue.length) {
    const worst = Math.max.apply(null, overdue.map(function (t) { return t.lateMin; }));
    if (active) {
      if (level === 'ok') level = 'warn';
      reasons.push({ level: 'warn', text: '예약 ' + overdue.length + '건이 밀리는 중 (최대 ' + minText_(worst) + ') — 최근 ' + activeMin + '분 전 업로드가 있어 처리 중으로 봄' });
    } else {
      level = 'bad';
      reasons.push({ level: 'bad', text: '예약 ' + overdue.length + '건이 ' + UP_OVERDUE_MIN + '분 넘게 밀림 (최대 ' + minText_(worst) +
        ') · 최근 ' + UP_ACTIVE_MIN + '분 업로드 없음 → 프로그램이 꺼졌거나 예약 모드가 꺼진 것 같아요' });
    }
  }
  if (captcha.length) {
    if (level === 'ok') level = 'warn';
    reasons.push({ level: 'warn', text: '캡차 — 수동 로그인 필요 ' + captcha.length + '명: ' + names(captcha) });
  }
  if (errors.length) {
    if (level === 'ok') level = 'warn';
    reasons.push({ level: 'warn', text: '업로드 에러 ' + errors.length + '건: ' + names(errors) });
  }
  if (program.status === 'on') reasons.unshift({ level: 'ok', text: '프로그램 켜짐 · 예약모드 ON — ' + program.pc + ' (' + program.version + ', ' + (program.ageMin || 0) + '분 전 신호)' });
  if (!reasons.some(function (x) { return x.level !== 'ok'; })) reasons.push({ level: 'ok', text: '예약이 제때 처리되고 있어요' });

  const nextUp = reserved.filter(function (t) { return !t.lateMin; })[0];
  return {
    generatedAt: Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm:ss'),
    readVia: src.via, readMs: src.ms,                        // 시트를 어떤 방식으로 몇 밀리초에 읽었는지 (느릴 때 확인용)
    level: level, reasons: reasons, program: program,
    counts: { ready: ready.length, reserved: reserved.length, done: done.length,
              captcha: captcha.length, error: errors.length, overdue: overdue.length },
    lastUploadAt: lastLogAt == null ? '' : Utilities.formatDate(new Date(lastLogAt), 'Asia/Seoul', 'yyyy-MM-dd HH:mm'),
    lastUploadMin: activeMin,
    nextRun: nextUp ? nextUp.nextRun : '',
    captchaSummary: String((v[0] || [])[14] || ''),          // O1 — 프로그램이 적는 캡차 실패 목록
    ready: ready, reserved: reserved, done: done.slice(0, 200), doneTotal: done.length, logs: logs
  };
}

function findHeader_(v) {
  for (let i = 0; i < Math.min(5, v.length); i++) {
    const row = v[i].join('|');
    if (row.indexOf('이름') >= 0 && row.indexOf('카페명') >= 0) return i;
  }
  return 1;   // 못 찾으면 2행
}

// 프로그램과 같은 방식: H열이 숫자면 그 수, 'a/b' 면 b, 단 쉼표 단계 수보다 작지 않게
function totalStages_(h, presetCnt) {
  const s = String(h || '').trim();
  if (/^\d+$/.test(s)) return Math.max(presetCnt, +s);
  const m = s.match(/\/\s*(\d+)\s*$/);
  if (m) return Math.max(presetCnt, +m[1]);
  return presetCnt;
}

// 'YYYY-MM-DD HH:MM(:SS)' · 'YYYY.MM.DD' · 'YYYY/MM/DD' 등 → 'YYYY-MM-DD HH:MM' 또는 'YYYY-MM-DD' (칸 전체가 날짜여야 함)
function parseUpDate_(s) {
  s = String(s || '').trim();
  let m = s.match(/^(\d{4})[-.\/](\d{1,2})[-.\/](\d{1,2})(?:\s+(\d{1,2}):(\d{2})(?::\d{2})?)?$/);
  const p = function (x) { return ('0' + x).slice(-2); };
  if (m) return m[1] + '-' + p(m[2]) + '-' + p(m[3]) + (m[4] != null ? ' ' + p(m[4]) + ':' + m[5] : '');
  m = s.match(/^(\d{1,2})[-.\/](\d{1,2})$/);
  if (m) return new Date().getFullYear() + '-' + p(m[1]) + '-' + p(m[2]);
  return '';
}

function kstMs_(s) {
  const m = String(s || '').match(/(\d{4})-(\d{2})-(\d{2})(?:\s+(\d{1,2}):(\d{2}))?/);
  if (!m) return null;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], (m[4] ? +m[4] : 0) - 9, m[5] ? +m[5] : 0);
}

function minText_(min) {
  if (min < 60) return min + '분';
  if (min < 1440) return Math.floor(min / 60) + '시간 ' + (min % 60) + '분';
  return Math.floor(min / 1440) + '일';
}

/** 편집기에서 확인용 */
function TEST_업로드현황() {
  const d = uploadStatus_();
  Logger.log(JSON.stringify({ level: d.level, reasons: d.reasons, counts: d.counts, lastUploadAt: d.lastUploadAt, nextRun: d.nextRun }));
}
