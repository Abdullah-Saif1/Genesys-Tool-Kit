const { test } = require('node:test');
const assert = require('node:assert/strict');
const { normalizeFlow, validateFlow, matchByName } = require('../public/flow-graph');
const { buildFlowFromGraph, DIAGRAM_SCHEMA } = require('../diagram');
const createFakeScripting = require('./fake-scripting');

const to = (id, branch = 'next', extra = {}) => ({ to: id, branch, digit: '', label: '', ...extra });
const make = (steps, extra = {}) => normalizeFlow({ name: 'Test', start: steps[0].id, steps, ...extra });
const messages = (flow, level) => validateFlow(flow).filter((i) => !level || i.level === level).map((i) => i.message);

const ivr = () => make([
  { id: 's1', type: 'schedule', label: 'Open?', scheduleGroupId: 'g1', next: [to('s2', 'yes'), to('s6', 'no')] },
  { id: 's2', type: 'message', label: 'Welcome', text: 'Welcome', next: [to('s3')] },
  { id: 's3', type: 'menu', label: 'Main', text: 'Press 1 or 2', next: [to('s4', 'choice', { digit: '1' }), to('s5', 'choice', { digit: '2' }), to('s3', 'choice', { digit: '9' })] },
  { id: 's4', type: 'transfer_queue', label: 'Sales', queueId: 'q1', next: [] },
  { id: 's5', type: 'transfer_queue', label: 'Support', queueId: 'q2', next: [to('s6', 'failure')] },
  { id: 's6', type: 'message', label: 'Closed', text: 'We are closed', next: [to('s7')] },
  { id: 's7', type: 'disconnect', label: 'End', next: [] },
]);

test('a complete IVR has no issues and is built with every path connected', async () => {
  const model = ivr();
  assert.deepEqual(validateFlow(model), []);

  const { scripting, flow } = createFakeScripting();
  await buildFlowFromGraph(scripting, model);
  const check = flow.start.actions[0];
  assert.equal(check.groupId, 'g1');

  const menu = flow.menus[0];
  assert.deepEqual(check.outputOpen.actions.map((a) => a.kind), ['play', 'jumpToMenu']);
  const [sales, support, repeat] = menu.choices;
  assert.equal(sales.target.actions[0].queueId, 'q1');
  assert.equal(repeat.target, menu);

  const closed = flow.tasks.find((t) => t.name === 'Closed');
  assert.deepEqual(closed.actions.map((a) => a.kind), ['play', 'disconnect']);
  // Holiday and emergency were not drawn, so they follow "closed" instead of dead-ending.
  for (const exit of ['outputClosed', 'outputHoliday', 'outputEmergency']) assert.equal(check[exit].actions[0].target, closed);
  assert.equal(support.target.actions[0].outputFailure.actions[0].target, closed);
  assert.equal(sales.target.actions[0].outputFailure.actions[0].kind, 'disconnect');
});

test('loops back to the first step', async () => {
  const model = make([
    { id: 'a', type: 'collect_input', label: 'Account', text: 'Enter it', next: [to('b', 'success'), to('a', 'failure')] },
    { id: 'b', type: 'disconnect', next: [] },
  ]);
  const { scripting, flow } = createFakeScripting();
  await buildFlowFromGraph(scripting, model);
  assert.equal(flow.tasks.length, 1);
  assert.equal(flow.start.actions[0].outputFailure.actions[0].target, flow.start);
  assert.equal(flow.variables[0].name, 'Flow.input_a');
});

test('messages that circle forever are refused', () => {
  const model = make([
    { id: 'a', type: 'message', text: 'x', next: [to('b')] },
    { id: 'b', type: 'message', text: 'y', next: [to('a')] },
  ]);
  assert.match(messages(model, 'error')[0], /never end/);
});

test('system steps can only be saved as a draft, and keep their place', async () => {
  const model = make([
    { id: 'a', type: 'system_step', label: 'CRM lookup', next: [to('b')] },
    { id: 'b', type: 'disconnect', next: [] },
  ]);
  assert.deepEqual(validateFlow(model).map((i) => i.level), ['publish']);
  const { scripting, flow } = createFakeScripting();
  await buildFlowFromGraph(scripting, model);
  const [call] = flow.start.actions;
  for (const exit of ['outputSuccess', 'outputFailure', 'outputTimeout']) assert.equal(call[exit].actions.length, 1);
});

test('what cannot be built is reported', () => {
  assert.match(messages(make([{ id: 'm', type: 'menu', text: 'x', next: [to('e', 'choice', { digit: '1' }), to('e', 'choice', { digit: '1' })] }, { id: 'e', type: 'disconnect' }]), 'error').join(), /Key 1 is used/);
  assert.match(messages(make([{ id: 'm', type: 'message', text: 'x', next: [to('zz')] }]), 'error').join(), /no destination/);
  assert.match(messages(make([{ id: 'e', type: 'disconnect', next: [to('e')] }]), 'error').join(), /cannot lead anywhere/);
  assert.match(messages(make([{ id: 'q', type: 'transfer_queue', queueName: 'VIP' }]), 'publish').join(), /matches "VIP"/);
  assert.match(messages(make([{ id: 'e', type: 'disconnect' }, { id: 'x', type: 'disconnect' }]), 'warning').join(), /left out/);
  assert.match(messages(normalizeFlow(null), 'error').join(), /name.*no steps/i);
});

test('names on the diagram are matched to org resources without guessing', () => {
  const queues = [{ id: '1', name: 'Sales' }, { id: '2', name: 'Tech-Support' }, { id: '3', name: 'Billing Queue' }, { id: '4', name: 'Billing Team' }, { id: '5', name: 'خدمة العملاء' }];
  assert.equal(matchByName('sales queue', queues).id, '1');
  assert.equal(matchByName('Tech Support', queues).id, '2');
  assert.equal(matchByName('Billing', queues), null);
  assert.equal(matchByName('خدمة العملاء', queues).id, '5');
  assert.equal(matchByName('Queue', queues), null);
});

test('the schema meets the strict structured-output rules of every provider', () => {
  (function walk(node) {
    if (node.type === 'object') {
      assert.equal(node.additionalProperties, false);
      assert.deepEqual([...node.required].sort(), Object.keys(node.properties).sort());
      Object.values(node.properties).forEach(walk);
    }
    if (node.items) walk(node.items);
  })(DIAGRAM_SCHEMA);
});
