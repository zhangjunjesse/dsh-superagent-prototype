// Default image-side adapter for JSON applications returning text from a model.
// A project with a tool loop supplies a reviewed adapter with the same interface.
// The browser image's cases.json is never copied from the candidate.
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

function read(value, fields) {
  for (const name of fields) {
    if (!value || !Object.hasOwn(value, name)) throw new Error('Missing business field');
    value = value[name];
  }
  return value;
}
async function actions(page, steps) {
  for (const step of steps) {
    const node = await page.waitForSelector(step.selector, { visible: true });
    if (step.type === 'click') await node.click();
    else if (step.type === 'type') await node.type(step.value);
    else if (step.type === 'assertText') {
      if (await node.evaluate(element => element.innerText) !== step.value) throw new Error('Unexpected text');
    } else throw new Error('Unknown action');
  }
}
export function browserCase(plan) {
  return {
    step: plan.step, method: 'POST', path: plan.path, maxRounds: 1,
    prepare: ({ page }) => actions(page, plan.prepare),
    trigger: async ({ page }) => { await (await page.waitForSelector(plan.submit, { visible: true })).click(); },
    match: request => request.path === plan.path && isDeepStrictEqual(request.body, plan.request),
    approve: ({ body }) => isDeepStrictEqual(body.messages, plan.messages) && !body.tools,
    consumed: response => read(response, plan.output),
    trace: ({ transcript, response }) => transcript.length === 1 &&
      typeof transcript[0].response.id === 'string' && transcript[0].response.id.length > 0 &&
      read(response, plan.receipt) === transcript[0].response.id,
    async verify({ page, response }) {
      const output = read(response, plan.output);
      if (typeof output !== 'string' || !output.trim()) throw new Error('Missing output');
      await page.waitForFunction((selector, expected) => document.querySelector(selector)?.innerText === expected,
        {}, plan.rendered, output);
      await actions(page, plan.confirm);
      // The observable outcome must survive a reload with a cache-free browser.
      await page.waitForFunction((selector, expected) => document.querySelector(selector)?.innerText === expected,
        {}, plan.persisted, output);
      await page.reload({ waitUntil: 'load' });
      const node = await page.waitForSelector(plan.persisted, { visible: true });
      if (await node.evaluate(element => element.innerText) !== output) throw new Error('Result not persisted');
      return (await page.waitForSelector(plan.status, { visible: true })).evaluate(element => element.innerText);
    },
  };
}
const plans = JSON.parse(readFileSync(new URL('./cases.json', import.meta.url), 'utf8'));
if (new Set(plans.map(item => item.step.id)).size !== plans.length) throw new Error('Duplicate cases');
export default Object.fromEntries(plans.map(item => [item.step.id, browserCase(item)]));
