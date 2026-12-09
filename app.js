/**
 * UPS/FedEx Surcharge Effective-Date Checker - Main Application Logic
 * Client-side only, no dependencies, no network calls
 */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SurchargeChecker = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Date parsing helper - handles MM/DD/YYYY, YYYY-MM-DD, DD/MM/YYYY, etc.
  function parseDate(dateStr) {
    if (!dateStr) return null;
    var s = String(dateStr).trim();
    
    // ISO first: YYYY-MM-DD (also YYYY/MM/DD)
    var m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
    if (m) return makeDate(parseInt(m[1]), parseInt(m[2]), parseInt(m[3]));
    
    // US format: M/D/YYYY or M/D/YY (UPS and FedEx US invoices are month-first)
    m = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
    if (m) {
      var year = parseInt(m[3]);
      if (year < 100) year += (year < 50 ? 2000 : 1900);
      var a = makeDate(year, parseInt(m[1]), parseInt(m[2])); // month-first
      if (a) return a;
      return makeDate(year, parseInt(m[2]), parseInt(m[1])); // day-first fallback when month-first is impossible
    }
    
    // Fallback to native Date.parse, local time
    var d = new Date(s);
    return isNaN(d.getTime()) ? null : d;
  }

  // Builds a local-midnight Date and rejects calendar-impossible dates (e.g. 13/40/2026)
  function makeDate(y, mo, d) {
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    var dt = new Date(y, mo - 1, d);
    if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
    return dt;
  }

  function formatDate(date) {
    if (!date || isNaN(date.getTime())) return '';
    var yyyy = date.getFullYear();
    var mm = String(date.getMonth() + 1).padStart(2, '0');
    var dd = String(date.getDate()).padStart(2, '0');
    return yyyy + '-' + mm + '-' + dd;
  }

  // Main checking function
  function checkSurcharges(parsedRows, carrier) {
    var SurchargeData = (typeof window !== 'undefined' && window.SurchargeData) || (typeof module !== 'undefined' ? require('./data.js') : null);
    if (!SurchargeData) {
      return { results: [], summary: { total: 0, flagged: 0, errors: ['SurchargeData not loaded'] } };
    }
    
    var carrierData = SurchargeData.SURCHARGE_SCHEDULES[carrier];
    if (!carrierData) {
      return { results: [], summary: { total: 0, flagged: 0, errors: ['Unknown carrier: ' + carrier] } };
    }
    
    var results = [];
    var flaggedCount = 0;
    
    parsedRows.forEach(function(row) {
      var shipDate = parseDate(row.shipDate);
      var schedule = shipDate ? SurchargeData.getScheduleForDate(carrier, formatDate(shipDate)) : null;
      var scheduleKey = schedule ? (shipDate >= new Date(carrierData.effectiveDate) ? '2027' : '2026') : 'unknown';
      
      var scheduleKeyFound = SurchargeData.findScheduleKey(carrier, row.chargeDescription);
      var expectedAmount = schedule && scheduleKeyFound ? schedule[scheduleKeyFound] : null;
      var actualAmount = row.chargeAmount;
      var variance = expectedAmount !== null ? Math.round((actualAmount - expectedAmount) * 100) / 100 : null;
      var variancePct = expectedAmount && expectedAmount !== 0 ? Math.round((variance / expectedAmount) * 10000) / 100 : null;
      
      // Flag if variance exceeds tolerance (default $0.01 for rounding, or 2% for percentage)
      var isFlagged = false;
      var flagReason = '';
      
      if (expectedAmount !== null) {
        if (Math.abs(variance) > 0.01) {
          isFlagged = true;
          // Name the specific mechanism when the billed amount equals the other year's Daily Rate
          var otherKey = scheduleKey === '2027' ? '2026' : '2027';
          var otherRate = SurchargeData.SURCHARGE_SCHEDULES[carrier].schedules[otherKey][scheduleKeyFound];
          if (otherRate !== undefined && Math.abs(actualAmount - otherRate) <= 0.01) {
            flagReason = 'Billed at ' + otherKey + ' Daily Rate ($' + otherRate.toFixed(2) + ') but shipped on ' + formatDate(shipDate) + ', when the ' + scheduleKey + ' rate ($' + expectedAmount.toFixed(2) + ') applied';
          } else if (actualAmount < 0) {
            flagReason = 'Negative (credit) row - not an overcharge';
            isFlagged = false;
          } else if (!shipDate) {
            flagReason = 'Ship date unparseable - could not check against any schedule';
          } else if (variance > 0) {
            flagReason = 'Billed above ' + scheduleKey + ' Daily Rate';
          } else {
            flagReason = 'Below ' + scheduleKey + ' Daily Rate (negotiated rate? not an overcharge)';
            isFlagged = false;
          }
        }
      } else {
        flagReason = 'No matching surcharge in schedule';
      }
      
      // Check for known schedule limitations
      var limitations = [];
      if (row.chargeDescription && row.chargeDescription.toLowerCase().includes('fuel')) {
        limitations.push('Fuel surcharge is weekly-indexed; not in static schedule');
      }
      if (row.chargeDescription && (row.chargeDescription.toLowerCase().includes('das') || row.chargeDescription.toLowerCase().includes('area surcharge'))) {
        limitations.push('DAS amounts depend on ZIP code; not in static schedule');
      }
      if (row.chargeDescription && row.chargeDescription.toLowerCase().includes('additional handling')) {
        limitations.push('Additional Handling min billable weight changed 40->50 lb effective 2026-12-21; amount may vary by weight');
      }
      
      if (isFlagged) flaggedCount++;
      
      results.push({
        rowNum: row.rowNum,
        trackingNumber: row.trackingNumber,
        shipDate: row.shipDate,
        parsedShipDate: shipDate ? formatDate(shipDate) : 'unparseable',
        service: row.service,
        chargeDescription: row.chargeDescription,
        actualAmount: actualAmount,
        expectedAmount: expectedAmount,
        variance: variance,
        variancePct: variancePct,
        scheduleUsed: scheduleKey,
        matchedScheduleKey: scheduleKeyFound,
        isFlagged: isFlagged,
        flagReason: flagReason,
        limitations: limitations,
        packageCount: row.packageCount,
        zone: row.zone,
        weight: row.weight,
      });
    });
    
    return {
      results: results,
      summary: {
        total: parsedRows.length,
        flagged: flaggedCount,
        clean: parsedRows.length - flaggedCount,
        carrier: carrier,
        unmatched: results.filter(function (r) { return r.expectedAmount === null; }).length,
        scheduleSource: carrierData.source,
        scheduleReadDate: carrierData.readDate,
        scheduleEffectiveDate: carrierData.effectiveDate,
        disclaimer: carrierData.disclaimer,
      }
    };
  }

  // Export flagged rows as CSV
  function exportFlaggedCSV(checkResult) {
    var flagged = checkResult.results.filter(function(r) { return r.isFlagged; });
    if (!flagged.length) return '';
    
    var headers = [
      'Row', 'Tracking Number', 'Ship Date', 'Service', 'Charge Description',
      'Actual Amount', 'Expected Amount', 'Variance', 'Variance %',
      'Schedule Used', 'Matched Schedule Key', 'Flag Reason', 'Limitations',
      'Package Count', 'Zone', 'Weight'
    ];
    
    var rows = flagged.map(function(r) {
      return [
        r.rowNum,
        r.trackingNumber,
        r.shipDate,
        r.service,
        r.chargeDescription,
        r.actualAmount.toFixed(2),
        r.expectedAmount !== null ? r.expectedAmount.toFixed(2) : 'N/A',
        r.variance !== null ? r.variance.toFixed(2) : 'N/A',
        r.variancePct !== null ? r.variancePct.toFixed(2) + '%' : 'N/A',
        r.scheduleUsed,
        r.matchedScheduleKey || 'N/A',
        r.flagReason,
        r.limitations.join('; '),
        r.packageCount,
        r.zone,
        r.weight
      ];
    });
    
    return [headers].concat(rows).map(function(row) {
      return row.map(function(field) {
        var s = String(field ?? '');
        if (s.includes(',') || s.includes('"') || s.includes('\n')) {
          return '"' + s.replace(/"/g, '""') + '"';
        }
        return s;
      }).join(',');
    }).join('\n');
  }

  // Export all rows as CSV
  function exportAllCSV(checkResult) {
    var headers = [
      'Row', 'Tracking Number', 'Ship Date', 'Service', 'Charge Description',
      'Actual Amount', 'Expected Amount', 'Variance', 'Variance %',
      'Schedule Used', 'Matched Schedule Key', 'Flagged', 'Flag Reason', 'Limitations',
      'Package Count', 'Zone', 'Weight'
    ];
    
    var rows = checkResult.results.map(function(r) {
      return [
        r.rowNum,
        r.trackingNumber,
        r.shipDate,
        r.service,
        r.chargeDescription,
        r.actualAmount.toFixed(2),
        r.expectedAmount !== null ? r.expectedAmount.toFixed(2) : 'N/A',
        r.variance !== null ? r.variance.toFixed(2) : 'N/A',
        r.variancePct !== null ? r.variancePct.toFixed(2) + '%' : 'N/A',
        r.scheduleUsed,
        r.matchedScheduleKey || 'N/A',
        r.isFlagged ? 'YES' : 'NO',
        r.flagReason,
        r.limitations.join('; '),
        r.packageCount,
        r.zone,
        r.weight
      ];
    });
    
    return [headers].concat(rows).map(function(row) {
      return row.map(function(field) {
        var s = String(field ?? '');
        if (s.includes(',') || s.includes('"') || s.includes('\n')) {
          return '"' + s.replace(/"/g, '""') + '"';
        }
        return s;
      }).join(',');
    }).join('\n');
  }

  // Generate summary report text
  function generateSummaryText(checkResult) {
    var s = checkResult.summary;
    var lines = [];
    lines.push('SURCHARGE EFFECTIVE-DATE CHECK SUMMARY');
    lines.push('=====================================');
    lines.push('');
    lines.push('Carrier: ' + s.carrier.toUpperCase());
    lines.push('Schedule Source: ' + s.scheduleSource);
    lines.push('Schedule Read Date: ' + s.scheduleReadDate);
    lines.push('Schedule Effective Date: ' + s.scheduleEffectiveDate);
    lines.push('');
    lines.push('Total Rows Checked: ' + s.total);
    lines.push('Flagged (Possible Overcharge): ' + s.flagged);
    lines.push('Clean (Matches Schedule): ' + s.clean);
    lines.push('');
    lines.push('LIMITATIONS & DISCLAIMERS:');
    lines.push(s.disclaimer);
    lines.push('');
    lines.push('NOT AFFILIATED WITH UPS OR FEDEX. INFORMATIONAL ONLY.');
    lines.push('Schedule sources: UPS = third-party (D\'Arrigo Consulting, ShipScience, Logistics Management, eComparcel Partners; read 2026-12-09; not yet checked against UPS\'s own 2027 guide, due 2026-12-21). FedEx = FedEx\'s own "2027 changes to FedEx surcharges & fees" document (read 2026-12-09).');
    lines.push('Negotiated rates may lawfully differ. Always verify with carrier.');
    lines.push('');
    lines.push('Generated: ' + new Date().toISOString().split('T')[0]);
    
    return lines.join('\n');
  }

  // High-level API: parse CSV text and check surcharges
  function checkCSV(csvText, carrier) {
    var CSVParser = (typeof window !== 'undefined' && window.CSVParser) || (typeof module !== 'undefined' ? require('./engine.js') : null);
    if (!CSVParser) {
      return { results: [], summary: { total: 0, flagged: 0, errors: ['CSVParser not loaded'] } };
    }
    
    var parsed = CSVParser.parseInvoiceCSV(csvText);
    if (parsed.errors && parsed.errors.length) {
      console.warn('Parse warnings:', parsed.errors);
    }
    
    return checkSurcharges(parsed.rows, carrier);
  }

  return {
    parseDate: parseDate,
    formatDate: formatDate,
    checkSurcharges: checkSurcharges,
    checkCSV: checkCSV,
    exportFlaggedCSV: exportFlaggedCSV,
    exportAllCSV: exportAllCSV,
    generateSummaryText: generateSummaryText,
  };
});