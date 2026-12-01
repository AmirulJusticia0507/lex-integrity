import { apiUrl } from '../../utils/http';

const issuer = process.env.REACT_APP_OAUTH_ISSUER || 'http://localhost:8080/realms/lex-integrity';
const clientId = process.env.REACT_APP_OAUTH_CLIENT_ID || 'lex-integrity-web';
const redirectUri = () => new URL('/login', window.location.origin).toString();
const STATE_KEY = 'lex_oauth_state';
const VERIFIER_KEY = 'lex_oauth_verifier';

function base64Url(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function goOAuthLogin() {
  const state = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64Url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  sessionStorage.setItem(STATE_KEY, state);
  sessionStorage.setItem(VERIFIER_KEY, verifier);
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri(),
    response_type: 'code',
    scope: 'openid profile email',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256'
  });
  window.location.assign(`${issuer}/protocol/openid-connect/auth?${params}`);
}

export async function handleGoogleCallback(code, returnedState) {
  const expectedState = sessionStorage.getItem(STATE_KEY);
  const verifier = sessionStorage.getItem(VERIFIER_KEY);
  sessionStorage.removeItem(STATE_KEY);
  sessionStorage.removeItem(VERIFIER_KEY);
  if (!expectedState || !returnedState || returnedState !== expectedState || !verifier) {
    return { status: 'error', message: 'Validasi OAuth gagal. Silakan mulai login lagi.' };
  }

  const body = new URLSearchParams({
    code,
    grant_type: 'authorization_code',
    client_id: clientId,
    redirect_uri: redirectUri(),
    code_verifier: verifier
  });

  const tokenResponse = await fetch(`${issuer}/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body
  });
  const tokenData = await tokenResponse.json();
  if (!tokenResponse.ok || !tokenData.access_token) {
    return { status: 'error', message: tokenData.error_description || 'Login OAuth2 gagal.' };
  }

  const response = await fetch(apiUrl('/api/auth/sso'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ access_token: tokenData.access_token })
  });
  const result = await response.json();
  if (!response.ok || !result.success) {
    return { status: 'error', message: result.error || 'Server menolak login SSO.' };
  }
  return result.data.requires_2fa
    ? { status: 'requires_2fa', ...result.data }
    : { status: 'success', token: result.data.token, user: result.data.user };
}
