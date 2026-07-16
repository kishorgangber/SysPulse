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
      window.location.href = '/index.html';
    } else {
      errorEl.textContent = data.error || 'Login failed.';
    }
  } catch (err) {
    errorEl.textContent = 'Request failed: ' + err.message;
  }
});
