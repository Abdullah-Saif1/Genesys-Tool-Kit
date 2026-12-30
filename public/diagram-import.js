// Architect tab: "Build a flow from a diagram". Upload -> AI reads it -> publish straight away when
// nothing is unclear, otherwise review and fix first. Relies on the helpers in app.js and on the
// flow model and validation in flow-graph.js.
(() => {
  const { STEP_TYPES, normalizeBranch, reachableIds, validateFlow } = window.FlowGraph;
  const $ = (id) => document.getElementById(id);

  const MAX_BYTES = 3 * 1024 * 1024; // leaves room for base64 within Vercel's 4.5 MB request cap
  const MAX_SIDE = 2576; // enough to read small labels; larger pictures only make the upload slower
  const LANGUAGES = [
    ['en-us', 'English (US)'], ['en-gb', 'English (UK)'], ['en-au', 'English (Australia)'],
    ['ar', 'Arabic'], ['ar-ae', 'Arabic (UAE)'], ['ar-eg', 'Arabic (Egypt)'], ['ar-sa', 'Arabic (Saudi Arabia)'],
    ['fr-fr', 'French'], ['fr-ca', 'French (Canada)'], ['de-de', 'German'], ['es-es', 'Spanish'], ['es-us', 'Spanish (US)'],
    ['it-it', 'Italian'], ['nl-nl', 'Dutch'], ['pl-pl', 'Polish'], ['pt-br', 'Portuguese (Brazil)'],
    ['pt-pt', 'Portuguese'], ['tr-tr', 'Turkish'], ['hi-in', 'Hindi'], ['ur-pk', 'Urdu'], ['ja-jp', 'Japanese'],
    ['zh-cn', 'Chinese (Simplified)'],
  ];
  const BRANCH_LABELS = {
    next: 'Then', yes: 'Yes', no: 'No', open: 'Open', closed: 'Closed', holiday: 'Holiday',
    emergency: 'Emergency', success: 'Success', failure: 'If it fails',
  };

  let upload = null; // { mimeType, data, previewUrl, name }
  let flow = null;
  let org = { queues: [], scheduleGroups: [], uncertain: [] };

  // ---- choosing a file ----

  const toDataUrl = (blob) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('That file could not be read.'));
    reader.readAsDataURL(blob);
  });

  function loadImage(url) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('That picture could not be opened.'));
      img.src = url;
    });
  }

  // Shrinks big photos, and puts transparent exports (draw.io's default) on white: their black lines
  // would otherwise reach the model on a black background.
  async function prepareImage(file) {
    const objectUrl = URL.createObjectURL(file);
    try {
      const img = await loadImage(objectUrl);
      let scale = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        for (const [type, quality] of [['image/png'], ['image/jpeg', 0.9]]) {
          const blob = await new Promise((resolve) => canvas.toBlob(resolve, type, quality));
          if (blob && blob.size <= MAX_BYTES) return blob;
        }
        scale *= 0.7;
      }
      throw new Error('That picture is too large. Export it at a smaller size.');
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }

  async function chooseFile(file) {
    if (!file) return;
    showError('diagramError', '');
    try {
      let blob = file;
      if (['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) blob = await prepareImage(file);
      else if (file.type !== 'application/pdf') throw new Error('Choose a PNG, JPEG, WebP or PDF file.');
      else if (file.size > MAX_BYTES) throw new Error('That PDF is over 3 MB. Export only the page with the diagram, or use a picture.');
      const dataUrl = await toDataUrl(blob);
      setUpload({ mimeType: blob.type, data: dataUrl.slice(dataUrl.indexOf(',') + 1), previewUrl: dataUrl, name: file.name || 'Pasted picture' });
    } catch (err) {
      showError('diagramError', err.message);
    }
  }

  function setUpload(next) {
    upload = next;
    $('diagramDrop').classList.toggle('hidden', !!upload);
    $('diagramChosen').classList.toggle('hidden', !upload);
    $('diagramReadBtn').disabled = !upload;
    $('diagramFile').value = '';
    $('diagramDone').classList.add('hidden');
    if (!upload) return;
    $('diagramFileName').textContent = upload.name;
    const isImage = upload.mimeType.startsWith('image/');
    $('diagramThumb').classList.toggle('hidden', !isImage);
    if (isImage) $('diagramThumb').src = upload.previewUrl;
  }

  const drop = $('diagramDrop');
  drop.addEventListener('click', () => $('diagramFile').click());
  $('diagramFile').addEventListener('change', (e) => chooseFile(e.target.files[0]));
  $('diagramRemoveBtn').addEventListener('click', () => setUpload(null));
  ['dragenter', 'dragover'].forEach((type) => drop.addEventListener(type, (e) => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((type) => drop.addEventListener(type, () => drop.classList.remove('over')));
  drop.addEventListener('drop', (e) => { e.preventDefault(); chooseFile(e.dataTransfer.files[0]); });
  document.addEventListener('paste', (e) => {
    if ($('tab-architect').classList.contains('hidden') || flow) return;
    const file = [...((e.clipboardData && e.clipboardData.files) || [])][0];
    if (file) { e.preventDefault(); chooseFile(file); }
  });

  // ---- reading and building ----

  $('diagramReadBtn').addEventListener('click', async () => {
    showError('diagramError', '');
    $('diagramDone').classList.add('hidden');
    const button = $('diagramReadBtn');
    $('diagramRemoveBtn').disabled = true;
    try {
      const result = await withBusy(button, 'Reading the diagram…', () =>
        architectApi('POST', '/diagram/read', {
          file: { mimeType: upload.mimeType, data: upload.data },
          notes: $('diagramNotes').value,
        })
      );
      flow = result.flow;
      org = result;
      openReview();
      const clear = !validateFlow(flow).length && !org.uncertain.length;
      if (clear && $('diagramAutoBuild').checked) await deploy('publish');
    } catch (err) {
      showError('diagramError', err.message);
    } finally {
      $('diagramRemoveBtn').disabled = false;
    }
  });

  async function deploy(mode) {
    showError('diagramDeployError', '');
    const button = $(mode === 'publish' ? 'diagramPublishBtn' : 'diagramDraftBtn');
    const others = ['diagramPublishBtn', 'diagramDraftBtn', 'diagramDiscardBtn'].map($).filter((b) => b !== button);
    others.forEach((b) => { b.disabled = true; });
    let done = false;
    try {
      const result = await withBusy(button, mode === 'publish' ? 'Publishing…' : 'Saving…', () =>
        architectApi('POST', '/diagram/deploy', { flow, mode })
      );
      done = true;
      showDone(result);
      closeReview();
      setUploadAfterBuild();
      resetArchitectFlows().catch(() => {});
    } catch (err) {
      showError('diagramDeployError', err.message);
    } finally {
      others.forEach((b) => { b.disabled = false; });
      if (!done) refresh();
    }
  }

  function setUploadAfterBuild() {
    const message = $('diagramDone');
    setUpload(null);
    message.classList.remove('hidden');
    $('diagramNotes').value = '';
  }

  function showDone(result) {
    const box = $('diagramDone');
    box.innerHTML = '';
    const text = result.published
      ? `"${result.flow.name}" is published. No calls reach it until you assign it to a call route.`
      : `"${result.flow.name}" is saved as a draft.${result.flow.problems.length ? ` ${result.flow.problems.length} item(s) left to finish in Architect.` : ''}`;
    const content = el('div', {}, [el('span', { text })]);
    if (/^https:\/\//.test(result.flow.url || '')) {
      content.appendChild(document.createTextNode(' '));
      content.appendChild(el('a', { href: result.flow.url, target: '_blank', rel: 'noopener', text: 'Open in Architect' }));
    }
    box.appendChild(content);
  }

  $('diagramPublishBtn').addEventListener('click', () => deploy('publish'));
  $('diagramDraftBtn').addEventListener('click', () => deploy('draft'));
  $('diagramDiscardBtn').addEventListener('click', async () => {
    const ok = await confirmModal({ title: 'Discard this flow?', message: 'The steps read from the diagram will be lost. Nothing has been created in Genesys Cloud.', confirmLabel: 'Discard' });
    if (ok) closeReview();
  });

  // ---- review ----

  function openReview() {
    $('diagramUpload').classList.add('hidden');
    $('diagramReview').classList.remove('hidden');
    showError('diagramDeployError', '');
    const preview = $('diagramPreview');
    preview.innerHTML = '';
    preview.appendChild(
      upload.mimeType === 'application/pdf'
        ? el('object', { data: upload.previewUrl, type: 'application/pdf', 'aria-label': 'Uploaded diagram' })
        : el('img', { src: upload.previewUrl, alt: 'Uploaded diagram' })
    );
    $('diagramName').value = flow.name;
    fillSelect($('diagramLanguage'), LANGUAGES, flow.language.toLowerCase());
    flow.language = $('diagramLanguage').value;
    render();
  }

  function closeReview() {
    flow = null;
    $('diagramReview').classList.add('hidden');
    $('diagramUpload').classList.remove('hidden');
  }

  // `options`: [value, label] pairs. A current value outside the list is kept as an extra option.
  function fillSelect(select, options, value) {
    select.innerHTML = '';
    const known = options.some(([v]) => v === value);
    (known || !value ? options : [...options, [value, value]]).forEach(([v, label]) => select.appendChild(el('option', { value: v, text: label })));
    select.value = value;
    return select;
  }

  const stepTitle = (step) => `${flow.steps.indexOf(step) + 1}. ${step.label || STEP_TYPES[step.type].label}`;
  const stepOptions = () => [['', 'Choose a step…'], ...flow.steps.map((s) => [s.id, stepTitle(s)])];

  $('diagramName').addEventListener('input', (e) => { flow.name = e.target.value.trim(); refresh(); });
  $('diagramLanguage').addEventListener('change', (e) => { flow.language = e.target.value; });
  $('diagramStart').addEventListener('change', (e) => { flow.start = e.target.value; refresh(); });
  $('diagramAddStepBtn').addEventListener('click', () => {
    let n = flow.steps.length + 1;
    while (flow.steps.some((s) => s.id === `s${n}`)) n += 1;
    flow.steps.push({ id: `s${n}`, type: 'message', label: '', text: '', queueName: '', queueId: '', phoneNumber: '', scheduleGroupName: '', scheduleGroupId: '', condition: '', next: [] });
    render();
    $('diagramSteps').lastElementChild.querySelector('input').focus();
  });

  // Redraws the step list. Typing only calls refresh(), which leaves the inputs (and focus) alone.
  function render() {
    fillSelect($('diagramStart'), stepOptions(), flow.start);
    const list = $('diagramSteps');
    list.innerHTML = '';
    flow.steps.forEach((step) => list.appendChild(stepCard(step)));
    refresh();
  }

  function input(step, key, placeholder, tag = 'input') {
    const node = el(tag, { class: 'text-input', placeholder, 'aria-label': placeholder, dir: 'auto', style: 'width:100%', ...(tag === 'textarea' ? { rows: '2' } : { type: 'text' }) });
    node.value = step[key];
    node.addEventListener('input', () => { step[key] = node.value.trim(); refresh(); });
    return el('div', { class: 'body' }, [node]);
  }

  function resourceSelect(step, key, entities, label) {
    const select = el('select', { class: 'text-input', style: 'width:100%', 'aria-label': label });
    fillSelect(select, [['', `${label}…`], ...entities.map((e) => [e.id, e.name])], step[key]);
    select.addEventListener('change', () => { step[key] = select.value; refresh(); });
    return el('div', { class: 'body' }, [select]);
  }

  function stepCard(step) {
    const label = el('input', { type: 'text', class: 'text-input', 'aria-label': 'Step name', placeholder: 'Step name', dir: 'auto' });
    label.value = step.label;
    label.addEventListener('input', () => { step.label = label.value.trim(); refresh(); });
    label.addEventListener('change', render); // other steps show this name in their exits

    const type = el('select', { class: 'text-input', 'aria-label': 'Step type' });
    fillSelect(type, Object.entries(STEP_TYPES).map(([id, def]) => [id, def.label]), step.type);
    type.addEventListener('change', () => {
      step.type = type.value;
      const { exits } = STEP_TYPES[step.type];
      step.next.forEach((n, i) => {
        const same = normalizeBranch(step.type, n.branch);
        n.branch = exits.includes(same) ? same : exits[Math.min(i, exits.length - 1)];
      });
      if (!exits.length) step.next = [];
      render();
    });

    const remove = el('button', { type: 'button', class: 'btn btn-subtle', text: 'Remove', 'aria-label': `Remove step ${stepTitle(step)}` });
    remove.addEventListener('click', () => {
      flow.steps = flow.steps.filter((s) => s !== step);
      flow.steps.forEach((s) => { s.next = s.next.filter((n) => n.to !== step.id); });
      if (flow.start === step.id) flow.start = '';
      render();
    });

    const card = el('div', { class: 'diagram-step', 'data-step': step.id }, [
      el('div', { class: 'diagram-step-head' }, [el('span', { class: 'num', text: String(flow.steps.indexOf(step) + 1) }), label, type, remove]),
    ]);

    if (['message', 'menu', 'collect_input'].includes(step.type)) card.appendChild(input(step, 'text', 'What the caller hears', 'textarea'));
    if (step.type === 'transfer_queue') {
      card.appendChild(resourceSelect(step, 'queueId', org.queues, 'Queue'));
      card.appendChild(input(step, 'text', 'Message before the transfer (optional)'));
    }
    if (step.type === 'transfer_number') card.appendChild(input(step, 'phoneNumber', 'Phone number, e.g. +97125551234'));
    if (step.type === 'schedule') card.appendChild(resourceSelect(step, 'scheduleGroupId', org.scheduleGroups, 'Schedule group'));
    if (step.type === 'decision') card.appendChild(input(step, 'condition', 'Architect expression, e.g. Call.Ani == "tel:+97125551234"'));
    if (step.type === 'disconnect') card.appendChild(input(step, 'text', 'Goodbye message (optional)'));

    step.next.forEach((exit) => card.appendChild(exitRow(step, exit)));
    const { exits } = STEP_TYPES[step.type];
    const free = step.type === 'menu' ? 'choice' : exits.find((b) => !step.next.some((n) => n.branch === b));
    if (free) {
      const add = el('button', { type: 'button', class: 'btn btn-subtle', style: 'margin-top:8px', text: step.type === 'menu' ? '+ Add choice' : '+ Add exit' });
      add.addEventListener('click', () => {
        const digit = step.type === 'menu' ? [...'1234567890*#'].find((d) => !step.next.some((n) => n.digit === d)) || '' : '';
        step.next.push({ to: '', branch: free, digit, label: '' });
        render();
      });
      card.appendChild(add);
    }
    card.appendChild(el('div', { class: 'issues' }));
    return card;
  }

  function exitRow(step, exit) {
    const row = el('div', { class: 'diagram-exit' });
    if (step.type === 'menu') {
      const key = el('input', { type: 'text', class: 'text-input key', maxlength: '1', 'aria-label': 'Key to press' });
      key.value = exit.digit;
      key.addEventListener('input', () => { exit.digit = key.value.trim(); refresh(); });
      row.appendChild(el('span', { text: 'Press' }));
      row.appendChild(key);
    } else {
      const branch = el('select', { class: 'text-input branch', 'aria-label': 'Exit' });
      fillSelect(branch, STEP_TYPES[step.type].exits.map((b) => [b, BRANCH_LABELS[b]]), exit.branch);
      branch.addEventListener('change', () => { exit.branch = branch.value; render(); });
      row.appendChild(branch);
    }
    row.appendChild(el('span', { text: '→' }));
    const target = el('select', { class: 'text-input target', 'aria-label': 'Goes to' });
    fillSelect(target, stepOptions(), exit.to);
    target.addEventListener('change', () => { exit.to = target.value; refresh(); });
    row.appendChild(target);
    const remove = el('button', { type: 'button', class: 'btn btn-subtle', text: '×', 'aria-label': 'Remove this exit' });
    remove.addEventListener('click', () => { step.next = step.next.filter((n) => n !== exit); render(); });
    row.appendChild(remove);
    return row;
  }

  // Re-checks the flow and updates messages and buttons in place.
  function refresh() {
    if (!flow) return;
    const issues = validateFlow(flow);
    const reachable = reachableIds(flow);
    $('diagramSteps').querySelectorAll('.diagram-step').forEach((card) => {
      const mine = issues.filter((i) => i.stepId === card.dataset.step);
      card.classList.toggle('needs-fix', mine.some((i) => i.level !== 'warning'));
      card.classList.toggle('left-out', !reachable.has(card.dataset.step));
      const box = card.querySelector('.issues');
      box.innerHTML = '';
      mine.forEach((i) => box.appendChild(el('p', { class: `diagram-issue${i.level === 'warning' ? ' warning' : ''}`, text: i.message })));
    });

    const errors = issues.filter((i) => i.level === 'error').length;
    const publishOnly = issues.filter((i) => i.level === 'publish').length;
    $('diagramPublishBtn').disabled = errors + publishOnly > 0;
    $('diagramDraftBtn').disabled = errors > 0;

    const things = (n) => (n === 1 ? '1 thing' : `${n} things`);
    let headline = `${flow.steps.length} steps read. Everything is ready to publish.`;
    if (errors) headline = `Fix ${things(errors + publishOnly)} below before building.`;
    else if (publishOnly) headline = `Fix ${things(publishOnly)} below to publish, or save a draft and finish in Architect.`;
    const status = $('diagramStatus');
    const notes = [...issues.filter((i) => !i.stepId).map((i) => i.message), ...org.uncertain];
    status.className = `alert ${errors || publishOnly || notes.length ? 'alert-warn' : 'alert-info'}`;
    status.innerHTML = '';
    const content = el('div', {}, [el('b', { text: headline })]);
    if (notes.length) {
      if (org.uncertain.length) content.appendChild(el('div', { style: 'margin-top:6px', text: 'Compare these with the diagram:' }));
      content.appendChild(el('ul', {}, notes.map((text) => el('li', { text, dir: 'auto' }))));
    }
    status.appendChild(content);
  }
})();
