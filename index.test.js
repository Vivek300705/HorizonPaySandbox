import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { afterEach, beforeEach, test } from "node:test";
import { createSandbox, KEYS, problem } from "./index.js";

let sandbox;
beforeEach(async () => (sandbox = await createSandbox({ retryMs: [5, 5, 5, 5, 5, 5] })));
afterEach(() => sandbox.close());

const SHAPE = { customer: "Customer", product: "Product", price: "Price", invoice: "Invoice", invoiceitem: "InvoiceItem" };
// Every answer is held against the schemas from HorizonPay's own API file
async function call(method, path, body, { key = KEYS.full, idem = randomUUID(), fault, headers } = {}) {
  const res = await fetch(sandbox.baseURL + path, {
    method,
    headers: { authorization: `Bearer ${key}`, ...(idem && { "idempotency-key": idem }), ...(fault && { "x-sandbox-fault": fault }), ...headers },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  const json = text && JSON.parse(text);
  if (!res.ok) assert.equal(problem("Problem", json), undefined);
  for (const item of [json?.data ?? []].flat()) if (SHAPE[item.object]) assert.equal(problem(SHAPE[item.object], item), undefined);
  return { status: res.status, code: json?.code, detail: json?.detail, errors: json?.errors, data: json?.data, json, headers: res.headers };
}
const post = (path, body, options) => call("POST", path, body, options);
const customer = async (email = "billing@acme.example") => (await post("/customers", { name: "Acme Ltd", email })).data;
const invoice = async (extra) => (await post("/invoices", { customer: (await customer()).id, items: [{ description: "Design", unit_amount: 150000 }], ...extra })).data;

test("the quickstart: customer, draft, finalize, send, pay", async () => {
  const draft = await invoice({ days_until_due: 14 });
  assert.deepEqual([draft.status, draft.number, draft.total, draft.amount_due], ["draft", null, 150000, 0]);
  const open = (await post(`/invoices/${draft.id}/finalize`)).data;
  assert.deepEqual([open.status, open.number, open.amount_due], ["open", "INV-0001", 150000]);
  const sent = await post(`/invoices/${draft.id}/send`);
  assert.equal(sent.json.emailed_to, "billing@acme.example");
  assert.equal(sandbox.emails.length, 1);
  const paid = (await post(`/invoices/${draft.id}/pay`, { paid_on: "2026-09-29", reference: "chk_1" })).data;
  assert.deepEqual([paid.status, paid.amount_due, paid.lines, paid.paid_at], ["paid", 0, undefined, "2026-09-29T00:00:00.000Z"]);
  const { data } = await call("GET", `/invoices/${draft.id}/events`);
  assert.deepEqual(data.map((event) => event.type), ["invoice.paid", "invoice.emailed", "invoice.finalized", "invoice.created"]);
  assert.equal(data[0].meta.reference, "chk_1");
  assert.equal((await post(`/invoices/${draft.id}/finalize`)).data.number, "INV-0001");
});

test("a lost answer: the same key gives the first answer, and one number is spent", async () => {
  const { id } = await invoice();
  const lost = { idem: "finalize-1", fault: "lost" };
  await assert.rejects(post(`/invoices/${id}/finalize`, undefined, lost));
  const again = await post(`/invoices/${id}/finalize`, undefined, lost);
  assert.deepEqual([again.data.number, again.headers.get("idempotent-replayed")], ["INV-0001", "true"]);
  await assert.rejects(post("/customers", { name: "Twice" }, { idem: "c1", fault: "lost" }));
  await post("/customers", { name: "Twice" }, { idem: "c1" });
  assert.equal((await call("GET", "/customers?query=twi")).data.length, 1);
  assert.equal((await post("/customers", { name: "Other" }, { idem: "c1" })).code, "idempotency_mismatch");
  for (const [fault, code] of [["conflict", "conflict"], ["error", "internal_error"]]) {
    assert.equal((await post("/customers", { name: "F" }, { idem: fault, fault })).code, code);
    assert.equal((await post("/customers", { name: "F" }, { idem: fault, fault })).status, 201);
  }
  assert.equal((await post("/invoices", { customer: "cus_x" }, { idem: null })).code, "idempotency_key_required");
  assert.equal((await post("/customers", { name: "No key" }, { idem: null })).status, 201);
});

test("each status allows what the lifecycle table says", async () => {
  const { id } = await invoice();
  assert.equal((await post(`/invoices/${id}/pay`)).detail, "Invoice is draft and cannot be marked paid.");
  assert.equal((await post(`/invoices/${id}/void`, { reason: "x" })).code, "invalid_state");
  await post(`/invoices/${id}/finalize`);
  assert.equal((await call("PATCH", `/invoices/${id}`, { footer: "x" })).code, "invalid_state");
  assert.match((await call("DELETE", `/invoices/${id}`)).detail, /INV-0001 has been finalized/);
  assert.equal((await post("/invoice-items", { invoice: id, description: "a", unit_amount: 1 })).code, "invalid_state");
  assert.deepEqual((await post(`/invoices/${id}/void`, { reason: " " })).errors[0].path, "reason");
  const gone = (await post(`/invoices/${id}/void`, { reason: "Duplicate" })).data;
  assert.deepEqual([gone.status, gone.void_reason, gone.number], ["void", "Duplicate", "INV-0001"]);
  for (const action of ["send", "pay"]) assert.equal((await post(`/invoices/${id}/${action}`)).code, "invalid_state");
  const other = await invoice();
  assert.equal((await call("DELETE", `/invoices/${other.id}`)).status, 204);
  assert.equal((await call("GET", `/invoices/${other.id}`)).code, "not_found");
  const empty = await invoice({ items: undefined });
  assert.equal((await post(`/invoices/${empty.id}/send`)).detail, "Add at least one line item before sending.");
  const late = await invoice({ due_date: "2020-01-31" });
  await post(`/invoices/${late.id}/finalize`);
  assert.deepEqual((await call("GET", "/invoices?status=overdue")).data.map((one) => [one.id, one.status, one.lines]), [[late.id, "overdue", undefined]]);
  assert.equal((await post(`/invoices/${late.id}/pay`)).data.status, "paid");
});

test("prices, totals and lines", async () => {
  const product = (await post("/products", { name: "Retainer" })).data;
  const price = (await post("/prices", { product: product.id, unit_amount: 1000, currency: "usd", tax_rate: 18 })).data;
  assert.equal(price.currency, "USD");
  let draft = await invoice({ items: [{ price: price.id, quantity: 1.5, discount_percent: 10 }, { description: "Fee", unit_amount: 99 }] });
  assert.deepEqual([draft.subtotal, draft.discount, draft.taxable, draft.tax, draft.total], [1599, 150, 1449, 243, 1692]);
  assert.deepEqual([draft.lines.data[0].description, draft.lines.data[0].amount], ["Retainer", 1593]);
  // A draft takes a changed price when it is saved again
  await call("PATCH", `/prices/${price.id}`, { unit_amount: 2000 });
  assert.equal((await call("GET", `/invoices/${draft.id}`)).data.subtotal, 1599);
  const old = draft.lines.data[1].id;
  draft = (await post("/invoice-items", { invoice: draft.id, description: "More", unit_amount: 1 })).data;
  assert.deepEqual([draft.subtotal, draft.lines.data.length], [3100, 3]);
  assert.equal((await call("DELETE", `/invoice-items/${old}`)).code, "not_found");
  draft = (await call("DELETE", `/invoice-items/${draft.lines.data[1].id}`)).data;
  assert.deepEqual(draft.lines.data.map((line) => line.description), ["Retainer", "More"]);
  draft = (await call("PATCH", `/invoices/${draft.id}`, { items: [{ description: "Only", unit_amount: 5 }] })).data;
  assert.equal((await call("DELETE", `/invoice-items/${draft.lines.data[0].id}`)).detail, "An invoice needs at least one line item.");
  const wrong = await call("PATCH", `/invoices/${draft.id}`, { currency: "EUR", items: [{ price: price.id }] });
  assert.deepEqual(wrong.errors, [{ path: "items.0.price", message: "This price is in USD but the invoice is in EUR." }]);
  assert.equal((await call("GET", `/invoices/${draft.id}`)).data.currency, "USD");
  const part = await post("/invoices", { customer: draft.customer, items: [{ description: "x", unit_amount: 1500.5 }] });
  assert.deepEqual(part.errors, [{ path: "items.0.unit_amount", message: "Use whole minor units" }]);
  assert.equal((await post("/prices", { product: product.id, unit_amount: 1, currency: "USD", type: "recurring" })).errors[0].path, "recurring_interval");
  assert.equal((await call("PATCH", `/prices/${price.id}`, { product: product.id })).detail, "A price cannot move to another product.");
  assert.equal((await call("DELETE", `/prices/${price.id}`)).data.active, false);
  assert.equal((await call("GET", "/prices?active=true")).data.length, 0);
});

test("keys, scopes and limits", async () => {
  assert.equal((await call("GET", "/business", undefined, { key: KEYS.revoked })).detail, "This API key has been revoked.");
  const none = await call("GET", "/business", undefined, { key: "sk_x" });
  assert.deepEqual([none.status, none.headers.get("www-authenticate")], [401, "Bearer"]);
  const read = await post("/customers", { name: "x" }, { key: KEYS.readOnly });
  assert.equal(read.detail, "This credential is missing the clients:write scope.");
  assert.equal(problem("Business", (await call("GET", "/business", undefined, { key: KEYS.readOnly })).data), undefined);
  assert.equal((await call("GET", "/business", undefined, { headers: { "x-request-id": "mine" } })).headers.get("x-request-id"), "mine");

  const { id } = await invoice();
  for (let i = 0; i < 10; i++) assert.equal((await post(`/invoices/${id}/send`)).status, 200);
  const slow = await post(`/invoices/${id}/send`);
  assert.deepEqual([slow.code, slow.headers.get("ratelimit-limit")], ["rate_limited", "10"]);
  assert.ok(Number(slow.headers.get("retry-after")) > 3500);
  let last;
  for (let i = 0; i < 121; i++) last = await call("GET", "/business", undefined, { key: KEYS.readOnly });
  assert.equal(last.detail, "Rate limit of 120 per 60s exceeded.");
});

test("a failed email keeps the number, and the retry works", async () => {
  const { id } = await invoice({ customer: (await customer("fail@acme.example")).id });
  const first = await post(`/invoices/${id}/send`, undefined, { idem: "s1" });
  assert.deepEqual([first.status, first.code], [502, "upstream_failed"]);
  assert.equal((await call("GET", `/invoices/${id}`)).data.number, "INV-0001");
  assert.equal((await post(`/invoices/${id}/send`, undefined, { idem: "s1" })).data.number, "INV-0001");
  const nobody = await invoice({ customer: (await customer("")).id });
  assert.equal((await post(`/invoices/${nobody.id}/send`)).errors[0].path, "to");
  assert.equal((await post(`/invoices/${nobody.id}/send`, { to: "a@b.example" })).json.emailed_to, "a@b.example");
});

test("pages", async () => {
  for (const name of ["a", "b", "c"]) await post("/customers", { name });
  const one = await call("GET", "/customers?limit=2");
  assert.deepEqual(one.data.map((item) => item.name), ["c", "b"]);
  const two = await call("GET", `/customers?limit=2&cursor=${one.json.next_cursor}`);
  assert.deepEqual([two.data.map((item) => item.name), two.json.next_cursor], [["a"], null]);
  assert.equal((await call("GET", "/customers?cursor=abc")).errors[0].path, "cursor");
  await call("DELETE", `/customers/${one.data[0].id}`);
  assert.equal((await call("GET", "/customers?limit=500")).data.length, 2);
  assert.equal((await call("GET", "/customers?include_deleted=true")).data.length, 3);
  assert.equal((await call("GET", "/invoices?customer=cus_none")).status, 404);
});

test("webhooks are signed, and repeated with the same id after a failure", async () => {
  const got = [];
  const receiver = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    got.push({ headers: req.headers, body: Buffer.concat(chunks).toString() });
    res.writeHead(got.length === 1 ? 500 : 204).end();
    receiver.emit("got");
  }).listen(0, "127.0.0.1");
  await once(receiver, "listening");
  const hook = (await post("/webhook-endpoints", { url: `http://127.0.0.1:${receiver.address().port}/x`, events: ["invoice.finalized"] })).data;
  assert.equal((await post("/webhook-endpoints", { url: "http://example.com" })).detail, "Webhook URLs must use https.");
  assert.equal((await post("/webhook-endpoints", { url: "https://example.com", events: ["invoice.overdue"] })).detail, "Unknown event type: invoice.overdue.");
  const { id } = await invoice();
  await post(`/invoices/${id}/finalize`);
  while (got.length < 2) await once(receiver, "got");
  receiver.close();
  const { headers, body } = got[1];
  assert.equal(headers["webhook-id"], got[0].headers["webhook-id"]);
  const signature = createHmac("sha256", Buffer.from(hook.secret.slice(6), "base64")).update(`${headers["webhook-id"]}.${headers["webhook-timestamp"]}.${body}`).digest("base64");
  assert.equal(headers["webhook-signature"], `v1,${signature}`);
  const event = JSON.parse(body);
  assert.deepEqual([event.type, event.data.object.number, event.data.object.lines], ["invoice.finalized", "INV-0001", undefined]);
  const [shown] = (await call("GET", "/webhook-endpoints")).data;
  assert.equal(problem("WebhookEndpoint", shown), undefined);
  assert.equal((await call("DELETE", `/webhook-endpoints/${hook.id}`)).status, 204);
  assert.equal((await call("DELETE", `/webhook-endpoints/${hook.id}`)).status, 404);
});

test("PDF and the customer's link", async () => {
  const draft = await invoice();
  const res = await fetch(`${sandbox.baseURL}/invoices/${draft.id}/pdf?download=1`, { headers: { authorization: `Bearer ${KEYS.full}` } });
  assert.match(res.headers.get("content-disposition"), /^attachment/);
  assert.match(await res.text(), /^%PDF-/);
  for (let i = 0; i < 2; i++) assert.equal((await fetch(`${sandbox.url}/i/${draft.public_url_token}`)).status, 200);
  assert.equal((await fetch(`${sandbox.url}/i/${draft.public_url_token}?download=1`)).status, 200);
  const { data } = await call("GET", `/invoices/${draft.id}/events`);
  assert.deepEqual(data.map((event) => event.type), ["invoice.downloaded", "invoice.viewed", "invoice.created"]);
});
