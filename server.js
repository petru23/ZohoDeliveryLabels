const express = require('express');
const ExcelJS = require('exceljs');
const axios = require('axios');
const path = require('path');
const fs = require('fs');
const { addDays, format } = require('date-fns');
const { getNextDeliveryDate } = require('./delivery-date');
require('dotenv').config();

const app = express();
app.use(express.json());
app.use(express.static('public'));

// ============================================================================
// CREDENTIAL STORAGE SYSTEM
// ============================================================================
// Stores user credentials in a local credentials.json file
// Allows users to configure the app via web UI without editing .env

class CredentialsManager {
  constructor() {
    this.credentialsFile = path.join(__dirname, 'credentials.json');
    this.loadCredentials();
  }

  loadCredentials() {
    try {
      if (fs.existsSync(this.credentialsFile)) {
        const data = fs.readFileSync(this.credentialsFile, 'utf8');
        this.credentials = JSON.parse(data);
        console.log('✓ Loaded credentials from file');
      } else {
        this.credentials = {};
        console.log('ℹ️  No credentials file found. Setup required.');
      }
    } catch (error) {
      console.error('Error loading credentials:', error.message);
      this.credentials = {};
    }
  }

  saveCredentials(creds) {
    try {
      this.credentials = creds;
      fs.writeFileSync(this.credentialsFile, JSON.stringify(creds, null, 2));
      console.log('✓ Credentials saved to file');
      return true;
    } catch (error) {
      console.error('Error saving credentials:', error.message);
      return false;
    }
  }

  hasCompleteCredentials() {
    // Accept credentials from credentials.json OR env vars. On Vercel the
    // file doesn't exist, but ZOHO_* env vars do — we should still report
    // configured so the dashboard skips the setup form.
    // A refresh token is sufficient on its own; the access token can be
    // regenerated from it on cold start.
    const orgId = this.credentials.organizationId || process.env.ZOHO_ORGANIZATION_ID;
    const clientId = this.credentials.clientId || process.env.ZOHO_CLIENT_ID;
    const clientSecret = this.credentials.clientSecret || process.env.ZOHO_CLIENT_SECRET;
    const hasToken = this.credentials.refreshToken || process.env.ZOHO_REFRESH_TOKEN ||
                     this.credentials.accessToken || process.env.ZOHO_ACCESS_TOKEN;
    return !!(orgId && clientId && clientSecret && hasToken);
  }

  getAll() {
    return this.credentials;
  }
}

const credentialsManager = new CredentialsManager();

// ============================================================================
// ZOHO OAUTH TOKEN MANAGER
// ============================================================================
// Handles automatic token refresh every 50 minutes
// See: https://www.zoho.com/billing/api/v1/oauth/

class TokenManager {
  constructor(credsManager) {
    // Get credentials from credentials.json file OR .env (file takes priority)
    const creds = credsManager.getAll();
    
    this.organizationId = creds.organizationId || process.env.ZOHO_ORGANIZATION_ID;
    this.clientId = creds.clientId || process.env.ZOHO_CLIENT_ID;
    this.clientSecret = creds.clientSecret || process.env.ZOHO_CLIENT_SECRET;
    this.refreshToken = creds.refreshToken || process.env.ZOHO_REFRESH_TOKEN || null;
    this.accessToken = creds.accessToken || process.env.ZOHO_ACCESS_TOKEN;
    this.tokenExpiresAt = null;
    this.authBaseUrl = 'https://accounts.zoho.com.au/oauth/v2/token';
    this.refreshInterval = null;
    this.credsManager = credsManager;
    
    // Background interval only on long-running hosts. On Vercel the process
    // is shut down between requests, so refresh is driven per-request via
    // ensureValidToken() instead.
    if (!process.env.VERCEL && this.refreshToken && this.clientId && this.clientSecret) {
      this.startAutoRefresh();
    }
  }

  // Initialize refresh token from current access token (one-time setup)
  async initializeRefreshToken() {
    if (this.refreshToken) {
      console.log('✓ Refresh token already exists');
      return true;
    }

    try {
      console.log('🔄 Generating refresh token from access token...');
      // Note: This requires the initial token to have been generated with offline access
      // For now, we'll assume you manually set ZOHO_REFRESH_TOKEN in .env after first generation
      console.log('⚠️  Please manually generate refresh token:');
      console.log('   1. Go to API Console and generate token with offline access');
      console.log('   2. Save ZOHO_REFRESH_TOKEN to .env');
      return false;
    } catch (error) {
      console.error('Error initializing refresh token:', error.message);
      return false;
    }
  }

  // Get new access token using refresh token
  async refreshAccessToken() {
    if (!this.refreshToken) {
      console.error('❌ No refresh token available. Cannot refresh access token.');
      return false;
    }

    try {
      console.log('🔄 Refreshing access token...');
      
      const params = new URLSearchParams();
      params.append('refresh_token', this.refreshToken);
      params.append('client_id', this.clientId);
      params.append('client_secret', this.clientSecret);
      params.append('grant_type', 'refresh_token');

      const response = await axios.post(this.authBaseUrl, params);

      // Zoho's refresh grant returns only access_token + expires_in.
      // The refresh token is long-lived and is NOT rotated — never overwrite it.
      this.accessToken = response.data.access_token;
      this.tokenExpiresAt = Date.now() + (response.data.expires_in * 1000);
      process.env.ZOHO_ACCESS_TOKEN = this.accessToken;

      // credentials.json only persists on writable filesystems (local, not Vercel /tmp).
      if (!process.env.VERCEL) {
        const creds = this.credsManager.getAll();
        creds.accessToken = this.accessToken;
        this.credsManager.saveCredentials(creds);
      }

      console.log(`✓ Access token refreshed. Expires in ${response.data.expires_in} seconds`);
      return true;
    } catch (error) {
      console.error('❌ Failed to refresh access token:', error.response?.data || error.message);
      return false;
    }
  }

  // Automatic refresh every 50 minutes
  startAutoRefresh() {
    // Refresh every 50 minutes (3000000 ms)
    const REFRESH_INTERVAL = 50 * 60 * 1000;

    this.refreshInterval = setInterval(async () => {
      console.log(`\n[${new Date().toISOString()}] Checking token expiry...`);
      await this.refreshAccessToken();
    }, REFRESH_INTERVAL);

    console.log('✓ Token auto-refresh scheduled (every 50 minutes)');
  }

  stopAutoRefresh() {
    if (this.refreshInterval) {
      clearInterval(this.refreshInterval);
      console.log('✓ Token auto-refresh stopped');
    }
  }

  // Check if token needs refresh (called before each API request)
  async ensureValidToken() {
    if (!this.refreshToken) return;

    const REFRESH_THRESHOLD = 5 * 60 * 1000; // 5 minutes

    // Cold start: no expiry tracked yet. The access token from env may be
    // hours old, so refresh proactively rather than risk a 401.
    if (!this.tokenExpiresAt) {
      console.log('🔄 No token expiry tracked yet — refreshing on cold start');
      await this.refreshAccessToken();
      return;
    }

    const timeUntilExpiry = this.tokenExpiresAt - Date.now();
    if (timeUntilExpiry < REFRESH_THRESHOLD) {
      console.log(`⏰ Token expiring soon (${Math.round(timeUntilExpiry / 1000)}s left). Refreshing...`);
      await this.refreshAccessToken();
    }
  }

  async getAccessToken() {
    // For Vercel: Check and refresh token on every request
    // (since background intervals don't work reliably in serverless)
    if (process.env.VERCEL) {
      await this.ensureValidToken();
    }
    return this.accessToken;
  }
}

// Initialize token manager with credentials manager
const tokenManager = new TokenManager(credentialsManager);

// ============================================================================
// ZOHO BOOKS API CLIENT
// ============================================================================

class ZohoBooksAPI {
  constructor() {
    this.organizationId = process.env.ZOHO_ORGANIZATION_ID;
    this.baseUrl = 'https://www.zohoapis.com.au/billing/v1';
  }

  // Get current access token from token manager (async for Vercel auto-refresh)
  async getHeaders() {
    const token = await tokenManager.getAccessToken();
    return {
      'Authorization': `Zoho-oauthtoken ${token}`
    };
  }

  // Get all invoices for the next delivery day (skip Sunday after Saturday).
  async getNextDeliveryDayDeliveries() {
    return this.getDeliveriesForDate(format(getNextDeliveryDate(), 'yyyy-MM-dd'));
  }

  // Get all invoices for today's delivery
  async getTodayDeliveries() {
    return this.getDeliveriesForDate(format(new Date(), 'yyyy-MM-dd'));
  }

  // Fetch EVERY invoice, walking all pages.
  // IMPORTANT: the invoice list is paginated by INVOICE date, not delivery date.
  // A sale made weeks ago with a delivery scheduled far in the future can sit well
  // past page 1, so we must walk every page or those deliveries silently vanish.
  async fetchAllInvoices() {
    const allInvoices = [];
    let page = 1;
    let hasMore = true;
    const MAX_PAGES = 100; // safety valve (100 * 200 = 20k invoices)

    while (hasMore && page <= MAX_PAGES) {
      const response = await axios.get(`${this.baseUrl}/invoices`, {
        headers: await this.getHeaders(),
        params: {
          organization_id: this.organizationId,
          sort_column: 'date',      // IMPORTANT: Sorting by date ensures custom fields are returned
          sort_order: 'D',            // Descending order (most recent first)
          page,
          per_page: 200               // Zoho max page size
        }
      });

      allInvoices.push(...(response.data.invoices || []));

      const pageContext = response.data.page_context || {};
      hasMore = pageContext.has_more_page === true;
      page += 1;
    }

    return allInvoices;
  }

  // A TBD order is a Delivery/Pickup whose date isn't known yet. Staff flag it with
  // the "TBD" toggle in Zoho (cf_tbd checkbox) or by typing TBD in the date field.
  // The Delivery/Pickup dropdown is left as-is.
  static isTBD(invoice) {
    const flag = String(invoice.cf_tbd ?? '').toLowerCase();
    if (flag === 'true' || flag === 'yes' || flag === '1') return true;

    const dateStr = String(invoice.cf_delivery_date_unformatted || invoice.cf_delivery_date || '');
    return dateStr.trim().toLowerCase() === 'tbd';
  }

  // Normalize an invoice's delivery date to YYYY-MM-DD, or null if unset/TBD/unparseable.
  static parseDeliveryDate(invoice) {
    const dateStr = invoice.cf_delivery_date_unformatted || invoice.cf_delivery_date;
    if (!dateStr) return null;

    if (dateStr.includes('-')) {
      // ISO format: YYYY-MM-DD or YYYY-MM-DDTHH:mm:ss
      return dateStr.split('T')[0];
    } else if (dateStr.includes('/')) {
      // DD/MM/YYYY format - convert to YYYY-MM-DD
      const [day, month, year] = dateStr.split('/');
      return `${year}-${month}-${day}`;
    }
    return null;
  }

  // Get deliveries for a specific date
  async getDeliveriesForDate(targetDate) {
    try {
      const allInvoices = await this.fetchAllInvoices();

      // Filter client-side for target date's deliveries
      const deliveries = allInvoices.filter(invoice => {
        // TBD orders have no scheduled date yet — never include them in a dated run
        if (ZohoBooksAPI.isTBD(invoice)) return false;

        // Check if this invoice has a delivery date
        if (!invoice.cf_delivery_date && !invoice.cf_delivery_date_unformatted) {
          return false;
        }

        if (ZohoBooksAPI.parseDeliveryDate(invoice) !== targetDate) {
          return false;
        }

        // Filter to include ONLY deliveries (exclude pickups)
        const deliveryType = (invoice.cf_delivery_pick_up_1 || '').toLowerCase();
        const isDelivery = deliveryType === 'delivery';

        return isDelivery;
      });

      console.log(`✓ Found ${deliveries.length} deliveries for ${targetDate}`);
      return deliveries;
    } catch (error) {
      console.error('Zoho API Error:', error.response?.data || error.message);
      throw new Error('Failed to fetch invoices from Zoho Books');
    }
  }

  // Get the TBD backlog: orders whose date is not yet known, so staff can
  // follow up and assign a real date. A TBD order may have BOTH the date and
  // the Delivery/Pickup dropdown left blank, so we key off the TBD flag alone
  // — never require a date or a dropdown value, or the order would be lost.
  async getTBDDeliveries() {
    try {
      const allInvoices = await this.fetchAllInvoices();

      const tbd = allInvoices.filter(invoice => ZohoBooksAPI.isTBD(invoice));

      console.log(`✓ Found ${tbd.length} TBD orders`);
      return tbd;
    } catch (error) {
      console.error('Zoho API Error:', error.response?.data || error.message);
      throw new Error('Failed to fetch invoices from Zoho Books');
    }
  }

  // Get detailed invoice data (including custom fields)
  async getInvoiceDetails(invoiceId) {
    try {
      const response = await axios.get(`${this.baseUrl}/invoices/${invoiceId}`, {
        headers: await this.getHeaders(),
        params: {
          organization_id: this.organizationId
        }
      });

      return response.data.invoice;
    } catch (error) {
      console.error(`Error fetching invoice ${invoiceId}:`, error.message);
      return null;
    }
  }

  // Get customer/contact details (for address lookup when invoice address is missing)
  async getCustomerDetails(customerId) {
    try {
      const response = await axios.get(`${this.baseUrl}/contacts/${customerId}`, {
        headers: await this.getHeaders(),
        params: {
          organization_id: this.organizationId
        }
      });

      return response.data.contact;
    } catch (error) {
      console.error(`Error fetching customer ${customerId}:`, error.message);
      return null;
    }
  }

  // Enrich deliveries with customer data when address/phone is missing
  async enrichDeliveriesWithCustomerData(deliveries) {
    // Always fetch the customer record for every delivery. Zoho freezes a
    // copy of the customer address/phone into the invoice at creation time,
    // so when staff fix the customer record afterwards the invoice snapshot
    // stays stale. We pull /contacts/{id} unconditionally so the label always
    // reflects the *current* customer data, not the frozen invoice copy.
    const enrichedDeliveries = [];

    for (const delivery of deliveries) {
      const customerDetails = await this.getCustomerDetails(delivery.customer_id);

      if (customerDetails) {
        if (customerDetails.billing_address) {
          delivery.customer_billing_address = customerDetails.billing_address;
        }
        if (customerDetails.shipping_address) {
          delivery.customer_shipping_address = customerDetails.shipping_address;
        }
        if (customerDetails.phone || customerDetails.mobile) {
          delivery.customer_phone = customerDetails.phone || customerDetails.mobile;
        }
        if (customerDetails.contact_persons && customerDetails.contact_persons.length > 0) {
          delivery.customer_contact_persons = customerDetails.contact_persons;
        }
        console.log(`✓ Refreshed customer data for ${delivery.customer_name}`);
      } else {
        console.log(`⚠️  Could not fetch customer record for ${delivery.customer_name} (id ${delivery.customer_id}) — falling back to invoice snapshot`);
      }

      enrichedDeliveries.push(delivery);
    }

    return enrichedDeliveries;
  }
}

// ============================================================================
// SHARED ITEM HELPERS (used by labels and SOLD tags)
// ============================================================================

const PAYMENT_KEYWORDS = [
  'tax fee', 'card fee', 'shopify fee', 'payment fee',
  'transaction fee', 'merchant fee', 'processing fee',
  'zip pay', 'zippay', 'zip money', 'zipmoney',
  'afterpay', 'after pay', 'humm', 'klarna',
  'paypal fee', 'stripe fee'
];
const isPaymentLine = (text) =>
  PAYMENT_KEYWORDS.some(kw => text.toLowerCase().includes(kw));

const isServiceLine = (text) => /instal|remov/i.test(text || '');

// Compact common brand names so the line fits a 99mm label or a SOLD tag.
const compactBrand = (line) =>
  (line || '').replace(/Fisher\s*&\s*Paykel/gi, 'F&P');

// Refrigeration product detection. Two signals — explicit keyword OR a
// capacity in litres (washing machines use kg, ovens have wattage, so
// litres is a strong fridge/freezer indicator).
const FRIDGE_RE = /\b(fridge|freezer|refrigerator)\b/i;
const LITRES_RE = /\b\d+(?:\.\d+)?\s*L(?:itres?)?\b/i;
const isFridgeItem = (item) => {
  const text = `${item.name || ''} ${item.description || ''}`;
  return FRIDGE_RE.test(text) || LITRES_RE.test(text);
};

// SOLD tags should only be printed for actual appliances — never for
// services, fees, removals, or marketing fluff. We use a positive signal
// approach: an item must match at least one appliance hint (brand, type,
// or capacity unit) to qualify. This is safer than blacklisting because
// new fee/service line items can be added in Zoho without us missing them.
const APPLIANCE_BRAND_RE = /\b(fisher\s*&?\s*paykel|f&p|bosch|haier|tcl|westinghouse|aeg|hisense|samsung|\blg\b|miele|smeg|electrolux|whirlpool|beko|simpson|technika|dishlex|ariston|blanco|ilve|chef|esatto|panasonic|sharp|kelvinator|midea)\b/i;
const APPLIANCE_TYPE_RE = /\b(fridge|freezer|refrigerator|washer|washing\s+machine|dryer|dishwasher|oven|stove|cooktop|rangehood|range\s*hood|microwave|range|hob|wine\s*cooler|front\s*loader|top\s*loader|heat\s*pump)\b/i;
const CAPACITY_RE = /\b\d+(?:\.\d+)?\s*(kg|L(?:itres?)?)\b/i;
const isApplianceItem = (item) => {
  const text = `${item.name || ''} ${item.description || ''}`;
  return APPLIANCE_BRAND_RE.test(text) || APPLIANCE_TYPE_RE.test(text) || CAPACITY_RE.test(text);
};

// Outstanding balance display for labels and courier export.
// Card surcharge is 1.9%, so the driver should collect more on card than
// on cash. Returns null when nothing is owed.
const CARD_SURCHARGE_RATE = 0.019;
function formatBalanceLine(invoice) {
  const balance = Number(invoice?.balance ?? 0);
  if (!balance || balance <= 0) return null;
  const symbol = invoice.currency_symbol || '$';
  const cash = balance.toFixed(2);
  const card = (balance * (1 + CARD_SURCHARGE_RATE)).toFixed(2);
  return `${symbol}${cash} (cash) or ${symbol}${card} (1.9% Card)`;
}

// ============================================================================
// EXCEL LABEL GENERATOR
// ============================================================================

class DeliveryLabelGenerator {
  constructor() {
    // Avery 5162 compatible: 14 labels per A4 sheet
    // Label size: 99.1mm x 38.1mm (2 columns × 7 rows)
    this.labelsPerRow = 2;
    this.labelsPerColumn = 7;
    this.labelsPerPage = 14;
    
    // Excel sizing for Avery 5162:
    // Each cell column: 48 chars ≈ 49mm (99.1mm ÷ 2 ≈ 49.5mm per label)
    // Each row: 29 points ≈ 10.2mm height (for 4 rows per label = 38.1mm)
    this.labelColumnWidth = 48;
    this.labelRowHeight = 29;
  }

  async generateLabels(deliveries) {
    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet('Delivery Labels', {
      pageSetup: {
        paperSize: 9, // A4
        orientation: 'portrait',
        fitToPage: true,
        margins: {
          left: 0.5, // 12.7mm left margin
          right: 0.5,
          top: 0.5, // 12.7mm top margin
          bottom: 0.5,
          header: 0,
          footer: 0
        }
      }
    });

    // Add top margin row (height 5)
    worksheet.getRow(1).height = 5;

    // Set column widths:
    // Col 1: left margin (width 1.7)
    // Col 2: first label (width 48)
    // Col 3: middle margin (width 1.7)
    // Col 4: second label (width 48)
    worksheet.getColumn(1).width = 1.7;
    worksheet.getColumn(2).width = this.labelColumnWidth;
    worksheet.getColumn(3).width = 1.7;
    worksheet.getColumn(4).width = this.labelColumnWidth;

    let currentRow = 2;  // Start at row 2 (after top margin)
    let currentCol = 2;  // Start at column 2 (after left margin)

    for (let i = 0; i < deliveries.length; i++) {
      const delivery = deliveries[i];

      // Calculate cell position (currentCol already accounts for margins)
      const cellCol = currentCol;
      const cellRow = currentRow;

      // Format delivery data into label
      this.createLabel(worksheet, delivery, cellRow, cellCol);

      // Move to next label position
      if (currentCol === 2) {
        // First label done, move to second label (skip middle margin)
        currentCol = 4;
      } else {
        // Second label done, wrap to next row
        currentCol = 2;
        currentRow += 4; // Each label is 4 rows tall (38.1mm ÷ 9.5mm per row)
      }
    }

    // Generate filename as the next delivery date (YYYY-MM-DD.xlsx)
    const filename = `${format(getNextDeliveryDate(), 'yyyy-MM-dd')}.xlsx`;

    // Generate in memory. On Vercel, files in /tmp don't survive across
    // invocations, so a separate /download/:filename request can't see
    // them — we stream the buffer back in the same response instead.
    const buffer = await workbook.xlsx.writeBuffer();

    // Mirror to ./output locally so the file list and dev tooling keep working.
    if (!process.env.VERCEL) {
      const outputDir = path.join(__dirname, 'output');
      if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir);
      fs.writeFileSync(path.join(outputDir, filename), buffer);
    }

    return { filename, buffer };
  }

  createLabel(worksheet, delivery, startRow, startCol) {
    // Extract customer and address info
    const customerName = delivery.customer_name || 'CUSTOMER NAME MISSING';
    
    // Address extraction. An entry is only usable if it has a street line —
    // city/state alone don't help the driver, so we keep falling through
    // until we find a record with a real street line.
    // NOTE: Zoho's invoice endpoint uses `.street`, but the contact endpoint
    // returns the same field under `.address`. We accept either. Same for
    // state — contact returns `state_code` ("QLD") which is what we want on
    // the label; `.state` ("Queensland") is the verbose fallback.
    const formatAddress = (addr) => {
      if (!addr) return null;
      const street = addr.street || addr.address;
      if (!street) return null;
      const state = addr.state_code || addr.state;
      return [street, addr.street2, addr.city, state]
        .filter(Boolean)
        .join(', ');
    };

    // Prefer the LIVE customer record over the invoice's frozen snapshot:
    // staff sometimes fix the customer after the invoice is generated, and
    // Zoho does not retroactively update the invoice copy.
    const address =
      formatAddress(delivery.customer_shipping_address) ||
      formatAddress(delivery.customer_billing_address) ||
      formatAddress(delivery.shipping_address) ||
      formatAddress(delivery.billing_address) ||
      delivery.customer_billing_address?.attention ||
      delivery.billing_address?.attention ||
      '';

    // Phone: same priority — customer record first, invoice fallback last.
    let phone = delivery.customer_phone ||
                delivery.customer_contact_persons?.[0]?.mobile ||
                delivery.customer_shipping_address?.phone ||
                delivery.customer_billing_address?.phone ||
                delivery.shipping_address?.phone ||
                delivery.billing_address?.phone ||
                delivery.contactpersons?.[0]?.mobile ||
                delivery.contact_persons_associated?.[0]?.mobile ||
                '';
    
    // DEBUG: Log entire delivery object structure for this customer
    console.log(`\n================== ${customerName} ==================`);
    console.log('ALL FIELDS IN DELIVERY OBJECT:');
    Object.keys(delivery).forEach(key => {
      const value = delivery[key];
      if (value && typeof value === 'object') {
        if (Array.isArray(value)) {
          console.log(`  ${key}: [Array with ${value.length} items]`);
          value.forEach((item, idx) => {
            if (typeof item === 'object') {
              console.log(`    [${idx}]:`, JSON.stringify(item).substring(0, 100));
            } else {
              console.log(`    [${idx}]: ${item}`);
            }
          });
        } else {
          console.log(`  ${key}:`, JSON.stringify(value).substring(0, 150));
        }
      } else {
        console.log(`  ${key}: ${value}`);
      }
    });
    console.log(`==========================================\n`);
    
    // Filter line items down to what the driver actually needs:
    //   keep — product name/model, install/removal as service tags
    //   drop — payment fees, BNPL surcharges, condition notes, warranty/marketing
    const invoiceItems = delivery.invoice_items || [];

    const noiseKeywords = [
      // Condition notes — driver doesn't act on these
      'factory second', 'second hand', 'carton damaged', 'damaged',
      'scratched', 'dented',
      // Warranty fluff and marketing copy
      'warranty', 'thanks again for choosing us', 'hope you enjoy',
      'thank you for choosing',
      // Source tags Zoho appends — not product info
      'shopify'
    ];
    const isNoiseLine = (line) =>
      noiseKeywords.some(kw => line.toLowerCase().includes(kw));

    const shouldExcludeLine = (line) => isPaymentLine(line) || isNoiseLine(line);
    
    // Get all products (not just first one) - show full product descriptions
    let products = [];
    let services = [];
    
    for (const item of invoiceItems) {
      // Zoho splits item info inconsistently: sometimes the model lives in
      // `name` and `description` only carries a condition note (e.g.
      // "Factory Second"), sometimes the description holds the full
      // multi-line model+notes block. Read both, dedupe, then filter.
      const name = (item.name || '').trim();
      const description = (item.description || '').trim();

      if ((name && isPaymentLine(name)) || (description && isPaymentLine(description))) {
        continue; // payment/fee line
      }

      const probe = name || description;
      if (isServiceLine(probe)) {
        services.push(compactBrand(probe));
        continue;
      }

      const candidates = [name, ...description.split('\n')]
        .map(l => l.trim())
        .filter(Boolean);

      const seen = new Set();
      const productLines = [];
      for (const line of candidates) {
        const key = line.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        if (shouldExcludeLine(line)) continue;
        if (isServiceLine(line)) continue;
        productLines.push(compactBrand(line));
      }

      if (productLines.length > 0) {
        products.push(productLines.join('\n'));
      }
    }
    
    // DEBUG: Log what we found for this customer
    if (products.length > 0 || services.length > 0) {
      console.log(`[${customerName}] Products: ${products.length}, Services: ${services.length}`);
      if (products.length > 0) console.log(`  → Products: ${products.join(' | ')}`);
      if (services.length > 0) console.log(`  → Services: ${services.join(' | ')}`);
    }

    // Merge cells for label area (single column, 4 rows)
    // Each row is 10mm, 4 rows = 40mm ≈ 38.1mm label height
    const endRow = startRow + 3;
    const cell = worksheet.getCell(startRow, startCol);
    worksheet.mergeCells(startRow, startCol, endRow, startCol);

    // Set row heights for the label (4 rows of ~10mm each)
    for (let r = startRow; r <= endRow; r++) {
      worksheet.getRow(r).height = this.labelRowHeight; // ~10mm per row
    }

    // Build label content - compact format
    const labelContent = [];

    // Invoice number (top, very small font)
    if (delivery.invoice_number) {
      labelContent.push({
        text: `#${delivery.invoice_number}\n`,
        font: { size: 6, name: 'Arial' }
      });
    }

    // Customer name (bold, size 10)
    labelContent.push({
      text: customerName + '\n',
      font: { bold: true, size: 10, name: 'Arial' }
    });
    
    // Address (size 8)
    if (address) {
      labelContent.push({ 
        text: address + '\n', 
        font: { size: 8, name: 'Arial' } 
      });
    }
    
    // Phone (size 8)
    if (phone.trim()) {
      labelContent.push({ 
        text: `Ph: ${phone}`, 
        font: { size: 8, name: 'Arial' } 
      });
    }
    
    // All products (bold, size 8) - blank line above to separate from contact info, each item on own line
    if (products.length > 0) {
      const hasContactInfo = !!address || phone.trim();
      labelContent.push({
        text: (hasContactInfo ? '\n\n' : '') + products.join('\n'),
        font: { bold: true, size: 8, name: 'Arial' }
      });
    }
    
    // Services/Installation info (bold, size 7)
    if (services.length > 0) {
      labelContent.push({
        text: '\n' + services.join(', '),
        font: { bold: true, size: 7, name: 'Arial' }
      });
    }

    // Outstanding balance — bold red so it's the first thing the driver
    // notices. Format: "$X.XX (cash) or $Y.YY (1.9% Card)"
    const balanceLine = formatBalanceLine(delivery);
    if (balanceLine) {
      labelContent.push({
        text: `\nBalance: ${balanceLine}`,
        font: { bold: true, size: 8, name: 'Arial', color: { argb: 'FFC53030' } }
      });
    }

    cell.value = { richText: labelContent };
    
    // Styling
    cell.alignment = {
      vertical: 'top',
      horizontal: 'left',
      wrapText: true
    };

    // Border (light gray)
    cell.border = {
      top: { style: 'thin', color: { argb: 'FFE0E0E0' } },
      left: { style: 'thin', color: { argb: 'FFE0E0E0' } },
      bottom: { style: 'thin', color: { argb: 'FFE0E0E0' } },
      right: { style: 'thin', color: { argb: 'FFE0E0E0' } }
    };
  }
}

// ============================================================================
// DELIVERY COMPANY EXPORT (third-party courier spreadsheet)
// ============================================================================

// Parse a freeform street line into { unitNumber, streetName }.
// Handles: "16 Buhot Street", "2/304 Lutwyche Road", "Unit 5, 47 Pioneer St",
// "9/285 Creek Road", "119 / 7 Land Street". If no leading number is found,
// the whole string goes into streetName.
function splitUnitAndStreet(streetLine) {
  if (!streetLine) return { unitNumber: '', streetName: '' };
  const s = streetLine.trim();
  // 1) "Unit 5, 47 Pioneer Street" or "Unit 5 47 Pioneer Street"
  let m = s.match(/^(Unit\s*[\w\d-]+(?:[,\s]+\d+)?)\s+(.+)$/i);
  if (m) return { unitNumber: m[1].replace(/\s+/g, ' ').trim(), streetName: m[2].trim() };
  // 2) "9/285 Creek Road" or "119 / 7 Land Street"
  m = s.match(/^(\d+\s*\/\s*\d+)\s+(.+)$/);
  if (m) return { unitNumber: m[1].replace(/\s+/g, ''), streetName: m[2].trim() };
  // 3) "16 Buhot Street"
  m = s.match(/^(\d+[a-zA-Z]?)\s+(.+)$/);
  if (m) return { unitNumber: m[1], streetName: m[2].trim() };
  return { unitNumber: '', streetName: s };
}

class DeliveryCompanyExporter {
  async generate(deliveries) {
    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet('Uploads', {
      pageSetup: { orientation: 'portrait', fitToPage: false }
    });

    // Column widths — match the supplied template exactly.
    const colWidths = [40, 30, 49.57, 26, 33.85, 16.14, 18.42, 14.14, 44, 54, 12.71, 12.14, 12];
    colWidths.forEach((w, i) => { worksheet.getColumn(i + 1).width = w; });

    // Header row
    const headers = [
      'Customer Name', 'Pick Up Location', 'CITY NAME', 'Building/House Number',
      'Street Name', 'State/Region', 'Country', 'Color', 'Phone', 'Note',
      'Latitude', 'Longitude', 'Visit Time'
    ];
    const headerRow = worksheet.getRow(2);
    headers.forEach((h, i) => { headerRow.getCell(i + 1).value = h; });
    headerRow.height = 101.25;
    for (let c = 1; c <= headers.length; c++) {
      const cell = headerRow.getCell(c);
      cell.font = { bold: true, size: 20, color: { argb: 'FF000000' }, name: 'Calibri' };
      cell.alignment = { wrapText: true, vertical: 'middle' };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF92D050' } };
      cell.border = {
        top:    { style: 'thin', color: { argb: 'FF000000' } },
        bottom: { style: 'thin', color: { argb: 'FF000000' } },
        left:   { style: 'thin', color: { argb: 'FF000000' } },
        right:  { style: 'thin', color: { argb: 'FF000000' } },
      };
    }

    // Data rows — only populate the columns the courier needs:
    // A=Customer, C=Suburb, D=Unit/House #, E=Street, I=Phone, J=Items.
    // Constants: B=Geebung Appliances (always the pick-up depot), F=QLD,
    // G=AU (Australia), H=Yellow. Everything else blank.
    for (const delivery of deliveries) {
      // Same priority rule as the printed label: live customer record first,
      // invoice snapshot only as a last resort. Contact endpoint stores the
      // street line under `.address`; invoice endpoint uses `.street`.
      const streetOf = (a) => a && (a.street || a.address);
      const addressChain = [
        delivery.customer_shipping_address,
        delivery.customer_billing_address,
        delivery.shipping_address,
        delivery.billing_address,
      ];
      const pickAddr = addressChain.find(a => streetOf(a)) || {};

      const { unitNumber, streetName } = splitUnitAndStreet(streetOf(pickAddr) || '');
      // The suburb must land in the CITY NAME column, so if the address we
      // took the street from has no city, fall back down the same chain
      // rather than shipping a blank suburb to the courier.
      const suburb =
        (pickAddr.city || '').trim() ||
        (addressChain.find(a => a && (a.city || '').trim())?.city || '').trim();
      const state = pickAddr.state_code || pickAddr.state || 'QLD';

      const phone =
        delivery.customer_phone ||
        delivery.customer_contact_persons?.[0]?.mobile ||
        delivery.customer_shipping_address?.phone ||
        delivery.customer_billing_address?.phone ||
        delivery.shipping_address?.phone ||
        delivery.billing_address?.phone ||
        delivery.contactpersons?.[0]?.mobile ||
        delivery.contact_persons_associated?.[0]?.mobile ||
        '';

      // Items: reuse the same filters as the printed labels so payment fees,
      // condition tags, and marketing fluff don't leak into the courier note.
      const noiseKeywords = [
        'factory second', 'second hand', 'carton damaged', 'damaged', 'scratched', 'dented',
        'warranty', 'thanks again for choosing us', 'hope you enjoy', 'thank you for choosing',
        'shopify'
      ];
      const shouldExclude = (line) => {
        const lower = (line || '').toLowerCase();
        return noiseKeywords.some(kw => lower.includes(kw));
      };
      const invoiceItems = delivery.invoice_items || delivery.line_items || [];
      const noteParts = [];
      for (const item of invoiceItems) {
        const name = (item.name || '').trim();
        const description = (item.description || '').trim();
        if ((name && isPaymentLine(name)) || (description && isPaymentLine(description))) continue;
        const probe = name || description;
        if (isServiceLine(probe)) { noteParts.push(compactBrand(probe)); continue; }
        const candidates = [name, ...description.split('\n')].map(l => l.trim()).filter(Boolean);
        const seen = new Set();
        const productLines = [];
        for (const line of candidates) {
          const key = line.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          if (shouldExclude(line)) continue;
          if (isServiceLine(line)) continue;
          productLines.push(compactBrand(line));
        }
        if (productLines.length > 0) noteParts.push(productLines.join(' '));
      }
      let note = noteParts.join(' + ');
      const balanceLine = formatBalanceLine(delivery);
      if (balanceLine) {
        note = note
          ? `${note}\nBalance: ${balanceLine}`
          : `Balance: ${balanceLine}`;
      }

      const row = worksheet.addRow([
        delivery.customer_name || '', // A: Customer Name
        'Geebung Appliances',         // B: Pick Up Location — always the depot
        suburb,         // C: CITY NAME (suburb)
        unitNumber,     // D: Building/House Number
        streetName,     // E: Street Name
        state,          // F: State/Region
        'AU (Australia)', // G: Country
        'Yellow',       // H: Color
        phone,          // I: Phone
        note,           // J: Note
        '', '', ''      // K, L, M: blank
      ]);

      row.height = 101.25;
      for (let c = 1; c <= 13; c++) {
        const cell = row.getCell(c);
        cell.font = { size: 20, color: { argb: 'FF000000' }, name: 'Calibri' };
        cell.alignment = { wrapText: true, vertical: 'middle' };
      }
    }

    const buffer = await workbook.xlsx.writeBuffer();
    return { buffer };
  }
}

// ============================================================================
// API ENDPOINTS
// ============================================================================

const zohoBooks = new ZohoBooksAPI();
const labelGenerator = new DeliveryLabelGenerator();
const companyExporter = new DeliveryCompanyExporter();

// Root endpoint - serve dashboard
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Stream the .xlsx directly so the file never has to survive between
// invocations on Vercel. Empty days return JSON; the dashboard branches
// on Content-Type.
async function streamLabels(res, deliveries, downloadFilename, emptyMessage) {
  if (deliveries.length === 0) {
    return res.json({ success: true, message: emptyMessage, count: 0 });
  }

  const detailed = (await Promise.all(
    deliveries.map(inv => zohoBooks.getInvoiceDetails(inv.invoice_id))
  )).filter(d => d !== null);
  const enriched = await zohoBooks.enrichDeliveriesWithCustomerData(detailed);

  const { buffer } = await labelGenerator.generateLabels(enriched);

  res.set({
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': `attachment; filename="${downloadFilename}"`,
    'X-Delivery-Count': String(enriched.length),
    'X-Delivery-Filename': downloadFilename,
    'Access-Control-Expose-Headers': 'X-Delivery-Count, X-Delivery-Filename',
  });
  res.send(Buffer.from(buffer));
}

// Generate labels for the next delivery day.
app.get('/api/generate-labels', async (req, res) => {
  try {
    console.log('Fetching next delivery day\'s deliveries from Zoho Books...');
    const invoices = await zohoBooks.getNextDeliveryDayDeliveries();
    const filename = `${format(getNextDeliveryDate(), 'yyyy-MM-dd')}.xlsx`;
    await streamLabels(res, invoices, filename, 'No deliveries scheduled for the next delivery day');
  } catch (error) {
    console.error('Label generation error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Generate labels for TODAY (alternative endpoint)
app.get('/api/generate-labels-today', async (req, res) => {
  try {
    console.log('Fetching today\'s deliveries from Zoho Books...');
    const invoices = await zohoBooks.getTodayDeliveries();
    const filename = `${format(new Date(), 'yyyy-MM-dd')}-deliveries.xlsx`;
    await streamLabels(res, invoices, filename, 'No deliveries scheduled for today');
  } catch (error) {
    console.error('Label generation error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Build the courier-company spreadsheet (third-party template) and stream it.
async function streamCompanyExport(res, deliveries, downloadFilename, emptyMessage) {
  if (deliveries.length === 0) {
    return res.json({ success: true, message: emptyMessage, count: 0 });
  }
  const detailed = (await Promise.all(
    deliveries.map(inv => zohoBooks.getInvoiceDetails(inv.invoice_id))
  )).filter(d => d !== null);
  const enriched = await zohoBooks.enrichDeliveriesWithCustomerData(detailed);
  const { buffer } = await companyExporter.generate(enriched);
  res.set({
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': `attachment; filename="${downloadFilename}"`,
    'X-Delivery-Count': String(enriched.length),
    'X-Delivery-Filename': downloadFilename,
    'Access-Control-Expose-Headers': 'X-Delivery-Count, X-Delivery-Filename',
  });
  res.send(Buffer.from(buffer));
}

// Courier company export — next delivery day
app.get('/api/generate-company-export', async (req, res) => {
  try {
    const invoices = await zohoBooks.getNextDeliveryDayDeliveries();
    const filename = `courier-${format(getNextDeliveryDate(), 'yyyy-MM-dd')}.xlsx`;
    await streamCompanyExport(res, invoices, filename, 'No deliveries scheduled for the next delivery day');
  } catch (error) {
    console.error('Company export error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Courier company export — today
app.get('/api/generate-company-export-today', async (req, res) => {
  try {
    const invoices = await zohoBooks.getTodayDeliveries();
    const filename = `courier-${format(new Date(), 'yyyy-MM-dd')}.xlsx`;
    await streamCompanyExport(res, invoices, filename, 'No deliveries scheduled for today');
  } catch (error) {
    console.error('Company export error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// TBD backlog — orders where the customer doesn't know the date yet, so
// staff can follow up and assign a real delivery/pickup date. Returns JSON;
// the dashboard renders it as a to-do list.
app.get('/api/tbd-deliveries', async (req, res) => {
  try {
    const invoices = await zohoBooks.getTBDDeliveries();
    const enriched = await zohoBooks.enrichDeliveriesWithCustomerData(invoices);

    const orders = enriched.map(inv => ({
      invoice_id: inv.invoice_id,
      invoice_number: inv.invoice_number,
      customer_name: inv.customer_name,
      phone: inv.phone || inv.mobile || inv.customer_phone || '',
      type: (() => {
        const t = (inv.cf_delivery_pick_up_1 || '').toLowerCase();
        if (t.includes('pick')) return 'Pickup';
        if (t.includes('deliver')) return 'Delivery';
        return 'Unspecified';
      })(),
      date: inv.date,
      balance: Number(inv.balance ?? 0),
      total: Number(inv.total ?? 0),
      sold_tag_url: `/sold-tag?invoice=${inv.invoice_id}`,
    }));

    res.json({ success: true, count: orders.length, orders });
  } catch (error) {
    console.error('TBD backlog error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Download generated file
app.get('/download/:filename', (req, res) => {
  const outputDir = process.env.VERCEL ? '/tmp' : path.join(__dirname, 'output');
  const filepath = path.join(outputDir, req.params.filename);
  
  if (!fs.existsSync(filepath)) {
    return res.status(404).json({ error: 'File not found' });
  }

  res.download(filepath);
});

// List recent label files
app.get('/api/files', (req, res) => {
  const outputDir = process.env.VERCEL ? '/tmp' : path.join(__dirname, 'output');
  
  if (!fs.existsSync(outputDir)) {
    return res.json({ files: [] });
  }

  const files = fs.readdirSync(outputDir)
    .filter(f => f.endsWith('.xlsx'))
    .map(f => ({
      name: f,
      downloadUrl: `/download/${f}`,
      createdAt: fs.statSync(path.join(outputDir, f)).mtime
    }))
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 10); // Last 10 files

  res.json({ files });
});

// Debug endpoint - dump raw contact record so we can verify field shape.
// Usage: /api/debug/customer/<customer_id>  OR  /api/debug/customer-by-name/<name>
app.get('/api/debug/customer/:id', async (req, res) => {
  try {
    const response = await axios.get(`${zohoBooks.baseUrl}/contacts/${req.params.id}`, {
      headers: await zohoBooks.getHeaders(),
      params: { organization_id: zohoBooks.organizationId }
    });
    res.json(response.data);
  } catch (error) {
    res.status(500).json({ error: error.message, details: error.response?.data });
  }
});

app.get('/api/debug/customer-by-invoice/:invoiceId', async (req, res) => {
  try {
    const invDetails = await zohoBooks.getInvoiceDetails(req.params.invoiceId);
    if (!invDetails) return res.status(404).json({ error: 'Invoice not found' });
    const customerResp = await axios.get(`${zohoBooks.baseUrl}/contacts/${invDetails.customer_id}`, {
      headers: await zohoBooks.getHeaders(),
      params: { organization_id: zohoBooks.organizationId }
    });
    res.json({
      customer_id: invDetails.customer_id,
      customer_name: invDetails.customer_name,
      invoice_billing_address: invDetails.billing_address,
      invoice_shipping_address: invDetails.shipping_address,
      contact_response_keys: Object.keys(customerResp.data.contact || {}),
      contact_billing_address: customerResp.data.contact?.billing_address,
      contact_shipping_address: customerResp.data.contact?.shipping_address,
      contact_addresses: customerResp.data.contact?.addresses,
      contact_contact_persons: customerResp.data.contact?.contact_persons,
      contact_phone: customerResp.data.contact?.phone,
      contact_mobile: customerResp.data.contact?.mobile,
    });
  } catch (error) {
    res.status(500).json({ error: error.message, details: error.response?.data });
  }
});

// Debug endpoint - show raw invoice data
app.get('/api/debug/invoices', async (req, res) => {
  try {
    const response = await axios.get(`${zohoBooks.baseUrl}/invoices`, {
      headers: await zohoBooks.getHeaders(),
      params: {
        organization_id: zohoBooks.organizationId,
        sort_column: 'customer_name',
        sort_order: 'A',
        page: 1,
        per_page: 10
      }
    });

    const invoices = response.data.invoices || [];
    const nextDeliveryDate = format(getNextDeliveryDate(), 'yyyy-MM-dd');
    
    res.json({
      nextDeliveryDate,
      today: format(new Date(), 'yyyy-MM-dd'),
      totalInvoices: invoices.length,
      invoices: invoices.map(inv => ({
        invoiceNumber: inv.invoice_number,
        customer: inv.customer_name,
        cf_delivery_date: inv.cf_delivery_date,
        cf_delivery_date_unformatted: inv.cf_delivery_date_unformatted,
        cf_delivery_pick_up_1: inv.cf_delivery_pick_up_1,
        status: inv.status
      }))
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Health check
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// ============================================================================
// SOLD TAG FORM - Simple form for staff to enter invoice ID
// ============================================================================

app.get('/sold-tag-form', (req, res) => {
  res.send(`
    <!DOCTYPE html>
    <html>
    <head>
      <title>SOLD Tag Generator</title>
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <style>
        * {
          margin: 0;
          padding: 0;
          box-sizing: border-box;
        }
        
        body {
          font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
          background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
          min-height: 100vh;
          display: flex;
          align-items: center;
          justify-content: center;
          padding: 20px;
        }
        
        .container {
          background: white;
          border-radius: 20px;
          box-shadow: 0 20px 60px rgba(0,0,0,0.3);
          max-width: 500px;
          width: 100%;
          padding: 40px;
        }
        
        h1 {
          font-size: 28px;
          margin-bottom: 10px;
          color: #1a202c;
        }
        
        .subtitle {
          color: #718096;
          margin-bottom: 30px;
          font-size: 14px;
        }
        
        .form-group {
          margin-bottom: 20px;
        }
        
        label {
          display: block;
          font-weight: 600;
          margin-bottom: 8px;
          color: #2d3748;
        }
        
        input {
          width: 100%;
          padding: 12px 16px;
          border: 2px solid #e2e8f0;
          border-radius: 8px;
          font-size: 16px;
          transition: border-color 0.2s;
        }
        
        input:focus {
          outline: none;
          border-color: #667eea;
        }
        
        .btn {
          background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
          color: white;
          border: none;
          padding: 16px 32px;
          border-radius: 12px;
          font-size: 16px;
          font-weight: 600;
          cursor: pointer;
          width: 100%;
          transition: transform 0.2s, box-shadow 0.2s;
        }
        
        .btn:hover {
          transform: translateY(-2px);
          box-shadow: 0 10px 20px rgba(102, 126, 234, 0.4);
        }
        
        .btn:active {
          transform: translateY(0);
        }
        
        .help-text {
          margin-top: 30px;
          padding: 20px;
          background: #f7fafc;
          border-radius: 12px;
          font-size: 14px;
          color: #4a5568;
          line-height: 1.6;
        }
        
        .help-text strong {
          color: #2d3748;
          display: block;
          margin-bottom: 8px;
        }
        
        .example {
          font-family: 'Courier New', monospace;
          background: white;
          padding: 8px;
          border-radius: 4px;
          margin-top: 8px;
          color: #667eea;
        }
      </style>
    </head>
    <body>
      <div class="container">
        <h1>🏷️ SOLD Tag Generator</h1>
        <p class="subtitle">Enter Zoho Books invoice ID to generate tag</p>
        
        <form onsubmit="generateTag(event)">
          <div class="form-group">
            <label for="invoiceId">Invoice ID</label>
            <input 
              type="text" 
              id="invoiceId" 
              name="invoiceId" 
              placeholder="e.g., 987654321"
              required
              autofocus
            >
          </div>
          
          <button type="submit" class="btn">
            Generate SOLD Tag
          </button>
        </form>
        
        <div class="help-text">
          <strong>How to find Invoice ID:</strong>
          1. Open invoice in Zoho Books<br>
          2. Look at the URL in your browser<br>
          3. Copy the last number from the URL
          
          <div class="example">
            books.zoho.com/app/123/invoices/<strong>987654321</strong>
          </div>
        </div>
      </div>
      
      <script>
        function generateTag(event) {
          event.preventDefault();
          const invoiceId = document.getElementById('invoiceId').value.trim();
          
          if (invoiceId) {
            // Open in new window
            window.open('/sold-tag?invoice=' + invoiceId, '_blank');
            
            // Clear input for next use
            document.getElementById('invoiceId').value = '';
          }
        }
      </script>
    </body>
    </html>
  `);
});

// ============================================================================
// End of SOLD TAG FORM code
// ============================================================================

// ============================================================================
// SOLD TAG GENERATOR - Add this code to server.js
// ============================================================================

// Display SOLD tag in browser (ready to print)
app.get('/sold-tag', async (req, res) => {
  try {
    const invoiceId = req.query.invoice;
    
    if (!invoiceId) {
      return res.send(`
        <html>
          <body style="font-family: Arial; padding: 40px;">
            <h2>❌ Missing Invoice ID</h2>
            <p>Please open this from Zoho Books with an invoice ID</p>
            <p><strong>Example:</strong> /sold-tag?invoice=123456789</p>
          </body>
        </html>
      `);
    }
    
    console.log(`Generating SOLD tag for invoice: ${invoiceId}`);
    
    // Get invoice details from Zoho
    const invoice = await zohoBooks.getInvoiceDetails(invoiceId);
    
    if (!invoice) {
      return res.status(404).send(`
        <html>
          <body style="font-family: Arial; padding: 40px;">
            <h2>❌ Invoice not found</h2>
            <p>Invoice ID: ${invoiceId}</p>
            <p>Check your Zoho Books access token and invoice ID</p>
          </body>
        </html>
      `);
    }
    
    // Extract data
    const suburb = invoice.shipping_address?.city || invoice.billing_address?.city || '';
    
    // Get custom fields
    const customFields = invoice.custom_fields || [];
    
    // DEBUG: Log custom fields
    console.log(`\n=== INVOICE ${invoiceId} ===`);
    console.log('Custom fields:', customFields.map(f => ({ label: f.label, value: f.value })));
    
    // Get delivery date from custom field "Delivery Pickup Date"
    const deliveryDateField = customFields.find(f => 
      f.label?.toLowerCase().includes('delivery') && f.label?.toLowerCase().includes('date')
    )?.value || '';
    
    let deliveryDate = '';
    if (deliveryDateField) {
      // Parse delivery date (could be "2026-04-02" or "02/04/2026")
      if (deliveryDateField.includes('-')) {
        // ISO format: YYYY-MM-DD
        const dateStr = String(deliveryDateField).split('T')[0];
        const [year, month, day] = dateStr.split('-');
        deliveryDate = `${day}/${month}/${year}`;
      } else if (deliveryDateField.includes('/')) {
        // Already in DD/MM/YYYY format
        deliveryDate = String(deliveryDateField);
      } else {
        // Try parsing as timestamp
        const parsed = new Date(deliveryDateField);
        if (!isNaN(parsed.getTime())) {
          deliveryDate = format(parsed, 'dd/MM/yyyy');
        }
      }
    }
    // Fallback to today's date if no delivery date found
    if (!deliveryDate) {
      console.log('⚠️  No delivery date found, using today');
      deliveryDate = format(new Date(), 'dd/MM/yyyy');
    } else {
      console.log(`✓ Delivery date parsed: ${deliveryDate} (from: ${deliveryDateField})`);
    }
    
    // Get custom fields and convert true/false to YES/NO
    const getCustomField = (label) => {
      const field = customFields.find(f => 
        f.label?.toLowerCase().includes(label.toLowerCase())
      );
      const value = field?.value;
      
      // Convert boolean values to YES/NO
      if (value === true || value === 'true') return 'YES';
      if (value === false || value === 'false') return 'NO';
      
      return value || '';
    };
    
    const removalRequired = getCustomField('removal');
    const comboUnit = getCustomField('combo');
    const stairsAccess = getCustomField('stairs');
    const onlineOrder = getCustomField('online') || getCustomField('shopify') || '';

    // Delivery vs Pickup — key off the dropdown VALUE (not label) so we don't
    // collide with the "Delivery Pickup Date" field, which also contains "pick".
    const deliveryTypeRaw = customFields.find(f => {
      const label = (f.label || '').toLowerCase();
      const value = String(f.value || '').toLowerCase().trim();
      return !label.includes('date') &&
        (value === 'delivery' || value === 'pickup' || value === 'pick up');
    })?.value || '';
    const isPickup = String(deliveryTypeRaw).toLowerCase().replace(/\s/g, '') === 'pickup';

    // TBD — customer doesn't know the date yet. Flagged via a "TBD" toggle
    // (checkbox custom field) or by typing TBD into the delivery date field.
    const isTBD = String(deliveryDateField).trim().toLowerCase() === 'tbd' ||
      getCustomField('tbd') === 'YES';
    if (isTBD) {
      deliveryDate = 'TBD';
    }

    // When it's a pickup, staff don't need an address — print PICK UP instead.
    const suburbDisplay = isPickup ? 'PICK UP' : suburb;
    
    // Build one SOLD tag per physical appliance. Anything that isn't a real
    // appliance (services, fees, removals, marketing) is skipped so the
    // staff never accidentally tag a "Card Fee" or "Removal" line.
    // The fridge warning is decided per-item, so a mixed order with a
    // fridge and a washer prints one fridge tag (with warning) and one
    // normal tag (without).
    const items = invoice.invoice_items || invoice.line_items || [];
    const tagItems = [];
    for (const item of items) {
      const name = (item.name || '').trim();
      const description = (item.description || '').trim();
      if ((name && isPaymentLine(name)) || (description && isPaymentLine(description))) continue;
      if (isServiceLine(name) || isServiceLine(description)) continue;
      // Positive appliance check — fees, deposits, gift cards, etc. that
      // sneak past the blacklists get filtered out here.
      if (!isApplianceItem(item)) continue;

      const displayName = compactBrand(name || description.split('\n')[0]);
      if (!displayName) continue;

      const fridge = isFridgeItem(item);
      const qty = Math.max(1, parseInt(item.quantity, 10) || 1);
      for (let i = 0; i < qty; i++) {
        tagItems.push({ isFridge: fridge, displayName });
      }
    }
    // Defensive fallback: if we couldn't identify any physical appliance,
    // still print one blank tag so the user gets something rather than nothing.
    if (tagItems.length === 0) {
      tagItems.push({ isFridge: false, displayName: '' });
    }

    // Outstanding balance — shown under the invoice number so staff know
    // at a glance if the customer still owes money on delivery.
    const balanceAmount = Number(invoice.balance ?? 0);
    const currencySymbol = invoice.currency_symbol || '$';
    const balanceText = `${currencySymbol}${balanceAmount.toFixed(2)}`;
    const balanceUnpaid = balanceAmount > 0;
    
    // Generate HTML page (print-ready)
    const html = `
      <!DOCTYPE html>
      <html>
      <head>
        <title>SOLD Tag - ${invoice.invoice_number}</title>
        <meta charset="UTF-8">
        <style>
          @page {
            size: A4 portrait;
            margin: 0;
          }

          * {
            box-sizing: border-box;
          }

          body {
            font-family: Arial, sans-serif;
            margin: 0;
            padding: 20px;
            background: #e5e5e5;
          }

          .tag {
            position: relative;
            width: 186mm;
            height: 273mm;
            padding: 14mm 14mm;
            margin: 12mm auto;
            background: white;
            border: 4px solid #FF0000;
            display: flex;
            flex-direction: column;
            overflow: hidden;
            page-break-after: always;
            page-break-inside: avoid;
            break-after: page;
            break-inside: avoid;
          }

          .invoice-meta {
            position: absolute;
            top: 8mm;
            right: 10mm;
            text-align: right;
          }

          .invoice-number {
            font-size: 16pt;
            font-weight: bold;
            color: #1a202c;
            letter-spacing: 1px;
          }

          .invoice-balance {
            margin-top: 2mm;
            font-size: 14pt;
            font-weight: bold;
          }

          .invoice-balance.unpaid {
            color: #c53030;
          }

          .invoice-balance.paid {
            color: #2f855a;
          }

          .tag:last-of-type {
            page-break-after: auto;
            break-after: auto;
            margin-bottom: 0;
          }

          .tag-header {
            text-align: center;
          }

          .tag-main {
            flex: 1;
            display: flex;
            flex-direction: column;
            justify-content: center;
          }

          .tag-footer {
            min-height: 0;
          }

          .take-photo {
            font-size: 16pt;
            font-weight: bold;
            text-align: center;
            margin-bottom: 6mm;
            color: #FF0000;
            letter-spacing: 2px;
          }

          .item-name {
            font-size: 22pt;
            font-weight: bold;
            text-align: center;
            margin-bottom: 8mm;
            color: #1a202c;
            word-break: break-word;
            line-height: 1.2;
          }

          h1 {
            text-align: center;
            font-size: 110pt;
            margin: 0 0 6mm 0;
            font-weight: 900;
            letter-spacing: 12px;
            color: #FF0000;
            line-height: 1;
          }

          .field {
            font-size: 24pt;
            font-weight: bold;
            margin: 3mm 0;
            display: flex;
            align-items: baseline;
          }

          .field-label {
            min-width: 70mm;
          }

          .field-line {
            flex: 1;
            border-bottom: 3px solid #000;
            margin-left: 5mm;
            height: 8mm;
            position: relative;
          }

          .field-value {
            position: absolute;
            left: 3mm;
            top: -2mm;
            font-weight: normal;
            font-size: 20pt;
          }

          .warning {
            margin-top: 5mm;
            padding: 5mm 6mm;
            border: 3px solid #000;
            font-size: 14pt;
            line-height: 1.5;
            text-align: left;
            font-weight: 500;
          }

          .warning-title {
            font-weight: bold;
            font-size: 15pt;
            margin-bottom: 4mm;
          }

          .highlight {
            font-weight: bold;
            text-decoration: underline;
          }

          @media screen {
            body {
              transform-origin: top center;
            }
          }

          @media print {
            html, body {
              margin: 0;
              padding: 0;
              background: white;
              width: 210mm;
            }

            .no-print {
              display: none !important;
            }

            .tag {
              width: 186mm;
              height: 273mm;
              margin: 12mm auto;
              padding: 14mm 14mm;
              border: 4px solid #FF0000;
              overflow: hidden;
              page-break-after: always;
              page-break-inside: avoid;
              break-after: page;
              break-inside: avoid;
            }

            .tag:last-of-type {
              page-break-after: auto;
              break-after: auto;
            }
          }
          
          .print-button {
            position: fixed;
            top: 20px;
            right: 20px;
            padding: 15px 30px;
            background: #667eea;
            color: white;
            border: none;
            border-radius: 8px;
            font-size: 16px;
            cursor: pointer;
            font-weight: bold;
            box-shadow: 0 4px 6px rgba(0,0,0,0.1);
            z-index: 1000;
          }
          
          .print-button:hover {
            background: #5568d3;
            transform: translateY(-2px);
            box-shadow: 0 6px 8px rgba(0,0,0,0.15);
          }
          
          .print-button:active {
            transform: translateY(0);
          }
        </style>
      </head>
      <body>
        <button class="print-button no-print" onclick="window.print()">
          🖨️ Print Tag
        </button>
        
        ${tagItems.map(t => `
        <div class="tag">
          <div class="invoice-meta">
            <div class="invoice-number">#${invoice.invoice_number || ''}</div>
            <div class="invoice-balance ${balanceUnpaid ? 'unpaid' : 'paid'}">
              ${balanceUnpaid ? `Balance: ${balanceText}` : `Paid (${balanceText})`}
            </div>
          </div>
          <div class="tag-header">
            <div class="take-photo">Take Photo</div>
            ${t.displayName ? `<div class="item-name">${t.displayName}</div>` : ''}
          </div>

          <div class="tag-main">
            <h1>SOLD</h1>

            <div class="field">
              <div class="field-label">${isPickup ? 'COLLECTION' : 'SUBURB'}</div>
              <div class="field-line">
                <div class="field-value">${suburbDisplay}</div>
              </div>
            </div>

            <div class="field">
              <div class="field-label">DATE</div>
              <div class="field-line">
                <div class="field-value">${deliveryDate}</div>
              </div>
            </div>

            <div class="field">
              <div class="field-label">REMOVAL</div>
              <div class="field-line">
                <div class="field-value">${removalRequired}</div>
              </div>
            </div>

            <div class="field">
              <div class="field-label">COMBO</div>
              <div class="field-line">
                <div class="field-value">${comboUnit}</div>
              </div>
            </div>

            <div class="field">
              <div class="field-label">STAIRS</div>
              <div class="field-line">
                <div class="field-value">${stairsAccess}</div>
              </div>
            </div>

            <div class="field">
              <div class="field-label">ONLINE ORDER</div>
              <div class="field-line">
                <div class="field-value">${onlineOrder}</div>
              </div>
            </div>
          </div>

          <div class="tag-footer">
            ${t.isFridge ? `
            <div class="warning">
              <div>Please <span class="highlight">Leave Switched Off For 3-4 Hours After Transportation.</span></div>
              <div style="margin-top: 10px;">Please Use <span class="highlight">Surge Protection</span> And <span class="highlight">Allow Up To 24 Hours</span> To Reach Optimum Chilling Temperature Before Putting Food Inside.</div>
            </div>
            ` : ''}
          </div>
        </div>
        `).join('')}
      </body>
      </html>
    `;
    
    res.send(html);
    
  } catch (error) {
    console.error('SOLD tag error:', error);
    res.status(500).send(`
      <html>
        <body style="font-family: Arial; padding: 40px;">
          <h2>❌ Error generating tag</h2>
          <p><strong>Error:</strong> ${error.message}</p>
          <p>Check server logs for details</p>
        </body>
      </html>
    `);
  }
});

// ============================================================================
// End of SOLD TAG code
// ============================================================================

// ============================================================================
// SETUP API ENDPOINTS
// ============================================================================

// Check if credentials are configured
app.get('/api/setup/status', (req, res) => {
  const hasCredentials = credentialsManager.hasCompleteCredentials();
  res.json({
    configured: hasCredentials,
    credentials: hasCredentials ? {
      organizationId: credentialsManager.credentials.organizationId || process.env.ZOHO_ORGANIZATION_ID,
    } : {}
  });
});

// Save credentials from setup form
app.post('/api/setup/save', (req, res) => {
  try {
    const { organizationId, accessToken, clientId, clientSecret, refreshToken } = req.body;

    if (!organizationId || !accessToken || !clientId || !clientSecret) {
      return res.status(400).json({
        success: false,
        message: 'Missing required credentials. Please fill in all fields.'
      });
    }

    // Save credentials
    const newCreds = {
      organizationId,
      accessToken,
      clientId,
      clientSecret,
      refreshToken: refreshToken || null
    };

    const saved = credentialsManager.saveCredentials(newCreds);

    if (saved) {
      // Update token manager with new credentials
      tokenManager.organizationId = organizationId;
      tokenManager.accessToken = accessToken;
      tokenManager.clientId = clientId;
      tokenManager.clientSecret = clientSecret;
      tokenManager.refreshToken = refreshToken || null;

      // Restart auto-refresh with new credentials
      if (tokenManager.refreshInterval) {
        clearInterval(tokenManager.refreshInterval);
      }
      if (accessToken && clientId && clientSecret) {
        tokenManager.startAutoRefresh();
      }

      console.log('✓ Credentials updated and saved');
      return res.json({
        success: true,
        message: 'Credentials saved successfully! Auto-refresh enabled.'
      });
    } else {
      return res.status(500).json({
        success: false,
        message: 'Failed to save credentials'
      });
    }
  } catch (error) {
    console.error('Setup error:', error.message);
    res.status(500).json({
      success: false,
      message: 'Error saving credentials'
    });
  }
});

// ============================================================================
// SERVER START
// ============================================================================

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`
╔════════════════════════════════════════════════════════════╗
║     DELIVERY LABEL GENERATOR - RUNNING ON PORT ${PORT}       ║
╚════════════════════════════════════════════════════════════╝

Dashboard: http://localhost:${PORT}
API Docs:  http://localhost:${PORT}/api/health
  `);
});
