// "Generate a flow": hand-authored templates that the AI fills in from a plain-text description.
// Each builder takes the reviewed parameters and returns an unsaved flow; the /deploy route checks
// and publishes it. Queues arrive as ids in `params`, already looked up by name.

const { normalizeFlow } = require('./public/flow-graph');
const { buildFlowFromGraph } = require('./diagram');

function escapeExpressionString(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

// The IVR menu is a small diagram: greeting -> menu -> one queue per digit.
function inboundCallModel(params) {
  const queues = params.menuOptions.map((option, i) => ({
    id: `queue_${i}`,
    type: 'transfer_queue',
    label: option.label,
    queueName: option.queueName,
    queueId: option.queueId,
    next: [],
  }));
  const menu = {
    id: 'menu',
    type: 'menu',
    label: 'Main Menu',
    text: params.menuPrompt,
    next: params.menuOptions.map((option, i) => ({ to: `queue_${i}`, branch: 'choice', digit: String(option.digit), label: option.label })),
  };
  const greeting = params.greeting
    ? [{ id: 'greeting', type: 'message', label: 'Greeting', text: params.greeting, next: [{ to: 'menu', branch: 'next' }] }]
    : [];
  return normalizeFlow({ name: params.name, description: params.description, steps: [...greeting, menu, ...queues] });
}

async function buildInboundCallMenuFlow(scripting, params) {
  return buildFlowFromGraph(scripting, inboundCallModel(params));
}

// Ends `state` by handing the conversation to the queue, or ending it if that isn't possible.
async function transferToQueue(archFactoryActions, state, queueId) {
  const transfer = archFactoryActions.addActionTransferToAcd(state, 'Transfer to Queue');
  await transfer.setLiteralByQueueIdAsync(queueId);
  archFactoryActions.addActionDisconnect(transfer.outputFailure, 'Transfer Failed');
}

async function buildInboundEmailAutoReplyFlow(scripting, params) {
  const { archFactoryFlows, archFactoryActions } = scripting.factories;
  const flow = await archFactoryFlows.createFlowInboundEmailAsync(params.name, params.description || '');

  // Genesys writes the subject itself: this action replies to the customer's email and has no subject setting.
  const reply = archFactoryActions.addActionSendAutoReply(flow.startUpObject, 'Auto Reply');
  if (params.fromAddress) reply.from.setExpression(`MakeEmailAddress("${escapeExpressionString(params.fromAddress)}")`);
  reply.messageBody.setExpressionString(params.body);

  await transferToQueue(archFactoryActions, flow.startUpObject, params.queueId);
  return flow;
}

async function buildInboundMessageAutoReplyFlow(scripting, params) {
  const { archFactoryFlows, archFactoryActions } = scripting.factories;
  const flow = await archFactoryFlows.createFlowInboundShortMessageAsync(params.name, params.description || '');

  const reply = archFactoryActions.addActionSendResponse(flow.startUpObject, 'Auto Reply');
  reply.messageBody.setExpressionString(params.replyText);

  await transferToQueue(archFactoryActions, flow.startUpObject, params.queueId);
  return flow;
}

async function buildCallbackWorkflowFlow(scripting, params) {
  const { archFactoryFlows, archFactoryActions } = scripting.factories;
  const flow = await archFactoryFlows.createFlowWorkflowAsync(params.name, params.description || '');

  // A workflow has no caller of its own, so whatever starts it (a trigger or the API) passes the number in.
  const stringType = Object.entries(flow.dataTypes).find(([key]) => key.toLowerCase() === 'string');
  if (!stringType) throw new Error('Architect did not offer a string variable type for this flow.');
  const number = flow.addVariable('Flow.callbackNumber', stringType[1], 'Phone number to call back, e.g. +13175550100');
  number.isInput = true;

  const callback = archFactoryActions.addActionCreateCallback(flow.startUpObject, 'Create Callback');
  callback.callbackNumber.setExpression('ToPhoneNumber(Flow.callbackNumber)');
  await callback.queue.setLiteralByQueueIdAsync(params.queueId);

  archFactoryActions.addActionEndWorkflow(flow.startUpObject, 'End');
  return flow;
}

async function buildDigitalBotFlow(scripting, params) {
  const { archFactoryFlows, archFactoryActions } = scripting.factories;

  const flow = await archFactoryFlows.createFlowDigitalBotAsync(params.name, params.description || '');
  // "Initial Greeting" (ArchStateBot) is auto-created as the startup object.
  const initialState = flow.startUpObject;

  const greeting = archFactoryActions.addActionCommunicate(initialState, 'Greeting');
  greeting.communication.setExpression(`"${escapeExpressionString(params.greeting)}"`);

  const menu = archFactoryActions.addActionDigitalMenu(initialState, 'Topic Menu');
  menu.question.setExpression(`"${escapeExpressionString(params.menuPrompt)}"`);

  for (const option of params.menuOptions) {
    menu.addChoice(option.label);
    // getOutputByName requires the `true` (dynamic-outputs) flag for choices added at runtime.
    const output = menu.getOutputByName(option.label, true);
    const reply = archFactoryActions.addActionCommunicate(output, `${option.label} Reply`);
    reply.communication.setExpression(`"${escapeExpressionString(option.reply)}"`);
    archFactoryActions.addActionExitBotFlow(output, `Exit After ${option.label}`);
  }

  // Free-text fallback: anything that doesn't match a menu choice lands here.
  menu.customizeNoMatch.setLiteralTrue();
  menu.outputMaxNoMatches.enabled = true;
  const fallbackPath = menu.outputMaxNoMatches;
  const fallback = archFactoryActions.addActionCommunicate(fallbackPath, 'Fallback');
  fallback.communication.setExpression(`"${escapeExpressionString(params.fallbackText)}"`);
  archFactoryActions.addActionExitBotFlow(fallbackPath, 'Exit After Fallback');

  return flow;
}

// `gcType` is the flow type's name in the Genesys API.
const FLOW_TYPES = {
  inbound_call: { label: 'Inbound Call (IVR menu)', gcType: 'inboundcall', builder: buildInboundCallMenuFlow },
  inbound_email: { label: 'Inbound Email (auto-reply)', gcType: 'inboundemail', builder: buildInboundEmailAutoReplyFlow },
  inbound_message: { label: 'Inbound Message / SMS (auto-reply)', gcType: 'inboundshortmessage', builder: buildInboundMessageAutoReplyFlow },
  workflow: { label: 'Callback Workflow', gcType: 'workflow', builder: buildCallbackWorkflowFlow },
  digital_bot: { label: 'Digital Bot (webchat/text menu + fallback)', gcType: 'digitalbot', builder: buildDigitalBotFlow },
};

// First place where hand-edited parameters no longer fit the template's schema, or null.
function findParamProblem(schema, value, path = 'params') {
  const actual = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
  if (actual !== schema.type) return `${path} must be ${/^[aeiou]/.test(schema.type) ? 'an' : 'a'} ${schema.type}.`;
  if (actual === 'array') {
    if (!value.length) return `${path} needs at least one entry.`;
    for (const [i, item] of value.entries()) {
      const problem = findParamProblem(schema.items, item, `${path}[${i}]`);
      if (problem) return problem;
    }
  }
  if (actual === 'object') {
    for (const key of schema.required) {
      if (value[key] === undefined) return `${path}.${key} is missing.`;
      const problem = findParamProblem(schema.properties[key], value[key], `${path}.${key}`);
      if (problem) return problem;
    }
  }
  return null;
}

module.exports = { FLOW_TYPES, inboundCallModel, findParamProblem };
