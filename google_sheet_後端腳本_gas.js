/**
 * 精簡記帳 Pocket Ledger v2 — Google Sheets 後端同步腳本 (GAS)
 * 支援：收支流水（含扣款帳戶）、帳戶與信用卡餘額、自訂常用品項、週期訂閱
 *
 * 每次 doGet / doPost 都要帶通行碼。預期值放在指令碼屬性 LEDGER_PASSCODE，
 * 不要把通行碼寫在這份程式裡。
 */

const SHEETS_CONFIG = {
  transactions: {
    name: '收支流水_Transactions',
    headers: ['id', 'date', 'type', 'category', 'amount', 'accountId', 'toAccountId', 'note', 'source', 'updatedAt', 'subcategory']
  },
  accounts: {
    name: '帳戶與信用卡_Accounts',
    headers: ['id', 'name', 'kind', 'balance', 'updatedAt']
  },
  presets: {
    name: '常用品項_Presets',
    headers: ['id', 'name', 'type', 'category', 'amount', 'accountId', 'subcategory']
  },
  recurring: {
    name: '週期訂閱_Recurring',
    headers: ['id', 'name', 'type', 'category', 'amount', 'accountId', 'cycle', 'BillingDay', 'startDate', 'active', 'lastGeneratedMonth', 'updatedAt']
  },
  payables: {
    name: '待付款項_Payables',
    headers: ['id', 'title', 'category', 'amount', 'dueDate', 'note', 'status', 'paidAt', 'paidAccountId', 'updatedAt']
  },
  subcategories: {
    name: '子分類設定_Subcategories',
    headers: ['category', 'items']
  }
};

const SPREADSHEET_ID = '1Gfq3xIJ76_dw0y3kjDRAqt4tLj3fgicvbRNO8QIWSFE';

function ensureSheets() {
  const ss = SPREADSHEET_ID
    ? SpreadsheetApp.openById(SPREADSHEET_ID)
    : SpreadsheetApp.getActiveSpreadsheet();
  const result = {};
  Object.keys(SHEETS_CONFIG).forEach(key => {
    const cfg = SHEETS_CONFIG[key];
    let sheet = ss.getSheetByName(cfg.name);
    if (!sheet) {
      sheet = ss.insertSheet(cfg.name);
      sheet.appendRow(cfg.headers);
      sheet.getRange(1, 1, 1, cfg.headers.length).setFontWeight('bold').setBackground('#f3f4f6');
      sheet.setFrozenRows(1);
    }
    result[key] = sheet;
  });
  return result;
}

function normalizeYearMonth(value) {
  if (value === null || value === undefined || value === '') return '';
  if (Object.prototype.toString.call(value) === '[object Date]' && !isNaN(value.getTime())) {
    return Utilities.formatDate(value, Session.getScriptTimeZone(), 'yyyy-MM');
  }
  let raw = String(value).trim();
  if (!raw) return '';
  if (raw.charAt(0) === "'") raw = raw.substring(1).trim();
  const match = raw.match(/^(\d{4})[-/](\d{1,2})(?:[-/]\d{1,2})?/);
  if (match) {
    const month = Number(match[2]);
    if (month >= 1 && month <= 12) {
      return match[1] + '-' + (month < 10 ? '0' : '') + month;
    }
  }
  return '';
}

function sheetToObjects(sheet, headers) {
  const lastRow = sheet.getLastRow();
  const lastCol = Math.max(sheet.getLastColumn(), headers.length);
  if (lastRow <= 1) return [];
  const rawHeaderRow = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(h => String(h || '').trim());
  const colIndex = {};
  rawHeaderRow.forEach((h, idx) => {
    if (h) colIndex[h] = idx;
  });
  const data = sheet.getRange(2, 1, lastRow - 1, lastCol).getValues();
  return data
    .filter(row => row[0] !== '' && row[0] !== null)
    .map(row => {
      const obj = {};
      headers.forEach((h, fallbackIdx) => {
        const idx = colIndex[h] !== undefined ? colIndex[h] : fallbackIdx;
        let val = idx < row.length ? row[idx] : '';
        if (h === 'lastGeneratedMonth') {
          val = normalizeYearMonth(val);
        } else if (val instanceof Date) {
          val = Utilities.formatDate(val, Session.getScriptTimeZone(), 'yyyy-MM-dd');
        }
        obj[h] = val;
      });
      return obj;
    });
}

function sheetToSubcategoriesMap(sheet) {
  const rows = sheetToObjects(sheet, SHEETS_CONFIG.subcategories.headers);
  const map = {};
  rows.forEach(r => {
    const cat = String(r.category || '').trim();
    if (!cat) return;
    try {
      const parsed = JSON.parse(r.items || '[]');
      if (Array.isArray(parsed)) map[cat] = parsed.map(x => String(x || '').trim()).filter(Boolean);
    } catch (e) {
      map[cat] = String(r.items || '').split(/[、,，]+/).map(x => x.trim()).filter(Boolean);
    }
  });
  return map;
}

function overwriteSubcategoriesMap(sheet, map) {
  const rows = Object.keys(map || {}).map(cat => ({
    category: cat,
    items: JSON.stringify(Array.isArray(map[cat]) ? map[cat] : [])
  }));
  overwriteSheetWithObjects(sheet, SHEETS_CONFIG.subcategories.headers, rows);
}

function overwriteSheetWithObjects(sheet, headers, items) {
  sheet.clearContents();
  const monthCol = headers.indexOf('lastGeneratedMonth');
  const rows = [headers];
  items.forEach(item => {
    rows.push(headers.map(h => {
      if (h === 'lastGeneratedMonth') return normalizeYearMonth(item[h]);
      return (item[h] !== undefined && item[h] !== null) ? item[h] : '';
    }));
  });
  if (monthCol >= 0) {
    sheet.getRange(1, monthCol + 1, Math.max(rows.length, 1), 1).setNumberFormat('@');
  }
  sheet.getRange(1, 1, rows.length, headers.length).setValues(rows);
}

const PASSCODE_PROPERTY_KEY = 'LEDGER_PASSCODE';

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function expectedPasscode() {
  const raw = PropertiesService.getScriptProperties().getProperty(PASSCODE_PROPERTY_KEY);
  return raw == null ? '' : String(raw).trim();
}

function suppliedPasscode(e, body) {
  if (body && body.passcode != null && String(body.passcode).trim() !== '') {
    return String(body.passcode).trim();
  }
  if (e && e.parameter && e.parameter.passcode != null) {
    return String(e.parameter.passcode).trim();
  }
  return '';
}

function passcodesMatch(given, expected) {
  if (!given || !expected || given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < given.length; i++) {
    diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

function authorizationError(given) {
  const expected = expectedPasscode();
  if (!expected) return '尚未設定通行碼';
  if (!passcodesMatch(String(given || ''), expected)) return '通行碼不正確';
  return '';
}

function doGet(e) {
  try {
    const authError = authorizationError(suppliedPasscode(e, null));
    if (authError) return jsonResponse({ ok: false, error: authError });

    const sheets = ensureSheets();
    const payload = {
      ok: true,
      syncedAt: new Date().toISOString(),
      transactions: sheetToObjects(sheets.transactions, SHEETS_CONFIG.transactions.headers),
      accounts: sheetToObjects(sheets.accounts, SHEETS_CONFIG.accounts.headers),
      presets: sheetToObjects(sheets.presets, SHEETS_CONFIG.presets.headers),
      recurring: sheetToObjects(sheets.recurring, SHEETS_CONFIG.recurring.headers),
      payables: sheetToObjects(sheets.payables, SHEETS_CONFIG.payables.headers),
      subcategories: sheetToSubcategoriesMap(sheets.subcategories)
    };
    return jsonResponse(payload);
  } catch (err) {
    return jsonResponse({ ok: false, error: String(err) });
  }
}

function doPost(e) {
  try {
    let body = null;
    try {
      body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    } catch (parseErr) {
      body = null;
    }

    const authError = authorizationError(suppliedPasscode(e, body));
    if (authError) return jsonResponse({ ok: false, error: authError });
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return jsonResponse({ ok: false, error: '資料格式錯誤' });
    }

    const sheets = ensureSheets();

    if (Array.isArray(body.transactions)) {
      overwriteSheetWithObjects(sheets.transactions, SHEETS_CONFIG.transactions.headers, body.transactions);
    }
    if (Array.isArray(body.accounts)) {
      overwriteSheetWithObjects(sheets.accounts, SHEETS_CONFIG.accounts.headers, body.accounts);
    }
    if (Array.isArray(body.presets)) {
      overwriteSheetWithObjects(sheets.presets, SHEETS_CONFIG.presets.headers, body.presets);
    }
    if (Array.isArray(body.recurring)) {
      overwriteSheetWithObjects(sheets.recurring, SHEETS_CONFIG.recurring.headers, body.recurring);
    }
    if (Array.isArray(body.payables)) {
      overwriteSheetWithObjects(sheets.payables, SHEETS_CONFIG.payables.headers, body.payables);
    }
    if (body.subcategories && typeof body.subcategories === 'object' && !Array.isArray(body.subcategories)) {
      overwriteSubcategoriesMap(sheets.subcategories, body.subcategories);
    }

    return jsonResponse({
      ok: true,
      syncedAt: new Date().toISOString()
    });
  } catch (err) {
    return jsonResponse({ ok: false, error: String(err) });
  }
}
