import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ANALYTICS_ALLOWED_ORIGINS_META,
  ANALYTICS_DEFAULT_ORIGINS,
  ANALYTICS_ORIGINS_ENV,
  MAX_ANALYTICS_EXTRA_ORIGINS,
  buildAnalyticsAllowedOrigins,
  buildAnalyticsConnectSrc,
  buildContentPerformance,
  emptyAnalyticsSnapshot,
  fetchAnalytics,
  normalizeAnalyticsOrigin,
  parseAnalyticsOrigins,
  resolveDateRange,
  sanitizeAnalyticsMessage,
  validateAnalyticsEndpoint,
} from '../src/lib/cms/analytics.ts';
import type {
  AnalyticsConfig,
  AnalyticsCredentials,
  AnalyticsSnapshot,
  AnalyticsTrendPoint,
} from '../src/lib/cms/models.ts';

interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  redirect: RequestRedirect | undefined;
  credentials: RequestCredentials | undefined;
}

function fakeFetch(
  handler: (call: FetchCall, index: number) => unknown | Response | Promise<unknown | Response>
): { fetchImpl: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {};
    if (init?.headers && typeof init.headers === 'object' && !Array.isArray(init.headers) && !(init.headers instanceof Headers)) {
      for (const [key, value] of Object.entries(init.headers as Record<string, string>)) headers[key] = String(value);
    }
    const call: FetchCall = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers,
      body: typeof init?.body === 'string' ? init.body : null,
      redirect: init?.redirect,
      credentials: init?.credentials,
    };
    calls.push(call);
    const result = await handler(call, calls.length - 1);
    if (result instanceof Response) return result;
    return new Response(JSON.stringify(result ?? null), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const CONTENT = 'src/content/docs';
const BASE = '/project-documentation';
const RANGE = { from: '2026-12-01', to: '2026-12-07' };
const ISO_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function okSnapshot(partial: Partial<AnalyticsSnapshot> = {}): AnalyticsSnapshot {
  return {
    provider: 'plausible',
    configured: true,
    status: 'ok',
    message: '',
    range: { ...RANGE },
    topPages: [],
    sources: [],
    devices: [],
    countries: [],
    queries: [],
    trend: [],
    fetchedAt: '2026-12-18T00:00:00.000Z',
    capabilities: [],
    ...partial,
  };
}

/* ------------------------------------------------------------ date helpers */

test('resolveDateRange returns inclusive UTC ranges for 7d, 30d and 90d', () => {
  const now = new Date('2026-12-18T23:30:00Z');
  assert.deepEqual(resolveDateRange('7d', now), { from: '2026-12-12', to: '2026-12-18' });
  assert.deepEqual(resolveDateRange('30d', now), { from: '2026-11-19', to: '2026-12-18' });
  assert.deepEqual(resolveDateRange('90d', now), { from: '2026-09-20', to: '2026-12-18' });
  // Month and leap-year boundaries use UTC calendar days.
  assert.deepEqual(resolveDateRange('7d', new Date('2026-03-01T00:00:00Z')), { from: '2026-02-23', to: '2026-03-01' });
  assert.deepEqual(resolveDateRange('7d', new Date('2028-03-01T12:00:00+14:00')), { from: '2028-02-23', to: '2028-02-29' });
  // Inclusive length matches the preset.
  const long = resolveDateRange('90d', now);
  const from = Date.parse(long.from + 'T00:00:00Z');
  const to = Date.parse(long.to + 'T00:00:00Z');
  assert.equal((to - from) / 86400000 + 1, 90);
  // Default `now` produces valid ISO dates.
  const auto = resolveDateRange('30d');
  assert.match(auto.from, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(auto.to, /^\d{4}-\d{2}-\d{2}$/);
});

/* -------------------------------------------------------------- unconfigured */

test('unconfigured analytics never calls fetch and returns empty, honest snapshots', async () => {
  const cases: Array<{
    name: string;
    config: AnalyticsConfig;
    credentials: AnalyticsCredentials;
    endpoint?: string;
    message: RegExp;
    provider?: string;
  }> = [
    {
      name: 'no provider',
      config: { provider: '', siteId: 'example.com' },
      credentials: { token: 'secret' },
      message: /not configured/i,
    },
    {
      name: 'unknown provider',
      config: { provider: 'matomo' as AnalyticsConfig['provider'], siteId: 'example.com' },
      credentials: { token: 'secret' },
      message: /not configured/i,
    },
    {
      name: 'plausible missing domain',
      config: { provider: 'plausible', siteId: '  ' },
      credentials: { token: 'secret' },
      message: /Plausible domain/,
      provider: 'plausible',
    },
    {
      name: 'plausible missing token',
      config: { provider: 'plausible', siteId: 'example.com' },
      credentials: { token: '   ' },
      message: /Plausible API token/,
      provider: 'plausible',
    },
    {
      name: 'umami missing endpoint',
      config: { provider: 'umami', siteId: 'site-123' },
      credentials: { token: 'secret' },
      message: /Umami needs an API endpoint/,
      provider: 'umami',
    },
    {
      name: 'umami missing website id',
      config: { provider: 'umami', siteId: '', endpoint: 'https://umami.example.com' },
      credentials: { token: 'secret' },
      message: /Umami website ID/,
      provider: 'umami',
    },
    {
      name: 'ga4 missing property id',
      config: { provider: 'ga4', siteId: '' },
      credentials: { token: 'secret' },
      message: /GA4 property ID/,
      provider: 'ga4',
    },
    {
      name: 'ga4 missing token',
      config: { provider: 'ga4', siteId: '123456' },
      credentials: { token: '' },
      message: /GA4 access token/,
      provider: 'ga4',
    },
    {
      name: 'endpoint with credentials',
      config: { provider: 'umami', siteId: 'site-123', endpoint: 'https://user:pass@umami.example.com' },
      credentials: { token: 'secret' },
      message: /must not embed usernames or passwords/,
      provider: 'umami',
    },
    {
      name: 'endpoint with query string',
      config: { provider: 'plausible', siteId: 'example.com', endpoint: 'https://proxy.example.com/?token=x' },
      credentials: { token: 'secret' },
      message: /without a query string or fragment/,
      provider: 'plausible',
    },
    {
      name: 'non-https endpoint',
      config: { provider: 'ga4', siteId: '123', endpoint: 'ftp://proxy.example.com' },
      credentials: { token: 'secret' },
      message: /must use https:\/\//,
      provider: 'ga4',
    },
    {
      name: 'plain http endpoint',
      config: { provider: 'umami', siteId: 'site-123', endpoint: 'http://umami.example.com' },
      credentials: { token: 'secret' },
      message: /must use https:\/\//,
      provider: 'umami',
    },
    {
      name: 'protocol-relative proxy path',
      config: { provider: 'umami', siteId: 'site-123', endpoint: '//evil.example.com/analytics' },
      credentials: { token: 'secret' },
      message: /single \/ \(not \/\/\)/,
      provider: 'umami',
    },
    {
      name: 'relative proxy path with query',
      config: { provider: 'umami', siteId: 'site-123', endpoint: '/analytics/umami?token=x' },
      credentials: { token: 'secret' },
      message: /without a query string or fragment/,
      provider: 'umami',
    },
    {
      name: 'endpoint with wildcard',
      config: { provider: 'ga4', siteId: '123', endpoint: 'https://*.example.com' },
      credentials: { token: 'secret' },
      message: /must not contain wildcards/,
      provider: 'ga4',
    },
  ];

  for (const item of cases) {
    const { fetchImpl, calls } = fakeFetch(() => {
      throw new Error('fetch must not be called for unconfigured analytics');
    });
    const snapshot = await fetchAnalytics(item.config, item.credentials, {
      ...RANGE,
      fetchImpl,
      ...(item.endpoint ? { endpoint: item.endpoint } : {}),
    });
    assert.equal(calls.length, 0, item.name);
    assert.equal(snapshot.status, 'unconfigured', item.name);
    assert.equal(snapshot.configured, false, item.name);
    assert.match(snapshot.message, item.message, item.name);
    assert.equal(snapshot.provider, item.provider ?? '', item.name);
    assert.deepEqual(snapshot.topPages, [], item.name);
    assert.deepEqual(snapshot.sources, [], item.name);
    assert.deepEqual(snapshot.devices, [], item.name);
    assert.deepEqual(snapshot.countries, [], item.name);
    assert.deepEqual(snapshot.queries, [], item.name);
    assert.deepEqual(snapshot.trend, [], item.name);
    assert.equal(snapshot.pageviews, undefined, item.name);
    assert.equal(snapshot.visitors, undefined, item.name);
    assert.equal(snapshot.bounceRate, undefined, item.name);
    assert.equal(snapshot.durationSeconds, undefined, item.name);
    assert.deepEqual(snapshot.capabilities, [], item.name);
    assert.match(snapshot.fetchedAt, ISO_TS, item.name);
  }

  // Credentials.siteId can fill in a missing config site ID; options.endpoint beats config endpoint.
  const { fetchImpl, calls } = fakeFetch((call) => {
    const url = new URL(call.url);
    if (url.pathname.endsWith('/aggregate')) return { results: {} };
    return { results: [] };
  });
  const snapshot = await fetchAnalytics(
    { provider: 'plausible', siteId: '', endpoint: 'https://ignored.example.com' },
    { token: 'secret', siteId: 'fallback.example.com' },
    { ...RANGE, fetchImpl, endpoint: 'https://override.example.com/', allowedOrigins: ['https://override.example.com'] }
  );
  assert.equal(snapshot.status, 'ok');
  assert.equal(calls.length, 6);
  assert.ok(calls.every((call) => call.url.startsWith('https://override.example.com/api/v2/stats/')));
  const aggregate = calls.find((call) => new URL(call.url).pathname.endsWith('/aggregate'))!;
  assert.equal(new URL(aggregate.url).searchParams.get('site_id'), 'fallback.example.com');
});

test('emptyAnalyticsSnapshot defaults and sanitizeAnalyticsMessage', () => {
  const config: AnalyticsConfig = { provider: 'plausible', siteId: 'example.com', configured: true };
  const base = emptyAnalyticsSnapshot('plausible', config, RANGE, 'unconfigured', '', '2026-12-18T00:00:00.000Z');
  assert.equal(base.provider, 'plausible');
  assert.equal(base.configured, false);
  assert.equal(base.status, 'unconfigured');
  assert.match(base.message, /not connected in this browser session/);
  assert.equal(base.fetchedAt, '2026-12-18T00:00:00.000Z');
  assert.deepEqual(base.topPages, []);
  assert.deepEqual(base.capabilities, []);

  const providerFromConfig = emptyAnalyticsSnapshot('', config, RANGE);
  assert.equal(providerFromConfig.provider, 'plausible');
  assert.match(providerFromConfig.fetchedAt, ISO_TS);

  const noProvider = emptyAnalyticsSnapshot('', null, RANGE);
  assert.equal(noProvider.provider, '');
  assert.match(noProvider.message, /not configured/);

  const permission = emptyAnalyticsSnapshot('umami', { provider: 'umami', siteId: 'x' }, RANGE, 'permission');
  assert.equal(permission.configured, true);
  assert.equal(permission.status, 'permission');
  assert.match(permission.message, /Umami denied access/);

  const explicit = emptyAnalyticsSnapshot('ga4', null, RANGE, 'error', 'Custom failure');
  assert.equal(explicit.message, 'Custom failure');
  assert.equal(explicit.configured, true);

  assert.equal(sanitizeAnalyticsMessage('bad token abc123 here', ['abc123']), 'bad token [redacted] here');
  assert.equal(sanitizeAnalyticsMessage('encoded abc%2F123 and raw abc/123', ['abc/123']), 'encoded [redacted] and raw [redacted]');
  assert.equal(sanitizeAnalyticsMessage('line\nbreak\u0000null', []), 'line break null');
  assert.equal(sanitizeAnalyticsMessage('x'.repeat(400), []).length, 300);
  assert.ok(sanitizeAnalyticsMessage('x'.repeat(400), []).endsWith('...'));
});

/* ------------------------------------------------------------------ Plausible */

test('Plausible adapter calls the documented aggregate, breakdown and timeseries endpoints and maps results', async () => {
  const token = 'plausible-secret-token';
  const { fetchImpl, calls } = fakeFetch((call) => {
    const url = new URL(call.url);
    switch (url.pathname) {
      case '/api/v2/stats/aggregate':
        return {
          results: {
            bounce_rate: { value: 53 },
            pageviews: { value: 120 },
            visit_duration: { value: 86 },
            visitors: { value: 80 },
          },
        };
      case '/api/v2/stats/breakdown': {
        const property = url.searchParams.get('property');
        if (property === 'event:page') {
          return {
            results: [
              { page: '/project-documentation/voxelworld/blocks/', visitors: 40, pageviews: 70 },
              { page: '/project-documentation/', visitors: 30, pageviews: 50 },
              { page: '/no-metrics/', visitors: 5 },
            ],
          };
        }
        if (property === 'visit:source') return { results: [{ source: 'Google', visitors: 45 }, { source: 'Direct / None', visitors: 35 }] };
        if (property === 'visit:device') return { results: [{ device: 'Desktop', visitors: 60 }, { device: 'Mobile', visitors: 20 }] };
        if (property === 'visit:country') return { results: [{ country: 'US', visitors: 50 }, { country: 'DE', visitors: 30 }] };
        return { results: [] };
      }
      case '/api/v2/stats/timeseries':
        return {
          results: [
            { date: '2026-12-02', pageviews: 40, visitors: 30 },
            { date: '2026-12-01', pageviews: 30, visitors: 20 },
          ],
        };
      default:
        throw new Error('unexpected Plausible URL ' + call.url);
    }
  });

  const snapshot = await fetchAnalytics(
    { provider: 'plausible', siteId: 'example.com' },
    { token },
    { ...RANGE, fetchImpl }
  );

  assert.equal(calls.length, 6);
  assert.ok(calls.every((call) => call.method === 'GET'));
  assert.ok(calls.every((call) => call.url.startsWith('https://plausible.io/api/v2/stats/')));
  assert.ok(calls.every((call) => call.headers.Authorization === 'Bearer ' + token));
  assert.ok(calls.every((call) => call.headers.Accept === 'application/json'));
  assert.ok(calls.every((call) => call.body === null));
  assert.ok(calls.every((call) => call.redirect === 'error'));

  const byPath = (suffix: string): FetchCall[] => calls.filter((call) => new URL(call.url).pathname === '/api/v2/stats/' + suffix);
  assert.equal(byPath('aggregate').length, 1);
  assert.equal(byPath('breakdown').length, 4);
  assert.equal(byPath('timeseries').length, 1);

  for (const call of calls) {
    const params = new URL(call.url).searchParams;
    assert.equal(params.get('site_id'), 'example.com');
    assert.equal(params.get('period'), 'custom');
    assert.equal(params.get('date'), '2026-12-01,2026-12-07');
  }
  const aggregateParams = new URL(byPath('aggregate')[0].url).searchParams;
  assert.equal(aggregateParams.get('metrics'), 'visitors,pageviews,bounce_rate,visit_duration');
  const breakdownParams = byPath('breakdown').map((call) => new URL(call.url).searchParams);
  const pagesParams = breakdownParams.find((params) => params.get('property') === 'event:page')!;
  assert.equal(pagesParams.get('limit'), '10');
  assert.equal(pagesParams.get('metrics'), 'visitors,pageviews');
  assert.deepEqual(
    breakdownParams.map((params) => params.get('property')).sort(),
    ['event:page', 'visit:country', 'visit:device', 'visit:source']
  );
  for (const property of ['visit:source', 'visit:device', 'visit:country']) {
    const params = breakdownParams.find((item) => item.get('property') === property)!;
    assert.equal(params.get('metrics'), 'visitors');
    assert.equal(params.get('limit'), '10');
  }
  assert.equal(new URL(byPath('timeseries')[0].url).searchParams.get('metrics'), 'visitors,pageviews');

  assert.equal(snapshot.provider, 'plausible');
  assert.equal(snapshot.configured, true);
  assert.equal(snapshot.status, 'ok');
  assert.equal(snapshot.message, '');
  assert.deepEqual(snapshot.range, RANGE);
  assert.match(snapshot.fetchedAt, ISO_TS);
  assert.equal(snapshot.pageviews, 120);
  assert.equal(snapshot.visitors, 80);
  assert.equal(snapshot.bounceRate, 0.53); // 53% converted to a 0..1 fraction
  assert.equal(snapshot.durationSeconds, 86);
  assert.deepEqual(snapshot.topPages, [
    { label: '/project-documentation/voxelworld/blocks/', value: 70, secondary: '40' },
    { label: '/project-documentation/', value: 50, secondary: '30' },
  ]); // row without pageviews is omitted, never zero-filled
  assert.deepEqual(snapshot.sources, [
    { label: 'Google', value: 45 },
    { label: 'Direct / None', value: 35 },
  ]);
  assert.deepEqual(snapshot.devices, [
    { label: 'Desktop', value: 60 },
    { label: 'Mobile', value: 20 },
  ]);
  assert.deepEqual(snapshot.countries, [
    { label: 'US', value: 50 },
    { label: 'DE', value: 30 },
  ]);
  assert.deepEqual(snapshot.queries, []);
  assert.deepEqual(snapshot.trend, [
    { date: '2026-12-01', pageviews: 30, visitors: 20 },
    { date: '2026-12-02', pageviews: 40, visitors: 30 },
  ]);
  assert.deepEqual(snapshot.capabilities, ['totals', 'topPages', 'sources', 'devices', 'countries', 'trend']);
  assert.ok(!snapshot.capabilities.includes('queries'));
});

test('Plausible adapter leaves missing metrics undefined and supports query-style aggregate rows', async () => {
  const { fetchImpl, calls } = fakeFetch((call) => {
    const url = new URL(call.url);
    const pathname = url.pathname.replace(/^\/analytics/, '');
    if (pathname === '/api/v2/stats/aggregate') {
      return {
        results: [{ metrics: [7, 0.5] }],
        query: { metrics: ['visitors', 'bounce_rate'] },
      };
    }
    if (pathname === '/api/v2/stats/breakdown') {
      return { results: [{ dimensions: ['/docs/'], metrics: [9, 12] }] };
    }
    return { results: [{ dimensions: ['2026-12-02'], metrics: [3, 4] }] };
  });
  const snapshot = await fetchAnalytics(
    { provider: 'plausible', siteId: 'example.com', endpoint: 'https://plausible-proxy.example.com/analytics/' },
    { token: 't' },
    { ...RANGE, fetchImpl, allowedOrigins: ['https://plausible-proxy.example.com'] }
  );
  assert.equal(snapshot.status, 'ok');
  assert.ok(calls.every((call) => call.url.startsWith('https://plausible-proxy.example.com/analytics/api/v2/stats/')));
  assert.equal(snapshot.visitors, 7);
  assert.equal(snapshot.pageviews, undefined);
  assert.equal(snapshot.bounceRate, 0.005); // 0.5 as reported by a percentage-based API
  assert.equal(snapshot.durationSeconds, undefined);
  assert.ok(!('pageviews' in snapshot));
  assert.ok(!('durationSeconds' in snapshot));
  // Query-style breakdown rows: metrics are [visitors, pageviews].
  assert.deepEqual(snapshot.topPages, [{ label: '/docs/', value: 12, secondary: '9' }]);
  assert.deepEqual(snapshot.sources, [{ label: '/docs/', value: 9 }]);
  // Query-style timeseries rows: metrics are [visitors, pageviews].
  assert.deepEqual(snapshot.trend, [{ date: '2026-12-02', pageviews: 4, visitors: 3 }]);

  // A completely empty aggregate/breakdown response keeps totals undefined and rows empty.
  const empty = fakeFetch((call) => (call.url.includes('/aggregate') ? { results: {} } : { results: [] }));
  const emptySnapshot = await fetchAnalytics({ provider: 'plausible', siteId: 'example.com' }, { token: 't' }, { ...RANGE, fetchImpl: empty.fetchImpl });
  assert.equal(emptySnapshot.status, 'ok');
  assert.equal(emptySnapshot.pageviews, undefined);
  assert.equal(emptySnapshot.visitors, undefined);
  assert.equal(emptySnapshot.bounceRate, undefined);
  assert.equal(emptySnapshot.durationSeconds, undefined);
  assert.deepEqual(emptySnapshot.topPages, []);
  assert.deepEqual(emptySnapshot.trend, []);
});

/* --------------------------------------------------------------------- Umami */

test('Umami adapter calls stats and metrics routes with millisecond timestamps and maps available fields', async () => {
  const token = 'umami-secret-token';
  const { fetchImpl, calls } = fakeFetch((call) => {
    const url = new URL(call.url);
    if (url.pathname === '/api/websites/site-123/stats') {
      return {
        pageviews: 100,
        visitors: 40,
        visits: 50,
        bounces: 10,
        totaltime: 300,
        comparison: { pageviews: 80, visitors: 30, visits: 35, bounces: 7, totaltime: 200 },
      };
    }
    if (url.pathname === '/api/websites/site-123/metrics') {
      const type = url.searchParams.get('type');
      if (type === 'path') {
        return [
          { x: '/project-documentation/voxelworld/blocks/', y: 30 },
          { x: '/project-documentation/', y: 20 },
          { x: null, y: 2 },
          { x: '/bad/', y: 'n/a' },
        ];
      }
      if (type === 'referrer') return [{ x: 'google.com', y: 15 }, { x: '', y: 5 }];
      if (type === 'device') return [{ x: 'desktop', y: 25 }];
      if (type === 'country') return [{ x: 'US', y: 20 }];
    }
    throw new Error('unexpected Umami URL ' + call.url);
  });

  const snapshot = await fetchAnalytics(
    { provider: 'umami', siteId: 'site-123', endpoint: 'https://umami.example.com/' },
    { token },
    { ...RANGE, fetchImpl, allowedOrigins: ['https://umami.example.com'] }
  );

  assert.equal(calls.length, 5);
  assert.ok(calls.every((call) => call.method === 'GET'));
  assert.ok(calls.every((call) => call.headers.Authorization === 'Bearer ' + token));
  assert.ok(calls.every((call) => call.headers.Accept === 'application/json'));
  assert.ok(calls.every((call) => call.url.startsWith('https://umami.example.com/api/websites/site-123/')));

  const statsCall = calls.find((call) => call.url.includes('/stats?'))!;
  const statsParams = new URL(statsCall.url).searchParams;
  assert.equal(statsParams.get('startAt'), String(Date.UTC(2026, 11, 1, 0, 0, 0, 0)));
  assert.equal(statsParams.get('endAt'), String(Date.UTC(2026, 11, 7, 23, 59, 59, 999)));
  const metricCalls = calls.filter((call) => call.url.includes('/metrics?'));
  assert.equal(metricCalls.length, 4);
  for (const call of metricCalls) {
    const params = new URL(call.url).searchParams;
    assert.equal(params.get('startAt'), String(Date.UTC(2026, 11, 1, 0, 0, 0, 0)));
    assert.equal(params.get('endAt'), String(Date.UTC(2026, 11, 7, 23, 59, 59, 999)));
    assert.equal(params.get('limit'), '10');
  }
  assert.deepEqual(metricCalls.map((call) => new URL(call.url).searchParams.get('type')).sort(), ['country', 'device', 'path', 'referrer']);

  assert.equal(snapshot.provider, 'umami');
  assert.equal(snapshot.configured, true);
  assert.equal(snapshot.status, 'ok');
  assert.equal(snapshot.pageviews, 100);
  assert.equal(snapshot.visitors, 40);
  assert.equal(snapshot.bounceRate, 0.2); // 10 bounces / 50 visits
  assert.equal(snapshot.durationSeconds, 300);
  assert.deepEqual(snapshot.topPages, [
    { label: '/project-documentation/voxelworld/blocks/', value: 30 },
    { label: '/project-documentation/', value: 20 },
    { label: '(not set)', value: 2 },
  ]);
  assert.deepEqual(snapshot.sources, [
    { label: 'google.com', value: 15 },
    { label: '(not set)', value: 5 },
  ]);
  assert.deepEqual(snapshot.devices, [{ label: 'desktop', value: 25 }]);
  assert.deepEqual(snapshot.countries, [{ label: 'US', value: 20 }]);
  assert.deepEqual(snapshot.queries, []);
  assert.deepEqual(snapshot.trend, []);
  assert.deepEqual(snapshot.capabilities, ['totals', 'topPages', 'sources', 'devices', 'countries']);
});

test('Umami adapter accepts legacy { value } stats wrappers, leaves missing fields undefined and never invents bounce rate', async () => {
  const legacy = fakeFetch((call) => {
    const url = new URL(call.url);
    if (url.pathname.endsWith('/stats')) {
      return {
        pageviews: { value: 12 },
        visitors: { value: 5 },
        visits: { value: 0 },
        bounces: { value: 0 },
        totaltime: { value: 60 },
      };
    }
    if (url.pathname.endsWith('/metrics')) {
      const type = url.searchParams.get('type');
      if (type === 'path') return { path: [{ x: '/a', y: 3 }] };
      return { data: [{ x: 'x', y: 2 }] };
    }
    return {};
  });
  const snapshot = await fetchAnalytics(
    { provider: 'umami', siteId: 'site-legacy', endpoint: 'https://umami.example.com' },
    { token: 't' },
    { ...RANGE, fetchImpl: legacy.fetchImpl, allowedOrigins: ['https://umami.example.com'] }
  );
  assert.equal(snapshot.status, 'ok');
  assert.equal(snapshot.pageviews, 12);
  assert.equal(snapshot.visitors, 5);
  assert.equal(snapshot.durationSeconds, 60);
  assert.equal(snapshot.bounceRate, undefined); // 0 visits → cannot derive a rate
  assert.deepEqual(snapshot.topPages, [{ label: '/a', value: 3 }]);
  assert.deepEqual(snapshot.sources, [{ label: 'x', value: 2 }]);

  const empty = fakeFetch((call) => (call.url.includes('/stats?') ? { pageviews: 6 } : []));
  const emptySnapshot = await fetchAnalytics(
    { provider: 'umami', siteId: 'site-123', endpoint: 'https://umami.example.com' },
    { token: 't' },
    { ...RANGE, fetchImpl: empty.fetchImpl, allowedOrigins: ['https://umami.example.com'] }
  );
  assert.equal(emptySnapshot.status, 'ok');
  assert.equal(emptySnapshot.pageviews, 6);
  assert.equal(emptySnapshot.visitors, undefined);
  assert.equal(emptySnapshot.bounceRate, undefined);
  assert.equal(emptySnapshot.durationSeconds, undefined);
  assert.ok(!('visitors' in emptySnapshot));
  assert.deepEqual(emptySnapshot.topPages, []);
});

/* ----------------------------------------------------------------------- GA4 */

test('GA4 adapter posts three runReport requests to the Data API and maps totals, top pages and trend', async () => {
  const token = 'ga4-secret-access-token';
  const { fetchImpl, calls } = fakeFetch((call) => {
    const body = JSON.parse(call.body ?? '{}') as { dimensions?: Array<{ name: string }> };
    if (!body.dimensions) {
      return {
        rows: [
          {
            metricValues: [
              { value: '1234' },
              { value: '456' },
              { value: '0.42' },
              { value: '75.5' },
            ],
          },
        ],
      };
    }
    if (body.dimensions[0]?.name === 'pagePath') {
      return {
        rows: [
          { dimensionValues: [{ value: '/project-documentation/voxelworld/blocks/' }], metricValues: [{ value: '700' }] },
          { dimensionValues: [{ value: '/project-documentation/' }], metricValues: [{ value: '300' }] },
          { dimensionValues: [{ value: '/zero/' }], metricValues: [{ value: 'n/a' }] },
        ],
      };
    }
    if (body.dimensions[0]?.name === 'date') {
      return {
        rows: [
          { dimensionValues: [{ value: '20261202' }], metricValues: [{ value: '60' }, { value: '40' }] },
          { dimensionValues: [{ value: '20261201' }], metricValues: [{ value: '30' }, { value: '20' }] },
          { dimensionValues: [{ value: '20261203' }], metricValues: [{ value: 'bad' }, { value: '1' }] },
        ],
      };
    }
    throw new Error('unexpected GA4 report body ' + JSON.stringify(body));
  });

  const snapshot = await fetchAnalytics(
    { provider: 'ga4', siteId: 'properties/123456' },
    { token },
    { ...RANGE, fetchImpl }
  );

  assert.equal(calls.length, 3);
  const expectedUrl = 'https://analyticsdata.googleapis.com/v1beta/properties/123456:runReport';
  for (const call of calls) {
    assert.equal(call.url, expectedUrl);
    assert.equal(call.method, 'POST');
    assert.equal(call.headers.Authorization, 'Bearer ' + token);
    assert.equal(call.headers.Accept, 'application/json');
    assert.equal(call.headers['Content-Type'], 'application/json');
    assert.equal(call.redirect, 'error');
  }
  const bodies = calls.map((call) => JSON.parse(call.body ?? '{}') as Record<string, unknown>);
  const totalsBody = bodies.find((body) => body.dimensions === undefined)!;
  assert.deepEqual(totalsBody, {
    dateRanges: [{ startDate: '2026-12-01', endDate: '2026-12-07' }],
    metrics: [{ name: 'screenPageViews' }, { name: 'activeUsers' }, { name: 'bounceRate' }, { name: 'averageSessionDuration' }],
  });
  const pagesBody = bodies.find((body) => Array.isArray(body.dimensions) && (body.dimensions as Array<{ name: string }>)[0]?.name === 'pagePath')!;
  assert.deepEqual(pagesBody, {
    dateRanges: [{ startDate: '2026-12-01', endDate: '2026-12-07' }],
    dimensions: [{ name: 'pagePath' }],
    metrics: [{ name: 'screenPageViews' }],
    limit: '10',
  });
  const trendBody = bodies.find((body) => Array.isArray(body.dimensions) && (body.dimensions as Array<{ name: string }>)[0]?.name === 'date')!;
  assert.deepEqual(trendBody, {
    dateRanges: [{ startDate: '2026-12-01', endDate: '2026-12-07' }],
    dimensions: [{ name: 'date' }],
    metrics: [{ name: 'screenPageViews' }, { name: 'activeUsers' }],
  });

  assert.equal(snapshot.provider, 'ga4');
  assert.equal(snapshot.status, 'ok');
  assert.equal(snapshot.pageviews, 1234);
  assert.equal(snapshot.visitors, 456);
  assert.equal(snapshot.bounceRate, 0.42);
  assert.equal(snapshot.durationSeconds, 75.5);
  assert.deepEqual(snapshot.topPages, [
    { label: '/project-documentation/voxelworld/blocks/', value: 700 },
    { label: '/project-documentation/', value: 300 },
  ]);
  assert.deepEqual(snapshot.trend, [
    { date: '2026-12-01', pageviews: 30, visitors: 20 },
    { date: '2026-12-02', pageviews: 60, visitors: 40 },
  ]);
  // Unsupported dimensions stay empty and are declared via capabilities.
  assert.deepEqual(snapshot.sources, []);
  assert.deepEqual(snapshot.devices, []);
  assert.deepEqual(snapshot.countries, []);
  assert.deepEqual(snapshot.queries, []);
  assert.deepEqual(snapshot.capabilities, ['totals', 'topPages', 'trend']);
});

test('GA4 adapter supports a configured proxy endpoint, and leaves absent rows undefined', async () => {
  const { fetchImpl, calls } = fakeFetch(() => ({}));
  const empty = await fetchAnalytics(
    { provider: 'ga4', siteId: '123456', endpoint: 'https://proxy.example.com/ga4/' },
    { token: 'proxy-token' },
    { ...RANGE, fetchImpl, allowedOrigins: ['https://proxy.example.com'] }
  );
  assert.equal(empty.status, 'ok');
  assert.equal(calls.length, 3);
  for (const call of calls) {
    assert.equal(call.url, 'https://proxy.example.com/ga4?property=123456');
    assert.equal(call.method, 'POST');
    assert.equal(call.headers.Authorization, 'Bearer proxy-token');
  }
  assert.equal(empty.pageviews, undefined);
  assert.equal(empty.visitors, undefined);
  assert.equal(empty.bounceRate, undefined);
  assert.equal(empty.durationSeconds, undefined);
  assert.ok(!('pageviews' in empty));
  assert.deepEqual(empty.topPages, []);
  assert.deepEqual(empty.trend, []);

  // `siteId` without the properties/ prefix and credentials.endpoint fallback work too.
  const prefixed = fakeFetch(() => ({ rows: [] }));
  await fetchAnalytics(
    { provider: 'ga4', siteId: '987' },
    { token: 't', endpoint: 'https://proxy2.example.com/report' },
    { ...RANGE, fetchImpl: prefixed.fetchImpl, allowedOrigins: ['https://proxy2.example.com'] }
  );
  assert.equal(prefixed.calls[0].url, 'https://proxy2.example.com/report?property=987');
});

/* ------------------------------------------------------------ error handling */

test('401 and 403 responses become sanitized permission snapshots and other HTTP/JSON/shape failures become error snapshots', async () => {
  const token = 'super-secret-token-value';
  const deny = (status: number, statusText = ''): Response =>
    new Response(JSON.stringify({ error: 'nope', token }), { status, statusText, headers: { 'Content-Type': 'application/json' } });

  // 401 on Plausible → permission.
  const p401 = fakeFetch(() => deny(401, 'Unauthorized'));
  const plausible401 = await fetchAnalytics({ provider: 'plausible', siteId: 'example.com' }, { token }, { ...RANGE, fetchImpl: p401.fetchImpl });
  assert.equal(plausible401.status, 'permission');
  assert.equal(plausible401.configured, true);
  assert.equal(plausible401.provider, 'plausible');
  assert.match(plausible401.message, /Plausible rejected the API token \(HTTP 401\)/);
  assert.ok(!JSON.stringify(plausible401).includes(token));
  assert.deepEqual(plausible401.topPages, []);
  assert.equal(plausible401.pageviews, undefined);

  // 403 on Umami → permission with access wording.
  const u403 = fakeFetch(() => deny(403, 'Forbidden'));
  const umami403 = await fetchAnalytics({ provider: 'umami', siteId: 'site-1', endpoint: 'https://umami.example.com' }, { token }, { ...RANGE, fetchImpl: u403.fetchImpl, allowedOrigins: ['https://umami.example.com'] });
  assert.equal(umami403.status, 'permission');
  assert.equal(umami403.configured, true);
  assert.match(umami403.message, /Umami denied access \(HTTP 403\)/);
  assert.ok(!JSON.stringify(umami403).includes(token));

  // 403 on GA4 → permission.
  const g403 = fakeFetch(() => deny(403));
  const ga4403 = await fetchAnalytics({ provider: 'ga4', siteId: '123' }, { token }, { ...RANGE, fetchImpl: g403.fetchImpl });
  assert.equal(ga4403.status, 'permission');
  assert.match(ga4403.message, /Google Analytics 4 denied access \(HTTP 403\)/);

  // 500 with status text echoing the token → error, token scrubbed even from statusText.
  const echo = fakeFetch(() => new Response('server exploded ' + token, { status: 500, statusText: 'bad token ' + token }));
  const serverError = await fetchAnalytics({ provider: 'plausible', siteId: 'example.com' }, { token }, { ...RANGE, fetchImpl: echo.fetchImpl });
  assert.equal(serverError.status, 'error');
  assert.equal(serverError.configured, true);
  assert.match(serverError.message, /Plausible returned HTTP 500/);
  assert.ok(serverError.message.includes('[redacted]'));
  assert.ok(!serverError.message.includes(token));
  assert.ok(!JSON.stringify(serverError).includes(token));

  // 429 on GA4 → error with status code.
  const tooMany = fakeFetch(() => new Response('slow down', { status: 429, statusText: 'Too Many Requests' }));
  const ga4429 = await fetchAnalytics({ provider: 'ga4', siteId: '123' }, { token }, { ...RANGE, fetchImpl: tooMany.fetchImpl });
  assert.equal(ga4429.status, 'error');
  assert.match(ga4429.message, /Google Analytics 4 returned HTTP 429 \(Too Many Requests\)/);
  assert.ok(!JSON.stringify(ga4429).includes(token));

  // Invalid JSON → error.
  const badJson = fakeFetch(() => new Response('<html>not json</html>', { status: 200 }));
  const jsonError = await fetchAnalytics({ provider: 'umami', siteId: 'site-1', endpoint: 'https://umami.example.com' }, { token }, { ...RANGE, fetchImpl: badJson.fetchImpl, allowedOrigins: ['https://umami.example.com'] });
  assert.equal(jsonError.status, 'error');
  assert.match(jsonError.message, /Umami returned a response that was not valid JSON/);
  assert.ok(!JSON.stringify(jsonError).includes(token));

  // Unexpected JSON shape (array where an object is required) → error, not fabricated data.
  const wrongShape = fakeFetch(() => []);
  const shapeError = await fetchAnalytics({ provider: 'ga4', siteId: '123' }, { token }, { ...RANGE, fetchImpl: wrongShape.fetchImpl });
  assert.equal(shapeError.status, 'error');
  assert.match(shapeError.message, /unexpected response shape/);
  const plausibleWrongShape = fakeFetch(() => []);
  const plausibleShape = await fetchAnalytics({ provider: 'plausible', siteId: 'example.com' }, { token }, { ...RANGE, fetchImpl: plausibleWrongShape.fetchImpl });
  assert.equal(plausibleShape.status, 'error');
  assert.match(plausibleShape.message, /Plausible returned an unexpected response shape/);

  // One failed breakdown request fails the whole snapshot; no partial data is returned.
  const partialFail = fakeFetch((call) => {
    const url = new URL(call.url);
    if (url.searchParams.get('property') === 'visit:source') return new Response('boom', { status: 502, statusText: 'Bad Gateway' });
    if (url.pathname.endsWith('/aggregate')) return { results: { pageviews: { value: 10 } } };
    return { results: [] };
  });
  const partialError = await fetchAnalytics({ provider: 'plausible', siteId: 'example.com' }, { token }, { ...RANGE, fetchImpl: partialFail.fetchImpl });
  assert.equal(partialError.status, 'error');
  assert.match(partialError.message, /Plausible returned HTTP 502 \(Bad Gateway\)/);
  assert.equal(partialError.pageviews, undefined);
  assert.deepEqual(partialError.topPages, []);
  assert.ok(!JSON.stringify(partialError).includes(token));
});

test('network failures are caught, sanitized and never leak credentials', async () => {
  const token = 'network-secret-token';
  const throwing = fakeFetch(() => {
    throw new Error('connect ECONNREFUSED while sending Bearer ' + token + ' (encoded ' + encodeURIComponent(token) + ')');
  });
  const snapshot = await fetchAnalytics({ provider: 'umami', siteId: 'site-1', endpoint: 'https://umami.example.com' }, { token }, { ...RANGE, fetchImpl: throwing.fetchImpl, allowedOrigins: ['https://umami.example.com'] });
  assert.equal(snapshot.status, 'error');
  assert.equal(snapshot.configured, true);
  assert.match(snapshot.message, /^Could not reach Umami: /);
  assert.match(snapshot.message, /ECONNREFUSED/);
  assert.ok(snapshot.message.includes('[redacted]'));
  assert.ok(!snapshot.message.includes(token));
  assert.ok(!snapshot.message.includes(encodeURIComponent(token)));
  assert.ok(!JSON.stringify(snapshot).includes(token));
  assert.equal(snapshot.fetchedAt.length > 0, true);

  // Non-Error rejection values are handled and scrubbed too.
  const stringThrow = (async () => {
    throw 'upstream said ' + token;
  }) as unknown as typeof fetch;
  const stringSnapshot = await fetchAnalytics({ provider: 'plausible', siteId: 'example.com' }, { token: 'network-secret-token' }, { ...RANGE, fetchImpl: stringThrow });
  assert.equal(stringSnapshot.status, 'error');
  assert.ok(!stringSnapshot.message.includes('network-secret-token'));
  assert.ok(stringSnapshot.message.includes('[redacted]'));

  // Garbage response objects (no status/json) become an error.
  const garbage = (async () => null) as unknown as typeof fetch;
  const garbageSnapshot = await fetchAnalytics({ provider: 'ga4', siteId: '123' }, { token }, { ...RANGE, fetchImpl: garbage });
  assert.equal(garbageSnapshot.status, 'error');
  assert.match(garbageSnapshot.message, /unexpected response/);
});

test('invalid date ranges fail with status error and never call fetch', async () => {
  const { fetchImpl, calls } = fakeFetch(() => {
    throw new Error('should not fetch');
  });
  const config: AnalyticsConfig = { provider: 'plausible', siteId: 'example.com' };
  const credentials: AnalyticsCredentials = { token: 'secret' };
  for (const range of [
    { from: '2026-13-01', to: '2026-12-07' },
    { from: '2026-02-30', to: '2026-03-01' },
    { from: '2026-12-08', to: '2026-12-07' },
    { from: 'not-a-date', to: '2026-12-07' },
    { from: '2026-12-01', to: '' },
  ]) {
    const snapshot = await fetchAnalytics(config, credentials, { ...range, fetchImpl });
    assert.equal(calls.length, 0, JSON.stringify(range));
    assert.equal(snapshot.status, 'error', JSON.stringify(range));
    assert.match(snapshot.message, /date range is invalid/);
    assert.deepEqual(snapshot.topPages, []);
  }
  assert.equal(calls.length, 0);
});

/* -------------------------------------------------- CSP & trusted origins */

test('CSP connect-src helper emits exact default origins and validated deduped extras', () => {
  assert.equal(ANALYTICS_ORIGINS_ENV, 'CMS_ANALYTICS_ORIGINS');
  assert.equal(ANALYTICS_ALLOWED_ORIGINS_META, 'cms-analytics-allowed-origins');
  assert.deepEqual([...ANALYTICS_DEFAULT_ORIGINS], ['https://plausible.io', 'https://analyticsdata.googleapis.com']);
  assert.deepEqual(buildAnalyticsAllowedOrigins(), ['https://plausible.io', 'https://analyticsdata.googleapis.com']);
  const defaultSrc = "'self' https://api.github.com https://plausible.io https://analyticsdata.googleapis.com";
  assert.equal(buildAnalyticsConnectSrc(), defaultSrc);
  assert.equal(buildAnalyticsConnectSrc('   '), defaultSrc);
  assert.equal(buildAnalyticsConnectSrc(null), defaultSrc);
  assert.ok(!buildAnalyticsConnectSrc().includes('*'));

  // Extra origins normalize (case, default port, trailing slash, dedupe); invalid entries are excluded.
  const raw =
    'https://umami.example.com, https://UMAMI.example.com:443/ https://plausible.io ' +
    'https://proxy.example.com:8443/ https://*.example.com http://plain.example.com ' +
    'https://user:pw@creds.example.com https://path.example.com/api https://q.example.com?x=1 ' +
    'https://h.example.com#x ftp://ftp.example.com /relative/path';
  const parsed = parseAnalyticsOrigins(raw);
  assert.deepEqual(parsed.origins, ['https://umami.example.com', 'https://plausible.io', 'https://proxy.example.com:8443']);
  assert.equal(parsed.rejected.length, 8);
  assert.equal(
    buildAnalyticsConnectSrc(raw),
    defaultSrc + ' https://umami.example.com https://proxy.example.com:8443'
  );
  const allowed = buildAnalyticsAllowedOrigins(raw);
  assert.deepEqual(allowed, [
    'https://plausible.io',
    'https://analyticsdata.googleapis.com',
    'https://umami.example.com',
    'https://proxy.example.com:8443',
  ]);
  // api.github.com is already in connect-src; an operator extra must not duplicate it.
  assert.equal(
    buildAnalyticsConnectSrc('https://api.github.com'),
    defaultSrc
  );

  // Origin normalization is strict: no path, query, fragment, credentials, wildcard or plain http.
  const okOrigin = normalizeAnalyticsOrigin('https://Example.com:443/');
  assert.ok(okOrigin.ok && okOrigin.value === 'https://example.com');
  for (const bad of [
    '',
    'http://example.com',
    'https://*.example.com',
    'https://user:pass@example.com',
    'https://example.com/path',
    'https://example.com?x=1',
    'https://example.com#frag',
    'https://example.com\\path',
    'ftp://example.com',
    'not a url',
  ]) {
    assert.equal(normalizeAnalyticsOrigin(bad).ok, false, bad);
  }

  // Bound the number of extra origins: at most MAX_ANALYTICS_EXTRA_ORIGINS are accepted.
  const many = Array.from({ length: MAX_ANALYTICS_EXTRA_ORIGINS + 4 }, (_, index) => 'https://u' + index + '.example.com').join(',');
  const bounded = parseAnalyticsOrigins(many);
  assert.equal(bounded.origins.length, MAX_ANALYTICS_EXTRA_ORIGINS);
  assert.equal(bounded.rejected.length, 4);
  assert.equal(buildAnalyticsAllowedOrigins(many).length, ANALYTICS_DEFAULT_ORIGINS.length + MAX_ANALYTICS_EXTRA_ORIGINS);
});

test('validateAnalyticsEndpoint allows provider defaults, trusted HTTPS origins and same-origin proxy paths only', () => {
  const plausible = validateAnalyticsEndpoint('https://plausible.io');
  assert.ok(plausible.ok && plausible.value === 'https://plausible.io' && plausible.origin === 'https://plausible.io' && !plausible.relative);
  const ga4 = validateAnalyticsEndpoint('https://analyticsdata.googleapis.com/v1beta/');
  assert.ok(ga4.ok && ga4.value === 'https://analyticsdata.googleapis.com/v1beta');

  // Custom absolute origins are rejected unless explicitly allowlisted.
  const untrusted = validateAnalyticsEndpoint('https://umami.example.com');
  assert.equal(untrusted.ok, false);
  if (!untrusted.ok) {
    assert.equal(untrusted.code, 'untrusted');
    assert.match(untrusted.error, /not trusted/);
    assert.match(untrusted.error, /CMS_ANALYTICS_ORIGINS/);
  }
  const allowed = validateAnalyticsEndpoint('https://umami.example.com/', { allowedOrigins: ['https://umami.example.com'] });
  assert.ok(allowed.ok && allowed.value === 'https://umami.example.com' && allowed.origin === 'https://umami.example.com');
  // Invalid allowlist entries never grant trust.
  const invalidAllowlist = validateAnalyticsEndpoint('https://evil.example.com', {
    allowedOrigins: ['https://*.example.com', 'http://evil.example.com', 'https://evil.example.com/path'],
  });
  assert.equal(invalidAllowlist.ok, false);
  if (!invalidAllowlist.ok) assert.equal(invalidAllowlist.code, 'untrusted');

  // Plain HTTP is rejected even if its origin is allowlisted.
  const http = validateAnalyticsEndpoint('http://umami.example.com', { allowedOrigins: ['https://umami.example.com'] });
  assert.equal(http.ok, false);
  if (!http.ok) assert.equal(http.code, 'invalid');

  // Root-relative same-origin proxy paths are allowed without an allowlist (covered by CSP 'self').
  for (const [raw, expected] of [
    ['/analytics/umami', '/analytics/umami'],
    ['/analytics/umami/', '/analytics/umami'],
    ['/analytics/ga4?x', ''],
  ] as Array<[string, string]>) {
    const checked = validateAnalyticsEndpoint(raw);
    if (expected) {
      assert.ok(checked.ok, raw);
      if (checked.ok) {
        assert.equal(checked.value, expected);
        assert.equal(checked.origin, null);
        assert.equal(checked.relative, true);
      }
    } else {
      assert.equal(checked.ok, false, raw);
    }
  }
  for (const bad of ['//evil.example.com/analytics', '/analytics/../secret', '/', '/\\evil', '/analytics with space']) {
    assert.equal(validateAnalyticsEndpoint(bad).ok, false, bad);
  }
});

test('fetchAnalytics rejects untrusted or plain-http custom endpoints before fetch or token send, and sends only to trusted origins with redirect error', async () => {
  const secret = 'never-send-this-token-xyz';
  const blockedFetch = () =>
    fakeFetch(() => {
      throw new Error('fetch must not be called for an untrusted endpoint');
    });

  // Custom Umami origin without allowlist → rejected before any fetch.
  const noAllowlist = blockedFetch();
  const blocked = await fetchAnalytics(
    { provider: 'umami', siteId: 'site-1', endpoint: 'https://umami.example.com' },
    { token: secret },
    { ...RANGE, fetchImpl: noAllowlist.fetchImpl }
  );
  assert.equal(noAllowlist.calls.length, 0);
  assert.equal(blocked.status, 'error');
  assert.equal(blocked.configured, true);
  assert.match(blocked.message, /not trusted/);
  assert.match(blocked.message, /CMS_ANALYTICS_ORIGINS/);
  assert.ok(!JSON.stringify(blocked).includes(secret));
  assert.deepEqual(blocked.topPages, []);

  // Allowlist for a different origin, or wildcard entries, still blocks.
  const wrongAllowlist = blockedFetch();
  const wrong = await fetchAnalytics(
    { provider: 'umami', siteId: 'site-1', endpoint: 'https://evil.example.com' },
    { token: secret },
    { ...RANGE, fetchImpl: wrongAllowlist.fetchImpl, allowedOrigins: ['https://umami.example.com', 'https://*.example.com'] }
  );
  assert.equal(wrongAllowlist.calls.length, 0);
  assert.equal(wrong.status, 'error');
  assert.ok(!JSON.stringify(wrong).includes(secret));

  // Custom GA4 proxy on HTTPS requires the allowlist too.
  const ga4Blocked = blockedFetch();
  const ga4BlockedSnap = await fetchAnalytics(
    { provider: 'ga4', siteId: '123', endpoint: 'https://proxy.example.com/ga4/' },
    { token: secret },
    { ...RANGE, fetchImpl: ga4Blocked.fetchImpl }
  );
  assert.equal(ga4Blocked.calls.length, 0);
  assert.equal(ga4BlockedSnap.status, 'error');
  assert.ok(!JSON.stringify(ga4BlockedSnap).includes(secret));

  // Plain HTTP custom endpoint is rejected even when the HTTPS counterpart is allowlisted.
  const httpFetch = blockedFetch();
  const httpSnap = await fetchAnalytics(
    { provider: 'umami', siteId: 'site-1', endpoint: 'http://umami.example.com' },
    { token: secret },
    { ...RANGE, fetchImpl: httpFetch.fetchImpl, allowedOrigins: ['https://umami.example.com'] }
  );
  assert.equal(httpFetch.calls.length, 0);
  assert.equal(httpSnap.status, 'unconfigured');
  assert.match(httpSnap.message, /must use https:\/\//);
  assert.ok(!JSON.stringify(httpSnap).includes(secret));

  // Allowlisted custom Umami origin succeeds; every call has redirect:'error' and the token.
  const allowedToken = 'allowed-umami-token';
  const allowed = fakeFetch((call) => {
    if (call.url.includes('/stats?')) return { pageviews: 9, visitors: 4 };
    return [];
  });
  const allowedSnap = await fetchAnalytics(
    { provider: 'umami', siteId: 'site-1', endpoint: 'https://umami.example.com' },
    { token: allowedToken },
    { ...RANGE, fetchImpl: allowed.fetchImpl, allowedOrigins: ['https://umami.example.com'] }
  );
  assert.equal(allowedSnap.status, 'ok');
  assert.equal(allowedSnap.pageviews, 9);
  assert.equal(allowed.calls.length, 5);
  assert.ok(allowed.calls.every((call) => call.url.startsWith('https://umami.example.com/api/websites/site-1/')));
  assert.ok(allowed.calls.every((call) => call.headers.Authorization === 'Bearer ' + allowedToken));
  assert.ok(allowed.calls.every((call) => call.redirect === 'error'));

  // Allowlisted custom GA4 proxy succeeds and posts to {endpoint}?property=...
  const ga4Token = 'allowed-ga4-proxy-token';
  const ga4Allowed = fakeFetch(() => ({ rows: [] }));
  const ga4Snap = await fetchAnalytics(
    { provider: 'ga4', siteId: '123', endpoint: 'https://proxy.example.com/ga4/' },
    { token: ga4Token },
    { ...RANGE, fetchImpl: ga4Allowed.fetchImpl, allowedOrigins: ['https://proxy.example.com'] }
  );
  assert.equal(ga4Snap.status, 'ok');
  assert.equal(ga4Allowed.calls.length, 3);
  assert.ok(ga4Allowed.calls.every((call) => call.url === 'https://proxy.example.com/ga4?property=123'));
  assert.ok(ga4Allowed.calls.every((call) => call.headers.Authorization === 'Bearer ' + ga4Token));
  assert.ok(ga4Allowed.calls.every((call) => call.redirect === 'error'));

  // Root-relative same-origin proxy path works without an allowlist and never hits another origin.
  const relativeToken = 'relative-proxy-token';
  const relative = fakeFetch((call) => {
    if (call.url.includes('/stats?')) return { pageviews: 5 };
    return [];
  });
  const relativeSnap = await fetchAnalytics(
    { provider: 'umami', siteId: 'site-1', endpoint: '/analytics/umami' },
    { token: relativeToken },
    { ...RANGE, fetchImpl: relative.fetchImpl }
  );
  assert.equal(relativeSnap.status, 'ok');
  assert.equal(relativeSnap.pageviews, 5);
  assert.equal(relative.calls.length, 5);
  assert.ok(relative.calls.every((call) => call.url.startsWith('/analytics/umami/api/websites/site-1/')));
  assert.ok(relative.calls.every((call) => call.headers.Authorization === 'Bearer ' + relativeToken));
  assert.ok(relative.calls.every((call) => call.redirect === 'error'));
});

/* --------------------------------------------------- content performance join */

test('buildContentPerformance joins pageview paths, health and titles into ranked priorities without inventing data', () => {
  const pages = [
    { path: 'src/content/docs/voxelworld/blocks.mdx', title: 'Blocks and the catalog', words: 300 },
    { path: 'src\\content\\docs\\voxelworld\\api\\world.mdx', title: 'API: World', words: 900 },
    { path: 'src/content/docs/voxelworld/overview.mdx', title: 'Voxel World', words: 200 },
    { path: 'src/content/docs/voxelworld/license.mdx', title: 'License', words: 100 },
    { path: 'src/content/docs/voxelworld/concepts.mdx', title: 'Concepts', words: 150 },
    { path: 'src/content/docs/index.mdx', title: 'Projects', words: 50 },
  ];
  const health = [
    { path: 'src\\content\\docs\\voxelworld\\blocks.mdx', issues: [{ severity: 'error' }, { severity: 'warning' }] },
    { path: 'src/content/docs/voxelworld/api/world.mdx', issues: [{ severity: 'warning' }] },
    { path: 'src/content/docs/voxelworld/overview.mdx', issues: [] },
    { path: 'src/content/docs/voxelworld/license.mdx', issues: [{ severity: 'error' }] },
    { path: 'src/content/docs/voxelworld/concepts.mdx', issues: [{ severity: 'recommendation' }] },
  ];
  const analytics = okSnapshot({
    topPages: [
      { label: '/project-documentation/voxelworld/blocks/', value: 1000, secondary: '400' },
      { label: 'https://itsselinasoon.github.io/project-documentation/voxelworld/overview/', value: 400, secondary: '150' },
      { label: '/project-documentation/voxelworld/api/world/', value: 200, secondary: '80' },
      { label: '/project-documentation/', value: 120, secondary: '60' },
      { label: '/project-documentation/landing/', value: 50, secondary: '20' },
      { label: '/project-documentation/voxelworld/license', value: 10 },
    ],
  });

  const rows = buildContentPerformance(analytics, health, pages, { contentRoot: CONTENT, siteBase: BASE });
  assert.deepEqual(
    rows.map((row) => [row.path, row.pageviews, row.visitors, row.healthIssues, row.healthErrors, row.priority]),
    [
      ['src/content/docs/voxelworld/blocks.mdx', 1000, 400, 2, 1, 'high'],
      ['src/content/docs/voxelworld/overview.mdx', 400, 150, 0, 0, 'healthy'],
      ['src/content/docs/voxelworld/api/world.mdx', 200, 80, 1, 0, 'review'],
      ['src/content/docs/index.mdx', 120, 60, 0, 0, 'healthy'],
      ['/project-documentation/landing/', 50, 20, 0, 0, 'healthy'],
      ['src/content/docs/voxelworld/license.mdx', 10, undefined, 1, 1, 'low'],
      ['src/content/docs/voxelworld/concepts.mdx', 0, undefined, 1, 0, 'low'],
    ]
  );
  // Titles come from the page list; unmatched analytics rows keep their raw label.
  assert.equal(rows[0].title, 'Blocks and the catalog');
  assert.equal(rows[1].title, 'Voxel World');
  assert.equal(rows[2].title, 'API: World');
  assert.equal(rows[4].title, '/project-documentation/landing/');
  // Missing visitors are omitted instead of zero-filled.
  assert.ok(!('visitors' in rows[5]));
  assert.ok(!('visitors' in rows[6]));
  // Reasons explain each priority in plain language.
  assert.match(rows[0].reason, /High traffic \(1000 pageviews, 100% of the busiest page\) and 2 health issues \(1 error\) need attention\./);
  assert.match(rows[2].reason, /Moderate traffic \(200 pageviews\) with 1 health issue; review and fix\./);
  assert.match(rows[1].reason, /Performing page \(400 pageviews\) with no health issues\./);
  assert.match(rows[5].reason, /Little or no traffic recorded in this range \(10 pageviews\), but 1 health issue \(1 error\) remain/);
  assert.match(rows[6].reason, /Little or no traffic recorded in this range \(0 pageviews\), but 1 health issue remain/);

  // Windows/backslash page path matched the health entry for blocks (2 issues, 1 error).
  // Longest-suffix fallback maps pageview labels even when the site base is not supplied.
  const withoutBase = buildContentPerformance(analytics, health, pages, { contentRoot: CONTENT });
  const blocks = withoutBase.find((row) => row.path.endsWith('/blocks.mdx'));
  assert.equal(blocks?.pageviews, 1000);
  assert.equal(blocks?.priority, 'high');
  const world = withoutBase.find((row) => row.path.endsWith('/api/world.mdx'));
  assert.equal(world?.pageviews, 200);
  // Without the site base the home label cannot be mapped to '/', so it stays an unmatched row
  // and the home page has no recorded pageviews.
  const home = withoutBase.find((row) => row.path === 'src/content/docs/index.mdx');
  assert.equal(home?.pageviews, 0);
  assert.equal(home?.priority, 'low');

  // Duplicate labels that map to the same page are summed; secondary visitors too.
  const duplicateLabels = okSnapshot({
    topPages: [
      { label: '/project-documentation/voxelworld/blocks/', value: 100, secondary: '40' },
      { label: 'https://itsselinasoon.github.io/project-documentation/voxelworld/blocks', value: 50, secondary: '25' },
    ],
  });
  const summed = buildContentPerformance(duplicateLabels, [], pages, { contentRoot: CONTENT, siteBase: BASE });
  const blocksSum = summed.find((row) => row.path.endsWith('/blocks.mdx'));
  assert.equal(blocksSum?.pageviews, 150);
  assert.equal(blocksSum?.visitors, 65);
  assert.equal(blocksSum?.priority, 'healthy'); // busiest page, no health issues

  // Index pages map their directory URL (both site-base-stripped and fallback modes).
  const indexPages = [{ path: 'src/content/docs/voxelworld/index.mdx', title: 'Voxel World' }];
  const indexSnapshot = okSnapshot({ topPages: [{ label: '/project-documentation/voxelworld/', value: 5 }] });
  const indexRows = buildContentPerformance(indexSnapshot, [], indexPages, { contentRoot: CONTENT, siteBase: BASE });
  assert.equal(indexRows.length, 1);
  assert.equal(indexRows[0].path, 'src/content/docs/voxelworld/index.mdx');
  assert.equal(indexRows[0].pageviews, 5);
  assert.equal(indexRows[0].title, 'Voxel World');

  // Default contentRoot works for standard repo paths, and health paths expressed as routes also join.
  const routeHealthSnapshot = okSnapshot({ topPages: [{ label: '/voxelworld/blocks/', value: 10 }] });
  const routeHealth = buildContentPerformance(
    routeHealthSnapshot,
    [{ path: '/voxelworld/blocks/', issues: [{ severity: 'error' }, { severity: 'error' }, { severity: 'warning' }] }],
    [{ path: 'src/content/docs/voxelworld/blocks.mdx', title: 'Blocks' }]
  );
  assert.equal(routeHealth[0].pageviews, 10);
  assert.equal(routeHealth[0].healthIssues, 3);
  assert.equal(routeHealth[0].healthErrors, 2);
  assert.equal(routeHealth[0].priority, 'high'); // only row → 100% share, high traffic with errors
});

test('buildContentPerformance returns no rows for non-ok snapshots and handles pages with zero recorded pageviews', () => {
  const pages = [
    { path: 'src/content/docs/voxelworld/blocks.mdx', title: 'Blocks' },
    { path: 'src/content/docs/voxelworld/concepts.mdx', title: 'Concepts' },
  ];
  const health = [{ path: 'src/content/docs/voxelworld/blocks.mdx', issues: [{ severity: 'error' }] }];
  // Unconfigured, permission and error snapshots carry no traffic data → no fabricated rows.
  for (const snapshot of [
    emptyAnalyticsSnapshot('plausible', null, RANGE),
    emptyAnalyticsSnapshot('plausible', { provider: 'plausible', siteId: 'example.com' }, RANGE, 'permission', 'Denied'),
    emptyAnalyticsSnapshot('plausible', { provider: 'plausible', siteId: 'example.com' }, RANGE, 'error', 'Failed'),
  ]) {
    assert.deepEqual(buildContentPerformance(snapshot, health, pages, { contentRoot: CONTENT, siteBase: BASE }), []);
  }
  // An ok snapshot with an empty report is real data: every page has 0 recorded pageviews.
  const rows = buildContentPerformance(okSnapshot({ topPages: [] }), health, pages, { contentRoot: CONTENT, siteBase: BASE });
  assert.deepEqual(
    rows.map((row) => [row.path, row.pageviews, row.priority, row.healthIssues, row.healthErrors]),
    [
      ['src/content/docs/voxelworld/blocks.mdx', 0, 'low', 1, 1],
      ['src/content/docs/voxelworld/concepts.mdx', 0, 'low', 0, 0],
    ]
  );
  assert.match(rows[0].reason, /Little or no traffic recorded in this range \(0 pageviews\), but 1 health issue \(1 error\) remain/);
  assert.match(rows[1].reason, /No pageviews recorded in this range and no health issues\./);

  // Malformed topPages entries are ignored rather than producing NaN rows.
  const malformed = buildContentPerformance(
    okSnapshot({
      topPages: [
        { label: '', value: 100 },
        { label: '/project-documentation/voxelworld/blocks/', value: Number.NaN },
        { label: '/project-documentation/voxelworld/blocks/', value: 30, secondary: 'not-a-number' },
      ],
    }),
    [],
    [pages[0]],
    { contentRoot: CONTENT, siteBase: BASE }
  );
  assert.equal(malformed.length, 1);
  assert.equal(malformed[0].pageviews, 30);
  assert.ok(!('visitors' in malformed[0]));
  assert.equal(malformed[0].priority, 'healthy');

  // Trend type sanity (the join only reads topPages; other snapshot collections pass through untouched).
  const trend: AnalyticsTrendPoint[] = [{ date: '2026-12-01', pageviews: 1 }];
  const snapshotWithTrend = okSnapshot({ trend });
  assert.equal(buildContentPerformance(snapshotWithTrend, [], [], { contentRoot: CONTENT, siteBase: BASE }).length, 0);
});
