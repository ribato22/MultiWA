// The Flow Builder saves the rules its canvas shows, and saving again updates them instead of adding copies.
import { test, expect, on, requestEnded } from './support/fixtures';

const node = (id: string, type: string, x: number, y: number, data: Record<string, unknown>) => ({ id, type, position: { x, y }, data });
const FLOW = {
  nodes: [
    node('t1', 'trigger', 200, 0, { label: 'Orders', triggerType: 'all' }),
    node('c1', 'condition', 200, 140, { label: 'Asks about an order?', field: 'message.text', operator: 'contains', value: 'order' }),
    node('a1', 'action', 0, 330, { label: 'Send Text', actionType: 'send_text', config: { text: 'Your order is on its way' } }),
    node('a2', 'action', 400, 330, { label: 'AI Reply', actionType: 'ai_reply' }),
  ],
  edges: [
    { id: 'e1', source: 't1', target: 'c1' },
    { id: 'e2', source: 'c1', target: 'a1', sourceHandle: 'true' },
    { id: 'e3', source: 'c1', target: 'a2', sourceHandle: 'false' },
  ],
};

test("a condition's Yes and No outputs save as two rules, and the next save updates them", async ({ page, context, backend }) => {
  let created = 0;
  backend.route(on('POST', '/automation', () => ({ status: 201, json: { id: `r-${++created}` } })));
  backend.route(on('PUT', /^\/automation\/r-\d$/, (req) => ({ json: { id: req.path.split('/').pop() } })));
  await context.addInitScript((flow) => localStorage.setItem('multiwa-flow-draft', flow), JSON.stringify(FLOW));
  await page.goto('/dashboard/automation/builder');
  await expect(page.getByText('AI Reply')).toBeVisible();

  const save = async (last: string) => {
    const done = requestEnded(page, last);
    await page.getByRole('button', { name: 'Save Flow' }).click();
    await done;
    await expect(page.getByRole('status')).toHaveText('Saved to API');
  };
  const sent = () => backend.requests.filter((r) => r.path.startsWith('/automation')).map((r) => `${r.method} ${r.path}`);
  const body = (i: number) => JSON.parse(String(backend.requests.filter((r) => r.path.startsWith('/automation'))[i].body));

  await save('/automation');
  expect(sent()).toEqual(['POST /automation', 'POST /automation']);
  const order = { type: 'match_text', field: 'message.text', operator: 'contains', value: 'order' };
  expect(body(0)).toMatchObject({ profileId: 'p-1', triggerType: 'all', conditions: [order], actions: [{ type: 'reply', message: 'Your order is on its way' }] });
  expect(body(1)).toMatchObject({ conditions: [{ ...order, negate: true }], actions: [{ type: 'ai_reply' }] });

  await save('/automation/r-2');
  expect(sent()).toEqual(['POST /automation', 'POST /automation', 'PUT /automation/r-1', 'PUT /automation/r-2']);
});
