document.getElementById('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const username = document.getElementById('username').value;
  const password = document.getElementById('password').value;
  const errorEl = document.getElementById('login-error');
  errorEl.textContent = '';

  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password })
    });
    const data = await res.json();
    if (res.ok && data.success) {
      if (data.mustChangePassword) {
        sessionStorage.setItem('mustChangePassword', '1');
      }
      // B7: if a QR scan (or any deep link) sent an unauthenticated visitor here,
      // send them back to where they were actually headed. Only ever follows a
      // same-origin relative path - never redirects off this server.
      const returnTo = new URLSearchParams(window.location.search).get('return');
      window.location.href = (returnTo && returnTo.startsWith('/') && !returnTo.startsWith('//')) ? returnTo : '/index.html';
    } else {
      errorEl.textContent = data.error || 'Login failed.';
    }
  } catch (err) {
    errorEl.textContent = 'Request failed: ' + err.message;
  }
});
