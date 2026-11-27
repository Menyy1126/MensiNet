'use strict';

async function postAccountAction(url, body) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    cache: 'no-store'
  });
  let data = {};
  try { data = await response.json(); } catch {}
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}

const actionStatus = document.getElementById('accountActionStatus');
const actionToken = new URLSearchParams(window.location.search).get('token') || '';
if (actionToken) window.history.replaceState(null, '', window.location.pathname);

if (document.getElementById('resetPasswordForm')) {
  document.getElementById('resetPasswordForm').addEventListener('submit', async event => {
    event.preventDefault();
    const password = document.getElementById('newPassword').value;
    const confirmation = document.getElementById('confirmPassword').value;
    if (password !== confirmation) {
      actionStatus.textContent = 'The passwords do not match.';
      return;
    }
    const submit = event.currentTarget.querySelector('button[type="submit"]');
    submit.disabled = true;
    try {
      const result = await postAccountAction('/api/auth/reset-password', { token: actionToken, password });
      actionStatus.textContent = result.message;
      event.currentTarget.reset();
      event.currentTarget.hidden = true;
    } catch (error) {
      actionStatus.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });
} else if (actionToken) {
  postAccountAction('/api/auth/verify-email', { token: actionToken })
    .then(result => { actionStatus.textContent = result.message; })
    .catch(error => { actionStatus.textContent = error.message; });
} else {
  actionStatus.textContent = 'This verification link is missing its token.';
}
