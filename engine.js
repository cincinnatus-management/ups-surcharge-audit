/**
 * UPS/FedEx Surcharge Effective-Date Checker - CSV Parsing Engine
 * Adapted from trade-bom-normalizer engine.js (client-side, no dependencies)
 * Works in browser (window.CSVParser) or Node (module.exports)
 */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CSVParser = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function stripBom(text) {
    var s = String(text || '');
    return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
  }

  function countUnquoted(line, ch) {
    var q = false, n = 0;
    for (var i = 0; i < line.length; i++) {
      var c = line[i];
      if (c === '"') q = !q;
      else if (!q && c === ch) n++;
    }
    return n;
  }

  function detectDelimiter(text) {
    var lines = stripBom(text).split(/\r?\n/);
    var first = '';
    for (var i = 0; i < lines.length; i++) {
      if (lines[i].trim()) { first = lines[i]; break; }
    }
    var candidates = ['\t', ',', ';', '|'];
    var best = ',', bestCount = countUnquoted(first, ',');
    for (var j = 0; j < candidates.length; j++) {
      var cnt = countUnquoted(first, candidates[j]);
      if (cnt > bestCount) { best = candidates[j]; bestCount = cnt; }
    }
    return best;
  }

  function parseDelimited(text, delimiter) {
    var src = stripBom(text);
    var d = delimiter || detectDelimiter(src);
    var rows = [], row = [], field = '', q = false;
    for (var i = 0; i < src.length; i++) {
      var c = src[i];
      if (q) {
        if (c === '"') { if (src[i + 1] === '"') { field += '"'; i++; } else q = false; }
        else field += c;
      } else if (c === '"' && field === '') q = true;
      else if (c === d) { row.push(field); field = ''; }
      else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
      else if (c !== '\r') field += c;
    }
    if (field !== '' || row.length) { row.push(field); rows.push(row); }
    return rows.filter(function (r) { return r.some(function (f) { return String(f).trim() !== ''; }); });
  }

  function toCSV(rows) {
    return rows.map(function (row) {
      return row.map(function (field) {
        var s = String(field ?? '');
        if (s.includes(',') || s.includes('"') || s.includes('\n') || s.includes('\r')) {
          return '"' + s.replace(/"/g, '""') + '"';
        }
        return s;
      }).join(',');
    }).join('\n');
  }

  function csvEscape(s) {
    var str = String(s ?? '');
    if (str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
      return '"' + str.replace(/"/g, '""') + '"';
    }
    return str;
  }

  // UPS Billing Center CSV column detection
  var UPS_BILLING_HEADERS = {
    trackingNumber: ['tracking number', 'tracking no', 'tracking #', '1z', 'tracking'],
    shipDate: ['ship date', 'pickup date', 'shipment date', 'date shipped', 'pickup'],
    service: ['service', 'service level', 'service type', 'level'],
    zone: ['zone', 'dest zone', 'destination zone'],
    weight: ['weight', 'billed weight', 'billable weight'],
    chargeDescription: ['charge description', 'charge desc', 'surcharge description', 'surcharge', 'description', 'charge type', 'fee description', 'charge name', 'optional service'],
    chargeAmount: ['billed amount', 'net amount', 'net charge', 'charge amount', 'billed charge', 'net charge amount', 'amount', 'charge', 'fee amount', 'cost', 'usd amount', 'extended price'],
    packageCount: ['package count', 'packages', 'pkg count', 'number of packages'],
  };

  function normalizeHeader(h) {
    return String(h || '').toLowerCase().replace(/[._\-#*/]+/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function mapHeaders(headerRow, headerMap) {
    var used = {}, map = {};
    var normalized = headerRow.map(normalizeHeader);
    // Pass 1: exact match (highest confidence)
    Object.keys(headerMap).forEach(function (role) {
      var aliases = headerMap[role];
      for (var a = 0; a < aliases.length; a++) {
        var found = false;
        for (var i = 0; i < normalized.length; i++) {
          if (used[i]) continue;
          if (normalized[i] === aliases[a]) {
            map[role] = i;
            used[i] = true;
            found = true;
            break;
          }
        }
        if (found) break;
      }
    });
    // Pass 2: substring match for the roles still unmapped (e.g. "Billed Amount", "Net Charge", "Surcharge Description").
    // Longer aliases are tried first so "charge amount" wins over the generic "charge"/"amount".
    Object.keys(headerMap).forEach(function (role) {
      if (map[role] !== undefined) return;
      var aliases = headerMap[role].slice().sort(function (x, y) { return y.length - x.length; });
      for (var a = 0; a < aliases.length; a++) {
        var hit = -1;
        for (var i = 0; i < normalized.length; i++) {
          if (used[i]) continue;
          var h = normalized[i];
          if (h.indexOf(aliases[a]) !== -1 || aliases[a].indexOf(h) !== -1) {
            hit = i;
            break;
          }
        }
        if (hit !== -1) { map[role] = hit; used[hit] = true; break; }
      }
    });
    return map;
  }

  // Parse a money string. Returns null when the cell is blank or not a number; keeps negative (credit) values.
  function parseMoney(raw) {
    var s = String(raw === undefined || raw === null ? '' : raw).trim();
    if (!s) return null;
    var neg = false;
    if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
    s = s.replace(/[$,\s]/g, '');
    if (s.charAt(0) === '-') { neg = true; s = s.slice(1); }
    if (s === '') return null;
    var n = parseFloat(s);
    if (!isFinite(n)) return null;
    return Math.round((neg ? -n : n) * 100) / 100;
  }

  // Detect if CSV is UPS Billing Center format
  function detectUPSBillingFormat(rows) {
    if (!rows.length) return false;
    var headerRow = rows[0].map(normalizeHeader);
    var score = 0;
    var requiredFields = ['tracking number', 'ship date', 'charge description', 'charge amount'];
    requiredFields.forEach(function(field) {
      if (headerRow.some(function(h) { return h === field || h.includes(field); })) score++;
    });
    return score >= 3; // At least 3 of 4 key fields
  }

  // Detect if CSV is FedEx format
  function detectFedExFormat(rows) {
    if (!rows.length) return false;
    var headerRow = rows[0].map(normalizeHeader);
    var score = 0;
    var fedexFields = ['tracking number', 'ship date', 'charge description', 'amount', 'service'];
    fedexFields.forEach(function(field) {
      if (headerRow.some(function(h) { return h === field || h.includes(field); })) score++;
    });
    return score >= 3;
  }

  // Parse UPS Billing Center CSV into standardized rows
  function parseUPSBillingCSV(text) {
    var rows = parseDelimited(text);
    if (rows.length < 2) return { rows: [], headers: [], errors: ['CSV appears empty or has no data rows'] };
    
    var headerMap = mapHeaders(rows[0], UPS_BILLING_HEADERS);
    var dataRows = rows.slice(1);
    var parsed = [];
    var errors = [];
    
    dataRows.forEach(function(row, idx) {
      var get = function(role) { 
        var col = headerMap[role]; 
        return col !== undefined ? (row[col] || '').trim() : ''; 
      };
      
      var tracking = get('trackingNumber');
      var shipDate = get('shipDate');
      var service = get('service');
      var chargeDesc = get('chargeDescription');
      var chargeAmt = parseMoney(get('chargeAmount'));
      if (chargeAmt === null) return; // No usable amount on this row
      var zone = get('zone');
      var weight = get('weight');
      var pkgCount = parseInt(get('packageCount')) || 1;
      
      if (!tracking && !chargeDesc) return; // Skip empty rows
      
      parsed.push({
        rowNum: idx + 2, // 1-indexed + header
        trackingNumber: tracking,
        shipDate: shipDate,
        service: service,
        zone: zone,
        weight: weight,
        chargeDescription: chargeDesc,
        chargeAmount: chargeAmt,
        packageCount: pkgCount,
        _raw: row
      });
    });
    
    return { rows: parsed, headers: rows[0], errors: errors };
  }

  // Parse FedEx CSV into standardized rows
  function parseFedExCSV(text) {
    var rows = parseDelimited(text);
    if (rows.length < 2) return { rows: [], headers: [], errors: ['CSV appears empty or has no data rows'] };
    
    // FedEx headers are similar but may have different names
    var fedexHeaders = {
      trackingNumber: ['tracking number', 'tracking no', 'tracking #'],
      shipDate: ['ship date', 'pickup date', 'invoice date'],
      service: ['service', 'service type', 'service level'],
      chargeDescription: ['charge description', 'description', 'charge type'],
      chargeAmount: ['amount', 'charge amount', 'net charge', 'charge'],
      zone: ['zone', 'dest zone'],
      weight: ['weight', 'billed weight'],
    };
    
    var headerMap = mapHeaders(rows[0], fedexHeaders);
    var dataRows = rows.slice(1);
    var parsed = [];
    var errors = [];
    
    dataRows.forEach(function(row, idx) {
      var get = function(role) { 
        var col = headerMap[role]; 
        return col !== undefined ? (row[col] || '').trim() : ''; 
      };
      
      var tracking = get('trackingNumber');
      var shipDate = get('shipDate');
      var service = get('service');
      var chargeDesc = get('chargeDescription');
      var chargeAmt = parseMoney(get('chargeAmount'));
      if (chargeAmt === null) return; // No usable amount on this row
      var zone = get('zone');
      var weight = get('weight');
      
      if (!tracking && !chargeDesc) return;
      
      parsed.push({
        rowNum: idx + 2,
        trackingNumber: tracking,
        shipDate: shipDate,
        service: service,
        zone: zone,
        weight: weight,
        chargeDescription: chargeDesc,
        chargeAmount: chargeAmt,
        packageCount: 1,
        _raw: row
      });
    });
    
    return { rows: parsed, headers: rows[0], errors: errors };
  }

  // Auto-detect carrier and parse
  function parseInvoiceCSV(text) {
    var rows = parseDelimited(text);
    if (detectUPSBillingFormat(rows)) {
      return parseUPSBillingCSV(text);
    } else if (detectFedExFormat(rows)) {
      return parseFedExCSV(text);
    } else {
      // Generic fallback
      var headerMap = mapHeaders(rows[0], {
        trackingNumber: ['tracking number', 'tracking'],
        shipDate: ['ship date', 'date', 'pickup date'],
        chargeDescription: ['charge description', 'description', 'charge'],
        chargeAmount: ['billed amount', 'net charge', 'net amount', 'charge amount', 'amount', 'charge', 'cost'],
      });
      var dataRows = rows.slice(1);
      var parsed = [];
      dataRows.forEach(function(row, idx) {
        var get = function(role) { 
          var col = headerMap[role];
          return col !== undefined ? (row[col] || '').trim() : '';
        };
        var amt = parseMoney(get('chargeAmount'));
        if (amt === null) return;
        parsed.push({
          rowNum: idx + 2,
          trackingNumber: get('trackingNumber'),
          shipDate: get('shipDate'),
          chargeDescription: get('chargeDescription'),
          chargeAmount: amt,
          packageCount: 1,
          _raw: row
        });
      });
      return { rows: parsed, headers: rows[0], errors: ['Format not recognized as UPS or FedEx; used generic parser'] };
    }
  }

  // Export
  return {
    stripBom: stripBom,
    detectDelimiter: detectDelimiter,
    parseDelimited: parseDelimited,
    toCSV: toCSV,
    csvEscape: csvEscape,
    normalizeHeader: normalizeHeader,
    mapHeaders: mapHeaders,
    parseMoney: parseMoney,
    detectUPSBillingFormat: detectUPSBillingFormat,
    detectFedExFormat: detectFedExFormat,
    parseUPSBillingCSV: parseUPSBillingCSV,
    parseFedExCSV: parseFedExCSV,
    parseInvoiceCSV: parseInvoiceCSV,
  };
});