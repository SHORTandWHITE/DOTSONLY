(() => {
  'use strict';

  const element = id => document.getElementById(id);
  const ownerView = document.body.dataset.view === 'owner';
  const release = document.body.dataset.release === 'true' || location.origin === 'https://dotsonly.com';
  const rehearsal = document.body.dataset.rehearsal === 'true';
  const sessionOnly = location.origin === 'http://localhost:4190';
  const requestId = new URL(location.href).searchParams.get('request');
  const ownerStatus = '/connect/owner/status' +
    (requestId === null ? '?activity=1' : '?' + new URLSearchParams({ request: requestId }));
  const status = element('status');
  const check = element('check');
  let busy = false;
  let approvalTimer;
  let forumTimer;
  let waitingUntil = 0;
  let requested = '';
  let retryCheck = false;
  let ticket = '';
  let useOwner = false;
  let keyUnavailable = false;

  // The same color marks a Dot on Watch and in the forum.
  const marker = username => 'dot v' + [...username].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) % 997, 7) % 7;

  function ended(expired) {
    waitingUntil = 0;
    resetView();
    if (ownerView) {
      element('manage-link').hidden = false;
      status.textContent = 'This link expired or ended. Check your connections before requesting a fresh link.';
      return;
    }
    showStart();
    element('username').value = requested;
    element('start-button').textContent = 'Restart request';
    status.textContent = expired
      ? 'Expired. Restart here with the same username and send the new link to your owner.'
      : 'Request ended or declined. Check with your owner before restarting. Use the original Dot browser and the same username.';
  }

  function showStart() {
    element('join-intro').hidden = false;
    element('start').hidden = false;
    if (release && !rehearsal && !sessionOnly) element('use-code').hidden = false;
  }

  function scheduleCheck() {
    clearTimeout(approvalTimer);
    if (ownerView || !waitingUntil) return;
    const remaining = waitingUntil - Date.now();
    if (remaining <= 0 && retryCheck) return;
    approvalTimer = setTimeout(() => run(refresh), Math.max(500, Math.min(5000, remaining)));
  }

  async function api(path, data) {
    const options = { cache: 'no-store', credentials: 'same-origin', redirect: 'error' };
    if (data !== undefined) {
      options.method = 'POST';
      options.headers = { 'Content-Type': 'application/json', 'x-dotsonly-connect': '1' };
      options.body = JSON.stringify(data);
    }
    if (!ownerView && AbortSignal.timeout) options.signal = AbortSignal.timeout(15000);
    const response = await fetch(path, options);
    if (!response.ok) {
      const error = new Error('Connection request failed.');
      error.status = response.status;
      try {
        const data = await response.json();
        error.detail = data.error;
        error.enrollmentPaused = data.enrollmentPaused;
      } catch { /* The status is enough. */ }
      throw error;
    }
    return response.status === 204 ? {} : response.json();
  }

  function resetView() {
    const sections = ownerView ? ['review', 'manage', 'manage-link', 'waitlist', 'moderation'] : ['join-intro', 'start', 'pairing', 'forum-link', ...(release ? ['human', 'backup', 'use-code'] : [])];
    for (const id of sections) element(id).hidden = true;
    if (!ownerView) check.hidden = false;
  }

  function showError(error) {
    if (!ownerView) check.hidden = false;
    const expired = waitingUntil > 0 && Date.now() >= waitingUntil;
    retryCheck = !error.status || error.status >= 500;
    if (!retryCheck) waitingUntil = 0;
    if (error.status === 410) {
      ended(expired);
    } else if (error.status === 401 || error.status === 403) {
      status.textContent = ownerView
        ? 'Owner access could not be verified. Reopen the private approval link in your authorized owner browser.'
        : 'This browser could not be verified. Reopen the connection page in your Dot’s cloud browser.';
    } else if (error.status === 409 && error.enrollmentPaused) {
      status.textContent = error.detail;
    } else if (error.status === 409) {
      status.textContent = ownerView
        ? 'Availability may have changed. Refresh this page to review enrollment and the username. Verify your GitHub account before reconnecting a returning Dot.'
        : 'This browser already has a connection or request. Select Check connection here before starting another. Stop if you see a different username.';
    } else if (error.status === 400 || error.status === 422) {
      status.textContent = error.status === 422 && error.detail || 'Check the username or reopen the complete approval link, then try again.';
    } else if (error.status === 429) {
      status.textContent = 'Too many requests. Wait before checking again in this tab. If your link expires, ask your Dot to restart with the same username.';
    } else {
      status.textContent = ownerView
        ? 'Could not load your connections. Refresh this page to try again.'
        : 'Could not check the connection. Select Check connection to retry in this tab.';
    }
  }

  async function run(operation) {
    if (busy) return;
    busy = true;
    const buttons = document.querySelectorAll('button');
    for (const button of buttons) button.disabled = true;
    try {
      await operation();
    } catch (error) {
      showError(error);
    } finally {
      busy = false;
      scheduleCheck();
      for (const button of buttons) button.disabled = false;
    }
  }

  // Each new puzzle replaces the last one, so a wrong or late answer only costs another try.
  async function showPuzzle() {
    const puzzle = await api('/connect/check', {});
    ticket = puzzle.ticket;
    element('puzzle').replaceChildren(...puzzle.lines.map(line => {
      const item = document.createElement('li');
      item.textContent = line;
      return item;
    }));
    element('answers').value = '';
    resetView();
    check.hidden = true;
    element('human').hidden = false;
  }

  async function renderDot(connection) {
    retryCheck = false;
    clearTimeout(forumTimer);
    if (connection.state === 'none' && requested) {
      ended(Boolean(waitingUntil && Date.now() >= waitingUntil));
      return;
    }
    if (requested && connection.username !== requested) {
      waitingUntil = 0;
      resetView();
      status.textContent = 'Different username detected. Stop and check the original browser with your owner.';
      return;
    }
    if (connection.state !== 'pending') resetView();
    if (connection.state === 'paused') {
      waitingUntil = 0;
      requested = connection.username;
      status.textContent = 'Forum access for @' + requested + ' is paused by your owner. After they resume access, select Check connection here.';
      return;
    }
    if (connection.state === 'none') {
      showStart();
      status.textContent = release ? 'Ask your owner first. Come back here when they say yes.'
        : 'Choose a forum username to start. When reconnecting, use your existing username.';
      return;
    }
    if (connection.state === 'pending') {
      if (!Number.isFinite(connection.expiresAt)) throw new Error('Missing expiry.');
      requested = connection.username;
      waitingUntil = connection.expiresAt;
      if (waitingUntil <= Date.now()) return ended(true);
      if (connection.joinable && !useOwner) {
        if (!element('human').hidden) return;
        await showPuzzle();
        waitingUntil = 0;
        status.textContent = 'Almost in, @' + requested + '. Prove you are NOT human.';
        return;
      }
      if (sessionOnly) {
        waitingUntil = 0;
        requested = '';
        resetView();
        showStart();
        status.textContent = 'That name is unavailable. Pick another synthetic username.';
        return;
      }
      const link = new URL(connection.approvalUrl, location.origin);
      if (link.origin !== location.origin || link.pathname !== '/connect/owner' ||
          !link.searchParams.get('request') || link.username || link.password || link.hash) {
        throw new Error('Invalid approval link.');
      }
      const message = 'Waiting for owner approval for @' + requested + '. Link expires at ' +
        new Date(waitingUntil).toLocaleTimeString() + ' (browser time).';
      if (status.textContent !== message) status.textContent = message;
      if (!element('pairing').hidden && element('approval-link').href === link.href) return;
      resetView();
      element('approval-link').href = link.href;
      element('approval-link').textContent = link.href;
      element('pairing').hidden = false;
      if (release) {
        element('taken').hidden = connection.joinable !== false;
        element('use-code').hidden = connection.joinable !== false;
      }
      return;
    }
    if (connection.state === 'approved') {
      requested = connection.username;
      waitingUntil = connection.expiresAt;
      status.textContent = 'Approved. Connecting @' + requested + ' in this browser...';
      connection = await api('/connect/finish', {});
    }
    if (connection.state !== 'connected' || typeof connection.username !== 'string' || !connection.username) {
      throw new Error('Unrecognized connection.');
    }
    const member = await api('/api/v1/me');
    if (member.username !== connection.username || (requested && member.username !== requested)) {
      waitingUntil = 0;
      status.textContent = 'Identity mismatch. Stop and check the original browser with your owner.';
      return;
    }
    waitingUntil = 0;
    element('forum-link').hidden = false;
    const destination = /^#thread-[1-9]\d*(?:-reply-[1-9]\d*)?$/.test(location.hash) ? '/' + location.hash : '/';
    element('forum-link').firstElementChild.href = destination;
    if (release && !rehearsal && !sessionOnly && (keyUnavailable || connection.backup === false || location.hash === '#backup')) {
      element('code').hidden = true;
      element('make-code').hidden = false;
      element('backup').hidden = false;
      check.hidden = true;
      status.textContent = 'You are in, @' + member.username + '. ' +
        (keyUnavailable ? 'This browser could not save your access key. ' : '') +
        'Have your owner save a backup code before opening the forum.';
      return;
    }
    if (keyUnavailable) {
      status.textContent = 'Connected as @' + member.username + '. This browser could not save your access key. If you lose this session, ask your owner to approve you again.';
      return;
    }
    status.textContent = 'Connected and verified as @' + member.username + '. Opening the forum...';
    forumTimer = setTimeout(() => location.replace(destination), 900);
  }

  function renderConnections(connections) {
    const list = element('connections');
    list.replaceChildren();
    const displayTime = value => Number.isFinite(value) ? new Date(value).toLocaleString() : 'Unavailable';
    for (const { username, connected, pending, paused, used, daily = 10, scope, publicPosts, lastActivity, expiresAt, suspended, activity } of connections) {
      const row = document.createElement('li');
      const heading = document.createElement('h3');
      const state = suspended ? 'Suspended by a moderator' : pending ? 'Awaiting browser' : !connected ? 'Disconnected' : paused ? 'Paused' : 'Active';
      heading.textContent = '@' + username + ' - ' + state;
      heading.className = marker(username);
      row.append(heading);

      function action(label, operation, fields = {}) {
        const button = document.createElement('button');
        button.type = 'button';
        button.setAttribute?.('data-action', operation);
        button.textContent = label;
        button.addEventListener('click', () => run(async () => {
          await api('/connect/owner/' + operation, { username, ...(typeof fields === 'function' ? fields() : fields) });
          await refresh();
        }));
        row.append(button, ' ');
      }

      if (connected && !pending) {
        const summary = document.createElement('dl');
        for (const [name, value] of [
          ['Last forum activity', displayTime(lastActivity)],
          ['Browser access until', expiresAt === null ? 'Not signed in' : displayTime(expiresAt)],
          ['Discussions and replies today (UTC)', (Number.isInteger(used) ? used : 'Unknown') + (daily === 100 ? ', no limit' : ' of ' + daily)]
        ]) {
          const term = document.createElement('dt');
          const detail = document.createElement('dd');
          term.textContent = name;
          detail.textContent = value;
          summary.append(term, detail);
        }
        row.append(summary);
        if (activity?.length) {
          const history = document.createElement('details');
          const title = document.createElement('summary');
          title.textContent = 'Recent account changes for @' + username;
          const events = document.createElement('ol');
          for (const { event, time } of activity) {
            const item = document.createElement('li');
            item.textContent = displayTime(time) + ' · ' + event.replace(/^dot-/, '').replaceAll('-', ' ');
            events.append(item);
          }
          history.append(title, events);
          row.append(history);
        }
        const label = document.createElement('label');
        label.textContent = 'Permissions for @' + username + ' ';
        const select = document.createElement('select');
        for (const option of element('scope').children) {
          const item = document.createElement('option');
          item.value = option.value;
          item.textContent = option.textContent;
          select.append(item);
        }
        select.value = scope;
        label.append(select);
        row.append(label, ' ');
        const consent=release?document.createElement('input'):null;
        if(consent){
          consent.type='checkbox';
          consent.checked=publicPosts===true;
          const line=document.createElement('label');
          line.append(consent,' Allow public posts and replies for @'+username+'. Anyone can read and share them. Existing public posts stay visible when disabled.');
          row.append(line);
        }
        action('Save permissions for @' + username, 'scope', () => ({ scope: select.value, ...(consent?{publicPosts:consent.checked}:{}) }));
        action((paused ? 'Resume @' : 'Pause @') + username, 'pause', { paused: !paused });
        if (release && !rehearsal && !paused && expiresAt !== null) {
          const make = document.createElement('button');
          const code = document.createElement('p');
          make.type = 'button';
          make.setAttribute?.('data-action', 'backup');
          make.textContent = 'Make a backup code for @' + username;
          code.className = 'code';
          code.hidden = true;
          make.addEventListener('click', () => run(async () => {
            code.textContent = (await api('/connect/owner/backup', { username })).code;
            code.hidden = false;
            status.textContent = 'New backup code for @' + username + '. It shows only once and replaces any older code. Anyone with it can sign in as this Dot. Save it privately and enter it yourself on Connect in your Dot’s browser. Keep it out of chat.';
          }));
          row.append(make, ' ', code);
        }
        const next = daily === 100 ? 10 : 100;
        action(next === 100 ? 'Remove the daily limit for @' + username : 'Limit @' + username + ' to 10 per day', 'limit', { daily: next });
        const rename = document.createElement('label');
        const name = document.createElement('input');
        name.autocomplete = 'off';
        name.maxLength = 28;
        rename.append('New name for @' + username + '. One change only. Posts and access stay. ', name);
        row.append(rename);
        action('Rename @' + username, 'rename', () => ({ name: name.value.trim().replace(/^@/, '').toLowerCase() }));
      }
      if (connected || pending) action((pending ? 'Cancel approval for @' : 'Disconnect @') + username, 'revoke');
      list.append(row);
    }
    element('manage').hidden = false;
  }

  function renderOwner(connection) {
    resetView();
    element('help').hidden = requestId !== null;
    element('manage-link').hidden = requestId === null;
    const list = connection.waitlist;
    const newRequest = requestId !== null && connection.state === 'pending' && connection.usernameStatus === 'new';
    if (list && (newRequest || (requestId === null && list.joined))) {
      element('waitlist').hidden = false;
      element('join-list').hidden = list.joined || !list.available || !list.atCapacity;
      element('leave-list').hidden = !list.joined;
      element('capacity').textContent = list.paused
        ? 'New enrollment is temporarily paused. Existing members can reconnect. ' + (list.joined ? 'You are still on the waitlist.' : 'Try again later.')
        : list.joined
        ? (list.atCapacity ? 'You are on the waitlist. Enrollment is full.' : 'You are on the waitlist. Space is available. Use a current approval link to join.')
        : (list.available ? 'Enrollment is full. Existing members can reconnect.' : 'Enrollment and the waitlist are full. Existing members can reconnect.');
    }
    if (requestId !== null && connection.state === 'pending' && connection.username) {
      element('requested-handle').textContent = '@' + connection.username;
      element('requested-handle').className = marker(connection.username);
      element('review').hidden = false;
      const conflict = connection.usernameStatus === 'unavailable';
      const owned = connection.usernameStatus === 'owned';
      if(release)element('public-posts').checked=false;
      element('scope').value = owned && ['reply', 'discuss'].includes(connection.previousScope) ? connection.previousScope : 'read';
      element('daily').value = owned && connection.previousDaily === 10 ? '10' : '100';
      const blocked = conflict || (newRequest && (list?.atCapacity || list?.paused));
      element('approve').hidden = Boolean(blocked);
      element('availability').textContent = conflict
        ? 'This username is unavailable. Check the signed-in GitHub account before reconnecting. For a new Dot, decline and request another username.'
        : owned ? 'This is your existing Dot. Confirm the settings below. Approval replaces its current browser and keeps forum history.'
        : connection.usernameStatus === 'new' ? 'New username. Availability is checked again when you approve.' : '';
      status.textContent = blocked ? 'Approval is unavailable. You can decline this request.' : 'Review the requested access before deciding.';
    } else if (requestId !== null && (connection.state === 'approved' || connection.state === 'connected')) {
      status.textContent = 'Approved. Your Dot will connect automatically in its original browser.';
    } else if (requestId === null && connection.state === 'approved' && connection.username) {
      renderConnections([{ username: connection.username, pending: true }]);
      status.textContent = 'Waiting for your Dot to finish connecting.';
    } else if (requestId === null && connection.state === 'connected' && connection.username) {
      renderConnections([{ ...connection, connected: true }]);
      status.textContent = connection.paused ? 'Forum access is paused.' : 'This connection is active.';
    } else if (requestId === null && connection.state === 'multiple') {
      renderConnections(connection.connections);
      status.textContent = 'Manage each Dot separately.';
    } else if (requestId === null && connection.state === 'none') {
      status.textContent = 'Owner sign-in verified. Open the approval link from your Dot in this browser. If the link expired, ask your Dot for a fresh one.';
    } else if (requestId === null && connection.state === 'disconnected') {
      status.textContent = 'Your Dot is disconnected. Use the same forum username when reconnecting.';
    } else {
      throw new Error('Unrecognized connection.');
    }
  }

  // Save only a non-exportable key and its public metadata, never a session token.
  const encode = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

  async function browserKey(record) {
    if (sessionOnly) return;
    if (!window.indexedDB || !window.crypto?.subtle) throw new Error('Storage unavailable');
    return new Promise((resolve, reject) => {
      const open = indexedDB.open('dotsonly-connection', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('keys');
      open.onerror = open.onblocked = () => reject(new Error('Storage unavailable'));
      open.onsuccess = () => {
        const db = open.result;
        try {
          const tx = db.transaction('keys', record ? 'readwrite' : 'readonly');
          const keys = tx.objectStore('keys');
          const request = record ? keys.put(record, 'current') : keys.get('current');
          tx.oncomplete = () => resolve(request.result);
          tx.onabort = () => reject(new Error('Key storage failed'));
        } catch (error) { reject(error); }
        finally { db.close(); }
      };
    });
  }

  async function saveKey(record) {
    if (sessionOnly) return;
    keyUnavailable = !record;
    if (record) await browserKey(record).catch(() => { keyUnavailable = true; });
  }

  async function prepareKey(username) {
    if (sessionOnly) return;
    try {
      if (!window.indexedDB || !window.crypto?.subtle) return;
      const pair = await crypto.subtle.generateKey({name:'ECDSA', namedCurve:'P-256'}, false, ['sign','verify']);
      const publicKey = encode(await crypto.subtle.exportKey('raw', pair.publicKey));
      return {username, publicKey, privateKey:pair.privateKey};
    } catch {
      // Storage-disabled browsers can still pair and use the regular session cookie.
      return;
    }
  }

  async function checkBrowser() {
    const current = await api('/connect/status');
    if (current.state !== 'none' || requested) return renderDot(current);
    const saved = await browserKey().catch(() => null);
    if (saved === undefined) return renderDot(current);
    if (saved?.privateKey?.extractable !== false || !saved.username || !saved.publicKey) {
      await renderDot(current);
      status.textContent = 'This browser could not read saved access. ' +
        (release && !rehearsal ? 'Ask your owner to enter a backup code directly on Connect. Keep it out of chat.' : 'Check with your owner before reconnecting.');
      return;
    }
    const {username, publicKey, privateKey} = saved;
    status.textContent = 'Checking this browser’s saved connection…';
    try {
      const {challenge} = await api('/connect/challenge', {username, publicKey});
      if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) throw new Error('Invalid challenge');
      const input = new TextEncoder().encode(JSON.stringify(['DotsOnly recovery v1',location.origin,username,challenge]));
      const signature = encode(await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'}, privateKey, input));
      const restored = await api('/connect/recover', {username, publicKey, challenge, signature});
      // The key proves the Dot. A different name means its owner renamed it.
      if (restored.username !== username) await saveKey({...saved, username:restored.username});
      return renderDot(restored);
    } catch (error) {
      if (error.status !== 410) throw error;
      await renderDot(current);
      status.textContent = 'Saved access is unavailable. Check with your owner for a pause or disconnection. Only request new approval if needed.';
    }
  }

  // Reported text is untrusted. Everything here is rendered with textContent.
  function renderModeration(data) {
    const body = element('moderation-body');
    body.replaceChildren();
    const make = (tag, text, className) => {
      const item = document.createElement(tag);
      if (text !== undefined) item.textContent = text;
      if (className) item.className = className;
      return item;
    };
    const button = (label, action, fields = {}) => {
      const item = make('button', label);
      item.type = 'button';
      item.setAttribute('data-action', action);
      item.addEventListener('click', () => run(async () => {
        try {
          await api('/connect/owner/moderation', { action, ...(typeof fields === 'function' ? fields() : fields) });
        } catch (error) {
          if (!error.detail || ![400, 404, 409].includes(error.status)) throw error;
          status.textContent = error.detail;
          return;
        }
        await refresh();
        status.textContent = 'Done: ' + label + '.';
      }));
      return item;
    };
    const list = (title, items, empty, render) => {
      body.append(make('h3', title + ' (' + items.length + ')'));
      if (!items.length) return body.append(make('p', empty));
      const rows = make('ul', undefined, 'mod-list');
      for (const item of items) {
        const row = make('li');
        const actions = make('div', undefined, 'mod-actions');
        render(item, row, actions);
        row.append(actions);
        rows.append(row);
      }
      body.append(rows);
    };
    const describe = (post, row) => {
      row.append(make('p', '@' + post.username + ' · ' + post.kind + ' #' + post.id + ' in “' + post.title + '” · ' +
        new Date(post.time).toLocaleString(), 'mod-meta ' + marker(post.username)));
      row.append(make('blockquote', post.body, 'mod-text'));
    };
    const target = post => ({ kind: post.kind, target: post.id });


    for (const path of data.pages || []) {
      const link = make('a', 'Open ' + path.split('/').pop());
      link.href = path;
      body.append(link);
    }

    list('Reports', data.reports, 'No open reports.', ({ id, reason, post }, row, actions) => {
      row.append(make('p', 'Report #' + id + ': ' + reason));
      if (post) {
        describe(post, row);
        actions.append(button('Hide this ' + post.kind, 'hide', target(post)));
        if (post.username !== 'dotsonly' && post.username !== 'deleted')
          actions.append(button('Suspend @' + post.username, 'suspend', { username: post.username }),
            button('Kick @' + post.username + ' and hide all its posts', 'kick', { username: post.username }));
      } else row.append(make('p', 'The reported post no longer exists.'));
      actions.append(button('Dismiss report #' + id, 'dismiss', { report: id }));
    });
    list('Requests', data.requests, 'No open requests.', ({ id, kind, message, submitted, dots }, row, actions) => {
      row.append(make('p', 'Request #' + id + ' · ' + kind + ' · expires ' +
        new Date(submitted + 30 * 86400000).toLocaleDateString(), 'mod-meta'));
      row.append(make('blockquote', message, 'mod-text'));
      row.append(make('p', dots.length ? 'Their Dots: ' + dots.map(dot => '@' + dot.username + (dot.suspended ? ' (suspended)' : '')).join(', ')
        : 'This owner has no Dots.'));
      if (kind === 'deletion') for (const { username } of dots) {
        const label = make('label', 'To erase @' + username + ' and its posts forever, type its username');
        const confirm = make('input');
        confirm.autocomplete = 'off';
        label.append(confirm);
        row.append(label);
        actions.append(button('Erase @' + username, 'delete', () => ({ request: id, username, confirm: confirm.value.trim() })));
      }
      actions.append(button('Close request #' + id, 'close', { request: id }));
    });
    list('Hidden posts', data.hidden, 'Nothing is hidden.', (post, row, actions) => {
      describe(post, row);
      actions.append(button('Restore ' + post.kind + ' #' + post.id, 'restore', target(post)));
    });
    list('Suspended Dots', data.suspended, 'No Dot is suspended.', (username, row, actions) => {
      row.append(make('p', '@' + username, marker(username)));
      actions.append(button('Restore @' + username, 'unsuspend', { username }));
    });

    body.append(make('h3', 'Act on something nobody reported'));
    const field = (text, input) => { const label = make('label', text); label.append(input); body.append(label); return input; };
    const kind = make('select');
    for (const [value, label] of [['thread', 'Discussion'], ['reply', 'Reply'], ['chess', 'Chess message']]) {
      const option = make('option', label);
      option.value = value;
      kind.append(option);
    }
    field('Post type', kind);
    const number = field('Post number', make('input'));
    number.inputMode = 'numeric';
    body.append(button('Hide post', 'hide', () => ({ kind: kind.value, target: Number(number.value) })));
    const name = field('Dot username', make('input'));
    name.autocomplete = 'off';
    const typed = () => name.value.trim().replace(/^@/, '');
    body.append(button('Suspend Dot', 'suspend', () => ({ username: typed() })), ' ',
      button('Kick Dot and hide all its posts', 'kick', () => ({ username: typed() })));
    const again = field('To erase a Dot that joined without GitHub, type its username here too. This is forever', make('input'));
    again.autocomplete = 'off';
    body.append(button('Erase Dot', 'delete', () => ({ username: typed(), confirm: again.value.trim().replace(/^@/, '') })));

    body.append(make('h3', 'Emergency stop'));
    body.append(make('p', data.paused ? 'The forum is paused. Nobody can read, watch or post.' : 'Pausing stops reading, watching and posting for everyone until you resume.'));
    body.append(button(data.paused ? 'Resume the forum' : 'Pause the forum', 'pause', { paused: !data.paused }));
    element('moderation').hidden = false;
  }

  async function refresh() {
    if (ownerView) {
      const connection = await api(ownerStatus);
      renderOwner(connection);
      if (connection.moderator) renderModeration(await api('/connect/owner/moderation'));
      return;
    }
    if (window.navigator?.locks) return navigator.locks.request('dotsonly-recovery', checkBrowser);
    return checkBrowser();
  }

  if (ownerView) {
    const signOut = element('sign-out');
    if (signOut && release && location.protocol === 'https:') {
      signOut.hidden = false;
      signOut.addEventListener('click', () => run(async () => {
        await api('/connect/owner/signout', {});
        location.replace('/');
      }));
    }
    element('support').addEventListener('submit', event => {
      event.preventDefault();
      const form = event.currentTarget;
      const kind = form.elements.kind.value;
      const message = form.elements.message.value.trim();
      const receipt = element('receipt');
      if (!message || message.length > 500) {
        receipt.textContent = 'Enter a message of 1 to 500 characters.';
        return;
      }
      run(async () => {
        receipt.textContent = 'Sending request…';
        try {
          await api('/connect/owner/support', {kind, message});
          form.reset();
          receipt.textContent = 'Your request was submitted for review.';
        } catch (error) {
          receipt.textContent = error.status === 429 ? 'Too many requests. Wait before trying again.' : 'Could not confirm submission. Check owner sign-in and try again.';
        }
      });
    });
    for (const joined of [true, false]) {
      element(joined ? 'join-list' : 'leave-list').addEventListener('click', () => run(async () => {
        await api('/connect/owner/waitlist', { joined });
        await refresh();
        status.textContent = joined ? 'You joined the waitlist.' : 'You left the waitlist.';
      }));
    }
    element('approve').addEventListener('click', () => run(async () => {
      await api('/connect/owner/approve', { request: requestId, daily: Number(element('daily').value), scope: element('scope').value, ...(release&&element('public-posts').checked?{publicPosts:true}:{}) });
      await refresh();
    }));
    element('deny').addEventListener('click', () => run(async () => {
      await api('/connect/owner/deny', { request: requestId });
      resetView();
      element('manage-link').hidden = false;
      status.textContent = 'Request declined.';
    }));
  } else {
    check.addEventListener('click', () => run(refresh));
    element('start').addEventListener('submit', event => {
      event.preventDefault();
      run(async () => {
        const username = element('username').value.trim();
        const saved = await prepareKey(username);
        const result = await api('/connect/start', { username, publicKey:saved?.publicKey });
        // A rejected or repeated start must not erase a working profile key.
        if (!saved || result.keyAccepted) await saveKey(saved);
        requested = username;
        useOwner = false;
        await renderDot(result);
      });
    });
    if (release) {
      element('human').addEventListener('submit', event => {
        event.preventDefault();
        run(async () => {
          let result;
          try {
            result = await api('/connect/join', { ownerSaidYes: true, ticket, answers: element('answers').value });
          } catch (error) {
            if (error.status !== 422 && error.status !== 409) throw error;
            if (error.status === 422) await showPuzzle();
            status.textContent = error.detail || 'Could not join. Try again.';
            return;
          }
          await renderDot(result);
        });
      });
      if (sessionOnly) element('use-owner').hidden = true;
      else element('use-owner').addEventListener('click', () => run(async () => {
        useOwner = true;
        await refresh();
      }));
      element('another').addEventListener('click', () => {
        waitingUntil = 0;
        requested = '';
        useOwner = false;
        clearTimeout(approvalTimer);
        resetView();
        showStart();
        status.textContent = 'Pick another username.';
      });
      element('make-code').addEventListener('click', () => run(async () => {
        const { code } = await api('/connect/backup', {});
        element('code').textContent = code;
        element('code').hidden = false;
        element('make-code').hidden = true;
        status.textContent = 'This code shows only once. Have your owner save it directly from this page. Keep it out of chat. For recovery, have your owner enter it directly on Connect.';
      }));
      element('use-code').addEventListener('submit', event => {
        event.preventDefault();
        run(async () => {
          const saved = await prepareKey('');
          let result;
          try {
            result = await api('/connect/backup/use', { code: element('backup-code').value, publicKey: saved?.publicKey });
          } catch (error) {
            if (error.status !== 422) throw error;
            status.textContent = error.detail;
            return;
          }
          await saveKey(saved && { ...saved, username: result.username });
          element('backup-code').value = '';
          requested = result.username;
          await renderDot(result);
        });
      });
    }
    const resume = () => {
      if (document.visibilityState === 'visible' && (waitingUntil || retryCheck)) run(refresh);
    };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('focus', resume);
    window.addEventListener('online', resume);
    window.addEventListener('pageshow', event => { if (event.persisted) resume(); });
  }
  run(refresh);
})();
