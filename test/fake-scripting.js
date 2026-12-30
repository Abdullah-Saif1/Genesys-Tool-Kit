// Stand-in for the Architect Scripting SDK that records what the builder asks for. Containers hold
// actions as plain objects, so a built flow can be inspected without a Genesys org.
module.exports = function createFakeScripting() {
  const value = () => ({
    setExpression(text) { this.expression = text; },
    setExpressionString(text) { this.string = text; },
    setLiteralTrue() { this.literal = true; },
    async setLiteralByQueueIdAsync(id) { this.queueId = id; },
  });
  const createStateFlow = async (name, description) => Object.assign(flow, { name, description, startUpObject: container() });
  const flow = { tasks: [], menus: [], variables: [], start: null, dataTypes: { string: 'STRING' } };
  const container = () => ({ actions: [] });
  const add = (target, action) => {
    if (target.actions.some((a) => ['jumpToTask', 'jumpToMenu', 'disconnect', 'endWorkflow', 'exitBot'].includes(a.kind))) {
      throw new Error(`"${action.kind}" added after the call already left this path`);
    }
    target.actions.push(action);
    return action;
  };
  flow.addVariable = (name, type) => { const v = { name, type }; flow.variables.push(v); return v; };
  flow.validateAsync = async () => ({ hasErrors: false, issues: [] });
  flow.publishAsync = async () => { flow.published = true; flow.id = 'flow-1'; };
  flow.checkInAsync = async () => { flow.draft = true; flow.id = 'flow-1'; };

  const scripting = {
    languages: { archLanguages: { getByLanguageTag: (tag) => ({ tag }) } },
    factories: {
      archFactoryFlows: {
        createFlowInboundCallAsync: async (name, description, language) => Object.assign(flow, { name, description, language }),
        createFlowInboundEmailAsync: createStateFlow,
        createFlowInboundShortMessageAsync: createStateFlow,
        createFlowWorkflowAsync: createStateFlow,
        createFlowDigitalBotAsync: createStateFlow,
      },
      archFactoryTasks: {
        addTask: (f, name, start) => { const t = { name, ...container() }; f.tasks.push(t); if (start) f.start = t; return t; },
      },
      archFactoryMenus: {
        addMenu: (f, name, text, start) => { const m = { name, text, choices: [] }; f.menus.push(m); if (start) f.start = m; return m; },
        addMenuJumpToTask: (menu, name, digit, task) => { if (!task) throw new Error('missing task'); menu.choices.push({ name, digit, target: task }); },
        addMenuJumpToMenu: (menu, name, digit, other) => { if (!other) throw new Error('missing menu'); menu.choices.push({ name, digit, target: other }); },
      },
      archFactoryActions: {
        addActionPlayAudio: (c, name, text) => add(c, { kind: 'play', name, text }),
        addActionDisconnect: (c, name) => add(c, { kind: 'disconnect', name }),
        addActionJumpToTask: (c, name, target) => add(c, { kind: 'jumpToTask', target }),
        addActionJumpToMenu: (c, name, target) => add(c, { kind: 'jumpToMenu', target }),
        addActionDecision: (c, name, condition) => add(c, { kind: 'decision', name, condition, outputYes: container(), outputNo: container() }),
        addActionCollectInput: (c, name, text, variable) =>
          add(c, { kind: 'collect', name, text, variable, setDigitsRange() {}, outputSuccess: container(), outputFailure: container() }),
        addActionCallData: (c, name) => add(c, { kind: 'data', name, outputSuccess: container(), outputFailure: container(), outputTimeout: container() }),
        addActionTransferToAcd: (c, name, text) => {
          const a = { kind: 'queue', name, text, outputFailure: container() };
          a.setLiteralByQueueIdAsync = async (id) => { a.queueId = id; };
          return add(c, a);
        },
        addActionSendAutoReply: (c, name) => add(c, { kind: 'emailReply', name, from: value(), messageBody: value() }),
        addActionSendResponse: (c, name) => add(c, { kind: 'messageReply', name, messageBody: value() }),
        addActionCreateCallback: (c, name) => add(c, { kind: 'callback', name, callbackNumber: value(), queue: value() }),
        addActionEndWorkflow: (c, name) => add(c, { kind: 'endWorkflow', name }),
        addActionCommunicate: (c, name) => add(c, { kind: 'say', name, communication: value() }),
        addActionExitBotFlow: (c, name) => add(c, { kind: 'exitBot', name }),
        addActionDigitalMenu: (c, name) => {
          const outputs = {};
          return add(c, {
            kind: 'botMenu', name, outputs, question: value(), customizeNoMatch: value(), outputMaxNoMatches: container(),
            addChoice: (label) => { outputs[label] = container(); },
            getOutputByName: (label) => outputs[label],
          });
        },
        addActionTransferToNumber: (c, name, text, number) => add(c, { kind: 'number', name, text, number, outputFailure: container() }),
        addActionEvaluateScheduleGroup: (c, name) => {
          const a = { kind: 'schedule', name, outputOpen: container(), outputClosed: container(), outputHoliday: container(), outputEmergency: container() };
          a.setScheduleGroupByIdAsync = async (id) => { a.groupId = id; };
          return add(c, a);
        },
      },
    },
  };
  return { scripting, flow };
};
