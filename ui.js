/**
 * UPS/FedEx Surcharge Effective-Date Checker - UI Logic
 * Client-side only, no dependencies
 */

(function () {
  'use strict';

  // DOM Elements
  var carrierRadios = document.querySelectorAll('input[name="carrier"]');
  var csvFileInput = document.getElementById('csvFile');
  var chooseFileBtn = document.getElementById('chooseFileBtn');
  var fileNameEl = document.getElementById('fileName');
  var csvPaste = document.getElementById('csvPaste');
  var processBtn = document.getElementById('processBtn');
  var processHelp = document.getElementById('processHelp');
  var carrierInfo = document.getElementById('carrierInfo');
  var resultsSection = document.getElementById('resultsSection');
  var summaryGrid = document.getElementById('summaryGrid');
  var limitationsEl = document.getElementById('limitations');
  var flaggedSection = document.getElementById('flaggedSection');
  var flaggedBody = document.getElementById('flaggedBody');
  var noFlagged = document.getElementById('noFlagged');
  var allSection = document.getElementById('allSection');
  var allBody = document.getElementById('allBody');
  var allTableWrapper = document.getElementById('allTableWrapper');
  var toggleAllBtn = document.getElementById('toggleAllBtn');
  var exportFlaggedBtn = document.getElementById('exportFlaggedBtn');
  var exportAllBtn = document.getElementById('exportAllBtn');
  var exportSummaryBtn = document.getElementById('exportSummaryBtn');
  var yearEl = document.getElementById('year');

  var currentCheckResult = null;
  var currentCarrier = 'ups';

  // Initialize
  yearEl.textContent = new Date().getFullYear();
  updateCarrierInfo();

  // Event Listeners
  carrierRadios.forEach(function(radio) {
    radio.addEventListener('change', function() {
      currentCarrier = this.value;
      updateCarrierInfo();
      resetResults();
    });
  });

  chooseFileBtn.addEventListener('click', function() {
    csvFileInput.click();
  });

  csvFileInput.addEventListener('change', function() {
    if (this.files.length) {
      fileNameEl.textContent = this.files[0].name;
      csvPaste.value = '';
      updateProcessButton();
    }
  });

  csvPaste.addEventListener('input', function() {
    if (this.value.trim()) {
      csvFileInput.value = '';
      fileNameEl.textContent = 'Pasted CSV text';
      updateProcessButton();
    } else if (!csvFileInput.files.length) {
      fileNameEl.textContent = 'No file selected';
      updateProcessButton();
    }
  });

  processBtn.addEventListener('click', processCSV);

  exportFlaggedBtn.addEventListener('click', function() {
    exportCSV(currentCheckResult, 'flagged');
  });

  exportAllBtn.addEventListener('click', function() {
    exportCSV(currentCheckResult, 'all');
  });

  exportSummaryBtn.addEventListener('click', function() {
    exportSummary(currentCheckResult);
  });

  toggleAllBtn.addEventListener('click', function() {
    var isHidden = allTableWrapper.classList.contains('hidden');
    allTableWrapper.classList.toggle('hidden');
    this.textContent = isHidden ? 'Hide' : 'Show';
  });

  function updateCarrierInfo() {
    var carrierData = window.SurchargeData.SURCHARGE_SCHEDULES[currentCarrier];
    if (!carrierInfo) return;
    
    carrierInfo.innerHTML = 
      '<strong>Schedule Source:</strong> ' + carrierData.source + '<br>' +
      '<strong>Read Date:</strong> ' + carrierData.readDate + '<br>' +
      '<strong>Effective Date:</strong> ' + carrierData.effectiveDate + '<br>' +
      '<strong>Disclaimer:</strong> ' + carrierData.disclaimer;
  }

  function updateProcessButton() {
    var hasFile = csvFileInput.files.length > 0 || csvPaste.value.trim().length > 0;
    processBtn.disabled = !hasFile;
    processHelp.textContent = hasFile ? 'Click to check surcharges against effective-date schedules.' : 'Select a carrier and upload a CSV file to enable.';
  }

  function resetResults() {
    resultsSection.classList.add('hidden');
    flaggedSection.classList.add('hidden');
    allSection.classList.add('hidden');
    currentCheckResult = null;
  }

  function processCSV() {
    var csvText = '';
    
    if (csvFileInput.files.length) {
      var file = csvFileInput.files[0];
      if (file.size > 5 * 1024 * 1024) { // 5MB limit
        alert('File too large. Maximum 5MB. Please use a smaller CSV or paste text.');
        return;
      }
      var reader = new FileReader();
      reader.onload = function(e) {
        csvText = e.target.result;
        runCheck(csvText);
      };
      reader.onerror = function() {
        alert('Error reading file.');
      };
      reader.readAsText(file);
    } else if (csvPaste.value.trim()) {
      csvText = csvPaste.value.trim();
      runCheck(csvText);
    }
  }

  function runCheck(csvText) {
    setLoading(true);
    
    // Use setTimeout to allow UI to update
    setTimeout(function() {
      try {
        var checkResult = window.SurchargeChecker.checkCSV(csvText, currentCarrier);
        currentCheckResult = checkResult;
        displayResults(checkResult);
      } catch (err) {
        console.error(err);
        alert('Error processing CSV: ' + err.message);
      } finally {
        setLoading(false);
      }
    }, 50);
  }

  function setLoading(loading) {
    var btnText = processBtn.querySelector('.btn-text');
    var btnLoading = processBtn.querySelector('.btn-loading');
    
    if (loading) {
      processBtn.disabled = true;
      btnText.classList.add('hidden');
      btnLoading.classList.remove('hidden');
    } else {
      processBtn.disabled = false;
      btnText.classList.remove('hidden');
      btnLoading.classList.add('hidden');
      updateProcessButton();
    }
  }

  function displayResults(checkResult) {
    var s = checkResult.summary;
    
    // Summary Grid
    summaryGrid.innerHTML = 
      '<div class="summary-item"><span class="summary-label">Total Rows</span><span class="summary-value">' + s.total + '</span></div>' +
      '<div class="summary-item"><span class="summary-label">Flagged</span><span class="summary-value flagged">' + s.flagged + '</span></div>' +
      '<div class="summary-item"><span class="summary-label">Clean</span><span class="summary-value clean">' + s.clean + '</span></div>' +
      '<div class="summary-item"><span class="summary-label">Carrier</span><span class="summary-value">' + s.carrier.toUpperCase() + '</span></div>' +
      '<div class="summary-item"><span class="summary-label">Schedule</span><span class="summary-value">' + s.scheduleSource + '</span></div>' +
      '<div class="summary-item"><span class="summary-label">Read Date</span><span class="summary-value">' + s.scheduleReadDate + '</span></div>';
    
    // Limitations
    limitationsEl.innerHTML = 
      '<strong>Limitations:</strong> ' + s.disclaimer +
      (s.unmatched > 0 ? ' <strong>' + s.unmatched + ' row(s) had no matching surcharge in the schedule and were not checked.</strong>' : '');
    
    // Flagged Table
    var flaggedRows = checkResult.results.filter(function(r) { return r.isFlagged; });
    flaggedBody.innerHTML = '';
    
    if (flaggedRows.length === 0) {
      noFlagged.classList.remove('hidden');
    } else {
      noFlagged.classList.add('hidden');
      flaggedRows.forEach(function(r) {
        var tr = document.createElement('tr');
        tr.className = 'flagged-row';
        tr.innerHTML = 
          '<td>' + r.rowNum + '</td>' +
          '<td>' + escapeHtml(r.trackingNumber) + '</td>' +
          '<td>' + escapeHtml(r.shipDate) + '</td>' +
          '<td>' + escapeHtml(r.service) + '</td>' +
          '<td>' + escapeHtml(r.chargeDescription) + '</td>' +
          '<td class="currency">$' + r.actualAmount.toFixed(2) + '</td>' +
          '<td class="currency">' + (r.expectedAmount !== null ? '$' + r.expectedAmount.toFixed(2) : 'N/A') + '</td>' +
          '<td class="currency">' + (r.variance !== null ? (r.variance > 0 ? '+' : '-') + '$' + Math.abs(r.variance).toFixed(2) : 'N/A') + '</td>' +
          '<td class="variance">' + (r.variancePct !== null ? (r.variancePct > 0 ? '+' : '') + r.variancePct.toFixed(2) + '%' : 'N/A') + '</td>' +
          '<td>' + escapeHtml(r.scheduleUsed) + '</td>' +
          '<td>' + escapeHtml(r.flagReason) + (r.limitations.length ? ' — ' + r.limitations.join('; ') : '') + '</td>';
        flaggedBody.appendChild(tr);
      });
    }
    
    // All Rows Table
    allBody.innerHTML = '';
    checkResult.results.forEach(function(r) {
      var tr = document.createElement('tr');
      if (r.isFlagged) tr.className = 'flagged-row';
      tr.innerHTML = 
        '<td>' + r.rowNum + '</td>' +
        '<td>' + escapeHtml(r.trackingNumber) + '</td>' +
        '<td>' + escapeHtml(r.shipDate) + '</td>' +
        '<td>' + escapeHtml(r.service) + '</td>' +
        '<td>' + escapeHtml(r.chargeDescription) + '</td>' +
        '<td class="currency">$' + r.actualAmount.toFixed(2) + '</td>' +
        '<td class="currency">' + (r.expectedAmount !== null ? '$' + r.expectedAmount.toFixed(2) : 'N/A') + '</td>' +
        '<td class="currency">' + (r.variance !== null ? (r.variance > 0 ? '+' : '-') + '$' + Math.abs(r.variance).toFixed(2) : 'N/A') + '</td>' +
        '<td class="variance">' + (r.variancePct !== null ? (r.variancePct > 0 ? '+' : '') + r.variancePct.toFixed(2) + '%' : 'N/A') + '</td>' +
        '<td>' + escapeHtml(r.scheduleUsed) + '</td>' +
        '<td>' + (r.isFlagged ? '<span class="flag-badge">YES</span>' : '<span class="clean-badge">NO</span>') + '</td>';
      allBody.appendChild(tr);
    });
    
    // Show sections
    resultsSection.classList.remove('hidden');
    flaggedSection.classList.remove('hidden');
    allSection.classList.remove('hidden');
    allTableWrapper.classList.add('hidden');
    toggleAllBtn.textContent = 'Show';
    
    // Scroll to results
    resultsSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function exportCSV(checkResult, type) {
    if (!checkResult) return;
    
    var csv = type === 'flagged' 
      ? window.SurchargeChecker.exportFlaggedCSV(checkResult)
      : window.SurchargeChecker.exportAllCSV(checkResult);
    
    if (!csv) {
      alert('No data to export.');
      return;
    }
    
    var blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'surcharge-check-' + currentCarrier + '-' + type + '-' + new Date().toISOString().split('T')[0] + '.csv';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  function exportSummary(checkResult) {
    if (!checkResult) return;
    
    var text = window.SurchargeChecker.generateSummaryText(checkResult);
    var blob = new Blob([text], { type: 'text/plain;charset=utf-8;' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'surcharge-check-' + currentCarrier + '-summary-' + new Date().toISOString().split('T')[0] + '.txt';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  function escapeHtml(text) {
    if (!text) return '';
    return String(text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
})();