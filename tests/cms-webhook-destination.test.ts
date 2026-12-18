import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MAX_WEBHOOK_SECRET_REF_LENGTH,
  classifyIpAddress,
  isAllowedWebhookSecretRef,
  isPrivateOrReservedAddress,
  validateWebhookDestination,
  validateWebhookSecretRef,
} from '../src/lib/cms/webhook-destination.ts';

/** Resolver that fails the test if any DNS lookup happens. */
function noDns(): (hostname: string) => Promise<string[]> {
  return async (hostname: string) => {
    throw new Error('Unexpected DNS lookup for ' + hostname);
  };
}

function fixedDns(addresses: readonly string[], seen: string[] = []): (hostname: string) => Promise<string[]> {
  return async (hostname: string) => {
    seen.push(hostname);
    return [...addresses];
  };
}

async function expectRejected(input: unknown, options?: Parameters<typeof validateWebhookDestination>[1]): Promise<string> {
  const result = await validateWebhookDestination(input, options);
  assert.equal(result.ok, false, 'expected rejection for ' + String(input));
  assert.equal(typeof (result as { error?: unknown }).error, 'string');
  return result.ok ? '' : result.error;
}

/* --------------------------------------------------------------- valid URLs */

test('accepts public https destination with injected public DNS answer', async () => {
  const seen: string[] = [];
  const result = await validateWebhookDestination('https://hooks.example.com/v1/events?token=abc&x=1#frag', {
    resolveHostname: fixedDns(['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946'], seen),
  });
  assert.equal(result.ok, true);
  assert.ok(result.ok && result.url instanceof URL);
  if (result.ok) {
    assert.equal(result.url.hostname, 'hooks.example.com');
    assert.equal(result.url.search, '?token=abc&x=1');
    assert.equal(result.url.hash, '#frag');
    assert.deepEqual(result.addresses, ['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946']);
  }
  assert.deepEqual(seen, ['hooks.example.com']);
});

test('accepts URL object, nonstandard port, uppercase host and trailing dot', async () => {
  const seen: string[] = [];
  const result = await validateWebhookDestination(new URL('https://HOOKS.Example.COM.:8443/hook'), {
    resolveHostname: fixedDns(['1.1.1.1'], seen),
  });
  assert.equal(result.ok, true);
  assert.deepEqual(seen, ['hooks.example.com']);
  const withPort = await validateWebhookDestination('https://hooks.example.com:8443/hook', {
    resolveHostname: fixedDns(['1.1.1.1']),
  });
  assert.equal(withPort.ok, true);
  if (withPort.ok) assert.equal(withPort.url.port, '8443');
});

test('accepts literal public IPv4 and IPv6 without DNS', async () => {
  const v4 = await validateWebhookDestination('https://93.184.216.34/hook', { resolveHostname: noDns() });
  assert.equal(v4.ok, true);
  if (v4.ok) assert.deepEqual(v4.addresses, ['93.184.216.34']);

  const v6 = await validateWebhookDestination('https://[2606:4700:4700::1111]/hook', { resolveHostname: noDns() });
  assert.equal(v6.ok, true);
  if (v6.ok) {
    assert.equal(v6.url.hostname, '[2606:4700:4700::1111]');
    assert.deepEqual(v6.addresses, ['2606:4700:4700::1111']);
  }

  // Mapped and NAT64 forms inherit the embedded public IPv4 class.
  for (const url of ['https://[::ffff:8.8.8.8]/hook', 'https://[64:ff9b::8.8.8.8]/hook']) {
    const result = await validateWebhookDestination(url, { resolveHostname: noDns() });
    assert.equal(result.ok, true, url);
  }
});

test('accepts public IP range boundaries', async () => {
  for (const address of ['1.1.1.1', '8.8.4.4', '100.63.255.255', '172.32.0.1', '198.20.0.1', '203.0.114.1']) {
    assert.equal(classifyIpAddress(address), 'public', address);
    const result = await validateWebhookDestination('https://' + address + '/hook', { resolveHostname: noDns() });
    assert.equal(result.ok, true, address);
  }
  for (const address of ['2001:4860:4860::8888', '2606:4700:4700::1111', '2a00:1450:4001:81b::200e', '::ffff:808:808']) {
    assert.equal(classifyIpAddress(address), 'public', address);
  }
});

/* ----------------------------------------------------- URL form rejections */

test('rejects non-https schemes, relative and nonstandard https forms', async () => {
  for (const url of [
    'http://hooks.example.com/hook',
    'ftp://hooks.example.com/hook',
    'ws://hooks.example.com/hook',
    'wss://hooks.example.com/hook',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/plain,hello',
    '//hooks.example.com/hook',
    'hooks.example.com/hook',
    '/relative/path',
    'https:',
    'https://',
    'https:example.com',
    'https:/example.com',
    'https://example.com\\@evil.com/',
    'https://hooks.example.com/a b',
    'https://hooks.example.com/hook\n',
    ' https://hooks.example.com/hook',
    'https://hooks.example.com/hook\t',
    'https://hooks.example.com/\u0000',
    '',
    'https://' + 'a'.repeat(2049) + '.com/',
    'not a url',
  ]) {
    await expectRejected(url, { resolveHostname: noDns() });
  }
  for (const value of [null, undefined, 123, {}, []]) {
    await expectRejected(value, { resolveHostname: noDns() });
  }
});

test('rejects embedded credentials and never echoes them in errors', async () => {
  const cases = [
    'https://alice:s3cr3t-token@hooks.example.com/hook?api_key=topsecret',
    'https://alice@hooks.example.com/hook',
    'https://:s3cr3t@hooks.example.com/hook',
    new URL('https://bob:hunter2@hooks.example.com/hook'),
  ];
  for (const url of cases) {
    const error = await expectRejected(url, { resolveHostname: noDns() });
    for (const secret of ['alice', 'bob', 's3cr3t', 'hunter2', 'topsecret', 'api_key']) {
      assert.equal(error.includes(secret), false, 'error leaked ' + secret + ': ' + error);
    }
  }
});

test('rejects internal, metadata, single-label and malformed hostnames without DNS', async () => {
  for (const url of [
    'https://localhost/hook',
    'https://LOCALHOST./hook',
    'https://api.localhost/hook',
    'https://metadata.google.internal/computeMetadata/v1/',
    'https://metadata.google.internal./hook',
    'https://metadata.goog/hook',
    'https://metadata/hook',
    'https://printer.local/hook',
    'https://service.internal/hook',
    'https://router.home.arpa/hook',
    'https://box.localdomain/hook',
    'https://nas.lan/hook',
    'https://app.svc/hook',
    'https://intranet/hook',
    'https://com/hook',
    'https://foo_bar.example.com/hook',
    'https://-bad.example.com/hook',
    'https://bad-.example.com/hook',
    'https://a..example.com/hook',
    'https://example.123/hook',
    'https://' + 'a'.repeat(64) + '.example.com/hook',
  ]) {
    const error = await expectRejected(url, { resolveHostname: noDns() });
    assert.ok(error.length > 0);
  }
});

test('URL parser normalizes numeric IPv4 tricks before blocking', async () => {
  for (const url of [
    'https://2130706433/hook',
    'https://0x7f.1/hook',
    'https://0177.0.0.1/hook',
    'https://%31%32%37.0.0.1/hook',
  ]) {
    await expectRejected(url, { resolveHostname: noDns() });
  }
});

/* -------------------------------------------------------- IP range blocking */

test('blocks private, loopback, link-local, CGNAT, reserved, documentation and multicast IPv4', async () => {
  const blocked = [
    '0.0.0.0',
    '0.1.2.3',
    '10.0.0.1',
    '10.255.255.255',
    '100.64.0.1',
    '100.100.100.200',
    '100.127.255.254',
    '127.0.0.1',
    '127.255.255.254',
    '169.254.169.254',
    '169.254.0.1',
    '172.16.0.1',
    '172.31.255.255',
    '192.0.0.192',
    '192.0.2.1',
    '192.88.99.1',
    '192.168.1.1',
    '198.18.0.1',
    '198.19.255.255',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '239.255.255.255',
    '240.0.0.1',
    '255.255.255.255',
  ];
  for (const address of blocked) {
    assert.equal(classifyIpAddress(address), 'blocked', address);
    assert.equal(isPrivateOrReservedAddress(address), true, address);
    const result = await validateWebhookDestination('https://' + address + '/hook', { resolveHostname: noDns() });
    assert.equal(result.ok, false, address);
  }
});

test('blocks private, loopback, link-local, mapped, reserved and documentation IPv6', async () => {
  const blocked = [
    '::',
    '::1',
    '::127.0.0.1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:10.0.0.1',
    '::ffff:169.254.169.254',
    '::ffff:192.168.0.1',
    '::ffff:0.0.0.0',
    '64:ff9b::127.0.0.1',
    '64:ff9b::10.0.0.1',
    '64:ff9b::169.254.169.254',
    '64:ff9b:1::808:808',
    '100::1',
    '2001::1',
    '2001:2::1',
    '2001:10::1',
    '2001:20::1',
    '2001:db8::1',
    '2001:db8:ffff:ffff:ffff:ffff:ffff:ffff',
    '2002:7f00:1::1',
    '3fff::1',
    '3fff:fff:ffff:ffff:ffff:ffff:ffff:ffff',
    'fc00::1',
    'fd00:ec2::254',
    'fd12:3456:789a::1',
    'fe80::1',
    'fe80::1%eth0',
    'febf:ffff::1',
    'fec0::1',
    'ff02::1',
    'ff00::1',
  ];
  for (const address of blocked) {
    assert.notEqual(classifyIpAddress(address), 'public', address);
    assert.equal(isPrivateOrReservedAddress(address), true, address);
  }
  for (const host of [
    'https://[::1]/hook',
    'https://[::ffff:127.0.0.1]/hook',
    'https://[fe80::1]/hook',
    'https://[fd00:ec2::254]/hook',
    'https://[2001:db8::1]/hook',
    'https://[ff02::1]/hook',
    'https://[64:ff9b::10.0.0.1]/hook',
  ]) {
    await expectRejected(host, { resolveHostname: noDns() });
  }
});

test('classifyIpAddress and isPrivateOrReservedAddress fail closed on invalid input', () => {
  for (const value of ['', 'not-an-ip', '999.1.1.1', '010.0.0.1', '1.2.3', '1.2.3.4.5', '8.8.8.8 ', '::1%lo', 'fe80::1%eth0', '1::2::3', 'gggg::1', '[::1]']) {
    assert.equal(classifyIpAddress(value), 'invalid', value);
    assert.equal(isPrivateOrReservedAddress(value), true, value);
  }
});

/* --------------------------------------------------------------- DNS checks */

test('rejects DNS failure, empty, malformed, private and mixed answers', async () => {
  const url = 'https://hooks.example.com/hook';

  const failed = await validateWebhookDestination(url, {
    resolveHostname: async () => {
      throw new Error('ENOTFOUND hooks.example.com');
    },
  });
  assert.equal(failed.ok, false);
  if (!failed.ok) {
    assert.equal(failed.error.includes('ENOTFOUND'), false);
    assert.equal(failed.error.includes('hooks.example.com'), false);
  }

  for (const answer of [[], ['93.184.216.34', '10.0.0.1'], ['10.0.0.1'], ['127.0.0.1'], ['::1'], ['::ffff:127.0.0.1'], ['fe80::1'], ['not-an-ip'], [42], '93.184.216.34', null]) {
    const resolver = (async () => answer) as unknown as (hostname: string) => Promise<string[]>;
    const result = await validateWebhookDestination(url, { resolveHostname: resolver });
    assert.equal(result.ok, false, JSON.stringify(answer));
  }

  const mixedV6 = await validateWebhookDestination(url, {
    resolveHostname: fixedDns(['2606:4700:4700::1111', 'fd00::1']),
  });
  assert.equal(mixedV6.ok, false);
});

test('rejects DNS resolver returning bad values without throwing', async () => {
  const result = await validateWebhookDestination('https://hooks.example.com/hook', {
    resolveHostname: async () => {
      throw 'non-error throw';
    },
  });
  assert.equal(result.ok, false);
});

/* ----------------------------------------------------------------- allowlist */

test('allowedHosts accepts exact normalized matches and rejects everything else before DNS', async () => {
  const seen: string[] = [];
  const ok = await validateWebhookDestination('https://HOOKS.EXAMPLE.COM./v1', {
    resolveHostname: fixedDns(['93.184.216.34'], seen),
    allowedHosts: ['  Hooks.Example.COM. ', '', 'bad host', 42 as unknown as string],
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(seen, ['hooks.example.com']);

  for (const url of [
    'https://other.example.com/hook',
    'https://sub.hooks.example.com/hook',
    'https://hooks.example.com.evil.test/hook',
  ]) {
    const error = await expectRejected(url, {
      resolveHostname: noDns(),
      allowedHosts: ['hooks.example.com'],
    });
    assert.ok(error.length > 0);
  }

  // Ports are not part of allowlist matching; the hostname alone decides.
  const withPort = await validateWebhookDestination('https://hooks.example.com:8443/hook', {
    resolveHostname: fixedDns(['93.184.216.34']),
    allowedHosts: ['hooks.example.com'],
  });
  assert.equal(withPort.ok, true);

  // Empty allowlist denies all hosts, including public IP literals.
  await expectRejected('https://hooks.example.com/hook', { resolveHostname: noDns(), allowedHosts: [] });
  await expectRejected('https://93.184.216.34/hook', { resolveHostname: noDns(), allowedHosts: [] });

  // Exact literal allowlist entries match normalized hostnames.
  const literal = await validateWebhookDestination('https://93.184.216.34/hook', {
    resolveHostname: noDns(),
    allowedHosts: ['93.184.216.34'],
  });
  assert.equal(literal.ok, true);
  const literalV6 = await validateWebhookDestination('https://[2606:4700:4700::1111]/hook', {
    resolveHostname: noDns(),
    allowedHosts: ['[2606:4700:4700::1111]'],
  });
  assert.equal(literalV6.ok, true);

  // An allowlisted hostname that resolves to a private address is still blocked.
  const privateAnswer = await validateWebhookDestination('https://hooks.example.com/hook', {
    resolveHostname: fixedDns(['10.0.0.5']),
    allowedHosts: ['hooks.example.com'],
  });
  assert.equal(privateAnswer.ok, false);

  // Allowlist never overrides literal private-address blocking.
  const blockedLiteral = await validateWebhookDestination('https://127.0.0.1/hook', {
    resolveHostname: noDns(),
    allowedHosts: ['127.0.0.1'],
  });
  assert.equal(blockedLiteral.ok, false);

  // Malformed runtime allowlist fails closed.
  const badAllowlist = await validateWebhookDestination('https://hooks.example.com/hook', {
    resolveHostname: noDns(),
    allowedHosts: 'hooks.example.com' as unknown as string[],
  });
  assert.equal(badAllowlist.ok, false);
});

/* ---------------------------------------------------------------- secretRef */

test('secretRef allowlist accepts only CMS_WEBHOOK_SECRET namespace', () => {
  const valid = [
    'CMS_WEBHOOK_SECRET',
    'CMS_WEBHOOK_SECRET_ALT',
    'CMS_WEBHOOK_SECRET_PROD_2',
    'CMS_WEBHOOK_SECRET_2',
    'CMS_WEBHOOK_SECRET_' + 'A'.repeat(MAX_WEBHOOK_SECRET_REF_LENGTH - 'CMS_WEBHOOK_SECRET_'.length),
  ];
  for (const name of valid) {
    assert.equal(name.length <= MAX_WEBHOOK_SECRET_REF_LENGTH, true);
    assert.equal(isAllowedWebhookSecretRef(name), true, name);
    assert.equal(validateWebhookSecretRef(name), null, name);
  }
});

test('secretRef allowlist rejects other names, malformed names and never echoes the input', () => {
  const tooLong = 'CMS_WEBHOOK_SECRET_' + 'A'.repeat(MAX_WEBHOOK_SECRET_REF_LENGTH);
  const invalid = [
    '',
    ' ',
    'CMS_WEBHOOK_SECRET ',
    ' CMS_WEBHOOK_SECRET',
    'cms_webhook_secret',
    'CMS_WEBHOOK_SECRET_alt',
    'CMS_WEBHOOK_SECRET-ALT',
    'CMS_WEBHOOK_SECRET_',
    'CMS_WEBHOOK_SECRET__ALT',
    'CMS_WEBHOOK_SECRETALT',
    'CMS_WEBHOOK_SECRETFOO',
    'GITHUB_TOKEN',
    'SECRET_CMS_WEBHOOK_SECRET',
    'CMS_WEBHOOK_SECRET$',
    'CMS_WEBHOOK_SECRET\n',
    tooLong,
  ];
  for (const name of invalid) {
    assert.equal(isAllowedWebhookSecretRef(name), false, JSON.stringify(name));
    const error = validateWebhookSecretRef(name);
    assert.equal(typeof error, 'string', JSON.stringify(name));
  }
  for (const sensitive of ['GITHUB_TOKEN', 'cms_webhook_secret', 'CMS_WEBHOOK_SECRET-ALT', 'CMS_WEBHOOK_SECRET$', tooLong]) {
    const error = String(validateWebhookSecretRef(sensitive));
    assert.equal(error.includes(sensitive), false, 'error echoed rejected secretRef');
  }
  for (const value of [null, undefined, 42, {}, []]) {
    assert.equal(isAllowedWebhookSecretRef(value), false);
    assert.equal(typeof validateWebhookSecretRef(value), 'string');
  }
});
