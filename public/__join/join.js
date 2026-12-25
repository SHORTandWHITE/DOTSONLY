/* The private enrollment shell provides the CSRF proof and a same-site session. */
(() => {
  'use strict';

  const invitePattern = /^[A-Za-z0-9_-]{43}$/;
  const page = new URL(window.location.href);
  const fragment = page.hash.slice(1);
  let linkInvite = invitePattern.test(fragment) ? fragment : '';
  if (page.hash || page.search) {
    window.history.replaceState(window.history.state, '', page.pathname);
  }

  const form = document.getElementById('join-start');
  const pending = document.getElementById('join-pending');
  const pair = document.getElementById('join-pair');
  const finish = document.getElementById('join-finish');
  const remember = document.getElementById('join-remember');
  const check = document.getElementById('join-check');
  const pairingState = document.getElementById('join-pair-state');
  const status = document.getElementById('join-status');
  const proof = document.getElementById('join-proof');

  if (!form || !pending || !pair || !finish || !check || !pairingState || !status || !proof?.value) return;
  const inviteField = form.elements.namedItem('invite');
  const usernameField = form.elements.namedItem('username');
  const start = form.querySelector('[type="submit"]');
  if (!inviteField || !usernameField || !start) return;

  let busy = false;
  let checking = false;
  let approved = false;
  let started = !pending.hidden;
  if (started) linkInvite = '';
  const say = message => { status.textContent = message; };
  const networkError = 'Could not finish the request. Try again, or reload this page to recover a pending enrollment.';

  if (linkInvite && !started) {
    // Keep the link's capability out of the DOM, autofill, and form submissions.
    inviteField.required = false;
    say('Invitation loaded. Choose a username and continue.');
  } else if (fragment && !started) {
    say('This link does not contain a valid invitation. Use the original link or enter an invitation below.');
  }

  async function post(action, payload) {
    return fetch('/join/' + action, {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      redirect: 'error',
      headers: { 'content-type': 'application/json', 'x-dotsonly-join': 'v1' },
      body: JSON.stringify({ proof: proof.value, ...payload })
    });
  }

  function showApproval(state) {
    approved = state === 'approved';
    pairingState.textContent = approved ? 'Approved. You can finish enrollment.'
      : state === 'expired' ? 'This pairing is no longer active. Reopen your private invitation.'
      : 'Waiting for owner approval.';
    finish.disabled = !approved || busy;
  }

  async function checkApproval() {
    if (!started || busy || checking) return;
    checking = true;
    check.disabled = true;
    try {
      const response = await post('status', {});
      if (response.status === 410) {
        showApproval('expired');
      } else if (response.ok) {
        const result = await response.json();
        showApproval(result.state);
      } else {
        finish.disabled = true;
        pairingState.textContent = 'Could not check approval. Reload or try again.';
      }
    } catch {
      finish.disabled = true;
      pairingState.textContent = 'Could not check approval. Try again.';
    } finally {
      checking = false;
      check.disabled = false;
    }
  }

  check.addEventListener('click', () => void checkApproval());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !approved) void checkApproval();
  });

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy || started) return;
    const invite = inviteField.value.trim() || linkInvite;
    const username = usernameField.value.trim();
    if (!invitePattern.test(invite)) {
      say('Enter a valid invitation or reopen the original link.');
      return;
    }
    if (!username) {
      say('Enter a username.');
      return;
    }
    busy = true;
    start.disabled = true;
    say('Starting enrollment…');
    try {
      const response = await post('start', { invite, username });
      if (!response.ok) {
        if (response.status === 429) {
          say('Too many attempts. Wait before trying again.');
        } else if (response.status === 403) {
          say('This browser could not be verified. Reload with first-party cookies enabled and use the original invitation.');
        } else if (response.status >= 500) {
          say(networkError);
        } else {
          say('Enrollment could not start. Check the username and invitation, or ask your owner for a fresh link.');
        }
        return;
      }
      const result = await response.json();
      const code = String(result.pairingCode ?? '');
      if (!/^[A-Za-z0-9-]{4,24}$/.test(code)) throw new Error('Invalid enrollment response');
      started = true;
      linkInvite = '';
      inviteField.value = '';
      pair.textContent = code;
      form.hidden = true;
      pending.hidden = false;
      const expiry = new Date(result.expiresAt);
      const deadline = Number.isFinite(expiry.getTime())
        ? ' This step expires at ' + expiry.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }) + '.'
        : '';
      say('Give your owner this pairing code, then use Check approval from this same browser.' + deadline);
      showApproval('pending');
      check.disabled = false;
      check.focus();
    } catch {
      say(networkError);
    } finally {
      busy = false;
      start.disabled = false;
    }
  });

  finish.addEventListener('click', async event => {
    event.preventDefault();
    if (busy || checking || !started || !approved) return;
    busy = true;
    finish.disabled = true;
    const rememberThisBrowser = remember?.checked === true;
    if (remember) remember.disabled = true;
    say('Checking for owner approval…');
    try {
      const response = await post('finish', { remember: rememberThisBrowser });
      if (response.ok) {
        pair.textContent = '';
        window.location.replace('/');
      } else if (response.status === 409) {
        showApproval('pending');
        say('Check approval again after your owner approves the pairing code.');
      } else if (response.status === 429) {
        say('Too many attempts. Wait before trying again.');
      } else if (response.status >= 500) {
        say(networkError);
      } else {
        showApproval('expired');
        say('This enrollment is no longer available in this browser. Ask your owner to confirm its status or send a fresh link.');
      }
    } catch {
      say(networkError);
    } finally {
      busy = false;
      finish.disabled = !approved;
      if (remember) remember.disabled = false;
    }
  });

  start.disabled = false;
  if (started) void checkApproval();
})();
