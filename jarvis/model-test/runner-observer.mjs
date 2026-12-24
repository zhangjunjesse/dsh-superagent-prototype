// Executed via node --eval in a separate, read-only browser image.
// Only a pinned observer can supply browser steps. The application does not
// receive this module, the observer's PID namespace or its stdio channel.
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import puppeteer from 'puppeteer-core';
import scenarios from 'file:///opt/verification/scenarios.mjs';

const ensure = value => { if (!value) throw new Error('Unverified browser operation'); };
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const origin = 'http://127.0.0.1:3030';
const input = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const receive = async () => JSON.parse((await input.next()).value);
const { stepId, step, model } = await receive();
const plan = Object.hasOwn(scenarios, step.id) && scenarios[step.id];
ensure(plan && isDeepStrictEqual(plan.step, step) && Number.isSafeInteger(plan.maxRounds) && plan.maxRounds > 0);
let outstanding = false;
async function exchange(frame) {
  ensure(!outstanding);
  outstanding = true;
  try {
    process.stdout.write(JSON.stringify({ ...frame, stepId }) + '\n');
    return await receive();
  } finally { outstanding = false; }
}
let invalid = false, armed = false, active = false, sending = false;
let browserRequest, request, requestRef;
const transcript = [];
const relay = createServer(async (req, res) => {
  try {
    ensure(active && !invalid && !sending && transcript.length < plan.maxRounds && req.method === 'POST' &&
      req.url === '/chat/completions' && req.headers.host === '127.0.0.1:3031' && !req.headers.origin &&
      req.headers['content-type']?.split(';')[0] === 'application/json' && Number(req.headers['content-length']) <= 524288);
    sending = true;
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
    ensure(body.model === model && plan.approve({ request, body, transcript }) === true);
    ensure(active && !invalid && !res.destroyed);
    const response = await exchange({ event: 'provider', round: transcript.length + 1, body });
    ensure(active && !invalid && !res.destroyed);
    transcript.push({ body, response });
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(response));
    sending = false;
  } catch {
    invalid = true;
    res.writeHead(403).end();
  }
});
await new Promise((resolve, reject) => relay.once('error', reject).listen(3031, '127.0.0.1', resolve));
const browser = await puppeteer.launch({ executablePath: '/usr/bin/chromium', headless: true, pipe: true,
  args: ['--disable-dev-shm-usage', '--disable-background-networking'] });
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(30000);
  await page.setBypassServiceWorker(true);
  await page.setCacheEnabled(false);
  await page.setRequestInterception(true);
  page.on('pageerror', () => { invalid = true; });
  page.on('request', async outgoing => {
    try {
      const url = new URL(outgoing.url());
      if (['data:', 'blob:'].includes(url.protocol)) return await outgoing.continue();
      if (url.origin !== origin) return await outgoing.abort();
      if (url.pathname === plan.path && outgoing.method() === plan.method) {
        ensure(armed && !invalid && !browserRequest);
        browserRequest = outgoing;
        request = { method: outgoing.method(), path: url.pathname + url.search, body: JSON.parse(outgoing.postData()) };
        ensure(plan.match(request) === true);
        requestRef = digest({ stepId, request });
        ensure(await exchange({ event: 'request', requestRef }));
        active = true;
      }
      await outgoing.continue();
    } catch { invalid = true; await outgoing.abort().catch(() => {}); }
  });
  await page.goto(origin, { waitUntil: 'load' });
  await plan.prepare({ page, origin });
  ensure(!invalid);
  armed = true;
  const [reply] = await Promise.all([
    page.waitForResponse(value => value.request() === browserRequest),
    plan.trigger({ page, origin }),
  ]);
  active = armed = false;
  ensure(!invalid && !sending && transcript.length && reply.ok() && !reply.fromCache() && !reply.fromServiceWorker());
  const response = await reply.json();
  const responseRef = digest({ stepId, requestRef, response });
  // Only the real browser exchange can corroborate the final model output.
  // Require the previous provider tool IDs and arguments to flow into the next
  // round. Compare the original content or tool names and complete arguments
  // with the corresponding values extracted from the browser response.
  for (let index = 1; index < transcript.length; ++index) {
    const previous = transcript[index - 1].response.choices[0].message.tool_calls;
    const messages = transcript[index].body.messages;
    ensure(previous?.length && previous.every(call => messages.some(row => row.role === 'assistant' &&
      row.tool_calls?.some(item => item.id === call.id && item.function.name === call.function.name &&
        isDeepStrictEqual(JSON.parse(item.function.arguments), JSON.parse(call.function.arguments)))) &&
      messages.some(row => row.role === 'tool' && row.tool_call_id === call.id)));
  }
  const data = { request, response, transcript };
  const final = transcript.at(-1).response.choices[0].message;
  const actual = final.tool_calls?.length ?
    final.tool_calls.map(call => ({ name: call.function.name, args: JSON.parse(call.function.arguments) })) : final.content;
  ensure(actual && isDeepStrictEqual(plan.consumed(response), actual));
  ensure(plan.trace(data) === true);
  const observed = await plan.verify({ ...data, page, origin });
  ensure(!invalid && observed === step.expected);
  ensure(await exchange({ event: 'verified', observed, requestRef, responseRef, consumed: transcript.map(x => digest(x.response)) }));
  ensure(!invalid);
} finally {
  relay.closeAllConnections();
  relay.close();
  await browser.close();
  process.stdin.destroy();
}
