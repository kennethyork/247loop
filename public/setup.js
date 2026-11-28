'use strict';
const form = document.getElementById('setup-form');
const errorBox = document.getElementById('setup-error');

// On this computer no code is needed, so hide the field.
if (['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) {
  form.code.required = false;
  form.code.closest('label').hidden = true;
}

function showError(message) {
  errorBox.textContent = message;
  errorBox.hidden = false;
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  errorBox.hidden = true;
  if (form.password.value !== form.confirm.value) return showError('The passwords do not match.');
  const button = form.querySelector('button');
  button.disabled = true;
  try {
    const res = await fetch('/api/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: form.code.value, user: form.user.value, password: form.password.value }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `Setup failed (${res.status})`);
    form.innerHTML = '<h1>✅ Account created</h1><p class="meta">Sign-up is now closed. Log in with your new username and password.</p><a class="button primary" href="/">Go to dashboard</a>';
  } catch (err) {
    showError(err.message);
    button.disabled = false;
  }
});
