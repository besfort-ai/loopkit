// The few GitHub calls the loop needs, signed in as a GitHub App.
import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';

const API = 'https://api.github.com';

function appToken(config) {
  const now = Math.floor(Date.now() / 1000);
  const part = (data) => Buffer.from(JSON.stringify(data)).toString('base64url');
  const body = `${part({ alg: 'RS256', typ: 'JWT' })}.${part({ iat: now - 60, exp: now + 540, iss: String(config.appId) })}`;
  const signature = createSign('RSA-SHA256').update(body).sign(readFileSync(config.keyFile), 'base64url');
  return `${body}.${signature}`;
}

export function github(config) {
  const api = config.api ?? API;
  let token = '';
  let expires = 0;

  async function call(method, path, body, auth) {
    const res = await fetch(`${api}${path}`, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${auth}`,
        'user-agent': 'loopkit',
        'x-github-api-version': '2022-11-28',
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await res.text();
    if (!res.ok) throw Object.assign(new Error(`GitHub ${method} ${path}: ${res.status} ${text.slice(0, 300)}`), { status: res.status });
    return text ? JSON.parse(text) : null;
  }

  // Installation tokens live for an hour, so a leaked one is soon worthless.
  async function installationToken() {
    if (Date.now() > expires - 5 * 60_000) {
      const got = await call('POST', `/app/installations/${config.installationId}/access_tokens`, null, appToken(config));
      token = got.token;
      expires = Date.parse(got.expires_at);
    }
    return token;
  }

  const rest = async (method, path, body) => call(method, `/repos/${config.slug}${path}`, body, await installationToken());

  return {
    rest,
    async graphql(query, variables) {
      const res = await call('POST', '/graphql', { query, variables }, await installationToken());
      if (res.errors) throw new Error(`GitHub: ${res.errors.map((e) => e.message).join('; ')}`);
      return res.data;
    },
    // Through the environment, because arguments are visible to every user of the machine.
    async gitEnv() {
      const basic = Buffer.from(`x-access-token:${await installationToken()}`).toString('base64');
      return { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}` };
    },
    // The newest result of every check on a commit. Names are not proof, so the app id comes along.
    async checks(sha) {
      const { check_runs: runs } = await rest('GET', `/commits/${sha}/check-runs?filter=latest&per_page=100`);
      return runs.map((r) => ({
        name: r.name,
        app: r.app?.id,
        done: r.status === 'completed',
        ok: ['success', 'neutral', 'skipped'].includes(r.conclusion),
        text: r.output?.summary ?? '',
        url: r.html_url,
      }));
    },
  };
}
