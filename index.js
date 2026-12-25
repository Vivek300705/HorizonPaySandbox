import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";

const SCHEMAS = JSON.parse(readFileSync(new URL("./schemas.json", import.meta.url), "utf8"));
const BASE = "/api/v1";
const MINUTE = 60_000;
const READ = ["business:read", "clients:read", "invoices:read"];
const RAISE = [...READ, "clients:write", "invoices:write", "invoices:finalize", "invoices:send", "payments:write"];
const ALL = [...RAISE, "products:read", "products:write", "webhooks:manage"];

/** Fake keys: every scope, HorizonPay's two presets, and a revoked one. */
export const KEYS = {
  full: "inv_live_sandbox0_AllScopes",
  raiseAndSend: "inv_live_sandbox1_RaiseAndSend",
  readOnly: "inv_live_sandbox2_ReadOnly",
  revoked: "inv_live_sandbox3_Revoked",
};
const SCOPES = { [KEYS.full]: ALL, [KEYS.raiseAndSend]: RAISE, [KEYS.readOnly]: READ };

const TITLES = {
  validation: [422, "Validation failed"],
  idempotency_mismatch: [422, "Idempotency-Key reused"],
  unauthorized: [401, "Unauthorized"],
  forbidden: [403, "Insufficient scope"],
  not_found: [404, "Not found"],
  invalid_state: [409, "Invalid state for this operation"],
  conflict: [409, "Conflict"],
  idempotency_key_required: [428, "Idempotency-Key required"],
  rate_limited: [429, "Too many requests"],
  internal_error: [500, "Internal error"],
  upstream_failed: [502, "Upstream service failed"],
};
class Problem extends Error {
  constructor(code, detail, { errors, headers } = {}) {
    super(detail);
    Object.assign(this, { code, errors, headers });
  }
}
const invalid = (path, message, detail = "Some fields need attention.") => new Problem("validation", detail, { errors: [{ path, message }] });
const state = (detail) => new Problem("invalid_state", detail);
const missing = (what) => new Problem("not_found", `${what} not found.`);

const newId = (prefix) => {
  let id = "";
  while (id.length < 24) id += randomBytes(24).toString("base64").replace(/[+/=]/g, "");
  return `${prefix}_${id.slice(0, 24)}`;
};
const now = () => new Date().toISOString();
const today = () => now().slice(0, 10);
const orNull = (value) => value || null;

/** The first thing wrong as { path, message }, or undefined. Knows the JSON Schema words that HorizonPay's API file uses. */
export function problem(schema, value, path = "") {
  if (typeof schema === "string") schema = SCHEMAS[schema];
  if (schema.$ref) return problem(schema.$ref.split("/").pop(), value, path);
  const wrong = (message) => ({ path, message });
  if (schema.anyOf) {
    const all = schema.anyOf.map((option) => problem(option, value, path));
    return all.includes(undefined) ? undefined : all[0];
  }
  const kind = value === null ? "null" : Array.isArray(value) ? "array" : Number.isInteger(value) ? "integer" : typeof value;
  if (schema.type && kind !== schema.type && !(kind === "integer" && schema.type === "number")) {
    return wrong(schema.type === "integer" && kind === "number" ? "Use whole minor units" : `Expected ${schema.type}, received ${kind}`);
  }
  if ("const" in schema && value !== schema.const) return wrong(`Expected "${schema.const}"`);
  if (schema.enum && !schema.enum.includes(value)) return wrong(`Use one of: ${schema.enum.join(", ")}`);
  if (typeof value === "string") {
    if (schema.format === "email" && !new RegExp(schema.pattern).test(value)) return wrong("Enter a valid email");
    if (schema.format === "date" && schema.pattern && !new RegExp(schema.pattern).test(value)) return wrong("Invalid ISO date");
    if (schema.format === "uri" && !URL.canParse(value)) return wrong("Enter a valid URL");
    if (value.length < schema.minLength || value.length > schema.maxLength || (schema.pattern && !new RegExp(schema.pattern).test(value))) return wrong("This value is not valid");
  }
  if (typeof value === "number" && (value < schema.minimum || value > schema.maximum || value <= schema.exclusiveMinimum)) return wrong("This number is out of range");
  if (kind === "array") {
    if (value.length < schema.minItems || value.length > schema.maxItems) return wrong("Wrong number of items");
    for (const [i, item] of value.entries()) {
      const found = schema.items && problem(schema.items, item, `${path ? `${path}.` : ""}${i}`);
      if (found) return found;
    }
  }
  if (kind === "object") {
    const at = (key) => (path ? `${path}.${key}` : key);
    const absent = schema.required?.find((key) => value[key] === undefined);
    if (absent) return { path: at(absent), message: "Required" };
    for (const [key, item] of Object.entries(value)) {
      const known = schema.properties && Object.hasOwn(schema.properties, key);
      if (!known && schema.additionalProperties === false) return { path: at(key), message: "Unknown field" };
      const found = known && item !== undefined && problem(schema.properties[key], item, at(key));
      if (found) return found;
    }
  }
}

export async function createSandbox({ port = 0, rateLimits = true, verified = true, retryMs = [1000, 2000, 4000, 8000, 16000, 32000], log = () => {} } = {}) {
  const customers = new Map();
  const products = new Map();
  const prices = new Map();
  const invoices = new Map();
  const endpoints = new Map();
  const repeats = new Map(); // by Idempotency-Key, shared by all keys
  const faults = new Set();
  const windows = new Map();
  const emails = [];
  const timers = new Set();
  let counter = 0;
  let url;
  const business = {
    id: randomUUID(),
    legal_name: "Sandbox Consulting LLC",
    trade_name: "Sandbox",
    country_code: "US",
    currency: "USD",
    tax_id: null,
    address: { line1: "1 Example Street", line2: null, city: "Austin", region: "TX", postal_code: "78701", country_code: "US", country: "United States" },
    email: "billing@sandbox.example",
    phone: null,
    bank: { bank_name: "Sandbox Bank", account_name: "Sandbox Consulting LLC", account_number: null, routing_number: null },
    invoice_prefix: "INV",
    created_at: now(),
  };

  function get(map, id, what) {
    if (!map.has(id)) throw missing(what);
    return map.get(id);
  }

  function limit(bucket, max, ms, detail) {
    let window = windows.get(bucket);
    if (!window || window.reset <= Date.now()) windows.set(bucket, (window = { used: 0, reset: Date.now() + ms }));
    window.used++;
    const headers = { "ratelimit-limit": max, "ratelimit-remaining": Math.max(max - window.used, 0), "ratelimit-reset": Math.ceil(window.reset / 1000) };
    if (rateLimits && window.used > max) {
      const seconds = Math.ceil((window.reset - Date.now()) / 1000);
      throw new Problem("rate_limited", detail(seconds), { headers: { ...headers, "retry-after": seconds } });
    }
    return headers;
  }

  // --- invoices ---

  const minor = (currency, amount) => (/^(BHD|IQD|JOD|KWD|LYD|OMR|TND)$/.test(currency) ? Math.round(amount / 10) * 10 : amount);

  function line(input, i, currency) {
    const price = input.price === undefined ? undefined : get(prices, input.price, "Price");
    if (price && price.currency !== currency) throw invalid(`items.${i}.price`, `This price is in ${price.currency} but the invoice is in ${currency}.`);
    const description = input.description || (price && products.get(price.product).name);
    if (!description) throw invalid(`items.${i}.description`, "Describe what you are billing for");
    const unit_amount = input.unit_amount ?? price?.unit_amount;
    if (unit_amount === undefined) throw invalid(`items.${i}.unit_amount`, "Enter a unit amount");
    const { quantity = 1, unit = "NOS", discount_percent = 0 } = input;
    const tax_rate = input.tax_rate ?? price?.tax_rate ?? 0;
    const gross = Math.round(quantity * minor(currency, unit_amount));
    const discount = Math.round((gross * discount_percent) / 100);
    const tax_amount = Math.round(((gross - discount) * tax_rate) / 100);
    const shown = {
      id: newId("ii"),
      object: "invoiceitem",
      price: price?.id ?? null,
      product: price?.product ?? null,
      description,
      quantity,
      unit,
      unit_amount: minor(currency, unit_amount),
      amount: gross - discount + tax_amount,
      discount_percent,
      tax_rate,
      tax_amount,
    };
    return { shown, gross, discount };
  }

  // Runs whenever a draft is saved: lines get new ids and pick up changed prices. Nothing changes if it throws.
  function save(invoice, changes) {
    const next = { ...invoice, ...changes };
    const lines = next.items.map((item, i) => line(item, i, next.currency));
    const sum = (pick) => lines.reduce((total, one) => total + pick(one), 0);
    next.subtotal = sum((one) => one.gross);
    next.discount = sum((one) => one.discount);
    next.tax = sum((one) => one.shown.tax_amount);
    next.lines = lines.map((one) => one.shown);
    next.email = customers.get(next.customer).email;
    next.updated = now();
    Object.assign(invoice, next);
  }

  function show(invoice, withLines = true) {
    const { items, email, lines, ...rest } = invoice;
    const overdue = rest.status === "open" && rest.due_date && rest.due_date < today();
    const taxable = rest.subtotal - rest.discount;
    const total = taxable + rest.tax;
    return { ...rest, status: overdue ? "overdue" : rest.status, taxable, total, amount_due: rest.status === "open" ? total : 0, ...(withLines && { lines: { data: lines } }) };
  }

  const draft = (invoice) => {
    if (invoice.status !== "draft") throw state("This invoice has been finalized and can no longer be edited.");
    return invoice;
  };

  function finalize(invoice, caller, verb) {
    if (invoice.number) return;
    if (!invoice.lines.length) throw state(`Add at least one line item before ${verb}.`);
    Object.assign(invoice, { number: `${business.invoice_prefix}-${String(++counter).padStart(4, "0")}`, status: "open", finalized_at: now(), updated: now() });
    emit("invoice.finalized", invoice, caller);
  }

  const events = new Map(); // by invoice id, newest first
  function emit(type, invoice, meta) {
    const event = { id: randomUUID(), type, meta, created_at: now() };
    events.set(invoice.id, [event, ...(events.get(invoice.id) ?? [])]);
    for (const hook of endpoints.values()) {
      if (hook.active && hook.events.includes(type)) deliver(hook, `msg_${randomUUID()}`, JSON.stringify({ id: event.id, type, created_at: event.created_at, data: { object: show(invoice, false) } }));
    }
  }

  async function deliver(hook, id, body, attempt = 0) {
    if (!isLocal(hook.url)) return log(`webhook to ${hook.url} not sent: the sandbox only sends to this computer`);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", Buffer.from(hook.secret.slice(6), "base64")).update(`${id}.${timestamp}.${body}`).digest("base64");
    let status = "no answer";
    try {
      const res = await fetch(hook.url, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/json", "webhook-id": id, "webhook-timestamp": timestamp, "webhook-signature": `v1,${signature}` },
        body,
        signal: AbortSignal.timeout(10_000),
      });
      status = res.status;
      await res.body?.cancel();
    } catch {}
    log(`webhook to ${hook.url}, attempt ${attempt + 1}: ${status}`);
    if (status >= 200 && status < 300) return void (hook.failure_count = 0);
    if (attempt < retryMs.length) {
      if (!server.listening) return;
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (endpoints.has(hook.id)) deliver(hook, id, body, attempt + 1);
      }, retryMs[attempt]);
      return void timers.add(timer);
    }
    if (++hook.failure_count >= 20 && hook.active) Object.assign(hook, { active: false, disabled_at: now() });
  }

  // --- requests ---

  function page(list, query) {
    let limit = Number(query.get("limit") ?? 25);
    if (!Number.isInteger(limit) || limit < 1) throw invalid("limit", "Use a whole number from 1 to 100");
    limit = Math.min(limit, 100);
    let start = 0;
    const cursor = query.get("cursor");
    if (cursor !== null) {
      const id = Buffer.from(cursor, "base64url").toString().replace(/^after:/, "");
      start = list.findIndex((item) => item.id === id) + 1;
      if (!start) throw new Problem("validation", "The cursor is not valid.", { errors: [{ path: "cursor", message: "Pass the `next_cursor` from the previous page, unchanged." }] });
    }
    const data = list.slice(start, start + limit);
    return { data, next_cursor: start + limit < list.length ? Buffer.from(`after:${data.at(-1).id}`).toString("base64url") : null };
  }

  const newest = (map) => [...map.values()].reverse();
  const like = (query) => (item) => item.name.toLowerCase().includes((query.get("query") ?? "").toLowerCase());
  const active = (query) => (item) => !["true", "false"].includes(query.get("active")) || String(item.active) === query.get("active");
  const plain = (hook) => {
    const { secret, ...rest } = hook;
    return rest;
  };

  function priceFields(body, before) {
    const type = body.type ?? before?.type ?? "one_time";
    if (type === "one_time" && body.recurring) throw invalid("recurring", "Leave this out for a one-time price");
    const recurring = type === "one_time" ? null : body.recurring ? { interval_count: 1, ...body.recurring } : before?.recurring;
    if (type === "recurring" && !recurring) throw invalid("recurring_interval", "Pick how often this price recurs");
    return { type, recurring };
  }

  // Each route: scopes, what the body must look like, the work. `key: true` means that the Idempotency-Key is required.
  const routes = {
    "GET /business": { scopes: ["business:read"], run: () => ({ data: business }) },

    "GET /customers": {
      scopes: ["clients:read"],
      run: ({ query }) => page(newest(customers).filter(like(query)).filter((one) => !one.deleted || query.get("include_deleted") === "true"), query),
    },
    "POST /customers": {
      scopes: ["clients:write"],
      body: "CustomerCreate",
      run({ body }) {
        const customer = { id: newId("cus"), object: "customer", name: body.name, email: orNull(body.email), phone: orNull(body.phone), tax_id: orNull(body.tax_id), address: address(body.address), deleted: false, created: now() };
        customers.set(customer.id, customer);
        return { data: customer };
      },
    },
    "GET /customers/:id": { scopes: ["clients:read"], run: ({ id }) => ({ data: get(customers, id, "Client") }) },
    "PATCH /customers/:id": {
      scopes: ["clients:write"],
      body: "CustomerUpdate",
      run({ id, body }) {
        const customer = get(customers, id, "Client");
        for (const field of ["name", "email", "phone", "tax_id"]) if (body[field] !== undefined) customer[field] = orNull(body[field]);
        if (body.address) customer.address = address({ ...customer.address, ...body.address });
        return { data: customer };
      },
    },
    "DELETE /customers/:id": { scopes: ["clients:write"], run: ({ id }) => ({ data: Object.assign(get(customers, id, "Client"), { deleted: true }) }) },

    "GET /products": { scopes: ["products:read"], run: ({ query }) => page(newest(products).filter(like(query)).filter(active(query)), query) },
    "POST /products": {
      scopes: ["products:write"],
      body: "ProductCreate",
      run({ body }) {
        const product = { id: newId("prod"), object: "product", name: body.name, description: orNull(body.description), images: body.images ?? [], active: body.active ?? true, created: now(), updated: now() };
        products.set(product.id, product);
        return { data: product };
      },
    },
    "GET /products/:id": { scopes: ["products:read"], run: ({ id }) => ({ data: get(products, id, "Product") }) },
    "PATCH /products/:id": {
      scopes: ["products:write"],
      body: "ProductUpdate",
      run({ id, body }) {
        const product = get(products, id, "Product");
        for (const field of ["name", "images", "active"]) if (body[field] !== undefined) product[field] = body[field];
        if (body.description !== undefined) product.description = orNull(body.description);
        product.updated = now();
        return { data: product };
      },
    },
    "DELETE /products/:id": { scopes: ["products:write"], run: ({ id }) => ({ data: Object.assign(get(products, id, "Product"), { active: false, updated: now() }) }) },

    "GET /prices": {
      scopes: ["products:read"],
      run({ query }) {
        const product = query.get("product");
        if (product) get(products, product, "Product");
        const currency = query.get("currency")?.toUpperCase();
        const type = ["one_time", "recurring"].includes(query.get("type")) && query.get("type");
        return page(newest(prices).filter(active(query)).filter((one) => (!product || one.product === product) && (!currency || one.currency === currency) && (!type || one.type === type)), query);
      },
    },
    "POST /prices": {
      scopes: ["products:write"],
      body: "PriceCreate",
      run({ body }) {
        get(products, body.product, "Product");
        const { type, recurring } = priceFields(body);
        const price = { id: newId("price"), object: "price", product: body.product, nickname: orNull(body.nickname), unit_amount: minor(body.currency, body.unit_amount), currency: body.currency, billing_scheme: "per_unit", type, recurring, tax_rate: body.tax_rate ?? 0, active: body.active ?? true, created: now() };
        prices.set(price.id, price);
        return { data: price };
      },
    },
    "GET /prices/:id": { scopes: ["products:read"], run: ({ id }) => ({ data: get(prices, id, "Price") }) },
    "PATCH /prices/:id": {
      scopes: ["products:write"],
      body: "PriceUpdate",
      run({ id, body }) {
        const price = get(prices, id, "Price");
        if (body.product !== undefined) throw invalid("product", "Create a new price on the other product instead.", "A price cannot move to another product.");
        const cadence = priceFields(body, price);
        for (const field of ["currency", "unit_amount", "tax_rate", "active"]) if (body[field] !== undefined) price[field] = body[field];
        if (body.nickname !== undefined) price.nickname = orNull(body.nickname);
        return { data: Object.assign(price, cadence, { unit_amount: minor(price.currency, price.unit_amount) }) };
      },
    },
    "DELETE /prices/:id": { scopes: ["products:write"], run: ({ id }) => ({ data: Object.assign(get(prices, id, "Price"), { active: false }) }) },

    "GET /invoices": {
      scopes: ["invoices:read"],
      run({ query, need }) {
        const customer = query.get("customer");
        if (customer) {
          need("clients:read");
          get(customers, customer, "Client");
        }
        for (const name of ["from", "to"]) if (query.has(name) && !/^\d{4}-\d\d-\d\d$/.test(query.get(name))) throw invalid(name, "Invalid ISO date");
        const status = ["draft", "open", "paid", "overdue", "void"].includes(query.get("status")) && query.get("status");
        const wanted = (one) =>
          (!customer || one.customer === customer) &&
          (!status || one.status === status || (status === "open" && one.status === "overdue")) &&
          one.issue_date >= (query.get("from") ?? "") &&
          one.issue_date <= (query.get("to") ?? "9999");
        return page(newest(invoices).map((one) => show(one, false)).filter(wanted), query);
      },
    },
    "POST /invoices": {
      scopes: ["invoices:write", "business:read", "clients:read"],
      body: "InvoiceCreate",
      key: true,
      run({ body, meta }) {
        get(customers, body.customer, "Client");
        const invoice = {
          id: newId("in"),
          object: "invoice",
          number: null,
          status: "draft",
          collection_method: body.collection_method ?? "send_invoice",
          issue_date: today(),
          due_date: orNull(body.due_date) ?? (body.days_until_due === undefined ? null : new Date(Date.now() + body.days_until_due * 1440 * MINUTE).toISOString().slice(0, 10)),
          description: orNull(body.description),
          footer: orNull(body.footer),
          amount_in_words: null,
          public_url_token: randomUUID(),
          finalized_at: null,
          paid_at: null,
          voided_at: null,
          void_reason: null,
          created: now(),
        };
        save(invoice, { customer: body.customer, currency: body.currency ?? business.currency, items: body.items ?? [] });
        invoices.set(invoice.id, invoice);
        emit("invoice.created", invoice, meta);
        return { data: show(invoice) };
      },
    },
    "GET /invoices/:id": { scopes: ["invoices:read"], run: ({ id }) => ({ data: show(get(invoices, id, "Invoice")) }) },
    "PATCH /invoices/:id": {
      scopes: ["invoices:write", "business:read", "clients:read"],
      body: "InvoiceUpdate",
      run({ id, body, meta }) {
        const invoice = draft(get(invoices, id, "Invoice"));
        const changes = {};
        for (const field of ["customer", "currency", "collection_method", "items"]) if (body[field] !== undefined) changes[field] = body[field];
        for (const field of ["due_date", "description", "footer"]) if (body[field] !== undefined) changes[field] = orNull(body[field]);
        if (changes.customer) get(customers, changes.customer, "Client");
        save(invoice, changes);
        emit("invoice.updated", invoice, meta);
        return { data: show(invoice) };
      },
    },
    "DELETE /invoices/:id": {
      scopes: ["invoices:write"],
      run({ id }) {
        const invoice = get(invoices, id, "Invoice");
        if (invoice.number) throw state(`Invoice ${invoice.number} has been finalized and cannot be deleted. Void it instead.`);
        invoices.delete(id);
        events.delete(id);
      },
    },
    "POST /invoices/:id/finalize": {
      scopes: ["invoices:finalize"],
      key: true,
      run({ id, meta }) {
        const invoice = get(invoices, id, "Invoice");
        finalize(invoice, meta, "finalizing");
        return { data: show(invoice) };
      },
    },
    "POST /invoices/:id/send": {
      scopes: ["invoices:send"],
      body: "InvoiceSend",
      key: true,
      run({ id, body, meta }) {
        const invoice = get(invoices, id, "Invoice");
        if (!verified) throw state("Verify your email address before emailing invoices: use the link we sent you, or resend it from the dashboard.");
        if (invoice.status === "void") throw state("This invoice is void and cannot be sent.");
        const to = body.to || invoice.email;
        if (!to) throw invalid("to", "Provide a recipient, or set an email on the client.", "No client email address to send to.");
        if (problem(SCHEMAS.CustomerCreate.properties.email, to)) throw invalid("to", "Enter a valid email");
        const before = invoice.number;
        finalize(invoice, meta, "sending");
        // An address that starts with "fail" fails once for each invoice, so a retry can be tried out
        const fault = `email ${id}`;
        if (/^fail/i.test(to) && !faults.has(fault)) {
          faults.add(fault);
          emit("invoice.email_failed", invoice, { ...meta, to });
          throw new Problem("upstream_failed", `${before ? "The" : "Invoice finalized, but the"} email failed: Service unavailable`);
        }
        emails.push({ to, invoice: id, number: invoice.number, link: `${url}/i/${invoice.public_url_token}`, sent_at: now() });
        emit("invoice.emailed", invoice, { ...meta, to });
        return { data: show(invoice), emailed_to: to };
      },
    },
    "POST /invoices/:id/pay": {
      scopes: ["payments:write"],
      body: "InvoicePay",
      key: true,
      run({ id, body, meta }) {
        const invoice = get(invoices, id, "Invoice");
        if (body.paid_on !== undefined && !(/^\d{4}-\d\d-\d\d/.test(body.paid_on) && !Number.isNaN(Date.parse(body.paid_on)))) throw invalid("paid_on", "Invalid ISO date");
        if (body.reference?.length > 200) throw invalid("reference", "Use at most 200 characters");
        if (invoice.status !== "open") throw state(`Invoice is ${invoice.status} and cannot be marked paid.`);
        Object.assign(invoice, { status: "paid", paid_at: body.paid_on ? new Date(body.paid_on).toISOString() : now(), updated: now() });
        emit("invoice.paid", invoice, { ...meta, ...(body.reference && { reference: body.reference }) });
        return { data: show(invoice, false) };
      },
    },
    "POST /invoices/:id/void": {
      scopes: ["invoices:finalize"],
      key: true,
      run({ id, body, meta }) {
        const invoice = get(invoices, id, "Invoice");
        const reason = typeof body.reason === "string" ? body.reason.trim() : "";
        if (!reason) throw invalid("reason", "Say why this invoice is void.", "A void reason is required.");
        if (reason.length > 500) throw invalid("reason", "Use at most 500 characters");
        if (invoice.status === "paid") throw state("A paid invoice needs a credit note, not a void.");
        if (invoice.status !== "open") throw state(`Invoice is ${invoice.status} and cannot be voided.`);
        Object.assign(invoice, { status: "void", voided_at: now(), void_reason: reason, updated: now() });
        emit("invoice.voided", invoice, { ...meta, reason });
        return { data: show(invoice, false) };
      },
    },
    "GET /invoices/:id/pdf": { scopes: ["invoices:read"], run: ({ id, query }) => pdfAnswer(get(invoices, id, "Invoice"), query.get("download") === "1") },
    "GET /invoices/:id/events": {
      scopes: ["invoices:read"],
      run({ id, query }) {
        get(invoices, id, "Invoice");
        return page(events.get(id), query);
      },
    },

    "GET /invoice-items": {
      scopes: ["invoices:read"],
      run({ query }) {
        if (!query.get("invoice")) throw invalid("invoice", "Pick an invoice");
        return { data: get(invoices, query.get("invoice"), "Invoice").lines };
      },
    },
    "POST /invoice-items": {
      scopes: ["invoices:write", "business:read"],
      body: "InvoiceItemCreate",
      key: true,
      run({ body: { invoice: id, ...item }, meta }) {
        const invoice = draft(get(invoices, id, "Invoice"));
        save(invoice, { items: [...invoice.items, item] });
        emit("invoice.updated", invoice, meta);
        return { data: show(invoice) };
      },
    },
    "GET /invoice-items/:id": { scopes: ["invoices:read"], run: ({ id }) => ({ data: findLine(id).item }) },
    "DELETE /invoice-items/:id": {
      scopes: ["invoices:write", "business:read"],
      run({ id, meta }) {
        const { invoice, i } = findLine(id);
        draft(invoice);
        if (invoice.items.length === 1) throw state("An invoice needs at least one line item.");
        save(invoice, { items: invoice.items.filter((_, at) => at !== i) });
        emit("invoice.updated", invoice, meta);
        return { data: show(invoice) };
      },
    },

    "GET /webhook-endpoints": { scopes: ["webhooks:manage"], run: ({ query }) => page(newest(endpoints).map(plain), query) },
    "POST /webhook-endpoints": {
      scopes: ["webhooks:manage"],
      run({ body }) {
        const types = SCHEMAS.WebhookEndpointCreate.properties.events.items.enum;
        const wrong = problem({ type: "object", required: ["url"], properties: { url: { type: "string" }, events: { type: "array", items: { type: "string" } } } }, body);
        if (wrong) throw invalid(wrong.path, wrong.message);
        const refuse = (message) => invalid("url", message, message);
        if (!URL.canParse(body.url) || body.url.length > 2048) throw refuse("Enter a valid URL");
        const target = new URL(body.url);
        if (target.username || target.password) throw refuse("Webhook URLs must not contain a username or password.");
        if (target.protocol !== "https:" && !isLocal(body.url)) throw refuse("Webhook URLs must use https.");
        const unknown = body.events?.find((type) => !types.includes(type));
        if (unknown) throw invalid("events", `Valid types are ${types.join(", ")}.`, `Unknown event type: ${unknown}.`);
        const hook = { id: randomUUID(), url: body.url, events: body.events?.length ? body.events : types, active: true, disabled_at: null, failure_count: 0, created_at: now(), secret: `whsec_${randomBytes(24).toString("base64")}` };
        endpoints.set(hook.id, hook);
        return { data: { ...hook } };
      },
    },
    "DELETE /webhook-endpoints/:id": {
      scopes: ["webhooks:manage"],
      run({ id }) {
        if (!endpoints.delete(id)) throw missing("Webhook endpoint");
      },
    },
  };

  function findLine(id) {
    for (const invoice of invoices.values()) {
      const i = invoice.lines.findIndex((item) => item.id === id);
      if (i >= 0) return { invoice, i, item: invoice.lines[i] };
    }
    throw missing("Invoice item");
  }

  function handle(req, path, query, raw, requestId, headers) {
    const key = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
    const unauthorized = (detail) => new Problem("unauthorized", detail, { headers: { "www-authenticate": "Bearer" } });
    if (!key?.startsWith("inv_live_")) throw unauthorized("Send your API key as `Authorization: Bearer inv_live_…`.");
    if (key === KEYS.revoked) throw unauthorized("This API key has been revoked.");
    if (!SCOPES[key]) throw unauthorized("This API key is not valid.");

    const [, resource, id, action] = path.split("/");
    const name = `${req.method} /${resource}${id ? "/:id" : ""}${action ? `/${action}` : ""}`;
    const sending = name === "POST /invoices/:id/send";
    Object.assign(headers, sending ? limit(`send ${key}`, 10, 60 * MINUTE, () => "Rate limit of 10 per 3600s exceeded.") : limit(key, 120, MINUTE, () => "Rate limit of 120 per 60s exceeded."));
    if (sending) limit("send", 50, 60 * MINUTE, (seconds) => `Too many invoices emailed in the last hour. Try again in ${Math.ceil(seconds / 60)} min.`);

    const route = Object.hasOwn(routes, name) && routes[name];
    if (!route) throw new Problem("not_found", `There is no ${req.method} ${path}.`);
    const need = (scope) => {
      if (!SCOPES[key].includes(scope)) throw new Problem("forbidden", `This credential is missing the ${scope} scope.`);
    };
    route.scopes.forEach(need);

    const repeat = req.method === "POST" ? req.headers["idempotency-key"] : undefined;
    if (route.key && !repeat) throw new Problem("idempotency_key_required", "This operation assigns or spends an invoice number. Send an Idempotency-Key header so a retry cannot do it twice.");
    if (repeat?.length > 255) throw invalid("Idempotency-Key", "Use at most 255 characters");
    const print = createHash("sha256").update(`${req.method} ${path}\n`).update(raw).digest("hex");
    const stored = repeats.get(repeat);
    if (stored && stored.at > Date.now() - 1440 * MINUTE) {
      if (stored.print !== print) throw new Problem("idempotency_mismatch", "This Idempotency-Key was already used with a different request body.", { errors: [{ path: "Idempotency-Key", message: "Generate a new key per distinct request, not per retry loop." }] });
      headers["idempotent-replayed"] = "true";
      return stored.answer;
    }

    // The sandbox's own header: the first try with this key goes wrong
    const fault = req.headers["x-sandbox-fault"];
    const first = fault && repeat && !faults.has(repeat);
    if (first) faults.add(repeat);
    if (first && fault === "conflict") throw new Problem("conflict", "A request with this Idempotency-Key is still in flight. Retry in a moment.");
    if (first && fault === "error") throw new Problem("internal_error", "Something went wrong on our side.");

    let body = {};
    if (raw.length) {
      try {
        body = JSON.parse(raw);
      } catch {
        throw invalid("", "The body is not valid JSON");
      }
    }
    if (body === null || typeof body !== "object" || Array.isArray(body)) throw invalid("", "Send a JSON object");
    if (typeof body.currency === "string") body.currency = body.currency.toUpperCase();
    if (typeof body.address?.country === "string") body.address.country = body.address.country.toUpperCase();
    const wrong = route.body && problem(route.body, body);
    if (wrong) throw invalid(wrong.path, wrong.message);

    const meta = { actor: "api_key", request_id: requestId, api_key_id: createHash("md5").update(key).digest("hex").replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-") };
    const result = route.run({ id, query, body, meta, need });
    const created = req.method === "POST" && !action;
    const answer = result?.pdf ? result : { status: result ? (created ? 201 : 200) : 204, text: result && JSON.stringify(result) };
    if (repeat) repeats.set(repeat, { at: Date.now(), print, answer });
    return first && fault === "lost" ? { lost: true } : answer;
  }

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const requestId = (req.headers["x-request-id"] ?? "").slice(0, 200) || `req_${randomUUID().replaceAll("-", "")}`;
    const headers = { "x-request-id": requestId };
    const send = (status, text, type = "application/json") => {
      log(`${req.method} ${req.url} ${status}`);
      res.writeHead(status, { ...headers, ...(text && { "content-type": type }) }).end(text);
    };
    try {
      const { pathname, searchParams } = new URL(req.url, "http://sandbox");
      if (req.method === "GET" && pathname === "/sandbox/emails") return send(200, JSON.stringify(emails));
      const shared = req.method === "GET" && /^\/i\/([\w-]+)$/.exec(pathname);
      if (shared) {
        const invoice = [...invoices.values()].find((one) => one.public_url_token === shared[1]);
        if (!invoice) throw missing("Invoice");
        const file = searchParams.get("download") === "1";
        const type = file ? "invoice.downloaded" : "invoice.viewed";
        const last = events.get(invoice.id).find((event) => event.type === type);
        if (!last || Date.parse(last.created_at) < Date.now() - 10 * MINUTE) emit(type, invoice, null);
        const answer = file && pdfAnswer(invoice, true);
        if (file) Object.assign(headers, answer.headers);
        return file ? send(200, answer.pdf, "application/pdf") : send(200, `Sandbox invoice ${invoice.number ?? "(draft)"}: ${show(invoice).total} ${invoice.currency} minor units, ${show(invoice).status}`, "text/plain; charset=utf-8");
      }
      if (!pathname.startsWith(`${BASE}/`)) throw new Problem("not_found", `The API starts at ${BASE}.`);
      const answer = handle(req, pathname.slice(BASE.length), searchParams, raw, requestId, headers);
      if (answer.lost) {
        log(`${req.method} ${req.url} done, but the answer is lost`);
        return res.destroy();
      }
      if (answer.pdf) {
        Object.assign(headers, answer.headers);
        return send(200, answer.pdf, "application/pdf");
      }
      send(answer.status, answer.text);
    } catch (error) {
      if (!(error instanceof Problem)) log(error.stack);
      const { code, message, errors, headers: more } = error instanceof Problem ? error : new Problem("internal_error", "The sandbox itself failed, see its log.");
      const [status, title] = TITLES[code];
      Object.assign(headers, more);
      send(status, JSON.stringify({ type: `https://invoice.horizonpay.co/problems/${code.replaceAll("_", "-")}`, title, status, detail: message, instance: requestId, code, errors }), "application/problem+json");
    }
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${server.address().port}`;
  return {
    url,
    baseURL: url + BASE,
    /** What would have been emailed. Nothing is. */
    emails,
    close: () => {
      for (const timer of timers) clearTimeout(timer);
      return new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      });
    },
  };
}

const isLocal = (address) => ["localhost", "127.0.0.1", "[::1]"].includes(new URL(address).hostname);

const address = (given = {}) => Object.fromEntries(["line1", "line2", "city", "state", "postal_code", "country"].map((field) => [field, orNull(given[field])]));

function pdfAnswer(invoice, download) {
  const name = invoice.number ?? "draft";
  return { pdf: pdf(`Sandbox invoice ${name}`), headers: { "cache-control": "no-store", "content-disposition": `${download ? "attachment" : "inline"}; filename="${name}.pdf"` } };
}

function pdf(text) {
  const stream = `BT /F1 14 Tf 50 740 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets = objects.map((object, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 6\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return out;
}
