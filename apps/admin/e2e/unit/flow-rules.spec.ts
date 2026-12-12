// The Flow Builder's canvas as automation rules, and saving them over the ones saved before (no browser, no server).
import { test, expect } from '@playwright/test';
import { flowToRules, saveFlowRules, type FlowEdge, type FlowNode, type RuleClient } from '@/lib/flow-rules';

const node = (id: string, type: string, data: Record<string, unknown> = {}): FlowNode => ({ id, type, data });
const edge = (source: string, target: string, sourceHandle?: string): FlowEdge => ({ source, target, sourceHandle });
const text = (id: string, message: string) => node(id, 'action', { actionType: 'send_text', config: { text: message } });
const rulesOf = (nodes: FlowNode[], edges: FlowEdge[]) =>
  flowToRules(nodes, edges, 'p-1').map(({ key, rule }) => ({ key, conditions: rule.conditions, actions: rule.actions.map((a: any) => a.message ?? a.type) }));

test.describe('flowToRules', () => {
  test("a condition's Yes and No outputs save as two rules, the No one with the condition negated", () => {
    const nodes = [
      node('t1', 'trigger', { label: 'Orders', triggerType: 'message.received' }),
      node('c1', 'condition', { field: 'message.text', operator: 'contains', value: 'order' }),
      text('a1', 'Your order'), node('a2', 'action', { actionType: 'add_tag', tags: 'order, new' }),
      node('a3', 'action', { actionType: 'ai_reply', config: { systemPrompt: 'Be brief' } }),
    ];
    const edges = [edge('t1', 'c1'), edge('c1', 'a1', 'true'), edge('a1', 'a2'), edge('c1', 'a3', 'false')];
    const order = { type: 'match_text', field: 'message.text', operator: 'contains', value: 'order' };
    expect(rulesOf(nodes, edges)).toEqual([
      { key: 'a1', conditions: [order], actions: ['Your order', 'add_tag'] },
      { key: 'a3', conditions: [{ ...order, negate: true }], actions: ['ai_reply'] },
    ]);
    const [yes] = flowToRules(nodes, edges, 'p-1');
    expect(yes.rule).toMatchObject({ profileId: 'p-1', name: 'Orders (1)', isActive: true, triggerType: 'all', triggerConfig: {} });
    expect(yes.rule.actions[1]).toEqual({ type: 'add_tag', tags: ['order', 'new'] });
  });

  test('a trigger no action follows saves no rule, and no reply of its own', () => {
    expect(flowToRules([node('t1', 'trigger'), node('c1', 'condition')], [edge('t1', 'c1')], 'p-1')).toEqual([]);
  });

  test('the actions before a condition run for every message, and those after it only when it holds', () => {
    const nodes = [node('t1', 'trigger'), text('a1', 'Hi'), node('c1', 'condition', { field: 'conversation.type', value: 'group' }), text('a2', 'Hi all')];
    expect(rulesOf(nodes, [edge('t1', 'a1'), edge('a1', 'c1'), edge('c1', 'a2', 'true')])).toEqual([
      { key: 'a1', conditions: [], actions: ['Hi'] },
      { key: 'a2', conditions: [{ type: 'is_group' }], actions: ['Hi all'] },
    ]);
  });

  test('two edges out of one node save as two rules, and a delay is a step of its run', () => {
    const nodes = [node('t1', 'trigger', { label: 'Hello' }), text('a1', 'One'), node('d1', 'delay', { seconds: '3' }), text('a2', 'Two'), text('a3', 'Three')];
    const rules = flowToRules(nodes, [edge('t1', 'a1'), edge('a1', 'd1'), edge('d1', 'a2'), edge('t1', 'a3')], 'p-1');
    expect(rules.map((r) => [r.key, r.rule.name, r.rule.actions])).toEqual([
      ['a1', 'Hello (1)', [{ type: 'reply', message: 'One' }, { type: 'delay', seconds: 3 }, { type: 'reply', message: 'Two' }]],
      ['a3', 'Hello (2)', [{ type: 'reply', message: 'Three' }]],
    ]);
  });

  test('each condition the editor offers, as the rule engine takes it', () => {
    const cases: Array<[Record<string, unknown>, Record<string, unknown>]> = [
      [{ field: 'sender.name', operator: 'starts_with', value: 'Pak' }, { type: 'match_text', field: 'sender.name', operator: 'startsWith', value: 'Pak' }],
      [{ field: 'sender.phone', operator: 'ends_with', value: '99' }, { type: 'match_text', field: 'sender.phone', operator: 'endsWith', value: '99' }],
      [{ field: 'message.text', operator: 'not_equals', value: 'stop' }, { type: 'match_text', field: 'message.text', operator: 'not_equals', value: 'stop' }],
      [{ field: 'message.text', operator: 'regex', value: '^order \\d+$' }, { type: 'message_matches', field: 'message.text', value: '^order \\d+$' }],
      [{}, { type: 'match_text', field: 'message.text', operator: 'contains', value: '' }],
      [{ field: 'conversation.type' }, { type: 'is_group', negate: true }],
      [{ field: 'conversation.type', operator: 'not_equals', value: 'user' }, { type: 'is_group' }],
      [{ field: 'conversation.type', operator: 'not_equals', value: 'group' }, { type: 'is_group', negate: true }],
      [{ field: 'message.type' }, { type: 'message_type', types: ['text'] }],
      [{ field: 'message.type', operator: 'not_equals', value: 'image' }, { type: 'message_type', types: ['image'], negate: true }],
    ];
    for (const [data, expected] of cases) {
      const rules = flowToRules([node('t1', 'trigger'), node('c1', 'condition', data), text('a1', 'x'), text('a2', 'y')],
        [edge('t1', 'c1'), edge('c1', 'a1', 'true'), edge('c1', 'a2', 'false')], 'p-1');
      expect(rules[0].rule.conditions, JSON.stringify(data)).toEqual([expected]);
      // The No output holds exactly when the Yes output does not.
      const no = rules[1].rule.conditions[0];
      expect({ ...no, negate: !no.negate || undefined }, JSON.stringify(data)).toEqual(expected);
    }
  });

  test('the triggers, including the names older drafts saved', () => {
    const trigger = (data: Record<string, unknown>) =>
      flowToRules([node('t1', 'trigger', data), text('a1', 'x')], [edge('t1', 'a1')], 'p-1')[0].rule;
    expect(trigger({ triggerType: 'keyword', filters: { keyword: 'halo, hi ,' } })).toMatchObject({ triggerType: 'keyword', triggerConfig: { keywords: ['halo', 'hi'], matchMode: 'contains' } });
    expect(trigger({ triggerType: 'regex', pattern: '^hi' })).toMatchObject({ triggerType: 'regex', triggerConfig: { pattern: '^hi', flags: 'i' } });
    expect(trigger({ triggerType: 'contact.created' })).toMatchObject({ triggerType: 'new_contact', triggerConfig: {} });
    expect(trigger({ triggerType: 'all_messages' })).toMatchObject({ triggerType: 'all', name: 'Flow rule' });
  });

  test('an edge back to an earlier node ends the run', () => {
    expect(rulesOf([node('t1', 'trigger'), text('a1', 'x'), text('a2', 'y')], [edge('t1', 'a1'), edge('a1', 'a2'), edge('a2', 'a1')]))
      .toEqual([{ key: 'a1', conditions: [], actions: ['x', 'y'] }]);
  });
});

test.describe('saveFlowRules', () => {
  const rule = (key: string, name = key) => ({ key, rule: { profileId: 'p-1', name, isActive: true, triggerType: 'all', triggerConfig: {}, conditions: [], actions: [] } });

  function client(answers: Partial<Record<'update' | 'delete', { error?: string; status: number }>> = {}) {
    const calls: string[] = [];
    let next = 0;
    const api: RuleClient & { calls: string[]; bodies: unknown[] } = {
      calls,
      bodies: [],
      async createAutomation(body) {
        calls.push('POST');
        api.bodies.push(body);
        return { data: { id: `r-${++next}` }, status: 201 };
      },
      async updateAutomation(id, body) {
        calls.push(`PUT ${id}`);
        api.bodies.push(body);
        return answers.update ?? { data: { id }, status: 200 };
      },
      async deleteAutomation(id) {
        calls.push(`DELETE ${id}`);
        return answers.delete ?? { status: 200 };
      },
    };
    return api;
  }

  test('the first save creates the rules, and the next one updates them instead of adding copies', async () => {
    const api = client();
    const first = await saveFlowRules(api, [rule('a1'), rule('a3')], {});
    expect(first).toEqual({ ids: { a1: 'r-1', a3: 'r-2' }, failed: 0 });
    const second = await saveFlowRules(api, [rule('a1', 'renamed'), rule('a3')], first.ids);
    expect(second).toEqual(first);
    expect(api.calls).toEqual(['POST', 'POST', 'PUT r-1', 'PUT r-2']);
    // An update keeps the number, and whether the rule is on, as they are.
    expect(api.bodies[2]).toEqual({ name: 'renamed', triggerType: 'all', triggerConfig: {}, conditions: [], actions: [] });
  });

  test("a rule the flow no longer has is deleted, and one deleted elsewhere is created again", async () => {
    const api = client({ update: { error: 'Not found', status: 404 } });
    expect(await saveFlowRules(api, [rule('a1')], { a1: 'r-old', gone: 'r-gone' })).toEqual({ ids: { a1: 'r-1' }, failed: 0 });
    expect(api.calls).toEqual(['PUT r-old', 'POST', 'DELETE r-gone']);
  });

  test('a rule that fails to save keeps its id, so that the next save tries it again', async () => {
    const update = await saveFlowRules(client({ update: { error: 'Server error', status: 500 } }), [rule('a1')], { a1: 'r-1' });
    expect(update).toEqual({ ids: { a1: 'r-1' }, failed: 1 });
    const remove = await saveFlowRules(client({ delete: { error: 'Network error', status: 0 } }), [], { gone: 'r-9' });
    expect(remove).toEqual({ ids: { gone: 'r-9' }, failed: 1 });
    // One already deleted is gone.
    expect(await saveFlowRules(client({ delete: { error: 'Not found', status: 404 } }), [], { gone: 'r-9' })).toEqual({ ids: {}, failed: 0 });
  });
});
