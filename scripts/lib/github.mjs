// The few GitHub calls the publisher needs, signed in with one token that opens nothing else.
import { readFileSync } from 'node:fs';

const API = 'https://api.github.com';

export function github(config) {
  // Read each time, so a renewed token works without a restart.
  const token = () => readFileSync(config.tokenFile, 'utf8').trim();
  return {
    async rest(method, path, body) {
      const res = await fetch(`${config.api ?? API}/repos/${config.slug}${path}`, {
        method,
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${token()}`,
          'user-agent': 'loopkit',
          'x-github-api-version': '2022-11-28',
        },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`GitHub ${method} ${path}: ${res.status} ${text.slice(0, 300)}`);
      return text ? JSON.parse(text) : null;
    },
    // Through the environment, because arguments are visible to every user of the machine.
    gitEnv() {
      const basic = Buffer.from(`x-access-token:${token()}`).toString('base64');
      return { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}` };
    },
  };
}
