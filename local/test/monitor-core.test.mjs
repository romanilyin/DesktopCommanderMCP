import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeMetrics, sanitizeMcpHealth, analyzeSample, createDeliveryStallDetector } from '../monitor-core.mjs';

const at = '2026-09-28T12:01:00.000Z';
const metric = (name, value, labels = '') => `${name}${labels ? `{${labels}}` : ''} ${value}`;
const labels = (method, status) => `request_method="${method}",tunnel_service_status="${status}"`;
const health = (overrides = {}) => ({
  status: 'ok', state: 'initialized', childState: 'running', childGenerationHash: 'aaaa',
  initializeEpoch: 4, initialize: { ok: true, observedAt: at }, ...overrides,
});
const sample = (metrics, h = health(), observedAt = at) => ({ metrics, health: h, observedAt });
const metrics = (commands = [], gauges = {}) => ({
  status: 'ok',
  gauges: { queueLength: 0, queueCapacity: 20, dispatcherOccupancy: 0,
    dispatcherCapacity: 10, lastSuccessfulPollTimestampSeconds: Date.parse(at) / 1000,
    processStartTimestampSeconds: 100, ...gauges },
  counters: { commands, initializeCount: 0 },
});
const command = (method, status, count, sumMilliseconds) => ({
  requestMethod: method, tunnelServiceStatus: status, count, sumMilliseconds,
});

test('metrics parser keeps only bounded allowlisted data', () => {
  const secret = 'personal-secret-and-raw-tunnel-id';
  const text = [
    metric('commands_queue_length', 13, `tunnel_id="${secret}"`),
    metric('commands_queue_capacity', 20),
    metric('dispatcher_worker_pool_occupancy', 10),
    metric('dispatcher_worker_pool_capacity', 10),
    metric('commands_poll_last_successful_timestamp_seconds', 1234),
    metric('process_start_time_seconds', 100),
    metric('command_end_to_end_latency_milliseconds_count', 4,
      `${labels('tools/call', '409')},url="https://${secret}.invalid"`),
    metric('command_end_to_end_latency_milliseconds_sum', 120000, labels('tools/call', '409')),
    metric('command_end_to_end_latency_milliseconds_count', 2, labels(secret, '503')),
    metric('command_end_to_end_latency_milliseconds_sum', 100, labels(secret, '503')),
    metric('command_end_to_end_latency_milliseconds_count', 1, labels('resources/templates/list', '200')),
    metric('some_unknown_metric', 999, `error="${secret}"`),
  ].join('\n');
  const parsed = summarizeMetrics(text);
  assert.equal(parsed.status, 'ok');
  assert.equal(parsed.gauges.queueLength, 13);
  assert.deepEqual(parsed.counters.commands, [
    command('other', '503', 2, 100),
    command('resources/templates/list', '200', 1, 0),
    command('tools/call', '409', 4, 120000),
  ]);
  assert.equal(JSON.stringify(parsed).includes(secret), false);
  assert.equal(summarizeMetrics('invalid').status, 'unknown');
  assert.equal(summarizeMetrics('x'.repeat(2_000_001)).status, 'unknown');
});

test('latency series select poll over enqueue per method/status, with single and legacy fallbacks', () => {
  const pair = (method, status, type, count, sum) => {
    const fields = labels(method, status) + (type ? `,latency_type="${type}"` : '');
    return [metric('command_end_to_end_latency_milliseconds_count', count, fields),
      metric('command_end_to_end_latency_milliseconds_sum', sum, fields)];
  };
  const lines = [
    ...pair('initialize', '200', 'enqueue_to_response', 85, 200000),
    ...pair('initialize', '200', 'poll_to_response', 85, 100000),
    ...pair('tools/call', '200', 'poll_to_response', 14, 123),
    ...pair('tools/call', '200', 'enqueue_to_response', 14, 400),
    ...pair('tools/call', '409', 'enqueue_to_response', 1, 200),
    ...pair('tools/list', '200', '', 3, 10),
    ...pair('secret_a', '200', 'poll_to_response', 7, 100),
    ...pair('secret_b', '200', 'enqueue_to_response', 2, 20),
  ];
  const result = summarizeMetrics(lines.join('\n'));
  assert.deepEqual(result, summarizeMetrics(lines.toReversed().join('\n')));
  assert.deepEqual(result.counters, { initializeCount: 85, complete: true, commands: [
    command('initialize', '200', 85, 100000), command('other', '200', 9, 120),
    command('tools/call', '200', 14, 123), command('tools/call', '409', 1, 200),
    command('tools/list', '200', 3, 10),
  ] });
  assert.ok(!JSON.stringify(result).includes('secret'));
  const conflict = ['poll_to_response', 'enqueue_to_response'].flatMap(type =>
    pair('tools/call', '409', type, 2, type === 'poll_to_response' ? 350 : 99_999));
  const after = summarizeMetrics(conflict.join('\n'));
  assert.deepEqual(analyzeSample(sample(after), sample(result)), [
    { code: 'conflict_http_409', severity: 'warning',
      evidence: { requestMethod: 'tools/call', tunnelServiceStatus: '409', count: 1 } },
  ]);
});

test('latency pairing respects distinct channels, label order and escaped values without retaining them', () => {
  const series = [
    ['channel="secret,one",latency_type="enqueue_to_response",' + labels('tools/call', '200'), 8, 200],
    [labels('tools/call', '200') + ',latency_type="poll_to_response",channel="secret,one"', 8, 120],
    [labels('tools/call', '200') + ',channel="secret\\"two",latency_type="enqueue_to_response"', 5, 65],
  ];
  const parsed = summarizeMetrics(series.flatMap(([fields, count, sum]) => [
    metric('command_end_to_end_latency_milliseconds_count', count, fields),
    metric('command_end_to_end_latency_milliseconds_sum', sum, fields),
  ]).join('\n'));
  assert.equal(parsed.counters.complete, true);
  assert.deepEqual(parsed.counters.commands, [command('tools/call', '200', 13, 185)]);
  assert.doesNotMatch(JSON.stringify(parsed), /secret/);
});

test('duplicate metric rows invalidate both adjacent counter deltas', () => {
  const row = (kind, value) => metric('command_end_to_end_latency_milliseconds_' + kind,
    value, labels('tools/call', '409'));
  const good = n => sample(summarizeMetrics([row('count', n), row('sum', 5 * n)].join('\n')));
  const bad = sample(summarizeMetrics([row('count', 2), row('count', 2), row('sum', 10)].join('\n')));
  assert.equal(bad.metrics.counters.complete, false);
  assert.equal(bad.metrics.counters.commands[0].count, 2);
  assert.deepEqual(analyzeSample(bad, good(1)), []);
  assert.deepEqual(analyzeSample(good(4), bad), []);
});

test('missing, malformed and partial counters cannot establish a delivery baseline', () => {
  const count = metric('command_end_to_end_latency_milliseconds_count', 1, labels('initialize', '200'));
  const sum = metric('command_end_to_end_latency_milliseconds_sum', 5, labels('initialize', '200'));
  for (const text of ['', 'commands_queue_length 0', count, sum, count + '\n' + sum.replace(' 5', ' NaN'),
    count.replace(' 1', ' 1.2') + '\n' + sum, count + '\n' + sum.replace('}', ',latency_type="unknown"}')]) {
    assert.equal(summarizeMetrics(text).counters.complete, false);
  }
});

test('large status cardinality stays bounded and retains incident statuses', () => {
  const lines = Array.from({ length: 150 }, (_, index) =>
    metric('command_end_to_end_latency_milliseconds_count', 1, labels('tools/list', String(100 + index))));
  lines.push(metric('command_end_to_end_latency_milliseconds_count', 2, labels('tools/call', '409')));
  const parsed = summarizeMetrics(lines.join('\n'));
  assert.equal(parsed.counters.commands.length, 128);
  assert.equal(parsed.counters.complete, false);
  assert.equal(parsed.counters.commands.some(x => x.requestMethod === 'tools/call' && x.tunnelServiceStatus === '409'), true);
});

test('health parser rejects unknown schema and strips all unsanctioned fields', () => {
  const secret = 'do-not-persist-me';
  const parsed = sanitizeMcpHealth({
    schema_version: 1, status: 'ok', state: 'initialized', api_key: secret,
    details: { child_state: 'running', child_generation: secret, initialize_epoch: 348,
      initialize: { ok: true, observed_at: at, error: secret }, url: secret },
  });
  assert.equal(parsed.status, 'ok');
  assert.equal(parsed.state, 'initialized');
  assert.equal(parsed.childState, 'running');
  assert.equal(parsed.initializeEpoch, 348);
  assert.deepEqual(parsed.initialize, { ok: true, observedAt: at });
  assert.match(parsed.childGenerationHash, /^[a-f0-9]{16}$/);
  assert.equal(JSON.stringify(parsed).includes(secret), false);
  assert.equal(sanitizeMcpHealth({ schema_version: 2, status: 'ok', details: {} }).status, 'unknown');
  assert.equal(sanitizeMcpHealth('{broken').state, 'unknown');
  assert.equal(sanitizeMcpHealth({ schema_version: 1, status: secret,
    state: secret, details: { child_state: secret, initialize: { observed_at: secret } } }).initialize.observedAt, null);
});

test('historical 409 and 5xx counts establish a quiet baseline', () => {
  const current = sample(metrics([
    command('tools/call', '409', 24, 3000), command('tools/call', '503', 2, 500),
  ]));
  assert.deepEqual(analyzeSample(current, null), []);
  assert.deepEqual(analyzeSample(current, current), []);
});

test('new HTTP failures and interval mean latency are reported without guessing root cause', () => {
  const before = sample(metrics([command('tools/call', '409', 24, 3000)]));
  const after = sample(metrics([
    command('tools/call', '409', 25, 35000),
    command('tools/call', '503', 1, 40000),
  ]));
  const incidents = analyzeSample(after, before);
  assert.deepEqual(incidents.map(({ code, severity }) => [code, severity]), [
    ['conflict_http_409', 'warning'], ['slow_commands', 'warning'],
    ['service_5xx', 'error'], ['slow_commands', 'warning'],
  ]);
  assert.deepEqual(incidents[0].evidence,
    { requestMethod: 'tools/call', tunnelServiceStatus: '409', count: 1 });
});

test('counter reset does not create a huge delta', () => {
  const before = sample(metrics([command('tools/call', '409', 100, 100000)]));
  const after = sample(metrics([command('tools/call', '409', 2, 1000)]));
  assert.deepEqual(analyzeSample(after, before), []);
});

test('new deadline drops alert independently of counters; quiet or invalid intervals do not', () => {
  const before = sample(metrics([command('tools/call', '409', 20, 2000)]));
  const dropped = { ...before, tunnelLog: { deadlineDropCount: 2 } };
  const expected = [{ code: 'command_response_deadline', severity: 'error', evidence: { count: 2 } }];
  assert.deepEqual(analyzeSample(dropped, before), expected);
  assert.deepEqual(analyzeSample(dropped), expected);
  for (const count of [undefined, null, 0, -1, 0.5, '2', NaN, Infinity]) {
    assert.deepEqual(analyzeSample({ ...before, tunnelLog: { deadlineDropCount: count } }, dropped), []);
  }
});

test('metrics outage and recovery cannot turn cumulative history into a fresh alert', () => {
  const before = sample(metrics([command('tools/call', '409', 24, 3000)]));
  const outage = sample({ status: 'unknown', gauges: {}, counters: { commands: [], initializeCount: null } });
  const recovered = sample(metrics([command('tools/call', '409', 28, 4000)]));
  const next = sample(metrics([command('tools/call', '409', 29, 4100)]));
  assert.deepEqual(analyzeSample(outage, before).map(x => x.code), ['metrics_unknown']);
  assert.deepEqual(analyzeSample(recovered, outage), []);
  assert.deepEqual(analyzeSample(next, recovered).map(x => x.code), ['conflict_http_409']);
});

test('process and child restart suppress counter deltas while initialization churn stays informational', () => {
  const before = sample(metrics([command('tools/call', '409', 20, 2000)]));
  const after = sample(metrics([command('tools/call', '409', 21, 3000)]),
    health({ childGenerationHash: 'bbbb', initializeEpoch: 5 }), at);
  const incidents = analyzeSample(after, before);
  assert.deepEqual(incidents.map(x => [x.code, x.severity]), [
    ['child_restart', 'warning'], ['initialize_churn', 'info'],
  ]);
  const restarted = sample(metrics([], { processStartTimestampSeconds: 200 }));
  assert.equal(analyzeSample(restarted, before).some(x => x.code === 'process_restart'), true);
});

test('health, saturation, stale poll, and noninitialized state are surfaced with fixed evidence', () => {
  const before = sample(metrics());
  const after = sample(metrics([], { queueLength: 20, dispatcherOccupancy: 10,
    lastSuccessfulPollTimestampSeconds: Date.parse(at) / 1000 - 90 }),
  health({ status: 'unhealthy', state: 'connecting', initialize: { ok: false, observedAt: at } }));
  const incidents = analyzeSample(after, before);
  assert.deepEqual(incidents.map(x => x.code), [
    'health_failure', 'not_initialized', 'initialize_failed',
    'queue_saturated', 'dispatcher_saturated', 'poll_stale',
  ]);
  assert.equal(JSON.stringify(incidents).includes('error'), false);
  assert.equal(analyzeSample(sample(metrics(), sanitizeMcpHealth('{}')), null)[0].code, 'health_unknown');
  assert.deepEqual(analyzeSample(sample(metrics(), health({ state: 'not_initialized' })), before)
    .map(x => x.code), ['not_initialized']);
  assert.deepEqual(analyzeSample(sample(metrics(), health({ state: 'unknown' })), before)
    .map(x => x.code), ['health_state_unknown']);
});

test('probe failures and recovery use fixed endpoint names and numeric status only', () => {
  const before = { ...sample(metrics()), probes: { healthz: { state: 'ok', statusCode: 200 },
    readyz: { state: 'ok', statusCode: 200 } } };
  const failed = { ...sample(metrics()), probes: { healthz: { state: 'http_error', statusCode: 503,
    body: 'secret' }, readyz: { state: 'timeout', error: 'secret' },
    other: { state: 'http_error', statusCode: 503 } } };
  const incidents = analyzeSample(failed, before);
  assert.deepEqual(incidents.map(x => x.code), ['monitor_probe_failure', 'monitor_probe_failure']);
  assert.deepEqual(incidents[0].evidence, { probe: 'healthz', state: 'http_error', statusCode: 503 });
  assert.equal(JSON.stringify(incidents).includes('secret'), false);
  assert.deepEqual(analyzeSample(before, failed).map(x => x.code),
    ['monitor_probe_recovered', 'monitor_probe_recovered']);
});

test('malformed counter fields do not throw or leak payloads', () => {
  const malformed = sample({ status: 'ok', gauges: {}, counters: { commands: { api_key: 'secret' } } });
  assert.deepEqual(analyzeSample(malformed, sample(metrics())), []);
  assert.deepEqual(analyzeSample(null), [{ code: 'sample_unknown', severity: 'warning', evidence: {} }]);
});

const timeAt = seconds => new Date(Date.parse(at) + seconds * 1000).toISOString();
const hash = id => id.toString(16).padStart(16, '0');
const deadline = (seconds, id) => ({
  at: timeAt(seconds), event: 'command_deadline_expired', commandRequestIdHash: hash(id),
});
function occupiedSample(seconds) {
  const m = metrics([command('tools/call', '200', 17, 200)], {
    lastSuccessfulPollTimestampSeconds: Date.parse(at) / 1000 + seconds - 30,
    dispatcherOccupancy: 1,
  });
  m.counters.complete = true;
  return {
    ...sample(m, health({ childGenerationHash: hash(42) }), timeAt(seconds)),
    probes: Object.fromEntries(['healthz', 'readyz', 'health_mcp', 'metrics']
      .map(name => [name, { state: 'ok', statusCode: 200 }])),
    tunnelLog: { state: 'ok' },
  };
}

test('persistent occupancy with sparse distinct deadline drops can signal despite green probes', () => {
  const observe = createDeliveryStallDetector(10_000);
  const drops = [120, 720, 1920, 3720];
  for (let seconds = 0; seconds <= 3730; seconds += 10) {
    const current = occupiedSample(seconds);
    if (drops.some(end => end - 120 <= seconds && seconds < end)) current.metrics.gauges.dispatcherOccupancy = 2;
    const signal = observe(current, drops.includes(seconds) ? [deadline(seconds, seconds)] : []);
    if (seconds >= 1920 && seconds <= 2220) {
      assert.deepEqual(signal, { since: timeAt(120), lastDeadlineAt: timeAt(1920), deadlineCount: 3,
        processStartTimestampSeconds: 100, childGenerationHash: hash(42) });
    } else if (seconds >= 3720) {
      assert.equal(signal.deadlineCount, seconds === 3720 ? 4 : 3);
      assert.equal(signal.since, timeAt(seconds === 3720 ? 120 : 720));
    } else assert.equal(signal, null);
  }
});

test('deadline evidence needs a full two minutes and distinct valid request hashes and times', () => {
  const observe = createDeliveryStallDetector(60_000);
  assert.equal(observe(occupiedSample(0), []), null);
  assert.equal(observe(occupiedSample(60), [
    { ...deadline(1, 1), requestIdHash: hash(101) }, deadline(40, 2),
    deadline(0, 3), deadline(65, 4), { ...deadline(45, 5), fallbackTime: true },
    { ...deadline(45, 6), commandRequestIdHash: 'secret' },
    { ...deadline(45, 7), event: 'forwarded_command' },
  ]), null);
  assert.equal(observe(occupiedSample(120), [deadline(120, 8)]), null);
  assert.equal(observe(occupiedSample(180), [
    deadline(125, 1), { ...deadline(130, 9), requestIdHash: hash(101) },
    { event: 'command_deadline_expired', at: timeAt(130) },
  ]), null);
  const signal = observe(occupiedSample(240), [
    { event: 'command_deadline_expired', at: timeAt(181), requestIdHash: hash(17) },
  ]);
  assert.equal(signal.deadlineCount, 4);
  assert.equal(signal.lastDeadlineAt, timeAt(181));
});

test('loss of continuity or progress clears the signal and requires fresh evidence', () => {
  for (const change of [
    s => { s.metrics.gauges.dispatcherOccupancy = 0; },
    s => { s.metrics.gauges.dispatcherCapacity = null; },
    s => { s.metrics.gauges.lastSuccessfulPollTimestampSeconds -= 31; },
    s => { s.metrics.gauges.lastSuccessfulPollTimestampSeconds += 31; },
    s => { s.metrics.gauges.processStartTimestampSeconds++; },
    s => { s.metrics.gauges.processStartTimestampSeconds = null; },
    s => { s.metrics.counters.commands[0].count++; },
    s => { s.metrics.counters.commands[0].count--; },
    s => { s.metrics.counters.commands[0].sumMilliseconds++; },
    s => { s.metrics.counters.commands.push(command('initialize', '200', 1, 1)); },
    s => { s.metrics.counters.complete = false; },
    s => { s.metrics.status = 'unknown'; },
    s => { s.health.childGenerationHash = hash(99); },
    s => { s.health.childGenerationHash = null; },
    s => { s.health.initializeEpoch++; },
    s => { s.health.initialize.ok = false; },
    s => { s.health.childState = 'stopped'; },
    s => { s.health.state = 'disconnected'; },
    s => { s.health.status = 'degraded'; },
    s => { s.probes.readyz.state = 'timeout'; },
    s => { s.tunnelLog.state = 'missing'; },
    s => { s.tunnelLog.state = 'attached'; },
    s => { s.tunnelLog.state = 'rotated'; },
    s => { s.tunnelLog.state = 'catching_up'; },
    s => { s.observedAt = timeAt(300); s.metrics.gauges.lastSuccessfulPollTimestampSeconds += 60; },
    s => { s.observedAt = timeAt(180); s.metrics.gauges.lastSuccessfulPollTimestampSeconds -= 60; },
  ]) {
    const observe = createDeliveryStallDetector(60_000);
    observe(occupiedSample(0), []);
    observe(occupiedSample(60), [deadline(60, 1)]);
    observe(occupiedSample(120), [deadline(120, 2)]);
    assert.ok(observe(occupiedSample(180), [deadline(180, 3)]));
    const changed = occupiedSample(240);
    change(changed);
    assert.equal(observe(changed, []), null, String(change));
    assert.equal(observe(occupiedSample(300), [deadline(295, 4)]), null, String(change));
    assert.equal(observe(occupiedSample(360), [deadline(355, 5)]), null, String(change));
  }
});

test('bounded deadline evidence fails closed on overflow', () => {
  const observe = createDeliveryStallDetector(60_000);
  observe(occupiedSample(0), []);
  observe(occupiedSample(60), [deadline(60, 1)]);
  observe(occupiedSample(120), [deadline(120, 2)]);
  const burst = Array.from({ length: 255 }, (_, i) => deadline(180, 3 + i));
  assert.equal(observe(occupiedSample(180), burst), null);
  assert.equal(observe(occupiedSample(240), []), null);
});
