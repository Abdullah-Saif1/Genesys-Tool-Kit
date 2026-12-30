const { test } = require('node:test');
const assert = require('node:assert/strict');
const { FLOW_TYPES, inboundCallModel, findParamProblem } = require('../templates');
const { validateFlow } = require('../public/flow-graph');
const createFakeScripting = require('./fake-scripting');

const build = async (type, params) => {
  const { scripting, flow } = createFakeScripting();
  assert.equal(await FLOW_TYPES[type].builder(scripting, { name: 'Test', description: '', ...params }), flow);
  return flow;
};
const kinds = (container) => container.actions.map((a) => a.kind);

test('call: greeting, then a menu with one queue per digit', async () => {
  const params = {
    name: 'IVR', greeting: 'Hello', menuPrompt: 'Press 1 or 2',
    menuOptions: [{ digit: '1', label: 'Sales', queueName: 'Sales', queueId: 'q1' }, { digit: '2', label: 'Support', queueName: 'Support', queueId: 'q2' }],
  };
  assert.deepEqual(validateFlow(inboundCallModel(params)), []);
  const flow = await build('inbound_call', params);
  assert.deepEqual(kinds(flow.start), ['play', 'jumpToMenu']);
  assert.deepEqual(flow.menus[0].choices.map((c) => [c.digit, c.target.actions[0].queueId]), [['1', 'q1'], ['2', 'q2']]);

  const noGreeting = await build('inbound_call', { ...params, greeting: '' });
  assert.equal(noGreeting.start, noGreeting.menus[0]);
});

test('call: two choices on the same digit are caught', () => {
  const option = { digit: '1', label: 'A', queueName: 'A', queueId: 'q' };
  const issues = validateFlow(inboundCallModel({ name: 'x', menuPrompt: 'Hi', menuOptions: [option, option] }));
  assert.ok(issues.some((i) => i.level !== 'warning'));
});

test('email and message: reply, transfer, and end if the transfer fails', async () => {
  const email = await build('inbound_email', { fromAddress: 'help@example.com', body: 'Say "hi"\nBye', queueId: 'q1' });
  const [reply, transfer] = email.startUpObject.actions;
  assert.equal(reply.from.expression, 'MakeEmailAddress("help@example.com")');
  assert.equal(reply.messageBody.string, 'Say "hi"\nBye');
  assert.equal(transfer.queueId, 'q1');
  assert.deepEqual(kinds(transfer.outputFailure), ['disconnect']);

  const noFrom = await build('inbound_email', { fromAddress: '', body: 'x', queueId: 'q1' });
  assert.equal(noFrom.startUpObject.actions[0].from.expression, undefined);

  const sms = await build('inbound_message', { replyText: 'Thanks', queueId: 'q2' });
  assert.deepEqual(kinds(sms.startUpObject), ['messageReply', 'queue']);
  assert.equal(sms.startUpObject.actions[0].messageBody.string, 'Thanks');
});

test('callback workflow takes the number as an input', async () => {
  const flow = await build('workflow', { queueId: 'q1' });
  assert.deepEqual(flow.variables, [{ name: 'Flow.callbackNumber', type: 'STRING', isInput: true }]);
  const [callback] = flow.startUpObject.actions;
  assert.equal(callback.callbackNumber.expression, 'ToPhoneNumber(Flow.callbackNumber)');
  assert.equal(callback.queue.queueId, 'q1');
  assert.deepEqual(kinds(flow.startUpObject), ['callback', 'endWorkflow']);
});

test('digital bot still builds, without publishing itself', async () => {
  const flow = await build('digital_bot', { greeting: 'Hi', menuPrompt: '?', menuOptions: [{ label: 'Billing', reply: 'ok' }], fallbackText: 'Sorry' });
  const menu = flow.startUpObject.actions[1];
  assert.deepEqual(kinds(menu.outputs.Billing), ['say', 'exitBot']);
  assert.deepEqual(kinds(menu.outputMaxNoMatches), ['say', 'exitBot']);
  assert.equal(flow.published, undefined);
});

test('hand-edited parameters are checked against the template', () => {
  const schema = {
    type: 'object', required: ['name', 'options'],
    properties: { name: { type: 'string' }, options: { type: 'array', items: { type: 'object', required: ['digit'], properties: { digit: { type: 'string' } } } } },
  };
  assert.equal(findParamProblem(schema, { name: 'a', options: [{ digit: '1' }] }), null);
  assert.equal(findParamProblem(schema, { name: 'a' }), 'params.options is missing.');
  assert.equal(findParamProblem(schema, { name: 'a', options: [] }), 'params.options needs at least one entry.');
  assert.equal(findParamProblem(schema, { name: 'a', options: [{ digit: 1 }] }), 'params.options[0].digit must be a string.');
  assert.equal(findParamProblem(schema, null), 'params must be an object.');
});
