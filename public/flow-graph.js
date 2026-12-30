// The flow model behind "Build from a diagram": what a step is, which exits it can have, and what
// still has to be fixed before it can be built. Loaded by the browser (window.FlowGraph) for live
// feedback while reviewing, and required by the server, which re-checks everything on deploy.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.FlowGraph = factory();
})(typeof self !== 'undefined' ? self : this, () => {
  // `exits`: branches a step can have. The first one is where a plain unlabelled arrow goes.
  // `required`: exits that should be drawn; a missing one gets a warning and ends the call.
  const STEP_TYPES = {
    message: { label: 'Play message', exits: ['next'], required: ['next'] },
    menu: { label: 'Menu', exits: ['choice'], required: [] },
    collect_input: { label: 'Collect digits', exits: ['success', 'failure'], required: ['success'] },
    decision: { label: 'Decision', exits: ['yes', 'no'], required: ['yes', 'no'] },
    schedule: { label: 'Business hours check', exits: ['open', 'closed', 'holiday', 'emergency'], required: ['open', 'closed'] },
    transfer_queue: { label: 'Transfer to queue', exits: ['failure'], required: [] },
    transfer_number: { label: 'Transfer to number', exits: ['failure'], required: [] },
    system_step: { label: 'System step (manual)', exits: ['success', 'failure'], required: ['success'] },
    disconnect: { label: 'Hang up', exits: [], required: [] },
  };
  const BRANCHES = ['next', 'choice', 'yes', 'no', 'open', 'closed', 'holiday', 'emergency', 'success', 'failure'];
  const MAX_STEPS = 150;

  const str = (value) => (value === undefined || value === null ? '' : String(value).trim());

  function normalizeBranch(type, branch) {
    const { exits } = STEP_TYPES[type];
    if (exits.includes(branch)) return branch;
    if (type === 'schedule' && branch === 'yes') return 'open';
    if (type === 'schedule' && branch === 'no') return 'closed';
    if ((type === 'system_step' || type === 'collect_input') && branch === 'yes') return 'success';
    if ((type === 'system_step' || type === 'collect_input') && branch === 'no') return 'failure';
    if (branch === 'next' && type !== 'transfer_queue' && type !== 'transfer_number') return exits[0] || branch;
    return branch; // not valid for this step; validateFlow reports it
  }

  // Coerces untrusted input (AI output, or a request body) into the exact shape used everywhere else.
  function normalizeFlow(raw) {
    const input = raw && typeof raw === 'object' ? raw : {};
    const steps = (Array.isArray(input.steps) ? input.steps : []).filter((s) => s && typeof s === 'object').map((s) => {
      const type = Object.hasOwn(STEP_TYPES, s.type) ? s.type : 'system_step';
      return {
        id: str(s.id),
        type,
        label: str(s.label),
        text: str(s.text),
        queueName: str(s.queueName),
        queueId: str(s.queueId),
        phoneNumber: str(s.phoneNumber),
        scheduleGroupName: str(s.scheduleGroupName),
        scheduleGroupId: str(s.scheduleGroupId),
        condition: str(s.condition),
        next: (Array.isArray(s.next) ? s.next : []).filter((n) => n && typeof n === 'object').map((n) => ({
          to: str(n.to),
          branch: normalizeBranch(type, str(n.branch) || 'next'),
          digit: str(n.digit),
          label: str(n.label),
        })),
      };
    });
    return {
      name: str(input.name),
      description: str(input.description),
      language: str(input.language) || 'en-us',
      start: str(input.start) || (steps[0] ? steps[0].id : ''),
      steps,
    };
  }

  function reachableIds(flow) {
    const byId = new Map(flow.steps.map((s) => [s.id, s]));
    const seen = new Set();
    const stack = [flow.start];
    while (stack.length) {
      const id = stack.pop();
      if (seen.has(id) || !byId.has(id)) continue;
      seen.add(id);
      byId.get(id).next.forEach((n) => stack.push(n.to));
    }
    return seen;
  }

  // Playing messages in a circle with nothing for the caller to do would never end.
  function endlessLoopIds(flow) {
    const passive = new Map(
      flow.steps.filter((s) => s.type === 'message').map((s) => [s.id, s.next.map((n) => n.to)])
    );
    return [...passive.keys()].filter((startId) => {
      const seen = new Set();
      const stack = [...passive.get(startId)];
      while (stack.length) {
        const id = stack.pop();
        if (id === startId) return true;
        if (seen.has(id) || !passive.has(id)) continue;
        seen.add(id);
        stack.push(...passive.get(id));
      }
      return false;
    });
  }

  // Issue levels:
  //   error   - cannot be built at all
  //   publish - can be saved as a draft to finish in Architect, but not published
  //   warning - will be built, but probably worth a look
  function validateFlow(flow) {
    const issues = [];
    const add = (level, stepId, message) => issues.push({ level, stepId, message });

    if (!flow.name) add('error', null, 'Give the flow a name.');
    if (!flow.steps.length) {
      add('error', null, 'There are no steps to build.');
      return issues;
    }
    if (flow.steps.length > MAX_STEPS) add('error', null, `Too many steps (${flow.steps.length}, the limit is ${MAX_STEPS}). Split the diagram into several flows.`);

    const ids = new Set();
    flow.steps.forEach((s) => {
      if (!s.id || ids.has(s.id)) add('error', s.id || null, 'Every step needs its own unique ID.');
      ids.add(s.id);
    });
    if (!ids.has(flow.start)) add('error', null, 'Choose which step the call starts with.');

    const reachable = reachableIds(flow);
    const loops = new Set(endlessLoopIds(flow));

    flow.steps.forEach((s) => {
      if (!reachable.has(s.id)) {
        add('warning', s.id, 'Nothing leads to this step, so it will be left out.');
        return;
      }
      const def = STEP_TYPES[s.type];

      s.next.forEach((n) => {
        if (!ids.has(n.to)) add('error', s.id, 'One of the exits has no destination step.');
        if (!def.exits.includes(n.branch)) {
          add('error', s.id, s.type === 'disconnect' ? 'A hang-up ends the call, so it cannot lead anywhere.' : `"${def.label}" has no "${n.branch}" exit.`);
        }
      });

      if (s.type === 'menu') {
        const digits = s.next.map((n) => n.digit);
        if (!digits.length) add('error', s.id, 'The menu has no choices.');
        if (digits.some((d) => !/^[0-9*#]$/.test(d))) add('error', s.id, 'Every menu choice needs one key: 0-9, * or #.');
        const dupes = digits.filter((d, i) => d && digits.indexOf(d) !== i);
        if (dupes.length) add('error', s.id, `Key ${dupes[0]} is used more than once.`);
      } else {
        const branches = s.next.map((n) => n.branch);
        const dupes = branches.filter((b, i) => branches.indexOf(b) !== i);
        if (dupes.length) add('error', s.id, `There is more than one "${dupes[0]}" exit. Use a menu or a decision to split the call.`);
        def.required.filter((b) => !branches.includes(b)).forEach((b) => {
          add('warning', s.id, b === 'next' || def.required.length === 1
            ? 'Nothing follows this step, so the call will hang up here.'
            : `There is no "${b}" exit, so the call will hang up in that case.`);
        });
      }

      if (['message', 'menu', 'collect_input'].includes(s.type) && !s.text) add('publish', s.id, 'Write what the caller hears.');
      if (s.type === 'transfer_queue' && !s.queueId) {
        add('publish', s.id, s.queueName ? `No queue in this org matches "${s.queueName}". Choose one.` : 'Choose a queue.');
      }
      if (s.type === 'transfer_number' && !/^\+?[0-9][0-9 ().-]{2,}$/.test(s.phoneNumber)) add('publish', s.id, 'Enter the phone number to transfer to.');
      if (s.type === 'schedule' && !s.scheduleGroupId) {
        add('publish', s.id, s.scheduleGroupName ? `No schedule group in this org matches "${s.scheduleGroupName}". Choose one.` : 'Choose a schedule group.');
      }
      if (s.type === 'decision' && !s.condition) add('publish', s.id, 'Enter the Architect expression that decides Yes or No.');
      if (s.type === 'system_step') add('publish', s.id, 'Needs a data action set up in Architect. A draft keeps its place in the flow.');
      if (loops.has(s.id)) add('error', s.id, 'These messages lead back to each other, so the call would never end.');
    });
    return issues;
  }

  // Finds the org resource a name on a diagram refers to. Exact name first, then ignoring case,
  // punctuation and filler words ("Sales queue" -> "Sales"). Never picks between two candidates.
  function matchByName(name, entities) {
    const wanted = str(name);
    if (!wanted) return null;
    const exact = entities.filter((e) => str(e.name) === wanted);
    if (exact.length === 1) return exact[0];
    const plain = (v) => str(v).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    const loose = (v) => plain(v).replace(/\b(queue|team|department|dept|schedule|group)\b/g, ' ').replace(/\s+/g, ' ').trim();
    for (const key of [plain, loose]) {
      if (!key(wanted)) continue;
      const found = entities.filter((e) => key(e.name) === key(wanted));
      if (found.length) return found.length === 1 ? found[0] : null;
    }
    return null;
  }

  return { STEP_TYPES, BRANCHES, normalizeBranch, normalizeFlow, reachableIds, validateFlow, matchByName };
});
