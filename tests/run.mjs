import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
global.window = {}; // app.js prefers window.* globals when running in a browser

const engine = require(path.join(here, '../engine.js'));
const data = require(path.join(here, '../data.js'));
const app = require(path.join(here, '../app.js'));

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log('PASS:', name);
}

// UPS Billing Center style export: date is month-first, amount column is "Billed Amount"
const UPS_CSV = [
  'Invoice Number,Invoice Date,Pickup Date,Tracking Number,Service,Charge Description,Billed Amount',
  'INV1,12/31/2026,12/18/2026,1ZA1,UPS Ground,Residential Surcharge,7.10',   // early 2027 rate
  'INV1,12/31/2026,12/18/2026,1ZA2,UPS Ground,Residential Surcharge,$6.50',   // correct 2026
  'INV1,12/31/2026,12/19/2026,1ZA3,UPS Ground,Address Correction,27.50',      // early 2027 rate
  'INV1,12/31/2026,12/21/2026,1ZA4,UPS Ground,Residential Surcharge,7.10',    // correct 2027
  'INV1,12/31/2026,12/21/2026,1ZA5,UPS Ground,Residential Surcharge,6.50',    // stale 2026 rate
  'INV1,12/31/2026,12/21/2026,1ZA6,UPS Ground,Fuel Surcharge,5.00',           // out of schedule
  'INV1,12/31/2026,12/22/2026,1ZA7,UPS Ground,Residential Surcharge,4.50',    // negotiated (below)
  'INV1,12/31/2026,12/22/2026,1ZA8,UPS Ground,Residential Surcharge,-6.50',   // credit line
  'INV1,12/31/2026,12/22/2026,1ZA9,UPS Ground,Residential Surcharge,',        // blank amount -> skipped
  'INV1,12/31/2026,13/40/2026,1ZB0,UPS Ground,Residential Surcharge,7.10',    // impossible date
].join('\n');

test('UPS: maps "Billed Amount" and "Pickup Date", month-first dates, and classifies each row honestly', () => {
  const res = app.checkCSV(UPS_CSV, 'ups');
  const rows = res.results;
  assert.equal(res.summary.total, 9, 'blank-amount row is dropped');
  const byTracking = Object.fromEntries(rows.map(r => [r.trackingNumber, r]));

  assert.equal(byTracking['1ZA1'].actualAmount, 7.10);
  assert.equal(byTracking['1ZA1'].parsedShipDate, '2026-12-18');
  assert.equal(byTracking['1ZA1'].isFlagged, true);
  assert.match(byTracking['1ZA1'].flagReason, /Billed at 2027 Daily Rate \(\$7\.10\)/);

  assert.equal(byTracking['1ZA2'].actualAmount, 6.50);
  assert.equal(byTracking['1ZA2'].isFlagged, false);

  assert.equal(byTracking['1ZA3'].actualAmount, 27.50);
  assert.equal(byTracking['1ZA3'].isFlagged, true);
  assert.match(byTracking['1ZA3'].flagReason, /2027 Daily Rate \(\$27\.50\)/);

  assert.equal(byTracking['1ZA4'].parsedShipDate, '2026-12-21');
  assert.equal(byTracking['1ZA4'].scheduleUsed, '2027');
  assert.equal(byTracking['1ZA4'].isFlagged, false);

  assert.equal(byTracking['1ZA5'].isFlagged, true);
  assert.match(byTracking['1ZA5'].flagReason, /Billed at 2026 Daily Rate \(\$6\.50\) but shipped on 2026-12-21/);

  assert.equal(byTracking['1ZA6'].expectedAmount, null);
  assert.equal(byTracking['1ZA6'].isFlagged, false);
  assert.equal(res.summary.unmatched, 2, 'fuel row + unparseable-date row have no expected amount');

  assert.equal(byTracking['1ZA7'].isFlagged, false, 'below-schedule (negotiated) is not an overcharge');
  assert.match(byTracking['1ZA7'].flagReason, /Below 2027 Daily Rate/);

  assert.equal(byTracking['1ZA8'].actualAmount, -6.50);
  assert.equal(byTracking['1ZA8'].isFlagged, false, 'credit row is not an overcharge');

  assert.equal(byTracking['1ZB0'].parsedShipDate, 'unparseable');
  assert.equal(byTracking['1ZB0'].scheduleUsed, 'unknown');
  assert.equal(byTracking['1ZB0'].isFlagged, false, 'unparseable date is reported as unchecked, not as an overcharge');
  assert.equal(byTracking['1ZB0'].flagReason, 'No matching surcharge in schedule');

  assert.equal(res.summary.flagged, 3);
  assert.equal(res.summary.clean, 6);
  assert.equal(res.summary.unmatched, 2, 'fuel row + unparseable-date row have no expected amount');
});

test('UPS: day-first export still resolves when month-first is impossible (21/12/2026)', () => {
  const csv = 'Tracking Number,Ship Date,Charge Description,Charge Amount\n1ZC1,21/12/2026,Residential Surcharge,7.10\n';
  const res = app.checkCSV(csv, 'ups');
  assert.equal(res.results[0].parsedShipDate, '2026-12-21');
  assert.equal(res.results[0].isFlagged, false);
});

test('Header mapping prefers the specific amount column over a generic "Amount"', () => {
  const map = engine.mapHeaders(
    ['Tracking Number', 'Pickup Date', 'Charge Description', 'Amount', 'Billed Amount'],
    {
      chargeAmount: ['billed amount', 'net charge', 'charge amount', 'amount', 'charge', 'cost'],
    }
  );
  assert.equal(map.chargeAmount, 4);
});

test('parseMoney handles $, commas, parentheses, and rejects junk', () => {
  assert.equal(engine.parseMoney('$1,234.50'), 1234.5);
  assert.equal(engine.parseMoney('(25.25)'), -25.25);
  assert.equal(engine.parseMoney(' -7.1 '), -7.1);
  assert.equal(engine.parseMoney(''), null);
  assert.equal(engine.parseMoney('N/A'), null);
});

test('FedEx: "Net Charge" column, 2027-01-04 effective date, primary-source amounts', () => {
  // Amounts below are the ones printed in FedEx's "2027 changes to FedEx surcharges & fees" PDF
  const csv = [
    'Tracking Number,Ship Date,Service,Charge Description,Net Charge',
    '7712,12/30/2026,FedEx Ground,Residential Surcharge,7.35',   // early 2027
    '7713,01/04/2027,FedEx Ground,Residential Surcharge,7.35',   // correct 2027
    '7714,01/04/2027,FedEx Ground,Residential Surcharge,6.95',   // stale 2026
    '7715,01/05/2027,FedEx Ground,Address Correction,27.00',     // correct 2027
    '7716,01/05/2027,FedEx Ground,Address Correction,29.00',     // above schedule
    '7717,01/05/2027,FedEx Ground,Fuel Surcharge,4.10',          // out of schedule
  ].join('\n');
  const res = app.checkCSV(csv, 'fedex');
  const r = res.results;
  assert.equal(res.summary.scheduleEffectiveDate, '2027-01-04');
  assert.equal(r[0].actualAmount, 7.35);
  assert.equal(r[0].isFlagged, true);
  assert.match(r[0].flagReason, /Billed at 2027 Daily Rate \(\$7\.35\)/);
  assert.equal(r[1].isFlagged, false);
  assert.equal(r[2].isFlagged, true);
  assert.match(r[2].flagReason, /Billed at 2026 Daily Rate \(\$6\.95\)/);
  assert.equal(r[3].isFlagged, false);
  assert.equal(r[4].isFlagged, true);
  assert.match(r[4].flagReason, /Billed above 2027 Daily Rate/);
  assert.equal(r[5].expectedAmount, null);
  assert.equal(r[5].isFlagged, false);
  assert.equal(res.summary.flagged, 3);
  assert.equal(res.summary.unmatched, 1);
  // Signature options: Direct rises 7.60 -> 8.15, Indirect is unchanged at 8.05
  const sig = app.checkCSV('Tracking Number,Ship Date,Charge Description,Net Charge\n7801,12/30/2026,Direct Signature Required,8.15\n7802,12/30/2026,Indirect Signature Required,8.05\n7803,12/30/2026,Indirect Signature Required,6.75\n', 'fedex');
  assert.equal(sig.results[0].isFlagged, true, '2027 Direct rate billed before the effective date');
  assert.equal(sig.results[1].isFlagged, false, 'Indirect is unchanged year over year');
  assert.equal(sig.results[2].isFlagged, false, 'below the 2026 rate is not an overcharge');
  assert.match(sig.results[2].flagReason, /Below 2026 Daily Rate/);
});

test('Summary text and CSV exports do not throw on unmatched rows', () => {
  const res = app.checkCSV(UPS_CSV, 'ups');
  const txt = app.generateSummaryText(res);
  assert.match(txt, /NOT AFFILIATED WITH UPS OR FEDEX/);
  assert.match(txt, /Schedule sources: UPS = third-party/);
  const all = app.exportAllCSV(res);
  assert.equal(all.split('\n').length, 10);
  const flagged = app.exportFlaggedCSV(res);
  assert.equal(flagged.split('\n').length, 4);
  // Negative variance keeps its sign in the export
  const stale = res.results.find(r => r.trackingNumber === '1ZA5');
  assert.equal(stale.variance, -0.6);
  const line = flagged.split('\n').find(l => l.includes('1ZA5'));
  assert.match(line, /-0\.6/);
});

test('Schedule data sanity: every nameMap key resolves in both year schedules', () => {
  for (const carrier of Object.keys(data.SURCHARGE_SCHEDULES)) {
    const c = data.SURCHARGE_SCHEDULES[carrier];
    for (const target of Object.values(c.nameMap)) {
      for (const year of ['2026', '2027']) {
        assert.ok(c.schedules[year][target] !== undefined, `${carrier} ${year} missing "${target}"`);
      }
    }
  }
});

console.log(`ALL ${passed} TESTS PASSED`);
