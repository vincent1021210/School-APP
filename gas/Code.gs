/**
 * 學校APP 後端（家庭聯絡簿）
 * 試算表 ID：1DrEsw-pBQ0-bhmgpkkF_J5y7yhgu1dLJA_aO9an-pS8
 *
 * 速度策略：
 * 1. CacheService 快取今日摘要（預設 120 秒）
 * 2. 只讀需要的欄、避免整本 getDataRange 反覆掃描
 * 3. 寫入後立刻清快取，保證下次讀到新資料
 *
 * Web App：doGet(?action=getDailySummary) → JSON
 * 每日同步：syncFromLegacyBoard（時間觸發器）
 */

var SPREADSHEET_ID = '1DrEsw-pBQ0-bhmgpkkF_J5y7yhgu1dLJA_aO9an-pS8';
var CACHE_TTL_SEC = 120;
var SHEET_NOTICES = '今日事項';
var SHEET_SUBJECTS = '成績科目';
var SHEET_META = '設定';
var SHEET_MAIL = '郵件訂閱';
/** 舊版放學大螢幕 Web App（來源） */
var LEGACY_EXEC_URL =
  'https://script.google.com/macros/s/AKfycbwBE0IVr9JuF92lpHMTUQiTgIpjxBYZWidAXHEfICwumlHggm31kfbD3Y3_mlznVuES/exec';
var DAILY_SYNC_HANDLER = 'ensureTodayReadyForced';
/** 瀏覽器爬蟲寫入用；可在設定工作表「同步密鑰」覆蓋 */
var DEFAULT_SCRAPE_TOKEN = 'school-app-legacy-scrape-v1';
/** 每日聯絡簿寄件帳號（Gmail 別名或部署者帳號） */
var MAIL_FROM = 'patspats799@gmail.com';
/** 舊版 iframe 讀不到時，改觸發 GitHub Actions 瀏覽器爬蟲 */
var GITHUB_REPO = 'vincent1021210/School-APP';
var GITHUB_WORKFLOW_FILE = 'daily-legacy-sync.yml';

function doGet(e) {
  ensureSchema_();
  var params = (e && e.parameter) || {};
  var action = String(params.action || 'getDailySummary');
  return handleApi_(action, params);
}

function doPost(e) {
  ensureSchema_();
  try {
    var raw = e && e.postData && e.postData.contents ? String(e.postData.contents) : '';
    var body = raw ? JSON.parse(raw) : {};
    var action = String((body && body.action) || '');
    if (action === 'importScrapedToday') {
      return json_(importScrapedToday_(body), '');
    }
    return json_({ error: 'unknown_action', action: action }, '');
  } catch (err) {
    return json_(
      {
        error: 'server_error',
        message: String(err && err.message ? err.message : err),
      },
      '',
    );
  }
}

function handleApi_(action, params) {
  var callback = params && params.callback;
  try {
    if (action === 'getDailySummary' || action === 'summary') {
      return json_(getDailySummaryFast_(params && params.date), callback);
    }
    if (action === 'health') {
      return json_(
        {
          ok: true,
          project: '學校APP',
          spreadsheetId: SPREADSHEET_ID,
          timezone: Session.getScriptTimeZone(),
          now: new Date().toISOString(),
          legacyUrl: getLegacyExecUrl_(),
        },
        callback,
      );
    }
    if (action === 'setup') {
      ensureSchema_();
      seedDemoIfEmpty_();
      invalidateDailyCache_();
      return json_({ ok: true, message: 'schema ready' }, callback);
    }
    if (action === 'purgeCache') {
      invalidateDailyCache_();
      return json_({ ok: true, message: 'cache cleared' }, callback);
    }
    if (action === 'importAssignedHomework') {
      return json_(importAssignedHomework(), callback);
    }
    if (action === 'syncFromLegacy' || action === 'syncFromLegacyBoard') {
      return json_(syncFromLegacyBoard(), callback);
    }
    if (action === 'ensureToday' || action === 'ensureTodayReady') {
      var forceSync =
        String(params.force || '') === '1' ||
        String(params.force || '').toLowerCase() === 'true';
      return json_(ensureTodayReady(forceSync), callback);
    }
    if (action === 'changeDay' || action === '換天') {
      return json_(changeDay(), callback);
    }
    if (action === 'installDailySyncTrigger') {
      return json_(installDailySyncTrigger(), callback);
    }
    if (action === 'installDailyMailTrigger') {
      if (String(params.token || '') !== getScrapeToken_()) {
        return json_({ ok: false, error: 'AUTH', message: '同步密鑰不正確' }, callback);
      }
      return json_(installDailyMailTrigger(), callback);
    }
    if (action === 'subscribeMail') {
      return json_(subscribeMail_(params.email, params.note), callback);
    }
    if (action === 'unsubscribeMail') {
      return json_(unsubscribeMail_(params.email), callback);
    }
    if (action === 'mailStatus') {
      return json_(mailStatus_(params.email), callback);
    }
    if (action === 'sendDailyMail' || action === 'sendDailyContactBook') {
      if (String(params.token || '') !== getScrapeToken_()) {
        return json_({ ok: false, error: 'AUTH', message: '同步密鑰不正確' }, callback);
      }
      return json_(sendDailyContactBookMail_(), callback);
    }
    return json_({ error: 'unknown_action', action: action }, callback);
  } catch (err) {
    return json_(
      {
        error: 'server_error',
        message: String(err && err.message ? err.message : err),
      },
      callback,
    );
  }
}

/** 公開給可能的 google.script.run / 其他腳本呼叫 */
function getDailySummary() {
  return getDailySummaryFast_();
}

/**
 * 讀取指定日期的聯絡簿摘要。
 * dateRaw 可為 yyyy/MM/dd；空白則今天。
 */
function getDailySummaryFast_(dateRaw) {
  var tz = Session.getScriptTimeZone();
  var todayKey = Utilities.formatDate(new Date(), tz, 'yyyy/MM/dd');
  var dayKey = dateRaw ? normalizeDateKey_(String(dateRaw), tz) : todayKey;
  if (!dayKey) dayKey = todayKey;
  var cacheKey = 'dailySummary:' + dayKey;
  var cache = CacheService.getScriptCache();
  var hit = cache.get(cacheKey);
  if (hit) {
    var cached = JSON.parse(hit);
    cached.cacheHit = true;
    return cached;
  }

  var ss = getSpreadsheet_();
  var notices = readNoticesForDate_(ss, dayKey);
  var subjects = readSubjectsForDate_(ss, dayKey);
  var payload = {
    notices: notices,
    subjects: subjects,
    dateLabel: dayKey,
    isToday: dayKey === todayKey,
    updatedAt: new Date().toISOString(),
    cacheHit: false,
  };
  cache.put(cacheKey, JSON.stringify(payload), CACHE_TTL_SEC);
  return payload;
}

function readNoticesForDate_(ss, todayKey) {
  var sheet = ss.getSheetByName(SHEET_NOTICES);
  if (!sheet || sheet.getLastRow() < 2) return [];
  var last = sheet.getLastRow();
  // getRange(row, column, numRows, numColumns)
  var values = sheet.getRange(2, 1, last - 1, 2).getDisplayValues();
  var out = [];
  for (var i = 0; i < values.length; i++) {
    var dateCell = String(values[i][0] || '').trim();
    var content = String(values[i][1] || '').trim();
    if (!content) continue;
    if (normalizeDateKey_(dateCell, Session.getScriptTimeZone()) === todayKey) {
      out.push({ content: content });
    }
  }
  return out;
}

function readSubjectsForDate_(ss, todayKey) {
  var sheet = ss.getSheetByName(SHEET_SUBJECTS);
  if (!sheet || sheet.getLastRow() < 2) return [];
  var last = sheet.getLastRow();
  var values = sheet.getRange(2, 1, last - 1, 2).getDisplayValues();
  var out = [];
  var seen = {};
  for (var i = 0; i < values.length; i++) {
    var dateCell = String(values[i][0] || '').trim();
    var subject = String(values[i][1] || '').trim();
    if (!subject) continue;
    if (normalizeDateKey_(dateCell, Session.getScriptTimeZone()) !== todayKey) continue;
    if (seen[subject]) continue;
    seen[subject] = true;
    out.push(subject);
  }
  return out;
}

function normalizeDateKey_(raw, tz) {
  if (!raw) return '';
  var text = String(raw).trim();
  var ymdSlash = text.match(/^(\d{4})[\/.\-](\d{1,2})[\/.\-](\d{1,2})$/);
  if (ymdSlash) {
    return ymdSlash[1] + '/' + ('0' + ymdSlash[2]).slice(-2) + '/' + ('0' + ymdSlash[3]).slice(-2);
  }
  var ymdCn = text.match(/^(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日?/);
  if (ymdCn) {
    return ymdCn[1] + '/' + ('0' + ymdCn[2]).slice(-2) + '/' + ('0' + ymdCn[3]).slice(-2);
  }
  var mdy = text.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4})$/);
  if (mdy) {
    return mdy[3] + '/' + ('0' + mdy[1]).slice(-2) + '/' + ('0' + mdy[2]).slice(-2);
  }
  var d = new Date(text);
  if (!isNaN(d.getTime())) {
    return Utilities.formatDate(d, tz || Session.getScriptTimeZone(), 'yyyy/MM/dd');
  }
  return text;
}

function getSpreadsheet_() {
  return SpreadsheetApp.openById(SPREADSHEET_ID);
}

function ensureSchema_() {
  var ss = getSpreadsheet_();
  var notices = ss.getSheetByName(SHEET_NOTICES);
  if (!notices) {
    notices = ss.insertSheet(SHEET_NOTICES);
  }
  if (notices.getLastRow() === 0) {
    notices.getRange(1, 1, 1, 2).setValues([['日期', '內容']]);
    notices.setFrozenRows(1);
  }

  var subjects = ss.getSheetByName(SHEET_SUBJECTS);
  if (!subjects) {
    subjects = ss.insertSheet(SHEET_SUBJECTS);
  }
  if (subjects.getLastRow() === 0) {
    subjects.getRange(1, 1, 1, 2).setValues([['日期', '科目']]);
    subjects.setFrozenRows(1);
  }

  var meta = ss.getSheetByName(SHEET_META);
  if (!meta) {
    meta = ss.insertSheet(SHEET_META);
  }
  if (meta.getLastRow() === 0) {
    meta.getRange(1, 1, 7, 2).setValues([
      ['鍵', '值'],
      ['班級名稱', '班級家庭聯絡簿'],
      ['快取秒數', String(CACHE_TTL_SEC)],
      ['舊版公佈欄網址', LEGACY_EXEC_URL],
      ['舊版試算表ID', ''],
      ['同步密鑰', DEFAULT_SCRAPE_TOKEN],
      ['寄件信箱', MAIL_FROM],
      ['GitHub權杖', ''],
    ]);
  } else {
    ensureMetaKey_(meta, '舊版公佈欄網址', LEGACY_EXEC_URL);
    ensureMetaKey_(meta, '舊版試算表ID', '');
    ensureMetaKey_(meta, '同步密鑰', DEFAULT_SCRAPE_TOKEN);
    ensureMetaKey_(meta, '寄件信箱', MAIL_FROM);
    ensureMetaKey_(meta, 'GitHub權杖', '');
  }

  var mail = ss.getSheetByName(SHEET_MAIL);
  if (!mail) {
    mail = ss.insertSheet(SHEET_MAIL);
  }
  if (mail.getLastRow() === 0) {
    mail.getRange(1, 1, 1, 4).setValues([['電子郵件', '啟用', '備註', '更新時間']]);
    mail.setFrozenRows(1);
  }

  // 移除預設空白「工作表1」若已有業務表且它是空的
  var defaultSheet = ss.getSheetByName('工作表1');
  if (defaultSheet && ss.getSheets().length > 1 && defaultSheet.getLastRow() === 0) {
    ss.deleteSheet(defaultSheet);
  }
}

function ensureMetaKey_(meta, key, defaultValue) {
  var last = meta.getLastRow();
  if (last < 2) {
    meta.appendRow([key, defaultValue]);
    return;
  }
  var values = meta.getRange(2, 1, last - 1, 2).getDisplayValues();
  for (var i = 0; i < values.length; i++) {
    if (String(values[i][0] || '').trim() === key) return;
  }
  meta.appendRow([key, defaultValue]);
}

function getMetaValue_(key, fallback) {
  var ss = getSpreadsheet_();
  var meta = ss.getSheetByName(SHEET_META);
  if (!meta || meta.getLastRow() < 2) return fallback;
  var values = meta.getRange(2, 1, meta.getLastRow() - 1, 2).getDisplayValues();
  for (var i = 0; i < values.length; i++) {
    if (String(values[i][0] || '').trim() === key) {
      var v = String(values[i][1] || '').trim();
      return v || fallback;
    }
  }
  return fallback;
}

function getLegacyExecUrl_() {
  return getMetaValue_('舊版公佈欄網址', LEGACY_EXEC_URL);
}

function getLegacySpreadsheetId_() {
  return getMetaValue_('舊版試算表ID', '');
}

function seedDemoIfEmpty_() {
  var ss = getSpreadsheet_();
  var notices = ss.getSheetByName(SHEET_NOTICES);
  if (notices.getLastRow() > 1) return;
  var tz = Session.getScriptTimeZone();
  var todayKey = Utilities.formatDate(new Date(), tz, 'yyyy/MM/dd');
  notices.getRange(2, 1, 2, 2).setValues([
    [todayKey, '請記得帶聯絡簿簽名'],
    [todayKey, '明天體育課請穿運動服'],
  ]);
  var subjects = ss.getSheetByName(SHEET_SUBJECTS);
  subjects.getRange(2, 1, 2, 2).setValues([
    [todayKey, '國語'],
    [todayKey, '數學'],
  ]);
}

/** 匯入指定的今日作業（由 clasp 執行，無需帶參數） */
function importAssignedHomework() {
  var notices = ['國習 P 52 53', '數習 3-2', '考國 L7 小卷（12/14）', '今：考生'];
  saveTodayNotices(notices);
  return saveTodaySubjects([]);
}

function getScrapeToken_() {
  return getMetaValue_('同步密鑰', DEFAULT_SCRAPE_TOKEN);
}

/**
 * 給 GitHub Actions 瀏覽器爬蟲寫入「當天」事項。
 * body: { token, notices: string[], subjects: string[], dateLabel? }
 */
function importScrapedToday_(body) {
  var token = String((body && body.token) || '');
  if (!token || token !== getScrapeToken_()) {
    return { ok: false, error: 'AUTH', message: '同步密鑰不正確' };
  }

  var notices = stripPlaceholderNotices_((body && body.notices) || []);
  var subjects = stripPlaceholderSubjects_((body && body.subjects) || []);
  // 公佈欄寫「今日尚無聯絡事項」時也要覆寫成空白，避免週末仍顯示昨天作業
  saveTodayNotices(notices);
  saveTodaySubjects(subjects);
  var summary = getDailySummaryFast_();
  return {
    ok: true,
    source: 'legacy_browser_scrape',
    message: notices.length
      ? '已從舊版公佈欄網頁（瀏覽器爬蟲）寫入當天'
      : '公佈欄今天沒有聯絡事項，已清空當天',
    dateLabel: summary.dateLabel,
    noticeCount: summary.notices.length,
    subjectCount: summary.subjects.length,
    summary: summary,
    rolledForward: false,
    cleared: notices.length === 0,
  };
}

function invalidateDailyCache_() {
  var tz = Session.getScriptTimeZone();
  var todayKey = Utilities.formatDate(new Date(), tz, 'yyyy/MM/dd');
  CacheService.getScriptCache().remove('dailySummary:' + todayKey);
}

/**
 * 老師端可呼叫：批次寫入今日事項後清快取
 * notices: string[]
 */
function saveTodayNotices(notices) {
  ensureSchema_();
  var ss = getSpreadsheet_();
  var sheet = ss.getSheetByName(SHEET_NOTICES);
  var tz = Session.getScriptTimeZone();
  var todayKey = Utilities.formatDate(new Date(), tz, 'yyyy/MM/dd');
  replaceRowsForDate_(sheet, todayKey, tz, normalizeNoticeList_(notices));
  invalidateDailyCache_();
  return getDailySummaryFast_();
}

/**
 * 老師端可呼叫：批次寫入今日成績科目後清快取
 * subjects: string[]
 */
function saveTodaySubjects(subjects) {
  ensureSchema_();
  var ss = getSpreadsheet_();
  var sheet = ss.getSheetByName(SHEET_SUBJECTS);
  var tz = Session.getScriptTimeZone();
  var todayKey = Utilities.formatDate(new Date(), tz, 'yyyy/MM/dd');
  replaceRowsForDate_(sheet, todayKey, tz, normalizeSubjectList_(subjects));
  invalidateDailyCache_();
  return getDailySummaryFast_();
}

/** 只改寫指定日期的列，其他日期列原樣保留 */
function replaceRowsForDate_(sheet, dateKey, tz, texts) {
  var last = sheet.getLastRow();
  var kept = [];
  if (last >= 2) {
    var values = sheet.getRange(2, 1, last - 1, 2).getDisplayValues();
    for (var i = 0; i < values.length; i++) {
      var key = normalizeDateKey_(String(values[i][0] || ''), tz);
      var content = String(values[i][1] || '').trim();
      if (!content) continue;
      if (key === dateKey) continue;
      kept.push([values[i][0], values[i][1]]);
    }
  }
  var list = texts || [];
  for (var j = 0; j < list.length; j++) {
    var item = String(list[j] || '').trim();
    if (item) kept.push([dateKey, item]);
  }
  if (last >= 2) {
    sheet.getRange(2, 1, last - 1, 2).clearContent();
  }
  if (kept.length) {
    sheet.getRange(2, 1, kept.length, 2).setValues(kept);
  }
}

/**
 * 「換天」：向舊版公佈欄取當天資料，依日期覆寫聯絡簿。
 * 不把昨天滾進來；來源標了別天則當天改為空白。
 * 舊版 iframe 讀不到時：保留現有今日列，回傳 skippedWrite（前端以提示顯示，不整頁失敗）。
 */
function changeDay() {
  ensureSchema_();
  var tz = Session.getScriptTimeZone();
  var todayKey = Utilities.formatDate(new Date(), tz, 'yyyy/MM/dd');
  invalidateDailyCache_();
  var fetched = fetchLegacyDailySummary_();
  var skippedWrite = !!fetched.unreachable;
  var notices = [];
  var subjects = [];

  if (!skippedWrite) {
    var sourceDate = fetched.dateLabel
      ? normalizeDateKey_(String(fetched.dateLabel), tz)
      : todayKey;
    if (sourceDate && sourceDate !== todayKey) {
      skippedWrite = true;
      fetched.message =
        '公佈欄日期是 ' +
        sourceDate +
        '，不是今天 ' +
        todayKey +
        '，聯絡簿未改寫';
    } else {
      notices = stripPlaceholderNotices_(normalizeNoticeList_(fetched.notices));
      subjects = stripPlaceholderSubjects_(normalizeSubjectList_(fetched.subjects));
      saveTodayNotices(notices);
      saveTodaySubjects(subjects);
    }
  } else {
    var kept = getDailySummaryFast_();
    fetched.message =
      (fetched.message || '舊版公佈欄暫時讀不到') +
      (kept.notices.length
        ? '，已保留目前 ' + kept.notices.length + ' 則聯絡事項'
        : '，今日尚無事項可顯示');
  }

  var summary = getDailySummaryFast_();
  var message = skippedWrite
    ? fetched.message || '無法取得當天資料，聯絡簿未改寫'
    : '已換成 ' + todayKey + ' 的聯絡簿（' + summary.notices.length + ' 則）';
  return {
    ok: true,
    source: fetched.source || 'change_day',
    message: message,
    dateLabel: todayKey,
    noticeCount: summary.notices.length,
    subjectCount: summary.subjects.length,
    summary: summary,
    skippedWrite: skippedWrite,
    replaced: !skippedWrite,
  };
}

/** 時間觸發器／排程專用：強制再同步舊版 */
function ensureTodayReadyForced() {
  return ensureTodayReady(true);
}

/**
 * 每日確保「當天」有可顯示資料：
 * 1) 今天已有事項且未 force：直接回傳（進 App 快速路徑）
 * 2) force 或今天空白：先嘗試從舊版公佈欄同步
 * 3) 若公佈欄已明確回覆（含「無作業」）或週末：不把昨天滾進來
 * 4) 平日且公佈欄讀不到、今天仍空：才把最近一日滾到今天
 */
function ensureTodayReady(forceSync) {
  ensureSchema_();
  var tz = Session.getScriptTimeZone();
  var todayKey = Utilities.formatDate(new Date(), tz, 'yyyy/MM/dd');
  var existing = getDailySummaryFast_();

  if (!forceSync && existing.notices.length > 0) {
    return {
      ok: true,
      source: 'today_ready',
      message: '',
      dateLabel: todayKey,
      noticeCount: existing.notices.length,
      subjectCount: existing.subjects.length,
      summary: existing,
      rolledForward: false,
    };
  }

  var syncResult = syncFromLegacyBoard();
  var summary = getDailySummaryFast_();
  if (summary.notices.length > 0) {
    return {
      ok: true,
      source: syncResult.source || 'ok',
      message: syncResult.message || '',
      dateLabel: todayKey,
      noticeCount: summary.notices.length,
      subjectCount: summary.subjects.length,
      summary: summary,
      rolledForward: false,
    };
  }

  // 公佈欄已讀到「今天空白」：維持空白，不要拿昨天作業來充數
  if (!syncResult.skippedWrite) {
    return {
      ok: true,
      source: syncResult.source || 'empty',
      message: syncResult.message || '今天尚無聯絡事項',
      dateLabel: todayKey,
      noticeCount: 0,
      subjectCount: summary.subjects.length,
      summary: summary,
      rolledForward: false,
    };
  }

  // 週末本來就常沒作業；讀不到公佈欄時也不要把週五滾進來
  if (isWeekendDateKey_(todayKey, tz)) {
    return {
      ok: true,
      source: 'weekend_empty',
      message: '週末沒有聯絡事項',
      dateLabel: todayKey,
      noticeCount: 0,
      subjectCount: summary.subjects.length,
      summary: summary,
      rolledForward: false,
    };
  }

  var rolled = rollForwardLatestToToday_();
  summary = getDailySummaryFast_();
  return {
    ok: true,
    source: rolled.didRoll ? 'rolled_forward' : syncResult.source || 'empty',
    message: rolled.didRoll
      ? '今天尚無新資料，已將 ' + rolled.fromDate + ' 的事項滾到今天'
      : syncResult.message || '今天尚無聯絡事項',
    dateLabel: todayKey,
    noticeCount: summary.notices.length,
    subjectCount: summary.subjects.length,
    summary: summary,
    rolledForward: !!rolled.didRoll,
    fromDate: rolled.fromDate || '',
  };
}

function isWeekendDateKey_(dateKey, tz) {
  var parts = String(dateKey || '').split('/');
  if (parts.length !== 3) return false;
  var d = new Date(
    Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]), 12, 0, 0),
  );
  if (isNaN(d.getTime())) return false;
  var weekday = Number(Utilities.formatDate(d, 'UTC', 'u')); // 1=Mon … 7=Sun
  return weekday === 6 || weekday === 7;
}

/**
 * 從舊版放學公佈欄同步「今天」的事項／科目到學校APP 試算表。
 * 優先：舊版 JSON（需在舊版合併 JsonApi.gs）
 * 其次：設定中的舊版試算表 ID 直接讀表
 * 若舊版當日無資料：寫入空陣列（不回填昨天）
 * 若舊版介面尚無法讀取：保留現有今日列，不清空
 */
function syncFromLegacyBoard() {
  ensureSchema_();
  var tz = Session.getScriptTimeZone();
  var todayKey = Utilities.formatDate(new Date(), tz, 'yyyy/MM/dd');
  var fetched = fetchLegacyDailySummary_();

  if (fetched.unreachable) {
    var kept = getDailySummaryFast_();
    return {
      ok: true,
      source: fetched.source,
      message: fetched.message || '',
      dateLabel: todayKey,
      noticeCount: kept.notices.length,
      subjectCount: kept.subjects.length,
      summary: kept,
      skippedWrite: true,
    };
  }

  var notices = stripPlaceholderNotices_(fetched.notices || []);
  var subjects = stripPlaceholderSubjects_(fetched.subjects || []);
  if (fetched.dateLabel) {
    var sourceDate = normalizeDateKey_(String(fetched.dateLabel), tz);
    if (sourceDate && sourceDate !== todayKey) {
      var keptToday = getDailySummaryFast_();
      return {
        ok: true,
        source: fetched.source,
        message:
          '公佈欄日期是 ' +
          sourceDate +
          '，不是今天 ' +
          todayKey +
          '，已保留現有當天資料',
        dateLabel: todayKey,
        noticeCount: keptToday.notices.length,
        subjectCount: keptToday.subjects.length,
        summary: keptToday,
        skippedWrite: true,
      };
    }
  }

  // 覆寫今天列（即使為空也不回填昨天；佔位文案視為空）
  saveTodayNotices(notices);
  saveTodaySubjects(subjects);

  var summary = getDailySummaryFast_();
  return {
    ok: true,
    source: fetched.source,
    message: fetched.message || '',
    dateLabel: todayKey,
    noticeCount: summary.notices.length,
    subjectCount: summary.subjects.length,
    summary: summary,
  };
}

/** 把最近一日（早於今天）的事項／科目複製成今天的列 */
function rollForwardLatestToToday_() {
  var ss = getSpreadsheet_();
  var tz = Session.getScriptTimeZone();
  var todayKey = Utilities.formatDate(new Date(), tz, 'yyyy/MM/dd');
  var latest = findLatestDateBefore_(ss, todayKey, tz);
  if (!latest) return { didRoll: false, fromDate: '' };

  var notices = readNoticesForDate_(ss, latest).map(function (n) {
    return n.content;
  });
  var subjects = readSubjectsForDate_(ss, latest);
  if (!notices.length && !subjects.length) return { didRoll: false, fromDate: latest };

  saveTodayNotices(notices);
  saveTodaySubjects(subjects);
  return { didRoll: true, fromDate: latest };
}

function findLatestDateBefore_(ss, todayKey, tz) {
  var sheet = ss.getSheetByName(SHEET_NOTICES);
  if (!sheet || sheet.getLastRow() < 2) return '';
  var values = sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getDisplayValues();
  var best = '';
  for (var i = 0; i < values.length; i++) {
    var key = normalizeDateKey_(String(values[i][0] || ''), tz);
    if (!key || key >= todayKey) continue;
    if (key > best) best = key;
  }
  return best;
}

function fetchLegacyDailySummary_() {
  var jsonResult = fetchLegacyJsonSummary_();
  if (jsonResult) return jsonResult;

  var sheetResult = fetchLegacySheetSummary_();
  if (sheetResult) return sheetResult;

  var htmlResult = fetchLegacyHtmlSummary_();
  if (htmlResult) return htmlResult;

  return {
    notices: [],
    subjects: [],
    unreachable: true,
    source: 'unreachable',
    message:
      '舊版 JSON／試算表／網頁尚無法讀取，已保留現有今日資料（請合併 JsonApi.gs 或在設定填「舊版試算表ID」）',
  };
}

/**
 * 舊版只有 HtmlService 頁面時：抓外殼 → iframe → 抽出事項／科目。
 * 不改舊版專案、也不需要試算表 ID。
 */
function fetchLegacyHtmlSummary_() {
  var base = getLegacyExecUrl_();
  var pages = [];
  var seen = {};
  var queue = [base];
  var maxPages = 6;

  while (queue.length && pages.length < maxPages) {
    var url = queue.shift();
    if (!url || seen[url]) continue;
    seen[url] = true;
    var html = fetchUrlText_(url);
    if (!html) continue;
    pages.push(html);

    var iframes = extractIframeSrcs_(html);
    for (var i = 0; i < iframes.length; i++) {
      if (!seen[iframes[i]]) queue.push(iframes[i]);
    }
    var host = extractSandboxHost_(html);
    if (host && !seen[host]) queue.push(host);
  }

  var emptyToday = null;
  for (var p = 0; p < pages.length; p++) {
    var parsed = parseLegacyHtmlPage_(pages[p]);
    if (!parsed) continue;
    var notices = stripPlaceholderNotices_(parsed.notices);
    var subjects = stripPlaceholderSubjects_(parsed.subjects);
    if (notices.length) {
      return {
        notices: notices,
        subjects: subjects,
        dateLabel: parsed.dateLabel || '',
        source: 'legacy_html',
        message: '已從舊版公佈欄網頁同步',
      };
    }
    // 公佈欄明確顯示「今日尚無聯絡事項」也算讀到當天
    if (parsed.notices.length || parsed.dateLabel) {
      emptyToday = {
        notices: [],
        subjects: subjects,
        dateLabel: parsed.dateLabel || '',
        source: 'legacy_html_empty',
        message: '公佈欄今天沒有聯絡事項',
      };
    }
  }
  return emptyToday;
}

function extractSandboxHost_(html) {
  var text = String(html || '');
  var match =
    text.match(/"sandboxHost"\s*:\s*"(https:[^"]+)"/) ||
    text.match(/sandboxHost\\?"\s*:\s*\\?"(https:[^\\"']+)/);
  if (!match) return '';
  return String(match[1] || '')
    .replace(/\\\//g, '/')
    .replace(/\\u003d/g, '=')
    .trim();
}

function fetchUrlText_(url) {
  try {
    var resp = UrlFetchApp.fetch(url, {
      muteHttpExceptions: true,
      followRedirects: true,
      headers: {
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'User-Agent':
          'Mozilla/5.0 (compatible; SchoolAppSync/1.0; +https://vincent1021210.github.io/School-APP/)',
      },
    });
    var code = resp.getResponseCode();
    if (code < 200 || code >= 400) return '';
    return String(resp.getContentText() || '');
  } catch (err) {
    return '';
  }
}

function extractIframeSrcs_(html) {
  var out = [];
  var re = /<iframe\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi;
  var match;
  while ((match = re.exec(html))) {
    var src = decodeHtmlEntities_(match[1] || '').trim();
    if (
      src &&
      (src.indexOf('googleusercontent.com') >= 0 ||
        src.indexOf('userCodeAppPanel') >= 0 ||
        src.indexOf('userHtmlFrame') >= 0 ||
        src.indexOf('/macros/') >= 0)
    ) {
      out.push(src);
    }
  }
  var idMatch = html.match(/id=["']userHtmlFrame["'][^>]*src=["']([^"']+)["']/i);
  if (idMatch && idMatch[1]) out.unshift(decodeHtmlEntities_(idMatch[1]).trim());
  return uniqueStrings_(out);
}

function parseLegacyHtmlPage_(html) {
  if (!html || html.indexOf('<') < 0) return null;
  var subjectHeading = findHeadingIndex_(html, ['成績科目', '今日成績', '登載科目']);
  var noticeHeading = findHeadingIndex_(html, ['今日事項', '聯絡事項', '今日聯絡', '放學公佈']);

  var noticesHtml = html;
  var subjectsHtml = '';
  if (subjectHeading >= 0) {
    subjectsHtml = html.slice(subjectHeading);
    if (noticeHeading >= 0 && noticeHeading < subjectHeading) {
      noticesHtml = html.slice(noticeHeading, subjectHeading);
    } else if (noticeHeading > subjectHeading) {
      noticesHtml = html.slice(noticeHeading);
      subjectsHtml = html.slice(subjectHeading, noticeHeading);
    }
  } else if (noticeHeading >= 0) {
    noticesHtml = html.slice(noticeHeading);
  }

  var notices = extractListItems_(noticesHtml);
  var subjects = subjectsHtml ? extractListItems_(subjectsHtml) : [];

  if (!notices.length) notices = extractListItems_(html);
  notices = notices.filter(isLikelyNotice_);
  subjects = uniqueStrings_(subjects.filter(isLikelySubject_));

  if (!notices.length) return null;
  return { notices: notices, subjects: subjects, dateLabel: extractLegacyDateLabel_(html) };
}

function extractLegacyDateLabel_(html) {
  var text = collapseWs_(stripTags_(html));
  var match = text.match(/日期\s*[：:]\s*(\d{1,4}[\/.\-年]\d{1,2}[\/.\-月]\d{1,4}日?)/);
  if (!match) return '';
  return normalizeDateKey_(match[1], Session.getScriptTimeZone());
}

function findHeadingIndex_(html, labels) {
  var lower = html.toLowerCase();
  for (var i = 0; i < labels.length; i++) {
    var idx = lower.indexOf(String(labels[i]).toLowerCase());
    if (idx >= 0) return idx;
  }
  return -1;
}

function extractListItems_(html) {
  var out = [];
  var liRe = /<li\b[^>]*>([\s\S]*?)<\/li>/gi;
  var match;
  while ((match = liRe.exec(html))) {
    var text = collapseWs_(stripTags_(match[1] || ''));
    if (text) out.push(text);
  }
  if (!out.length) {
    var pRe = /<p\b[^>]*>([\s\S]*?)<\/p>/gi;
    while ((match = pRe.exec(html))) {
      var pText = collapseWs_(stripTags_(match[1] || ''));
      if (pText) out.push(pText);
    }
  }
  return uniqueStrings_(out);
}

function isLikelyNotice_(text) {
  if (!text || text.length < 2 || text.length > 400) return false;
  if (
    /Report abuse|Learn more|Dismiss|This application was created|Google Apps Script|使用 PATS|登入/i.test(
      text,
    )
  ) {
    return false;
  }
  return true;
}

function isLikelySubject_(text) {
  if (!text || text.length > 20) return false;
  return /^[\u4e00-\u9fffA-Za-z0-9]{1,12}$/.test(text);
}

function stripTags_(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
}

function decodeHtmlEntities_(text) {
  return String(text || '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, function (_, n) {
      return String.fromCharCode(Number(n));
    });
}

function collapseWs_(text) {
  return decodeHtmlEntities_(text).replace(/\s+/g, ' ').trim();
}

function uniqueStrings_(list) {
  var out = [];
  var seen = {};
  for (var i = 0; i < list.length; i++) {
    var s = String(list[i] || '').trim();
    if (!s || seen[s]) continue;
    seen[s] = true;
    out.push(s);
  }
  return out;
}

function fetchLegacyJsonSummary_() {
  var base = getLegacyExecUrl_();
  var urls = [
    base + (base.indexOf('?') >= 0 ? '&' : '?') + 'format=json&action=getDailySummary',
    base + (base.indexOf('?') >= 0 ? '&' : '?') + 'action=getDailySummary&format=json',
  ];

  for (var u = 0; u < urls.length; u++) {
    try {
      var resp = UrlFetchApp.fetch(urls[u], {
        muteHttpExceptions: true,
        followRedirects: true,
        headers: { Accept: 'application/json,text/plain,*/*' },
      });
      var code = resp.getResponseCode();
      var text = String(resp.getContentText() || '').trim();
      if (code < 200 || code >= 300) continue;
      if (!text || text.charAt(0) === '<') continue;

      var parsed = JSON.parse(text);
      if (parsed && parsed.error) continue;
      var dateLabel = parsed.dateLabel || parsed.date || '';
      return {
        notices: normalizeNoticeList_(parsed.notices),
        subjects: normalizeSubjectList_(parsed.subjects),
        dateLabel: dateLabel ? normalizeDateKey_(String(dateLabel), Session.getScriptTimeZone()) : '',
        source: 'legacy_json',
        message: '已從舊版 JSON API 同步',
      };
    } catch (err) {
      // try next url
    }
  }
  return null;
}

/**
 * 若設定了「舊版試算表ID」，直接讀舊版試算表今日列。
 * 會嘗試常見工作表名稱與欄位配置。
 */
function fetchLegacySheetSummary_() {
  var legacyId = getLegacySpreadsheetId_();
  if (!legacyId) return null;

  try {
    var ss = SpreadsheetApp.openById(legacyId);
  } catch (err) {
    return {
      notices: [],
      subjects: [],
      source: 'legacy_sheet_error',
      message: '無法開啟舊版試算表：' + String(err && err.message ? err.message : err),
    };
  }

  var tz = Session.getScriptTimeZone();
  var todayKey = Utilities.formatDate(new Date(), tz, 'yyyy/MM/dd');
  var notices = readLegacyNoticesFromSpreadsheet_(ss, todayKey, tz);
  var subjects = readLegacySubjectsFromSpreadsheet_(ss, todayKey, tz);

  return {
    notices: notices,
    subjects: subjects,
    dateLabel: todayKey,
    source: 'legacy_sheet',
    message: '已從舊版試算表同步',
  };
}

function readLegacyNoticesFromSpreadsheet_(ss, todayKey, tz) {
  var candidateNames = ['今日事項', '聯絡事項', '事項', 'Notices', 'notice'];
  var sheets = ss.getSheets();
  for (var i = 0; i < sheets.length; i++) {
    var name = sheets[i].getName();
    for (var c = 0; c < candidateNames.length; c++) {
      if (name.indexOf(candidateNames[c]) >= 0 || name === candidateNames[c]) {
        var rows = readDateContentPairs_(sheets[i], todayKey, tz);
        if (rows.length) return rows;
      }
    }
  }
  // 掃描所有表：找「日期+內容」兩欄
  for (var j = 0; j < sheets.length; j++) {
    var found = readDateContentPairs_(sheets[j], todayKey, tz);
    if (found.length) {
      return found;
    }
  }
  return [];
}

function readLegacySubjectsFromSpreadsheet_(ss, todayKey, tz) {
  var candidateNames = ['成績科目', '科目', 'Subjects', 'subject'];
  var sheets = ss.getSheets();
  for (var i = 0; i < sheets.length; i++) {
    var name = sheets[i].getName();
    for (var c = 0; c < candidateNames.length; c++) {
      if (name.indexOf(candidateNames[c]) >= 0 || name === candidateNames[c]) {
        return readDateContentPairs_(sheets[i], todayKey, tz);
      }
    }
  }
  return [];
}

function readDateContentPairs_(sheet, todayKey, tz) {
  if (!sheet || sheet.getLastRow() < 2) return [];
  var last = sheet.getLastRow();
  var lastCol = Math.min(sheet.getLastColumn(), 4);
  if (lastCol < 2) return [];
  var values = sheet.getRange(1, 1, last, lastCol).getDisplayValues();
  var start = 0;
  // 略過表頭
  var h0 = String(values[0][0] || '');
  var h1 = String(values[0][1] || '');
  if (/日期|date/i.test(h0) || /內容|事項|科目|subject|content/i.test(h1)) {
    start = 1;
  }
  var out = [];
  for (var i = start; i < values.length; i++) {
    var dateCell = String(values[i][0] || '').trim();
    var content = String(values[i][1] || '').trim();
    if (!content) continue;
    if (normalizeDateKey_(dateCell, tz) === todayKey) {
      out.push(content);
    }
  }
  return out;
}

function normalizeNoticeList_(raw) {
  var list = Array.isArray(raw) ? raw : [];
  var out = [];
  for (var i = 0; i < list.length; i++) {
    var item = list[i];
    if (typeof item === 'string') {
      var t = item.trim();
      if (t) out.push(t);
    } else if (item && typeof item === 'object' && item.content != null) {
      var c = String(item.content).trim();
      if (c) out.push(c);
    }
  }
  return out;
}

function normalizeSubjectList_(raw) {
  var list = Array.isArray(raw) ? raw : [];
  var out = [];
  var seen = {};
  for (var i = 0; i < list.length; i++) {
    var s = String(list[i] == null ? '' : list[i]).trim();
    if (!s || seen[s]) continue;
    seen[s] = true;
    out.push(s);
  }
  return out;
}

/** 舊版空班常寫「今日尚無聯絡事項。」，不當成真實作業 */
function isPlaceholderNotice_(text) {
  var t = String(text || '').replace(/[。．.！!？?\s]/g, '');
  return (
    !t ||
    t === '今日尚無聯絡事項' ||
    t === '尚無聯絡事項' ||
    t === '無' ||
    t === '無事項'
  );
}

function isPlaceholderSubject_(text) {
  var t = String(text || '').replace(/[。．.！!？?\s]/g, '');
  return !t || t === '今日各科無登載成績' || t === '無' || t === '無科目';
}

function stripPlaceholderNotices_(list) {
  var raw = normalizeNoticeList_(list);
  var out = [];
  for (var i = 0; i < raw.length; i++) {
    if (!isPlaceholderNotice_(raw[i])) out.push(raw[i]);
  }
  return out;
}

function stripPlaceholderSubjects_(list) {
  var raw = normalizeSubjectList_(list);
  var out = [];
  for (var i = 0; i < raw.length; i++) {
    if (!isPlaceholderSubject_(raw[i])) out.push(raw[i]);
  }
  return out;
}

/**
 * 安裝每日時間觸發器（台北時間約 16:00–17:00 區間執行一次）
 * 可重複呼叫：會先清除同名 handler 的舊觸發器。
 */
function installDailySyncTrigger() {
  removeDailySyncTriggers_();

  // 每天在 16 點這個小時內觸發（Apps Script 以專案時區解讀）
  ScriptApp.newTrigger(DAILY_SYNC_HANDLER)
    .timeBased()
    .atHour(16)
    .everyDays(1)
    .inTimezone('Asia/Taipei')
    .create();

  var triggers = ScriptApp.getProjectTriggers().filter(function (t) {
    return t.getHandlerFunction() === DAILY_SYNC_HANDLER;
  });

  return {
    ok: true,
    message: '已安裝每日 16:00（Asia/Taipei）同步觸發器',
    handler: DAILY_SYNC_HANDLER,
    triggerCount: triggers.length,
  };
}

function removeDailySyncTriggers_() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === DAILY_SYNC_HANDLER) {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
}

function normalizeEmail_(raw) {
  return String(raw || '').trim().toLowerCase();
}

function isValidEmail_(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function getMailSheet_() {
  ensureSchema_();
  return getSpreadsheet_().getSheetByName(SHEET_MAIL);
}

function findMailRow_(sheet, email) {
  var last = sheet.getLastRow();
  if (last < 2) return 0;
  var values = sheet.getRange(2, 1, last - 1, 1).getDisplayValues();
  for (var i = 0; i < values.length; i++) {
    if (normalizeEmail_(values[i][0]) === email) return i + 2;
  }
  return 0;
}

function subscribeMail_(rawEmail, note) {
  var email = normalizeEmail_(rawEmail);
  if (!isValidEmail_(email)) {
    return { ok: false, error: 'EMAIL_INVALID', message: '請輸入有效的 Gmail／電子郵件' };
  }
  var sheet = getMailSheet_();
  var now = new Date().toISOString();
  var row = findMailRow_(sheet, email);
  var label = String(note || '').trim();
  if (row) {
    sheet.getRange(row, 2, 1, 3).setValues([['1', label, now]]);
  } else {
    sheet.appendRow([email, '1', label, now]);
  }
  return {
    ok: true,
    subscribed: true,
    email: email,
    message: '已開啟每天 18:00 寄送今日聯絡簿',
  };
}

function unsubscribeMail_(rawEmail) {
  var email = normalizeEmail_(rawEmail);
  if (!isValidEmail_(email)) {
    return { ok: false, error: 'EMAIL_INVALID', message: '請輸入有效的 Gmail／電子郵件' };
  }
  var sheet = getMailSheet_();
  var row = findMailRow_(sheet, email);
  if (row) {
    sheet.getRange(row, 2, 1, 3).setValues([['0', sheet.getRange(row, 3).getDisplayValue(), new Date().toISOString()]]);
  }
  return {
    ok: true,
    subscribed: false,
    email: email,
    message: '已停止每日寄送',
  };
}

function mailStatus_(rawEmail) {
  var email = normalizeEmail_(rawEmail);
  if (!isValidEmail_(email)) {
    return { ok: true, subscribed: false, email: email };
  }
  var sheet = getMailSheet_();
  var row = findMailRow_(sheet, email);
  if (!row) return { ok: true, subscribed: false, email: email };
  var enabled = String(sheet.getRange(row, 2).getDisplayValue() || '').trim();
  return {
    ok: true,
    subscribed: enabled === '1' || enabled.toLowerCase() === 'true',
    email: email,
  };
}

function listActiveMailSubscribers_() {
  var sheet = getMailSheet_();
  var last = sheet.getLastRow();
  if (last < 2) return [];
  var values = sheet.getRange(2, 1, last - 1, 2).getDisplayValues();
  var out = [];
  var seen = {};
  for (var i = 0; i < values.length; i++) {
    var email = normalizeEmail_(values[i][0]);
    var enabled = String(values[i][1] || '').trim();
    if (!isValidEmail_(email) || seen[email]) continue;
    if (enabled !== '1' && enabled.toLowerCase() !== 'true') continue;
    seen[email] = true;
    out.push(email);
  }
  return out;
}

function buildDailyMailBodies_(summary) {
  var dateLabel = summary && summary.dateLabel ? summary.dateLabel : '';
  var notices = (summary && summary.notices) || [];
  var subjects = (summary && summary.subjects) || [];
  var lines = [];
  lines.push('家庭聯絡簿' + (dateLabel ? '（' + dateLabel + '）' : ''));
  lines.push('');
  lines.push('今日聯絡事項');
  if (!notices.length) {
    lines.push('（今日尚無聯絡事項）');
  } else {
    for (var i = 0; i < notices.length; i++) {
      var content = notices[i] && notices[i].content != null ? notices[i].content : notices[i];
      lines.push(i + 1 + '. ' + String(content || ''));
    }
  }
  lines.push('');
  lines.push('今日成績登載科目：' + (subjects.length ? subjects.join('、') : '無'));
  lines.push('');
  lines.push('— 班級家庭聯絡簿');

  var htmlItems = notices.length
    ? notices
        .map(function (n, idx) {
          var c = n && n.content != null ? n.content : n;
          return '<li>' + escapeMailHtml_(String(c || '')) + '</li>';
        })
        .join('')
    : '<li>（今日尚無聯絡事項）</li>';

  var html = [
    '<div style="font-family:system-ui,-apple-system,\'Noto Sans TC\',sans-serif;max-width:480px;color:#1f2937;line-height:1.7">',
    '<h2 style="margin:0 0 8px;color:#0f766e">今日放學公佈欄</h2>',
    dateLabel ? '<p style="color:#6b7280;margin:0 0 16px">' + escapeMailHtml_(dateLabel) + '</p>' : '',
    '<p style="font-weight:700;margin:0 0 8px">今日聯絡事項</p>',
    '<ol style="margin:0 0 16px;padding-left:1.2rem">' + htmlItems + '</ol>',
    '<p style="font-weight:700;margin:0 0 4px">今日成績登載科目</p>',
    '<p style="color:#0f766e;margin:0 0 16px">' +
      escapeMailHtml_(subjects.length ? subjects.join('、') : '無') +
      '</p>',
    '<p style="color:#6b7280;font-size:13px">每天 18:00 自動寄送 · 班級家庭聯絡簿</p>',
    '</div>',
  ].join('');

  return {
    subject: '家庭聯絡簿' + (dateLabel ? ' ' + dateLabel : ''),
    text: lines.join('\n'),
    html: html,
  };
}

function escapeMailHtml_(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getEffectiveMailUser_() {
  try {
    var effective = Session.getEffectiveUser().getEmail();
    if (effective) return normalizeEmail_(effective);
  } catch (err) {}
  try {
    var active = Session.getActiveUser().getEmail();
    if (active) return normalizeEmail_(active);
  } catch (err2) {}
  return '';
}

function isAllowedMailSender_() {
  var actor = getEffectiveMailUser_();
  // 時間觸發器有時讀不到信箱；只擋「明確是別的 Google 帳號」
  if (!actor) return true;
  return actor === normalizeEmail_(MAIL_FROM);
}

var MAIL_SENT_PROP = 'lastMailDate';

function getLastMailDate_() {
  try {
    return String(PropertiesService.getScriptProperties().getProperty(MAIL_SENT_PROP) || '');
  } catch (err) {
    return '';
  }
}

function markMailSentToday_(todayKey) {
  try {
    PropertiesService.getScriptProperties().setProperty(MAIL_SENT_PROP, todayKey);
  } catch (err) {}
}

/** 編輯器請選這個執行（會跳出授權；允許後立刻寄給已訂閱信箱） */
function sendDailyMailNow(e) {
  // 不可 try/catch：沒授權時必須讓編輯器跳出「審查權限」
  MailApp.getRemainingDailyQuota();
  var hour = Number(Utilities.formatDate(new Date(), 'Asia/Taipei', 'H'));
  // 舊的早上觸發器若還在：改排到 18:00，早上不再寄
  if (e && e.triggerUid && hour < 17) {
    installDailyMailTrigger();
    return { ok: true, skipped: 'rescheduled_to_18', message: '已改為每天 18:00 寄送' };
  }
  var result = sendDailyContactBookMail_();
  if (result && result.skipped) return result;
  if (!result || result.failed || !result.sent) {
    throw new Error(result && result.message ? result.message : '寄信失敗');
  }
  return result;
}

function removeDailyMailTriggers_() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    var name = triggers[i].getHandlerFunction();
    if (name === 'sendDailyMailNow' || name === 'sendDailyContactBookMail_') {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
}

/** 用 patspats799 這個專案執行一次：每天台北 18:00 寄，19:30／21:10 空白則補寄 */
function installDailyMailTrigger() {
  if (!isAllowedMailSender_()) {
    removeDailyMailTriggers_();
    throw new Error('請用 ' + MAIL_FROM + ' 的專案安裝寄信觸發器，原本帳號不會寄信');
  }
  MailApp.getRemainingDailyQuota();
  removeDailyMailTriggers_();
  var tz = 'Asia/Taipei';
  ScriptApp.newTrigger('sendDailyMailNow').timeBased().atHour(18).everyDays(1).inTimezone(tz).create();
  ScriptApp.newTrigger('sendDailyMailNow')
    .timeBased()
    .atHour(19)
    .nearMinute(30)
    .everyDays(1)
    .inTimezone(tz)
    .create();
  ScriptApp.newTrigger('sendDailyMailNow')
    .timeBased()
    .atHour(21)
    .nearMinute(10)
    .everyDays(1)
    .inTimezone(tz)
    .create();
  return {
    ok: true,
    message: '已安裝每天 18:00、19:30、21:10（Asia/Taipei）寄信／補寄觸發器',
    handler: 'sendDailyMailNow',
  };
}

/** 在原本的「學校APP」專案執行：刪掉寄信觸發器，避免兩個帳號都寄 */
function disableDailyMailFromThisProject() {
  removeDailyMailTriggers_();
  return {
    ok: true,
    actor: getEffectiveMailUser_(),
    message: '已移除此專案的每日寄信觸發器',
  };
}

/** GitHub Actions 台北 18:00 或手動呼叫 */
function sendDailyContactBookMail_() {
  if (!isAllowedMailSender_()) {
    return {
      ok: true,
      sent: 0,
      failed: 0,
      skipped: 'wrong_sender',
      actor: getEffectiveMailUser_(),
      from: MAIL_FROM,
      message: '已略過：僅 ' + MAIL_FROM + ' 可寄信',
    };
  }

  var tz = Session.getScriptTimeZone();
  var todayKey = Utilities.formatDate(new Date(), tz, 'yyyy/MM/dd');
  if (getLastMailDate_() === todayKey) {
    var already = getDailySummaryFast_();
    return {
      ok: true,
      sent: 0,
      failed: 0,
      skipped: 'already_sent',
      dateLabel: todayKey,
      noticeCount: (already.notices || []).length,
      message: '今天已寄過聯絡簿',
    };
  }

  try {
    ensureTodayReady(true);
  } catch (syncErr) {}
  invalidateDailyCache_();
  var summary = getDailySummaryFast_();
  var subscribers = listActiveMailSubscribers_();
  if (!subscribers.length) {
    return {
      ok: true,
      sent: 0,
      failed: 0,
      skipped: 'no_subscribers',
      dateLabel: summary.dateLabel || '',
      noticeCount: (summary.notices || []).length,
      message: '尚無已輸入 Gmail 的訂閱者',
    };
  }

  if (!(summary.notices || []).length) {
    return {
      ok: true,
      sent: 0,
      failed: 0,
      skipped: 'empty_today',
      dateLabel: todayKey,
      noticeCount: 0,
      message: '今天尚無聯絡事項，暫不寄信（19:30／21:10 會再試）',
    };
  }

  var bodies = buildDailyMailBodies_(summary);
  var sent = 0;
  var failed = 0;
  var from = getMailFrom_();
  var errors = [];
  for (var i = 0; i < subscribers.length; i++) {
    try {
      sendSchoolMail_(subscribers[i], bodies, from);
      sent++;
    } catch (err) {
      failed++;
      errors.push(
        subscribers[i] + ': ' + String(err && err.message ? err.message : err),
      );
    }
  }
  if (sent > 0) markMailSentToday_(todayKey);

  return {
    ok: sent > 0,
    sent: sent,
    failed: failed,
    errors: errors,
    dateLabel: summary.dateLabel || '',
    noticeCount: (summary.notices || []).length,
    subjectCount: (summary.subjects || []).length,
    message: sent
      ? '已寄出 ' + sent + ' 封今日聯絡簿'
      : errors[0] || '寄信失敗，請在 Apps Script 授權 Gmail',
    from: from,
  };
}

function getMailFrom_() {
  return normalizeEmail_(getMetaValue_('寄件信箱', MAIL_FROM)) || MAIL_FROM;
}

function sendSchoolMail_(to, bodies, from) {
  var lastErr = null;
  try {
    GmailApp.sendEmail(to, bodies.subject, bodies.text, {
      htmlBody: bodies.html,
      name: '班級家庭聯絡簿',
      from: from,
      replyTo: from,
    });
    return;
  } catch (err) {
    lastErr = err;
  }
  try {
    MailApp.sendEmail({
      to: to,
      subject: bodies.subject,
      body: bodies.text,
      htmlBody: bodies.html,
      name: '班級家庭聯絡簿',
      replyTo: from,
    });
    return;
  } catch (err2) {
    lastErr = err2;
  }
  throw lastErr || new Error('MAIL_SEND_FAILED');
}

function json_(obj, callbackName) {
  var body = JSON.stringify(obj);
  var cb = String(callbackName || '').replace(/[^\w.$]/g, '');
  if (cb) {
    return ContentService.createTextOutput(cb + '(' + body + ');').setMimeType(
      ContentService.MimeType.JAVASCRIPT,
    );
  }
  return ContentService.createTextOutput(body).setMimeType(
    ContentService.MimeType.JSON,
  );
}
