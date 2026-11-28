#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: pause } = require('node:timers/promises');

const root = path.resolve(__dirname, '../..');
const project = 'ticketing-o13-' + randomUUID().slice(0, 8);
const compose = ['compose', '-p', project, '-f', path.join(__dirname, 'compose.yaml')];
if (process.env.DEMO_SUBNET) compose.push('-f', path.join(__dirname, 'compose.network.yaml'));
const env = { ...process.env, OTLP_PORT: '0', PROMETHEUS_PORT: '0', GRAFANA_PORT: '0' };
let interrupted = false;
const report = { measuredAt: new Date().toISOString(), node: process.version, platform: process.platform, architecture: process.arch, project, workload: 'isolated synthetic auth middleware harness', checks: {}, limitations: ['No database or deployed auth routes in this pipeline check.', 'No external alert delivery, durable storage or production SLO validation.'] };

function docker(args, timeout = 180000) {
  return execFileSync('docker', args, { cwd: root, env, encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function composeRun(args) { return docker(compose.concat(args)); }
function ownedResourcesAbsent() {
  const filter = ['--filter', 'label=com.docker.compose.project=' + project, '--format', '{{.ID}}'];
  return docker(['ps', '-a'].concat(filter)) === '' && docker(['network', 'ls'].concat(filter)) === '';
}
async function json(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
  assert.ok(response.ok, 'HTTP ' + response.status + ' for ' + new URL(url).pathname);
  return response.json();
}
async function until(label, operation, timeout = 90000) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeout) {
    if (interrupted) throw new Error('Pipeline check interrupted');
    try { const value = await operation(); if (interrupted) throw new Error('Pipeline check interrupted'); if (value) return value; }
    catch (error) { last = error; }
    await pause(2000);
  }
  throw new Error(label + ' timed out' + (last ? ': ' + last.message : ''));
}
function endpoint(service, port) {
  const bound = composeRun(['port', service, String(port)]);
  assert.match(bound, /^127\.0\.0\.1:\d+$/, 'Published ports must stay on loopback');
  return 'http://' + bound;
}
async function query(base, expression) {
  const result = await json(base + '/api/v1/query?query=' + encodeURIComponent(expression));
  assert.equal(result.status, 'success');
  return result.data.result;
}
function value(result) {
  assert.equal(result.length, 1, 'Expected one aggregate result');
  const number = Number(result[0].value[1]);
  assert.ok(Number.isFinite(number));
  return number;
}

async function main() {
  let started = false;
  const traffic = [];
  const cancel = () => { interrupted = true; for (const child of traffic) if (child.exitCode === null) child.kill(); };
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  try {
    report.commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    report.workingTreeDirty = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim() !== '';
    const config = JSON.parse(composeRun(['config', '--format', 'json']));
    report.images = Object.fromEntries(Object.entries(config.services).map(([name, service]) => [name, service.image]));
    for (const service of Object.values(config.services)) {
      assert.match(service.image, /@sha256:[0-9a-f]{64}$/);
      for (const port of service.ports || []) assert.equal(port.host_ip, '127.0.0.1');
    }
    const prometheus = config.services.prometheus.image;
    const collector = config.services.collector.image;
    const isolated = ['run', '--rm', '--network', 'none', '--read-only', '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--memory', '128m', '--cpus', '0.5'];
    const ruleMount = ['-v', path.join(__dirname, 'prometheus') + ':/etc/prometheus:ro', '--workdir', '/etc/prometheus'];
    docker(isolated.concat(['--entrypoint', 'promtool'], ruleMount, [prometheus, 'check', 'config', '/etc/prometheus/prometheus.yaml']));
    docker(isolated.concat(['--entrypoint', 'promtool'], ruleMount, [prometheus, 'test', 'rules', 'rule-tests.yaml']));
    docker(isolated.concat(['-v', path.join(__dirname, 'collector.yaml') + ':/etc/otelcol/config.yaml:ro', collector, 'validate', '--config=/etc/otelcol/config.yaml']));
    report.checks.configAndNineRuleScenarios = true;
    console.log('Pinned images, Collector config and nine deterministic rule scenarios passed.');
    // All resources are uniquely labelled with this generated project name.
    assert.ok(ownedResourcesAbsent(), 'Generated project name already exists; refusing to touch it');
    started = true;
    composeRun(['up', '-d']);
    const otlp = endpoint('collector', 4318);
    const prom = endpoint('prometheus', 9090);
    const grafana = endpoint('grafana', 3000);
    await until('Prometheus readiness', () => json(prom + '/api/v1/status/runtimeinfo'));
    await until('Grafana readiness', async () => (await json(grafana + '/api/health')).database === 'ok');
    await until('Collector scrape', async () => value(await query(prom, 'up{job="auth-collector"}')) === 1);
    assert.equal(interrupted, false, 'Pipeline check interrupted');
    report.generators = await Promise.all([0, 1].map(() => {
      const output = [];
      const errors = [];
      const child = spawn(process.execPath, [path.join(__dirname, 'generate-traffic.cjs')], { cwd: root, env: { ...process.env, DEMO_OTLP_ENDPOINT: otlp, DEMO_TRAFFIC_SECONDS: '25', DEMO_REQUESTS_PER_SECOND: '5' }, stdio: ['ignore', 'pipe', 'pipe'] });
      traffic.push(child);
      child.stdout.on('data', chunk => output.push(chunk));
      child.stderr.on('data', chunk => errors.push(chunk));
      return new Promise((resolve, reject) => {
        const deadline = setTimeout(() => { child.kill(); reject(new Error('Synthetic generator exceeded 45 seconds')); }, 45000);
        child.once('error', error => { clearTimeout(deadline); reject(error); });
        child.once('exit', code => {
          clearTimeout(deadline);
          if (code !== 0) return reject(new Error('Synthetic generator failed: ' + Buffer.concat(errors).toString('utf8')));
          try { resolve(JSON.parse(Buffer.concat(output).toString('utf8'))); }
          catch (error) { reject(error); }
        });
      });
    }));
    assert.equal(interrupted, false, 'Pipeline check interrupted');
    report.generatedRequests = report.generators.reduce((sum, producer) => sum + producer.requests, 0);
    assert.ok(report.generatedRequests >= 200);
    await until('Final metric export', async () => value(await query(prom, 'sum(http_server_request_count_total{service_name="ticketing-auth"})')) === report.generatedRequests);
    report.businessRequestsPerSecond = await until('Request rate', async () => { const n = value(await query(prom, 'ticketing_auth:http_requests:rate2m')); return n > 0 && n; });
    report.serverErrorFraction = value(await query(prom, 'ticketing_auth:http_server_errors:ratio2m'));
    report.p95Seconds = value(await query(prom, 'ticketing_auth:http_request_duration:p95_2m'));
    assert.ok(report.serverErrorFraction > 0.05 && report.serverErrorFraction < 0.2);
    assert.ok(report.p95Seconds > 0 && report.p95Seconds < 0.5);
    const raw = await query(prom, 'http_server_request_count_total{service_name="ticketing-auth"}');
    assert.ok(raw.every(series => series.metric.http_route === '/demo/:case'));
    const identities = new Set(raw.map(series => series.metric.service_instance_id));
    assert.equal(identities.size, 2, 'Both producer identities must survive without cumulative-stream collision');
    for (const identity of identities) assert.match(identity, /^[0-9a-f-]{36}$/);
    report.producerInstanceCount = identities.size;
    assert.equal(JSON.stringify(raw).includes('demo-private-canary'), false);
    report.checks.realMiddlewareToPrometheus = true;
    const dashboard = await json(grafana + '/api/dashboards/uid/ticketing-auth');
    assert.equal(dashboard.dashboard.uid, 'ticketing-auth');
    assert.equal(dashboard.meta.provisioned, true);
    const proxy = grafana + '/api/datasources/proxy/uid/ticketing-prometheus';
    for (const expression of ['ticketing_auth:http_requests:rate2m', 'ticketing_auth:http_server_errors:ratio2m', 'ticketing_auth:http_request_duration:p95_2m', 'up{job="auth-collector"}']) value(await query(proxy, expression));
    report.checks.provisionedGrafanaAndPanelData = true;
    console.log('Actual middleware metrics, privacy labels, provisioned Grafana and RED panel data passed.');
    // Fault only this generated project's Collector; never touch the interactive demo.
    composeRun(['stop', 'collector']);
    await until('Collector alert firing', async () => (await json(prom + '/api/v1/alerts')).data.alerts.some(alert => alert.labels.alertname === 'TicketingCollectorUnavailable' && alert.state === 'firing'), 75000);
    report.checks.actualCollectorFailureAlert = true;
    report.status = 'passed';
    console.log('Stopping the isolated Collector produced a real firing availability alert.');
  } catch (error) {
    report.status = 'failed';
    report.error = error.message;
    throw error;
  } finally {
    for (const child of traffic) if (child.exitCode === null) child.kill();
    let cleanupError;
    try {
      if (started) {
        composeRun(['down', '--volumes', '--remove-orphans']);
        assert.ok(ownedResourcesAbsent(), 'Owned containers or network remain after cleanup');
        report.cleanedUp = true;
      }
    } catch (error) {
      cleanupError = error;
      report.status = 'failed';
      report.cleanupError = error.message;
    }
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
    if (process.env.DEMO_REPORT_PATH) {
      fs.mkdirSync(path.dirname(path.resolve(process.env.DEMO_REPORT_PATH)), { recursive: true });
      fs.writeFileSync(process.env.DEMO_REPORT_PATH, JSON.stringify(report, null, 2) + '\n');
    }
    if (cleanupError) throw cleanupError;
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
