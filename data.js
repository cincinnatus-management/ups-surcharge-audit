/**
 * UPS/FedEx Surcharge Effective-Date Checker - Schedule Data
 * 
 * SOURCE DISCLOSURE
 * UPS:   2027 surcharge amounts are THIRD-PARTY SOURCED (D'Arrigo Consulting, cross-checked with
 *        ShipScience, Logistics Management and eComparcel Partners), read 2026-12-09. UPS's own 2027
 *        Rate and Service Guide is due 2026-12-21 and these rows have not been checked against it.
 * FedEx: 2026 and 2027 amounts are transcribed from FedEx's own published document
 *        "2027 changes to FedEx surcharges & fees" (effective 2027-01-04), read 2026-12-09.
 * 
 * UPS 2027 Daily Rates + surcharges take effect 2026-12-21 (avg net +5.9%).
 * FedEx 2027 GRI takes effect 2027-01-04.
 * Peak/demand surcharge schedule runs through 2027-01-16.
 * 
 * NOT AFFILIATED WITH UPS OR FEDEX. INFORMATIONAL ONLY.
 */

const SURCHARGE_SCHEDULES = {
  ups: {
    primarySourceConfirmed: false,
    source: 'Third-party (D\'Arrigo Consulting, ShipScience, Logistics Management, eComparcel Partners)',
    readDate: '2026-12-09',
    effectiveDate: '2026-12-21',
    carrier: 'UPS',
    disclaimer: 'UPS 2027 surcharge amounts are third-party sourced with read date 2026-12-09. Primary-source confirmation from UPS\'s own 2027 Rate and Service Guide (due 2026-12-21) is still owed. Negotiated accounts may lawfully pay different amounts. Fuel surcharge is weekly-indexed and not tabulated here. DAS/AH amounts depend on ZIP lists not captured.',
    schedules: {
      '2026': {
        'Address Correction per pkg (Ground & Air)': 25.25,
        'Address Correction max per shipment': 175.25,
        'Residential Ground': 6.50,
        'Residential Air / 3 Day Select': 7.00,
        'Delivery Confirmation Signature Required': 7.70,
        'Commercial Signature Required': 7.70,
        'Adult Signature Required': 9.35,
        'Collect on Delivery': 22.50,
        'Missing PLD fee': 4.70,
        'Shipping Charge Correction Audit fee': 1.65,
        'Rebill fee': 25.25,
        'Declared Value rate per $100': 1.70,
        'Declared Value minimum': 5.10,
      },
      '2027': {
        'Address Correction per pkg (Ground & Air)': 27.50,
        'Address Correction max per shipment': 190.25,
        'Residential Ground': 7.10,
        'Residential Air / 3 Day Select': 7.60,
        'Delivery Confirmation Signature Required': 8.40,
        'Commercial Signature Required': 8.40,
        'Adult Signature Required': 10.25,
        'Collect on Delivery': 24.50,
        'Missing PLD fee': 5.10,
        'Shipping Charge Correction Audit fee': 1.80,
        'Rebill fee': 27.50,
        'Declared Value rate per $100': 1.84,
        'Declared Value minimum': 5.52,
      }
    },
    // Surcharge name normalization map for matching against invoice line items
    nameMap: {
      'address correction': 'Address Correction per pkg (Ground & Air)',
      'address correction per pkg': 'Address Correction per pkg (Ground & Air)',
      'address correction max': 'Address Correction max per shipment',
      'residential surcharge ground': 'Residential Ground',
      'residential surcharge air': 'Residential Air / 3 Day Select',
      'residential air': 'Residential Air / 3 Day Select',
      'residential 3 day select': 'Residential Air / 3 Day Select',
      'delivery confirmation signature required': 'Delivery Confirmation Signature Required',
      'delivery confirmation sig req': 'Delivery Confirmation Signature Required',
      'commercial signature required': 'Commercial Signature Required',
      'commercial sig req': 'Commercial Signature Required',
      'adult signature required': 'Adult Signature Required',
      'adult sig req': 'Adult Signature Required',
      'collect on delivery': 'Collect on Delivery',
      'cod': 'Collect on Delivery',
      'missing pld fee': 'Missing PLD fee',
      'missing pld': 'Missing PLD fee',
      'shipping charge correction audit fee': 'Shipping Charge Correction Audit fee',
      'scc audit fee': 'Shipping Charge Correction Audit fee',
      'rebill fee': 'Rebill fee',
      'declared value rate': 'Declared Value rate per $100',
      'declared value per 100': 'Declared Value rate per $100',
      'declared value minimum': 'Declared Value minimum',
      'declared value min': 'Declared Value minimum',
    },
    // Surcharges that are per-package vs per-shipment
    perShipment: ['Address Correction max per shipment'],
    // Additional notes
    notes: {
      'Address Correction max per shipment': 'Maximum per shipment (not per package).',
      'Additional Handling min billable weight': 'Changes from 40 lb to 50 lb effective 2026-12-21 (not in amount table).',
      'Area Surcharge ZIP list': 'ZIP list changes effective 2026-12-21 (not in amount table).',
      'ZIP-to-zone alignment': 'Zone alignment changes effective 2026-12-21 (not in amount table).',
    }
  },
  fedex: {
    source: "FedEx's own published '2027 changes to FedEx surcharges & fees' (2026 and 2027 columns)",
    readDate: '2026-12-09',
    effectiveDate: '2027-01-04',
    carrier: 'FedEx',
    primarySourceConfirmed: true,
    disclaimer: "FedEx amounts are transcribed from FedEx's own '2027 changes to FedEx surcharges & fees' document (changes effective 2027-01-04), read 2026-12-09. Negotiated accounts may lawfully pay different amounts. Fuel surcharge is weekly-indexed and not tabulated here. Delivery Area Surcharges are ZIP-based and this tool does not know which ZIPs apply.",
    schedules: {
      '2026': {
        'Address Correction': 25.50,
        'Residential Delivery Charge': 6.95,
        'Delivery Signature Options - Adult Signature Required': 10.00,
        'Delivery Signature Options - Direct Signature Required': 7.60,
        'Delivery Signature Options - Indirect Signature Required': 8.05,
        'Missing or Invalid Account Number': 25.50,
        'Payer Rebilling': 25.50,
        'Reroute of Shipment': 25.50,
        'Declared Value (per $100)': 1.65,
        'Declared Value Minimum': 4.95,
        'Delivery Area Surcharge (Residential)': 6.60,
        'Delivery Area Surcharge (Extended Residential)': 8.80,
        'Ground Unauthorized Package': 1875.00,
        'Return Pickup (Billable Stamps)': 4.25
      },
      '2027': {
        'Address Correction': 27.00,
        'Residential Delivery Charge': 7.35,
        'Delivery Signature Options - Adult Signature Required': 10.60,
        'Delivery Signature Options - Direct Signature Required': 8.15,
        'Delivery Signature Options - Indirect Signature Required': 8.05,
        'Missing or Invalid Account Number': 27.00,
        'Payer Rebilling': 27.00,
        'Reroute of Shipment': 27.00,
        'Declared Value (per $100)': 1.80,
        'Declared Value Minimum': 5.40,
        'Delivery Area Surcharge (Residential)': 7.00,
        'Delivery Area Surcharge (Extended Residential)': 9.60,
        'Ground Unauthorized Package': 1975.00,
        'Return Pickup (Billable Stamps)': 4.50
      }
    },
    nameMap: {
      'address correction': 'Address Correction',
      'residential delivery': 'Residential Delivery Charge',
      'residential delivery charge': 'Residential Delivery Charge',
      'residential surcharge': 'Residential Delivery Charge',
      'residential': 'Residential Delivery Charge',
      'adult signature required': 'Delivery Signature Options - Adult Signature Required',
      'adult sig req': 'Delivery Signature Options - Adult Signature Required',
      'direct signature required': 'Delivery Signature Options - Direct Signature Required',
      'direct sig req': 'Delivery Signature Options - Direct Signature Required',
      'indirect signature required': 'Delivery Signature Options - Indirect Signature Required',
      'indirect sig req': 'Delivery Signature Options - Indirect Signature Required',
      'missing or invalid account number': 'Missing or Invalid Account Number',
      'missing account': 'Missing or Invalid Account Number',
      'invalid account': 'Missing or Invalid Account Number',
      'payer rebilling': 'Payer Rebilling',
      'rebilling': 'Payer Rebilling',
      'reroute': 'Reroute of Shipment',
      'reroute of shipment': 'Reroute of Shipment',
      'declared value': 'Declared Value (per $100)',
      'declared value rate': 'Declared Value (per $100)',
      'declared value per 100': 'Declared Value (per $100)',
      'declared value minimum': 'Declared Value Minimum',
      'declared value min': 'Declared Value Minimum',
      'delivery area surcharge residential': 'Delivery Area Surcharge (Residential)',
      'das residential': 'Delivery Area Surcharge (Residential)',
      'delivery area surcharge extended residential': 'Delivery Area Surcharge (Extended Residential)',
      'das extended residential': 'Delivery Area Surcharge (Extended Residential)',
      'unauthorized package': 'Ground Unauthorized Package',
      'unauthorized': 'Ground Unauthorized Package',
      'return pickup': 'Return Pickup (Billable Stamps)'
    },
    perShipment: ['Address Correction', 'Missing or Invalid Account Number', 'Payer Rebilling', 'Reroute of Shipment'],
    notes: {
      'Residential Delivery Charge': 'Applies to FedEx Ground (commercial) shipments to a home; FedEx Home Delivery packages fold it into the base rate.',
      'Delivery Area Surcharge (Residential)': 'ZIP-based. Whether a package is in a DAS ZIP is not checked by this tool.',
      'Delivery Area Surcharge (Extended Residential)': 'ZIP-based. See note above.',
      'Declared Value (per $100)': 'Charged per $100 of declared value above the carrier free liability limit.'
    }
  }
};
// Helper function to get schedule for a given date
function getScheduleForDate(carrier, dateStr) {
  const carrierData = SURCHARGE_SCHEDULES[carrier];
  if (!carrierData) return null;
  
  const date = new Date(dateStr);
  const effectiveDate = new Date(carrierData.effectiveDate);
  
  // Use 2027 schedule on or after effective date
  const scheduleKey = date >= effectiveDate ? '2027' : '2026';
  return carrierData.schedules[scheduleKey];
}

// Helper function to normalize surcharge name for matching
function normalizeSurchargeName(name) {
  return String(name || '').toLowerCase().trim()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ');
}

// Helper function to find matching schedule key
function findScheduleKey(carrier, surchargeName) {
  const carrierData = SURCHARGE_SCHEDULES[carrier];
  if (!carrierData) return null;
  
  const normalized = normalizeSurchargeName(surchargeName);
  
  // Direct match in nameMap
  if (carrierData.nameMap[normalized]) {
    return carrierData.nameMap[normalized];
  }
  
  // Partial match
  for (const [key, value] of Object.entries(carrierData.nameMap)) {
    if (normalized.includes(key) || key.includes(normalized)) {
      return value;
    }
  }
  
  return null;
}

// Export for both browser and Node
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { SURCHARGE_SCHEDULES, getScheduleForDate, normalizeSurchargeName, findScheduleKey };
} else {
  window.SurchargeData = { SURCHARGE_SCHEDULES, getScheduleForDate, normalizeSurchargeName, findScheduleKey };
}