import tkinter as tk
from tkinter import ttk, scrolledtext, messagebox
import threading
import json
import os
import re
import queue
import subprocess
import time
import logging
import requests
from datetime import datetime
from pytz import timezone
import gspread
from oauth2client.service_account import ServiceAccountCredentials
from selenium import webdriver
from selenium.webdriver.chrome.options import Options
from selenium.webdriver.chrome.service import Service
from selenium.webdriver.common.by import By
from selenium.webdriver.support.ui import WebDriverWait
from selenium.webdriver.support import expected_conditions as EC
from selenium.common.exceptions import TimeoutException, NoSuchElementException, WebDriverException

import sys 
import traceback # 상세 디버깅용
from google.oauth2.service_account import Credentials # 라이브러리 교체

# 버전 표시 (런처가 깃허브에서 받은 app/version.json — 없으면 개발용)
def _read_version():
    try:
        p = os.path.join(os.path.dirname(os.path.abspath(__file__)), "version.json")
        with open(p, encoding="utf-8") as f:
            return json.load(f).get("version", "")
    except Exception:
        return ""
APP_VERSION = _read_version()

# ── 로그 제한 ─────────────────────────────────────────────────────
# 예전엔 comment_log.txt 가 끝없이 커졌다(75MB·150만 줄 실측) — 크롬이 굳으면
# 셀레니움 내부 재시도 경고와 같은 오류가 몇 초마다 쌓였기 때문.
LOG_FILE = 'comment_log.txt'
LOG_MAX_BYTES = 2 * 1024 * 1024   # 파일 하나 최대 2MB
LOG_BACKUPS = 2                   # comment_log.txt.1 · .2 까지만 보관 (최대 약 6MB)
LOG_MSG_MAX = 300                 # 한 줄 최대 글자 수 (셀레니움 Stacktrace 같은 긴 오류는 자른다)
LOG_REPEAT_SEC = 300              # 같은 메시지는 5분 동안 한 번만 남기고 반복 횟수로 요약
UI_LOG_LINES = 300                # 화면 로그 칸 하나에 남길 최대 줄 수
UI_POLL_MS = 300                  # 화면이 쌓인 로그를 가져오는 주기

def _trim_old_log():
    """옛 버전이 키워 놓은 거대한 로그 파일은 끝부분 1MB 만 남긴다."""
    try:
        if os.path.getsize(LOG_FILE) > LOG_MAX_BYTES * 3:
            with open(LOG_FILE, 'rb') as f:
                f.seek(-1024 * 1024, os.SEEK_END)
                tail = f.read()
            with open(LOG_FILE, 'wb') as f:
                f.write("(이전 로그가 너무 커서 앞부분을 지웠습니다)\n".encode('utf-8'))
                f.write(tail[tail.find(b'\n') + 1:])
    except Exception:
        pass

class _SizedFileHandler(logging.FileHandler):
    """크기 제한 로그 파일. logging.handlers.RotatingFileHandler 와 같은 일을 한다.
    ※ 런처 exe 에 logging.handlers 모듈이 들어 있지 않아서(v1.0.4 실행 오류 실측)
      exe 에 이미 있는 logging 만으로 직접 구현한다."""
    def __init__(self, filename, max_bytes, backups):
        super().__init__(filename, encoding='utf-8', delay=True)
        self.max_bytes, self.backups = max_bytes, backups

    def emit(self, record):
        try:
            if os.path.exists(self.baseFilename) and os.path.getsize(self.baseFilename) >= self.max_bytes:
                self._rotate()
        except Exception:
            pass
        super().emit(record)

    def _rotate(self):
        if self.stream is not None:
            self.stream.close()
            self.stream = None
        base = self.baseFilename
        for i in range(self.backups, 0, -1):   # .1 → .2, 원본 → .1 (가장 오래된 것은 지움)
            src = base if i == 1 else f"{base}.{i - 1}"
            dst = f"{base}.{i}"
            if os.path.exists(src):
                if os.path.exists(dst):
                    os.remove(dst)
                os.rename(src, dst)

_trim_old_log()
_log_handler = _SizedFileHandler(LOG_FILE, LOG_MAX_BYTES, LOG_BACKUPS)
logging.basicConfig(level=logging.INFO, format='%(asctime)s - %(message)s', handlers=[_log_handler])
# 셀레니움·urllib3 내부 경고(Retrying … Read timed out 등)는 파일을 도배하므로 막는다
for _name in ('urllib3', 'selenium', 'WDM', 'googleapiclient', 'google'):
    logging.getLogger(_name).setLevel(logging.ERROR)

# ── 크롬 시간 제한 ────────────────────────────────────────────────
# 예전엔 크롬이 굳으면 명령 하나에 120초 × (재시도 3번) = 최대 8분씩 멈췄다.
PAGE_LOAD_TIMEOUT = 40   # 페이지 열기 최대 대기(초)
COMMAND_TIMEOUT = 60     # 크롬에 보내는 명령 하나의 최대 대기(초) — PAGE_LOAD_TIMEOUT 보다 커야 함
QUIT_TIMEOUT = 15        # 크롬 정상 종료를 기다리는 시간. 넘으면 프로세스째 강제 종료
_NO_WINDOW = 0x08000000  # taskkill 실행 시 검은 창이 뜨지 않게

# ── 크롬 가볍게 (v1.0.9) ──────────────────────────────────────────
# 느린 PC 에서 크롬이 60초 안에 못 떠서 'DevToolsActivePort file doesn't exist' 로 실패했다.
#  ① 프로필 재사용: 매번 빈 프로필을 새로 만들지 않고 감시기마다 정해진 폴더를 다시 쓴다
#     (exe 가 공유 폴더에 있어도 느려지지 않게 PC 의 로컬 폴더에 둔다)
#  ② 이미지 끄기 · 페이지는 본문(DOM)까지만 기다리기(eager) — 광고·이미지 로딩을 안 기다림
#  ③ 크롬 백그라운드 기능(동기화·번역·확장 등) 끄기
#  ④ 감시기 두 개가 크롬을 동시에 띄우지 않고 한 번에 하나씩
PROFILE_ROOT = os.path.join(os.environ.get("LOCALAPPDATA") or os.path.expanduser("~"), "CafeComment")
_CHROME_START_LOCK = threading.Lock()
LIGHT_ARGS = [
    "--headless=new", "--disable-gpu", "--no-sandbox", "--disable-dev-shm-usage",
    "--blink-settings=imagesEnabled=false", "--disable-extensions", "--disable-sync",
    "--disable-background-networking", "--disable-default-apps", "--disable-component-update",
    "--no-first-run", "--no-default-browser-check", "--mute-audio", "--window-size=1280,900",
    # 페이지마다 프로세스를 따로 띄우지 않도록 사이트 격리를 끄고, 렌더러를 2개로 제한한다(테스트에서 가장 가볍고 빨랐음)
    "--disable-site-isolation-trials", "--renderer-process-limit=2",
    "--disable-features=Translate,MediaRouter,OptimizationHints,AutofillServerCommunication,IsolateOrigins,site-per-process",
]

# 실행 PC 이름 — D1 상태 맨 끝 줄에 'PC: 이름' 으로 붙인다.
# 감시기를 다른 PC 에서 켜 두는 일이 많아 통합 대시보드에서 어느 PC 인지 보여주기 위함.
# (첫 줄·'업데이트 시각' 줄은 그대로라 웹 대시보드·텔레그램 판정에는 영향 없음)
PC_NAME = os.environ.get("COMPUTERNAME", "") or "PC 미상"


def _with_pc(text):
    return f"{text}\nPC: {PC_NAME}"


# ── 크롬 없이 네이버 카페 API로 읽기 (v1.0.10) ──────────────────────
# 감시하는 글은 모두 공개 글이라 로그인 없이 카페 웹페이지가 내부에서 쓰는 주소로 읽을 수 있다.
# 글 하나 0.4초 · 메모리 거의 안 씀. 크롬은 API 로 못 읽은 글이 있을 때만 그때 띄운다.
# (공식 API 가 아니므로 네이버가 형식을 바꾸면 자동으로 크롬 방식으로 넘어간다)
API_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                  "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "Referer": "https://cafe.naver.com/",
}
API_TIMEOUT = 15
ROW_GAP_SEC = 5   # 글 하나 읽고 다음 글까지 쉬는 시간(네이버·구글 시트에 요청이 몰리지 않게)
_KST = timezone('Asia/Seoul')
_CAFE_URL_RE = re.compile(r"cafe\.naver\.com/(?:ca-fe/cafes/)?([A-Za-z0-9_\-]+)/(?:articles/)?(\d+)")
_cafe_id_cache = {}
_cafe_id_lock = threading.Lock()


# ── 대시보드 정지/실행 버튼 (v1.0.10) ─────────────────────────────
# 웹 대시보드의 버튼이 시트 '감시제어' 탭에 [감시기 탭 이름 | 실행/정지 | 바꾼 시각] 을 적는다.
# 감시기는 1분마다 이 값을 확인해 '정지'면 일시정지하고, '실행'으로 바뀌면 하던 행부터 이어서 한다.
# 정지 중에도 D1 에 '일시정지 …\n확인: 시각' 을 1분마다 적어, 프로그램이 꺼진 것과 구분되게 한다.
CONTROL_TAB = "감시제어"
CONTROL_CHECK_SEC = 60
_CONTROL_LOCK = threading.Lock()


def _cloud_mode(book):
    """'감시제어' 탭에 [운영 방식 | 클라우드] 가 있으면 True. 못 읽으면 False(예전처럼 exe 로 감시)."""
    try:
        ws = book.worksheet(CONTROL_TAB)
        for r in ws.get_all_values():
            if len(r) > 1 and r[0].strip() == "운영 방식" and r[1].strip() == "클라우드":
                return True
    except Exception:
        pass
    return False


class ArticleGone(Exception):
    """삭제되었거나 존재하지 않는 글"""


def _api_get(url, params=None):
    r = requests.get(url, params=params, headers=API_HEADERS, timeout=API_TIMEOUT)
    try:
        return r.status_code, r.json()
    except ValueError:
        raise RuntimeError(f"API 응답이 JSON 이 아님 (HTTP {r.status_code})")


def _cafe_id(club_url):
    """카페 주소(feko 등) → 카페 번호. 한 번 알아낸 번호는 기억해 둔다."""
    with _cafe_id_lock:
        if club_url in _cafe_id_cache:
            return _cafe_id_cache[club_url]
    _, j = _api_get("https://apis.naver.com/cafe-web/cafe2/CafeGateInfo.json", {"cluburl": club_url})
    cid = j["message"]["result"]["cafeInfoView"]["cafeId"]
    with _cafe_id_lock:
        _cafe_id_cache[club_url] = cid
    return cid


def _fmt_ms(ms):
    """밀리초 시각 → 카페 화면과 같은 '2026.02.24. 17:32' 형식"""
    return datetime.fromtimestamp(ms / 1000, _KST).strftime('%Y.%m.%d. %H:%M')


def read_article_api(url):
    """글 정보를 크롬과 같은 형식의 dict 로 돌려준다.
    네이버 카페 글 주소가 아니면 None(→ 크롬으로 읽음), 삭제된 글이면 ArticleGone."""
    m = _CAFE_URL_RE.search(url)
    if m:
        club, aid = m.group(1), m.group(2)
    else:
        q1 = re.search(r"clubid=(\d+)", url)
        q2 = re.search(r"articleid=(\d+)", url)
        if not (q1 and q2):
            return None
        club, aid = q1.group(1), q2.group(1)
    cid = club if club.isdigit() else _cafe_id(club)

    status, j = _api_get(f"https://apis.naver.com/cafe-web/cafe-articleapi/v2.1/cafes/{cid}/articles/{aid}",
                         {"useCafeId": "true", "requestFrom": "A"})
    res = j.get("result") or {}
    if str(res.get("errorCode")) == "4003":
        raise ArticleGone(res.get("reason") or "삭제된 글")
    if "article" not in res:
        raise RuntimeError(f"글 정보 없음 (HTTP {status}, {str(res.get('reason') or '')[:60]})")
    art = res["article"]

    count = int(art.get("commentCount") or 0)
    data = {
        "nickname": (art.get("writer") or {}).get("nick", ""),
        "title": art.get("subject", ""),
        "date": _fmt_ms(art["writeDate"]) if art.get("writeDate") else "",
        "hit": f"{int(art.get('readCount') or 0):,}",
        "cmt_nick": "", "cmt_date": "", "cmt_content": "댓글이 없습니다.", "cmt_count": str(count),
    }
    if count:
        # 글 정보에 딸린 댓글은 오래된 10개뿐이라, 최신순 댓글 목록을 따로 받는다
        _, cj = _api_get(f"https://apis.naver.com/cafe-web/cafe-articleapi/v2/cafes/{cid}/articles/{aid}/comments/pages/1",
                         {"requestFrom": "A", "orderBy": "desc"})
        items = ((cj.get("result") or cj).get("comments") or {}).get("items") or []
        items = [c for c in items if not c.get("isDeleted")]
        if items:
            # 대댓글이 부모 댓글 밑에 붙어 오므로 시각이 가장 늦은 댓글을 고른다(크롬 방식과 같음)
            last = max(items, key=lambda c: c.get("updateDate") or 0)
            text = last.get("content") or ""
            if not text and last.get("isSecret"):
                text = "비밀댓글입니다."
            data["cmt_nick"] = (last.get("writer") or {}).get("nick", "")
            data["cmt_date"] = _fmt_ms(last["updateDate"]) if last.get("updateDate") else ""
            data["cmt_content"] = text
    return data


def _short(msg):
    """로그 한 줄로 줄인다: 첫 줄만, 최대 LOG_MSG_MAX 글자."""
    s = str(msg).strip()
    first = s.split('\n', 1)[0]
    if len(first) > LOG_MSG_MAX:
        first = first[:LOG_MSG_MAX] + '…'
    return first

class CafeMonitor:
    def __init__(self, monitor_id, config, log_callback, status_callback):
        self.monitor_id = monitor_id
        self.config = config
        self.log_callback = log_callback
        self.status_callback = status_callback
        self.stop_event = threading.Event()
        self.driver = None
        self.sheet = None  # 연결된 시트 탭 (중지 표시용)
        
        self.url = config.get('url', '')
        self.sheet_name = config.get(f'sheet_name_{monitor_id}', '')
        self.interval = config.get('interval', 90)
        self.checkpoint_file = f"checkpoint_{self.sheet_name}.txt"
        # 같은 메시지 반복 묶기용
        self._last_key = None
        self._last_at = 0.0
        self._repeat = 0

    def log(self, msg, simplified=False):
        timestamp = datetime.now().strftime("%H:%M:%S")
        if simplified:
            self.log_callback(_short(msg))
            return

        msg = str(msg)
        # 숫자(포트·세션·시각)만 다른 같은 오류는 하나로 본다
        key = re.sub(r'[0-9a-f]{16,}|\d+', '#', msg.split('\n', 1)[0])
        now = time.time()
        if key == self._last_key and now - self._last_at < LOG_REPEAT_SEC:
            self._repeat += 1
            return
        if self._repeat:
            note = f"(직전 메시지가 {self._repeat}번 더 반복됨)"
            logging.info(f"[Monitor {self.monitor_id}] {note}")
            self.log_callback(f"[{timestamp}] {note}")
        self._last_key, self._last_at, self._repeat = key, now, 0

        logging.info(f"[Monitor {self.monitor_id}] {msg[:2000]}")
        if any(k in msg for k in ["오류", "대기", "시작", "성공", "중단", "시스템 시간", "인증", "키 정보", "실패", "재시도", "브라우저", "행부터", "쿼터", "에러", "종료"]):
            self.log_callback(f"[{timestamp}] {_short(msg)}")

    def get_credentials_path(self):
        if os.path.exists("service_account.json"):
            return "service_account.json"
        elif os.path.exists("credentials.json"):
            return "credentials.json"
        
        if hasattr(sys, '_MEIPASS'):
            bundled_path = os.path.join(sys._MEIPASS, "service_account.json")
            if os.path.exists(bundled_path): return bundled_path
        return None

    def initialize_driver(self):
        self.cleanup_driver()
        chrome_options = Options()
        for arg in LIGHT_ARGS:
            chrome_options.add_argument(arg)
        chrome_options.page_load_strategy = "eager"   # 본문까지만 기다림(이미지·광고 X)
        chrome_options.add_experimental_option(
            "prefs", {"profile.managed_default_content_settings.images": 2})
        profile = os.path.join(PROFILE_ROOT, f"chrome_profile_{self.monitor_id}")
        if not getattr(self, "_fresh_profile", False):
            try:
                os.makedirs(profile, exist_ok=True)
                chrome_options.add_argument(f"--user-data-dir={profile}")
            except Exception:
                pass   # 폴더를 못 만들면 예전처럼 임시 프로필로
        # 네이버가 'HeadlessChrome' User-Agent 요청을 차단하므로 일반 크롬 UA로 위장
        chrome_options.add_argument("--user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36")
        # 서비스(chromedriver)를 직접 만들어 둔다 — 크롬 시작이 실패해도 그 프로세스를 찾아 정리하려고.
        # (예전엔 시작 실패 때 반쯤 뜬 크롬이 그대로 남아, 재시도할 때마다 쌓여 PC 가 점점 느려졌다)
        service = Service()
        try:
            with _CHROME_START_LOCK:   # 감시기끼리 크롬을 동시에 띄우지 않게 한 번에 하나씩
                self.driver = webdriver.Chrome(service=service, options=chrome_options)
            self.driver.implicitly_wait(2)
            self.driver.set_page_load_timeout(PAGE_LOAD_TIMEOUT)
            self.driver.set_script_timeout(30)
            self._limit_command_wait(self.driver)
        except Exception as e:
            self.log(f"브라우저 초기화 실패: {e}")
            if self.driver is not None:
                self.cleanup_driver()
            proc = getattr(service, 'process', None)
            if proc is not None and self._kill_tree(proc.pid):
                self.log("시작하다 멈춘 크롬을 정리했습니다")
            # 프로필 폴더가 잠겨 있거나 망가졌으면 다음 시도는 예전처럼 임시 프로필로
            if "user data directory" in str(e).lower() or "devtoolsactiveport" in str(e).lower():
                self._fresh_profile = True
            raise e

    @staticmethod
    def _kill_tree(pid):
        """chromedriver(pid)와 그 아래 크롬을 모두 강제 종료한다. 하나라도 끄면 True.
        chromedriver 가 먼저 죽어 있어도 남은 크롬은 '부모 번호'로 찾아 끈다."""
        killed = False
        try:
            r = subprocess.run(["taskkill", "/F", "/T", "/PID", str(pid)],
                               capture_output=True, timeout=20, creationflags=_NO_WINDOW)
            killed = r.returncode == 0
        except Exception:
            pass
        try:
            r = subprocess.run(
                ["powershell", "-NoProfile", "-Command",
                 f"(Get-CimInstance Win32_Process -Filter 'ParentProcessId={int(pid)}').ProcessId"],
                capture_output=True, text=True, timeout=30, creationflags=_NO_WINDOW)
            for child in r.stdout.split():
                if child.isdigit():
                    subprocess.run(["taskkill", "/F", "/T", "/PID", child],
                                   capture_output=True, timeout=20, creationflags=_NO_WINDOW)
                    killed = True
        except Exception:
            pass
        return killed

    @staticmethod
    def _limit_command_wait(driver):
        """크롬이 굳었을 때 명령 하나에 120초 × 재시도 3번씩 매달리지 않게 한다.
        (셀레니움 버전마다 내부 구조가 달라 실패해도 그냥 넘어간다)"""
        ce = getattr(driver, 'command_executor', None)
        cfg = getattr(ce, '_client_config', None)
        if cfg is None:
            return
        try:
            import urllib3
            cfg.timeout = COMMAND_TIMEOUT
            cfg.init_args_for_pool_manager = {
                "init_args_for_pool_manager": {"retries": urllib3.Retry(total=0, redirect=0)}}
            if getattr(ce, '_conn', None) is not None:
                ce._conn = ce._get_connection_manager()
        except Exception:
            pass

    def ensure_driver(self, sheet=None):
        """크롬이 뜰 때까지 재시도한다. 실패해도 감시를 멈추지 않는다.
        중지 버튼을 누르면 False 를 돌려준다."""
        attempt = 0
        while not self.stop_event.is_set():
            try:
                self.initialize_driver()
                if attempt:
                    self.log(f"브라우저 재실행 성공 ({attempt + 1}번째 시도)")
                return True
            except Exception as e:
                attempt += 1
                wait = min(30 * attempt, 300)  # 30초, 60초, ... 최대 5분 간격
                reason = _short(e)[:120] or type(e).__name__
                self.log(f"브라우저 실행 실패 {attempt}회째 → {wait}초 뒤 다시 시도 (이유: {reason})")
                self.status_callback(f"[{self.sheet_name}] 크롬 재시도 대기 ({attempt}회)")
                if sheet is not None:
                    try:
                        now_str = datetime.now(timezone('Asia/Seoul')).strftime('%Y-%m-%d %H:%M')
                        sheet.update('D1', _with_pc(f"크롬 재시도 중 ({attempt}회 실패)\n이유: {reason}\n확인: {now_str}"))
                    except Exception:
                        pass
                if self.stop_event.wait(wait):
                    break
        return False

    def cleanup_driver(self):
        """크롬을 닫는다. 굳은 크롬은 quit() 에도 응답이 없어서(예전엔 여기서 수 분씩 멈춤)
        QUIT_TIMEOUT 만 기다리고, 그래도 살아 있으면 chromedriver 와 딸린 크롬을 통째로 강제 종료한다."""
        d, self.driver = self.driver, None
        if not d:
            return
        proc = getattr(getattr(d, 'service', None), 'process', None)

        def _quit():
            try: d.quit()
            except Exception: pass
        t = threading.Thread(target=_quit, daemon=True)
        t.start()
        t.join(QUIT_TIMEOUT)

        if proc is not None and proc.poll() is None:
            if self._kill_tree(proc.pid):
                self.log("응답 없는 크롬을 강제 종료했습니다")

    def run(self):
        # 예상 못 한 오류가 나도 1분 뒤 처음부터 다시 시작한다 (중지 버튼을 누르기 전까지)
        while not self.stop_event.is_set():
            try:
                self.run_logic()
                break  # 정상 종료(중지·설정 오류)는 다시 시작하지 않는다
            except Exception as e:
                self.log(f"[오류] 감시 중단됨: {e} → 60초 뒤 자동 재시작")
                self.cleanup_driver()
                if self.stop_event.wait(60):
                    break
        self.cleanup_driver()
        if self.stop_event.is_set():
            self.mark_stopped()

    # ── 대시보드 정지/실행 ──
    def _control_ws(self, create=False):
        book = getattr(self, "book", None)
        if book is None:
            return None
        with _CONTROL_LOCK:
            try:
                return book.worksheet(CONTROL_TAB)
            except gspread.exceptions.WorksheetNotFound:
                if not create:
                    return None
                try:
                    ws = book.add_worksheet(CONTROL_TAB, rows=10, cols=4)
                    ws.update("A1:D1", [["감시기 탭", "명령(실행/정지)", "바꾼 시각", "바꾼 곳"]])
                    return ws
                except Exception:
                    return book.worksheet(CONTROL_TAB)   # 다른 감시기가 방금 만든 경우

    def _set_command(self, cmd):
        try:
            ws = self._control_ws(create=True)
            if ws is None:
                return
            now = datetime.now(_KST).strftime('%Y-%m-%d %H:%M')
            names = ws.col_values(1)
            row = names.index(self.sheet_name) + 1 if self.sheet_name in names else len(names) + 1
            ws.update(f"A{row}:D{row}", [[self.sheet_name, cmd, now, f"감시기({PC_NAME})"]])
            self._cmd_cache = (time.time(), cmd)
        except Exception as e:
            self.log(f"감시제어 탭 기록 실패: {_short(e)[:100]}")

    def _command(self):
        """'정지' 또는 '실행'. 1분에 한 번만 시트를 읽는다(못 읽으면 '실행'으로 본다)."""
        at, cmd = getattr(self, "_cmd_cache", (0, "실행"))
        if time.time() - at < CONTROL_CHECK_SEC:
            return cmd
        cmd = "실행"
        try:
            ws = self._control_ws()
            if ws is not None:
                for r in ws.get_all_values()[1:]:
                    if r and r[0] == self.sheet_name and len(r) > 1 and r[1].strip() == "정지":
                        cmd = "정지"
        except Exception:
            cmd = getattr(self, "_cmd_cache", (0, "실행"))[1]   # 일시적 읽기 실패면 직전 값 유지
        self._cmd_cache = (time.time(), cmd)
        return cmd

    def _pause_if_requested(self):
        """대시보드에서 '정지'를 눌렀으면 '실행'을 누를 때까지 멈춘다. 중지 버튼이면 False."""
        if self._command() != "정지":
            return True
        self.cleanup_driver()
        self.log("⏸ 대시보드에서 정지함 — '실행'을 누르면 이어서 합니다")
        while not self.stop_event.is_set():
            self.status_callback(f"[{self.sheet_name}] 일시정지 (대시보드)")
            try:
                now_str = datetime.now(_KST).strftime('%Y-%m-%d %H:%M')
                self.sheet.update('D1', _with_pc(f"일시정지 (대시보드에서 정지)\n확인: {now_str}"))
            except Exception:
                pass
            if self.stop_event.wait(CONTROL_CHECK_SEC):
                return False
            if self._command() != "정지":
                self.log("▶ 대시보드에서 실행함 — 이어서 감시합니다")
                return True
        return False

    def mark_stopped(self, why="작업 중지됨"):
        """D1 에 중지 표시 → 웹 대시보드·텔레그램 알림이 '꺼짐'으로 인식한다."""
        if self.sheet is None or getattr(self, '_marked', False):
            return
        self._marked = True
        try:
            now_str = datetime.now(timezone('Asia/Seoul')).strftime('%Y-%m-%d %H:%M')
            self.sheet.update('D1', _with_pc(f"{why}\n확인: {now_str}"))
        except Exception:
            pass

    def run_logic(self):
        self.log("모니터링 시작 (초기화 중...)", simplified=False) 
        self.log(f"시스템 시간(UTC 체크): {datetime.utcnow()}", simplified=False)
        
        json_file = self.get_credentials_path()
        if not json_file:
            self.log("인증 파일 없음 (service_account.json 필요)")
            return
            
        self.log(f"인증 파일 로드: {json_file}", simplified=False)

        key_data = None
        try:
            with open(json_file, 'r', encoding='utf-8') as f:
                key_data = json.load(f)
        except Exception as e:
            self.log(f"키 파일 읽기 오류: {e}")
            return

        scope = ['https://spreadsheets.google.com/feeds', 'https://www.googleapis.com/auth/drive']
        try:
            # google-auth 라이브러리 사용 (더 안정적)
            if key_data:
                # [중요] GitHub나 전송 과정에서 줄바꿈(\n)이 깨진 경우 복구 시도
                if 'private_key' in key_data:
                    pk = key_data['private_key']
                    if "\\n" in pk:
                        self.log("키 포맷 자동 보정 시도 (\\n -> 줄바꿈)")
                        key_data['private_key'] = pk.replace("\\n", "\n")
                
                creds = Credentials.from_service_account_info(key_data, scopes=scope)
            else:
                # 파일에서 직접 로드
                creds = Credentials.from_service_account_file(json_file, scopes=scope)
                
            client = gspread.authorize(creds)
            sheet = client.open_by_url(self.url)
            cafe_sheet = sheet.worksheet(self.sheet_name)
            # v1.0.11: 클라우드(구글 Apps Script)로 옮긴 뒤에는 exe 가 시트에 쓰지 않는다(이중 기록 방지).
            #   '감시제어' 탭에 [운영 방식 | 클라우드] 줄이 있으면 클라우드 운영 중.
            if _cloud_mode(sheet):
                self.log("☁ 지금은 클라우드(구글)에서 감시 중이라 exe 는 실행하지 않습니다. 정지/실행은 웹 대시보드 버튼으로 하세요.")
                self.status_callback(f"[{self.sheet_name}] 클라우드 운영 중 — exe 는 쉬는 중")
                return
            self.sheet = cafe_sheet
            self.book = sheet
            self._set_command('실행')   # 프로그램을 직접 켰다 = 실행하겠다는 뜻
            try:
                cafe_sheet.update('D1', _with_pc(f"감시 시작\n확인: {datetime.now(timezone('Asia/Seoul')).strftime('%Y-%m-%d %H:%M')}"))
            except Exception:
                pass
            self.log(f"시트 '{self.sheet_name}' 연결 성공")
        except Exception as e:
            err_trace = traceback.format_exc()
            self.log(f"시트 연결 실패 (상세): {err_trace}")
            return

        seoul_timezone = timezone('Asia/Seoul')

        # 2. 체크포인트 로드
        start_row = 3
        if os.path.exists(self.checkpoint_file):
            try:
                with open(self.checkpoint_file, 'r') as f:
                    val = f.read().strip()
                    if val.isdigit(): start_row = int(val)
                self.log(f"{start_row}행부터 시작")
            except: pass

        # v1.0.10: 크롬 없이 API 로 읽는다. 크롬은 API 로 못 읽은 글이 나올 때만 띄운다.
        self.log(f"API 방식으로 감시 시작 → {start_row}행부터 (글 사이 {ROW_GAP_SEC}초 쉼)")
        start_row_cycle = 0

        while not self.stop_event.is_set():
            if not self._pause_if_requested(): return
            # 30행마다 (크롬을 띄웠던 경우에만) 크롬을 닫아 메모리 정리 — 필요하면 다음에 새로 띄움
            if start_row_cycle > 0 and start_row_cycle % 30 == 0 and self.driver is not None:
                self.cleanup_driver()

            self.status_callback(f"[{self.sheet_name}] 작업 중: {start_row}행")
            
            try:
                # A열(1), B열(2), C열(3) 한번에 읽기
                # range 값 예: [['A값', 'B값', 'C값']]
                cells = cafe_sheet.get(f"A{start_row}:C{start_row}")
                
                if not cells or not cells[0]:
                    # 데이터가 아예 없음 -> 끝
                    url_val = ""
                    col_a_val = ""
                else:
                    row_vals = cells[0]
                    # 안전하게 인덱싱
                    col_a_val = row_vals[0] if len(row_vals) > 0 else ""
                    # B열은 닉네임이라 여기서 필요 X
                    url_val = row_vals[2] if len(row_vals) > 2 else ""

            except Exception as e:
                self.log(f"읽기 에러: {e}")
                time.sleep(10)
                continue

            if not url_val:
                self.log("대기 모드 진입 (마지막 행)")
                self.cleanup_driver()
                
                total_seconds = self.interval * 60
                
                # 대기 루프
                for remaining in range(total_seconds, 0, -1):
                    if self.stop_event.is_set(): return
                    
                    # 1분마다 상태 업데이트 및 D1 저장
                    if remaining % 60 == 0:
                        if not self._pause_if_requested(): return
                        mins_left = remaining // 60
                        self.status_callback(f"[{self.sheet_name}] 대기 중... {mins_left}분 남음")
                        
                        # 로그창에도 남은 시간 표시
                        self.log(f"다음 사이클까지 {mins_left}분 남았습니다.", simplified=True)
                        
                        try:
                            # '확인' 시각은 웹 대시보드가 감시기 멈춤 여부를 판단하는 데 쓴다
                            now_str = datetime.now(seoul_timezone).strftime('%Y-%m-%d %H:%M')
                            cafe_sheet.update('D1', _with_pc(f"대기 중... \n남은 시간: {mins_left}분\n확인: {now_str}"))
                        except: pass
                    
                    time.sleep(1)
                
                # 리셋
                start_row = 3
                start_row_cycle = 0
                continue

            # --- 데이터 추출: API 먼저, 안 되면 크롬 ---
            data = None
            try:
                try:
                    data = read_article_api(url_val)
                except ArticleGone:
                    self.log(f"[{start_row}행] 삭제되었거나 없는 글 → 건너뜀", simplified=True)
                    raise _SkipRow()
                except Exception as e:
                    self.log(f"[{start_row}행] API 로 못 읽음 → 크롬으로 읽기 (이유: {_short(e)[:100]})")

                if data is None:
                    if self.driver is None:
                        self.log("크롬 실행 중... (API 로 못 읽은 글이 있을 때만)")
                        if not self.ensure_driver(cafe_sheet): return
                    data = self._read_with_chrome(url_val)

                # 배치 저장 — B, D~H, J~K, D1 을 한 번의 요청으로 쓴다(구글 시트 쓰기 한도 절약)
                # C열(URL)은 시트의 수식(ARRAYFORMULA 등)과 충돌하여 #REF! 에러가 나지 않도록 쓰기에서 제외합니다.
                for attempt in range(3):
                    try:
                        curr = datetime.now(seoul_timezone).strftime('%Y-%m-%d %H:%M')
                        msg = f"{start_row}행 {data['nickname']}\n업데이트 시각: {curr}"
                        cafe_sheet.batch_update([
                            {"range": f"B{start_row}", "values": [[data["nickname"]]]},
                            {"range": f"D{start_row}:H{start_row}",
                             "values": [[data["date"], data["title"], data["cmt_nick"], data["cmt_date"], data["cmt_content"]]]},
                            {"range": f"J{start_row}:K{start_row}", "values": [[data["cmt_count"], data["hit"]]]},
                            {"range": "D1", "values": [[_with_pc(msg)]]},
                        ])
                        log_time = datetime.now().strftime("%H:%M:%S")
                        self.log(f"[{log_time}] [{start_row}행] [{data['nickname']}] - 완료", simplified=True)
                        break
                    except Exception as e:
                        if "Quota exceeded" in str(e):
                            self.log(f"쿼터 초과. 65초 대기 ({attempt+1}/3)")
                            if self.stop_event.wait(65): return
                        else:
                            self.log(f"쓰기 실패: {e}")
                            break

            except _SkipRow:
                pass
            except Exception as e:
                err_str = str(e)
                if "Symbols not available" in err_str or not err_str.strip():
                    self.log("일시적인 브라우저 오류 → 크롬 닫고 다음 글로")
                elif 'receiving message from renderer' in err_str or 'timed out' in err_str.lower():
                    self.log("크롬 응답 없음(시간 초과) → 크롬 닫고 다음 글로")
                else:
                    self.log(f"오류: {_short(e)} → 크롬 닫고 다음 글로")
                # 크롬은 다음에 필요할 때 새로 띄운다
                self.cleanup_driver()

            start_row += 1
            start_row_cycle += 1
            with open(self.checkpoint_file, 'w') as f:
                f.write(str(start_row))
            # 글 사이 쉬는 시간 (중지 누르면 바로 멈춤)
            if self.stop_event.wait(ROW_GAP_SEC):
                break

    def _read_with_chrome(self, url_val):
        """API 로 못 읽은 글만 크롬으로 읽는다 (예전 방식 그대로)."""
        data = {
            "nickname": "", "title": "", "date": "", "hit": "",
            "cmt_nick": "", "cmt_date": "", "cmt_content": "", "cmt_count": ""
        }
        self.driver.get(url_val)
        # 페이지를 본문까지만 기다리므로(eager) 글 영역(iframe)이 붙을 때까지 기다렸다 들어간다
        WebDriverWait(self.driver, 15).until(
            EC.frame_to_be_available_and_switch_to_it("cafe_main"))
        
        # 최신순 댓글 정렬 버튼
        try:
            btn = WebDriverWait(self.driver, 5).until(
                EC.element_to_be_clickable((By.XPATH, "//div[@class='CommentBox']//a[contains(text(), '최신순')]"))
            )
            btn.click()
            time.sleep(1)
        except:
            try:
                btn = self.driver.find_element(By.CSS_SELECTOR, "#app > div > div > div.ArticleContentBox > div.article_container > div.CommentBox > div.comment_option > div > ul > li:nth-child(2) > a")
                btn.click()
                time.sleep(1)
            except: pass
        
        WebDriverWait(self.driver, 8).until(EC.presence_of_element_located((By.CLASS_NAME, "nick_box")))
        
        from bs4 import BeautifulSoup
        soup = BeautifulSoup(self.driver.page_source, "html.parser")
        
        nick = soup.find("div", class_="nick_box")
        if nick: data["nickname"] = nick.text.strip()
        
        tit = soup.find("h3", class_="title_text")
        if tit: data["title"] = tit.text.strip()
        
        dt = soup.find("span", class_="date")
        if dt: data["date"] = dt.text.strip()
        
        ht = soup.find("span", class_="count")
        if ht: data["hit"] = ht.text.strip().replace("조회", "").strip()

        cmts = soup.find_all("div", class_="comment_box")
        
        # 전체 댓글 수
        num_el = soup.find("strong", class_="num")
        if num_el:
            data["cmt_count"] = num_el.text.strip()
        else:
            data["cmt_count"] = str(len(cmts))

        if not cmts:
            data["cmt_content"] = "댓글이 없습니다."
            if not data["cmt_count"]: data["cmt_count"] = "0"
        else:
            infos = []
            for c in cmts:
                i = {}
                n = c.find("a", class_="comment_nickname")
                i['n'] = n.text.strip() if n else ""
                t = c.find("span", class_="text_comment")
                i['t'] = t.text.strip() if t else ""
                d = c.find("span", class_="comment_info_date")
                i['d'] = d.text.strip() if d else ""
                infos.append(i)
            
            infos.sort(key=lambda x: x.get('d', ""), reverse=True)
            recent = infos[0]
            data["cmt_nick"] = recent['n']
            data["cmt_date"] = recent['d']
            data["cmt_content"] = recent['t']
        return data


class _SkipRow(Exception):
    """이 행은 쓰지 않고 다음 행으로"""


class RoundedButton(tk.Canvas):
    def __init__(self, parent, width, height, corner_radius, padding, color, text, command=None):
        tk.Canvas.__init__(self, parent, borderwidth=0, 
            relief="flat", highlightthickness=0, bg="white")
        self.command = command
        self.color = color
        self.width = width
        self.height = height
        self.mid_width = width / 2
        self.mid_height = height / 2
        
        self.corner_radius = corner_radius
        self.padding = padding
        
        # Canvas 크기 설정
        self.config(width=width, height=height)
        
        # 도형 그리기
        self.id = self.round_rectangle(padding, padding, width-padding, height-padding, 
                                       radius=corner_radius, fill=color)
        self.text_id = self.create_text(width/2, height/2, text=text, 
                                        fill="#333333", font=("Malgun Gothic", 12, "bold"))
        
        # 이벤트 바인딩
        self.bind("<ButtonPress-1>", self._on_press)
        self.bind("<ButtonRelease-1>", self._on_release)

    def round_rectangle(self, x1, y1, x2, y2, radius=25, **kwargs):
        points = [x1+radius, y1,
                  x1+radius, y1,
                  x2-radius, y1,
                  x2-radius, y1,
                  x2, y1,
                  x2, y1+radius,
                  x2, y1+radius,
                  x2, y2-radius,
                  x2, y2-radius,
                  x2, y2,
                  x2-radius, y2,
                  x2-radius, y2,
                  x1+radius, y2,
                  x1+radius, y2,
                  x1, y2,
                  x1, y2-radius,
                  x1, y2-radius,
                  x1, y1+radius,
                  x1, y1+radius,
                  x1, y1]
        return self.create_polygon(points, **kwargs, smooth=True)

    def _on_press(self, event):
        self.move(self.id, 1, 1)
        self.move(self.text_id, 1, 1)

    def _on_release(self, event):
        self.move(self.id, -1, -1)
        self.move(self.text_id, -1, -1)
        if self.command:
            self.command()

    def set_state(self, state, color=None):
        if state == "disabled":
            self.itemconfig(self.id, fill="#E0E0E0")
            self.itemconfig(self.text_id, fill="#AAAAAA")
            self.unbind("<ButtonPress-1>")
            self.unbind("<ButtonRelease-1>")
        else:
            c = color if color else self.color
            self.itemconfig(self.id, fill=c)
            self.itemconfig(self.text_id, fill="#333333")
            self.bind("<ButtonPress-1>", self._on_press)
            self.bind("<ButtonRelease-1>", self._on_release)

class CafeCommentGUI:
    def __init__(self, root):
        self.root = root
        self.root.title("댓글 감시기 (Pastel)" + (f"  v{APP_VERSION}" if APP_VERSION else "  (개발용)"))
        self.root.geometry("900x800")
        self.root.configure(bg='white')
        
        self.config_file = "comment_config.json"
        self.monitors = []
        self.ui_queue = queue.Queue()

        self.setup_ui()
        self.load_config()
        self.root.after(UI_POLL_MS, self._drain_ui_queue)

    def setup_ui(self):
        style = ttk.Style()
        style.theme_use('clam')
        # 기본 배경 화이트, 폰트는 가독성 좋은 맑은 고딕
        style.configure("TLabel", background="white", font=("Malgun Gothic", 11), foreground="#333333")
        style.configure("TFrame", background="white")
        style.configure("TLabelframe", background="white")
        style.configure("TLabelframe.Label", background="white", font=("Malgun Gothic", 12, "bold"), foreground="#555555")
        style.configure("TEntry", fieldbackground="#F8F9FA", borderwidth=0) 
        
        main_frame = ttk.Frame(self.root, padding=20)
        main_frame.pack(fill="both", expand=True)

        # 1. Title
        title_lbl = ttk.Label(main_frame, text="Cafe Comment Monitor", font=("Malgun Gothic", 20, "bold"), foreground="#4A4A4A")
        title_lbl.pack(anchor="center", pady=(0, 15))
        
        # 2. Settings Area
        input_frame = ttk.LabelFrame(main_frame, text="  Configuration  ", padding=15)
        input_frame.pack(fill="x", pady=(0, 10))
        
        # URL
        ttk.Label(input_frame, text="구글 시트 URL").pack(anchor="w", pady=(0, 2))
        self.url_var = tk.StringVar()
        url_entry = ttk.Entry(input_frame, textvariable=self.url_var, font=("Malgun Gothic", 10))
        url_entry.pack(fill="x", pady=(0, 15), ipady=5)
        
        # Sheets (Flex Row)
        sh_frame = ttk.Frame(input_frame)
        sh_frame.pack(fill="x", pady=(0, 15))
        
        f1 = ttk.Frame(sh_frame)
        f1.pack(side="left", fill="x", expand=True, padx=(0, 8))
        ttk.Label(f1, text="시트 1 시트명").pack(anchor="w", pady=(0, 3))
        self.sheet1_var = tk.StringVar()
        ttk.Entry(f1, textvariable=self.sheet1_var, font=("Malgun Gothic", 10)).pack(fill="x", ipady=5)
        
        f2 = ttk.Frame(sh_frame)
        f2.pack(side="left", fill="x", expand=True, padx=(8, 8))
        ttk.Label(f2, text="시트 2 시트명").pack(anchor="w", pady=(0, 3))
        self.sheet2_var = tk.StringVar()
        ttk.Entry(f2, textvariable=self.sheet2_var, font=("Malgun Gothic", 10)).pack(fill="x", ipady=5)

        f3 = ttk.Frame(sh_frame)
        f3.pack(side="left", fill="x", expand=True, padx=(8, 0))
        ttk.Label(f3, text="시트 3 시트명").pack(anchor="w", pady=(0, 3))
        self.sheet3_var = tk.StringVar()
        ttk.Entry(f3, textvariable=self.sheet3_var, font=("Malgun Gothic", 10)).pack(fill="x", ipady=5)
        
        # Interval
        ttk.Label(input_frame, text="대기 시간 (분)").pack(anchor="w", pady=(0, 2))
        self.interval_var = tk.IntVar(value=90)
        ttk.Spinbox(input_frame, from_=1, to=1440, textvariable=self.interval_var, font=("Malgun Gothic", 10)).pack(fill="x", ipady=5)

        # 3. Action Buttons (Oval/Rounded)
        btn_container = tk.Frame(main_frame, bg="white")
        btn_container.pack(pady=(15, 20))
        
        self.start_btn = RoundedButton(btn_container, width=280, height=52, corner_radius=26, padding=0,
                                       color="#89CFF0", text="감시 시작", command=self.start_all)
        self.start_btn.pack(side="left", padx=20)
        
        self.stop_btn = RoundedButton(btn_container, width=280, height=52, corner_radius=26, padding=0,
                                      color="#FFB7B2", text="작업 중지", command=self.stop_all)
        self.stop_btn.pack(side="left", padx=20)
        self.stop_btn.set_state("disabled") # 초기 비활성화

        # 4. 로그 섹션
        log_header_frame = ttk.Frame(main_frame)
        log_header_frame.pack(fill="x", pady=(0, 8))
        ttk.Label(log_header_frame, text="모니터링 로그", font=("Malgun Gothic", 12, "bold")).pack(side="left")
        
        log_pane = ttk.PanedWindow(main_frame, orient=tk.HORIZONTAL)
        log_pane.pack(fill="both", expand=True)
        
        # 로그 1
        f_log1 = ttk.Frame(log_pane)
        log_pane.add(f_log1, weight=1)
        
        self.log1_lbl = ttk.Label(f_log1, text="시트 1", font=("Malgun Gothic", 10, "bold"), foreground="#007AFF")
        self.log1_lbl.pack(anchor="w", pady=(0, 5), padx=(0, 5))
        
        self.log1 = scrolledtext.ScrolledText(f_log1, state="disabled", font=("Malgun Gothic", 9), 
                                              bg="#F2F8FF", relief="flat", padx=10, pady=10, height=22)
        self.log1.pack(fill="both", expand=True, padx=(0, 5))

        # 로그 2
        f_log2 = ttk.Frame(log_pane)
        log_pane.add(f_log2, weight=1)
        
        self.log2_lbl = ttk.Label(f_log2, text="시트 2", font=("Malgun Gothic", 10, "bold"), foreground="#FF6B6B")
        self.log2_lbl.pack(anchor="w", pady=(0, 5), padx=(5, 5))
        
        self.log2 = scrolledtext.ScrolledText(f_log2, state="disabled", font=("Malgun Gothic", 9), 
                                              bg="#FFF5F5", relief="flat", padx=10, pady=10, height=22)
        self.log2.pack(fill="both", expand=True, padx=(5, 5))

        # 로그 3
        f_log3 = ttk.Frame(log_pane)
        log_pane.add(f_log3, weight=1)
        
        self.log3_lbl = ttk.Label(f_log3, text="시트 3", font=("Malgun Gothic", 10, "bold"), foreground="#17C354")
        self.log3_lbl.pack(anchor="w", pady=(0, 5), padx=(5, 0))
        
        self.log3 = scrolledtext.ScrolledText(f_log3, state="disabled", font=("Malgun Gothic", 9), 
                                              bg="#F0FFF4", relief="flat", padx=10, pady=10, height=22)
        self.log3.pack(fill="both", expand=True, padx=(5, 0))
        
        # 5. Status text
        self.status_var = tk.StringVar(value="준비됨")
        tk.Label(self.root, textvariable=self.status_var, bg="white", fg="#999999", 
                 font=("Malgun Gothic", 9), anchor="e").pack(side="bottom", fill="x", padx=20, pady=5)

    # ── 화면 갱신은 반드시 화면(메인) 스레드에서만 ─────────────────
    # 감시 스레드가 위젯을 직접 건드리면 Tk 가 굳어 '응답 없음'이 될 수 있다.
    # 감시 스레드는 대기열에 넣기만 하고, 화면이 UI_POLL_MS 마다 한꺼번에 가져간다.
    def post_log(self, idx, msg):
        self.ui_queue.put(('log', idx, msg))

    def post_status(self, s):
        self.ui_queue.put(('status', None, s))

    def _drain_ui_queue(self):
        try:
            lines = {1: [], 2: [], 3: []}
            status = None
            for _ in range(5000):  # 한 번에 너무 오래 붙잡지 않도록 상한
                try:
                    kind, idx, msg = self.ui_queue.get_nowait()
                except queue.Empty:
                    break
                if kind == 'status':
                    status = msg
                else:
                    lines[idx].append(msg)
            widgets = {1: self.log1, 2: self.log2, 3: self.log3}
            for idx, ls in lines.items():
                if ls:
                    self.append_lines(widgets[idx], ls)
            if status is not None:
                self.status_var.set(status)
        finally:
            self.root.after(UI_POLL_MS, self._drain_ui_queue)

    def append_lines(self, widget, lines):
        # 한꺼번에 많이 쌓였으면 최근 것만 올린다
        if len(lines) > UI_LOG_LINES:
            skipped = len(lines) - UI_LOG_LINES
            lines = [f"… (로그가 많아 {skipped}줄 생략)"] + lines[-UI_LOG_LINES:]
        widget.config(state="normal")
        widget.insert(tk.END, "\n".join(lines) + "\n")
        num_lines = int(widget.index('end-1c').split('.')[0])
        if num_lines > UI_LOG_LINES:
            widget.delete('1.0', f'{num_lines - UI_LOG_LINES}.0')
        widget.see(tk.END)
        widget.config(state="disabled")

    def append_log(self, widget, msg):
        self.append_lines(widget, [msg])

    def load_config(self):
        if os.path.exists(self.config_file):
            try:
                with open(self.config_file, 'r', encoding='utf-8') as f:
                    c = json.load(f)
                    self.url_var.set(c.get('url', ''))
                    self.sheet1_var.set(c.get('sheet_name_1', ''))
                    self.sheet2_var.set(c.get('sheet_name_2', ''))
                    self.sheet3_var.set(c.get('sheet_name_3', ''))
                    self.interval_var.set(c.get('interval', 90))
            except: pass

    def save_config(self):
        c = {
            'url': self.url_var.get(),
            'sheet_name_1': self.sheet1_var.get(),
            'sheet_name_2': self.sheet2_var.get(),
            'sheet_name_3': self.sheet3_var.get(),
            'interval': self.interval_var.get()
        }
        with open(self.config_file, 'w', encoding='utf-8') as f:
            json.dump(c, f, indent=4)
        return c

    def start_all(self):
        config = self.save_config()
        self.monitors = []
        
        # 로그창 라벨 업데이트
        if self.sheet1_var.get():
            self.log1_lbl.config(text=f"[{self.sheet1_var.get()}] 모니터링")
        if self.sheet2_var.get():
            self.log2_lbl.config(text=f"[{self.sheet2_var.get()}] 모니터링")
        if self.sheet3_var.get():
            self.log3_lbl.config(text=f"[{self.sheet3_var.get()}] 모니터링")

        # 버튼 상태 전환
        self.start_btn.set_state("disabled")
        self.stop_btn.set_state("normal", color="#FFB7B2") # 활성화 색상 복구
        
        self.status_var.set("모니터링 시작 중...")
        
        # 시트 1
        if config['sheet_name_1']:
            m1 = CafeMonitor(1, config, 
                             lambda m: self.post_log(1, m),
                             self.post_status)
            t1 = threading.Thread(target=m1.run, daemon=True)
            t1.start()
            self.monitors.append(m1)
            # self.threads.append(t1)

        # 시트 2
        if config['sheet_name_2']:
            time.sleep(1) # 간격 살짝
            m2 = CafeMonitor(2, config, 
                             lambda m: self.post_log(2, m),
                             self.post_status)
            t2 = threading.Thread(target=m2.run, daemon=True)
            t2.start()
            self.monitors.append(m2)

        # 시트 3
        if config['sheet_name_3']:
            time.sleep(1)
            m3 = CafeMonitor(3, config, 
                             lambda m: self.post_log(3, m),
                             self.post_status)
            t3 = threading.Thread(target=m3.run, daemon=True)
            t3.start()
            self.monitors.append(m3)

    def stop_all(self):
        if messagebox.askyesno("중지 확인", "정말 작업을 중지하시겠습니까?"):
            for m in self.monitors:
                m.stop_event.set()
            
            self.start_btn.set_state("normal", color="#89CFF0")
            self.stop_btn.set_state("disabled")
            self.status_var.set("작업 중지됨")

if __name__ == "__main__":
    root = tk.Tk()
    app = CafeCommentGUI(root)

    def _on_close():
        # 창을 닫으면 각 시트 D1 에 '프로그램 종료됨'을 남기고 끈다
        for m in getattr(app, 'monitors', []):
            m.stop_event.set()
            m.mark_stopped("프로그램 종료됨")
        root.destroy()
    root.protocol("WM_DELETE_WINDOW", _on_close)
    root.mainloop()
