import http from 'node:http';

const API_BASE = process.env.UPSTREAM_API_BASE || 'https://test.ooobs.ru/api/v3';
const API_TOKEN = process.env.UPSTREAM_API_TOKEN;
const PORT = Number(process.env.PORT || 3000);

if (!API_TOKEN) {
  console.error('Missing UPSTREAM_API_TOKEN environment variable');
  process.exit(1);
}

async function fetchAll(source) {
  const all = [];
  let page = 1;
  let totalPages = 1;
  do {
    const url = new URL(`${API_BASE}/${source}`);
    url.searchParams.set('page', String(page));
    const response = await fetch(url, {
      headers: { 'X-Auth-Token': API_TOKEN, 'Accept': 'application/json' },
      signal: AbortSignal.timeout(30000)
    });
    if (!response.ok) throw new Error(`${source} page ${page}: upstream HTTP ${response.status}`);
    const body = await response.json();
    if (!Array.isArray(body.items)) throw new Error(`${source} page ${page}: response.items is not an array`);
    all.push(...body.items);
    totalPages = Number(body.total_pages) || 1;
    if (page >= totalPages) break;
    page += 1;
  } while (true);
  return all;
}

function normalizePhone(value) {
  if (value == null) return null;
  let digits = String(value).replace(/\D/g, '');
  if (digits.length === 10) digits = `7${digits}`;
  else if (digits.length === 11 && digits[0] === '8') digits = `7${digits.slice(1)}`;
  else if (digits.length !== 11 || digits[0] !== '7') return null;
  // Russian national mobile/fixed numbers have a 10-digit national part.
  if (!/^7\d{10}$/.test(digits)) return null;
  return `+${digits}`;
}

function normalizeEmail(value) {
  if (value == null) return null;
  const email = String(value).trim().toLowerCase();
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return email;
}

function asArray(value) {
  if (Array.isArray(value)) return value;
  return value == null || value === '' ? [] : [value];
}

function parseDate(value) {
  if (!value) return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

class DSU {
  constructor(n) { this.parent = Array.from({ length: n }, (_, i) => i); this.size = Array(n).fill(1); }
  find(x) { while (this.parent[x] !== x) { this.parent[x] = this.parent[this.parent[x]]; x = this.parent[x]; } return x; }
  union(a, b) {
    a = this.find(a); b = this.find(b);
    if (a === b) return;
    if (this.size[a] < this.size[b]) [a, b] = [b, a];
    this.parent[b] = a; this.size[a] += this.size[b];
  }
}

function transform(crmRows, erpRows) {
  let recordsDropped = 0;
  const records = [];

  for (const row of crmRows) {
    if (String(row.status || '').trim().toLowerCase() === 'spam') { recordsDropped++; continue; }
    const phones = [...new Set([normalizePhone(row.phone)].filter(Boolean))];
    const emails = [...new Set([normalizeEmail(row.email)].filter(Boolean))];
    if (!phones.length && !emails.length) { recordsDropped++; continue; }
    records.push({ name: row.name || '', phones, emails, amount: Number(row.amount) || 0,
      timestamp: parseDate(row.updated_at), source: 'crm' });
  }

  for (const row of erpRows) {
    const contacts = row.contacts || {};
    const phones = [...new Set(asArray(contacts.phones).map(normalizePhone).filter(Boolean))];
    const emails = [...new Set(asArray(contacts.emails).map(normalizeEmail).filter(Boolean))];
    if (!phones.length && !emails.length) { recordsDropped++; continue; }
    records.push({ name: row.full_name || '', phones, emails, amount: Number(row.balance) || 0,
      timestamp: parseDate(row.changed), source: 'erp' });
  }

  // A contact present in 3+ distinct source records is treated as a shared/service contact.
  const phoneOwners = new Map();
  const emailOwners = new Map();
  records.forEach((r, i) => {
    for (const p of r.phones) { if (!phoneOwners.has(p)) phoneOwners.set(p, new Set()); phoneOwners.get(p).add(i); }
    for (const e of r.emails) { if (!emailOwners.has(e)) emailOwners.set(e, new Set()); emailOwners.get(e).add(i); }
  });
  const sharedPhones = new Set([...phoneOwners].filter(([, owners]) => owners.size >= 3).map(([v]) => v));
  const sharedEmails = new Set([...emailOwners].filter(([, owners]) => owners.size >= 3).map(([v]) => v));

  for (const r of records) {
    r.phones = r.phones.filter(v => !sharedPhones.has(v));
    r.emails = r.emails.filter(v => !sharedEmails.has(v));
  }

  // Shared contacts do not participate in matching. Union-find gives transitive components.
  const dsu = new DSU(records.length);
  const seen = new Map();
  records.forEach((r, i) => {
    for (const contact of [...r.phones.map(v => `p:${v}`), ...r.emails.map(v => `e:${v}`)]) {
      if (seen.has(contact)) dsu.union(i, seen.get(contact));
      else seen.set(contact, i);
    }
  });

  const groups = new Map();
  records.forEach((r, i) => {
    const root = dsu.find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(r);
  });

  const clients = [...groups.values()].map(group => {
    const newest = [...group].sort((a, b) => b.timestamp - a.timestamp)[0];
    return {
      name: newest?.name || '',
      phones: [...new Set(group.flatMap(r => r.phones))].sort(),
      emails: [...new Set(group.flatMap(r => r.emails))].sort(),
      amount: group.reduce((sum, r) => sum + r.amount, 0),
      sources: ['crm', 'erp'].filter(source => group.some(r => r.source === source))
    };
  }).sort((a, b) => a.name.localeCompare(b.name, 'ru'));

  return {
    clients,
    stats: {
      crm_fetched: crmRows.length,
      erp_fetched: erpRows.length,
      records_dropped: recordsDropped,
      duplicates_merged: records.length - clients.length,
      unique_clients: clients.length
    }
  };
}

const server = http.createServer(async (req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ ok: true }));
  }
  if (req.method !== 'GET' || (req.url !== '/' && !req.url.startsWith('/clients'))) {
    res.writeHead(404, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Not found' }));
  }
  try {
    const [crm, erp] = await Promise.all([fetchAll('crm'), fetchAll('erp')]);
    const result = transform(crm, erp);
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(result));
  } catch (error) {
    console.error(error);
    res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Failed to build client list', details: error.message }));
  }
});

server.listen(PORT, () => console.log(`CRM/ERP merge API listening on ${PORT}`));
