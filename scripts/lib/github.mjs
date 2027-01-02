// The few GitHub calls the publisher needs, signed in with one token that opens nothing else.
import { readFileSync } from 'node:fs';

const API = 'https://api.github.com';
const PER_PAGE = 100;
const MAX_PAGES = 50;
const MAX_LOG = 4 * 1024 * 1024;

export function github(config, tokenFile = config.tokenFile) {
  // Read each time, so a renewed token works without a restart.
  const token = () => readFileSync(tokenFile, 'utf8').trim();
  const gh = {
    async call(method, address, path, body) {
      const res = await fetch(`${config.api ?? API}${address}`, {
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
      if (!res.ok) throw Object.assign(new Error(`GitHub ${method} ${path}: ${res.status} ${text.slice(0, 300)}`), { status: res.status });
      return text ? JSON.parse(text) : null;
    },
    rest: (method, path, body) => gh.call(method, `/repos/${config.slug}${path}`, path, body),
    // For what the other calls don't tell. An answer with errors is an error, also when it has some data.
    async graphql(query, variables) {
      const answer = await gh.call('POST', '/graphql', '/graphql', { query, variables });
      if (answer?.errors || !answer?.data) throw new Error(`GitHub POST /graphql: ${JSON.stringify(answer?.errors ?? null).slice(0, 300)}`);
      return answer.data;
    },
    // Every page of a list, or an error. Half a list must never pass as the whole one. "key" names the list
    // where GitHub wraps it in an object.
    async list(path, key) {
      const all = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const data = await gh.rest('GET', `${path}${path.includes('?') ? '&' : '?'}per_page=${PER_PAGE}&page=${page}`);
        const items = key ? data?.[key] : data;
        if (!Array.isArray(items)) throw new Error(`GitHub GET ${path}: no list in the answer`);
        all.push(...items);
        if (items.length >= PER_PAGE) continue;
        if (all.length < (data.total_count ?? 0)) throw new Error(`GitHub GET ${path}: ${all.length} of ${data.total_count} entries came`);
        return all;
      }
      throw new Error(`GitHub GET ${path}: more than ${MAX_PAGES} pages`);
    },
    // The log of one job. GitHub answers with a short-lived address elsewhere, which gets no token. Of a long log
    // only the end is kept, from the first whole line on, so that no line is read half.
    async jobLog(id) {
      const path = `/actions/jobs/${id}/logs`;
      const signal = AbortSignal.timeout(60_000);
      const address = `${config.api ?? API}/repos/${config.slug}${path}`;
      let res = await fetch(address, { redirect: 'manual', headers: { authorization: `Bearer ${token()}`, 'user-agent': 'loopkit' }, signal });
      const elsewhere = res.status >= 300 && res.status < 400 && res.headers.get('location');
      if (elsewhere) res = await fetch(new URL(elsewhere, address), { headers: { 'user-agent': 'loopkit' }, signal });
      if (!res.ok) throw Object.assign(new Error(`GitHub GET ${path}: ${res.status}`), { status: res.status });
      let chunks = [];
      let size = 0;
      let cut = false;
      for await (const chunk of res.body ?? []) {
        chunks.push(chunk);
        size += chunk.length;
        if (size <= 2 * MAX_LOG) continue;
        chunks = [Buffer.concat(chunks).subarray(-MAX_LOG)];
        size = MAX_LOG;
        cut = true;
      }
      let data = Buffer.concat(chunks);
      if (cut || data.length > MAX_LOG) {
        data = data.subarray(-MAX_LOG);
        data = data.subarray(data.indexOf(10) < 0 ? data.length : data.indexOf(10) + 1);
        cut = true;
      }
      return { text: data.toString('utf8'), cut };
    },
    // Through the environment, because arguments are visible to every user of the machine.
    gitEnv() {
      const basic = Buffer.from(`x-access-token:${token()}`).toString('base64');
      return { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}` };
    },
  };
  return gh;
}
