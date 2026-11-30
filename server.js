import http from 'node:http';

const API_BASE = process.env.UPSTREAM_API_BASE || 'https://test.ooobs.ru/api/v3';
const API_TOKEN = process.env.UPSTREAM_API_TOKEN;
const PORT = Number(process.env.PORT || 3000);
const MIN_CLIENT_AMOUNT = 200;
const SHARED_CONTACT_MIN_RECORDS = 3;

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
      headers: {
        'X-Auth-Token': API_TOKEN,
        Accept: 'application/json'
      },
      signal: AbortSignal.timeout(30000)
    });

    if (!response.ok) {
      throw new Error(`${source} page ${page}: upstream HTTP ${response.status}`);
    }

    const body = await response.json();
    if (!Array.isArray(body.items)) {
      throw new Error(`${source} page ${page}: response.items is not an array`);
    }

    all.push(...body.items);
    totalPages = Number(body.total_pages);
    if (!Number.isInteger(totalPages) || totalPages < 1) totalPages = 1;
    page += 1;
  } while (page <= totalPages);

  return all;
}

function normalizePhone(value) {
  if (value == null) return null;
  let digits = String(value).replace(/\D/g, '');

  if (digits.length === 10) digits = `7${digits}`;
  else if (digits.length === 11 && digits[0] === '8') digits = `7${digits.slice(1)}`;

  return /^7\d{10}$/.test(digits) ? `+${digits}` : null;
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

function toAmount(value) {
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : 0;
}

function parseDate(value) {
  if (!value) return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

class DSU {
  constructor(size) {
    this.parent = Array.from({ length: size }, (_, index) => index);
    this.size = Array(size).fill(1);
  }

  find(value) {
    while (this.parent[value] !== value) {
      this.parent[value] = this.parent[this.parent[value]];
      value = this.parent[value];
    }
    return value;
  }

  union(left, right) {
    left = this.find(left);
    right = this.find(right);
    if (left === right) return;
    if (this.size[left] < this.size[right]) [left, right] = [right, left];
    this.parent[right] = left;
    this.size[left] += this.size[right];
  }
}

function contactKeys(record) {
  return [
    ...record.phones.map(phone => `p:${phone}`),
    ...record.emails.map(email => `e:${email}`)
  ];
}

/*
 * A contact is not declared shared merely because it appears in three rows.
 * First, identify candidates with 3+ source-row occurrences. Then compare the
 * owners using OTHER contacts that are not themselves high-frequency candidates.
 * A candidate is shared only when those other identifiers separate its owners
 * into at least 3 components. This avoids treating repeated CRM/ERP rows for one
 * person as three different clients whenever other personal contacts link them.
 *
 * With no independent identifiers, the data cannot prove whether rows are one
 * person or several; in that ambiguous case we conservatively treat 3+ separate
 * rows as a shared contact rather than risk merging unrelated clients.
 */
function findSharedContacts(records) {
  const ownersByContact = new Map();

  records.forEach((record, index) => {
    for (const key of contactKeys(record)) {
      if (!ownersByContact.has(key)) ownersByContact.set(key, new Set());
      ownersByContact.get(key).add(index);
    }
  });

  const candidates = new Set(
    [...ownersByContact.entries()]
      .filter(([, owners]) => owners.size >= SHARED_CONTACT_MIN_RECORDS)
      .map(([key]) => key)
  );

  if (candidates.size === 0) return { phones: new Set(), emails: new Set() };

  // Build identity groups using only non-candidate contacts, never the contact
  // currently being tested or another high-frequency candidate.
  const supportDsu = new DSU(records.length);
  const firstOwner = new Map();

  records.forEach((record, index) => {
    for (const key of contactKeys(record)) {
      if (candidates.has(key)) continue;
      if (firstOwner.has(key)) supportDsu.union(index, firstOwner.get(key));
      else firstOwner.set(key, index);
    }
  });

  const sharedKeys = new Set();
  for (const key of candidates) {
    const owners = ownersByContact.get(key);
    const distinctClients = new Set([...owners].map(index => supportDsu.find(index)));
    if (distinctClients.size >= SHARED_CONTACT_MIN_RECORDS) sharedKeys.add(key);
  }

  return {
    phones: new Set([...sharedKeys].filter(key => key.startsWith('p:')).map(key => key.slice(2))),
    emails: new Set([...sharedKeys].filter(key => key.startsWith('e:')).map(key => key.slice(2)))
  };
}

function transform(crmRows, erpRows) {
  let recordsDropped = 0;
  const records = [];

  for (const row of crmRows) {
    if (String(row.status || '').trim().toLowerCase() === 'spam') {
      recordsDropped += 1;
      continue;
    }

    const phones = [...new Set([normalizePhone(row.phone)].filter(Boolean))];
    const emails = [...new Set([normalizeEmail(row.email)].filter(Boolean))];
    if (phones.length === 0 && emails.length === 0) {
      recordsDropped += 1;
      continue;
    }

    records.push({
      name: row.name || '',
      phones,
      emails,
      amount: toAmount(row.amount),
      timestamp: parseDate(row.updated_at),
      source: 'crm'
    });
  }

  for (const row of erpRows) {
    const contacts = row.contacts || {};
    const phones = [...new Set(asArray(contacts.phones).map(normalizePhone).filter(Boolean))];
    const emails = [...new Set(asArray(contacts.emails).map(normalizeEmail).filter(Boolean))];
    if (phones.length === 0 && emails.length === 0) {
      recordsDropped += 1;
      continue;
    }

    records.push({
      name: row.full_name || '',
      phones,
      emails,
      amount: toAmount(row.balance),
      timestamp: parseDate(row.changed),
      source: 'erp'
    });
  }

  const shared = findSharedContacts(records);
  for (const record of records) {
    record.phones = record.phones.filter(phone => !shared.phones.has(phone));
    record.emails = record.emails.filter(email => !shared.emails.has(email));
  }

  // Union-find by every remaining phone/email. This provides transitive merging.
  const mergeDsu = new DSU(records.length);
  const firstRecordByContact = new Map();
  records.forEach((record, index) => {
    for (const key of contactKeys(record)) {
      if (firstRecordByContact.has(key)) mergeDsu.union(index, firstRecordByContact.get(key));
      else firstRecordByContact.set(key, index);
    }
  });

  const groups = new Map();
  records.forEach((record, index) => {
    const root = mergeDsu.find(index);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(record);
  });

  // Count duplicate rows BEFORE the <200 report filter, as required by the task.
  const duplicatesMerged = records.length - groups.size;

  const mergedClients = [...groups.values()].map(group => {
    const newest = group.reduce((best, current) =>
      current.timestamp > best.timestamp ? current : best, group[0]);

    return {
      name: newest?.name || '',
      phones: [...new Set(group.flatMap(record => record.phones))].sort(),
      emails: [...new Set(group.flatMap(record => record.emails))].sort(),
      amount: group.reduce((sum, record) => sum + record.amount, 0),
      sources: ['crm', 'erp'].filter(source => group.some(record => record.source === source))
    };
  });

  // The client's "small items" rule applies AFTER merging and summing.
  const clients = mergedClients
    .filter(client => client.amount >= MIN_CLIENT_AMOUNT)
    .sort((a, b) => a.name.localeCompare(b.name, 'ru'));

  return {
    clients,
    stats: {
      crm_fetched: crmRows.length,
      erp_fetched: erpRows.length,
      records_dropped: recordsDropped,
      duplicates_merged: duplicatesMerged,
      unique_clients: clients.length
    }
  };
}

const server = http.createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;

  if (req.method === 'GET' && pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (req.method !== 'GET' || (pathname !== '/' && pathname !== '/clients')) {
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Not found' }));
    return;
  }

  try {
    const [crmRows, erpRows] = await Promise.all([fetchAll('crm'), fetchAll('erp')]);
    const result = transform(crmRows, erpRows);
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store'
    });
    res.end(JSON.stringify(result));
  } catch (error) {
    console.error(error);
    res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Failed to build client list' }));
  }
});

server.listen(PORT, () => {
  console.log(`CRM/ERP merge API listening on ${PORT}`);
});
