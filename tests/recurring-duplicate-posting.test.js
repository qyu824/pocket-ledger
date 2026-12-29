'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const gasSource = fs.readFileSync(path.join(ROOT, 'google_sheet_後端腳本_gas.js'), 'utf8');

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`missing function ${name}`);
  const braceStart = source.indexOf('{', start);
  let depth = 0;
  for (let i = braceStart; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unclosed function ${name}`);
}

function extractInlineScript(source) {
  const match = source.match(/<script>([\s\S]*?)<\/script>/);
  if (!match) throw new Error('missing inline script in index.html');
  return match[1];
}

class FrozenDate extends Date {
  constructor(...args) {
    if (args.length === 0) super(2026, 11, 29, 12, 0, 0);
    else super(...args);
  }
}

function createClientContext() {
  const script = extractInlineScript(html);
  const names = [
    'getDaysInMonth',
    'normalizeBillingDay',
    'getEffectiveBillingDay',
    'normalizeYearMonth',
    'normalizeRecurringItem',
    'applyAccountDelta',
    'runRecurringEngine'
  ];
  const extracted = names.map(name => extractFunction(script, name)).join('\n');
  const context = {
    Date: FrozenDate,
    state: {
      recurring: [],
      transactions: [],
      accounts: []
    },
    saveCalls: 0,
    toasts: [],
    saveState() { context.saveCalls += 1; },
    showToast(msg) { context.toasts.push(msg); }
  };
  vm.createContext(context);
  vm.runInContext(extracted, context);
  return context;
}

function monthlyItem(overrides = {}) {
  return Object.assign({
    id: 'netflix',
    name: 'Netflix',
    type: 'expense',
    category: '訂閱固定',
    amount: 390,
    accountId: 'acct_cash',
    cycle: 'monthly',
    BillingDay: 1,
    startDate: '2026-01-01',
    active: true,
    lastGeneratedMonth: ''
  }, overrides);
}

function cashAccount(balance = 10000) {
  return { id: 'acct_cash', name: '現金', kind: 'cash', balance };
}

function test(name, fn) {
  try {
    fn();
    console.log(`ok  ${name}`);
  } catch (err) {
    console.error(`not ok  ${name}`);
    throw err;
  }
}

test('normalizeYearMonth maps ISO, slash dates, YYYY-MM, and Date values', () => {
  const ctx = createClientContext();
  assert.strictEqual(ctx.normalizeYearMonth('2026-12'), '2026-12');
  assert.strictEqual(ctx.normalizeYearMonth('2026-12-01T00:00:00.000Z'), '2026-12');
  assert.strictEqual(ctx.normalizeYearMonth('2026-12-01'), '2026-12');
  assert.strictEqual(ctx.normalizeYearMonth('2026/12/01'), '2026-12');
  assert.strictEqual(ctx.normalizeYearMonth(new Date(2026, 11, 1)), '2026-12');
  assert.strictEqual(ctx.normalizeYearMonth("'2026-12"), '2026-12');
  assert.strictEqual(ctx.normalizeYearMonth(''), '');
});

test('ISO lastGeneratedMonth 2026-12-01T00:00:00.000Z matches 2026-12 and does not re-post', () => {
  const ctx = createClientContext();
  ctx.state.accounts = [cashAccount(10000)];
  ctx.state.recurring = [monthlyItem({ lastGeneratedMonth: '2026-12-01T00:00:00.000Z' })];
  ctx.state.transactions = [];

  ctx.runRecurringEngine(false);

  assert.strictEqual(ctx.state.transactions.length, 0);
  assert.strictEqual(ctx.state.accounts[0].balance, 10000);
  assert.strictEqual(ctx.state.recurring[0].lastGeneratedMonth, '2026-12');
});

test('existing rec_tx_<id>_2026-12 prevents duplicate insertion and balance deduction', () => {
  const ctx = createClientContext();
  ctx.state.accounts = [cashAccount(9610)];
  ctx.state.recurring = [monthlyItem({ lastGeneratedMonth: '2026-12-01T00:00:00.000Z' })];
  ctx.state.transactions = [{
    id: 'rec_tx_netflix_2026-12',
    date: '2026-12-01',
    type: 'expense',
    category: '訂閱固定',
    amount: 390,
    accountId: 'acct_cash',
    source: 'recurring'
  }];

  ctx.runRecurringEngine(false);
  ctx.runRecurringEngine(false);

  assert.strictEqual(ctx.state.transactions.length, 1);
  assert.strictEqual(ctx.state.transactions[0].id, 'rec_tx_netflix_2026-12');
  assert.strictEqual(ctx.state.accounts[0].balance, 9610);
  assert.strictEqual(ctx.state.recurring[0].lastGeneratedMonth, '2026-12');
});

test('existing rec_tx still blocks posting when lastGeneratedMonth is empty', () => {
  const ctx = createClientContext();
  ctx.state.accounts = [cashAccount(9610)];
  ctx.state.recurring = [monthlyItem({ lastGeneratedMonth: '' })];
  ctx.state.transactions = [{
    id: 'rec_tx_netflix_2026-12',
    amount: 390,
    accountId: 'acct_cash',
    type: 'expense'
  }];

  ctx.runRecurringEngine(false);

  assert.strictEqual(ctx.state.transactions.length, 1);
  assert.strictEqual(ctx.state.accounts[0].balance, 9610);
  assert.strictEqual(ctx.state.recurring[0].lastGeneratedMonth, '2026-12');
});

test('first due posting still inserts once and deducts the cash balance', () => {
  const ctx = createClientContext();
  ctx.state.accounts = [cashAccount(10000)];
  ctx.state.recurring = [monthlyItem({ lastGeneratedMonth: '' })];
  ctx.state.transactions = [];

  ctx.runRecurringEngine(false);
  ctx.runRecurringEngine(false);

  assert.strictEqual(ctx.state.transactions.length, 1);
  assert.strictEqual(ctx.state.transactions[0].id, 'rec_tx_netflix_2026-12');
  assert.strictEqual(ctx.state.accounts[0].balance, 9610);
  assert.strictEqual(ctx.state.recurring[0].lastGeneratedMonth, '2026-12');
});

test('GAS normalizeYearMonth and recurring sheet read/write keep YYYY-MM text', () => {
  const writes = [];
  const formats = [];
  const sheet = {
    lastRow: 2,
    lastCol: 12,
    cleared: false,
    getLastRow() { return this.lastRow; },
    getLastColumn() { return this.lastCol; },
    getRange(row, col, numRows, numCols) {
      return {
        getValues: () => {
          if (row === 1) {
            return [[
              'id', 'name', 'type', 'category', 'amount', 'accountId', 'cycle',
              'BillingDay', 'startDate', 'active', 'lastGeneratedMonth', 'updatedAt'
            ]];
          }
          return [[
            'netflix', 'Netflix', 'expense', '訂閱固定', 390, 'acct_cash', 'monthly',
            1, new Date(2026, 0, 1), true, new Date(2026, 11, 1), '2026-12-01T00:00:00.000Z'
          ]];
        },
        setNumberFormat(fmt) { formats.push({ row, col, numRows, numCols, fmt }); },
        setValues(values) { writes.push(values); }
      };
    },
    clearContents() { this.cleared = true; }
  };

  const context = {
    Date,
    Utilities: {
      formatDate(date, _tz, pattern) {
        const y = date.getFullYear();
        const m = String(date.getMonth() + 1).padStart(2, '0');
        const d = String(date.getDate()).padStart(2, '0');
        if (pattern === 'yyyy-MM') return `${y}-${m}`;
        if (pattern === 'yyyy-MM-dd') return `${y}-${m}-${d}`;
        throw new Error(`unexpected pattern ${pattern}`);
      }
    },
    Session: { getScriptTimeZone() { return 'Asia/Taipei'; } }
  };
  vm.createContext(context);
  vm.runInContext(
    [
      extractFunction(gasSource, 'normalizeYearMonth'),
      extractFunction(gasSource, 'sheetToObjects'),
      extractFunction(gasSource, 'overwriteSheetWithObjects')
    ].join('\n'),
    context
  );

  assert.strictEqual(context.normalizeYearMonth('2026-12-01T00:00:00.000Z'), '2026-12');
  assert.strictEqual(context.normalizeYearMonth(new Date(2026, 11, 1)), '2026-12');

  const headers = [
    'id', 'name', 'type', 'category', 'amount', 'accountId', 'cycle',
    'BillingDay', 'startDate', 'active', 'lastGeneratedMonth', 'updatedAt'
  ];
  const rows = context.sheetToObjects(sheet, headers);
  assert.strictEqual(rows[0].lastGeneratedMonth, '2026-12');
  assert.strictEqual(rows[0].startDate, '2026-01-01');

  context.overwriteSheetWithObjects(sheet, headers, [{
    id: 'netflix',
    name: 'Netflix',
    type: 'expense',
    category: '訂閱固定',
    amount: 390,
    accountId: 'acct_cash',
    cycle: 'monthly',
    BillingDay: 1,
    startDate: '2026-01-01',
    active: true,
    lastGeneratedMonth: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-29T00:00:00.000Z'
  }]);

  assert.strictEqual(formats.length, 1);
  assert.strictEqual(formats[0].col, 11);
  assert.strictEqual(formats[0].fmt, '@');
  assert.strictEqual(writes.length, 1);
  assert.strictEqual(writes[0][1][10], '2026-12');
});

console.log('ALL_CHECKS_PASS');
