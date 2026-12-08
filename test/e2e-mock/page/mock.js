// Mock of the Proton Docs host UI for the phase 2 e2e tests.
//
// Query parameters (besides the real type, mode, volumeId, linkId):
//   kind=sheet         the node is a Sheet; default doc. Like the real host, a Sheet's header has
//                      only the title input `sheet-name-input` (no dropdown, no download test ids);
//                      the editor iframe is sheet-editor.html with its own File > Download menu,
//                      which asks this page (postMessage) to download, like the real bridge. The
//                      header follows the real node kind, not `type` (an assumption about the app).
//   menubar=button     (Sheet) the editor's top-level entries are plain buttons, no menubar role.
//   submenu=hover      (Sheet) File > Download opens its submenu on hover only (click ignored).
//   menudelay=<ms>     (Sheet) time before the editor renders its menubar (default 200).
//   title=<name>       document title; downloads are named "<title>.<ext>" like the real app.
//   body=<text>        extra text in every download (a document edited in Proton).
//   dialog=trashed     the uncloseable "<title> is in trash" modal; dialog=upsell: another modal.
//   redirect=login     handled by the test server (302 to /account.proton.me/login).
//   redirect=bounce    handled by the test server (302 to the SSO-hop page, back after 1 s);
//   redirect=stuck     the same hop page, which then never leaves.
//   hopafter=<ms>      <ms> after the header appears, the page goes through the SSO-hop page
//                      and comes back (without hopafter): a hop after readiness.
//   external=<url>     the page requests <url> (must be blocked by the origin allowlist).
//   nodownload=1       format entries do nothing (download never starts; Sheets too).
//   noodt=1            Docs menu without download-odt (feature flag off).
//   delay=<ms>         time before the header appears (default 300).
//   status=<state>     realtime status (ConnectionStatus.tsx test ids). Default: connecting from
//                      load until 300 ms after the header appears, then e2e-encrypted (ready).
//                      offline / error: that indicator when the header appears; none: no
//                      indicator at all (markup changed).
// Every trusted click and key press is reported to the test server at /__event, with the page
// time `t`; so is the moment the ready indicator appears (type "status").
(() => {
  const params = new URLSearchParams(location.search);
  const kind = params.get('kind') === 'sheet' ? 'sheet' : 'doc';
  const title =
    params.get('title') || (kind === 'sheet' ? 'Untitled spreadsheet' : 'Untitled document');
  const delay = Number(params.get('delay') || 300);
  const formats =
    kind === 'sheet'
      ? ['xlsx', 'csv', 'tsv']
      : ['docx', ...(params.get('noodt') ? [] : ['odt']), 'html', 'txt', 'md', 'pdf'];

  const report = (event) => {
    void fetch('/__event', {
      method: 'POST',
      body: JSON.stringify({
        ...event,
        t: Date.now(),
        linkId: params.get('linkId'),
        editorType: params.get('type'),
      }),
    });
  };
  document.addEventListener(
    'click',
    (event) => {
      if (!event.isTrusted) return;
      const target = event.target instanceof Element ? event.target.closest('[data-testid]') : null;
      report({ type: 'click', testId: target ? target.getAttribute('data-testid') : null });
    },
    true,
  );
  document.addEventListener('keydown', (event) => report({ type: 'key', key: event.key }), true);

  const external = params.get('external');
  if (external) {
    fetch(external, { mode: 'no-cors' }).catch(() => undefined);
    const img = new Image();
    img.src = external + (external.includes('?') ? '&' : '?') + 'img=1';
  }

  const button = document.getElementById('title-button');
  const sheetName = document.getElementById('sheet-name');
  const editor = document.getElementById('editor');
  editor.src = kind === 'sheet' ? `/sheet-editor.html${location.search}` : '/editor.html';
  sheetName.addEventListener('input', () => report({ type: 'input', where: 'sheet-name-input' }));
  // The Sheets editor frame asks the host to download (mirrors handleFileMenuAction).
  window.addEventListener('message', (event) => {
    if (event.origin !== location.origin || event.source !== editor.contentWindow) return;
    const data = event.data;
    if (kind === 'sheet' && data && data.type === 'mock-sheets-download') download(data.format);
  });
  const menu = document.getElementById('menu');
  const submenu = document.getElementById('submenu');
  const modal = document.getElementById('modal');
  const status = document.getElementById('status');
  const statusMode = params.get('status') || 'ready';
  const showStatus = (testId, text) => {
    const indicator = document.createElement('span');
    indicator.dataset.testid = testId;
    indicator.textContent = text;
    status.replaceChildren(indicator);
  };
  if (statusMode === 'ready') showStatus('network-status-connecting', 'Connecting...');

  const body = params.get('body') || '';
  const content = (format) => {
    if (format === 'docx' || format === 'xlsx' || format === 'odt') {
      return new Uint8Array([
        0x50,
        0x4b,
        0x03,
        0x04,
        ...new TextEncoder().encode(`mock ${format} of ${title}${body}`),
      ]);
    }
    if (format === 'md') return `# ${title}\n\nMock content.\n`;
    if (format === 'csv') return 'a,b\n1,2\n';
    if (format === 'tsv') return 'a\tb\n1\t2\n';
    if (format === 'html') return `<h1>${title}</h1>`;
    return `${title}\n\nMock content.\n`;
  };

  const download = (format) => {
    if (format === 'pdf') {
      modal.textContent = 'Print dialog (the exporter must never get here)';
      modal.hidden = false;
      return;
    }
    if (params.get('nodownload')) return;
    const blob = new Blob([content(format)], { type: 'application/octet-stream' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `${title}.${format}`;
    document.body.append(link);
    link.click();
    link.remove();
    // Like a menu after a choice: it closes.
    menu.hidden = true;
    submenu.hidden = true;
  };

  button.addEventListener('click', () => {
    menu.hidden = !menu.hidden;
    submenu.hidden = true;
  });
  document.getElementById('download-entry').addEventListener('click', () => {
    submenu.replaceChildren(
      ...formats.map((format) => {
        const entry = document.createElement('button');
        entry.type = 'button';
        entry.dataset.testid = `download-${format}`;
        entry.textContent = format.toUpperCase();
        entry.addEventListener('click', () => download(format));
        return entry;
      }),
    );
    submenu.hidden = false;
  });

  setTimeout(() => {
    if (kind === 'sheet') {
      sheetName.value = title;
      sheetName.hidden = false;
    } else {
      document.getElementById('title').textContent = title;
      button.hidden = false;
    }
    const dialog = params.get('dialog');
    if (dialog === 'trashed') {
      modal.innerHTML = '';
      const text = document.createElement('p');
      text.textContent = `"${title}" is in trash`;
      const restore = document.createElement('button');
      restore.textContent = 'Take out of trash';
      const drive = document.createElement('button');
      drive.textContent = 'Go to Drive';
      modal.append(text, restore, drive);
      modal.hidden = false;
    } else if (dialog === 'upsell') {
      modal.textContent = 'Try the new Proton feature!';
      modal.hidden = false;
    }
    if (statusMode === 'ready') {
      setTimeout(() => {
        showStatus('changes-info-e2e-encrypted', 'End-to-end encrypted');
        report({ type: 'status', status: 'ready' });
      }, 300);
    } else if (statusMode === 'offline') {
      showStatus('network-status-offline', 'Offline');
    } else if (statusMode === 'error') {
      showStatus('changes-info-error', 'Error');
    }
    const hopAfter = params.get('hopafter');
    if (hopAfter) {
      const back = new URL(location.href);
      back.searchParams.delete('hopafter');
      setTimeout(() => {
        location.replace(
          `/account.proton.me/bounce?to=${encodeURIComponent(back.pathname + back.search)}`,
        );
      }, Number(hopAfter));
    }
  }, delay);
})();
