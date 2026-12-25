#!/usr/bin/env node
import { createSandbox, KEYS } from "./index.js";

const { url, baseURL } = await createSandbox({ port: Number(process.env.PORT ?? 4010), rateLimits: process.env.RATE_LIMITS !== "0", verified: process.env.VERIFIED !== "0", log: console.log });
console.log(`Invoice-AI sandbox (unofficial)
  INVOICE_AI_BASE_URL=${baseURL}
  INVOICE_AI_API_KEY=${KEYS.full}
  More keys: ${KEYS.raiseAndSend}, ${KEYS.readOnly}, ${KEYS.revoked}
  Emails that would have been sent: ${url}/sandbox/emails`);
