# HorizonPay Invoice-AI sandbox (unofficial sample)

A local stand-in for the [HorizonPay Invoice-AI API](https://docs.horizonpay.co). Your integration can be built and tested without real invoice numbers and without emailing anybody. No dependencies, Node 18.17 or later. Built from the public docs by Vivek Kumar Sulaniya. Not affiliated with HorizonPay.

```
npx github:Vivek300705/HorizonPaySandbox
```

It prints an address and fake keys. HorizonPay's SDKs and CLI read them from the environment, so your code stays as it is:

```bash
export INVOICE_AI_BASE_URL=http://127.0.0.1:4010/api/v1
export INVOICE_AI_API_KEY=inv_live_sandbox0_AllScopes
```

The curl examples in HorizonPay's docs work too, after you change the address.

## What you can test

| Situation | Here |
| --- | --- |
| Customers, products, prices, invoices, lines, webhook endpoints | All 34 calls of the API, with the same checks and totals. Every status allows what the lifecycle table says. |
| Sending | Nothing is sent. `GET http://127.0.0.1:4010/sandbox/emails` lists what would have been. |
| Email failure | An address that starts with `fail` gives `502 upstream_failed` once per invoice. The number stays spent and the retry works, as the docs say. |
| Lost answer | Add the header `X-Sandbox-Fault: lost` to a POST with an `Idempotency-Key`. The work is done, the connection drops, and the next try with that key gives the stored answer. |
| `409 conflict`, `500 internal_error` | `X-Sandbox-Fault: conflict` or `error`. The next try with that key works. |
| Scopes | `inv_live_sandbox1_RaiseAndSend` and `inv_live_sandbox2_ReadOnly` have the scopes of the two presets. `inv_live_sandbox3_Revoked` is revoked. |
| Rate limits | 120 requests a minute per key, 10 sends an hour per key, 50 in all, with `Retry-After`. `RATE_LIMITS=0` turns them off. |
| Webhooks | Signed like the real ones, but sent at once and not at 03:00 UTC. A failed delivery is tried again after 1, 2, 4, 8, 16 and 32 seconds, with the same `webhook-id`. `http://localhost` addresses are allowed, and nothing is sent to other computers. |
| Viewed and downloaded | Open `/i/{public_url_token}`, with `?download=1` for the download. |
| Account email not verified | Start with `VERIFIED=0`. |

`PORT` changes the port.

## In your tests

```js
import { createSandbox, KEYS } from "horizonpay-sandbox";

const sandbox = await createSandbox({ rateLimits: false });
const res = await fetch(`${sandbox.baseURL}/customers`, {
  method: "POST",
  headers: { authorization: `Bearer ${KEYS.full}` },
  body: JSON.stringify({ name: "Acme Ltd", email: "billing@acme.example" }),
});
console.log(await res.json(), sandbox.emails);
await sandbox.close();
```

Other options: `port`, `verified`, `retryMs` (waits between deliveries) and `log`.

## What it doesn't do

- Everything is in memory and gone after a restart. It listens on this computer only.
- No MCP server, OAuth or `/openapi.json`. The PDF is one line of text, and `amount_in_words` is null.
- It follows the public docs and has not been compared with the live API.

The docs leave these open, so they are guesses here:

- how totals are rounded: each line is rounded to a whole minor unit, first the discount and then the tax;
- which error comes first when several apply: key, limit, scope, idempotency, body, then state;
- whether an archived customer or price can still be billed: it can here;
- whether a draft follows a changed customer email: here when the draft is saved again, as the docs say for prices;
- the wording of some errors. Branch on `code`.
