// The Flow Builder's canvas as automation rules. A trigger's flow splits where a condition's Yes and No outputs, or
// several edges, leave a node. Each run of actions between splits saves as one rule, with the conditions on its way
// there; a No output saves its condition negated. So each rule runs exactly when its actions should.

export interface FlowNode { id: string; type?: string; data?: any }
export interface FlowEdge { source: string; target: string; sourceHandle?: string | null }

/** A rule to save. Its key, the node of its first action, names it from one save to the next. */
export interface FlowRule { key: string; rule: Record<string, any> }

const TRIGGER_TYPES = new Map([
  ['message.received', 'all'], ['all_messages', 'all'], ['message.keyword', 'keyword'], ['contact.created', 'new_contact'],
]);
const OPERATORS = new Map([['starts_with', 'startsWith'], ['ends_with', 'endsWith']]);

function trigger(data: any): { triggerType: string; triggerConfig: Record<string, any> } {
  const triggerType = TRIGGER_TYPES.get(data.triggerType) ?? data.triggerType ?? 'all';
  if (triggerType === 'keyword') {
    const keywords = String(data.keywords || data.keyword || data.filters?.keyword || '')
      .split(',').map((k) => k.trim()).filter(Boolean);
    return { triggerType, triggerConfig: { keywords, matchMode: data.matchMode || 'contains' } };
  }
  if (triggerType === 'regex') return { triggerType, triggerConfig: { pattern: data.pattern || data.regex || '', flags: data.flags || 'i' } };
  return { triggerType, triggerConfig: {} };
}

/** A condition node's test, with the defaults its editor shows. */
function condition(data: any): Record<string, any> {
  const field = data.field || 'message.text';
  const value = data.value ?? data.conditionValue ?? '';
  const not = data.operator === 'not_equals';
  if (field === 'conversation.type') return negated({ type: 'is_group' }, not === ((value || 'user') === 'group'));
  if (field === 'message.type') return negated({ type: 'message_type', types: [value || 'text'] }, not);
  const operator = data.operator || 'contains';
  if (operator === 'regex') return { type: 'message_matches', field, value };
  return { type: 'match_text', field, operator: OPERATORS.get(operator) ?? operator, value };
}

function negated(test: Record<string, any>, yes = true): Record<string, any> {
  if (!yes) return test;
  const { negate, ...rest } = test;
  return negate ? rest : { ...rest, negate: true };
}

/** An action or delay node's step; null for any other node. */
function action(node: FlowNode): Record<string, any> | null {
  const data = node.data || {};
  if (node.type === 'delay') return { type: 'delay', seconds: parseInt(data.seconds || data.delaySeconds || '5', 10) };
  if (node.type !== 'action') return null;
  const actionType = data.actionType || 'send_text';
  const config = data.config || {};
  const step: Record<string, any> = { type: actionType === 'send_text' ? 'reply' : actionType };
  switch (actionType) {
    case 'send_text':
      step.message = config.text || data.message || data.replyMessage || '';
      break;
    case 'send_image':
      Object.assign(step, { url: config.url || '', caption: config.caption || '', mimetype: config.mimetype || 'image/jpeg' });
      break;
    case 'send_document':
      Object.assign(step, {
        url: config.url || '', filename: config.filename || 'document', caption: config.caption || '',
        mimetype: config.mimetype || 'application/octet-stream',
      });
      break;
    case 'send_poll':
      Object.assign(step, { question: config.question || '', options: config.options || [] });
      break;
    case 'send_video':
      Object.assign(step, { url: config.url || '', caption: config.caption || '', mimetype: config.mimetype || 'video/mp4' });
      break;
    case 'send_audio':
      Object.assign(step, { url: config.url || '', mimetype: config.mimetype || 'audio/mpeg', ptt: config.ptt || false });
      break;
    case 'send_location':
      Object.assign(step, {
        latitude: config.latitude || 0, longitude: config.longitude || 0, name: config.name || '', address: config.address || '',
      });
      break;
    case 'send_contact':
      Object.assign(step, { contactName: config.contactName || '', contactPhone: config.contactPhone || '' });
      break;
    case 'add_tag':
    case 'remove_tag':
      step.tags = data.tags ? data.tags.split(',').map((t: string) => t.trim()) : config.tags || [];
      break;
    case 'assign_agent':
      step.assignedUserId = config.assignedUserId || '';
      break;
    case 'ai_reply':
      step.systemPrompt = config.systemPrompt || '';
      break;
    case 'webhook':
      Object.assign(step, { url: data.webhookUrl || config.url || '', method: data.webhookMethod || config.method || 'POST' });
      break;
  }
  return step;
}

/** The rules of a flow, for one number. A trigger no action follows saves none. */
export function flowToRules(nodes: FlowNode[], edges: FlowEdge[], profileId: string): FlowRule[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const from = (id: string) => edges.filter((e) => e.source === id);
  const rules: FlowRule[] = [];

  for (const start of nodes.filter((n) => n.type === 'trigger')) {
    const data = start.data || {};
    const seen = new Set([start.id]);
    const runs: Array<{ key: string; conditions: Record<string, any>[]; actions: Record<string, any>[] }> = [];

    // The actions from `out` up to the next split run on `conditions`; past it, each branch adds its own.
    const follow = (out: FlowEdge[], conditions: Record<string, any>[]) => {
      let key = '';
      const actions: Record<string, any>[] = [];
      while (out.length === 1) {
        const node = byId.get(out[0].target);
        if (!node || node.type === 'condition' || node.type === 'trigger' || seen.has(node.id)) break;
        seen.add(node.id);
        const step = action(node);
        if (step) {
          key = key || node.id;
          actions.push(step);
        }
        out = from(node.id);
      }
      if (actions.length) runs.push({ key, conditions, actions });
      for (const edge of out) {
        const node = byId.get(edge.target);
        if (!node || node.type === 'trigger' || seen.has(node.id)) continue;
        if (node.type !== 'condition') {
          follow([edge], conditions);
          continue;
        }
        seen.add(node.id);
        const test = condition(node.data || {});
        for (const branch of from(node.id)) {
          follow([branch], [...conditions, negated(test, branch.sourceHandle === 'false')]);
        }
      }
    };
    follow(from(start.id), []);

    const name = data.label || data.name || 'Flow rule';
    const { triggerType, triggerConfig } = trigger(data);
    runs.forEach(({ key, conditions, actions }, i) => {
      rules.push({
        key,
        rule: {
          profileId, name: runs.length > 1 ? `${name} (${i + 1})` : name, isActive: true,
          triggerType, triggerConfig, conditions, actions,
        },
      });
    });
  }
  return rules;
}

type Answer = { data?: any; error?: string; status: number };
export interface RuleClient {
  createAutomation(rule: any): Promise<Answer>;
  updateAutomation(id: string, rule: any): Promise<Answer>;
  deleteAutomation(id: string): Promise<Answer>;
}

/**
 * Saves a flow's rules over the ones it saved before (`saved`: rule key to automation id). A rule saved before is
 * updated, keeping whether it is on, a new one is created, and one the flow no longer has is deleted. Answers the
 * ids to keep for the next save, among them those of the rules that failed, so that it tries them again.
 */
export async function saveFlowRules(client: RuleClient, rules: FlowRule[], saved: Record<string, string>) {
  const ids: Record<string, string> = {};
  let failed = 0;
  for (const { key, rule } of rules) {
    const id = saved[key];
    if (id) {
      const { profileId: _profileId, isActive: _isActive, ...changes } = rule;
      const answer = await client.updateAutomation(id, changes);
      if (!answer.error || answer.status !== 404) {
        ids[key] = id;
        if (answer.error) failed++;
        continue;
      }
      // Deleted on the Automation page: the flow saves it again.
    }
    const answer = await client.createAutomation(rule);
    if (answer.data?.id) ids[key] = answer.data.id;
    else failed++;
  }
  for (const [key, id] of Object.entries(saved)) {
    if (key in ids || rules.some((r) => r.key === key)) continue;
    const answer = await client.deleteAutomation(id);
    if (answer.error && answer.status !== 404) {
      ids[key] = id;
      failed++;
    }
  }
  return { ids, failed };
}
