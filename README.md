# UPS/FedEx Surcharge Effective-Date Checker

Free, client-side web tool that checks UPS and FedEx surcharge amounts on an invoice CSV against the published surcharge schedule in effect on each ship date, and flags line items that do not match.

- **Live tool:** https://cincinnatus-management.github.io/ups-surcharge-audit/
- **Privacy:** runs entirely in your browser. Invoice files are parsed locally and never uploaded; the page makes no network requests.
- **License:** MIT (see LICENSE).
- **Limits:** checks surcharge line items against the embedded schedule tables only; it is not a full invoice audit and does not file adjustments or claims on your behalf.
- **Batch verification API (prepaid, Base ETH/USDC, opt-in, live beta):** https://cincinnatusmanagement.com/ups-surcharge-audit/api.html

Maintained by Cincinnatus Management LLC.
